import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isTransientNetworkError,
  OlxHttpClient,
  type HttpRequester,
} from '../../src/http/client.js';
import { OlxApiError } from '../../src/http/errors.js';

describe('OlxHttpClient Empirical Stress & Adversarial Challenge Suite', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
  });

  describe('1. Empirical Retry Behavior & Status Code Stress Tests', () => {
    it('handles simulated ECONNRESET bursts: retries up to maxRetries and succeeds on final attempt', async () => {
      mockRequester
        .mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
        .mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ recovered: true }),
        });

      const client = new OlxHttpClient({
        requester: mockRequester,
        maxRetries: 2,
        baseRetryDelayMs: 0,
      });

      const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(3);
    });

    it('handles simulated ETIMEDOUT bursts: exhausts maxRetries and wraps into OlxApiError with statusCode 0 and cause', async () => {
      const econnErr = Object.assign(new Error('connect ETIMEDOUT 185.150.114.10:443'), {
        code: 'ETIMEDOUT',
      });
      mockRequester.mockRejectedValue(econnErr);

      const client = new OlxHttpClient({
        requester: mockRequester,
        maxRetries: 3,
        baseRetryDelayMs: 0,
      });

      let thrown: unknown;
      try {
        await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(OlxApiError);
      const apiErr = thrown as OlxApiError;
      expect(apiErr.statusCode).toBe(0);
      expect(apiErr.url).toBe('https://www.olx.pl/api/v1/offers/');
      expect(apiErr.cause).toBe(econnErr);
      expect(mockRequester).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
    });

    it.each([500, 502, 503, 504])(
      'retries on HTTP %i and recovers if subsequent attempt returns 200',
      async (statusCode) => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode,
            headers: { 'content-type': 'text/plain' },
            body: `Error ${statusCode}`,
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ok: true, after: statusCode }),
          });

        const client = new OlxHttpClient({
          requester: mockRequester,
          maxRetries: 1,
          baseRetryDelayMs: 0,
        });

        const res = await client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
        expect(res.statusCode).toBe(200);
        expect(mockRequester).toHaveBeenCalledTimes(2);
      }
    );

    it.each([400, 401, 404, 422, 501])(
      'does NOT retry on non-transient status %i and throws OlxApiError immediately',
      async (statusCode) => {
        mockRequester.mockResolvedValueOnce({
          statusCode,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: `error_${statusCode}` }),
        });

        const client = new OlxHttpClient({
          requester: mockRequester,
          maxRetries: 3,
          baseRetryDelayMs: 0,
        });

        await expect(
          client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
        ).rejects.toMatchObject({
          statusCode,
        });
        expect(mockRequester).toHaveBeenCalledTimes(1);
      }
    );
  });

  describe('2. Corner Cases in isTransientNetworkError (Hostile & Edge Inputs)', () => {
    it('safely handles non-string code values without throwing TypeError', () => {
      // Numerical code (e.g., from custom or third-party error representations)
      expect(() => isTransientNetworkError({ code: 500 })).not.toThrow();
      expect(() => isTransientNetworkError({ code: 0 })).not.toThrow();
      expect(() => isTransientNetworkError({ code: null })).not.toThrow();
      expect(() => isTransientNetworkError({ code: true })).not.toThrow();
      expect(() => isTransientNetworkError({ code: {} })).not.toThrow();
    });

    it('safely handles circular cause references without blowing the call stack', () => {
      const errA = new Error('Error A');
      const errB = new Error('Error B');
      (errA as unknown as { cause: unknown }).cause = errB;
      (errB as unknown as { cause: unknown }).cause = errA;

      // Must not throw "RangeError: Maximum call stack size exceeded"
      expect(() => isTransientNetworkError(errA)).not.toThrow();
    });

    it('safely handles deep cause chains up to 50 levels without crashing', () => {
      let currentErr = new Error('Root');
      for (let i = 0; i < 50; i++) {
        const wrapper = new Error(`Level ${i}`, { cause: currentErr });
        currentErr = wrapper;
      }
      expect(isTransientNetworkError(currentErr)).toBe(false);

      const transientLeaf = Object.assign(new Error('Leaf'), { code: 'ECONNRESET' });
      let currentTransient: Error = transientLeaf;
      for (let i = 0; i < 20; i++) {
        const wrapper = new Error(`Level ${i}`, { cause: currentTransient });
        currentTransient = wrapper;
      }
      expect(isTransientNetworkError(currentTransient)).toBe(true);
    });

    it('safely handles weird primitives and objects passed as error', () => {
      expect(isTransientNetworkError(null)).toBe(false);
      expect(isTransientNetworkError(undefined)).toBe(false);
      expect(isTransientNetworkError('some string')).toBe(false);
      expect(isTransientNetworkError(12345)).toBe(false);
      expect(isTransientNetworkError(true)).toBe(false);
      expect(isTransientNetworkError(Symbol('test'))).toBe(false);
      expect(isTransientNetworkError(() => {})).toBe(false);
      expect(isTransientNetworkError({})).toBe(false);
    });
  });

  describe('3. Corner Cases in calculateBackoffDelay (Hostile Inputs & Caps)', () => {
    const client = new OlxHttpClient({ baseRetryDelayMs: 300 });

    it('handles negative, zero, and malformed Retry-After values gracefully', () => {
      // Negative integer string
      const delayNegative = client.calculateBackoffDelay(1, '-5');
      expect(delayNegative).toBeGreaterThanOrEqual(0);
      expect(delayNegative).toBeLessThanOrEqual(10_000);

      // Zero integer string
      const delayZero = client.calculateBackoffDelay(1, '0');
      expect(delayZero).toBeGreaterThanOrEqual(0);
      expect(delayZero).toBeLessThanOrEqual(10_000);

      // Malformed / gibberish string
      const delayMalformed = client.calculateBackoffDelay(1, 'not-a-number');
      expect(delayMalformed).toBeGreaterThanOrEqual(0);
      expect(delayMalformed).toBeLessThanOrEqual(10_000);
      expect(Number.isNaN(delayMalformed)).toBe(false);

      // Whitespace only
      const delayWhitespace = client.calculateBackoffDelay(1, '   ');
      expect(delayWhitespace).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(delayWhitespace)).toBe(false);

      // Empty array
      const delayEmptyArr = client.calculateBackoffDelay(1, []);
      expect(delayEmptyArr).toBeGreaterThanOrEqual(0);
      expect(Number.isNaN(delayEmptyArr)).toBe(false);
    });

    it('handles past and far future HTTP-date strings in Retry-After', () => {
      // Past HTTP date: must not yield negative delay
      const pastDate = 'Wed, 21 Oct 2015 07:28:00 GMT';
      const delayPast = client.calculateBackoffDelay(1, pastDate);
      expect(delayPast).toBeGreaterThanOrEqual(0);
      expect(delayPast).toBeLessThanOrEqual(10_000);
      expect(Number.isNaN(delayPast)).toBe(false);

      // Far future date: must strictly cap at 10,000ms
      const futureDate = 'Fri, 31 Dec 2099 23:59:59 GMT';
      const delayFuture = client.calculateBackoffDelay(1, futureDate);
      expect(delayFuture).toBe(10_000);
    });

    it('handles extreme attempt numbers without NaN or negative delay', () => {
      // Very high attempt: exponential overflow to Infinity
      const delayHigh = client.calculateBackoffDelay(100);
      expect(delayHigh).toBe(10_000);
      expect(Number.isFinite(delayHigh)).toBe(true);

      const delayOverflow = client.calculateBackoffDelay(2000);
      expect(delayOverflow).toBe(10_000);
      expect(Number.isFinite(delayOverflow)).toBe(true);

      // Negative attempt
      const delayNegAttempt = client.calculateBackoffDelay(-5);
      expect(delayNegAttempt).toBeGreaterThanOrEqual(0);
      expect(delayNegAttempt).toBeLessThanOrEqual(10_000);
      expect(Number.isNaN(delayNegAttempt)).toBe(false);

      // NaN attempt
      const delayNaNAttempt = client.calculateBackoffDelay(NaN);
      // Even if attempt is NaN, it should not crash the process
      expect(typeof delayNaNAttempt).toBe('number');
    });

    it('returns strictly 0 when baseRetryDelayMs is 0 or negative', () => {
      const zeroDelayClient = new OlxHttpClient({ baseRetryDelayMs: 0 });
      expect(zeroDelayClient.calculateBackoffDelay(1)).toBe(0);
      expect(zeroDelayClient.calculateBackoffDelay(5)).toBe(0);

      const negativeDelayClient = new OlxHttpClient({ baseRetryDelayMs: -500 });
      expect(negativeDelayClient.calculateBackoffDelay(1)).toBe(0);
      expect(negativeDelayClient.calculateBackoffDelay(5)).toBe(0);
    });
  });

  describe('4. Real Socket Pooling Limits (maxSockets: 4)', () => {
    it('empirically enforces maxSockets = 4 concurrent active sockets against a real HTTP server', async () => {
      let activeSockets = 0;
      let peakActiveSockets = 0;
      let totalRequestsReceived = 0;

      // Spin up a real Node.js HTTP server
      const server = http.createServer(async (_req, res) => {
        totalRequestsReceived++;
        // Hold connection open for 60ms to force concurrency bottleneck
        await new Promise((resolve) => setTimeout(resolve, 60));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, reqId: totalRequestsReceived }));
      });

      server.on('connection', (socket) => {
        activeSockets++;
        if (activeSockets > peakActiveSockets) {
          peakActiveSockets = activeSockets;
        }
        socket.on('close', () => {
          activeSockets--;
        });
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      const port = (server.address() as AddressInfo).port;
      const targetUrl = `http://127.0.0.1:${port}/test`;

      try {
        // Instantiate OlxHttpClient with maxSockets: 4
        const client = new OlxHttpClient({
          maxSockets: 4,
          maxFreeSockets: 2,
          keepAlive: true,
          baseRetryDelayMs: 0,
        });

        expect(client.httpAgent).toBeDefined();
        expect(client.httpAgent?.maxSockets).toBe(4);

        // Custom requester executing requests directly through the client's configured agent
        const agent = client.httpAgent!;
        const pooledRequester: HttpRequester = async (opts) => {
          return new Promise((resolve, reject) => {
            const req = http.request(
              opts.url as string,
              {
                agent,
                method: (opts.method as string) ?? 'GET',
                headers: opts.headers as Record<string, string>,
              },
              (res) => {
                let data = '';
                res.on('data', (chunk) => {
                  data += chunk;
                });
                res.on('end', () => {
                  resolve({
                    statusCode: res.statusCode ?? 200,
                    body: data,
                    headers: res.headers as Record<string, string>,
                  });
                });
              }
            );
            req.on('error', reject);
            req.end();
          });
        };

        const pooledClient = new OlxHttpClient({
          maxSockets: 4,
          maxFreeSockets: 2,
          keepAlive: true,
          baseRetryDelayMs: 0,
          requester: pooledRequester,
        });

        // Fire 12 concurrent requests simultaneously
        const promises = Array.from({ length: 12 }, (_, i) =>
          pooledClient.requestText({ url: `${targetUrl}?i=${i}` })
        );

        const results = await Promise.all(promises);

        expect(results).toHaveLength(12);
        for (const res of results) {
          expect(res.statusCode).toBe(200);
        }
        expect(totalRequestsReceived).toBe(12);

        // Verification: Peak active sockets created by the pool must NOT exceed maxSockets (4)
        expect(peakActiveSockets).toBeLessThanOrEqual(4);
        expect(peakActiveSockets).toBeGreaterThanOrEqual(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('5. Agent Options Propagation & Header Preservation', () => {
    it('properly passes custom timeoutMs, custom headers, and searchParams into requester', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });

      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
      });

      await client.requestText({
        url: 'https://www.olx.pl/api/v1/offers/',
        method: 'GET',
        timeoutMs: 8000,
        headers: {
          Authorization: 'Bearer test-token-123',
          'X-Custom-Header': 'custom-value',
        },
        searchParams: {
          q: 'thinkpad',
          page: 1,
          empty: '',
          omitted: undefined,
        },
      });

      expect(mockRequester).toHaveBeenCalledTimes(1);
      const passedOpts = mockRequester.mock.calls[0]![0] as Record<string, unknown>;

      expect(passedOpts.timeout).toEqual({ request: 8000 });
      const headers = passedOpts.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer test-token-123');
      expect(headers['X-Custom-Header']).toBe('custom-value');
      expect(headers.Referer).toBe('https://www.olx.pl/');

      const searchParams = passedOpts.searchParams as Record<string, unknown>;
      expect(searchParams.q).toBe('thinkpad');
      expect(searchParams.page).toBe(1);
      expect(searchParams.empty).toBeUndefined();
      expect(searchParams.omitted).toBeUndefined();

      const passedAgent = passedOpts.agent as { http?: http.Agent; https?: https.Agent };
      expect(passedAgent.http).toBe(client.httpAgent);
      expect(passedAgent.https).toBe(client.httpsAgent);
    });
  });
});
