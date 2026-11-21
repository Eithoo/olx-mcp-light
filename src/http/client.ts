/**
 * @fileoverview HTTP/2 client with Chrome TLS fingerprint impersonation for `olx-mcp-light`.
 *
 * Wraps `got-scraping` to negotiate multiplexed HTTP/2 connections with browser-grade
 * TLS cipher suites, ALPN identifiers, and localized headers (`Referer`, `Origin`,
 * `Accept-Language`), bypassing CloudFront and Akamai anti-bot heuristics without
 * launching a headless browser.
 */

import http from 'node:http';
import https from 'node:https';
import { gotScraping } from 'got-scraping';
import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import { redactSensitiveText } from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { OlxApiError, OlxGeoBlockError, OlxWafError } from './errors.js';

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
  /** Custom transport requester function (used for deterministic mocking in tests). */
  requester?: HttpRequester;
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

/**
 * Default transport adapter delegating to `got-scraping` with HTTP/2 and Chrome TLS impersonation.
 */
const defaultGotScrapingRequester: HttpRequester = async (
  opts: Record<string, unknown>
): Promise<RawHttpResponse> => {
  const executeGot = gotScraping as unknown as (
    options: Record<string, unknown>
  ) => Promise<{
    statusCode: number;
    body: unknown;
    rawBody?: Buffer;
    headers: Record<string, string | string[] | undefined>;
  }>;

  const response = await executeGot(opts);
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
  private readonly requester: HttpRequester;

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
    this.requester = config.requester ?? defaultGotScrapingRequester;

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
   * Destroys persistent HTTP and HTTPS agents, closing open sockets and timers.
   */
  public destroy(): void {
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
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

    const requestConfig: Record<string, unknown> = {
      url: options.url,
      method,
      headers,
      http2: true,
      throwHttpErrors: false,
      timeout: {
        request: options.timeoutMs ?? this.timeoutMs,
      },
      headerGeneratorOptions: {
        browsers: [{ name: 'chrome', minVersion: 128 }],
        devices: ['desktop'],
        operatingSystems: ['windows', 'linux'],
      },
    };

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

        this.inspectForBlocksAndErrors(response, domain, safeUrl);
        return response;
      } catch (error) {
        if (
          error instanceof OlxApiError ||
          error instanceof OlxWafError ||
          error instanceof OlxGeoBlockError
        ) {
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
   * @param url - Full HTTP/HTTPS image URL.
   * @param domain - Target OLX domain used for localized `Referer`/`Origin` headers.
   * @returns Base64-encoded image payload and MIME type.
   */
  public async fetchImageAsBase64(
    url: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<FetchedImageResult> {
    const response = await this.requestText({
      url,
      method: 'GET',
      domain,
      headers: {
        Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.9,*/*;q=0.8',
      },
    });

    const buffer =
      response.rawBody !== undefined
        ? (Buffer.isBuffer(response.rawBody) ? response.rawBody : Buffer.from(response.rawBody))
        : (Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body));

    if (buffer.byteLength === 0) {
      throw new OlxApiError(
        `Received empty image payload (0 bytes) from ${url}`,
        response.statusCode,
        url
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
        `Expected image content-type from ${url} but received "${parsedMime}"`,
        response.statusCode,
        url,
        response.body.slice(0, 300)
      );
    }

    if (/^\s*(<!doctype html|<html|<head>)/i.test(response.body)) {
      throw new OlxApiError(
        `Expected binary image from ${url} but received HTML document`,
        response.statusCode,
        url,
        response.body.slice(0, 300)
      );
    }

    let mimeType = 'image/jpeg';
    if (parsedMime && parsedMime.startsWith('image/')) {
      mimeType = parsedMime;
    } else if (/\.png(?:[?;#]|$)/i.test(url)) {
      mimeType = 'image/png';
    } else if (/\.webp(?:[?;#]|$)/i.test(url)) {
      mimeType = 'image/webp';
    } else if (/\.gif(?:[?;#]|$)/i.test(url)) {
      mimeType = 'image/gif';
    }

    return {
      url,
      base64: buffer.toString('base64'),
      mimeType,
      byteLength: buffer.byteLength,
    };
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
