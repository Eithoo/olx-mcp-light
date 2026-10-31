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

/**
 * Base error class for all `olx-mcp-light` operational errors.
 */
export class OlxError extends Error {
  public readonly code: OlxErrorCode | string;

  constructor(message: string, code: OlxErrorCode | string = 'OLX_ERROR', options?: ErrorOptions) {
    super(message, options);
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
    this.url = url;
    this.responseBody = responseBody;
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
 * Error thrown when AWS CloudFront or Akamai WAF intercepts an API request
 * with an HTTP 403 HTML challenge page.
 */
export class OlxWafError extends OlxError {
  public readonly url: string;
  public readonly statusCode: number;

  constructor(url: string, statusCode: number, details?: string) {
    super(
      `Request to ${url} was blocked by WAF / anti-bot protection (HTTP ${statusCode})${
        details ? `: ${details}` : ''
      }`,
      'OLX_WAF_BLOCKED'
    );
    this.url = url;
    this.statusCode = statusCode;
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      statusCode: this.statusCode,
      url: this.url,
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
    super(
      `Access to ${domain} (${url}) is regionally restricted (Akamai Geo-Fence). Set OLX_PROXY_URL to a regional proxy to query ${domain}.`,
      'OLX_GEO_BLOCKED'
    );
    this.domain = domain;
    this.url = url;
  }

  public override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      domain: this.domain,
      url: this.url,
    };
  }
}
