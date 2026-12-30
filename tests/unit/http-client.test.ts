import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOST_PACING_IDLE_TTL_MS,
  isTransientNetworkError,
  MAX_HOST_PACING_ENTRIES,
  MAX_HTTP_TIMEOUT_MS,
  MIN_HTTP_TIMEOUT_MS,
  OlxHttpClient,
  TRANSIENT_NETWORK_ERRORS,
  TRANSIENT_STATUS_CODES,
  type HttpRequester,
} from '../../src/http/client.js';
import { OlxApiError, OlxError, OlxWafError } from '../../src/http/errors.js';

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSeq(items: Buffer[]): Buffer {
  return derWrap(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derWrap(0x31, Buffer.concat(items));
}

function derInt(value: Buffer): Buffer {
  const normalized = value[0]! & 0x80 ? Buffer.concat([Buffer.from([0x00]), value]) : value;
  return derWrap(0x02, normalized);
}

function derOid(arcs: number[]): Buffer {
  const out: number[] = [40 * arcs[0]! + arcs[1]!];
  for (let i = 2; i < arcs.length; i++) {
    let v = arcs[i]!;
    const encoded: number[] = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      encoded.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...encoded);
  }
  return derWrap(0x06, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derWrap(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function createSelfSignedLocalhostCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sigAlg = derSeq([derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])]);
  const commonName = derSeq([
    derSet([derSeq([derOid([2, 5, 4, 3]), derWrap(0x0c, Buffer.from('localhost', 'utf8'))])]),
  ]);
  const now = Date.now();
  const validity = derSeq([
    derUtcTime(new Date(now - 3_600_000)),
    derUtcTime(new Date(now + 365 * 24 * 3_600_000)),
  ]);
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const basicConstraints = derSeq([
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]),
    derWrap(0x04, derSeq([Buffer.from([0x01, 0x01, 0xff])])),
  ]);
  const san = derSeq([
    derOid([2, 5, 29, 17]),
    derWrap(
      0x04,
      derSeq([
        derWrap(0x82, Buffer.from('localhost', 'ascii')),
        derWrap(0x87, Buffer.from([127, 0, 0, 1])),
      ])
    ),
  ]);
  const tbs = derSeq([
    derWrap(0xa0, derInt(Buffer.from([2]))),
    derInt(Buffer.from([1])),
    sigAlg,
    commonName,
    validity,
    commonName,
    spki,
    derWrap(0xa3, derSeq([basicConstraints, san])),
  ]);
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSeq([tbs, sigAlg, derWrap(0x03, Buffer.concat([Buffer.from([0]), signature]))]);
  const certB64 = certDer.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certB64}\n-----END CERTIFICATE-----\n`,
  };
}

describe('OlxHttpClient & Connection Pooling (Milestone 1)', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
  });

  describe('fetchThreadImage', () => {
    const url = 'https://www.olx.pl/api/partner/threads/123/messages/456/attachments/0';
    let client: OlxHttpClient;

    beforeEach(() => {
      client = new OlxHttpClient({ requester: mockRequester, maxImageBytes: 64 });
    });
    afterEach(() => client.destroy());

    it.each([
      ['image/jpeg', 'ffd8ff00'],
      ['image/png', '89504e470d0a1a0a'],
      ['image/gif', '474946383961'],
      ['image/webp', '524946460000000057454250'],
    ])('encodes the original %s bytes and respects the client limit', async (mimeType, hex) => {
      const rawBody = Buffer.from(hex, 'hex');
      mockRequester.mockResolvedValueOnce({
        statusCode: 200, body: '', rawBody, headers: { 'content-type': mimeType },
      });
      const result = await client.fetchThreadImage(url, 'olx.pl', {}, 1024);
      expect(result).toEqual({ url, mimeType, byteLength: rawBody.length, base64: rawBody.toString('base64') });
      expect(mockRequester.mock.calls[0]![0].maxBytes).toBe(64);
    });

    it('defaults to the configured per-image limit and rejects an invalid explicit budget', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200, body: '', rawBody: Buffer.from('ffd8ff', 'hex'),
        headers: { 'content-type': 'image/jpeg' },
      });
      await client.fetchThreadImage(url, 'olx.pl', {});
      expect(mockRequester.mock.calls[0]![0].maxBytes).toBe(64);
      await expect(client.fetchThreadImage(url, 'olx.pl', {}, 0)).rejects.toThrow('budget');
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('rejects mismatched MIME types and signatures', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200, body: '', rawBody: Buffer.from('ffd8ff', 'hex'),
        headers: { 'content-type': 'image/png' },
      });
      await expect(client.fetchThreadImage(url, 'olx.pl', {}, 64)).rejects.toThrow('Unsupported');
    });

    it('rejects other markets before making an authenticated request', async () => {
      await expect(client.fetchThreadImage(url, 'olx.ro', {}, 64)).rejects.toThrow('Invalid Partner');
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('reports an image challenge without locking out subsequent thread reads', async () => {
      mockRequester
        .mockResolvedValueOnce({ statusCode: 403, body: '<html>captcha</html>', headers: {} })
        .mockResolvedValueOnce({ statusCode: 200, body: '{}', headers: {} });
      await expect(client.fetchThreadImage(url, 'olx.pl', {}, 64)).rejects.toBeInstanceOf(OlxWafError);
      await expect(client.requestJson({ url: 'https://www.olx.pl/api/partner/threads' }))
        .resolves.toEqual({});
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });
  });

  describe('Connection Pooling & Agent Configuration', () => {
    it('instantiates persistent http and https agents with default pooling options (maxSockets: 4, maxFreeSockets: 2, keepAlive: true)', () => {
      const client = new OlxHttpClient({ requester: mockRequester });

      expect(client.maxSockets).toBe(4);
      expect(client.maxFreeSockets).toBe(2);
      expect(client.keepAlive).toBe(true);

      expect(client.httpAgent).toBeInstanceOf(http.Agent);
      expect(client.httpsAgent).toBeInstanceOf(https.Agent);

      expect(client.httpAgent?.maxSockets).toBe(4);
      expect(client.httpsAgent?.maxSockets).toBe(4);
      expect(client.httpAgent?.maxFreeSockets).toBe(2);
      expect(client.httpsAgent?.maxFreeSockets).toBe(2);
    });

    it('respects custom connection pooling configuration', () => {
      const client = new OlxHttpClient({
        requester: mockRequester,
        maxSockets: 8,
        maxFreeSockets: 4,
        keepAlive: false,
      });

      expect(client.maxSockets).toBe(8);
      expect(client.maxFreeSockets).toBe(4);
      expect(client.keepAlive).toBe(false);

      expect(client.httpAgent?.maxSockets).toBe(8);
      expect(client.httpsAgent?.maxSockets).toBe(8);
      expect(client.httpAgent?.maxFreeSockets).toBe(4);
      expect(client.httpsAgent?.maxFreeSockets).toBe(4);
    });

    it('attaches pooled agents to request options when proxyUrl is not configured', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
      });

      await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });

      expect(mockRequester).toHaveBeenCalledTimes(1);
      const passedOpts = mockRequester.mock.calls[0]![0] as Record<string, unknown>;

      expect(passedOpts.agent).toBeDefined();
      const agents = passedOpts.agent as { http?: http.Agent; https?: https.Agent };
      expect(agents.http).toBe(client.httpAgent);
      expect(agents.https).toBe(client.httpsAgent);
      expect(agents.https?.maxSockets).toBe(4);
    });

    it('does not instantiate or attach pooled agents when proxyUrl is configured', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        proxyUrl: 'http://proxy.internal:8080',
      });

      expect(client.httpAgent).toBeUndefined();
      expect(client.httpsAgent).toBeUndefined();

      await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });

      expect(mockRequester).toHaveBeenCalledTimes(1);
      const passedOpts = mockRequester.mock.calls[0]![0] as Record<string, unknown>;
      expect(passedOpts.proxyUrl).toBe('http://proxy.internal:8080');
      expect(passedOpts.agent).toBeUndefined();
    });
  });

  describe('Transient Network Error Classification & Retry', () => {
    it('classifies all standard transient network error codes as retryable', () => {
      for (const code of TRANSIENT_NETWORK_ERRORS) {
        expect(isTransientNetworkError({ code })).toBe(true);
        expect(isTransientNetworkError(new Error(`System failed with ${code}`))).toBe(true);
      }
      expect(isTransientNetworkError({ name: 'TimeoutError' })).toBe(true);
      expect(isTransientNetworkError(new Error('Connection reset by peer'))).toBe(true);
      expect(isTransientNetworkError(new Error('socket hang up'))).toBe(true);
      expect(isTransientNetworkError(new Error('network timeout'))).toBe(true);
    });

    it('does not classify domain errors or general programming errors as transient network errors', () => {
      expect(isTransientNetworkError(new OlxApiError('API error', 500, 'https://olx.pl'))).toBe(false);
      expect(isTransientNetworkError(new OlxWafError('https://olx.pl', 403))).toBe(false);
      expect(isTransientNetworkError(new TypeError('Cannot read properties of undefined'))).toBe(false);
      expect(isTransientNetworkError(null)).toBe(false);
      expect(isTransientNetworkError(undefined)).toBe(false);
    });

    it('identifies transient errors inside nested cause chains', () => {
      const nestedError = new Error('Wrapper error', {
        cause: { code: 'ECONNRESET' },
      });
      expect(isTransientNetworkError(nestedError)).toBe(true);
    });

    it('retries automatically and recovers on transient ECONNRESET error', async () => {
      mockRequester
        .mockRejectedValueOnce(new Error('read ECONNRESET'))
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ success: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('retries automatically and recovers on transient ETIMEDOUT error', async () => {
      const timeoutErr = new Error('ETIMEDOUT connection timed out');
      (timeoutErr as unknown as { code: string }).code = 'ETIMEDOUT';

      mockRequester
        .mockRejectedValueOnce(timeoutErr)
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ success: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('retries on EAI_AGAIN, ENOTFOUND, ECONNREFUSED, and EPIPE', async () => {
      const codes = ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EPIPE'];

      for (const code of codes) {
        mockRequester.mockReset();
        const err = Object.assign(new Error(`Test error ${code}`), { code });

        mockRequester
          .mockRejectedValueOnce(err)
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code }),
          });

        const client = new OlxHttpClient({
          requester: mockRequester,
          baseRetryDelayMs: 0,
          maxRetries: 1,
        });

        const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
        expect(res.statusCode).toBe(200);
        expect(mockRequester).toHaveBeenCalledTimes(2);
      }
    });

    it('exhausts retry attempts and wraps into OlxApiError with statusCode: 0', async () => {
      mockRequester.mockRejectedValue(new Error('read ECONNRESET'));

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toThrow(OlxApiError);

      expect(mockRequester).toHaveBeenCalledTimes(3); // Initial attempt + 2 retries
    });
  });

  describe('Transient Status Code Classification & Retry', () => {
    it('covers status codes 408, 429, 500, 502, 503, 504', () => {
      const expectedCodes = [408, 429, 500, 502, 503, 504];
      for (const code of expectedCodes) {
        expect(TRANSIENT_STATUS_CODES.has(code)).toBe(true);
      }
    });

    it('retries and succeeds on transient 502 Bad Gateway', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 502,
          headers: { 'content-type': 'text/html' },
          body: 'Bad Gateway',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recovered: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('retries and succeeds on transient 503 Service Unavailable', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 503,
          headers: { 'content-type': 'text/plain' },
          body: 'Service Unavailable',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recovered: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('retries and succeeds on transient 504 Gateway Timeout', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 504,
          headers: { 'content-type': 'text/plain' },
          body: 'Gateway Timeout',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recovered: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('retries and succeeds on transient 429 Too Many Requests with Retry-After', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '5' },
          body: JSON.stringify({ error: 'rate_limit_exceeded' }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recovered: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      const backoffSpy = vi.spyOn(client, 'calculateBackoffDelay').mockReturnValue(0);

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
      expect(backoffSpy).toHaveBeenCalledWith(1, '5');
    });

    it('throws OlxApiError with the failed statusCode when transient retries are exhausted', async () => {
      mockRequester.mockResolvedValue({
        statusCode: 503,
        headers: { 'content-type': 'text/plain' },
        body: 'Overloaded backend',
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        statusCode: 503,
      });

      expect(mockRequester).toHaveBeenCalledTimes(3);
    });
  });

  describe('Non-Retryable HTTP Errors & Programming Exceptions', () => {
    it('does not retry on 400 Bad Request', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'invalid_query' }),
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        statusCode: 400,
      });

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('does not retry on 401 Unauthorized', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 401,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'unauthorized' }),
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        statusCode: 401,
      });

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('does not retry on 404 Not Found', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 404,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'not_found' }),
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/999999' })
      ).rejects.toMatchObject({
        statusCode: 404,
      });

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('does not retry on 403 WAF challenge and throws OlxWafError', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><title>Access Denied</title></head><body>WAF challenge</body></html>',
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toBeInstanceOf(OlxWafError);

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('re-throws programming errors immediately without retrying', async () => {
      mockRequester.mockRejectedValueOnce(new TypeError('Invalid buffer offset'));

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toBeInstanceOf(TypeError);

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });
  });

  describe('Mutation Idempotency & maxRetries Defaulting', () => {
    it('defaults maxRetries to 0 for POST requests', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 503,
        headers: { 'content-type': 'text/plain' },
        body: 'Service Unavailable',
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({
          url: 'https://www.olx.pl/api/partner/threads/123/messages',
          method: 'POST',
          json: { text: 'Hello' },
        })
      ).rejects.toMatchObject({
        statusCode: 503,
      });

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('defaults maxRetries to 0 for DELETE requests', async () => {
      mockRequester.mockRejectedValueOnce(new Error('read ECONNRESET'));

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({
          url: 'https://www.olx.pl/api/v1/users/me/observed-offers/123',
          method: 'DELETE',
        })
      ).rejects.toThrow(OlxApiError);

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('defaults maxRetries to 0 for PUT requests', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 504,
        headers: { 'content-type': 'text/plain' },
        body: 'Gateway Timeout',
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 2,
      });

      await expect(
        client.requestText({
          url: 'https://www.olx.pl/api/v1/offers/123',
          method: 'PUT',
          json: { status: 'active' },
        })
      ).rejects.toMatchObject({
        statusCode: 504,
      });

      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('allows explicit override of maxRetries on mutation requests when safe', async () => {
      mockRequester
        .mockRejectedValueOnce(new Error('read ECONNRESET'))
        .mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ created: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 0,
      });

      const res = await client.requestText({
        url: 'https://www.olx.pl/api/v1/users/me/observed-offers',
        method: 'POST',
        json: { offer_id: '123' },
        maxRetries: 1,
      });

      expect(res.statusCode).toBe(201);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });
  });

  describe('Retry-After Header Handling & Backoff Calculation', () => {
    it('parses Retry-After header with integer seconds', () => {
      const client = new OlxHttpClient({ baseRetryDelayMs: 300 });

      expect(client.calculateBackoffDelay(1, '3')).toBe(3000);
      expect(client.calculateBackoffDelay(1, '  5  ')).toBe(5000);
      expect(client.calculateBackoffDelay(1, ['2'])).toBe(2000);
    });

    it('caps Retry-After delay at 10,000ms (10 seconds)', () => {
      const client = new OlxHttpClient({ baseRetryDelayMs: 300 });

      expect(client.calculateBackoffDelay(1, '30')).toBe(10_000);
      expect(client.calculateBackoffDelay(1, '120')).toBe(10_000);
    });

    it('parses Retry-After header with HTTP date format', () => {
      const client = new OlxHttpClient({ baseRetryDelayMs: 300 });
      const futureDate = new Date(Date.now() + 4000).toUTCString();

      const delay = client.calculateBackoffDelay(1, futureDate);
      expect(delay).toBeGreaterThanOrEqual(2500);
      expect(delay).toBeLessThanOrEqual(5000);
    });

    it('caps HTTP date Retry-After delay at 10,000ms', () => {
      const client = new OlxHttpClient({ baseRetryDelayMs: 300 });
      const farFutureDate = new Date(Date.now() + 60_000).toUTCString();

      const delay = client.calculateBackoffDelay(1, farFutureDate);
      expect(delay).toBe(10_000);
    });

    it('falls back to exponential backoff with full jitter when Retry-After is absent or invalid', () => {
      const client = new OlxHttpClient({ baseRetryDelayMs: 200 });

      const delayAttempt1 = client.calculateBackoffDelay(1);
      // Attempt 1: 200 * 2^0 + [0..200] = 200..400
      expect(delayAttempt1).toBeGreaterThanOrEqual(200);
      expect(delayAttempt1).toBeLessThanOrEqual(450);

      const delayAttempt2 = client.calculateBackoffDelay(2);
      // Attempt 2: 200 * 2^1 + [0..300] = 400..700
      expect(delayAttempt2).toBeGreaterThanOrEqual(400);
      expect(delayAttempt2).toBeLessThanOrEqual(850);
    });

    it('returns 0 delay when baseRetryDelayMs is 0 and no Retry-After is provided', () => {
      const client = new OlxHttpClient({ baseRetryDelayMs: 0 });
      expect(client.calculateBackoffDelay(1)).toBe(0);
      expect(client.calculateBackoffDelay(2)).toBe(0);
    });
  });

  describe('TLS Verification, Realistic Headers, Timeout Clamping, AbortSignal & Bounded Pacing', () => {
    const createdClients: OlxHttpClient[] = [];
    const originalTimeoutEnv = process.env.OLX_HTTP_TIMEOUT_MS;
    const originalLogLevelEnv = process.env.OLX_LOG_LEVEL;

    function createManagedClient(
      config: ConstructorParameters<typeof OlxHttpClient>[0] = {}
    ): OlxHttpClient {
      const client = new OlxHttpClient({
        baseRetryDelayMs: 0,
        maxRetries: 0,
        ...config,
      });
      createdClients.push(client);
      return client;
    }

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      if (originalTimeoutEnv === undefined) {
        delete process.env.OLX_HTTP_TIMEOUT_MS;
      } else {
        process.env.OLX_HTTP_TIMEOUT_MS = originalTimeoutEnv;
      }
      if (originalLogLevelEnv === undefined) {
        delete process.env.OLX_LOG_LEVEL;
      } else {
        process.env.OLX_LOG_LEVEL = originalLogLevelEnv;
      }
      while (createdClients.length > 0) {
        createdClients.pop()!.destroy();
      }
    });

    it('enforces TLS verification by default against self-signed HTTPS servers and allows explicit opt-out', async () => {
      const { key, cert } = createSelfSignedLocalhostCert();
      const server = https.createServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"tls":"ok"}');
      });

      await new Promise<void>((resolve) => {
        server.listen(0, () => resolve());
      });

      try {
        const port = (server.address() as AddressInfo).port;
        const targetUrl = `https://localhost:${port}/health`;

        const strictClient = createManagedClient({
          maxRetries: 0,
          minRequestIntervalMs: 0,
        });
        let tlsErr: unknown;
        try {
          await strictClient.requestJson({ url: targetUrl });
        } catch (err) {
          tlsErr = err;
        }
        expect(tlsErr).toBeDefined();
        const errChainText = [
          tlsErr instanceof Error ? tlsErr.message : String(tlsErr),
          (tlsErr as { code?: string })?.code ?? '',
          (tlsErr as { cause?: Error & { code?: string } })?.cause?.message ?? '',
          (tlsErr as { cause?: Error & { code?: string } })?.cause?.code ?? '',
        ].join(' ');
        expect(errChainText).toMatch(
          /self[- ]signed|certificate|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN/i
        );

        const permissiveClient = createManagedClient({
          maxRetries: 0,
          minRequestIntervalMs: 0,
          rejectUnauthorized: false,
        });
        const ok = await permissiveClient.requestJson<{ tls: string }>({ url: targetUrl });
        expect(ok).toEqual({ tls: 'ok' });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('sends realistic GET, JSON, mutation, and external CDN headers with case-insensitive caller overrides', async () => {
      const seenHeaders: Array<Record<string, string> | undefined> = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        seenHeaders.push(opts.headers as Record<string, string> | undefined);
        const isImg = String(opts.url).includes('olxcdn.com');
        return {
          statusCode: 200,
          headers: { 'content-type': isImg ? 'image/jpeg' : 'application/json' },
          body: isImg ? '' : '{"ok":true}',
          rawBody: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        };
      });

      const client = createManagedClient({ requester: req });

      // 1. Plain GET omits default Accept and Origin, preserves Referer & Accept-Language
      await client.requestText({ url: 'https://www.olx.pl/oferty/', method: 'GET', domain: 'olx.pl' });
      expect(seenHeaders[0]?.Accept).toBeUndefined();
      expect(seenHeaders[0]?.accept).toBeUndefined();
      expect(seenHeaders[0]?.Origin).toBeUndefined();
      expect(seenHeaders[0]?.origin).toBeUndefined();
      expect(seenHeaders[0]?.Referer).toBe('https://www.olx.pl/');
      expect(seenHeaders[0]?.['Accept-Language']).toBe('pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7');

      // 2. JSON GET attaches Accept: application/json..., omits Origin, keeps Referer
      await client.requestJson({
        url: 'https://www.olx.pl/api/v1/offers/',
        method: 'GET',
        domain: 'olx.pl',
      });
      expect(seenHeaders[1]?.Accept).toBe('application/json, text/plain, */*');
      expect(seenHeaders[1]?.Origin).toBeUndefined();
      expect(seenHeaders[1]?.Referer).toBe('https://www.olx.pl/');

      // 3. POST mutation attaches Origin & Referer
      await client.requestJson({
        url: 'https://www.olx.pl/api/partner/threads/1/messages',
        method: 'POST',
        domain: 'olx.pl',
        json: { text: 'hello' },
      });
      expect(seenHeaders[2]?.Origin).toBe('https://www.olx.pl');
      expect(seenHeaders[2]?.Referer).toBe('https://www.olx.pl/');

      // 4. External enforcePublicIp CDN fetch omits marketplace Origin and Referer
      await client.fetchImageAsBase64('https://ireland.apollo.olxcdn.com/v1/files/pic/image', 'olx.pl');
      expect(seenHeaders[3]?.Origin).toBeUndefined();
      expect(seenHeaders[3]?.Referer).toBeUndefined();
      expect(seenHeaders[3]?.Accept).toContain('image/jpeg');

      // 5. Case-insensitive caller overrides do not create duplicate header keys
      await client.requestJson({
        url: 'https://www.olx.pl/api/v1/test',
        method: 'POST',
        domain: 'olx.pl',
        json: { a: 1 },
        headers: {
          accept: 'application/vnd.custom+json',
          origin: 'https://custom.origin.test',
          referer: 'https://custom.referer.test/',
          'accept-language': 'en-US',
          'content-type': 'application/merge-patch+json',
        },
      });
      expect(seenHeaders[4]?.accept).toBe('application/vnd.custom+json');
      expect(seenHeaders[4]?.Accept).toBeUndefined();
      expect(seenHeaders[4]?.origin).toBe('https://custom.origin.test');
      expect(seenHeaders[4]?.Origin).toBeUndefined();
      expect(seenHeaders[4]?.referer).toBe('https://custom.referer.test/');
      expect(seenHeaders[4]?.Referer).toBeUndefined();
      expect(seenHeaders[4]?.['accept-language']).toBe('en-US');
      expect(seenHeaders[4]?.['Accept-Language']).toBeUndefined();
      expect(seenHeaders[4]?.['content-type']).toBe('application/merge-patch+json');
      expect(seenHeaders[4]?.['Content-Type']).toBeUndefined();
    });

    it('clamps OLX_HTTP_TIMEOUT_MS to [1_000, 120_000] with warnings and respects explicit override', async () => {
      const seenTimeouts: number[] = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
        seenTimeouts.push((opts.timeout as { request: number }).request);
        return { statusCode: 200, headers: {}, body: 'ok' };
      });
      process.env.OLX_LOG_LEVEL = 'warn';
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

      process.env.OLX_HTTP_TIMEOUT_MS = '250';
      const lowClient = createManagedClient({ requester: req });
      await lowClient.requestText({ url: 'https://www.olx.pl/oferty/' });
      expect(seenTimeouts[0]).toBe(MIN_HTTP_TIMEOUT_MS);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('clamping to 1000ms'));

      stderrSpy.mockClear();
      process.env.OLX_HTTP_TIMEOUT_MS = '999999';
      const highClient = createManagedClient({ requester: req });
      await highClient.requestText({ url: 'https://www.olx.pl/oferty/' });
      expect(seenTimeouts[1]).toBe(MAX_HTTP_TIMEOUT_MS);
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('clamping to 120000ms'));

      stderrSpy.mockClear();
      process.env.OLX_HTTP_TIMEOUT_MS = 'not-a-number';
      const invalidClient = createManagedClient({ requester: req });
      await invalidClient.requestText({ url: 'https://www.olx.pl/oferty/' });
      expect(seenTimeouts[2]).toBe(15_000);
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('Ignoring invalid OLX_HTTP_TIMEOUT_MS')
      );

      process.env.OLX_HTTP_TIMEOUT_MS = '250';
      const overrideClient = createManagedClient({ requester: req, timeoutMs: 42_000 });
      await overrideClient.requestText({ url: 'https://www.olx.pl/oferty/' });
      expect(seenTimeouts[3]).toBe(42_000);
    });

    it('cancels active sleep timers cleanly on destroy() with OLX_HTTP_DESTROYED', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 503,
        headers: { 'retry-after': '10' },
        body: 'busy',
      });
      const client = createManagedClient({
        requester: req,
        maxRetries: 2,
        baseRetryDelayMs: 1_000,
        minRequestIntervalMs: 0,
      });

      const pending = client
        .requestText({ url: 'https://www.olx.pl/oferty/' })
        .catch((err) => err as unknown);

      await vi.advanceTimersByTimeAsync(0);
      client.destroy();

      const err = await pending;
      expect(err).toBeInstanceOf(OlxError);
      expect((err as OlxError).code).toBe('OLX_HTTP_DESTROYED');
      expect(req).toHaveBeenCalledTimes(1);
    });

    it('aborts queued, sleeping, and retry requests via AbortSignal without invoking requester or leaking queuedRequests', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      // 1. Pre-aborted signal never invokes requester
      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: 'ok',
      });
      const client = createManagedClient({ requester: req, minRequestIntervalMs: 900 });
      const preAborted = new AbortController();
      preAborted.abort(new Error('pre-aborted'));
      await expect(
        client.requestText({
          url: 'https://www.olx.pl/oferty/',
          signal: preAborted.signal,
        })
      ).rejects.toThrow('pre-aborted');
      expect(req).toHaveBeenCalledTimes(0);
      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 0,
        queuedRequests: 0,
      });

      // 2. Abort while sleeping in serialized pacing queue (!requester invoked, queuedRequests -> 0)
      await client.requestText({ url: 'https://www.olx.pl/oferty/1' });
      const queuedCtrl = new AbortController();
      const queuedPromise = client
        .requestText({
          url: 'https://www.olx.pl/oferty/2',
          signal: queuedCtrl.signal,
        })
        .catch((err) => err as unknown);

      await vi.advanceTimersByTimeAsync(0);
      expect(client.getRateLimitStatus('olx.pl').queuedRequests).toBe(1);

      queuedCtrl.abort(new Error('cancelled while sleeping'));
      const queuedErr = await queuedPromise;
      expect((queuedErr as Error).message).toBe('cancelled while sleeping');
      expect(req).toHaveBeenCalledTimes(1);
      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });

      // 3. Abort during non-serialized 429 floor sleep (minRequestIntervalMs === 0)
      const nonSerReq = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': '5' },
          body: '{"error":"slow down"}',
        })
        .mockResolvedValueOnce({ statusCode: 200, headers: {}, body: 'ok' });
      const nonSerClient = createManagedClient({
        requester: nonSerReq,
        maxRetries: 0,
        minRequestIntervalMs: 0,
      });
      await expect(
        nonSerClient.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toThrow(OlxApiError);

      const floorCtrl = new AbortController();
      const floorPromise = nonSerClient
        .requestJson({
          url: 'https://www.olx.pl/api/v1/offers/',
          signal: floorCtrl.signal,
        })
        .catch((err) => err as unknown);
      await vi.advanceTimersByTimeAsync(0);
      expect(nonSerClient.getRateLimitStatus('olx.pl').queuedRequests).toBe(1);
      floorCtrl.abort(new Error('aborted floor wait'));
      expect(((await floorPromise) as Error).message).toBe('aborted floor wait');
      expect(nonSerReq).toHaveBeenCalledTimes(1);
      expect(nonSerClient.getRateLimitStatus('olx.pl').queuedRequests).toBe(0);

      // 4. Aborted request during retry backoff sleep stops immediately without attempt 2
      const retryAbortCtrl = new AbortController();
      const retryAbortReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 503,
        headers: { 'retry-after': '5' },
        body: 'unavailable',
      });
      const retryAbortClient = createManagedClient({
        requester: retryAbortReq,
        maxRetries: 2,
        baseRetryDelayMs: 1_000,
        minRequestIntervalMs: 0,
      });
      const retryAbortPromise = retryAbortClient
        .requestText({
          url: 'https://www.olx.pl/oferty/',
          signal: retryAbortCtrl.signal,
        })
        .catch((err) => err as unknown);
      await vi.advanceTimersByTimeAsync(0);
      expect(retryAbortReq).toHaveBeenCalledTimes(1);
      retryAbortCtrl.abort(new Error('aborted mid-retry'));
      expect(((await retryAbortPromise) as Error).message).toBe('aborted mid-retry');
      expect(retryAbortReq).toHaveBeenCalledTimes(1);
    });

    it('caps 429 pacing wait in both minRequestIntervalMs === 0 and > 0 paths, handles mid-sleep overflow, and skips nextAllowedAt on bypassWafCheck', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      for (const minRequestIntervalMs of [0, 900]) {
        const req = vi
          .fn<HttpRequester>()
          .mockResolvedValueOnce({
            statusCode: 429,
            headers: { 'retry-after': '45' },
            body: '{"error":"rate limit"}',
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: {},
            body: '{"ok":true}',
          });

        const client = createManagedClient({
          requester: req,
          maxRetries: 0,
          minRequestIntervalMs,
          timeoutMs: 10_000,
        });

        await expect(
          client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
        ).rejects.toThrow(OlxApiError);

        // 45_000ms wait > min(10_000, 30_000) -> fast-fails immediately with 429
        await expect(
          client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
        ).rejects.toMatchObject({ statusCode: 429 });
        expect(req).toHaveBeenCalledTimes(1);
        expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
          recentRequestsInWindow: 1,
          queuedRequests: 0,
        });

        // Invalid timeoutMs (<= 0 / NaN) falls back to client.timeoutMs (10_000ms) -> still fast-fails
        await expect(
          client.requestJson({
            url: 'https://www.olx.pl/api/v1/offers/',
            timeoutMs: Number.NaN,
          })
        ).rejects.toMatchObject({ statusCode: 429 });
        await expect(
          client.requestJson({
            url: 'https://www.olx.pl/api/v1/offers/',
            timeoutMs: -1,
          })
        ).rejects.toMatchObject({ statusCode: 429 });

        // bypassWafCheck: true skips the nextAllowedAt floor wait completely
        const bypassPromise = client.requestJson<{ ok: boolean }>({
          url: 'https://www.olx.pl/api/v1/offers/',
          bypassWafCheck: true,
        });
        await vi.advanceTimersByTimeAsync(1_250);
        const bypassRes = await bypassPromise;
        expect(bypassRes).toEqual({ ok: true });
        expect(req).toHaveBeenCalledTimes(2);
      }

      // Mid-sleep 429 extending nextAllowedAt past maxPacingWaitMs fast-fails on wakeup
      let resolveSlow429!: (res: {
        statusCode: number;
        headers: Record<string, string>;
        body: string;
      }) => void;
      const floorReq = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSlow429 = resolve;
            })
        )
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': '4' },
          body: '{"error":"short"}',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '{"ok":true}',
        });

      const floorClient = createManagedClient({
        requester: floorReq,
        maxRetries: 0,
        minRequestIntervalMs: 0,
        timeoutMs: 10_000,
      });

      const slowP = floorClient
        .requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
        .catch((err) => err as unknown);
      const fastP = floorClient
        .requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
        .catch((err) => err as unknown);
      expect(await fastP).toBeInstanceOf(OlxApiError);

      // Enters sleep for 4s (< 10s cap)
      const sleepingP = floorClient
        .requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
        .catch((err) => err as unknown);

      // At T + 2s, slow request extends nextAllowedAt by +25s -> exceeds 10s cap
      await vi.advanceTimersByTimeAsync(2_000);
      resolveSlow429({
        statusCode: 429,
        headers: { 'retry-after': '25' },
        body: '{"error":"long"}',
      });
      expect(await slowP).toBeInstanceOf(OlxApiError);

      await vi.advanceTimersByTimeAsync(2_000);
      const wakeupErr = await sleepingP;
      expect(wakeupErr).toBeInstanceOf(OlxApiError);
      expect((wakeupErr as OlxApiError).statusCode).toBe(429);
      expect((wakeupErr as OlxApiError).message).toMatch(/exceeds 10000ms cap/);
      expect(floorReq).toHaveBeenCalledTimes(2);
      expect(floorClient.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 2,
        queuedRequests: 0,
      });
    });

    it('clears wafState only on 2xx responses and never on 3xx redirects', async () => {
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: {},
          body: '<html><title>Access Denied</title>Reference #99</html>',
        })
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://www.olx.pl/login' },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '<html>ok</html>',
        });

      const client = createManagedClient({ requester: req });

      await expect(
        client.requestText({ url: 'https://www.olx.pl/oferty/' })
      ).rejects.toThrow(OlxWafError);
      expect(client.getWafStatus('olx.pl').blocked).toBe(true);

      const redirRes = await client.requestText({
        url: 'https://www.olx.pl/oferty/',
        followRedirect: false,
        bypassWafCheck: true,
      });
      expect(redirRes.statusCode).toBe(302);
      expect(client.getWafStatus('olx.pl').blocked).toBe(true);

      const okRes = await client.requestText({
        url: 'https://www.olx.pl/oferty/',
        bypassWafCheck: true,
      });
      expect(okRes.statusCode).toBe(200);
      expect(client.getWafStatus('olx.pl')).toEqual({
        domain: 'olx.pl',
        blocked: false,
      });
    });

    it('bounds hostPacing Map size, evicts idle entries without evicting queued hosts, and clears on destroy()', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T00:00:00Z'));

      let releaseQueued!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      const req = vi.fn<HttpRequester>().mockImplementation((opts) => {
        const url = String(opts.url);
        if (url.includes('queued-host.olx.pl')) {
          return new Promise((resolve) => {
            releaseQueued = resolve;
          });
        }
        return Promise.resolve({ statusCode: 200, headers: {}, body: 'ok' });
      });

      const client = createManagedClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRetries: 0,
      });

      // Hold 1 active queued host in hostPacing
      const activePromise = client.requestText({
        url: 'https://queued-host.olx.pl/item',
      });
      await vi.advanceTimersByTimeAsync(0);

      // Populate MAX_HOST_PACING_ENTRIES + 10 idle hosts without advancing TTL -> evicts oldest idle hosts, never queued host
      for (let i = 0; i < MAX_HOST_PACING_ENTRIES + 10; i++) {
        await client.requestText({ url: `https://host-${i}.example.test/ok` });
      }

      const internalMap = (client as unknown as { hostPacing: Map<string, { queuedRequests: number }> })
        .hostPacing;
      expect(internalMap.size).toBe(MAX_HOST_PACING_ENTRIES);
      expect(internalMap.get('queued-host.olx.pl')?.queuedRequests).toBe(1);
      expect(internalMap.has('host-0.example.test')).toBe(false);
      expect(internalMap.has(`host-${MAX_HOST_PACING_ENTRIES + 9}.example.test`)).toBe(true);

      // Advance past HOST_PACING_IDLE_TTL_MS and add one more host -> prunes all idle hosts
      await vi.advanceTimersByTimeAsync(HOST_PACING_IDLE_TTL_MS + 1);
      await client.requestText({ url: 'https://fresh-host.example.test/ok' });
      expect(internalMap.size).toBe(2); // queued-host + fresh-host
      expect(internalMap.get('queued-host.olx.pl')?.queuedRequests).toBe(1);

      releaseQueued({ statusCode: 200, headers: {}, body: 'done' });
      await activePromise;

      client.destroy();
      expect(internalMap.size).toBe(0);
    });
  });
});
