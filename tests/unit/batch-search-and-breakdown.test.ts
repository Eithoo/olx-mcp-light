/**
 * @fileoverview Unit and MCP-tool tests for Milestone 3:
 * Batch Search Pipeline, `per_query_limit`, Round-Robin Interleaving,
 * `queryBreakdown`, Filtered Counts/Scope, Multi-Domain × Multi-Query WAF Recovery,
 * and `include_images` Partial WAF Preservation.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OlxDomain } from '../../src/config/domains.js';
import type { HttpRequester } from '../../src/http/client.js';
import { OlxAuthError, OlxGeoBlockError } from '../../src/http/errors.js';
import { createOlxMcpServer, type OlxMcpServerContext } from '../../src/server.js';
import { toBasicSearchResult } from '../../src/tools/search.tools.js';
import type {
  BasicSearchResult,
  NormalizedListingDetails,
  NormalizedMultiSearchResult,
  NormalizedSearchResult,
} from '../../src/types/domain.js';

interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface MockOfferSpec {
  id: number;
  title: string;
  amount?: number | null;
  currency?: string;
  createdAt?: string;
  description?: string;
  domain?: OlxDomain;
  promoted?: boolean;
  photos?: string[];
}

function makeAtlasSearchPayload(
  items: MockOfferSpec[],
  options: {
    visibleTotalCount?: number;
    totalElements?: number;
    hasNext?: boolean;
  } = {}
) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      data: items.map((item) => ({
        id: item.id,
        title: item.title,
        url: `https://www.${item.domain ?? 'olx.pl'}/d/oferta/item-${item.id}-ID${item.id}.html`,
        created_time: item.createdAt ?? '2026-10-30T10:00:00+01:00',
        last_refresh_time: item.createdAt ?? '2026-10-30T10:00:00+01:00',
        ...(item.description !== undefined ? { description: item.description } : {}),
        business: false,
        promoted: Boolean(item.promoted),
        promotion: item.promoted ? { highlighted: true } : undefined,
        photos: (item.photos ?? []).map((link) => ({ link })),
        params:
          item.amount !== undefined && item.amount !== null
            ? [
                {
                  key: 'price',
                  name: 'Cena',
                  type: 'price',
                  value: {
                    value: item.amount,
                    currency: item.currency ?? 'PLN',
                    negotiable: false,
                    label: `${item.amount} ${item.currency ?? 'PLN'}`,
                  },
                },
              ]
            : [
                {
                  key: 'price',
                  name: 'Cena',
                  type: 'price',
                  value: {
                    value: null,
                    type: 'free',
                    currency: item.currency ?? 'PLN',
                    label: 'Free',
                  },
                },
              ],
        location: {
          city: { id: 10, name: 'Warszawa' },
          region: { id: 30, name: 'Mazowieckie' },
        },
      })),
      metadata: {
        visible_total_count: options.visibleTotalCount ?? items.length,
        total_elements: options.totalElements ?? options.visibleTotalCount ?? items.length,
      },
      links: options.hasNext ? { next: { href: 'https://www.olx.pl/api/v1/offers/?offset=50' } } : {},
    }),
  };
}

function makeWafHtmlResponse(statusCode: 403 | 429 = 403) {
  return {
    statusCode,
    headers: { 'content-type': 'text/html', ...(statusCode === 429 ? { 'retry-after': '45' } : {}) },
    body: '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Blocked</body></html>',
  };
}

const TINY_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

async function settleWithFakeTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  let value!: T;
  let caught: unknown;
  let hasError = false;

  promise.then(
    (v) => {
      settled = true;
      value = v;
    },
    (e) => {
      settled = true;
      hasError = true;
      caught = e;
    }
  );

  for (let step = 0; step < 40 && !settled; step++) {
    await vi.advanceTimersByTimeAsync(200);
  }

  if (!settled) {
    throw new Error('Timed out settling async operation under fake timers');
  }
  if (hasError) {
    throw caught;
  }
  return value;
}

function parseTextPayload<T>(result: Record<string, unknown>): T {
  const blocks = result.content as McpContentBlock[];
  const text = blocks.find((b) => b.type === 'text')?.text;
  if (!text) {
    throw new Error('Expected text block in MCP tool response');
  }
  return JSON.parse(text) as T;
}

describe('Milestone 3 — Batch Search Pipeline, Breakdown, Filtered Scope & WAF Partial Recovery', () => {
  let tempDir: string;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let serverContext: OlxMcpServerContext;
  let client: Client;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-m3-batch-'));
    mockRequester = vi.fn<HttpRequester>();

    serverContext = createOlxMcpServer({
      httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0, maxRetries: 0 },
      authFilePath: path.join(tempDir, 'auth.json'),
      enableKeepAlive: false,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverContext.server.connect(serverTransport);

    client = new Client({ name: 'm3-batch-client', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await client.close().catch(() => undefined);
    await serverContext.server.close().catch(() => undefined);
    serverContext.destroy();
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  // =========================================================================
  // 1. per_query_limit (1..50) & SCHEMA VALIDATION
  // =========================================================================
  describe('1. per_query_limit (1..50) & schema validation', () => {
    it.each([0, -1, 51, 1.5, '2' as unknown as number])(
      'rejects invalid per_query_limit=%p on both search_listings and search_listings_basic',
      async (invalidLimit) => {
        const resFull = await client.callTool({
          name: 'search_listings',
          arguments: { queries: ['q1', 'q2'], per_query_limit: invalidLimit, domain: 'olx.pl' },
        });
        expect(resFull.isError).toBe(true);

        const resBasic = await client.callTool({
          name: 'search_listings_basic',
          arguments: { queries: ['q1', 'q2'], per_query_limit: invalidLimit, domain: 'olx.pl' },
        });
        expect(resBasic.isError).toBe(true);
        expect(mockRequester).not.toHaveBeenCalled();
      }
    );

    it('accepts boundary per_query_limit values 1 and 50 on both tools', async () => {
      mockRequester.mockResolvedValue(makeAtlasSearchPayload([]));

      for (const validLimit of [1, 50]) {
        const resFull = await settleWithFakeTimers(
          client.callTool({
            name: 'search_listings',
            arguments: { queries: ['q1', 'q2'], per_query_limit: validLimit, domain: 'olx.pl' },
          })
        );
        expect(resFull.isError).toBeFalsy();

        const resBasic = await settleWithFakeTimers(
          client.callTool({
            name: 'search_listings_basic',
            arguments: { queries: ['q1', 'q2'], per_query_limit: validLimit, domain: 'olx.pl' },
          })
        );
        expect(resBasic.isError).toBeFalsy();
      }
    });

    it('prevents broad query #1 from crowding out niche query #2+ on single-domain and multi-domain searches', async () => {
      const byDomainAndQuery: Record<string, MockOfferSpec[]> = {
        'olx.pl:broad': [
          { id: 101, title: 'Broad PL 1', amount: 100, domain: 'olx.pl' },
          { id: 102, title: 'Broad PL 2', amount: 110, domain: 'olx.pl' },
          { id: 103, title: 'Broad PL 3', amount: 120, domain: 'olx.pl' },
          { id: 104, title: 'Broad PL 4', amount: 130, domain: 'olx.pl' },
        ],
        'olx.pl:niche': [
          { id: 201, title: 'Niche PL 1', amount: 500, domain: 'olx.pl' },
          { id: 202, title: 'Niche PL 2', amount: 510, domain: 'olx.pl' },
        ],
        'olx.ro:broad': [
          { id: 301, title: 'Broad RO 1', amount: 90, currency: 'RON', domain: 'olx.ro' },
          { id: 302, title: 'Broad RO 2', amount: 95, currency: 'RON', domain: 'olx.ro' },
          { id: 303, title: 'Broad RO 3', amount: 105, currency: 'RON', domain: 'olx.ro' },
        ],
        'olx.ro:niche': [
          { id: 401, title: 'Niche RO 1', amount: 600, currency: 'RON', domain: 'olx.ro' },
          { id: 402, title: 'Niche RO 2', amount: 610, currency: 'RON', domain: 'olx.ro' },
        ],
      };

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const domain = url.includes('olx.ro') ? 'olx.ro' : 'olx.pl';
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        return makeAtlasSearchPayload(byDomainAndQuery[`${domain}:${q}`] ?? []);
      });

      // Single-domain: limit=4, per_query_limit=2, sort_by=price_asc
      // Without per_query_limit, all 4 Broad PL items (100..130) would crowd out Niche PL (500..510).
      const singleRes = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['broad', 'niche'],
            domain: 'olx.pl',
            sort_by: 'price_asc',
            per_query_limit: 2,
            limit: 4,
          },
        })
      );
      expect(singleRes.isError).toBeFalsy();
      const singleData = parseTextPayload<NormalizedSearchResult>(singleRes);
      expect(singleData.listings.map((l) => l.id)).toEqual(['101', '102', '201', '202']);
      expect(singleData.queryBreakdown).toEqual([
        { query: 'broad', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 2 },
        { query: 'niche', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 2 },
      ]);

      // Multi-domain: domains=['olx.pl', 'olx.ro'], per_query_limit=1, limit=4, sort_by=price_asc
      const multiRes = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['broad', 'niche'],
            domains: ['olx.pl', 'olx.ro'],
            currency: 'PLN',
            sort_by: 'price_asc',
            per_query_limit: 1,
            limit: 4,
          },
        })
      );
      expect(multiRes.isError).toBeFalsy();
      const multiData = parseTextPayload<NormalizedMultiSearchResult>(multiRes);

      // Per-domain listingIds & returnedCount reflect only the final consolidated listings
      expect(multiData.resultsByDomain['olx.pl']?.listings).toBeUndefined();
      expect(multiData.resultsByDomain['olx.ro']?.listings).toBeUndefined();
      expect(multiData.resultsByDomain['olx.pl']?.listingIds).toEqual(['201']);
      expect(multiData.resultsByDomain['olx.ro']?.listingIds).toEqual(['301']);
      expect(multiData.resultsByDomain['olx.pl']?.returnedCount).toBe(1);
      expect(multiData.resultsByDomain['olx.ro']?.returnedCount).toBe(1);
      // Merged sub-query capped at 1 per query => broad contributes 1 (301/101 cheapest) and niche contributes 1 (201)
      expect(multiData.returnedCount).toBe(2);
      expect(multiData.queryBreakdown).toEqual([
        { query: 'broad', status: 'ok', upstreamTotalCount: 7, matchedCount: 7, returnedCount: 1 },
        { query: 'niche', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 1 },
      ]);
    });

    it('caps subQueryFetchLimit to per_query_limit when include_details: true and no keyword filters, but keeps fetchLimit when exclude_terms is active', async () => {
      const capturedLimits: Array<{ query: string; limit: unknown }> = [];
      const fetchedDetailIds: string[] = [];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        const directMatch = url.match(/\/api\/v1\/offers\/(\d+)$/);
        if (directMatch) {
          fetchedDetailIds.push(directMatch[1]!);
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: Number(directMatch[1]),
                title: `Detail #${directMatch[1]}`,
                description: '<p>Clean detail</p>',
                url,
                params: [],
              },
            }),
          };
        }
        const q = String(sp?.query ?? '');
        capturedLimits.push({ query: q, limit: sp?.limit });
        return makeAtlasSearchPayload([
          { id: q === 'q1' ? 501 : 601, title: `${q} Item 1` },
          { id: q === 'q1' ? 502 : 602, title: `${q} Item 2` },
        ]);
      });

      // Without keyword filters: subQueryFetchLimit = min(20, 2) = 2
      const resNoKw = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2'],
            domain: 'olx.pl',
            include_details: true,
            per_query_limit: 2,
            limit: 20,
          },
        })
      );
      expect(resNoKw.isError).toBeFalsy();
      expect(capturedLimits).toEqual([
        { query: 'q1', limit: 2 },
        { query: 'q2', limit: 2 },
      ]);
      expect(fetchedDetailIds).toEqual(['501', '502', '601', '602']);

      // With exclude_terms: adapter receives excludeTerms so AtlasV1Adapter uses upstream fetchLimit=50
      capturedLimits.length = 0;
      const resWithKw = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2'],
            domain: 'olx.pl',
            include_details: true,
            per_query_limit: 2,
            exclude_terms: ['broken'],
            limit: 20,
          },
        })
      );
      expect(resWithKw.isError).toBeFalsy();
      expect(capturedLimits).toEqual([
        { query: 'q1', limit: 50 },
        { query: 'q2', limit: 50 },
      ]);
    });

    it('forces totalCountScope to filtered_window whenever per_query_limit truncates any filtered sub-query before cross-query deduplication', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        if (q === 'q1') {
          return makeAtlasSearchPayload(
            [
              { id: 701, title: 'ThinkPad T480 A' },
              { id: 702, title: 'ThinkPad T480 B' },
              { id: 703, title: 'ThinkPad T480 C' },
              { id: 704, title: 'ThinkPad Broken', description: 'broken' },
            ],
            { visibleTotalCount: 4, hasNext: false }
          );
        }
        return makeAtlasSearchPayload(
          [
            { id: 701, title: 'ThinkPad T480 A' },
            { id: 705, title: 'ThinkPad X1' },
          ],
          { visibleTotalCount: 2, hasNext: false }
        );
      });

      // q1 has 3 matched items after exclude_terms, sliced to per_query_limit=2 => truncated => filtered_window
      const truncatedRes = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2'],
            domain: 'olx.pl',
            exclude_terms: ['broken'],
            per_query_limit: 2,
            limit: 10,
          },
        })
      );
      expect(truncatedRes.isError).toBeFalsy();
      const truncatedData = parseTextPayload<NormalizedSearchResult>(truncatedRes);
      expect(truncatedData.totalCountScope).toBe('filtered_window');
      expect(truncatedData.upstreamTotalCount).toBe(6);
      // Uncapped deduplicated matched items: 701, 702, 703, 705 => 4
      expect(truncatedData.totalCount).toBe(4);

      // When per_query_limit=5 does NOT truncate any sub-query, totalCountScope stays filtered_exact
      const exactRes = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2'],
            domain: 'olx.pl',
            exclude_terms: ['broken'],
            per_query_limit: 5,
            limit: 10,
          },
        })
      );
      expect(exactRes.isError).toBeFalsy();
      const exactData = parseTextPayload<NormalizedSearchResult>(exactRes);
      expect(exactData.totalCountScope).toBe('filtered_exact');
      expect(exactData.totalCount).toBe(4);
    });
  });

  // =========================================================================
  // 2. ROUND-ROBIN INTERLEAVING (RELEVANCE ONLY) VS NEWEST TIE ORDER
  // =========================================================================
  describe('2. Round-robin interleaving (relevance only) vs newest tie preservation', () => {
    it('interleaves round-robin across queries under sort_by: relevance before deduplication so niche hits survive limit', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        if (q === 'broad') {
          return makeAtlasSearchPayload([
            { id: 1, title: 'Broad 1' },
            { id: 2, title: 'Broad 2' },
            { id: 3, title: 'Broad 3' },
            { id: 4, title: 'Broad 4' },
          ]);
        }
        if (q === 'niche_a') {
          return makeAtlasSearchPayload([
            { id: 1, title: 'Broad 1 (dup in niche_a)' },
            { id: 5, title: 'Niche A 1' },
          ]);
        }
        return makeAtlasSearchPayload([
          { id: 6, title: 'Niche B 1' },
          { id: 7, title: 'Niche B 2' },
        ]);
      });

      const res = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['broad', 'niche_a', 'niche_b'],
            domain: 'olx.pl',
            sort_by: 'relevance',
            limit: 5,
          },
        })
      );
      expect(res.isError).toBeFalsy();
      const data = parseTextPayload<NormalizedSearchResult>(res);

      // Rank 0: 1 (broad), 1 skipped (dup from niche_a), 6 (niche_b)
      // Rank 1: 2 (broad), 5 (niche_a), 7 (niche_b)
      // Sliced to limit=5: [1, 6, 2, 5, 7]
      expect(data.listings.map((l) => l.id)).toEqual(['1', '6', '2', '5', '7']);
      expect(data.queryBreakdown).toEqual([
        { query: 'broad', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 2 },
        { query: 'niche_a', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 1 },
        { query: 'niche_b', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 2 },
      ]);
      expect(data.queryBreakdown!.reduce((sum, b) => sum + b.returnedCount, 0)).toBe(
        data.returnedCount
      );
    });

    it('preserves sequential q1-before-q2 order under sort_by: newest on identical timestamps', async () => {
      const sameTimestamp = '2026-10-30T10:00:00+01:00';
      mockRequester.mockImplementation(async (opts) => {
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        if (q === 'q1') {
          return makeAtlasSearchPayload([
            { id: 11, title: 'Q1 First', createdAt: sameTimestamp },
            { id: 12, title: 'Q1 Second', createdAt: sameTimestamp },
          ]);
        }
        return makeAtlasSearchPayload([
          { id: 21, title: 'Q2 First', createdAt: sameTimestamp },
          { id: 22, title: 'Q2 Second', createdAt: sameTimestamp },
        ]);
      });

      const res = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2'],
            domain: 'olx.pl',
            sort_by: 'newest',
            limit: 4,
          },
        })
      );
      expect(res.isError).toBeFalsy();
      const data = parseTextPayload<NormalizedSearchResult>(res);

      // Sequential tie order: all q1 items precede q2 items
      expect(data.listings.map((l) => l.id)).toEqual(['11', '12', '21', '22']);
    });
  });

  // =========================================================================
  // 3. queryBreakdown OMISSION & POST-DEDUP/POST-LIMIT ATTRIBUTION
  // =========================================================================
  describe('3. queryBreakdown omission on single query & post-dedup/post-limit attribution', () => {
    it('omits queryBreakdown on single-query searches (single query, 1-element queries, or duplicate query+queries)', async () => {
      mockRequester.mockResolvedValue(
        makeAtlasSearchPayload([{ id: 1, title: 'Single Item' }])
      );

      for (const args of [
        { query: 'thinkpad', domain: 'olx.pl' },
        { queries: ['thinkpad'], domain: 'olx.pl' },
        { query: 'ThinkPad', queries: ['thinkpad'], domain: 'olx.pl' },
      ]) {
        const resFull = await client.callTool({ name: 'search_listings', arguments: args });
        const fullData = parseTextPayload<NormalizedSearchResult>(resFull);
        expect(fullData.queryBreakdown).toBeUndefined();
        expect('queryBreakdown' in fullData).toBe(false);

        const resBasic = await client.callTool({ name: 'search_listings_basic', arguments: args });
        const basicData = parseTextPayload<BasicSearchResult>(resBasic);
        expect(basicData.queryBreakdown).toBeUndefined();
        expect('queryBreakdown' in basicData).toBe(false);
      }

      const resMulti = await client.callTool({
        name: 'search_listings',
        arguments: { query: 'thinkpad', domains: ['olx.pl', 'olx.ro'] },
      });
      const multiData = parseTextPayload<NormalizedMultiSearchResult>(resMulti);
      expect(multiData.queryBreakdown).toBeUndefined();
      expect('queryBreakdown' in multiData).toBe(false);
    });

    it('attributes returnedCount strictly post-dedup and post-limit so sum(returnedCount) === returnedCount', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        if (q === 'q1') {
          return makeAtlasSearchPayload([
            { id: 1, title: 'Cheap 1', amount: 100 },
            { id: 2, title: 'Expensive 2', amount: 900 },
          ]);
        }
        if (q === 'q2') {
          return makeAtlasSearchPayload([
            { id: 1, title: 'Cheap 1 dup', amount: 100 },
            { id: 3, title: 'Mid 3', amount: 250 },
          ]);
        }
        return makeAtlasSearchPayload([
          { id: 4, title: 'Cheapest 4', amount: 50 },
          { id: 5, title: 'Expensive 5', amount: 800 },
        ]);
      });

      const res = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings_basic',
          arguments: {
            queries: ['q1', 'q2', 'q3'],
            domain: 'olx.pl',
            sort_by: 'price_asc',
            limit: 3,
          },
        })
      );
      expect(res.isError).toBeFalsy();
      const data = parseTextPayload<BasicSearchResult>(res);

      // Sorted by price_asc after dedup: 4 (50, q3), 1 (100, q1), 3 (250, q2), 5 (800, q3), 2 (900, q1)
      // Sliced to limit=3 => [4, 1, 3] => q1=1, q2=1, q3=1
      expect(data.returnedCount).toBe(3);
      expect(data.listings.map((l) => l.id)).toEqual(['4', '1', '3']);
      expect(data.queryBreakdown).toEqual([
        { query: 'q1', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 1 },
        { query: 'q2', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 1 },
        { query: 'q3', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 1 },
      ]);
      const sumReturned = data.queryBreakdown!.reduce((acc, b) => acc + b.returnedCount, 0);
      expect(sumReturned).toBe(data.returnedCount);
    });
  });

  // =========================================================================
  // 4. TOOL-LAYER KEYWORD FILTER totalCount, upstreamTotalCount, totalCountScope
  // =========================================================================
  describe('4. Tool-layer keyword filter totalCount, upstreamTotalCount & totalCountScope', () => {
    it('preserves unfiltered single-query, multi-query, and multi-domain counts while omitting upstreamTotalCount and totalCountScope', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        if (url.includes('olx.ro')) {
          return makeAtlasSearchPayload([{ id: 30, title: 'RO Item', domain: 'olx.ro' }], {
            visibleTotalCount: 12,
          });
        }
        if (q === 'q1') {
          return makeAtlasSearchPayload(
            [
              { id: 1, title: 'Item 1' },
              { id: 2, title: 'Item 2' },
            ],
            { visibleTotalCount: 25 }
          );
        }
        return makeAtlasSearchPayload(
          [
            { id: 2, title: 'Item 2 dup' },
            { id: 3, title: 'Item 3' },
          ],
          { visibleTotalCount: 15 }
        );
      });

      const single = parseTextPayload<NormalizedSearchResult>(
        await client.callTool({
          name: 'search_listings',
          arguments: { query: 'q1', domain: 'olx.pl', limit: 10 },
        })
      );
      expect(single.totalCount).toBe(25);
      expect(single.upstreamTotalCount).toBeUndefined();
      expect(single.totalCountScope).toBeUndefined();

      const multiQ = parseTextPayload<NormalizedSearchResult>(
        await settleWithFakeTimers(
          client.callTool({
            name: 'search_listings',
            arguments: { queries: ['q1', 'q2'], domain: 'olx.pl', limit: 10 },
          })
        )
      );
      // Preserves exact multi-query sum (25 + 15 = 40)
      expect(multiQ.totalCount).toBe(40);
      expect(multiQ.upstreamTotalCount).toBeUndefined();
      expect(multiQ.totalCountScope).toBeUndefined();

      const multiD = parseTextPayload<NormalizedMultiSearchResult>(
        await client.callTool({
          name: 'search_listings',
          arguments: { query: 'q1', domains: ['olx.pl', 'olx.ro'], limit: 10 },
        })
      );
      expect(multiD.totalCount).toBe(37);
      expect(multiD.upstreamTotalCount).toBeUndefined();
      expect(multiD.totalCountScope).toBeUndefined();
      expect(multiD.resultsByDomain['olx.pl']?.upstreamTotalCount).toBeUndefined();
      expect(multiD.resultsByDomain['olx.pl']?.totalCountScope).toBeUndefined();
    });

    it('reports accurate filtered totalCount, upstreamTotalCount, and filtered_exact vs filtered_window for single-query, multi-query, and multi-domain', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        const q = String(sp?.query ?? '');
        if (url.includes('olx.ro')) {
          return makeAtlasSearchPayload(
            [
              { id: 901, title: 'ThinkPad T480 RO', domain: 'olx.ro' },
              { id: 902, title: 'ThinkPad Broken RO', domain: 'olx.ro' },
            ],
            { visibleTotalCount: 2, hasNext: false }
          );
        }
        if (q === 'windowed') {
          return makeAtlasSearchPayload(
            [
              { id: 801, title: 'ThinkPad T480 Window' },
              { id: 802, title: 'ThinkPad Broken Window' },
            ],
            { visibleTotalCount: 95, hasNext: true }
          );
        }
        return makeAtlasSearchPayload(
          [
            { id: 701, title: 'ThinkPad T480 Pro' },
            { id: 702, title: 'ThinkPad T480 Broken' },
            { id: 703, title: 'MacBook Pro' },
          ],
          { visibleTotalCount: 3, hasNext: false }
        );
      });

      // Single-query filtered_exact
      const exactSingle = parseTextPayload<NormalizedSearchResult>(
        await client.callTool({
          name: 'search_listings',
          arguments: {
            query: 'exact',
            domain: 'olx.pl',
            require_all_terms: ['thinkpad'],
            exclude_terms: ['broken'],
            limit: 10,
          },
        })
      );
      expect(exactSingle.totalCount).toBe(1);
      expect(exactSingle.upstreamTotalCount).toBe(3);
      expect(exactSingle.totalCountScope).toBe('filtered_exact');

      // Single-query filtered_window
      const winSingle = parseTextPayload<NormalizedSearchResult>(
        await client.callTool({
          name: 'search_listings',
          arguments: {
            query: 'windowed',
            domain: 'olx.pl',
            exclude_terms: ['broken'],
            limit: 10,
          },
        })
      );
      expect(winSingle.totalCount).toBe(1);
      expect(winSingle.upstreamTotalCount).toBe(95);
      expect(winSingle.totalCountScope).toBe('filtered_window');

      // Multi-query mixing exact + windowed => top-level filtered_window
      const multiQ = parseTextPayload<NormalizedSearchResult>(
        await settleWithFakeTimers(
          client.callTool({
            name: 'search_listings',
            arguments: {
              queries: ['exact', 'windowed'],
              domain: 'olx.pl',
              exclude_terms: ['broken'],
              limit: 10,
            },
          })
        )
      );
      expect(multiQ.totalCount).toBe(3); // 701, 703, 801
      expect(multiQ.upstreamTotalCount).toBe(98);
      expect(multiQ.totalCountScope).toBe('filtered_window');

      // Multi-domain single-query filtered_exact
      const multiDExact = parseTextPayload<NormalizedMultiSearchResult>(
        await client.callTool({
          name: 'search_listings',
          arguments: {
            query: 'exact',
            domains: ['olx.pl', 'olx.ro'],
            require_all_terms: ['thinkpad'],
            exclude_terms: ['broken'],
            limit: 10,
          },
        })
      );
      expect(multiDExact.resultsByDomain['olx.pl']).toMatchObject({
        totalCount: 1,
        upstreamTotalCount: 3,
        totalCountScope: 'filtered_exact',
      });
      expect(multiDExact.resultsByDomain['olx.ro']).toMatchObject({
        totalCount: 1,
        upstreamTotalCount: 2,
        totalCountScope: 'filtered_exact',
      });
      expect(multiDExact.totalCount).toBe(2);
      expect(multiDExact.upstreamTotalCount).toBe(5);
      expect(multiDExact.totalCountScope).toBe('filtered_exact');

      // Multi-domain multi-query filtered_window (with windowed query)
      const multiDMultiQ = parseTextPayload<NormalizedMultiSearchResult>(
        await settleWithFakeTimers(
          client.callTool({
            name: 'search_listings',
            arguments: {
              queries: ['exact', 'windowed'],
              domains: ['olx.pl', 'olx.ro'],
              exclude_terms: ['broken'],
              limit: 10,
            },
          })
        )
      );
      expect(multiDMultiQ.resultsByDomain['olx.pl']).toMatchObject({
        totalCount: 3,
        upstreamTotalCount: 98,
        totalCountScope: 'filtered_window',
      });
      expect(multiDMultiQ.resultsByDomain['olx.ro']).toMatchObject({
        totalCount: 1,
        upstreamTotalCount: 4,
        totalCountScope: 'filtered_exact',
      });
      expect(multiDMultiQ.totalCountScope).toBe('filtered_window');
      expect(multiDMultiQ.upstreamTotalCount).toBe(102);
    });
  });

  // =========================================================================
  // 5. WAF PARTIAL RECOVERY (SINGLE-DOMAIN & MULTI-DOMAIN × MULTI-QUERY)
  // =========================================================================
  describe('5. WAF partial recovery (single-domain & multi-domain × multi-query)', () => {
    it('throws isError: true on query #1 WAF, and returns partial recovery on query >= 2 WAF (preserved by search_listings_basic & toBasicSearchResult)', async () => {
      const requestedQueries: string[] = [];
      mockRequester.mockImplementation(async (opts) => {
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        requestedQueries.push(q);
        if (q === 'waf_first' || q === 'q3') {
          return makeWafHtmlResponse(429);
        }
        return makeAtlasSearchPayload([
          { id: q === 'q1' ? 11 : 22, title: `Item ${q}` },
        ]);
      });

      // Query #1 WAF -> isError: true
      const failFirst = await client.callTool({
        name: 'search_listings',
        arguments: { queries: ['waf_first', 'q2'], domain: 'olx.pl' },
      });
      expect(failFirst.isError).toBe(true);
      expect(parseTextPayload<{ code: string }>(failFirst).code).toBe('OLX_WAF_BLOCKED');

      // Advance past WAF cooldown before running second scenario
      await vi.advanceTimersByTimeAsync(60_000);
      requestedQueries.length = 0;

      // Query #3 WAF -> stops early, skips q4, preserves q1+q2
      const partialBasic = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings_basic',
          arguments: {
            queries: ['q1', 'q2', 'q3', 'q4'],
            domain: 'olx.pl',
            exclude_terms: ['broken'],
          },
        })
      );
      expect(partialBasic.isError).toBeFalsy();
      const basicData = parseTextPayload<BasicSearchResult>(partialBasic);
      expect(requestedQueries).toEqual(['q1', 'q2', 'q3']);
      expect(basicData.partial).toBe(true);
      expect(basicData.completedQueries).toEqual(['q1', 'q2']);
      expect(basicData.failedQuery).toBe('q3');
      expect(basicData.skippedQueries).toEqual(['q4']);
      expect(basicData.wafError).toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        statusCode: 429,
        source: 'upstream',
      });
      expect(basicData.totalCountScope).toBe('filtered_window');
      expect(basicData.queryBreakdown).toEqual([
        { query: 'q1', status: 'ok', upstreamTotalCount: 1, matchedCount: 1, returnedCount: 1 },
        { query: 'q2', status: 'ok', upstreamTotalCount: 1, matchedCount: 1, returnedCount: 1 },
        { query: 'q3', status: 'waf_blocked', matchedCount: 0, returnedCount: 0 },
        { query: 'q4', status: 'skipped', matchedCount: 0, returnedCount: 0 },
      ]);

      // Verify toBasicSearchResult directly forwards all batch/partial fields
      const projected = toBasicSearchResult({
        platform: 'olx',
        domain: 'olx.pl',
        query: 'q1, q2',
        totalCount: 2,
        upstreamTotalCount: 5,
        totalCountScope: 'filtered_window',
        returnedCount: 1,
        offset: 0,
        limit: 10,
        partial: true,
        completedQueries: ['q1'],
        failedQuery: 'q2',
        skippedQueries: ['q3'],
        wafError: { code: 'OLX_WAF_BLOCKED' },
        queryBreakdown: [
          { query: 'q1', status: 'ok', upstreamTotalCount: 5, matchedCount: 2, returnedCount: 1 },
          { query: 'q2', status: 'waf_blocked', matchedCount: 0, returnedCount: 0 },
          { query: 'q3', status: 'skipped', matchedCount: 0, returnedCount: 0 },
        ],
        listings: [],
      });
      expect(projected).toMatchObject({
        upstreamTotalCount: 5,
        totalCountScope: 'filtered_window',
        partial: true,
        completedQueries: ['q1'],
        failedQuery: 'q2',
        skippedQueries: ['q3'],
        wafError: { code: 'OLX_WAF_BLOCKED' },
      });
      expect(projected.queryBreakdown).toHaveLength(3);
    });

    it('rethrows OlxAuthError and OlxGeoBlockError on query >= 2 (never swallowed into partial)', async () => {
      mockRequester
        .mockResolvedValueOnce(makeAtlasSearchPayload([{ id: 1, title: 'Q1 OK' }]))
        .mockRejectedValueOnce(new OlxAuthError('Auth expired on q2'));

      const authRes = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: { queries: ['q1', 'q2'], domain: 'olx.pl' },
        })
      );
      expect(authRes.isError).toBe(true);
      expect(parseTextPayload<{ code: string }>(authRes).code).toBe('OLX_AUTH_ERROR');

      mockRequester
        .mockResolvedValueOnce(makeAtlasSearchPayload([{ id: 2, title: 'Q1 OK' }]))
        .mockRejectedValueOnce(new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v2/items'));

      const geoRes = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: { queries: ['q1', 'q2'], domain: 'olx.pl' },
        })
      );
      expect(geoRes.isError).toBe(true);
      expect(parseTextPayload<{ code: string }>(geoRes).code).toBe('OLX_GEO_BLOCKED');
    });

    it('drops WAF-blocked domain from activeDomains across subsequent sub-queries while keeping healthy domains running', async () => {
      const requestedCalls: Array<{ domain: string; query: string }> = [];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const domain = url.includes('olx.ro') ? 'olx.ro' : 'olx.pl';
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        requestedCalls.push({ domain, query: q });

        // olx.pl succeeds on q1, hits WAF on q2; olx.ro stays healthy across q1, q2, q3
        if (domain === 'olx.pl' && q === 'q2') {
          return makeWafHtmlResponse(403);
        }
        return makeAtlasSearchPayload([
          {
            id: domain === 'olx.pl' ? 10 : q === 'q1' ? 20 : q === 'q2' ? 21 : 22,
            title: `${domain} ${q}`,
            domain,
            currency: domain === 'olx.ro' ? 'RON' : 'PLN',
          },
        ]);
      });

      const res = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2', 'q3'],
            domains: ['olx.pl', 'olx.ro'],
          },
        })
      );
      expect(res.isError).toBeFalsy();
      const data = parseTextPayload<NormalizedMultiSearchResult>(res);

      // olx.pl MUST NOT be called on q3 after hitting WAF on q2
      expect(requestedCalls).toEqual([
        { domain: 'olx.pl', query: 'q1' },
        { domain: 'olx.ro', query: 'q1' },
        { domain: 'olx.pl', query: 'q2' },
        { domain: 'olx.ro', query: 'q2' },
        { domain: 'olx.ro', query: 'q3' },
      ]);

      expect(data.partial).toBe(true);
      expect(data.wafError).toMatchObject({ code: 'OLX_WAF_BLOCKED', statusCode: 403 });
      expect(data.succeededDomains).toEqual(['olx.pl', 'olx.ro']);
      expect(data.failedDomains).toHaveLength(1);
      expect(data.failedDomains[0]).toMatchObject({
        domain: 'olx.pl',
        code: 'OLX_WAF_BLOCKED',
      });
      expect(data.errorsByDomain['olx.pl']?.code).toBe('OLX_WAF_BLOCKED');
      expect(data.resultsByDomain['olx.pl']?.partial).toBe(true);
      expect(data.resultsByDomain['olx.ro']?.partial).toBeUndefined();
      expect(data.resultsByDomain['olx.ro']?.returnedCount).toBe(3);
    });

    it('stops multi-domain × multi-query batch early when ALL remaining domains hit WAF and preserves earlier OLX_WAF_BLOCKED without overwriting', async () => {
      const requestedCalls: Array<{ domain: string; query: string }> = [];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const domain = url.includes('olx.ro') ? 'olx.ro' : 'olx.pl';
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        requestedCalls.push({ domain, query: q });

        // olx.pl hits WAF on q1; olx.ro succeeds on q1, hits WAF on q2 => q3 skipped entirely
        if (domain === 'olx.pl' && q === 'q1') {
          return makeWafHtmlResponse(403);
        }
        if (domain === 'olx.ro' && q === 'q2') {
          return makeWafHtmlResponse(429);
        }
        return makeAtlasSearchPayload([
          { id: 50, title: `RO ${q}`, domain: 'olx.ro', currency: 'RON' },
        ]);
      });

      const res = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2', 'q3'],
            domains: ['olx.pl', 'olx.ro'],
          },
        })
      );
      expect(res.isError).toBeFalsy();
      const data = parseTextPayload<NormalizedMultiSearchResult>(res);

      expect(requestedCalls).toEqual([
        { domain: 'olx.pl', query: 'q1' },
        { domain: 'olx.ro', query: 'q1' },
        { domain: 'olx.ro', query: 'q2' },
      ]);
      expect(data.partial).toBe(true);
      expect(data.completedQueries).toEqual(['q1']);
      expect(data.failedQuery).toBe('q2');
      expect(data.skippedQueries).toEqual(['q3']);
      expect(data.succeededDomains).toEqual(['olx.ro']);
      expect(data.errorsByDomain['olx.pl']?.code).toBe('OLX_WAF_BLOCKED');
      expect(data.errorsByDomain['olx.ro']?.code).toBe('OLX_WAF_BLOCKED');
      expect(data.failedDomains.map((f) => f.domain)).toEqual(['olx.pl', 'olx.ro']);
      expect(data.queryBreakdown).toEqual([
        { query: 'q1', status: 'ok', upstreamTotalCount: 1, matchedCount: 1, returnedCount: 1 },
        { query: 'q2', status: 'waf_blocked', matchedCount: 0, returnedCount: 0 },
        { query: 'q3', status: 'skipped', matchedCount: 0, returnedCount: 0 },
      ]);
    });
  });

  // =========================================================================
  // 6. include_images: true WAF PARTIAL RECOVERY
  // =========================================================================
  describe('6. include_images: true WAF partial recovery', () => {
    it('search_listings skips image downloads when search result is already partial && wafError', async () => {
      const imageRequests: string[] = [];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olxcdn.com') || url.includes('img.olx.pl')) {
          imageRequests.push(url);
          return {
            statusCode: 200,
            headers: { 'content-type': 'image/jpeg' },
            body: '',
            rawBody: TINY_JPEG_BYTES,
          };
        }
        const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
        if (q === 'q2') {
          return makeWafHtmlResponse(403);
        }
        return makeAtlasSearchPayload([
          {
            id: 901,
            title: 'Item with photo',
            description: '<p>Inline desc</p>',
            photos: ['https://img.olx.pl/v1/files/901-{width}x{height}.jpg'],
          },
        ]);
      });

      const res = await settleWithFakeTimers(
        client.callTool({
          name: 'search_listings',
          arguments: {
            queries: ['q1', 'q2'],
            domain: 'olx.pl',
            include_images: true,
          },
        })
      );

      expect(res.isError).toBeFalsy();
      const data = parseTextPayload<NormalizedSearchResult>(res);
      expect(data.partial).toBe(true);
      expect(data.wafError?.code).toBe('OLX_WAF_BLOCKED');
      expect(imageRequests).toHaveLength(0);
    });

    it('search_listings preserves batch-1 image blocks + partial + wafError when batch-2 image fetch hits WAF (no isError)', async () => {
      const offers = Array.from({ length: 6 }, (_, i) => ({
        id: 1000 + i,
        title: `Disk #${i}`,
        description: `<p>SMART OK #${i}</p>`,
        photos: [`https://ireland.apollo.olxcdn.com/v1/files/img-${i}/image;s={width}x{height}`],
      }));

      const requestedImageUrls: string[] = [];
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olxcdn.com')) {
          requestedImageUrls.push(url);
          // Batch 1 is images 0..4; batch 2 starts at image 5 -> WAF 403
          if (url.includes('img-5')) {
            return makeWafHtmlResponse(403);
          }
          return {
            statusCode: 200,
            headers: { 'content-type': 'image/jpeg' },
            body: '',
            rawBody: TINY_JPEG_BYTES,
          };
        }
        return makeAtlasSearchPayload(offers);
      });

      const res = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'hdd',
          domain: 'olx.pl',
          include_images: true,
          max_images_per_listing: 1,
          limit: 6,
        },
      });

      expect(res.isError).toBeFalsy();
      const blocks = res.content as McpContentBlock[];
      const data = parseTextPayload<NormalizedSearchResult>(res);
      expect(data.partial).toBe(true);
      expect(data.wafError).toMatchObject({ code: 'OLX_WAF_BLOCKED', statusCode: 403 });

      const imageBlocks = blocks.filter((b) => b.type === 'image');
      expect(imageBlocks).toHaveLength(5);
      expect(requestedImageUrls).toHaveLength(6);
      // Image CDN WAF must not trip olx.pl marketplace API breaker
      expect(serverContext.httpClient.getWafStatus('olx.pl').blocked).toBe(false);
    });

    it('get_listing_details preserves details + batch-1 image blocks + partial + wafError on image CDN WAF (no isError)', async () => {
      const photos = Array.from({ length: 11 }, (_, i) => ({
        link: `https://ireland.apollo.olxcdn.com/v1/files/detail-${i}/image;s={width}x{height}`,
      }));

      const requestedImageUrls: string[] = [];
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olxcdn.com')) {
          requestedImageUrls.push(url);
          // Batch 1 is 0..4; batch 2 (5..9) hits WAF 429; batch 3 (10) must never be requested
          if (/detail-[5-9]/.test(url) || url.includes('detail-10')) {
            return makeWafHtmlResponse(429);
          }
          return {
            statusCode: 200,
            headers: { 'content-type': 'image/jpeg' },
            body: '',
            rawBody: TINY_JPEG_BYTES,
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 555666,
              title: 'Enterprise HDD 12TB',
              description: '<p>CrystalDiskInfo attached</p>',
              url: 'https://www.olx.pl/d/oferta/hdd-12tb-ID555666.html',
              photos,
              params: [],
            },
          }),
        };
      });

      const res = await client.callTool({
        name: 'get_listing_details',
        arguments: {
          listing_id: '555666',
          domain: 'olx.pl',
          include_images: true,
          max_images: 11,
        },
      });

      expect(res.isError).toBeFalsy();
      const blocks = res.content as McpContentBlock[];
      const details = parseTextPayload<NormalizedListingDetails>(res);
      expect(details.id).toBe('555666');
      expect(details.description).toBe('CrystalDiskInfo attached');
      expect(details.partial).toBe(true);
      expect(details.wafError).toMatchObject({ code: 'OLX_WAF_BLOCKED', statusCode: 429 });

      const imageBlocks = blocks.filter((b) => b.type === 'image');
      expect(imageBlocks).toHaveLength(5);
      expect(requestedImageUrls.some((u) => u.includes('detail-10'))).toBe(false);
      expect(serverContext.httpClient.getWafStatus('olx.pl').blocked).toBe(false);
    });
  });
});
