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
