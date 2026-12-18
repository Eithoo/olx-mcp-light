/**
 * @fileoverview HTTP/2 client with Chrome TLS fingerprint impersonation for `olx-mcp-light`.
 *
 * Wraps `got-scraping` to negotiate multiplexed HTTP/2 connections with browser-grade
 * TLS cipher suites, ALPN identifiers, and localized headers (`Referer`, `Origin`,
 * `Accept-Language`), bypassing CloudFront and Akamai anti-bot heuristics without
 * launching a headless browser.
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIPv4, isIPv6, type LookupFunction } from 'node:net';
import { gotScraping } from 'got-scraping';
import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import { redactSensitiveText } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { OlxApiError, OlxError, OlxGeoBlockError, OlxWafError } from './errors.js';

/** Default maximum allowed response payload size for text/JSON requests (10 MiB). */
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Default maximum allowed image download payload size (5 MiB). */
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * Options for executing a single HTTP request against an OLX endpoint.
 */
export interface HttpRequestOptions {
  /** Full target URL. */
  url: string;
  /** HTTP verb (defaults to `'GET'`). */
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Target OLX marketplace domain used to populate `Referer`, `Origin`, and `Accept-Language`. */
  domain?: OlxDomain;
  /** Optional query string parameters (`undefined` and empty-string values are omitted). */
  searchParams?: Record<string, string | number | boolean | undefined>;
  /** Additional HTTP request headers. */
  headers?: Record<string, string>;
  /** Optional JSON request body (automatically serialized and sets `Content-Type: application/json`). */
  json?: unknown;
  /** Optional `application/x-www-form-urlencoded` body (used for OAuth 2.0 `/oauth2/token` requests). */
  form?: Record<string, string>;
  /** Per-request timeout override in milliseconds. */
  timeoutMs?: number;
  /** Per-request maximum retry attempts override. */
  maxRetries?: number;
  /** Whether HTTP redirects should be followed automatically (defaults to transport behavior when omitted). */
  followRedirect?: boolean;
  /** Maximum allowed response payload size in bytes (overrides client default). */
  maxBytes?: number;
  /** Optional callback invoked on redirect targets to enforce SSRF/URL policies before following redirects. */
  validateRedirectUrl?: (url: string) => void;
  /** When true, enforces public-IP DNS resolution checks on every connection and redirect hop. */
  enforcePublicIp?: boolean;
}

/**
 * Normalized low-level HTTP response returned by `HttpRequester`.
 */
export interface RawHttpResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
  /** Optional raw binary buffer preserved for image downloads. */
  rawBody?: Buffer | Uint8Array;
}

/**
 * Result of downloading a listing image and encoding it as base64 for MCP `ImageContent` responses.
 */
export interface FetchedImageResult {
  readonly url: string;
  readonly base64: string;
  readonly mimeType: string;
  readonly byteLength: number;
}

/**
 * Reason code passed to a {@link SessionRefreshProvider} when automatic refresh is triggered.
 */
export type SessionRefreshReason = 'missing' | 'expired' | 'unauthorized' | 'revoked';

/**
 * Structured credential payload returned by a pull-style {@link SessionRefreshProvider}.
 */
export interface SessionRefreshResult {
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly credential?: string;
  readonly tokenType?: string;
  readonly scope?: string;
  readonly expiresAtMs?: number;
}

/**
 * Pluggable extension seam for unattended external session/token refresh.
 * Implementations may return new credentials directly or update `~/.olx/auth.json`
 * out-of-band and return `undefined`.
 */
export interface SessionRefreshProvider {
  refreshSession(context: {
    domain: OlxDomain;
    reason: SessionRefreshReason;
  }): Promise<string | SessionRefreshResult | undefined>;
}

/**
 * Pluggable transport function signature (defaults to `got-scraping`, injectable for unit tests).
 */
export type HttpRequester = (options: Record<string, unknown>) => Promise<RawHttpResponse>;

/**
 * Configuration options for `OlxHttpClient`.
 */
export interface OlxHttpClientConfig {
  /** Default request timeout in milliseconds (default: `15000`). */
  timeoutMs?: number;
  /** Maximum automatic retries for transient failures on `GET` requests (default: `2`). */
  maxRetries?: number;
  /** Base exponential backoff delay in milliseconds (default: `300`). */
  baseRetryDelayMs?: number;
  /** Maximum concurrent open sockets per origin for connection pooling (default: `4`). */
  maxSockets?: number;
  /** Maximum free idle sockets kept open for connection pooling (default: `2`). */
  maxFreeSockets?: number;
  /** Whether connection keep-alive is enabled (default: `true`). */
  keepAlive?: boolean;
  /** Optional HTTP/HTTPS/SOCKS proxy URL (defaults to `process.env.OLX_PROXY_URL`). */
  proxyUrl?: string;
  /** Maximum response payload size in bytes for text/JSON requests (default: 10 MiB). */
  maxResponseBytes?: number;
  /** Maximum image payload size in bytes for `fetchImageAsBase64` (default: 5 MiB). */
  maxImageBytes?: number;
  /** Optional external session refresh provider hook. */
  sessionRefreshProvider?: SessionRefreshProvider;
  /** Custom transport requester function (used for deterministic mocking in tests). */
  requester?: HttpRequester;
}

/** Alias for `OlxHttpClientConfig`. */
export type OlxHttpClientOptions = OlxHttpClientConfig;

/**
 * HTTP status codes considered transient and eligible for automatic retry with backoff.
 */
export const TRANSIENT_STATUS_CODES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Transient network error codes eligible for automatic retry with exponential backoff.
 */
export const TRANSIENT_NETWORK_ERRORS: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EPIPE',
]);

/**
 * Checks if an error represents a transient network-level failure eligible for retry.
 */
export function isTransientNetworkError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || seen.has(error)) {
    return false;
  }
  seen.add(error);

  if (
    error instanceof OlxApiError ||
    error instanceof OlxWafError ||
    error instanceof OlxGeoBlockError
  ) {
    return false;
  }

  const err = error as {
    code?: string;
    name?: string;
    message?: string;
    cause?: unknown;
  };

  if (typeof err.code === 'string' && TRANSIENT_NETWORK_ERRORS.has(err.code.toUpperCase())) {
    return true;
  }

  if (err.name === 'TimeoutError') {
    return true;
  }

  if (typeof err.message === 'string') {
    const msg = err.message.toUpperCase();
    for (const code of TRANSIENT_NETWORK_ERRORS) {
      if (msg.includes(code)) {
        return true;
      }
    }

    if (
      /network\s*(?:timeout|error|offline)|socket\s*hang\s*up|connection\s*(?:reset|refused|closed|timeout)/i.test(
        err.message
      )
    ) {
      return true;
    }
  }

  if (err.cause) {
    return isTransientNetworkError(err.cause, seen);
  }

  return false;
}

function parseIpv6Hextets(address: string): number[] | undefined {
  if (address.includes('%')) {
    return undefined;
  }

  let addr = address;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Part = addr.slice(lastColon + 1);
    if (!isIPv4(ipv4Part)) {
      return undefined;
    }
    const octets = ipv4Part.split('.').map(Number);
    const high = ((octets[0]! << 8) | octets[1]!).toString(16);
    const low = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon)}:${high}:${low}`;
  }

  const parts = addr.split('::');
  if (parts.length > 2) {
    return undefined;
  }

  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const totalProvided = head.length + tail.length;
  if ((parts.length === 1 && totalProvided !== 8) || (parts.length === 2 && totalProvided >= 8)) {
    return undefined;
  }

  const missing = 8 - totalProvided;
  const groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) {
      return undefined;
    }
    hextets.push(Number.parseInt(group, 16));
  }
  return hextets;
}

function isDisallowedIpv4(hostname: string): boolean {
  const octets = hostname.split('.').map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return true;
  }
  const [a, b, c] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isDisallowedIpv6(hostname: string): boolean {
  if (hostname.startsWith('::ffff:')) {
    return true;
  }
  const hextets = parseIpv6Hextets(hostname);
  if (!hextets) {
    return true;
  }

  const allZeroExceptLast =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0;
  // Unspecified ::, loopback ::1, and IPv4-compatible ::/96
  if (allZeroExceptLast) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    return true;
  }
  // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (
    hextets[0] === 0x0064 &&
    hextets[1] === 0xff9b &&
    ((hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0) ||
      hextets[2] === 0x0001)
  ) {
    return true;
  }
  // Discard-only 100::/64
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return true;
  }
  // Teredo 2001::/32, Benchmarking 2001:2::/48, Documentation 2001:db8::/32
  if (
    hextets[0] === 0x2001 &&
    (hextets[1] === 0 ||
      (hextets[1] === 0x0002 && hextets[2] === 0) ||
      hextets[1] === 0x0db8)
  ) {
    return true;
  }
  const first = hextets[0]!;
  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (deprecated site-local), ff00::/8 (multicast)
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00
  );
}

function normalizeBareHostname(rawHostname: string): string {
  const lower = rawHostname.trim().toLowerCase();
  const unwrapped = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return unwrapped.replace(/\.+$/, '');
}

function assertPublicHostnameAndLiteralIp(parsed: URL): void {
  const hostname = normalizeBareHostname(parsed.hostname);

  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new OlxError(
      `Disallowed internal hostname "${parsed.hostname}".`,
      'INVALID_PARAMETERS'
    );
  }

  if (isIPv4(hostname)) {
    if (isDisallowedIpv4(hostname)) {
      throw new OlxError(
        `Disallowed non-global or reserved IPv4 host "${parsed.hostname}".`,
        'INVALID_PARAMETERS'
      );
    }
  } else if (isIPv6(hostname) || hostname.includes(':')) {
    if (isDisallowedIpv6(hostname)) {
      throw new OlxError(
        `Disallowed non-global or reserved IPv6 host "${parsed.hostname}".`,
        'INVALID_PARAMETERS'
      );
    }
  }
}

/**
 * Validates that an image URL uses HTTPS on default port without embedded credentials
 * and does not target localhost, internal hosts, or non-global/reserved IP ranges.
 *
 * @throws {OlxError} With code `INVALID_PARAMETERS` if the URL is invalid or unsafe.
 */
export function validateImageUrl(rawUrl: string): URL {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    throw new OlxError('Image URL must be a non-empty HTTPS URL.', 'INVALID_PARAMETERS');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OlxError(`Invalid image URL: "${trimmed}"`, 'INVALID_PARAMETERS');
  }

  if (parsed.protocol !== 'https:') {
    throw new OlxError(
      `Unsupported protocol "${parsed.protocol}" for image URL. Only HTTPS is allowed.`,
      'INVALID_PARAMETERS'
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new OlxError(
      'Embedded credentials are not allowed in image URLs.',
      'INVALID_PARAMETERS'
    );
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw new OlxError(
      `Non-standard port "${parsed.port}" is not allowed in image URLs.`,
      'INVALID_PARAMETERS'
    );
  }

  assertPublicHostnameAndLiteralIp(parsed);

  return parsed;
}

function isDisallowedResolvedIp(rawIp: string): boolean {
  const normalized = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) {
    return true;
  }
  if (isIPv4(normalized)) {
    return isDisallowedIpv4(normalized);
  }
  if (isIPv6(normalized) || normalized.includes(':')) {
    return isDisallowedIpv6(normalized);
  }
  return true;
}

function findOlxErrorInChain(error: unknown, seen = new Set<unknown>()): OlxError | undefined {
  if (!error || typeof error !== 'object' || seen.has(error)) {
    return undefined;
  }
  seen.add(error);
  if (error instanceof OlxError) {
    return error;
  }
  const withCause = error as { cause?: unknown };
  return withCause.cause ? findOlxErrorInChain(withCause.cause, seen) : undefined;
}

/** Signature compatible with Node's `dns.lookup` callback API. */
export type DnsLookupFn = typeof dns.lookup;

/** Signature compatible with `dns.promises.lookup(hostname, { all: true })`. */
export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookupAll: DnsLookupAllFn = (hostname, options) =>
  dns.promises.lookup(hostname, options);

/**
 * Creates a `net.LookupFunction` wrapper that rejects any resolved private, loopback,
 * link-local, unspecified, CGNAT, multicast, ULA, or IPv4-mapped address before a socket connects.
 */
export function createSafeDnsLookup(baseLookup: DnsLookupFn = dns.lookup): LookupFunction {
  return ((
    hostname: string,
    optionsOrCallback:
      | number
      | dns.LookupOptions
      | ((
          err: NodeJS.ErrnoException | null,
          address: string | dns.LookupAddress[],
          family?: number
        ) => void),
    maybeCallback?: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number
    ) => void
  ) => {
    const callback =
      typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback;

    (baseLookup as (
      hostname: string,
      options: dns.LookupOptions,
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number
      ) => void
    ) => void)(
      hostname,
      options as dns.LookupOptions,
      (
        err: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number
      ) => {
        if (err) {
          callback(err, address, family);
          return;
        }

      if (Array.isArray(address)) {
        if (address.length === 0) {
          callback(
            new OlxError(
              `DNS lookup for "${hostname}" returned no IP addresses.`,
              'INVALID_PARAMETERS'
            ) as unknown as NodeJS.ErrnoException,
            []
          );
          return;
        }
        for (const entry of address) {
          if (!entry?.address || isDisallowedResolvedIp(entry.address)) {
            callback(
              new OlxError(
                `Disallowed resolved IP address "${String(entry?.address ?? '')}" for host "${hostname}".`,
                'INVALID_PARAMETERS'
              ) as unknown as NodeJS.ErrnoException,
              []
            );
            return;
          }
        }
        callback(null, address);
        return;
      }

      if (typeof address !== 'string' || isDisallowedResolvedIp(address)) {
        callback(
          new OlxError(
            `Disallowed resolved IP address "${String(address)}" for host "${hostname}".`,
            'INVALID_PARAMETERS'
          ) as unknown as NodeJS.ErrnoException,
          ''
        );
        return;
      }

      callback(null, address, family);
    });
  }) as LookupFunction;
}

/**
 * Resolves all DNS addresses for `rawUrl` and rejects if any resolved IP belongs to a
 * private, loopback, link-local, unspecified, CGNAT, multicast, ULA, or IPv4-mapped range.
 *
 * @throws {OlxError} With code `INVALID_PARAMETERS` if the URL or any resolved IP is disallowed.
 */
function parseDestinationUrl(rawUrl: string | URL): URL {
  if (rawUrl instanceof URL) {
    return rawUrl;
  }
  try {
    return new URL(rawUrl);
  } catch {
    throw new OlxError(`Invalid target URL: "${String(rawUrl)}"`, 'INVALID_PARAMETERS');
  }
}

/**
 * Resolves all DNS addresses for `rawUrl` and rejects if any resolved IP belongs to a
 * non-global, private, loopback, link-local, unspecified, CGNAT, multicast, ULA, or IPv4-mapped range.
 *
 * @throws {OlxError} With code `INVALID_PARAMETERS` if the URL or any resolved IP is disallowed.
 */
export async function validateResolvedHostIps(
  rawUrl: string | URL,
  lookupAll: DnsLookupAllFn = defaultDnsLookupAll,
  timeoutMs?: number
): Promise<void> {
  const parsed = parseDestinationUrl(rawUrl);
  assertPublicHostnameAndLiteralIp(parsed);

  const hostname = normalizeBareHostname(parsed.hostname);
  if (isIPv4(hostname) || isIPv6(hostname)) {
    return;
  }

  let resolved: Array<{ address: string; family: number }>;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
      if (timeoutMs <= 0) {
        throw Object.assign(new Error(`DNS resolution timed out for "${parsed.hostname}"`), {
          name: 'TimeoutError',
          code: 'ETIMEDOUT',
        });
      }
      const lookupPromise = lookupAll(hostname, { all: true });
      // Prevent late rejection from triggering an unhandledRejection if the timeout wins the race
      lookupPromise.catch(() => undefined);
      resolved = await Promise.race([
        lookupPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              Object.assign(
                new Error(`DNS resolution exceeded ${timeoutMs}ms timeout for "${parsed.hostname}"`),
                { name: 'TimeoutError', code: 'ETIMEDOUT' }
              )
            );
          }, timeoutMs);
        }),
      ]);
    } else {
      resolved = await lookupAll(hostname, { all: true });
    }
  } catch (error) {
    if (error instanceof OlxError) {
      throw error;
    }
    const errWithMeta = error as { name?: string; code?: string };
    if (errWithMeta?.name === 'TimeoutError' || errWithMeta?.code === 'ETIMEDOUT') {
      throw error;
    }
    throw new OlxError(
      `Failed to resolve host "${parsed.hostname}": ${
        error instanceof Error ? error.message : String(error)
      }`,
      'INVALID_PARAMETERS',
      { cause: error }
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new OlxError(
      `DNS lookup for "${parsed.hostname}" returned no IP addresses.`,
      'INVALID_PARAMETERS'
    );
  }

  for (const entry of resolved) {
    if (!entry?.address || isDisallowedResolvedIp(entry.address)) {
      throw new OlxError(
        `Host "${parsed.hostname}" resolved to disallowed IP address "${String(entry?.address ?? '')}".`,
        'INVALID_PARAMETERS'
      );
    }
  }
}

class OversizedTransientResponseError extends OlxApiError {
  public readonly headers?: Record<string, string | string[] | undefined>;

  constructor(
    message: string,
    statusCode: number,
    url: string,
    headers?: Record<string, string | string[] | undefined>,
    options?: ErrorOptions
  ) {
    super(message, statusCode, url, undefined, options);
    this.headers = headers;
  }
}

const DEFAULT_IMAGE_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

interface GotNativeResponse {
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  on?(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

interface GotCancelableRequest<T> extends Promise<T> {
  cancel(reason?: string): void;
  on(
    event: 'request',
    listener: (clientRequest: {
      prependOnceListener?(
        event: 'response',
        listener: (response: GotNativeResponse) => void
      ): unknown;
      once(
        event: 'response',
        listener: (response: GotNativeResponse) => void
      ): unknown;
    }) => void
  ): this;
  on(
    event: 'response',
    listener: (response: {
      statusCode?: number;
      headers?: Record<string, string | string[] | undefined>;
    }) => void
  ): this;
  on(event: 'downloadProgress', listener: (progress: { transferred: number; total?: number }) => void): this;
}

/**
 * Default transport adapter delegating to `got-scraping` with HTTP/2 and Chrome TLS impersonation.
 */
const defaultGotScrapingRequester: HttpRequester = async (
  opts: Record<string, unknown>
): Promise<RawHttpResponse> => {
  const {
    maxBytes: rawMaxBytes,
    validateRedirectUrl: rawValidateRedirectUrl,
    enforcePublicIp: rawEnforcePublicIp,
    ...gotOpts
  } = opts;

  const maxBytes =
    typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
      ? rawMaxBytes
      : undefined;
  const validateRedirectUrl =
    typeof rawValidateRedirectUrl === 'function'
      ? (rawValidateRedirectUrl as (url: string) => void)
      : undefined;
  const enforcePublicIp = rawEnforcePublicIp === true;
  const proxyUrl = typeof gotOpts.proxyUrl === 'string' && gotOpts.proxyUrl ? gotOpts.proxyUrl : undefined;
  const timeoutConfig =
    gotOpts.timeout && typeof gotOpts.timeout === 'object'
      ? ({ ...(gotOpts.timeout as Record<string, unknown>) })
      : undefined;
  const rawTimeoutMs = timeoutConfig?.request;
  const requestDeadlineAt =
    typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Date.now() + rawTimeoutMs
      : undefined;

  if (enforcePublicIp) {
    const initialTargetUrl = parseDestinationUrl(String(gotOpts.url ?? ''));
    assertPublicHostnameAndLiteralIp(initialTargetUrl);

    // Bypass got-scraping's ALPN probe and http2-wrapper so Node's https.request uses dnsLookup directly
    gotOpts.http2 = false;
    gotOpts.useHeaderGenerator = false;
    gotOpts.dnsLookup = createSafeDnsLookup();

    const currentHeaders =
      gotOpts.headers && typeof gotOpts.headers === 'object'
        ? { ...(gotOpts.headers as Record<string, string>) }
        : {};
    const hasUserAgent = Object.keys(currentHeaders).some(
      (key) => key.toLowerCase() === 'user-agent'
    );
    if (!hasUserAgent) {
      currentHeaders['User-Agent'] = DEFAULT_IMAGE_USER_AGENT;
    }
    gotOpts.headers = currentHeaders;

    if (proxyUrl) {
      const remainingPreflightMs =
        requestDeadlineAt !== undefined ? requestDeadlineAt - Date.now() : undefined;
      await validateResolvedHostIps(initialTargetUrl, defaultDnsLookupAll, remainingPreflightMs);
      if (requestDeadlineAt !== undefined) {
        const remainingRequestMs = requestDeadlineAt - Date.now();
        if (remainingRequestMs <= 0) {
          throw Object.assign(
            new Error(`Request timeout exceeded during DNS preflight for "${initialTargetUrl.hostname}"`),
            { name: 'TimeoutError', code: 'ETIMEDOUT' }
          );
        }
        gotOpts.timeout = {
          ...timeoutConfig,
          request: remainingRequestMs,
        };
      }
    }
  }

  let redirectValidationError: unknown;
  if (validateRedirectUrl || enforcePublicIp) {
    const existingHooks =
      gotOpts.hooks && typeof gotOpts.hooks === 'object'
        ? (gotOpts.hooks as Record<string, unknown>)
        : {};
    const existingBeforeRedirect = Array.isArray(existingHooks.beforeRedirect)
      ? existingHooks.beforeRedirect
      : [];
    gotOpts.hooks = {
      ...existingHooks,
      beforeRedirect: [
        ...existingBeforeRedirect,
        async (updatedOptions: { url?: URL; timeout?: { request?: number } }) => {
          const target = updatedOptions.url?.toString() ?? '';
          try {
            if (validateRedirectUrl) {
              validateRedirectUrl(target);
            }
            if (enforcePublicIp) {
              const targetUrl = parseDestinationUrl(target);
              assertPublicHostnameAndLiteralIp(targetUrl);
              if (proxyUrl) {
                const remainingMs =
                  requestDeadlineAt !== undefined ? requestDeadlineAt - Date.now() : undefined;
                await validateResolvedHostIps(targetUrl, defaultDnsLookupAll, remainingMs);
                if (requestDeadlineAt !== undefined) {
                  const remainingAfterDnsMs = requestDeadlineAt - Date.now();
                  if (remainingAfterDnsMs <= 0) {
                    throw Object.assign(
                      new Error(
                        `Request timeout exceeded before redirect to "${targetUrl.hostname}"`
                      ),
                      { name: 'TimeoutError', code: 'ETIMEDOUT' }
                    );
                  }
                  const currentHopLimit =
                    typeof updatedOptions.timeout?.request === 'number' &&
                    Number.isFinite(updatedOptions.timeout.request)
                      ? updatedOptions.timeout.request
                      : remainingAfterDnsMs;
                  updatedOptions.timeout = {
                    ...updatedOptions.timeout,
                    request: Math.min(currentHopLimit, remainingAfterDnsMs),
                  };
                }
              }
            }
          } catch (error) {
            redirectValidationError = error;
            throw error;
          }
        },
      ],
    };
  }

  const executeGot = gotScraping as unknown as (
    options: Record<string, unknown>
  ) => GotCancelableRequest<{
    statusCode: number;
    body: unknown;
    rawBody?: Buffer;
    headers: Record<string, string | string[] | undefined>;
  }>;

  const request = executeGot(gotOpts);
  let sizeLimitExceeded = false;
  let observedBytes = 0;
  let responseStatusCode: number | undefined;
  let responseHeaders: Record<string, string | string[] | undefined> | undefined;

  if (maxBytes !== undefined && typeof request.on === 'function') {
    const triggerSizeCancel = (bytes: number) => {
      if (!sizeLimitExceeded && bytes > maxBytes) {
        sizeLimitExceeded = true;
        observedBytes = bytes;
        request.cancel(`Response exceeded maximum allowed size of ${maxBytes} bytes`);
      }
    };

    request.on('request', (clientReq) => {
      responseStatusCode = undefined;
      responseHeaders = undefined;
      const onNativeResponse = (res: GotNativeResponse) => {
        responseStatusCode = res.statusCode;
        responseHeaders = res.headers;

        if (res.statusCode !== 204 && res.statusCode !== 304) {
          const rawLength = res.headers?.['content-length'] ?? res.headers?.['Content-Length'];
          const lengthVal = Array.isArray(rawLength) ? rawLength[0] : rawLength;
          if (typeof lengthVal === 'string' && /^\d+$/.test(lengthVal.trim())) {
            const declaredLength = Number.parseInt(lengthVal.trim(), 10);
            if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
              triggerSizeCancel(declaredLength);
              return;
            }
          }
        }

        // Got drains followed 30x redirect bodies without emitting downloadProgress; cap them here
        if (
          res.statusCode !== undefined &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          typeof res.on === 'function'
        ) {
          let redirectHopBytes = 0;
          res.on('data', (chunk) => {
            redirectHopBytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
            triggerSizeCancel(redirectHopBytes);
          });
        }
      };
      if (typeof clientReq?.prependOnceListener === 'function') {
        clientReq.prependOnceListener('response', onNativeResponse);
      } else if (typeof clientReq?.once === 'function') {
        clientReq.once('response', onNativeResponse);
      }
    });
    request.on('response', (res) => {
      responseStatusCode = res.statusCode;
      responseHeaders = res.headers;
    });
    request.on('downloadProgress', (progress) => {
      const transferred = progress.transferred ?? 0;
      const canUseDeclaredTotal =
        responseStatusCode !== undefined &&
        responseStatusCode !== 204 &&
        responseStatusCode !== 304;
      const declaredTotal = canUseDeclaredTotal ? (progress.total ?? 0) : 0;
      triggerSizeCancel(Math.max(transferred, declaredTotal));
    });
  }

  let response: {
    statusCode: number;
    body: unknown;
    rawBody?: Buffer;
    headers: Record<string, string | string[] | undefined>;
  };

  try {
    response = await request;
  } catch (error) {
    if (redirectValidationError) {
      throw redirectValidationError;
    }
    const chainedOlxError = findOlxErrorInChain(error);
    if (chainedOlxError) {
      throw chainedOlxError;
    }
    if (sizeLimitExceeded && maxBytes !== undefined) {
      const cancelResponse = (
        error as {
          response?: {
            statusCode?: number;
            headers?: Record<string, string | string[] | undefined>;
          };
        }
      )?.response;
      const effectiveStatus = responseStatusCode ?? cancelResponse?.statusCode;
      const effectiveHeaders = responseHeaders ?? cancelResponse?.headers;
      const targetUrl = redactSensitiveText(String(gotOpts.url ?? ''), proxyUrl);
      const message = `Response from ${targetUrl} exceeded maximum allowed size (${observedBytes} > ${maxBytes} bytes)`;
      if (effectiveStatus !== undefined && TRANSIENT_STATUS_CODES.has(effectiveStatus)) {
        throw new OversizedTransientResponseError(
          message,
          effectiveStatus,
          targetUrl,
          effectiveHeaders,
          { cause: error }
        );
      }
      throw new OlxApiError(message, 413, targetUrl, undefined, { cause: error });
    }
    throw error;
  }

  return {
    statusCode: response.statusCode,
    body: typeof response.body === 'string' ? response.body : String(response.body ?? ''),
    ...(Buffer.isBuffer(response.rawBody) ? { rawBody: response.rawBody } : {}),
    headers: response.headers,
  };
};

/**
 * Resilient HTTP/2 client tailored for OLX public and authenticated REST APIs.
 */
export class OlxHttpClient {
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly proxyUrl?: string;
  private readonly maxResponseBytes: number;
  private readonly maxImageBytes: number;
  private readonly requester: HttpRequester;
  private sessionRefreshProvider?: SessionRefreshProvider;
  private readonly sessionTokens = new Map<OlxDomain, Record<string, never>>();

  public readonly maxSockets: number;
  public readonly maxFreeSockets: number;
  public readonly keepAlive: boolean;
  public readonly httpAgent?: http.Agent;
  public readonly httpsAgent?: https.Agent;

  constructor(config: OlxHttpClientConfig = {}) {
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.maxRetries = config.maxRetries ?? 2;
    this.baseRetryDelayMs = config.baseRetryDelayMs ?? 300;
    this.proxyUrl = config.proxyUrl ?? process.env.OLX_PROXY_URL;
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    if (!Number.isFinite(this.maxResponseBytes) || this.maxResponseBytes <= 0) {
      throw new OlxError('maxResponseBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }
    if (!Number.isFinite(this.maxImageBytes) || this.maxImageBytes <= 0) {
      throw new OlxError('maxImageBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }
    this.requester = config.requester ?? defaultGotScrapingRequester;
    this.sessionRefreshProvider = config.sessionRefreshProvider;

    this.maxSockets = config.maxSockets ?? 4;
    this.maxFreeSockets = config.maxFreeSockets ?? 2;
    this.keepAlive = config.keepAlive ?? true;

    if (!this.proxyUrl) {
      this.httpAgent = new http.Agent({
        keepAlive: this.keepAlive,
        maxSockets: this.maxSockets,
        maxFreeSockets: this.maxFreeSockets,
        timeout: 60_000,
      });

      this.httpsAgent = new https.Agent({
        keepAlive: this.keepAlive,
        maxSockets: this.maxSockets,
        maxFreeSockets: this.maxFreeSockets,
        timeout: 60_000,
      });
    }
  }

  /**
   * Returns a stable per-domain session token object for `got-scraping` TLS/header session state.
   */
  private getSessionToken(domain: OlxDomain): Record<string, never> {
    let token = this.sessionTokens.get(domain);
    if (!token) {
      token = {};
      this.sessionTokens.set(domain, token);
    }
    return token;
  }

  /**
   * Returns the configured proxy URL, if any.
   */
  public getProxyUrl(): string | undefined {
    return this.proxyUrl;
  }

  /**
   * Returns the registered external session refresh provider, if any.
   */
  public getSessionRefreshProvider(): SessionRefreshProvider | undefined {
    return this.sessionRefreshProvider;
  }

  /**
   * Registers or clears the external session refresh provider hook.
   */
  public setSessionRefreshProvider(provider?: SessionRefreshProvider): void {
    this.sessionRefreshProvider = provider;
  }

  /**
   * Destroys persistent HTTP and HTTPS agents, closing open sockets and timers.
   */
  public destroy(): void {
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
    this.sessionTokens.clear();
  }

  /**
   * Alias for destroy().
   */
  public close(): void {
    this.destroy();
  }

  /**
   * Executes an HTTP request and returns the raw text body and response metadata.
   * Automatically retries transient network and 5xx/429 errors on idempotent `GET` requests.
   */
  public async requestText(options: HttpRequestOptions): Promise<RawHttpResponse> {
    const domain = options.domain ?? DEFAULT_DOMAIN;
    const domainConfig = getDomainConfig(domain);
    const method = options.method ?? 'GET';
    const normalizedMethod = method.toUpperCase();
    const maxRetries = options.maxRetries ?? (normalizedMethod === 'GET' ? this.maxRetries : 0);

    const cleanSearchParams: Record<string, string | number | boolean> = {};
    if (options.searchParams) {
      for (const [key, value] of Object.entries(options.searchParams)) {
        if (value !== undefined && value !== '') {
          cleanSearchParams[key] = value;
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': domainConfig.acceptLanguage,
      Referer: `${domainConfig.baseUrl}/`,
      Origin: domainConfig.baseUrl,
      ...options.headers,
    };

    let bodyPayload: string | undefined;
    if (options.json !== undefined) {
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
      bodyPayload = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      headers['Content-Type'] =
        headers['Content-Type'] ?? 'application/x-www-form-urlencoded;charset=UTF-8';
      bodyPayload = new URLSearchParams(options.form).toString();
    }

    const maxBytes = options.maxBytes ?? this.maxResponseBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new OlxError('maxBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }

    const requestConfig: Record<string, unknown> = {
      url: options.url,
      method,
      headers,
      http2: true,
      throwHttpErrors: false,
      sessionToken: this.getSessionToken(domain),
      maxBytes,
      timeout: {
        request: options.timeoutMs ?? this.timeoutMs,
      },
      headerGeneratorOptions: {
        browsers: [{ name: 'chrome', minVersion: 128 }],
        devices: ['desktop'],
        operatingSystems: ['windows', 'linux'],
      },
    };

    if (options.validateRedirectUrl) {
      requestConfig.validateRedirectUrl = options.validateRedirectUrl;
    }

    if (options.enforcePublicIp) {
      requestConfig.enforcePublicIp = true;
    }

    if (Object.keys(cleanSearchParams).length > 0) {
      requestConfig.searchParams = cleanSearchParams;
    }

    if (bodyPayload !== undefined) {
      requestConfig.body = bodyPayload;
    }

    if (options.followRedirect !== undefined) {
      requestConfig.followRedirect = options.followRedirect;
    }

    if (this.proxyUrl) {
      requestConfig.proxyUrl = this.proxyUrl;
    } else if (this.httpAgent && this.httpsAgent) {
      requestConfig.agent = {
        http: this.httpAgent,
        https: this.httpsAgent,
      };
    }

    const safeUrl = redactSensitiveText(options.url, this.proxyUrl);
    let attempt = 0;
    while (true) {
      try {
        logger.debug(`HTTP ${method} ${safeUrl} (attempt ${attempt + 1})`);
        const response = await this.requester(requestConfig);

        if (TRANSIENT_STATUS_CODES.has(response.statusCode) && attempt < maxRetries) {
          attempt++;
          const retryAfterHeader =
            response.headers['retry-after'] ?? response.headers['Retry-After'];
          const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
          logger.warn(
            `Transient status ${response.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
          );
          await this.sleep(delayMs);
          continue;
        }

        this.enforceResponseSizeLimit(response, maxBytes, safeUrl);
        this.inspectForBlocksAndErrors(response, domain, safeUrl);
        return response;
      } catch (error) {
        if (error instanceof OversizedTransientResponseError) {
          if (attempt < maxRetries) {
            attempt++;
            const retryAfterHeader =
              error.headers?.['retry-after'] ?? error.headers?.['Retry-After'];
            const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
            logger.warn(
              `Transient status ${error.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
            );
            await this.sleep(delayMs);
            continue;
          }
          throw new OlxApiError(error.message, error.statusCode, error.url, undefined, {
            cause: error,
          });
        }

        if (error instanceof OlxError) {
          throw error;
        }

        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = redactSensitiveText(rawMessage, this.proxyUrl);

        if (isTransientNetworkError(error) && attempt < maxRetries) {
          attempt++;
          const delayMs = this.calculateBackoffDelay(attempt);
          logger.warn(
            `Transient network error on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms: ${safeMessage}`
          );
          await this.sleep(delayMs);
          continue;
        }

        if (isTransientNetworkError(error)) {
          throw new OlxApiError(
            `Network request failed for ${safeUrl}: ${safeMessage}`,
            0,
            safeUrl,
            undefined,
            { cause: error }
          );
        }

        if (error instanceof Error && safeMessage !== error.message) {
          const sanitizedError = new Error(safeMessage, { cause: error });
          sanitizedError.name = error.name;
          const errWithCode = error as NodeJS.ErrnoException;
          if (errWithCode.code !== undefined) {
            (sanitizedError as NodeJS.ErrnoException).code = errWithCode.code;
          }
          throw sanitizedError;
        }

        throw error;
      }
    }
  }

  /**
   * Executes an HTTP request and parses the response payload as JSON (`T`).
   * Detects unexpected HTML challenge pages masquerading as HTTP 200 responses.
   */
  public async requestJson<T>(options: HttpRequestOptions): Promise<T> {
    const response = await this.requestText(options);
    const trimmed = response.body.trim();

    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw new OlxApiError(
        `Unexpected HTTP ${response.statusCode} redirect from ${options.url}`,
        response.statusCode,
        options.url,
        trimmed.slice(0, 500)
      );
    }

    if (!trimmed) {
      return {} as T;
    }

    if (/^(<!doctype html|<html|<head>)/i.test(trimmed)) {
      const domain = options.domain ?? DEFAULT_DOMAIN;
      if (domain === 'olx.in' || domain === 'olx.co.id') {
        throw new OlxGeoBlockError(domain, options.url);
      }
      throw new OlxWafError(
        options.url,
        response.statusCode,
        'Expected JSON response but received HTML challenge page'
      );
    }

    try {
      return JSON.parse(trimmed) as T;
    } catch (error) {
      throw new OlxApiError(
        `Failed to parse JSON from ${options.url}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        response.statusCode,
        options.url,
        trimmed.slice(0, 500),
        { cause: error }
      );
    }
  }

  /**
   * Downloads a listing image from OLX's CDN and returns its base64-encoded binary content
   * and resolved MIME type for inclusion in MCP `ImageContent` tool responses.
   *
   * @param url - Full HTTPS image URL on the default port (`443`).
   * @param domain - Target OLX domain used for localized `Referer`/`Origin` headers.
   * @returns Base64-encoded image payload and MIME type.
   */
  public async fetchImageAsBase64(
    url: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<FetchedImageResult> {
    const validatedUrl = validateImageUrl(url);
    const normalizedUrl = validatedUrl.toString();

    const response = await this.requestText({
      url: normalizedUrl,
      method: 'GET',
      domain,
      maxBytes: this.maxImageBytes,
      validateRedirectUrl: validateImageUrl,
      enforcePublicIp: true,
      headers: {
        Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.9,*/*;q=0.8',
      },
    });

    const buffer =
      response.rawBody !== undefined
        ? (Buffer.isBuffer(response.rawBody) ? response.rawBody : Buffer.from(response.rawBody))
        : (Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body));

    if (buffer.byteLength > this.maxImageBytes) {
      throw new OlxApiError(
        `Image payload from ${normalizedUrl} (${buffer.byteLength} bytes) exceeds maximum allowed limit of ${this.maxImageBytes} bytes`,
        response.statusCode || 413,
        normalizedUrl
      );
    }

    if (buffer.byteLength === 0) {
      throw new OlxApiError(
        `Received empty image payload (0 bytes) from ${normalizedUrl}`,
        response.statusCode,
        normalizedUrl
      );
    }

    const rawContentType =
      response.headers['content-type'] ?? response.headers['Content-Type'];
    const headerValue = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
    const parsedMime = headerValue?.split(';')[0]?.trim().toLowerCase();

    if (
      parsedMime &&
      !parsedMime.startsWith('image/') &&
      parsedMime !== 'application/octet-stream' &&
      parsedMime !== 'binary/octet-stream'
    ) {
      throw new OlxApiError(
        `Expected image content-type from ${normalizedUrl} but received "${parsedMime}"`,
        response.statusCode,
        normalizedUrl,
        response.body.slice(0, 300)
      );
    }

    if (/^\s*(<!doctype html|<html|<head>)/i.test(response.body)) {
      throw new OlxApiError(
        `Expected binary image from ${normalizedUrl} but received HTML document`,
        response.statusCode,
        normalizedUrl,
        response.body.slice(0, 300)
      );
    }

    let mimeType = 'image/jpeg';
    if (parsedMime && parsedMime.startsWith('image/')) {
      mimeType = parsedMime;
    } else if (/\.png(?:[?;#]|$)/i.test(normalizedUrl)) {
      mimeType = 'image/png';
    } else if (/\.webp(?:[?;#]|$)/i.test(normalizedUrl)) {
      mimeType = 'image/webp';
    } else if (/\.gif(?:[?;#]|$)/i.test(normalizedUrl)) {
      mimeType = 'image/gif';
    }

    return {
      url: normalizedUrl,
      base64: buffer.toString('base64'),
      mimeType,
      byteLength: buffer.byteLength,
    };
  }

  /**
   * Enforces response payload byte size limits using both declared `Content-Length`
   * and the actual decoded/buffered response byte count.
   */
  private enforceResponseSizeLimit(
    response: RawHttpResponse,
    maxBytes: number,
    safeUrl: string
  ): void {
    if (response.statusCode !== 204 && response.statusCode !== 304) {
      const rawContentLength =
        response.headers['content-length'] ?? response.headers['Content-Length'];
      const headerVal = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
      if (typeof headerVal === 'string' && /^\d+$/.test(headerVal.trim())) {
        const declaredLength = Number.parseInt(headerVal.trim(), 10);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          throw new OlxApiError(
            `Response Content-Length from ${safeUrl} (${declaredLength} bytes) exceeds maximum allowed limit of ${maxBytes} bytes`,
            response.statusCode || 413,
            safeUrl
          );
        }
      }
    }

    const bodyByteLength =
      response.rawBody !== undefined
        ? response.rawBody.byteLength
        : Buffer.byteLength(response.body ?? '', 'utf8');

    if (bodyByteLength > maxBytes) {
      throw new OlxApiError(
        `Response payload from ${safeUrl} (${bodyByteLength} bytes) exceeds maximum allowed limit of ${maxBytes} bytes`,
        response.statusCode || 413,
        safeUrl
      );
    }
  }

  /**
   * Inspects an HTTP response for Akamai geo-fencing, WAF 403 challenges, and >=400 API error bodies.
   */
  private inspectForBlocksAndErrors(
    response: RawHttpResponse,
    domain: OlxDomain,
    url: string
  ): void {
    const { statusCode, body } = response;
    const isHtmlChallenge =
      /<!doctype html|<html|<head>|<title>access denied<\/title>|reference-number/i.test(body);

    if ((domain === 'olx.in' || domain === 'olx.co.id') && isHtmlChallenge && url.includes('/api/')) {
      throw new OlxGeoBlockError(domain, url);
    }

    if (statusCode === 403 && isHtmlChallenge) {
      throw new OlxWafError(url, statusCode);
    }

    if (statusCode >= 400) {
      let detailMessage = `HTTP ${statusCode} from ${url}`;
      try {
        const parsed = JSON.parse(body) as {
          error?: { title?: string; detail?: string } | string;
          error_description?: string;
          message?: string;
        };
        if (typeof parsed.error === 'string') {
          detailMessage += `: ${parsed.error}`;
          if (parsed.error_description) {
            detailMessage += ` (${parsed.error_description})`;
          }
        } else if (parsed.error?.detail || parsed.error?.title) {
          detailMessage += `: ${parsed.error.title ?? ''} ${parsed.error.detail ?? ''}`.trim();
        } else if (parsed.message) {
          detailMessage += `: ${parsed.message}`;
        }
      } catch {
        // Non-JSON error body; retain status message
      }

      throw new OlxApiError(detailMessage, statusCode, url, body.slice(0, 1000));
    }
  }

  /**
   * Calculates backoff delay in milliseconds for the given attempt, incorporating
   * any `Retry-After` header value or exponential backoff with full jitter (capped at 10s).
   *
   * @param attempt - 1-based retry attempt number.
   * @param retryAfterHeader - Optional raw `Retry-After` header value (seconds or HTTP date).
   * @returns Delay in milliseconds (capped at 10,000ms).
   */
  public calculateBackoffDelay(
    attempt: number,
    retryAfterHeader?: string | string[] | undefined
  ): number {
    if (retryAfterHeader !== undefined) {
      const rawHeader = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
      if (typeof rawHeader === 'string' && rawHeader.trim()) {
        const trimmed = rawHeader.trim();
        const seconds = parseInt(trimmed, 10);
        if (!Number.isNaN(seconds) && seconds >= 0) {
          return Math.min(seconds * 1000, 10_000);
        }
        const parsedDate = Date.parse(trimmed);
        if (!Number.isNaN(parsedDate)) {
          const delayFromDate = parsedDate - Date.now();
          if (delayFromDate > 0) {
            return Math.min(delayFromDate, 10_000);
          }
        }
      }
    }

    if (this.baseRetryDelayMs <= 0) {
      return 0;
    }

    const exponentialDelay = this.baseRetryDelayMs * 2 ** (attempt - 1);
    const jitter = Math.floor(Math.random() * Math.min(exponentialDelay * 0.5 + 100, 450));
    return Math.min(exponentialDelay + jitter, 10_000);
  }

  /**
   * Waits for the specified delay in milliseconds before retrying.
   */
  private async sleep(delayMs: number): Promise<void> {
    if (delayMs <= 0) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  }
}
