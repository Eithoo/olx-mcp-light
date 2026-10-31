import http from 'node:http';
import https from 'node:https';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isTransientNetworkError,
  OlxHttpClient,
  TRANSIENT_NETWORK_ERRORS,
  TRANSIENT_STATUS_CODES,
  type HttpRequester,
} from '../../src/http/client.js';
import { OlxApiError, OlxWafError } from '../../src/http/errors.js';

describe('OlxHttpClient & Connection Pooling (Milestone 1)', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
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
});
