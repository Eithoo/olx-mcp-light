/**
 * @fileoverview RFC 7636 OAuth 2.0 Proof Key for Code Exchange (PKCE) cryptographic utilities.
 *
 * Uses Node.js native `node:crypto` to generate high-entropy `code_verifier` and `state` tokens,
 * compute `S256` SHA-256 `code_challenge` digests, and validate user-pasted OAuth callback URLs.
 */

import crypto from 'node:crypto';
import { OlxAuthError } from '../http/errors.js';

/**
 * Generated PKCE verifier/challenge bundle for initiating an OAuth 2.0 authorization request.
 */
export interface PkceChallengePair {
  /** High-entropy BASE64URL-encoded random secret (`43..128` characters). */
  readonly codeVerifier: string;
  /** BASE64URL-encoded SHA-256 digest of `codeVerifier`. */
  readonly codeChallenge: string;
  /** PKCE transformation method (`'S256'`). */
  readonly codeChallengeMethod: 'S256';
  /** Random anti-CSRF state token bound to the pending login session. */
  readonly state: string;
}

/**
 * Extracted authorization code and optional CSRF state from a callback redirect URL or raw code string.
 */
export interface ParsedCallbackResult {
  readonly code: string;
  readonly state?: string;
}

/**
 * Extracted OAuth 2.0 tokens and metadata from a direct token/cookie/JSON import string.
 */
export interface ParsedDirectTokenInput {
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly tokenType?: string;
  readonly expiresAtMs?: number;
  readonly scope?: string;
}

/**
 * Generates an RFC 7636 S256 PKCE verifier, challenge, and CSRF state token using `node:crypto`.
 *
 * @param verifierBytes - Number of random bytes to generate for `codeVerifier` (default: `32` -> 43 chars).
 */
export function generatePkceChallenge(verifierBytes = 32): PkceChallengePair {
  const codeVerifier = crypto.randomBytes(verifierBytes).toString('base64url');
  const codeChallenge = computeCodeChallenge(codeVerifier);
  const state = crypto.randomBytes(16).toString('base64url');

  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
    state,
  };
}

/**
 * Computes the RFC 7636 `S256` BASE64URL-encoded SHA-256 hash of a PKCE `code_verifier`.
 *
 * @param codeVerifier - Plaintext ASCII PKCE code verifier.
 */
export function computeCodeChallenge(codeVerifier: string): string {
  return crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

/**
 * Extracts the OAuth 2.0 authorization `code` (and verifies `state` if present)
 * from a full callback redirect URL, a query string (`?code=...`), or a raw authorization code.
 *
 * @param redirectUrlOrCode - User-supplied callback URL or raw authorization code.
 * @param expectedState - Expected CSRF state token stored during `login_start`.
 * @throws {OlxAuthError} If the input is empty, contains an OAuth error, misses `code`, or fails state validation.
 */
export function parseCallbackInput(
  redirectUrlOrCode: string,
  expectedState?: string
): ParsedCallbackResult {
  const trimmed = redirectUrlOrCode
    .trim()
    .replace(/^[<"'`]+|[>"'`]+$/g, '')
    .trim();
  if (!trimmed) {
    throw new OlxAuthError('Empty redirect URL or authorization code provided.');
  }

  const looksLikeUrlOrQuery =
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('?') ||
    trimmed.includes('?') ||
    trimmed.includes('code=') ||
    trimmed.includes('error=');

  if (looksLikeUrlOrQuery) {
    let searchParams: URLSearchParams;
    try {
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        const parsedUrl = new URL(trimmed);
        searchParams = parsedUrl.searchParams;
      } else {
        const withoutHash = trimmed.split('#')[0] ?? '';
        const questionMarkIndex = withoutHash.indexOf('?');
        const queryPart =
          questionMarkIndex >= 0 ? withoutHash.slice(questionMarkIndex + 1) : withoutHash;
        searchParams = new URLSearchParams(queryPart);
      }
    } catch (error) {
      throw new OlxAuthError(
        `Invalid callback URL format: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const oauthError = searchParams.get('error');
    if (oauthError) {
      const errorDesc = searchParams.get('error_description') ?? 'No description provided';
      throw new OlxAuthError(`OLX OAuth authorization failed: ${oauthError} (${errorDesc})`);
    }

    const code = searchParams.get('code')?.trim();
    if (!code) {
      throw new OlxAuthError(
        'Redirect URL does not contain a "code" query parameter. Paste the final callback URL (e.g. https://www.olx.pl/d/callback/?code=...).'
      );
    }

    const hasStateParam = searchParams.has('state');
    const state = searchParams.get('state')?.trim() || undefined;
    if (expectedState && state !== expectedState) {
      throw new OlxAuthError(
        hasStateParam
          ? 'OAuth state mismatch. Please start a fresh login session with login_start.'
          : 'Missing OAuth state parameter in callback URL. Please paste the complete redirect URL or start a fresh login session with login_start.'
      );
    }

    return { code, state };
  }

  if (!/^[A-Za-z0-9._~-]+$/.test(trimmed)) {
    throw new OlxAuthError(
      'Invalid authorization code format. Provide either the full callback URL or a valid authorization code.'
    );
  }

  return { code: trimmed };
}

const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const TOKEN_CONTROL_OR_SPACE_RE = /[\s\u0000-\u001F\u007F]/;

/**
 * Strips leading and trailing single/double quotes in linear time (avoids regex backtracking).
 */
export function trimQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === '"' || value[start] === "'")) {
    start += 1;
  }
  while (end > start && (value[end - 1] === '"' || value[end - 1] === "'")) {
    end -= 1;
  }
  return value.slice(start, end);
}

/**
 * Strips a leading `Bearer` scheme prefix (case-insensitive) and trims surrounding whitespace.
 * Returns `""` if the input is only `"Bearer"` or `"Bearer "`.
 */
export function stripBearerPrefix(value: string): string {
  const trimmed = value.trim();
  const match = /^Bearer(?:\s+(.*))?$/i.exec(trimmed);
  if (match) {
    return (match[1] ?? '').trim();
  }
  return trimmed;
}

/**
 * Safely decodes a percent-encoded string, falling back to the raw value if malformed.
 */
function safeDecodeURIComponent(value: string): string {
  if (!value.includes('%')) {
    return value;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Safely decodes a JSON object from a base64url-encoded JWT segment.
 */
function decodeJwtJsonSegment(segment: string): Record<string, unknown> | undefined {
  if (!segment || !BASE64URL_SEGMENT_RE.test(segment)) {
    return undefined;
  }

  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Returns a trimmed non-empty string if `value` is a string with non-whitespace content.
 */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses a positive finite numeric value (either a number or a positive numeric string).
 */
function positiveFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

/**
 * Validates and decodes all 3 segments of a JWT, returning its JSON payload object if valid.
 */
function parseJwtPayload(candidate: string): Record<string, unknown> | undefined {
  const parts = candidate.split('.');
  if (parts.length !== 3) {
    return undefined;
  }
  const [header, payload, signature] = parts;
  if (!header || !payload || !signature || !BASE64URL_SEGMENT_RE.test(signature)) {
    return undefined;
  }
  if (decodeJwtJsonSegment(header) === undefined) {
    return undefined;
  }
  return decodeJwtJsonSegment(payload);
}

/**
 * Checks whether `candidate` is a valid 3-segment JWT with base64url segments and JSON header/payload objects.
 */
function isValidJwt(candidate: string): boolean {
  return parseJwtPayload(candidate) !== undefined;
}

/**
 * Validates a normalized `access_token` or `refresh_token` value against header/control-char injection
 * and malformed JWT structure.
 *
 * @throws {OlxAuthError} If the token contains whitespace/control chars or is a malformed `eyJ...` JWT.
 */
export function validateTokenValue(
  rawValue: string,
  fieldName: 'access_token' | 'refresh_token'
): string | undefined {
  const unquoted = trimQuotes(rawValue.trim()).trim();
  const normalized =
    fieldName === 'access_token' ? trimQuotes(stripBearerPrefix(unquoted)).trim() : unquoted;

  if (!normalized) {
    return undefined;
  }

  if (TOKEN_CONTROL_OR_SPACE_RE.test(normalized)) {
    throw new OlxAuthError(
      `Invalid ${fieldName}: must not contain whitespace or control characters.`
    );
  }

  if (fieldName === 'access_token' && normalized.startsWith('eyJ') && !isValidJwt(normalized)) {
    throw new OlxAuthError('Invalid access_token: malformed JWT.');
  }

  return normalized;
}

/**
 * Safely decodes a JWT's middle base64url JSON payload and returns its expiration in epoch milliseconds
 * (`exp * 1000`) when `exp` is a finite positive number, or `undefined` otherwise.
 * Validates all 3 JWT segments (header, payload, signature).
 */
export function decodeJwtExpiryMs(jwt: string): number | undefined {
  const payload = parseJwtPayload(jwt.trim());
  if (!payload) {
    return undefined;
  }

  const exp = payload.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) {
    return undefined;
  }

  return exp * 1000;
}

/**
 * Safely decodes a JWT's middle base64url JSON payload and returns its trimmed `iss` claim,
 * or `undefined` if the JWT is malformed or lacks a non-empty string `iss` claim.
 */
export function decodeJwtIssuer(jwt: string): string | undefined {
  const payload = parseJwtPayload(jwt.trim());
  if (!payload) {
    return undefined;
  }

  return nonEmptyString(payload.iss);
}

/**
 * Attempts to parse direct token/session input from:
 * - JSON token bundles (snake_case or camelCase)
 * - `Bearer <jwt>` or raw 3-segment JWTs
 * - `Cookie:` / `Set-Cookie:` headers, `document.cookie` strings, `&`-delimited / `#`-fragment token strings,
 *   or semicolon/newline key-value pairs
 *
 * Returns `undefined` for callback URLs, query strings, or non-token inputs so `parseCallbackInput` handles them.
 *
 * @throws {OlxAuthError} If the input starts with `{` and is invalid JSON or lacks both `access_token` and `refresh_token`,
 *                        or if an extracted token fails safety/JWT validation.
 */
export function parseDirectTokenInput(rawInput: string): ParsedDirectTokenInput | undefined {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return undefined;
  }

  const isCookieHeader = /^(?:Cookie|Set-Cookie):\s*/i.test(trimmed);
  const isHttpUrl = /^https?:\/\//i.test(trimmed);
  const hasCallbackKey = /(?:^|[?&\s])(?:code|error)=/.test(trimmed);

  // Never hijack OAuth callback URLs or query strings unless it's an HTTP URL with a #token fragment and no callback code/error
  let kvSource = trimmed;
  if (isHttpUrl) {
    let hasCallbackInSearchParams = false;
    try {
      const parsedUrl = new URL(trimmed);
      hasCallbackInSearchParams =
        parsedUrl.searchParams.has('code') || parsedUrl.searchParams.has('error');
    } catch {
      return undefined;
    }

    const hashIndex = trimmed.indexOf('#');
    const queryPart = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
    const fragmentPart = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : '';
    const hasCallbackInQuery =
      hasCallbackInSearchParams || /(?:^|[?&])(?:code|error)=/.test(queryPart);
    const hasTokenInFragment = /(?:^|&)(?:access_token|refresh_token)=/.test(fragmentPart);
    if (hasCallbackInQuery || !hasTokenInFragment) {
      return undefined;
    }
    kvSource = fragmentPart;
  } else if (!isCookieHeader && !trimmed.startsWith('{')) {
    if (hasCallbackKey) {
      return undefined;
    }
    if (trimmed.startsWith('?') || (!trimmed.startsWith('#') && (trimmed.includes('=') || trimmed.includes('&')))) {
      const queryPart = (trimmed.split('#')[0] ?? '').replace(/^\?+/, '');
      const params = new URLSearchParams(queryPart);
      if (params.has('code') || params.has('error')) {
        return undefined;
      }
    }
  }

  // 1. JSON token bundle
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new OlxAuthError(
        `Invalid JSON token bundle: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new OlxAuthError('JSON token bundle must be a JSON object.');
    }

    const obj = parsed as Record<string, unknown>;
    const rawAccess = nonEmptyString(obj.access_token ?? obj.accessToken);
    const rawRefresh = nonEmptyString(obj.refresh_token ?? obj.refreshToken);
    const accessToken = rawAccess ? validateTokenValue(rawAccess, 'access_token') : undefined;
    const refreshToken = rawRefresh ? validateTokenValue(rawRefresh, 'refresh_token') : undefined;

    if (!accessToken && !refreshToken) {
      throw new OlxAuthError(
        'JSON token bundle must contain at least "access_token" (or "accessToken") or "refresh_token" (or "refreshToken").'
      );
    }

    const tokenType = nonEmptyString(obj.token_type ?? obj.tokenType);
    const scope = nonEmptyString(obj.scope);
    const rawExpiresAt = positiveFiniteNumber(obj.expires_at ?? obj.expiresAt);
    const rawExpiresIn = positiveFiniteNumber(obj.expires_in ?? obj.expiresIn);

    const expiresAtMs =
      rawExpiresAt !== undefined
        ? rawExpiresAt < 1e11
          ? rawExpiresAt * 1000
          : rawExpiresAt
        : rawExpiresIn !== undefined
          ? Date.now() + rawExpiresIn * 1000
          : accessToken
            ? decodeJwtExpiryMs(accessToken)
            : undefined;

    return {
      accessToken,
      refreshToken,
      tokenType,
      expiresAtMs,
      scope,
    };
  }

  // 2. Bearer <jwt> or raw 3-segment JWT (only when not a URL fragment)
  if (!isHttpUrl) {
    const jwtCandidate = stripBearerPrefix(trimmed);
    if (jwtCandidate && isValidJwt(jwtCandidate)) {
      return {
        accessToken: jwtCandidate,
        tokenType: 'Bearer',
        expiresAtMs: decodeJwtExpiryMs(jwtCandidate),
      };
    }
  }

  // 3. Cookie / Set-Cookie header, document.cookie, #-fragment, &-delimited, or semicolon/newline key-value pairs
  const normalizedKv = isCookieHeader
    ? kvSource.replace(/^(?:Cookie|Set-Cookie):\s*/i, '')
    : kvSource.replace(/^[?#]+/, '');

  const segments = isCookieHeader
    ? normalizedKv.split(/[;\r\n]+/)
    : normalizedKv.split(/[;\r\n&]+/);

  let accessToken: string | undefined;
  let refreshToken: string | undefined;
  let tokenType: string | undefined;
  let scope: string | undefined;
  let expiresInSec: number | undefined;

  for (const rawSegment of segments) {
    const segment = rawSegment.replace(/^(?:Set-Cookie|Cookie):\s*/i, '');
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = segment.slice(0, eqIndex).trim();
    const rawVal = trimQuotes(segment.slice(eqIndex + 1).trim());
    const decodedVal = trimQuotes(safeDecodeURIComponent(rawVal)).trim();

    if (!decodedVal) {
      continue;
    }

    if (key === 'access_token' || key === 'accessToken') {
      accessToken = validateTokenValue(decodedVal, 'access_token');
    } else if (key === 'refresh_token' || key === 'refreshToken') {
      refreshToken = validateTokenValue(decodedVal, 'refresh_token');
    } else if (key === 'token_type' || key === 'tokenType') {
      tokenType = decodedVal;
    } else if (key === 'scope') {
      scope = decodedVal;
    } else if (key === 'expires_in' || key === 'expiresIn') {
      expiresInSec = positiveFiniteNumber(decodedVal);
    }
  }

  if (accessToken || refreshToken) {
    const jwtExpMs = accessToken ? decodeJwtExpiryMs(accessToken) : undefined;
    const expiresAtMs =
      jwtExpMs ?? (expiresInSec !== undefined ? Date.now() + expiresInSec * 1000 : undefined);

    return {
      accessToken,
      refreshToken,
      tokenType,
      expiresAtMs,
      scope,
    };
  }

  return undefined;
}
