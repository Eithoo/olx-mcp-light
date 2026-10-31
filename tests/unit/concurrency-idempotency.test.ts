import http from 'node:http';
import https from 'node:https';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OlxHttpClient,
  type HttpRequester,
} from '../../src/http/client.js';
import { OlxApiError } from '../../src/http/errors.js';

describe('Empirical Verification: Concurrency & Idempotency Guards (Milestone 1)', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
  });

  describe('Idempotency Guards: Non-GET Mutation Requests Never Retry by Default', () => {
    const MUTATION_METHODS = ['POST', 'PUT', 'DELETE'] as const;
    const TRANSIENT_NETWORK_TEST_CASES = [
      { name: 'ECONNRESET code', error: Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }) },
      { name: 'ETIMEDOUT code', error: Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' }) },
      { name: 'EAI_AGAIN code', error: Object.assign(new Error('DNS lookup temp failure'), { code: 'EAI_AGAIN' }) },
      { name: 'ENOTFOUND code', error: Object.assign(new Error('Host not found'), { code: 'ENOTFOUND' }) },
      { name: 'ECONNREFUSED code', error: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' }) },
      { name: 'EPIPE code', error: Object.assign(new Error('Broken pipe'), { code: 'EPIPE' }) },
      { name: 'TimeoutError name', error: Object.assign(new Error('Request timeout'), { name: 'TimeoutError' }) },
      { name: 'socket hang up message', error: new Error('socket hang up') },
      { name: 'network timeout message', error: new Error('network timeout reached') },
      { name: 'nested cause ECONNRESET', error: new Error('Top error', { cause: { code: 'ECONNRESET' } }) },
    ];

    const TRANSIENT_STATUS_TEST_CASES = [408, 429, 500, 502, 503, 504];

    for (const method of MUTATION_METHODS) {
      describe(`Method ${method}`, () => {
        for (const testCase of TRANSIENT_NETWORK_TEST_CASES) {
          it(`never retries ${method} on transient network error (${testCase.name})`, async () => {
            mockRequester.mockRejectedValueOnce(testCase.error);

            const client = new OlxHttpClient({
              requester: mockRequester,
              baseRetryDelayMs: 0,
              maxRetries: 3, // Client has maxRetries=3 configured, but method is mutation
            });

            await expect(
              client.requestText({
                url: 'https://www.olx.pl/api/v1/test-mutation',
                method,
                json: { data: 'payload' },
              })
            ).rejects.toThrow(OlxApiError);

            // EMPIRICAL PROOF: Must be called exactly once, NEVER retried
            expect(mockRequester).toHaveBeenCalledTimes(1);
          });
        }

        for (const statusCode of TRANSIENT_STATUS_TEST_CASES) {
          it(`never retries ${method} on transient HTTP ${statusCode} response`, async () => {
            mockRequester.mockResolvedValueOnce({
              statusCode,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: `transient_${statusCode}` }),
            });

            const client = new OlxHttpClient({
              requester: mockRequester,
              baseRetryDelayMs: 0,
              maxRetries: 3,
            });

            await expect(
              client.requestText({
                url: 'https://www.olx.pl/api/v1/test-mutation',
                method,
                json: { data: 'payload' },
              })
            ).rejects.toMatchObject({
              statusCode,
            });

            // EMPIRICAL PROOF: Must be called exactly once, NEVER retried
            expect(mockRequester).toHaveBeenCalledTimes(1);
          });
        }

        it(`allows explicit opt-in maxRetries override for ${method} when explicitly configured`, async () => {
          mockRequester
            .mockRejectedValueOnce(new Error('read ECONNRESET'))
            .mockRejectedValueOnce(new Error('read ECONNRESET'))
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ success: true }),
            });

          const client = new OlxHttpClient({
            requester: mockRequester,
            baseRetryDelayMs: 0,
            maxRetries: 0,
          });

          const res = await client.requestText({
            url: 'https://www.olx.pl/api/v1/test-mutation',
            method,
            maxRetries: 2, // Explicitly opt-in to 2 retries
          });

          expect(res.statusCode).toBe(200);
          expect(mockRequester).toHaveBeenCalledTimes(3); // Initial + 2 retries
        });
      });
    }

    it('confirms positive control: GET requests DO retry on transient errors under same client config', async () => {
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

      const res = await client.requestText({
        url: 'https://www.olx.pl/api/v1/test-query',
        method: 'GET',
      });

      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2); // 1 failure + 1 retry
    });
  });

  describe('Concurrency & Agent Singleton Verification', () => {
    it('maintains a single persistent http and https agent across 100 concurrent requests', async () => {
      const client = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxSockets: 4,
        maxFreeSockets: 2,
      });

      const originalHttpAgent = client.httpAgent;
      const originalHttpsAgent = client.httpsAgent;

      expect(originalHttpAgent).toBeInstanceOf(http.Agent);
      expect(originalHttpsAgent).toBeInstanceOf(https.Agent);

      const capturedHttpAgents: unknown[] = [];
      const capturedHttpsAgents: unknown[] = [];

      mockRequester.mockImplementation(async (opts) => {
        const agents = opts.agent as { http?: unknown; https?: unknown } | undefined;
        if (agents) {
          capturedHttpAgents.push(agents.http);
          capturedHttpsAgents.push(agents.https);
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: true }),
        };
      });

      // Fire 100 concurrent requests across various simulated endpoints
      const requests = Array.from({ length: 100 }, (_, i) =>
        client.requestText({
          url: `https://www.olx.pl/api/v1/offers/${i}`,
          method: 'GET',
        })
      );

      const results = await Promise.all(requests);
      expect(results).toHaveLength(100);
      expect(mockRequester).toHaveBeenCalledTimes(100);

      // Verify that every single request was provided the exact same singleton agent instance
      expect(capturedHttpAgents).toHaveLength(100);
      expect(capturedHttpsAgents).toHaveLength(100);

      for (let i = 0; i < 100; i++) {
        expect(capturedHttpAgents[i]).toBe(originalHttpAgent);
        expect(capturedHttpsAgents[i]).toBe(originalHttpsAgent);
      }

      // Verify that the client did not replace or re-create its agents
      expect(client.httpAgent).toBe(originalHttpAgent);
      expect(client.httpsAgent).toBe(originalHttpsAgent);
    });
  });

  describe('Empirical Socket Pooling & Concurrency with Local HTTP Server', () => {
    let server: http.Server;
    let serverUrl: string;
    let activeServerConnections = 0;
    let peakServerConnections = 0;
    let totalConnectionsCreated = 0;

    beforeAll(async () => {
      await new Promise<void>((resolve) => {
        server = http.createServer((req, res) => {
          // Add small delay to keep sockets active during concurrent bursts
          setTimeout(() => {
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Connection': 'keep-alive',
            });
            res.end(JSON.stringify({ receivedUrl: req.url }));
          }, 30);
        });

        server.on('connection', (socket) => {
          totalConnectionsCreated++;
          activeServerConnections++;
          if (activeServerConnections > peakServerConnections) {
            peakServerConnections = activeServerConnections;
          }
          socket.on('close', () => {
            activeServerConnections--;
          });
        });

        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { address: string; port: number };
          serverUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });

    beforeEach(() => {
      peakServerConnections = 0;
    });

    it('enforces maxSockets=4 and reuses sockets across 24 concurrent requests without socket leaks', async () => {
      // Create OlxHttpClient configured to talk to the local server
      // We use a custom requester that delegates to Node's http.request using client.httpAgent
      const client = new OlxHttpClient({
        maxSockets: 4,
        maxFreeSockets: 2,
        keepAlive: true,
        requester: async (opts) => {
          return new Promise((resolve, reject) => {
            const parsedUrl = new URL(opts.url as string);
            const req = http.request(
              {
                hostname: parsedUrl.hostname,
                port: parsedUrl.port,
                path: parsedUrl.pathname + parsedUrl.search,
                method: (opts.method as string) ?? 'GET',
                agent: (opts.agent as { http?: http.Agent })?.http,
                headers: opts.headers as Record<string, string>,
              },
              (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                  body += chunk;
                });
                res.on('end', () => {
                  resolve({
                    statusCode: res.statusCode ?? 200,
                    headers: res.headers as Record<string, string | string[] | undefined>,
                    body,
                  });
                });
              }
            );
            req.on('error', reject);
            req.end();
          });
        },
      });

      const initialConnections = totalConnectionsCreated;

      // Burst of 24 concurrent requests
      const concurrentCount = 24;
      const promises = Array.from({ length: concurrentCount }, (_, i) =>
        client.requestText({ url: `${serverUrl}/concurrent/${i}` })
      );

      const responses = await Promise.all(promises);
      expect(responses).toHaveLength(concurrentCount);
      for (const res of responses) {
        expect(res.statusCode).toBe(200);
      }

      // EMPIRICAL OBSERVATION 1: Peak server connections must NEVER exceed maxSockets (4)
      expect(peakServerConnections).toBeLessThanOrEqual(4);
      expect(peakServerConnections).toBeGreaterThanOrEqual(1);

      // EMPIRICAL OBSERVATION 2: Sockets are pooled and reused across the 24 requests
      const newConnections = totalConnectionsCreated - initialConnections;
      // Because maxSockets=4 and keepAlive=true, total TCP handshakes created should be <= 4 (or very close to 4)
      expect(newConnections).toBeLessThanOrEqual(4);

      // Give Node.js event loop a tick to finalize socket transitions from sockets to freeSockets
      await new Promise((resolve) => setTimeout(resolve, 50));

      // EMPIRICAL OBSERVATION 3: Socket leak check on client.httpAgent
      const hostKey = `127.0.0.1:${new URL(serverUrl).port}:`;
      const activeSockets = client.httpAgent?.sockets[hostKey]?.length ?? 0;
      // All requests have finished, active sockets should be 0
      expect(activeSockets).toBe(0);

      // Free idle sockets kept alive should not exceed maxFreeSockets (2)
      const freeSockets = client.httpAgent?.freeSockets[hostKey]?.length ?? 0;
      expect(freeSockets).toBeLessThanOrEqual(client.maxFreeSockets);

      // Clean up agent sockets
      client.httpAgent?.destroy();
      client.httpsAgent?.destroy();
    });

    it('does not leak sockets when concurrent requests encounter abrupt socket destruction', async () => {
      // Abrupt server that immediately drops connections
      const dropServer = http.createServer((_, res) => {
        res.socket?.destroy();
      });

      let dropPort = 0;
      await new Promise<void>((resolve) => {
        dropServer.listen(0, '127.0.0.1', () => {
          dropPort = (dropServer.address() as { port: number }).port;
          resolve();
        });
      });

      const client = new OlxHttpClient({
        maxSockets: 4,
        maxFreeSockets: 2,
        baseRetryDelayMs: 0,
        maxRetries: 0,
        requester: async (opts) => {
          return new Promise((resolve, reject) => {
            const parsedUrl = new URL(opts.url as string);
            const req = http.request(
              {
                hostname: parsedUrl.hostname,
                port: parsedUrl.port,
                path: parsedUrl.pathname,
                method: (opts.method as string) ?? 'GET',
                agent: (opts.agent as { http?: http.Agent })?.http,
              },
              (res) => {
                res.on('data', () => {});
                res.on('end', () => resolve({ statusCode: 200, headers: {}, body: '' }));
              }
            );
            req.on('error', reject);
            req.end();
          });
        },
      });

      const dropPromises = Array.from({ length: 8 }, () =>
        client.requestText({ url: `http://127.0.0.1:${dropPort}/drop` }).catch((err) => err)
      );

      const errors = await Promise.all(dropPromises);
      expect(errors).toHaveLength(8);
      for (const err of errors) {
        expect(err).toBeInstanceOf(OlxApiError);
      }

      // Give Node.js event loop a tick to finalize socket close and agent cleanup
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Verify no orphaned sockets remain in agent.sockets
      const hostKey = `127.0.0.1:${dropPort}:`;
      const activeSockets = client.httpAgent?.sockets[hostKey]?.length ?? 0;
      expect(activeSockets).toBe(0);

      client.httpAgent?.destroy();
      client.httpsAgent?.destroy();

      await new Promise<void>((resolve) => dropServer.close(() => resolve()));
    });

    it('successfully connects through default gotScraping requester using pooled agent', async () => {
      const client = new OlxHttpClient({
        maxSockets: 4,
        maxFreeSockets: 2,
        keepAlive: true,
      });

      const res = await client.requestText({ url: `${serverUrl}/got-scraping-test` });
      expect(res.statusCode).toBe(200);
      const parsed = JSON.parse(res.body) as { receivedUrl: string };
      expect(parsed.receivedUrl).toBe('/got-scraping-test');

      client.httpAgent?.destroy();
      client.httpsAgent?.destroy();
    });

    it('handles 16 concurrent requests via real gotScraping requester without socket exhaustion', async () => {
      const client = new OlxHttpClient({
        maxSockets: 4,
        maxFreeSockets: 2,
        keepAlive: true,
      });

      const promises = Array.from({ length: 16 }, (_, i) =>
        client.requestText({ url: `${serverUrl}/got-scraping-concurrent/${i}` })
      );

      const results = await Promise.all(promises);
      expect(results).toHaveLength(16);
      for (const res of results) {
        expect(res.statusCode).toBe(200);
      }

      client.httpAgent?.destroy();
      client.httpsAgent?.destroy();
    });
  });
});
