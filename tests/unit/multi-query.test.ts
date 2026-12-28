/**
 * @fileoverview Unit and integration tests for Milestone 2: Multi-Query Batching & Deduplication.
 *
 * Verifies:
 * 1. Schema bounds:
 *    - Validates 1 to 10 queries bounds for search_listings and search_listings_basic.
 *    - Rejects >10 queries via Zod schema validation.
 *    - Rejects empty query strings within queries array.
 * 2. Multi-query batching & deduplication:
 *    - Executes sub-searches across queries and consolidates results.
 *    - Deduplicates listings across queries by canonical composite key `${domain}:${id}`.
 *    - Preserves distinct items with same ID on different domains (e.g. olx.pl:100 vs olx.ro:100).
 *    - Deduplicates items with same domain and ID even when ID types differ (number vs string).
 *    - Respects limit option when consolidating results.
 * 3. Pacing delay:
 *    - Enforces controlled pacing delay (>= 140ms) between consecutive sub-requests.
 * 4. Single query fallback:
 *    - Executes single search without delay when only `query` is provided.
 *    - Executes single search without delay when `queries` has length 1.
 *    - Combines `query` and `queries` without duplicates.
 *    - Falls back to single search with undefined query when neither is supplied.
 * 5. Pure helper functions:
 *    - resolveSearchQueries, getListingCompositeKey, deduplicateListings, delay.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequester } from '../../src/http/client.js';
import { createOlxMcpServer, type OlxMcpServerContext } from '../../src/server.js';
import {
  DEFAULT_MULTI_QUERY_DELAY_MS,
  delay,
  deduplicateListings,
  getListingCompositeKey,
  resolveSearchQueries,
} from '../../src/tools/search.tools.js';
import type {
  BasicSearchResult,
  NormalizedMultiSearchResult,
  NormalizedSearchResult,
} from '../../src/types/domain.js';

interface McpTextContent {
  type: string;
  text: string;
}

function createAtlasMockOffers(
  items: Array<{
    id: number | string;
    title: string;
    amount?: number | null;
    currency?: string;
    description?: string;
    city?: string;
    url?: string;
  }>
) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      data: items.map((item) => ({
        id: typeof item.id === 'string' ? Number.parseInt(item.id, 10) || 999999 : item.id,
        title: item.title,
        url: item.url ?? `https://www.olx.pl/d/oferta/item-${item.id}.html`,
        created_time: '2026-10-28T10:00:00+02:00',
        last_refresh_time: '2026-10-28T10:00:00+02:00',
        valid_to_time: '2026-11-28T10:00:00+02:00',
        description: item.description ?? '<p>Stan idealny</p>',
        business: false,
        promoted: false,
        photos: [],
        params: [
          {
            key: 'price',
            name: 'Cena',
            type: 'price',
            value: {
              value: item.amount ?? 500,
              currency: item.currency ?? 'PLN',
              negotiable: false,
              label: `${item.amount ?? 500} ${item.currency ?? 'zł'}`,
            },
          },
        ],
        location: {
          city: { id: 10, name: item.city ?? 'Warszawa' },
          district: { id: 20, name: 'Śródmieście' },
          region: { id: 30, name: 'Mazowieckie' },
        },
      })),
      metadata: {
        total_elements: items.length,
        visible_total_count: items.length,
      },
    }),
  };
}

describe('Multi-Query Batching & Deduplication (Milestone 2)', () => {
  let tempAuthPath: string;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let serverContext: OlxMcpServerContext;
  let client: Client;

  beforeEach(async () => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `olx-mq-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    mockRequester = vi.fn<HttpRequester>();

    serverContext = createOlxMcpServer({
      httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
      authFilePath: tempAuthPath,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverContext.server.connect(serverTransport);

    client = new Client({ name: 'multi-query-test-client', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    try {
      await client.close();
    } catch {
      // Ignore
    }
    try {
      await serverContext.server.close();
    } catch {
      // Ignore
    }
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore
    }
  });

  // =========================================================================
  // 1. PURE HELPER FUNCTIONS
  // =========================================================================
  describe('Pure Helper Functions', () => {
    describe('resolveSearchQueries', () => {
      it('combines query and queries without duplicates', () => {
        const queries = resolveSearchQueries('thinkpad', ['thinkpad', 'dell', 'macbook']);
        expect(queries).toEqual(['thinkpad', 'dell', 'macbook']);
      });

      it('deduplicates case-insensitively while preserving first casing', () => {
        const queries = resolveSearchQueries('ThinkPad', ['thinkpad', 'THINKPAD', 'dell']);
        expect(queries).toEqual(['ThinkPad', 'dell']);
      });

      it('trims leading/trailing whitespace and skips empty query strings', () => {
        const queries = resolveSearchQueries('   ', ['  t14  ', '', '   ', 'x1']);
        expect(queries).toEqual(['t14', 'x1']);
      });

      it('returns empty array when neither query nor queries is provided', () => {
        expect(resolveSearchQueries()).toEqual([]);
        expect(resolveSearchQueries(undefined, undefined)).toEqual([]);
        expect(resolveSearchQueries(undefined, [])).toEqual([]);
      });

      it('returns single query array when only query is provided', () => {
        expect(resolveSearchQueries('rtx 4090')).toEqual(['rtx 4090']);
      });

      it('returns queries array when only queries is provided', () => {
        expect(resolveSearchQueries(undefined, ['rx 7900', 'rtx 4080'])).toEqual([
          'rx 7900',
          'rtx 4080',
        ]);
      });
    });

    describe('getListingCompositeKey', () => {
      it('creates key from listing domain and id', () => {
        expect(getListingCompositeKey({ id: '12345', domain: 'olx.ro' }, 'olx.pl')).toBe(
          'olx.ro:12345'
        );
      });

      it('falls back to fallbackDomain when listing domain is missing', () => {
        expect(getListingCompositeKey({ id: 98765 }, 'olx.pl')).toBe('olx.pl:98765');
      });

      it('coerces numeric and string IDs to identical string key', () => {
        expect(getListingCompositeKey({ id: 100, domain: 'olx.pl' }, 'olx.pl')).toBe(
          getListingCompositeKey({ id: '100', domain: 'olx.pl' }, 'olx.pl')
        );
      });
    });

    describe('deduplicateListings', () => {
      it('deduplicates listings preserving first encountered order', () => {
        const items = [
          { id: 1, domain: 'olx.pl', title: 'Item 1' },
          { id: 2, domain: 'olx.pl', title: 'Item 2' },
          { id: '1', domain: 'olx.pl', title: 'Item 1 duplicate' },
          { id: 1, domain: 'olx.ro', title: 'Item 1 Romania (distinct)' },
          { id: 3, domain: 'olx.pl', title: 'Item 3' },
        ];

        const deduplicated = deduplicateListings(items, 'olx.pl');
        expect(deduplicated).toHaveLength(4);
        expect(deduplicated.map((i) => `${i.domain}:${i.id}`)).toEqual([
          'olx.pl:1',
          'olx.pl:2',
          'olx.ro:1',
          'olx.pl:3',
        ]);
        expect(deduplicated[0]!.title).toBe('Item 1');
      });

      it('returns empty array when given empty array', () => {
        expect(deduplicateListings([], 'olx.pl')).toEqual([]);
      });
    });

    describe('delay', () => {
      it('resolves immediately when ms <= 0', async () => {
        const start = Date.now();
        await delay(0);
        await delay(-10);
        expect(Date.now() - start).toBeLessThan(50);
      });

      it('delays execution for positive ms', async () => {
        const start = Date.now();
        await delay(50);
        expect(Date.now() - start).toBeGreaterThanOrEqual(40);
      });
    });
  });

  // =========================================================================
  // 2. SCHEMA BOUNDS & VALIDATION
  // =========================================================================
  describe('Schema Bounds & Validation', () => {
    it('accepts valid queries array within bounds (1 to 10 queries) for search_listings', async () => {
      mockRequester.mockResolvedValue(createAtlasMockOffers([]));

      // 1 query
      const res1 = await client.callTool({
        name: 'search_listings',
        arguments: { queries: ['thinkpad'], domain: 'olx.pl' },
      });
      expect(res1.isError).toBeFalsy();

      // 10 queries (boundary max)
      const tenQueries = Array.from({ length: 10 }, (_, i) => `item-${i}`);
      const res10 = await client.callTool({
        name: 'search_listings',
        arguments: { queries: tenQueries, domain: 'olx.pl' },
      });
      expect(res10.isError).toBeFalsy();
    });

    it('rejects >10 queries for search_listings with schema validation error', async () => {
      const elevenQueries = Array.from({ length: 11 }, (_, i) => `laptop-${i}`);
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: elevenQueries, domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const textContent = (result.content as McpTextContent[])[0]?.text;
      expect(textContent).toMatch(/queries|too_big|validation|10/i);
    });

    it('rejects empty query string elements inside queries array', async () => {
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: ['valid', ''], domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const textContent = (result.content as McpTextContent[])[0]?.text;
      expect(textContent).toMatch(/queries|too_small|validation|at least 1/i);
    });

    it('accepts valid queries array for search_listings_basic', async () => {
      mockRequester.mockResolvedValue(createAtlasMockOffers([]));

      const res = await client.callTool({
        name: 'search_listings_basic',
        arguments: { queries: ['dell', 'lenovo'], domain: 'olx.pl' },
      });
      expect(res.isError).toBeFalsy();
    });

    it('rejects >10 queries for search_listings_basic with schema validation error', async () => {
      const elevenQueries = Array.from({ length: 11 }, (_, i) => `phone-${i}`);
      const result = await client.callTool({
        name: 'search_listings_basic',
        arguments: { queries: elevenQueries, domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const textContent = (result.content as McpTextContent[])[0]?.text;
      expect(textContent).toMatch(/queries|too_big|validation|10/i);
    });
  });

  // =========================================================================
  // 3. MULTI-QUERY BATCHING & DEDUPLICATION
  // =========================================================================
  describe('Multi-Query Batching & Deduplication Execution', () => {
    it('executes sub-searches for each query and deduplicates listings by domain:id in search_listings', async () => {
      // Sub-request 1 for "thinkpad t14"
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([
          { id: 101, title: 'ThinkPad T14 Gen 1', amount: 2000 },
          { id: 102, title: 'ThinkPad T14 Gen 2', amount: 2800 },
        ])
      );

      // Sub-request 2 for "thinkpad p14s"
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([
          // Duplicate of 102
          { id: 102, title: 'ThinkPad T14 Gen 2 (Duplicate)', amount: 2800 },
          { id: 103, title: 'ThinkPad P14s AMD', amount: 3200 },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad t14', 'thinkpad p14s'],
          domain: 'olx.pl',
        },
      });

      expect(response.isError).toBeFalsy();
      const contentList = response.content as McpTextContent[];
      const text = contentList.find((c) => c.type === 'text')?.text;
      expect(text).toBeDefined();

      const parsed = JSON.parse(text!) as NormalizedSearchResult;
      expect(mockRequester).toHaveBeenCalledTimes(2);

      // Exactly 3 deduplicated items (101, 102, 103)
      expect(parsed.listings).toHaveLength(3);
      const ids = parsed.listings.map((l) => String(l.id));
      expect(ids).toEqual(['101', '102', '103']);
      expect(parsed.returnedCount).toBe(3);
      expect(parsed.totalCount).toBeGreaterThanOrEqual(3);
      expect(parsed.query).toContain('thinkpad t14');
      expect(parsed.query).toContain('thinkpad p14s');
    });

    it('combines query and queries parameters without duplicates', async () => {
      // "macbook air" is supplied in query, ["macbook air", "macbook pro"] in queries
      // Resulting distinct list must be ["macbook air", "macbook pro"] (2 sub-requests, not 3)
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 201, title: 'MacBook Air M1', amount: 3000 }])
      );
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 202, title: 'MacBook Pro 14 M1 Pro', amount: 5500 }])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'macbook air',
          queries: ['macbook air', 'macbook pro'],
          domain: 'olx.pl',
        },
      });

      expect(response.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(2);

      const parsed = JSON.parse(
        (response.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;
      expect(parsed.listings).toHaveLength(2);
      expect(parsed.listings.map((l) => String(l.id))).toEqual(['201', '202']);
    });

    it('enforces limit parameter on consolidated results', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([
          { id: 301, title: 'Item 1' },
          { id: 302, title: 'Item 2' },
          { id: 303, title: 'Item 3' },
        ])
      );
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([
          { id: 304, title: 'Item 4' },
          { id: 305, title: 'Item 5' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['q1', 'q2'],
          domain: 'olx.pl',
          limit: 3,
        },
      });

      expect(response.isError).toBeFalsy();
      const parsed = JSON.parse(
        (response.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;

      // Even though 5 distinct items exist, limit: 3 caps output to 3
      expect(parsed.listings).toHaveLength(3);
      expect(parsed.returnedCount).toBe(3);
      expect(parsed.listings.map((l) => String(l.id))).toEqual(['301', '302', '303']);
    });

    it('executes multi-query batching and deduplication in search_listings_basic', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([
          { id: 401, title: 'Klawiatura mechaniczna Keychron' },
          { id: 402, title: 'Klawiatura Logitech MX Keys' },
        ])
      );
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([
          { id: 402, title: 'Klawiatura Logitech MX Keys (Duplicate)' },
          { id: 403, title: 'Klawiatura Anne Pro 2' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['keychron', 'mx keys'],
          domain: 'olx.pl',
        },
      });

      expect(response.isError).toBeFalsy();
      const parsed = JSON.parse(
        (response.content as McpTextContent[])[0]!.text
      ) as BasicSearchResult;

      expect(parsed.listings).toHaveLength(3);
      const ids = parsed.listings.map((l) => String(l.id));
      expect(ids).toEqual(['401', '402', '403']);
      expect(parsed.returnedCount).toBe(3);
      expect(parsed.domain).toBe('olx.pl');
    });
  });

  // =========================================================================
  // 4. PACING DELAY BETWEEN SUB-REQUESTS
  // =========================================================================
  describe('Pacing Delay Between Sub-Requests', () => {
    it('enforces controlled pacing delay between consecutive sub-searches', async () => {
      const timestamps: number[] = [];

      mockRequester.mockImplementation(async () => {
        timestamps.push(Date.now());
        return createAtlasMockOffers([{ id: Math.random(), title: 'Sample' }]);
      });

      await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['query-one', 'query-two'],
          domain: 'olx.pl',
        },
      });

      expect(timestamps).toHaveLength(2);
      const deltaMs = timestamps[1]! - timestamps[0]!;

      // Default delay is 150ms; allow 10ms tolerance for OS timer resolution
      expect(deltaMs).toBeGreaterThanOrEqual(DEFAULT_MULTI_QUERY_DELAY_MS - 15);
    });

    it('enforces pacing delay between 3 consecutive sub-requests', async () => {
      const timestamps: number[] = [];

      mockRequester.mockImplementation(async () => {
        timestamps.push(Date.now());
        return createAtlasMockOffers([{ id: Math.random(), title: 'Sample' }]);
      });

      await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['q1', 'q2', 'q3'],
          domain: 'olx.pl',
        },
      });

      expect(timestamps).toHaveLength(3);
      const delta1 = timestamps[1]! - timestamps[0]!;
      const delta2 = timestamps[2]! - timestamps[1]!;

      expect(delta1).toBeGreaterThanOrEqual(DEFAULT_MULTI_QUERY_DELAY_MS - 15);
      expect(delta2).toBeGreaterThanOrEqual(DEFAULT_MULTI_QUERY_DELAY_MS - 15);
    });
  });

  // =========================================================================
  // 5. SINGLE QUERY FALLBACK BEHAVIOR
  // =========================================================================
  describe('Single Query Fallback Behavior', () => {
    it('executes single search directly without pacing delay when only query is passed', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 501, title: 'ThinkPad T480' }])
      );

      const start = Date.now();
      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad t480',
          domain: 'olx.pl',
        },
      });

      const elapsed = Date.now() - start;
      expect(response.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(1);
      // No multi-query delay should be added for a single search
      expect(elapsed).toBeLessThan(100);
    });

    it('executes single search directly without pacing delay when queries has only 1 element', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 601, title: 'Dell Latitude 7490' }])
      );

      const start = Date.now();
      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['dell latitude'],
          domain: 'olx.pl',
        },
      });

      const elapsed = Date.now() - start;
      expect(response.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(100);
    });

    it('falls back to single search when query and queries have identical value', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 701, title: 'MacBook Pro' }])
      );

      const start = Date.now();
      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'macbook',
          queries: ['macbook'],
          domain: 'olx.pl',
        },
      });

      const elapsed = Date.now() - start;
      expect(response.isError).toBeFalsy();
      // Only 1 sub-request made because queries deduplicated to 1 item
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(100);
    });

    it('falls back to single search with undefined query when neither is supplied', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 801, title: 'Organic Listing' }])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          domain: 'olx.pl',
        },
      });

      expect(response.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('falls back to single search with query when queries is an empty array', async () => {
      mockRequester.mockResolvedValueOnce(
        createAtlasMockOffers([{ id: 901, title: 'Organic Search' }])
      );

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'laptop',
          queries: [],
          domain: 'olx.pl',
        },
      });

      expect(response.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 6. MULTI-QUERY PAGINATION WITH offset > 0
  // =========================================================================
  describe('Multi-Query Pagination with offset > 0', () => {
    it('fetches from upstream offset 0 and slices consolidated sorted results without skipping items (single-domain price_asc & relevance)', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        expect(sp?.offset).toBe(0);
        const q = String(sp?.query ?? '');
        if (q === 'alpha') {
          return createAtlasMockOffers([
            { id: 100, title: 'Shared 100', amount: 100 },
            { id: 101, title: 'Alpha 200', amount: 200 },
            { id: 102, title: 'Alpha 300', amount: 300 },
            { id: 103, title: 'Alpha 400', amount: 400 },
          ]);
        }
        return createAtlasMockOffers([
          { id: 100, title: 'Shared 100', amount: 100 },
          { id: 201, title: 'Beta 150', amount: 150 },
          { id: 202, title: 'Beta 250', amount: 250 },
          { id: 203, title: 'Beta 350', amount: 350 },
        ]);
      });

      // Capped per_query_limit=3: alpha -> [100, 101, 102], beta -> [100, 201, 202]
      // Dedupe keeps 100 under alpha; price_asc sort -> [100(100), 201(150), 101(200), 202(250), 102(300)]
      // Slice(offset=2, limit=2) -> [101, 202]
      const priceRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['alpha', 'beta'],
          domain: 'olx.pl',
          per_query_limit: 3,
          sort_by: 'price_asc',
          offset: 2,
          limit: 2,
        },
      });
      expect(priceRes.isError).toBeFalsy();
      const priceBody = JSON.parse(
        (priceRes.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;
      expect(priceBody.offset).toBe(2);
      expect(priceBody.limit).toBe(2);
      expect(priceBody.returnedCount).toBe(2);
      expect(priceBody.listings.map((l) => l.id)).toEqual(['101', '202']);
      expect(priceBody.queryBreakdown).toEqual([
        { query: 'alpha', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 1 },
        { query: 'beta', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 1 },
      ]);

      // Under relevance: interleaved & deduped [100(alpha), 101(alpha), 201(beta), 102(alpha), 202(beta)]
      // Slice(offset=1, limit=3) -> [101, 201, 102]
      const relRes = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['alpha', 'beta'],
          domain: 'olx.pl',
          per_query_limit: 3,
          sort_by: 'relevance',
          offset: 1,
          limit: 3,
        },
      });
      expect(relRes.isError).toBeFalsy();
      const relBody = JSON.parse(
        (relRes.content as McpTextContent[])[0]!.text
      ) as BasicSearchResult;
      expect(relBody.listings.map((l) => l.id)).toEqual(['101', '201', '102']);
      expect(relBody.returnedCount).toBe(3);
      expect(relBody.queryBreakdown).toEqual([
        { query: 'alpha', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 2 },
        { query: 'beta', status: 'ok', upstreamTotalCount: 4, matchedCount: 4, returnedCount: 1 },
      ]);
    });

    it('supports offset > 0 in multi-domain multi-query searches and downgrades totalCountScope past the 50-item ceiling', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        expect(sp?.offset).toBe(0);
        const q = String(sp?.query ?? '');
        if (url.includes('olx.pl')) {
          return createAtlasMockOffers(
            q === 'q1'
              ? [{ id: 11, title: 'PL Q1', amount: 100 }]
              : [{ id: 12, title: 'PL Q2', amount: 300 }]
          );
        }
        return createAtlasMockOffers(
          q === 'q1'
            ? [{ id: 21, title: 'RO Q1', amount: 200, url: 'https://www.olx.ro/d/oferta/21-ID21.html' }]
            : [{ id: 22, title: 'RO Q2', amount: 400, url: 'https://www.olx.ro/d/oferta/22-ID22.html' }]
        );
      });

      // price_asc sorted across domains: [11(PL,100), 21(RO,200), 12(PL,300), 22(RO,400)]
      // Slice(offset=1, limit=2) -> [21(RO), 12(PL)]
      const multiRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['q1', 'q2'],
          domains: ['olx.pl', 'olx.ro'],
          currency: 'PLN',
          sort_by: 'price_asc',
          offset: 1,
          limit: 2,
        },
      });
      expect(multiRes.isError).toBeFalsy();
      const multiBody = JSON.parse(
        (multiRes.content as McpTextContent[])[0]!.text
      ) as NormalizedMultiSearchResult;
      expect(multiBody.returnedCount).toBe(2);
      expect(multiBody.listings.map((l) => l.id)).toEqual(['21', '12']);
      expect(multiBody.resultsByDomain['olx.pl']?.listings).toBeUndefined();
      expect(multiBody.resultsByDomain['olx.ro']?.listings).toBeUndefined();
      expect(multiBody.resultsByDomain['olx.pl']?.listingIds).toEqual(['12']);
      expect(multiBody.resultsByDomain['olx.ro']?.listingIds).toEqual(['21']);
      expect(multiBody.resultsByDomain['olx.pl']?.returnedCount).toBe(1);
      expect(multiBody.resultsByDomain['olx.ro']?.returnedCount).toBe(1);

      // When offset + limit > 50 with active exclude_terms, totalCountScope is downgraded to filtered_window
      const overCeilingRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['q1', 'q2'],
          domains: ['olx.pl', 'olx.ro'],
          exclude_terms: ['broken'],
          offset: 45,
          limit: 10,
        },
      });
      expect(overCeilingRes.isError).toBeFalsy();
      const overBody = JSON.parse(
        (overCeilingRes.content as McpTextContent[])[0]!.text
      ) as NormalizedMultiSearchResult;
      expect(overBody.totalCountScope).toBe('filtered_window');
      expect(overBody.resultsByDomain['olx.pl']?.totalCountScope).toBe('filtered_window');
    });
  });
});
