/**
 * @fileoverview Structured domain error hierarchy for `olx-mcp-light`.
 *
 * Every operational failure (HTTP transport errors, OAuth 2.0 PKCE failures,
 * CloudFront/Akamai WAF blocks, and regional geo-fencing) is represented by a
 * strongly-typed `OlxError` subclass with a machine-readable `code`.
 */

/**
 * Machine-readable error codes emitted across `olx-mcp-light`.
 */
export type OlxErrorCode =
  | 'OLX_ERROR'
  | 'OLX_API_ERROR'
  | 'OLX_AUTH_ERROR'
  | 'OLX_WAF_BLOCKED'
  | 'OLX_GEO_BLOCKED';

const MAX_ERROR_BODY_LENGTH = 1000;
const MAX_UPSTREAM_RETRY_AFTER_LENGTH = 128;

/**
 * Specific WAF / anti-bot challenge marker detected on an upstream response.
 */
export type WafChallengeMarker =
  | 'cloudfront'
  | 'akamai'
  | 'cloudflare'
  | 'captcha'
  | 'html_403_challenge'
  | 'html_429_challenge'
  | 'html_on_json_endpoint';

/**
 * Indicates whether a WAF error came from a live upstream challenge or a local circuit-breaker fast-fail.
 */
export type WafErrorSource = 'upstream' | 'circuit_breaker';

/**
 * Indicates whether a WAF cooldown duration came from an upstream `Retry-After` header or fallback ladder.
 */
export type RetryAfterSource = 'header' | 'fallback';

/**
 * Structured non-secret diagnostic metadata attached to {@link OlxWafError}.
 */
export interface OlxWafErrorDetails {
  readonly source?: WafErrorSource;
  readonly marker?: WafChallengeMarker;
  readonly retryAfterSource?: RetryAfterSource;
  readonly upstreamRetryAfter?: string;
  readonly usedAuthToken?: boolean;
  readonly strikeCount?: number;
}

function stripNonLineControlChars(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ');
}

function redactErrorText(text: string): string {
  return stripNonLineControlChars(text)
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s]+)@([^/\s@]+)/gi, '$1:***@$3')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/\b(authorization)\s*:\s*(?:Bearer|Basic)\s+[^\s;"']+/gi, '$1: ***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)=[^&\s;"']+/gi,
      '$1=***'
    )
    .replace(
      /"(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)"\s*:\s*"[^"]*"/gi,
      '"$1":"***"'
    )
    .replace(/eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, 'eyJ***.***');
}

function sanitizeUpstreamRetryAfter(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = redactErrorText(value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= MAX_UPSTREAM_RETRY_AFTER_LENGTH) {
    return normalized;
  }
  return normalized.slice(0, MAX_UPSTREAM_RETRY_AFTER_LENGTH);
}

function truncateResponseBody(body: string | undefined): string | undefined {
  if (body === undefined) {
    return undefined;
  }
  const redacted = redactErrorText(body);
  if (redacted.length <= MAX_ERROR_BODY_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_ERROR_BODY_LENGTH)}...[truncated]`;
}

/**
 * Base error class for all `olx-mcp-light` operational errors.
 */
export class OlxError extends Error {
  public readonly code: OlxErrorCode | string;

  constructor(message: string, code: OlxErrorCode | string = 'OLX_ERROR', options?: ErrorOptions) {
    super(redactErrorText(message), options);
    this.name = new.target.name;
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Serializes the error into a structured JSON object suitable for MCP tool responses.
   */
  public toJSON(): Record<string, unknown> {
    return {
      error: true,
      name: this.name,
      code: this.code,
      message: this.message,
    };
  }
}

/**
 * Error thrown when an OLX REST API endpoint returns a non-2xx HTTP status code,
 * fails network transport, or returns malformed JSON.
 */
export class OlxApiError extends OlxError {
  public readonly statusCode: number;
  public readonly url: string;
  public readonly responseBody?: string;

  constructor(
    message: string,
    statusCode: number,
    url: string,
    responseBody?: string,
    options?: ErrorOptions
  ) {
    super(message, 'OLX_API_ERROR', options);
    this.statusCode = statusCode;
    this.url = redactErrorText(url);
    this.responseBody = truncateResponseBody(responseBody);
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      statusCode: this.statusCode,
      url: this.url,
      ...(this.responseBody !== undefined ? { responseBody: this.responseBody } : {}),
    };
  }
}

/**
 * Error thrown during OAuth 2.0 PKCE authentication, callback validation,
 * or background access token refresh.
 */
export class OlxAuthError extends OlxError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 'OLX_AUTH_ERROR', options);
  }
}

/**
 * Error thrown when AWS CloudFront, Akamai, Cloudflare, or CAPTCHA WAF intercepts an API request
 * or while the per-domain circuit breaker cooldown is active.
 */
export class OlxWafError extends OlxError {
  public readonly url: string;
  public readonly statusCode: number;
  public readonly retryAfterMs?: number;
  public readonly source?: WafErrorSource;
  public readonly marker?: WafChallengeMarker;
  public readonly retryAfterSource?: RetryAfterSource;
  public readonly upstreamRetryAfter?: string;
  public readonly usedAuthToken?: boolean;
  public readonly strikeCount?: number;

  constructor(
    url: string,
    statusCode: number,
    details?: string,
    retryAfterMs?: number,
    meta?: OlxWafErrorDetails
  ) {
    const safeUrl = redactErrorText(url);
    const safeDetails = details !== undefined ? redactErrorText(details) : undefined;
    super(
      `Request to ${safeUrl} was blocked by WAF / anti-bot protection (HTTP ${statusCode})${
        safeDetails ? `: ${safeDetails}` : ''
      }`,
      'OLX_WAF_BLOCKED'
    );
    this.url = safeUrl;
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
    this.source = meta?.source;
    this.marker = meta?.marker;
    this.retryAfterSource = meta?.retryAfterSource;
    this.upstreamRetryAfter = sanitizeUpstreamRetryAfter(meta?.upstreamRetryAfter);
    this.usedAuthToken = meta?.usedAuthToken;
    this.strikeCount = meta?.strikeCount;
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      statusCode: this.statusCode,
      url: this.url,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.source !== undefined ? { source: this.source } : {}),
      ...(this.marker !== undefined ? { marker: this.marker } : {}),
      ...(this.retryAfterSource !== undefined ? { retryAfterSource: this.retryAfterSource } : {}),
      ...(this.upstreamRetryAfter !== undefined
        ? { upstreamRetryAfter: this.upstreamRetryAfter }
        : {}),
      ...(this.usedAuthToken !== undefined ? { usedAuthToken: this.usedAuthToken } : {}),
      ...(this.strikeCount !== undefined ? { strikeCount: this.strikeCount } : {}),
    };
  }
}

/**
 * Error thrown when an Asian OLX marketplace (`olx.in` or `olx.co.id`) rejects a request
 * due to Akamai regional IP geo-fencing.
 */
export class OlxGeoBlockError extends OlxError {
  public readonly domain: string;
  public readonly url: string;

  constructor(domain: string, url: string) {
    const safeUrl = redactErrorText(url);
    super(
      `Access to ${domain} (${safeUrl}) is regionally restricted (Akamai Geo-Fence). Set OLX_PROXY_URL to a regional proxy to query ${domain}.`,
      'OLX_GEO_BLOCKED'
    );
    this.domain = domain;
    this.url = safeUrl;
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      domain: this.domain,
      url: this.url,
    };
  }
}
