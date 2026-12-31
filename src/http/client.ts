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
import { redactSensitiveText } from '../utils/redact.js';
import { logger } from '../utils/logger.js';
import {
  OlxApiError,
  OlxError,
  OlxGeoBlockError,
  OlxWafError,
  type OlxWafErrorDetails,
  type RetryAfterSource,
  type WafChallengeMarker,
} from './errors.js';

/** Default maximum allowed response payload size for text/JSON requests (10 MiB). */
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Default maximum allowed image download payload size (5 MiB). */
export const DEFAULT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Reject unsupported attachment targets and invalid budgets before accessing credentials. */
export function validateThreadImageRequest(
  url: string,
  domain: OlxDomain,
  remainingBytes: number
): void {
  if (!Number.isSafeInteger(remainingBytes) || remainingBytes <= 0) {
    throw new OlxError('Invalid attachment byte budget.', 'INVALID_PARAMETERS');
  }
  const base = getDomainConfig(domain).baseUrl;
  // Partner responses may use UUIDs even when read_thread received a numeric ID.
  const route = /^\/api\/partner\/threads\/[\da-f-]+\/messages\/[\da-f-]+\/attachments\/\d+$/i;
  if (!url.startsWith(base) || !route.test(url.slice(base.length))) {
    throw new OlxError('Invalid Partner attachment URL.', 'INVALID_PARAMETERS');
  }
}

/** Default maximum WAF circuit-breaker cooldown duration in milliseconds (5 minutes). */
export const DEFAULT_WAF_COOLDOWN_MS = 300_000;

/** Progressive WAF circuit-breaker cooldown ladder in milliseconds (30s -> 120s -> 300s). */
export const DEFAULT_WAF_COOLDOWN_STEPS_MS = [30_000, 120_000, 300_000] as const;

/** Default maximum concurrent open sockets per origin for HTTP connection pooling. */
export const DEFAULT_MAX_SOCKETS = 4;

/** Default maximum free idle sockets kept open per origin for HTTP connection pooling. */
export const DEFAULT_MAX_FREE_SOCKETS = 2;

/** Default minimum interval between consecutive requests to the same host (0 = non-serializing). */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 0;

/** Maximum random jitter added when serialized per-host pacing (`minRequestIntervalMs > 0`) is enabled. */
export const DEFAULT_PACING_JITTER_MS = 150;

/** Default rolling 60-second per-host request cap when using the live transport requester. */
export const DEFAULT_MAX_REQUESTS_PER_MINUTE = 60;

/** Minimum allowed environment-configured HTTP request timeout in milliseconds (1s). */
export const MIN_HTTP_TIMEOUT_MS = 1_000;

/** Maximum allowed environment-configured HTTP request timeout in milliseconds (120s). */
export const MAX_HTTP_TIMEOUT_MS = 120_000;

/** Maximum number of per-host pacing state entries retained in memory. */
export const MAX_HOST_PACING_ENTRIES = 256;

/** Idle time-to-live in milliseconds before an inactive host pacing entry is eligible for pruning (5m). */
export const HOST_PACING_IDLE_TTL_MS = 5 * 60_000;

const MAX_PACING_WAIT_MS = 30_000;

const RATE_LIMIT_WINDOW_MS = 60_000;
const MIN_WAF_RETRY_AFTER_MS = 5_000;
const MAX_WAF_RETRY_AFTER_MS = 600_000;
const MAX_UPSTREAM_RETRY_AFTER_LENGTH = 128;
const MAX_TIMER_MS = 2_147_483_647;

const HTML_CHALLENGE_PATTERN =
  /<!doctype html|<html|<head>|<title>access denied<\/title>|reference-number/i;
const JSON_HTML_START_PATTERN = /^(<!doctype html|<html|<head>)/i;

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
  /** Bypass pre-request WAF circuit-breaker check (e.g., explicit `--probe-network` diagnostics). */
  bypassWafCheck?: boolean;
  /** Do not trip the domain-wide WAF circuit breaker if this request encounters a challenge. */
  skipWafBreakerTrip?: boolean;
  /** Optional AbortSignal to cancel pacing waits, sleep timers, and transport requests. */
  signal?: AbortSignal;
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
  /** Optional final URL after redirects. */
  url?: string;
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
  /** Minimum per-host delay between requests in ms (default: `0`, `>0` serializes per host). */
  minRequestIntervalMs?: number;
  /** Max requests per host per rolling 60s window (`0` disables; defaults to `60` live or `0` with injected requester). */
  maxRequestsPerMinute?: number;
  /** Max WAF circuit-breaker cooldown cap in milliseconds (default: `300000`). */
  wafCooldownMs?: number;
  /** Progressive WAF cooldown steps in milliseconds (default: `[30000, 120000, 300000]`). */
  wafCooldownStepsMs?: readonly number[];
  /** Optional HTTP/HTTPS/SOCKS proxy URL (defaults to `process.env.OLX_PROXY_URL`). */
  proxyUrl?: string;
  /** Maximum response payload size in bytes for text/JSON requests (default: 10 MiB). */
  maxResponseBytes?: number;
  /** Maximum image payload size in bytes for `fetchImageAsBase64` (default: 5 MiB). */
  maxImageBytes?: number;
  /** Whether to verify TLS server certificates (`true` by default). Set `false` only for controlled test environments. */
  rejectUnauthorized?: boolean;
  /** Optional external session refresh provider hook. */
  sessionRefreshProvider?: SessionRefreshProvider;
  /** Custom transport requester function (used for deterministic mocking in tests). */
  requester?: HttpRequester;
}

/** Alias for `OlxHttpClientConfig`. */
export type OlxHttpClientOptions = OlxHttpClientConfig;

/**
 * Per-domain WAF circuit-breaker diagnostic snapshot.
 */
export interface WafStatus {
  readonly domain: OlxDomain;
  readonly blocked: boolean;
  readonly blockedUntil?: string;
  readonly retryAfterMs?: number;
  readonly strikeCount?: number;
  readonly lastStatusCode?: number;
  readonly lastMarker?: WafChallengeMarker;
  readonly lastRetryAfterSource?: RetryAfterSource;
  readonly lastUpstreamRetryAfter?: string;
  readonly lastBlockedAt?: string;
}

/**
 * Per-domain rate-limit and pacing diagnostic snapshot.
 */
export interface RateLimitStatus {
  readonly domain: OlxDomain;
  readonly minRequestIntervalMs: number;
  readonly maxRequestsPerMinute: number;
  readonly recentRequestsInWindow: number;
  readonly queuedRequests: number;
}

/**
 * Detects OLX WAF / anti-bot interstitial challenges (`403` / `429` HTML or vendor
 * challenge pages, or `HTTP 200` unambiguous interstitials) while avoiding false
 * positives on plain JSON 403/429 responses and legitimate `__PRERENDERED_STATE__` HTML.
 */
export function detectWafChallenge(
  statusCode: number,
  body: string
): { reason: string; marker: WafChallengeMarker } | undefined {
  const lower = body.toLowerCase();

  if (statusCode === 200) {
    if (lower.includes('__prerendered_state__')) {
      return undefined;
    }
    if (
      lower.includes('attention required! | cloudflare') ||
      (lower.includes('just a moment...') && lower.includes('cloudflare'))
    ) {
      return {
        reason: 'Cloudflare interstitial challenge on HTTP 200',
        marker: 'cloudflare',
      };
    }
    if (lower.includes('awswaf')) {
      return {
        reason: 'AWS WAF interstitial challenge on HTTP 200',
        marker: 'cloudfront',
      };
    }
    if (lower.includes('captcha-delivery')) {
      return {
        reason: 'CAPTCHA interstitial challenge on HTTP 200',
        marker: 'captcha',
      };
    }
    return undefined;
  }

  if (statusCode !== 403 && statusCode !== 429) {
    return undefined;
  }

  const trimmedStart = body.trimStart();
  const looksLikeJson = trimmedStart.startsWith('{') || trimmedStart.startsWith('[');
  const isHtml =
    !looksLikeJson &&
    /<!doctype html|<html|<head>|<title>|access denied|reference-number/i.test(body);
  const hasVendorInterstitial =
    lower.includes('attention required! | cloudflare') ||
    lower.includes('cf-chl-') ||
    lower.includes('cf-turnstile') ||
    lower.includes('x-amzn-waf') ||
    lower.includes('generated by cloudfront') ||
    lower.includes('akamaighost') ||
    lower.includes('captcha-delivery') ||
    lower.includes('awswaf') ||
    lower.includes('g-recaptcha') ||
    lower.includes('hcaptcha');

  if (!isHtml && !hasVendorInterstitial) {
    return undefined;
  }

  if (
    lower.includes('cloudflare') ||
    lower.includes('cf-chl') ||
    lower.includes('cf-turnstile')
  ) {
    return {
      reason: `Cloudflare WAF challenge on HTTP ${statusCode}`,
      marker: 'cloudflare',
    };
  }

  if (
    lower.includes('cloudfront') ||
    lower.includes('x-amzn-waf') ||
    lower.includes('generated by cloudfront') ||
    lower.includes('awswaf')
  ) {
    return {
      reason: `CloudFront WAF challenge on HTTP ${statusCode}`,
      marker: 'cloudfront',
    };
  }

  if (
    lower.includes('akamai') ||
    lower.includes('akamaighost') ||
    (lower.includes('access denied') && lower.includes('reference'))
  ) {
    return {
      reason: `Akamai WAF challenge on HTTP ${statusCode}`,
      marker: 'akamai',
    };
  }

  if (
    lower.includes('captcha') ||
    lower.includes('recaptcha') ||
    lower.includes('hcaptcha')
  ) {
    return {
      reason: `CAPTCHA WAF challenge on HTTP ${statusCode}`,
      marker: 'captcha',
    };
  }

  if (statusCode === 403) {
    return {
      reason: 'HTML challenge on HTTP 403',
      marker: 'html_403_challenge',
    };
  }

  return {
    reason: 'HTML challenge on HTTP 429',
    marker: 'html_429_challenge',
  };
}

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

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function hasHeader(headers: Record<string, string>, targetName: string): boolean {
  const lower = targetName.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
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

  throwIfAborted(gotOpts.signal as AbortSignal | undefined);

  const executeGot = gotScraping as unknown as (
    options: Record<string, unknown>
  ) => GotCancelableRequest<{
    statusCode: number;
    body: unknown;
    rawBody?: Buffer;
    headers: Record<string, string | string[] | undefined>;
    url?: string;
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
    url?: string;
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
    ...(response.url ? { url: response.url } : {}),
  };
};

interface HostPacingState {
  queue: Promise<unknown>;
  lastRequestCompletedAt: number;
  nextAllowedAt: number;
  requestTimestamps: number[];
  queuedRequests: number;
}

interface WafDomainState {
  blockedUntil?: number;
  strikeCount: number;
  lastStatusCode?: number;
  lastMarker?: WafChallengeMarker;
  lastRetryAfterSource?: RetryAfterSource;
  lastUpstreamRetryAfter?: string;
  lastBlockedAt?: number;
}

function parseNonNegativeIntEnv(envName: string): number | undefined {
  const raw = process.env[envName]?.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    logger.warn(`Ignoring invalid ${envName}; expected a non-negative integer`);
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    logger.warn(`Ignoring invalid ${envName}; expected a non-negative integer`);
    return undefined;
  }
  return Math.min(parsed, MAX_TIMER_MS);
}

function parsePositiveIntEnv(envName: string): number | undefined {
  const raw = process.env[envName]?.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    logger.warn(`Ignoring invalid ${envName}; expected a positive integer`);
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger.warn(`Ignoring invalid ${envName}; expected a positive integer`);
    return undefined;
  }
  return Math.min(parsed, MAX_TIMER_MS);
}

/**
 * Resilient HTTP/2 client tailored for OLX public and authenticated REST APIs,
 * with per-host pacing, rolling 60s window governor, SSRF protections, and
 * adaptive per-domain WAF circuit-breaker cooldowns.
 */
export class OlxHttpClient {
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly minRequestIntervalMs: number;
  private readonly maxRequestsPerMinute: number;
  private readonly proxyUrl?: string;
  private readonly wafCooldownMs: number;
  private readonly wafCooldownStepsMs: readonly number[];
  private readonly maxResponseBytes: number;
  private readonly maxImageBytes: number;
  private readonly rejectUnauthorized: boolean;
  private readonly requester: HttpRequester;
  private sessionRefreshProvider?: SessionRefreshProvider;
  private readonly sessionTokens = new Map<OlxDomain, Record<string, never>>();
  private readonly wafState = new Map<OlxDomain, WafDomainState>();
  private readonly hostPacing = new Map<string, HostPacingState>();
  private readonly activeSleepTimers = new Set<{
    timer: ReturnType<typeof setTimeout>;
    reject: (error: Error) => void;
  }>();
  private destroyGeneration = 0;

  public readonly maxSockets: number;
  public readonly maxFreeSockets: number;
  public readonly keepAlive: boolean;
  public readonly httpAgent?: http.Agent;
  public readonly httpsAgent?: https.Agent;

  constructor(config: OlxHttpClientConfig = {}) {
    const rawEnvTimeout = parsePositiveIntEnv('OLX_HTTP_TIMEOUT_MS');
    let clampedEnvTimeout: number | undefined;
    if (rawEnvTimeout !== undefined) {
      if (rawEnvTimeout < MIN_HTTP_TIMEOUT_MS || rawEnvTimeout > MAX_HTTP_TIMEOUT_MS) {
        clampedEnvTimeout = Math.min(
          Math.max(rawEnvTimeout, MIN_HTTP_TIMEOUT_MS),
          MAX_HTTP_TIMEOUT_MS
        );
        logger.warn(
          `OLX_HTTP_TIMEOUT_MS=${rawEnvTimeout} is outside [${MIN_HTTP_TIMEOUT_MS}, ${MAX_HTTP_TIMEOUT_MS}]; clamping to ${clampedEnvTimeout}ms`
        );
      } else {
        clampedEnvTimeout = rawEnvTimeout;
      }
    }
    const envMinIntervalMs = parseNonNegativeIntEnv('OLX_MIN_REQUEST_INTERVAL_MS');
    const envMaxRpm = parseNonNegativeIntEnv('OLX_MAX_REQUESTS_PER_MINUTE');
    const envWafCooldownMs = parsePositiveIntEnv('OLX_WAF_COOLDOWN_MS');

    this.timeoutMs = config.timeoutMs ?? clampedEnvTimeout ?? 15_000;
    this.maxRetries = config.maxRetries ?? 2;
    this.baseRetryDelayMs = config.baseRetryDelayMs ?? 300;
    this.minRequestIntervalMs =
      config.minRequestIntervalMs !== undefined && Number.isFinite(config.minRequestIntervalMs)
        ? Math.min(Math.max(0, Math.floor(config.minRequestIntervalMs)), MAX_TIMER_MS)
        : (envMinIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS);

    if (
      config.maxRequestsPerMinute !== undefined &&
      Number.isFinite(config.maxRequestsPerMinute)
    ) {
      this.maxRequestsPerMinute = Math.min(
        Math.max(0, Math.floor(config.maxRequestsPerMinute)),
        MAX_TIMER_MS
      );
    } else if (envMaxRpm !== undefined) {
      this.maxRequestsPerMinute = envMaxRpm;
    } else {
      this.maxRequestsPerMinute =
        config.requester !== undefined ? 0 : DEFAULT_MAX_REQUESTS_PER_MINUTE;
    }

    const rawProxyUrl = (config.proxyUrl ?? process.env.OLX_PROXY_URL)?.trim();
    this.proxyUrl = rawProxyUrl ? rawProxyUrl : undefined;
    this.wafCooldownMs =
      config.wafCooldownMs !== undefined &&
      Number.isFinite(config.wafCooldownMs) &&
      config.wafCooldownMs > 0
        ? Math.min(Math.max(1, Math.floor(config.wafCooldownMs)), MAX_TIMER_MS)
        : (envWafCooldownMs ?? DEFAULT_WAF_COOLDOWN_MS);

    const normalizedSteps = config.wafCooldownStepsMs
      ?.filter((step) => Number.isFinite(step) && step > 0)
      .map((step) => Math.min(Math.max(1, Math.floor(step)), MAX_TIMER_MS));
    this.wafCooldownStepsMs =
      normalizedSteps && normalizedSteps.length > 0
        ? normalizedSteps
        : DEFAULT_WAF_COOLDOWN_STEPS_MS;

    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxImageBytes = config.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    this.rejectUnauthorized = config.rejectUnauthorized ?? true;
    if (!Number.isFinite(this.maxResponseBytes) || this.maxResponseBytes <= 0) {
      throw new OlxError('maxResponseBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }
    if (!Number.isFinite(this.maxImageBytes) || this.maxImageBytes <= 0) {
      throw new OlxError('maxImageBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }
    this.requester = config.requester ?? defaultGotScrapingRequester;
    this.sessionRefreshProvider = config.sessionRefreshProvider;

    this.maxSockets = config.maxSockets ?? DEFAULT_MAX_SOCKETS;
    this.maxFreeSockets = config.maxFreeSockets ?? DEFAULT_MAX_FREE_SOCKETS;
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
   * Returns the current WAF circuit-breaker status for `domain`.
   */
  public getWafStatus(domain: OlxDomain = DEFAULT_DOMAIN): WafStatus {
    const state = this.wafState.get(domain);
    if (!state) {
      return { domain, blocked: false };
    }

    const now = Date.now();
    const isBlocked = state.blockedUntil !== undefined && state.blockedUntil > now;
    if (!isBlocked && state.blockedUntil !== undefined) {
      state.blockedUntil = undefined;
    }

    return {
      domain,
      blocked: isBlocked,
      ...(isBlocked && state.blockedUntil !== undefined
        ? {
            blockedUntil: new Date(state.blockedUntil).toISOString(),
            retryAfterMs: state.blockedUntil - now,
          }
        : {}),
      ...(state.strikeCount > 0 ? { strikeCount: state.strikeCount } : {}),
      ...(state.lastStatusCode !== undefined ? { lastStatusCode: state.lastStatusCode } : {}),
      ...(state.lastMarker !== undefined ? { lastMarker: state.lastMarker } : {}),
      ...(state.lastRetryAfterSource !== undefined
        ? { lastRetryAfterSource: state.lastRetryAfterSource }
        : {}),
      ...(state.lastUpstreamRetryAfter !== undefined
        ? { lastUpstreamRetryAfter: state.lastUpstreamRetryAfter }
        : {}),
      ...(state.lastBlockedAt !== undefined
        ? { lastBlockedAt: new Date(state.lastBlockedAt).toISOString() }
        : {}),
    };
  }

  /**
   * Returns aggregated per-domain rate-limit and pacing diagnostics across all matching
   * subdomain hosts (`host === domain || host.endsWith('.' + domain)`).
   */
  public getRateLimitStatus(domain: OlxDomain = DEFAULT_DOMAIN): RateLimitStatus {
    const now = Date.now();
    let recentRequestsInWindow = 0;
    let queuedRequests = 0;
    const suffix = `.${domain}`;

    for (const [host, state] of this.hostPacing.entries()) {
      if (host === domain || host.endsWith(suffix)) {
        this.pruneRequestTimestamps(state, now);
        recentRequestsInWindow += state.requestTimestamps.length;
        queuedRequests += state.queuedRequests;
      }
    }

    return {
      domain,
      minRequestIntervalMs: this.minRequestIntervalMs,
      maxRequestsPerMinute: this.maxRequestsPerMinute,
      recentRequestsInWindow,
      queuedRequests,
    };
  }

  /**
   * Clears any active or historical WAF circuit-breaker state for `domain` (or all domains).
   */
  public clearWafCooldown(domain?: OlxDomain): void {
    if (domain) {
      this.wafState.delete(domain);
    } else {
      this.wafState.clear();
    }
  }

  /**
   * Destroys persistent HTTP and HTTPS agents, closing open sockets and cancelling pending sleep timers.
   */
  public destroy(): void {
    this.destroyGeneration += 1;
    for (const entry of this.activeSleepTimers) {
      clearTimeout(entry.timer);
      entry.reject(new OlxError('HTTP client has been destroyed', 'OLX_HTTP_DESTROYED'));
    }
    this.activeSleepTimers.clear();
    this.hostPacing.clear();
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

  private resolvePacingHost(rawUrl: string, fallbackDomain: OlxDomain): string {
    try {
      const parsed = new URL(rawUrl);
      const normalized = normalizeBareHostname(parsed.hostname);
      if (normalized) {
        return normalized;
      }
    } catch {
      // Fall back to domain when URL cannot be parsed
    }
    return fallbackDomain;
  }

  private getHostPacingState(host: string): HostPacingState {
    const existing = this.hostPacing.get(host);
    if (existing) {
      this.hostPacing.delete(host);
      this.hostPacing.set(host, existing);
      return existing;
    }

    if (this.hostPacing.size >= MAX_HOST_PACING_ENTRIES) {
      const now = Date.now();
      for (const [candidateHost, entry] of this.hostPacing.entries()) {
        if (entry.queuedRequests !== 0) {
          continue;
        }
        this.pruneRequestTimestamps(entry, now);
        if (
          entry.requestTimestamps.length === 0 &&
          entry.nextAllowedAt <= now &&
          now - entry.lastRequestCompletedAt >= HOST_PACING_IDLE_TTL_MS
        ) {
          this.hostPacing.delete(candidateHost);
        }
      }
    }

    if (this.hostPacing.size >= MAX_HOST_PACING_ENTRIES) {
      for (const [candidateHost, entry] of this.hostPacing.entries()) {
        if (entry.queuedRequests === 0) {
          this.hostPacing.delete(candidateHost);
          if (this.hostPacing.size < MAX_HOST_PACING_ENTRIES) {
            break;
          }
        }
      }
    }

    const state: HostPacingState = {
      queue: Promise.resolve(),
      lastRequestCompletedAt: 0,
      nextAllowedAt: 0,
      requestTimestamps: [],
      queuedRequests: 0,
    };
    this.hostPacing.set(host, state);
    return state;
  }

  private pruneRequestTimestamps(state: HostPacingState, nowMs: number): void {
    const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
    while (state.requestTimestamps.length > 0 && state.requestTimestamps[0]! <= cutoff) {
      state.requestTimestamps.shift();
    }
  }

  private sanitizeRetryAfterRaw(
    retryAfterHeader?: string | string[] | undefined
  ): string | undefined {
    const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    if (typeof raw !== 'string') {
      return undefined;
    }
    const stripped = raw
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, ' ')
      .replace(/\u001b[@-_]/g, ' ')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ');
    const sanitized = redactSensitiveText(stripped, this.proxyUrl)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!sanitized) {
      return undefined;
    }
    return sanitized.length <= MAX_UPSTREAM_RETRY_AFTER_LENGTH
      ? sanitized
      : sanitized.slice(0, MAX_UPSTREAM_RETRY_AFTER_LENGTH);
  }

  private parseRetryAfterHeader(
    retryAfterHeader: string | string[] | undefined,
    nowMs: number,
    minMs: number,
    maxMs: number
  ): { rawValue?: string; delayMs?: number } {
    const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    if (typeof raw !== 'string' || !raw.trim()) {
      return {};
    }

    const trimmed = raw.trim();
    const rawValue = this.sanitizeRetryAfterRaw(trimmed);

    if (/^\d+$/.test(trimmed)) {
      const seconds = Number.parseInt(trimmed, 10);
      if (seconds > 0) {
        const rawMs = seconds * 1000;
        const clampedMs = Number.isFinite(rawMs)
          ? Math.min(Math.max(rawMs, minMs), maxMs)
          : maxMs;
        return { rawValue, delayMs: clampedMs };
      }
      return { rawValue };
    }

    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      const deltaMs = parsedDate - nowMs;
      if (deltaMs > 0) {
        return { rawValue, delayMs: Math.min(Math.max(deltaMs, minMs), maxMs) };
      }
    }

    return { rawValue };
  }

  private advanceHostPacingFloor(
    host: string,
    retryAfterHeader?: string | string[] | undefined
  ): void {
    const now = Date.now();
    const parsed = this.parseRetryAfterHeader(retryAfterHeader, now, 0, MAX_WAF_RETRY_AFTER_MS);
    if (parsed.delayMs !== undefined && parsed.delayMs > 0) {
      const state = this.getHostPacingState(host);
      state.nextAllowedAt = Math.max(state.nextAllowedAt, now + parsed.delayMs);
    }
  }

  private assertWafNotBlocked(domain: OlxDomain, rawUrl: string): void {
    const waf = this.getWafStatus(domain);
    if (!waf.blocked) {
      return;
    }
    const safeUrl = redactSensitiveText(rawUrl, this.proxyUrl);
    const meta: OlxWafErrorDetails = {
      source: 'circuit_breaker',
      ...(waf.lastMarker !== undefined ? { marker: waf.lastMarker } : {}),
      ...(waf.lastRetryAfterSource !== undefined
        ? { retryAfterSource: waf.lastRetryAfterSource }
        : {}),
      ...(waf.lastUpstreamRetryAfter !== undefined
        ? { upstreamRetryAfter: waf.lastUpstreamRetryAfter }
        : {}),
      ...(waf.strikeCount !== undefined ? { strikeCount: waf.strikeCount } : {}),
    };
    throw new OlxWafError(
      safeUrl,
      429,
      'WAF circuit breaker cooldown active',
      waf.retryAfterMs,
      meta
    );
  }

  private tripWafBreaker(params: {
    domain: OlxDomain;
    url: string;
    statusCode: number;
    reason: string;
    marker: WafChallengeMarker;
    retryAfterHeader?: string | string[] | undefined;
    usedAuthToken: boolean;
  }): OlxWafError {
    const now = Date.now();
    const existing = this.wafState.get(params.domain);
    const strikeCount = (existing?.strikeCount ?? 0) + 1;

    const stepIndex = Math.min(strikeCount - 1, this.wafCooldownStepsMs.length - 1);
    const rawStepMs = this.wafCooldownStepsMs[stepIndex] ?? this.wafCooldownMs;
    const ladderMs = Math.min(rawStepMs, this.wafCooldownMs);

    const parsedHeader = this.parseRetryAfterHeader(
      params.retryAfterHeader,
      now,
      MIN_WAF_RETRY_AFTER_MS,
      MAX_WAF_RETRY_AFTER_MS
    );

    let cooldownMs: number;
    let retryAfterSource: RetryAfterSource;
    if (parsedHeader.delayMs !== undefined) {
      if (strikeCount === 1) {
        cooldownMs = parsedHeader.delayMs;
        retryAfterSource = 'header';
      } else if (parsedHeader.delayMs >= ladderMs) {
        cooldownMs = parsedHeader.delayMs;
        retryAfterSource = 'header';
      } else {
        cooldownMs = ladderMs;
        retryAfterSource = 'fallback';
      }
    } else {
      cooldownMs = ladderMs;
      retryAfterSource = 'fallback';
    }

    this.wafState.set(params.domain, {
      blockedUntil: now + cooldownMs,
      strikeCount,
      lastStatusCode: params.statusCode,
      lastMarker: params.marker,
      lastRetryAfterSource: retryAfterSource,
      ...(parsedHeader.rawValue !== undefined
        ? { lastUpstreamRetryAfter: parsedHeader.rawValue }
        : {}),
      lastBlockedAt: now,
    });

    const meta: OlxWafErrorDetails = {
      source: 'upstream',
      marker: params.marker,
      retryAfterSource,
      ...(parsedHeader.rawValue !== undefined
        ? { upstreamRetryAfter: parsedHeader.rawValue }
        : {}),
      usedAuthToken: params.usedAuthToken,
      strikeCount,
    };

    return new OlxWafError(params.url, params.statusCode, params.reason, cooldownMs, meta);
  }

  private isGeoBlockedResponse(
    domain: OlxDomain,
    currentUrl: string,
    statusCode: number,
    body: string,
    expectJson: boolean
  ): boolean {
    if (domain !== 'olx.in' && domain !== 'olx.co.id') {
      return false;
    }
    if (HTML_CHALLENGE_PATTERN.test(body) && currentUrl.includes('/api/')) {
      return true;
    }
    if (expectJson && statusCode >= 200 && statusCode < 300 && JSON_HTML_START_PATTERN.test(body.trim())) {
      return true;
    }
    return false;
  }

  private assertNotDestroyed(expectedDestroyGen: number): void {
    if (this.destroyGeneration !== expectedDestroyGen) {
      throw new OlxError('HTTP client has been destroyed', 'OLX_HTTP_DESTROYED');
    }
  }

  private async runWithPacing<T>(
    host: string,
    domain: OlxDomain,
    url: string,
    bypassWafCheck: boolean,
    expectedDestroyGen: number,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    operation: () => Promise<T>
  ): Promise<T> {
    const state = this.getHostPacingState(host);
    const validTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : this.timeoutMs;
    const maxPacingWaitMs = Math.min(validTimeoutMs, MAX_PACING_WAIT_MS);

    // Non-serializing path when minRequestIntervalMs === 0: preserves concurrent maxSockets pooling
    // while atomically enforcing both nextAllowedAt floors and rolling 60s maxRequestsPerMinute.
    if (this.minRequestIntervalMs <= 0) {
      state.queuedRequests += 1;
      try {
        while (true) {
          this.assertNotDestroyed(expectedDestroyGen);
          throwIfAborted(signal);
          if (!bypassWafCheck) {
            this.assertWafNotBlocked(domain, url);
          }

          const now = Date.now();
          this.pruneRequestTimestamps(state, now);
          const floorWaitMs = bypassWafCheck ? 0 : Math.max(0, state.nextAllowedAt - now);
          if (!bypassWafCheck && floorWaitMs > maxPacingWaitMs) {
            throw new OlxApiError(
              `Host ${host} is rate-limited (Retry-After wait ${floorWaitMs}ms exceeds ${maxPacingWaitMs}ms cap)`,
              429,
              redactSensitiveText(url, this.proxyUrl)
            );
          }

          let waitMs = floorWaitMs;

          if (this.maxRequestsPerMinute > 0) {
            if (state.requestTimestamps.length >= this.maxRequestsPerMinute) {
              const oldest = state.requestTimestamps[0]!;
              const windowWaitMs = oldest + RATE_LIMIT_WINDOW_MS - now;
              if (windowWaitMs > 0) {
                waitMs = Math.max(waitMs, windowWaitMs);
              }
            }
          }

          if (waitMs <= 0) {
            state.requestTimestamps.push(now);
            break;
          }

          await this.sleep(waitMs, expectedDestroyGen, signal);
        }

        this.assertNotDestroyed(expectedDestroyGen);
        throwIfAborted(signal);
        if (!bypassWafCheck) {
          this.assertWafNotBlocked(domain, url);
        }
        return await operation();
      } finally {
        state.queuedRequests = Math.max(0, state.queuedRequests - 1);
      }
    }

    // Serialized per-host queue when minRequestIntervalMs > 0
    state.queuedRequests += 1;

    const run = async (): Promise<T> => {
      try {
        this.assertNotDestroyed(expectedDestroyGen);
        throwIfAborted(signal);
        const jitterMs = Math.floor(Math.random() * (DEFAULT_PACING_JITTER_MS + 1));
        const initialNow = Date.now();
        const needsIntervalWait =
          state.lastRequestCompletedAt > 0 &&
          initialNow - state.lastRequestCompletedAt < this.minRequestIntervalMs;
        const minNextByIntervalAt = needsIntervalWait
          ? state.lastRequestCompletedAt + this.minRequestIntervalMs + jitterMs
          : 0;

        while (true) {
          this.assertNotDestroyed(expectedDestroyGen);
          throwIfAborted(signal);
          if (!bypassWafCheck) {
            this.assertWafNotBlocked(domain, url);
          }

          const now = Date.now();
          let waitMs = 0;

          if (minNextByIntervalAt > now) {
            waitMs = Math.max(waitMs, minNextByIntervalAt - now);
          }

          if (!bypassWafCheck && state.nextAllowedAt > now) {
            const floorWaitMs = state.nextAllowedAt - now;
            if (floorWaitMs > maxPacingWaitMs) {
              throw new OlxApiError(
                `Host ${host} is rate-limited (Retry-After wait ${floorWaitMs}ms exceeds ${maxPacingWaitMs}ms cap)`,
                429,
                redactSensitiveText(url, this.proxyUrl)
              );
            }
            waitMs = Math.max(waitMs, floorWaitMs);
          }

          if (this.maxRequestsPerMinute > 0) {
            this.pruneRequestTimestamps(state, now);
            if (state.requestTimestamps.length >= this.maxRequestsPerMinute) {
              const oldest = state.requestTimestamps[0]!;
              const windowWaitMs = oldest + RATE_LIMIT_WINDOW_MS - now;
              if (windowWaitMs > 0) {
                waitMs = Math.max(waitMs, windowWaitMs);
              }
            }
          }

          if (waitMs <= 0) {
            break;
          }

          await this.sleep(waitMs, expectedDestroyGen, signal);
        }

        this.assertNotDestroyed(expectedDestroyGen);
        throwIfAborted(signal);
        if (!bypassWafCheck) {
          this.assertWafNotBlocked(domain, url);
        }

        const execNow = Date.now();
        this.pruneRequestTimestamps(state, execNow);
        state.requestTimestamps.push(execNow);

        try {
          return await operation();
        } finally {
          state.lastRequestCompletedAt = Date.now();
        }
      } finally {
        state.queuedRequests = Math.max(0, state.queuedRequests - 1);
      }
    };

    const next = state.queue.then(run, run);
    state.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * Executes an HTTP request and returns the raw text body and response metadata.
   * Automatically retries transient network and 5xx/429 errors on idempotent `GET` requests.
   */
  public async requestText(options: HttpRequestOptions): Promise<RawHttpResponse> {
    return this.executeTextRequest(options, false);
  }

  private async executeTextRequest(
    options: HttpRequestOptions,
    expectJson: boolean
  ): Promise<RawHttpResponse> {
    const domain = options.domain ?? DEFAULT_DOMAIN;
    const domainConfig = getDomainConfig(domain);
    const method = options.method ?? 'GET';
    const normalizedMethod = method.toUpperCase();
    const maxRetries = options.maxRetries ?? (normalizedMethod === 'GET' ? this.maxRetries : 0);
    const startDestroyGen = this.destroyGeneration;

    this.assertNotDestroyed(startDestroyGen);
    throwIfAborted(options.signal);

    if (!options.bypassWafCheck) {
      this.assertWafNotBlocked(domain, options.url);
    }

    const cleanSearchParams: Record<string, string | number | boolean> = {};
    if (options.searchParams) {
      for (const [key, value] of Object.entries(options.searchParams)) {
        if (value !== undefined && value !== '') {
          cleanSearchParams[key] = value;
        }
      }
    }

    const isExternalFetch = Boolean(options.enforcePublicIp);
    const headers: Record<string, string> = {
      ...options.headers,
    };

    if (expectJson && !hasHeader(headers, 'accept')) {
      headers.Accept = 'application/json, text/plain, */*';
    }
    if (!hasHeader(headers, 'accept-language')) {
      headers['Accept-Language'] = domainConfig.acceptLanguage;
    }
    if (!isExternalFetch && !hasHeader(headers, 'referer')) {
      headers.Referer = `${domainConfig.baseUrl}/`;
    }
    if (
      normalizedMethod !== 'GET' &&
      normalizedMethod !== 'HEAD' &&
      !isExternalFetch &&
      !hasHeader(headers, 'origin')
    ) {
      headers.Origin = domainConfig.baseUrl;
    }

    let bodyPayload: string | undefined;
    if (options.json !== undefined) {
      if (!hasHeader(headers, 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      bodyPayload = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      if (!hasHeader(headers, 'content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
      bodyPayload = new URLSearchParams(options.form).toString();
    }

    const maxBytes = options.maxBytes ?? this.maxResponseBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new OlxError('maxBytes must be a positive finite number.', 'INVALID_PARAMETERS');
    }

    const effectiveTimeoutMs = options.timeoutMs ?? this.timeoutMs;
    const requestConfig: Record<string, unknown> = {
      url: options.url,
      method,
      headers,
      http2: true,
      https: {
        rejectUnauthorized: this.rejectUnauthorized,
      },
      throwHttpErrors: false,
      sessionToken: this.getSessionToken(domain),
      maxBytes,
      timeout: {
        request: effectiveTimeoutMs,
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

    if (options.signal) {
      requestConfig.signal = options.signal;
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
    const pacingHost = this.resolvePacingHost(options.url, domain);
    const usedAuthToken = Object.entries(headers).some(
      ([key, value]) => key.toLowerCase() === 'authorization' && value.trim().length > 0
    );

    let attempt = 0;
    while (true) {
      try {
        this.assertNotDestroyed(startDestroyGen);
        throwIfAborted(options.signal);
        logger.debug(`HTTP ${method} ${safeUrl} (attempt ${attempt + 1})`);
        const response = await this.runWithPacing(
          pacingHost,
          domain,
          options.url,
          options.bypassWafCheck === true,
          startDestroyGen,
          options.signal,
          effectiveTimeoutMs,
          async () => {
            this.assertNotDestroyed(startDestroyGen);
            throwIfAborted(options.signal);
            const raw = await this.requester(requestConfig);

            if (
              this.isGeoBlockedResponse(
                domain,
                options.url,
                raw.statusCode,
                raw.body,
                expectJson
              )
            ) {
              throw new OlxGeoBlockError(domain, safeUrl);
            }

            const wafChallenge = detectWafChallenge(raw.statusCode, raw.body);
            if (wafChallenge) {
              if (options.skipWafBreakerTrip) {
                throw new OlxWafError(safeUrl, raw.statusCode, wafChallenge.reason, undefined, {
                  source: 'upstream',
                  marker: wafChallenge.marker,
                  usedAuthToken,
                });
              }
              const retryAfterHeader = raw.headers['retry-after'] ?? raw.headers['Retry-After'];
              throw this.tripWafBreaker({
                domain,
                url: safeUrl,
                statusCode: raw.statusCode,
                reason: wafChallenge.reason,
                marker: wafChallenge.marker,
                retryAfterHeader,
                usedAuthToken,
              });
            }

            if (
              expectJson &&
              raw.statusCode >= 200 &&
              raw.statusCode < 300 &&
              JSON_HTML_START_PATTERN.test(raw.body.trim())
            ) {
              if (options.skipWafBreakerTrip) {
                throw new OlxWafError(
                  safeUrl,
                  raw.statusCode,
                  'Expected JSON response but received HTML challenge page',
                  undefined,
                  {
                    source: 'upstream',
                    marker: 'html_on_json_endpoint',
                    usedAuthToken,
                  }
                );
              }
              const retryAfterHeader = raw.headers['retry-after'] ?? raw.headers['Retry-After'];
              throw this.tripWafBreaker({
                domain,
                url: safeUrl,
                statusCode: raw.statusCode,
                reason: 'Expected JSON response but received HTML challenge page',
                marker: 'html_on_json_endpoint',
                retryAfterHeader,
                usedAuthToken,
              });
            }

            if (raw.statusCode === 429) {
              const retryAfterHeader = raw.headers['retry-after'] ?? raw.headers['Retry-After'];
              this.advanceHostPacingFloor(pacingHost, retryAfterHeader);
            }

            return raw;
          }
        );

        if (TRANSIENT_STATUS_CODES.has(response.statusCode) && attempt < maxRetries) {
          attempt++;
          const retryAfterHeader =
            response.headers['retry-after'] ?? response.headers['Retry-After'];
          const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
          logger.warn(
            `Transient status ${response.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
          );
          await this.sleep(delayMs, startDestroyGen, options.signal);
          continue;
        }

        this.enforceResponseSizeLimit(response, maxBytes, safeUrl);
        this.inspectForErrors(response, safeUrl);

        if (response.statusCode >= 200 && response.statusCode < 300) {
          const finalHost = this.resolvePacingHost(response.url ?? options.url, domain);
          if (finalHost === domain || finalHost.endsWith(`.${domain}`)) {
            this.wafState.delete(domain);
          }
        }

        return response;
      } catch (error) {
        throwIfAborted(options.signal);

        if (error instanceof OversizedTransientResponseError) {
          const retryAfterHeader =
            error.headers?.['retry-after'] ?? error.headers?.['Retry-After'];
          if (error.statusCode === 429) {
            this.advanceHostPacingFloor(pacingHost, retryAfterHeader);
          }
          if (attempt < maxRetries) {
            attempt++;
            const delayMs = this.calculateBackoffDelay(attempt, retryAfterHeader);
            logger.warn(
              `Transient status ${error.statusCode} on ${safeUrl}, retrying (${attempt}/${maxRetries}) after ${delayMs}ms`
            );
            await this.sleep(delayMs, startDestroyGen, options.signal);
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
          await this.sleep(delayMs, startDestroyGen, options.signal);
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
    const response = await this.executeTextRequest(options, true);
    const trimmed = response.body.trim();
    const safeUrl = redactSensitiveText(options.url, this.proxyUrl);

    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw new OlxApiError(
        `Unexpected HTTP ${response.statusCode} redirect from ${safeUrl}`,
        response.statusCode,
        safeUrl,
        redactSensitiveText(trimmed.slice(0, 500), this.proxyUrl)
      );
    }

    if (!trimmed) {
      return {} as T;
    }

    try {
      return JSON.parse(trimmed) as T;
    } catch (error) {
      throw new OlxApiError(
        `Failed to parse JSON from ${safeUrl}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        response.statusCode,
        safeUrl,
        redactSensitiveText(trimmed.slice(0, 500), this.proxyUrl),
        { cause: error }
      );
    }
  }

  /** Fetch only Partner attachment routes. Never forward credentials to a redirect or CDN. */
  public async fetchThreadImage(
    url: string,
    domain: OlxDomain,
    headers: Record<string, string>,
    remainingBytes: number = this.maxImageBytes
  ): Promise<FetchedImageResult> {
    validateThreadImageRequest(url, domain, remainingBytes);
    const maxBytes = Math.min(this.maxImageBytes, remainingBytes);
    const response = await this.requestText({
      url,
      domain,
      method: 'GET',
      headers,
      maxBytes,
      followRedirect: false,
      // Partner attachments use the same proxy and DNS handling as authenticated thread reads.
      skipWafBreakerTrip: true,
      maxRetries: 0,
    });
    const data = Buffer.isBuffer(response.rawBody)
      ? response.rawBody
      : Buffer.from(response.rawBody ?? []);
    const type = response.headers['content-type'] ?? response.headers['Content-Type'];
    const mimeType = (Array.isArray(type) ? type[0] : type)?.split(';')[0]?.trim().toLowerCase();
    const signature = data.subarray(0, 12).toString('hex');
    const valid =
      (mimeType === 'image/jpeg' && signature.startsWith('ffd8ff')) ||
      (mimeType === 'image/png' && signature.startsWith('89504e470d0a1a0a')) ||
      (mimeType === 'image/webp' && /^52494646.{8}57454250/.test(signature)) ||
      (mimeType === 'image/gif' && /^47494638(37|39)61/.test(signature));
    if (response.statusCode !== 200 || !valid || !mimeType || data.length > maxBytes) {
      throw new OlxError('Unsupported attachment image.', 'INVALID_PARAMETERS');
    }
    return { url, mimeType, base64: data.toString('base64'), byteLength: data.length };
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
    const safeUrl = redactSensitiveText(normalizedUrl, this.proxyUrl);

    const response = await this.requestText({
      url: normalizedUrl,
      method: 'GET',
      domain,
      maxBytes: this.maxImageBytes,
      validateRedirectUrl: validateImageUrl,
      enforcePublicIp: true,
      skipWafBreakerTrip: true,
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
        `Image payload from ${safeUrl} (${buffer.byteLength} bytes) exceeds maximum allowed limit of ${this.maxImageBytes} bytes`,
        response.statusCode || 413,
        safeUrl
      );
    }

    if (buffer.byteLength === 0) {
      throw new OlxApiError(
        `Received empty image payload (0 bytes) from ${safeUrl}`,
        response.statusCode,
        safeUrl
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
        `Expected image content-type from ${safeUrl} but received "${parsedMime}"`,
        response.statusCode,
        safeUrl,
        redactSensitiveText(response.body.slice(0, 300), this.proxyUrl)
      );
    }

    if (/^\s*(<!doctype html|<html|<head>)/i.test(response.body)) {
      throw new OlxApiError(
        `Expected binary image from ${safeUrl} but received HTML document`,
        response.statusCode,
        safeUrl,
        redactSensitiveText(response.body.slice(0, 300), this.proxyUrl)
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
   * Inspects an HTTP response for >=400 API error bodies.
   */
  private inspectForErrors(response: RawHttpResponse, url: string): void {
    const { statusCode, body } = response;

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

      throw new OlxApiError(
        detailMessage,
        statusCode,
        url,
        redactSensitiveText(body.slice(0, 1000), this.proxyUrl)
      );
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
        if (/^\d+$/.test(trimmed)) {
          const seconds = Number.parseInt(trimmed, 10);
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
   * Waits for the specified delay in milliseconds before retrying or releasing pacing.
   */
  private async sleep(
    delayMs: number,
    expectedDestroyGen?: number,
    signal?: AbortSignal
  ): Promise<void> {
    if (expectedDestroyGen !== undefined) {
      this.assertNotDestroyed(expectedDestroyGen);
    }
    throwIfAborted(signal);
    if (delayMs <= 0) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const entry: {
        timer: ReturnType<typeof setTimeout>;
        reject: (error: Error) => void;
      } = {
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        reject: (error: Error) => {
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          reject(error);
        },
      };
      onAbort = () => {
        clearTimeout(entry.timer);
        this.activeSleepTimers.delete(entry);
        reject(createAbortError(signal));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.timer = setTimeout(() => {
        this.activeSleepTimers.delete(entry);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, delayMs);
      this.activeSleepTimers.add(entry);
    });
  }
}
