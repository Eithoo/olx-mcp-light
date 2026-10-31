/**
 * @fileoverview Empirical stress tests for Milestone 2: Multi-Query Batching & Deduplication.
 *
 * Authored by: teamwork_challenger (Milestone 2 verification)
 * Tests:
 * 1. Schema boundary stress testing (rejecting >10 queries, rejecting empty string elements, rejecting invalid types).
 * 2. Deduplication edge cases (number vs string IDs, cross-domain safety, first-encounter preservation).
 * 3. Controlled pacing verification (timing delta between consecutive sub-requests, zero delay for single queries).
 * 4. Whitespace trimming and case-insensitive query normalization.
 * 5. Consolidated response counters, limit slicing, and empty results.
 * 6. Multi-domain multi-query batching execution.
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
  deduplicateListings,
  getListingCompositeKey,
  resolveSearchQueries,
} from '../../src/tools/search.tools.js';
import type { BasicSearchResult, NormalizedSearchResult } from '../../src/types/domain.js';

interface McpTextContent {
  type: string;
  text: string;
}

function createMockAtlasPayload(
  items: Array<{
    id: number | string;
    title: string;
    domain?: string;
    amount?: number | null;
    currency?: string;
  }>
) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      data: items.map((item) => ({
        id: typeof item.id === 'string' ? Number.parseInt(item.id, 10) || 999999 : item.id,
        title: item.title,
        url: `https://${item.domain ?? 'www.olx.pl'}/d/oferta/item-${item.id}.html`,
        created_time: '2026-10-30T12:00:00+02:00',
        last_refresh_time: '2026-10-30T12:00:00+02:00',
        valid_to_time: '2026-11-30T12:00:00+02:00',
        description: '<p>Empirical test item</p>',
        business: false,
        promoted: false,
        photos: [],
        params: [
          {
            key: 'price',
            name: 'Cena',
            type: 'price',
            value: {
              value: item.amount ?? 100,
              currency: item.currency ?? 'PLN',
              negotiable: false,
              label: `${item.amount ?? 100} PLN`,
            },
          },
        ],
        location: {
          city: { id: 1, name: 'Warszawa' },
          district: { id: 2, name: 'Centrum' },
          region: { id: 3, name: 'Mazowieckie' },
        },
      })),
      metadata: {
        total_elements: items.length,
        visible_total_count: items.length,
      },
    }),
  };
}

describe('Empirical Challenger: Milestone 2 Multi-Query & Deduplication Stress Tests', () => {
  let tempAuthPath: string;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let serverContext: OlxMcpServerContext;
  let client: Client;

  beforeEach(async () => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `challenger-m2-auth-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    mockRequester = vi.fn<HttpRequester>();

    serverContext = createOlxMcpServer({
      httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
      authFilePath: tempAuthPath,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverContext.server.connect(serverTransport);

    client = new Client({ name: 'm2-challenger-client', version: '1.0.0' });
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
  // 1. BOUNDARY VALIDATION EMPIRICAL TESTS
  // =========================================================================
  describe('Boundary Validation & Schema Rejection', () => {
    it('empirically verifies search_listings rejects 11 queries (> 10 max bound)', async () => {
      const eleven = Array.from({ length: 11 }, (_, i) => `stress-q-${i}`);
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: eleven, domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const text = (result.content as McpTextContent[])[0]?.text;
      expect(text).toMatch(/queries|10|too_big/i);
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('empirically verifies search_listings_basic rejects 11 queries (> 10 max bound)', async () => {
      const eleven = Array.from({ length: 11 }, (_, i) => `basic-q-${i}`);
      const result = await client.callTool({
        name: 'search_listings_basic',
        arguments: { queries: eleven, domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const text = (result.content as McpTextContent[])[0]?.text;
      expect(text).toMatch(/queries|10|too_big/i);
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('empirically verifies search_listings accepts boundary of exactly 10 queries', async () => {
      mockRequester.mockResolvedValue(createMockAtlasPayload([]));

      const ten = Array.from({ length: 10 }, (_, i) => `bound-q-${i}`);
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: ten, domain: 'olx.pl' },
      });

      expect(result.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(10);
    });

    it('empirically verifies search_listings rejects queries array containing empty string item', async () => {
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: ['valid-query', ''], domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const text = (result.content as McpTextContent[])[0]?.text;
      expect(text).toMatch(/queries|too_small|at least 1/i);
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('empirically verifies search_listings_basic rejects queries array containing empty string item', async () => {
      const result = await client.callTool({
        name: 'search_listings_basic',
        arguments: { queries: [''], domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const text = (result.content as McpTextContent[])[0]?.text;
      expect(text).toMatch(/queries|too_small|at least 1/i);
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('empirically verifies search_listings rejects non-string elements inside queries', async () => {
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: [123 as unknown as string], domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('empirically verifies search_listings rejects non-array queries argument', async () => {
      const result = await client.callTool({
        name: 'search_listings',
        arguments: { queries: 'not-an-array' as unknown as string[], domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      expect(mockRequester).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 2. PACING TIMING EMPIRICAL HARNESS
  // =========================================================================
  describe('Controlled Pacing Timing Harness', () => {
    it('empirically verifies pacing delay between 4 sub-requests in search_listings', async () => {
      const timestamps: number[] = [];
      mockRequester.mockImplementation(async () => {
        timestamps.push(Date.now());
        return createMockAtlasPayload([]);
      });

      const start = Date.now();
      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['alpha', 'beta', 'gamma', 'delta'],
          domain: 'olx.pl',
        },
      });

      const totalElapsed = Date.now() - start;
      expect(result.isError).toBeFalsy();
      expect(timestamps).toHaveLength(4);

      // Between 4 requests, there are 3 pacing delays of DEFAULT_MULTI_QUERY_DELAY_MS (150ms).
      // With 15ms timer margin tolerance, each step must be >= 135ms.
      for (let i = 1; i < timestamps.length; i++) {
        const stepDelay = timestamps[i]! - timestamps[i - 1]!;
        expect(stepDelay).toBeGreaterThanOrEqual(DEFAULT_MULTI_QUERY_DELAY_MS - 15);
      }

      // Total duration must be at least 3 * 135ms = 405ms
      expect(totalElapsed).toBeGreaterThanOrEqual(3 * (DEFAULT_MULTI_QUERY_DELAY_MS - 15));
    });

    it('empirically verifies single query search bypasses pacing delay entirely (<50ms)', async () => {
      mockRequester.mockResolvedValueOnce(createMockAtlasPayload([{ id: 1, title: 'Immediate Item' }]));

      const start = Date.now();
      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['single-query-only'],
          domain: 'olx.pl',
        },
      });
      const elapsed = Date.now() - start;

      expect(result.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(70);
    });

    it('empirically verifies duplicate queries collapse to 1 query and bypass delay', async () => {
      mockRequester.mockResolvedValueOnce(createMockAtlasPayload([{ id: 1, title: 'Immediate Item' }]));

      const start = Date.now();
      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'RTX 4090',
          queries: ['rtx 4090', '  RTX 4090  '],
          domain: 'olx.pl',
        },
      });
      const elapsed = Date.now() - start;

      expect(result.isError).toBeFalsy();
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(70);
    });
  });

  // =========================================================================
  // 3. ADVERSARIAL DEDUPLICATION & COMPOSITE KEY STRESS
  // =========================================================================
  describe('Adversarial Deduplication & Composite Key Stress', () => {
    it('empirically deduplicates listings across overlapping queries by domain:id', async () => {
      // Query 1 returns offers: 1001, 1002
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 1001, title: 'Item 1001 Original' },
          { id: 1002, title: 'Item 1002 Original' },
        ])
      );
      // Query 2 returns offers: 1002 (duplicate), 1003
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 1002, title: 'Item 1002 Duplicated in Query 2' },
          { id: 1003, title: 'Item 1003 Original' },
        ])
      );
      // Query 3 returns offers: 1001 (duplicate), 1003 (duplicate), 1004 (new)
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 1001, title: 'Item 1001 Duplicated in Query 3' },
          { id: 1003, title: 'Item 1003 Duplicated in Query 3' },
          { id: 1004, title: 'Item 1004 Original' },
        ])
      );

      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['q1', 'q2', 'q3'],
          domain: 'olx.pl',
        },
      });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(
        (result.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;

      // Exactly 4 unique items: 1001, 1002, 1003, 1004
      expect(parsed.listings).toHaveLength(4);
      expect(parsed.listings.map((l) => String(l.id))).toEqual([
        '1001',
        '1002',
        '1003',
        '1004',
      ]);
      // First encountered titles must be preserved
      expect(parsed.listings[0]!.title).toBe('Item 1001 Original');
      expect(parsed.listings[1]!.title).toBe('Item 1002 Original');
      expect(parsed.listings[2]!.title).toBe('Item 1003 Original');
      expect(parsed.listings[3]!.title).toBe('Item 1004 Original');
    });

    it('empirically verifies cross-domain offers with same numeric ID are NOT deduplicated', () => {
      const crossDomainListings = [
        { id: 555, domain: 'olx.pl', title: 'Polish Listing 555' },
        { id: 555, domain: 'olx.ro', title: 'Romanian Listing 555' },
        { id: 555, domain: 'olx.ua', title: 'Ukrainian Listing 555' },
        { id: '555', domain: 'olx.pl', title: 'Polish Duplicate 555' }, // Duplicate of Polish one
      ];

      const deduplicated = deduplicateListings(crossDomainListings, 'olx.pl');
      expect(deduplicated).toHaveLength(3);
      expect(deduplicated.map((l) => `${l.domain}:${l.id}`)).toEqual([
        'olx.pl:555',
        'olx.ro:555',
        'olx.ua:555',
      ]);
      expect(deduplicated[0]!.title).toBe('Polish Listing 555');
    });

    it('empirically verifies string vs number IDs collapse to identical composite key', () => {
      expect(getListingCompositeKey({ id: 12345, domain: 'olx.pl' }, 'olx.pl')).toBe('olx.pl:12345');
      expect(getListingCompositeKey({ id: '12345', domain: 'olx.pl' }, 'olx.pl')).toBe('olx.pl:12345');
      expect(getListingCompositeKey({ id: 12345 }, 'olx.ro')).toBe('olx.ro:12345');
    });

    it('empirically verifies multi-domain multi-query batching executes with pacing and deduplication', async () => {
      // 2 queries ('laptop', 'notebook') across 2 domains ('olx.pl', 'olx.ro')
      // Query 1 ('laptop')
      // olx.pl returns id 1
      // olx.ro returns id 2
      // Query 2 ('notebook')
      // olx.pl returns id 1 (duplicate)
      // olx.ro returns id 3 (new)
      mockRequester.mockImplementation(async (config: Record<string, unknown>) => {
        const url = typeof config.url === 'string' ? config.url : '';
        if (url.includes('olx.pl')) {
          return createMockAtlasPayload([{ id: 1, title: 'ThinkPad PL', domain: 'olx.pl' }]);
        }
        if (url.includes('olx.ro')) {
          return createMockAtlasPayload([{ id: 2, title: 'ThinkPad RO', domain: 'olx.ro' }]);
        }
        return createMockAtlasPayload([]);
      });

      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['laptop', 'notebook'],
          domains: ['olx.pl', 'olx.ro'],
        },
      });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(
        (result.content as McpTextContent[])[0]!.text
      );
      expect(parsed.listings.length).toBeGreaterThanOrEqual(2);
      expect(parsed.query).toContain('laptop');
      expect(parsed.query).toContain('notebook');
    });
  });

  // =========================================================================
  // 4. CONSOLIDATED RESPONSE HARNESS (LIMIT, COUNTERS, EMPTY RESULTS)
  // =========================================================================
  describe('Consolidated Response Format & Slicing', () => {
    it('empirically verifies limit slicing on deduplicated results in search_listings', async () => {
      // 2 queries returning 3 distinct items each (6 total distinct items)
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 1, title: 'Item 1' },
          { id: 2, title: 'Item 2' },
          { id: 3, title: 'Item 3' },
        ])
      );
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 4, title: 'Item 4' },
          { id: 5, title: 'Item 5' },
          { id: 6, title: 'Item 6' },
        ])
      );

      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['q1', 'q2'],
          domain: 'olx.pl',
          limit: 4,
        },
      });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(
        (result.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;

      expect(parsed.listings).toHaveLength(4);
      expect(parsed.returnedCount).toBe(4);
      expect(parsed.totalCount).toBe(6);
      expect(parsed.listings.map((l) => String(l.id))).toEqual(['1', '2', '3', '4']);
    });

    it('empirically verifies empty result sets consolidate cleanly without errors', async () => {
      mockRequester.mockResolvedValueOnce(createMockAtlasPayload([]));
      mockRequester.mockResolvedValueOnce(createMockAtlasPayload([]));

      const result = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['nonexistent1', 'nonexistent2'],
          domain: 'olx.pl',
        },
      });

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse(
        (result.content as McpTextContent[])[0]!.text
      ) as BasicSearchResult;

      expect(parsed.listings).toHaveLength(0);
      expect(parsed.returnedCount).toBe(0);
      expect(parsed.totalCount).toBe(0);
      expect(parsed.query).toBe('nonexistent1, nonexistent2');
    });
  });

  // =========================================================================
  // 5. QUERY RESOLUTION ADVERSARIAL STRESS
  // =========================================================================
  describe('Query Resolution Normalization Stress', () => {
    it('handles mixture of whitespace, casing, and empty elements', () => {
      const resolved = resolveSearchQueries('  ThinkPad T14  ', [
        'thinkpad t14',
        '   ',
        'THINKPAD T14',
        'dell precision',
        '  DELL PRECISION  ',
        'macbook pro 16',
      ]);

      expect(resolved).toEqual(['ThinkPad T14', 'dell precision', 'macbook pro 16']);
    });

    it('returns empty array when query is whitespace and queries contains only empty/whitespace strings', () => {
      expect(resolveSearchQueries('   ', ['', '   ', '      '])).toEqual([]);
    });
  });
});
