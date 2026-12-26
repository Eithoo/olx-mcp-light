/**
 * @fileoverview Gate 2 Challenger regression tests for reproducible defects uncovered
 * during empirical probing of WAF error sanitization and OlxHttpClient lifecycle teardown.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthStorage } from '../../src/auth/storage.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxWafError } from '../../src/http/errors.js';
import { createOlxMcpServer } from '../../src/server.js';
import { performHealthCheck } from '../../src/tools/health.tools.js';
import type { NormalizedSearchResult } from '../../src/types/domain.js';

describe('Gate 2 Challenger Regressions', () => {
  const createdClients: OlxHttpClient[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe('Regression 1: Retry-After control-character normalization and ANSI Bearer redaction', () => {
    const poisonedRetryAfter =
      '45\x00\x0b\x1b[31mBearer my_secret_jwt_12345678\r\n\x7fCookie: sid=xyz';

    it('strips all ASCII control characters and redacts Bearer/Cookie secrets in OlxWafError.toJSON()', () => {
      const err = new OlxWafError(
        'https://www.olx.pl/api/v1/offers/?access_token=qs_tok_123',
        429,
        'Cloudflare WAF challenge',
        30_000,
        {
          source: 'upstream',
          marker: 'cloudflare',
          retryAfterSource: 'header',
          upstreamRetryAfter: poisonedRetryAfter,
        }
      );

      expect(err.upstreamRetryAfter).toBeDefined();
      expect(err.upstreamRetryAfter).not.toMatch(/[\u0000-\u001f\u007f]/);

      const json = JSON.stringify(err.toJSON());
      expect(json).not.toContain('my_secret_jwt_12345678');
      expect(json).not.toContain('sid=xyz');
      expect(json).not.toContain('qs_tok_123');
      expect(json).not.toMatch(/\\u0000|\\u000b|\\u001b|\\u007f/);
    });

    it('strips control chars and redacts secrets across HTTP WAF -> search_listings wafError -> HealthCheckReport.wafStatus', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-challenger-r1-'));
      tempDirs.push(tempDir);

      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 1,
                title: 'ThinkPad T480',
                url: 'https://www.olx.pl/d/oferta/tp-ID1.html',
                created_time: '2026-10-30T10:00:00+01:00',
                params: [],
              },
            ],
            metadata: { visible_total_count: 1 },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': poisonedRetryAfter },
          body: '<!doctype html><html><div class="cf-chl-widget"></div></html>',
        });

      const ctx = createOlxMcpServer({
        httpClientConfig: { requester: req, baseRetryDelayMs: 0, maxRetries: 0 },
        authFilePath: path.join(tempDir, 'auth.json'),
        enableKeepAlive: false,
      });

      const [ct, st] = InMemoryTransport.createLinkedPair();
      await ctx.server.connect(st);
      const client = new Client({ name: 'challenger-r1', version: '1.0.0' });
      await client.connect(ct);

      try {
        const searchPromise = client.callTool({
          name: 'search_listings',
          arguments: { queries: ['q1', 'q2'], domain: 'olx.pl' },
        });
        await vi.advanceTimersByTimeAsync(500);
        const searchRes = await searchPromise;
        expect(searchRes.isError).toBeFalsy();

        const searchPayload = JSON.parse(
          (searchRes.content as Array<{ text: string }>)[0]!.text
        ) as NormalizedSearchResult;
        expect(searchPayload.partial).toBe(true);

        const retryAfterInSearch = String(searchPayload.wafError?.upstreamRetryAfter ?? '');
        expect(retryAfterInSearch).not.toMatch(/[\u0000-\u001f\u007f]/);
        expect(JSON.stringify(searchPayload.wafError)).not.toContain('my_secret_jwt_12345678');
        expect(JSON.stringify(searchPayload.wafError)).not.toContain('sid=xyz');

        const healthReport = await performHealthCheck({
          httpClient: ctx.httpClient,
          authStorage: new AuthStorage(path.join(tempDir, 'auth.json')),
        });
        const retryAfterInHealth = healthReport.wafStatus['olx.pl']?.lastUpstreamRetryAfter ?? '';
        expect(retryAfterInHealth).not.toMatch(/[\u0000-\u001f\u007f]/);
        expect(JSON.stringify(healthReport)).not.toContain('my_secret_jwt_12345678');
        expect(JSON.stringify(healthReport)).not.toContain('sid=xyz');
      } finally {
        await client.close();
        await ctx.server.close();
        ctx.destroy();
      }
    });
  });

  describe('Regression 2: OlxHttpClient.destroy() cancels pending pacing/backoff sleep timers', () => {
    it('cancels pending RPM sleep timers on destroy(), rejects queued waiters promptly, and never invokes requester post-destroy', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: '{"ok":true}',
      });

      const client = new OlxHttpClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 1,
        baseRetryDelayMs: 0,
      });
      createdClients.push(client);

      await client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/?id=1' });
      expect(req).toHaveBeenCalledTimes(1);

      let queuedSettled = false;
      const queuedReq = client
        .requestJson({ url: 'https://www.olx.pl/api/v1/offers/?id=2' })
        .then(
          () => {
            queuedSettled = true;
            return 'resolved';
          },
          (err: unknown) => {
            queuedSettled = true;
            return err;
          }
        );

      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      client.destroy();

      // Pending sleep timer must be cleared immediately and queued waiter settled
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(queuedSettled).toBe(true);
      const outcome = await queuedReq;
      expect(outcome).toBeInstanceOf(Error);

      // Advancing past the 60s window must never execute requester post-destroy
      await vi.advanceTimersByTimeAsync(65_000);
      expect(req).toHaveBeenCalledTimes(1);
    });
  });
});
