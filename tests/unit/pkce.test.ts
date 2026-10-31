import { describe, expect, it } from 'vitest';
import {
  computeCodeChallenge,
  generatePkceChallenge,
  parseCallbackInput,
} from '../../src/auth/pkce.js';
import { OlxAuthError } from '../../src/http/errors.js';

describe('PKCE Cryptographic & Callback Utility Functions', () => {
  describe('generatePkceChallenge', () => {
    it('generates a valid PKCE challenge pair with default 32-byte verifier', () => {
      const pkce = generatePkceChallenge();

      expect(pkce).toBeDefined();
      expect(pkce.codeChallengeMethod).toBe('S256');
      expect(pkce.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(pkce.state).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(pkce.codeChallenge).toBe(computeCodeChallenge(pkce.codeVerifier));
    });

    it('generates distinct random challenge pairs on subsequent calls', () => {
      const pair1 = generatePkceChallenge();
      const pair2 = generatePkceChallenge();

      expect(pair1.codeVerifier).not.toBe(pair2.codeVerifier);
      expect(pair1.codeChallenge).not.toBe(pair2.codeChallenge);
      expect(pair1.state).not.toBe(pair2.state);
    });

    it('supports custom verifier byte sizes', () => {
      const pkce = generatePkceChallenge(64);
      expect(pkce.codeVerifier.length).toBeGreaterThan(43);
      expect(pkce.codeChallenge).toBe(computeCodeChallenge(pkce.codeVerifier));
    });
  });

  describe('computeCodeChallenge', () => {
    it('matches RFC 7636 Appendix B test vector', () => {
      // RFC 7636 Appendix B test vector:
      // code_verifier: dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk
      // code_challenge: E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
      const rfcVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
      const expectedChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

      const actualChallenge = computeCodeChallenge(rfcVerifier);
      expect(actualChallenge).toBe(expectedChallenge);
    });
  });

  describe('parseCallbackInput', () => {
    it('parses a valid callback URL with code and state', () => {
      const url =
        'https://www.olx.pl/d/callback/?code=test-code-12345&state=test-state-67890';
      const result = parseCallbackInput(url, 'test-state-67890');

      expect(result.code).toBe('test-code-12345');
      expect(result.state).toBe('test-state-67890');
    });

    it('parses a callback query string starting with "?"', () => {
      const query = '?code=query-code-456&state=query-state-789';
      const result = parseCallbackInput(query, 'query-state-789');

      expect(result.code).toBe('query-code-456');
      expect(result.state).toBe('query-state-789');
    });

    it('parses a raw valid authorization code', () => {
      const rawCode = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk.test~123';
      const result = parseCallbackInput(rawCode);

      expect(result.code).toBe(rawCode);
      expect(result.state).toBeUndefined();
    });

    it('throws OlxAuthError when state does not match expectedState', () => {
      const url =
        'https://www.olx.pl/d/callback/?code=test-code&state=mismatched-state';

      expect(() => parseCallbackInput(url, 'expected-state')).toThrow(OlxAuthError);
      expect(() => parseCallbackInput(url, 'expected-state')).toThrow(/OAuth state mismatch/);
    });

    it('throws OlxAuthError when OAuth error parameter is present', () => {
      const url =
        'https://www.olx.pl/d/callback/?error=access_denied&error_description=User+declined+authorization';

      expect(() => parseCallbackInput(url)).toThrow(OlxAuthError);
      expect(() => parseCallbackInput(url)).toThrow(
        /OLX OAuth authorization failed: access_denied \(User declined authorization\)/
      );
    });

    it('throws OlxAuthError when redirect URL is missing the code parameter', () => {
      const url = 'https://www.olx.pl/d/callback/?state=some-state-only';

      expect(() => parseCallbackInput(url)).toThrow(OlxAuthError);
      expect(() => parseCallbackInput(url)).toThrow(/does not contain a "code" query parameter/);
    });

    it('throws OlxAuthError when input is empty or whitespace', () => {
      expect(() => parseCallbackInput('')).toThrow(OlxAuthError);
      expect(() => parseCallbackInput('   ')).toThrow(/Empty redirect URL or authorization code/);
    });

    it('throws OlxAuthError when raw code contains invalid characters', () => {
      const invalidCode = 'code with invalid spaces and symbols!@#$%^&*()';
      expect(() => parseCallbackInput(invalidCode)).toThrow(OlxAuthError);
      expect(() => parseCallbackInput(invalidCode)).toThrow(/Invalid authorization code format/);
    });

    it('parses scheme-less callback URLs, relative paths, bracketed URLs, and URLs with hash fragments', () => {
      const schemeless = parseCallbackInput(
        'www.olx.pl/d/callback/?code=schemeless-code&state=state-1',
        'state-1'
      );
      expect(schemeless).toEqual({ code: 'schemeless-code', state: 'state-1' });

      const relativePath = parseCallbackInput(
        '/d/callback/?code=relative-code&state=state-2#_=_',
        'state-2'
      );
      expect(relativePath).toEqual({ code: 'relative-code', state: 'state-2' });

      const bracketed = parseCallbackInput(
        '<https://www.olx.pl/d/callback/?code=bracket-code&state=state-3>',
        'state-3'
      );
      expect(bracketed).toEqual({ code: 'bracket-code', state: 'state-3' });
    });

    it('throws OlxAuthError when state parameter is present but empty while expectedState is set', () => {
      const urlWithEmptyState = 'https://www.olx.pl/d/callback/?code=valid-code&state=';
      expect(() => parseCallbackInput(urlWithEmptyState, 'expected-state')).toThrow(
        /OAuth state mismatch/
      );
    });
  });
});
