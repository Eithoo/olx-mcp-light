/**
 * @fileoverview Automated Unit & Regression Tests for Milestone 6 Defect Remediation (DEF-01 through DEF-14).
 *
 * Verifies:
 * - DEF-01: Multi-query multi-region search synthesizes results across all queries in resultsByDomain and dedupes failedDomains.
 * - DEF-02 & FEAT-2: sortListingItems helper and post-sort ranking across multi-query results before slicing to limit.
 * - DEF-03: parseListingIdOrUrl leaves numericId undefined for non-numeric slugs (e.g. "ID14q0p").
 * - DEF-04: OlxHttpClient destroy() and close() teardown agents.
 * - DEF-05: fetchImageAsBase64 avoids UTF-8 string decoding by obtaining binary Buffer directly.
 * - DEF-06: Flexible domain normalization across auth, favorites, and messaging tools accepting country codes ("PL", "RO", "PT").
 * - DEF-07: Single-query search_listings with keyword filtering preserves requested limit in singleResult.limit.
 * - DEF-08: search_listings_basic accepts category and offset parameters and forwards them to adapter.
 * - DEF-09: AtlasV1Adapter and PanameraAdapter populate targetCurrency and isConverted when priceFilter is active.
 * - DEF-10: PanameraAdapter.getSellerListings trims params.userId before URI encoding.
 * - DEF-11: MessagingService.sendMessage throws OlxError('INVALID_PARAMETERS') on empty text.
 * - DEF-12: AtlasV1Adapter.resolveOfferId handles unescaped quotes in modern script tags.
 * - DEF-13: mergeAndSortMultiRegionListings deterministically sorts when timestamps are asymmetric/missing.
 * - DEF-14: calculateBackoffDelay handles Retry-After: 0 without defaulting to exponential delay.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtlasV1Adapter } from '../../src/adapters/atlas-v1.js';
import type { AdapterRegistry } from '../../src/adapters/base.js';
import { PanameraAdapter } from '../../src/adapters/panamera.js';
import type { AuthManager } from '../../src/auth/manager.js';
import { MessagingService } from '../../src/features/messaging.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxError } from '../../src/http/errors.js';
import { createOlxMcpServer, type OlxMcpServerContext } from '../../src/server.js';
import type { BasicSearchResult, NormalizedMultiSearchResult, NormalizedSearchResult } from '../../src/types/domain.js';
import {
  parseListingIdOrUrl,
  sortListingItems,
} from '../../src/utils/formatters.js';

interface McpTextContent {
  type: string;
  text: string;
}

function parseJsonResult<T>(result: unknown): T {
  const content = (result as { content: McpTextContent[] }).content;
  return JSON.parse(content[0]!.text) as T;
}

describe('Milestone 6: Defect Remediation & Verification Suite (DEF-01 through DEF-14)', () => {
  let tempAuthPath: string;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let adapterRegistry: AdapterRegistry;
  let authManager: AuthManager;
  let serverContext: OlxMcpServerContext;
  let client: Client;

  beforeEach(async () => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `olx-m6-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    mockRequester = vi.fn<HttpRequester>();

    serverContext = createOlxMcpServer({
      httpClientConfig: {
        requester: mockRequester,
        baseRetryDelayMs: 0,
        timeoutMs: 5000,
      },
      authFilePath: tempAuthPath,
    });

    httpClient = serverContext.httpClient;
    adapterRegistry = serverContext.adapterRegistry;
    authManager = serverContext.authManager;

    client = new Client({ name: 'm6-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverContext.server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    try {
      await client.close();
      await serverContext.server.close();
      await fs.unlink(tempAuthPath);
    } catch {
      // Cleanup best effort
    }
    vi.restoreAllMocks();
  });

  // =========================================================================
  // DEF-01: Multi-Query Multi-Domain Search Synthesizes resultsByDomain
  // =========================================================================
  describe('DEF-01: Multi-Query Multi-Domain Batch Search Synthesis', () => {
    it('synthesizes results across ALL sub-queries into resultsByDomain and dedupes failedDomains', async () => {
      // SubQuery 1 (thinkpad)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 101,
              title: 'ThinkPad T480 Poland',
              url: 'https://www.olx.pl/d/oferta/item-101.html',
              created_time: '2026-10-28T10:00:00+02:00',
              description: 'ThinkPad description',
              photos: [],
              params: [{ key: 'price', value: { value: 1200, currency: 'PLN' } }],
              location: { city: { name: 'Warszawa' }, region: { name: 'Mazowieckie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });
      // SubQuery 2 (latitude)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 102,
              title: 'Dell Latitude 7490 Poland',
              url: 'https://www.olx.pl/d/oferta/item-102.html',
              created_time: '2026-10-28T11:00:00+02:00',
              description: 'Latitude description',
              photos: [],
              params: [{ key: 'price', value: { value: 900, currency: 'PLN' } }],
              location: { city: { name: 'Kraków' }, region: { name: 'Małopolskie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'latitude'],
          domains: ['olx.pl'],
          limit: 10,
        },
      });

      const parsed = parseJsonResult<NormalizedMultiSearchResult>(response);
      expect(parsed.listings.length).toBe(2);
      expect(parsed.resultsByDomain).toBeDefined();
      expect(parsed.resultsByDomain['olx.pl']).toBeDefined();
      // Verifies that listings from query 2 (Dell Latitude) are present in resultsByDomain listingIds and sorted by newest (11:00 before 10:00)
      expect(parsed.resultsByDomain['olx.pl']!.listings).toBeUndefined();
      expect(parsed.resultsByDomain['olx.pl']!.listingIds).toEqual(['102', '101']);
      expect(parsed.resultsByDomain['olx.pl']!.returnedCount).toBe(2);
    });
  });

  // =========================================================================
  // DEF-02 & FEAT-2: sortListingItems Re-Sorting Engine
  // =========================================================================
  describe('DEF-02 & FEAT-2: sortListingItems Helper and Multi-Query Re-Ranking', () => {
    it('sorts listing items by price_asc with null prices placed at the end', () => {
      const items = [
        { id: '1', price: { amount: 1500, currency: 'PLN' } },
        { id: '2', price: { amount: null, currency: 'PLN' } },
        { id: '3', price: { amount: 400, currency: 'PLN' } },
        { id: '4', price: { amount: 900, currency: 'PLN' } },
      ];

      const sorted = sortListingItems(items, 'price_asc');
      expect(sorted.map((i) => i.id)).toEqual(['3', '4', '1', '2']);
    });

    it('sorts listing items by price_desc with free items placed at amount 0', () => {
      const items = [
        { id: '1', price: { amount: 500, currency: 'PLN' } },
        { id: '2', price: { amount: 2000, currency: 'PLN' } },
        { id: '3', price: { amount: null, currency: 'PLN', free: true } },
      ];

      const sorted = sortListingItems(items, 'price_desc');
      expect(sorted.map((i) => i.id)).toEqual(['2', '1', '3']);
    });

    it('sorts listing items by newest with valid timestamps prioritized over missing timestamps', () => {
      const items = [
        { id: '1', createdAt: '2026-10-01T12:00:00Z' },
        { id: '2', createdAt: undefined },
        { id: '3', createdAt: '2026-10-15T12:00:00Z' },
        { id: '4', createdAt: 'invalid-date' },
      ];

      const sorted = sortListingItems(items, 'newest');
      expect(sorted[0]!.id).toBe('3');
      expect(sorted[1]!.id).toBe('1');
      // Invalid/missing timestamps must appear at the end
      expect(['2', '4']).toContain(sorted[2]!.id);
      expect(['2', '4']).toContain(sorted[3]!.id);
    });

    it('leaves array untouched when sortBy is relevance', () => {
      const items = [{ id: '1' }, { id: '2' }, { id: '3' }];
      const sorted = sortListingItems(items, 'relevance');
      expect(sorted).toEqual(items);
    });

    it('re-sorts multi-query search results across queries before slicing to limit in search_listings_basic', async () => {
      // Query 1: Expensive item (2000 PLN)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 201,
              title: 'Expensive T480',
              url: 'https://www.olx.pl/d/oferta/item-201.html',
              created_time: '2026-10-28T10:00:00+02:00',
              params: [{ key: 'price', value: { value: 2000, currency: 'PLN' } }],
              location: { city: { name: 'Warszawa' }, region: { name: 'Mazowieckie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });
      // Query 2: Cheap item (600 PLN)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 202,
              title: 'Cheap T490',
              url: 'https://www.olx.pl/d/oferta/item-202.html',
              created_time: '2026-10-28T11:00:00+02:00',
              params: [{ key: 'price', value: { value: 600, currency: 'PLN' } }],
              location: { city: { name: 'Kraków' }, region: { name: 'Małopolskie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['t480', 't490'],
          domain: 'olx.pl',
          sort_by: 'price_asc',
          limit: 1, // Only top 1 requested! Cheap item (600 PLN) from Query 2 must be returned
        },
      });

      const parsed = parseJsonResult<BasicSearchResult>(response);
      expect(parsed.listings.length).toBe(1);
      expect(parsed.listings[0]!.id).toBe('202');
      expect(parsed.listings[0]!.amount).toBe(600);
    });
  });

  // =========================================================================
  // DEF-03: parseListingIdOrUrl Non-Numeric Slugs
  // =========================================================================
  describe('DEF-03: parseListingIdOrUrl Classification Guards', () => {
    it('sets slug property and leaves numericId undefined for alphanumeric codes like ID14q0p', () => {
      const parsed = parseListingIdOrUrl('ID14q0p');
      expect(parsed.numericId).toBeUndefined();
      expect(parsed.slug).toBe('ID14q0p');
      expect(parsed.raw).toBe('ID14q0p');
    });

    it('returns numericId for purely numeric strings', () => {
      const parsed = parseListingIdOrUrl('987654321');
      expect(parsed.numericId).toBe('987654321');
      expect(parsed.slug).toBeUndefined();
    });

    it('returns numericId for iid- prefixed strings', () => {
      const parsed = parseListingIdOrUrl('iid-987654321');
      expect(parsed.numericId).toBe('987654321');
      expect(parsed.slug).toBeUndefined();
    });
  });

  // =========================================================================
  // DEF-04: OlxHttpClient Teardown Lifecycle
  // =========================================================================
  describe('DEF-04: OlxHttpClient destroy() and close() Teardown', () => {
    it('provides destroy() and close() methods that execute without throwing', () => {
      const clientWithAgents = new OlxHttpClient();
      expect(typeof clientWithAgents.destroy).toBe('function');
      expect(typeof clientWithAgents.close).toBe('function');

      expect(() => clientWithAgents.destroy()).not.toThrow();
      expect(() => clientWithAgents.close()).not.toThrow();
    });
  });

  // =========================================================================
  // DEF-05: fetchImageAsBase64 Binary Buffer Handling
  // =========================================================================
  describe('DEF-05: fetchImageAsBase64 Binary Preservation', () => {
    it('extracts binary Buffer from rawBody without binary encoding corruption', async () => {
      const binaryBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: binaryBytes.toString('utf-8'),
        rawBody: binaryBytes,
      });

      const result = await httpClient.fetchImageAsBase64('https://img.olx.pl/test.jpg', 'olx.pl');
      expect(result.mimeType).toBe('image/jpeg');
      expect(result.byteLength).toBe(binaryBytes.byteLength);
      expect(result.base64).toBe(binaryBytes.toString('base64'));
    });
  });

  // =========================================================================
  // DEF-06: Flexible Domain Normalization in Auth, Favorites, and Messaging
  // =========================================================================
  describe('DEF-06: Flexible Domain Normalization across Tool Schemas', () => {
    it('accepts country code "PL" in get_auth_status', async () => {
      const response = await client.callTool({
        name: 'get_auth_status',
        arguments: {
          domain: 'PL',
        },
      });

      const parsed = parseJsonResult<{ domain: string; authenticated: boolean }>(response);
      expect(parsed.domain).toBe('olx.pl');
      expect(parsed.authenticated).toBe(false);
    });

    it('accepts country code "RO" in list_favorites (throws auth error instead of Zod schema rejection)', async () => {
      const response = await client.callTool({
        name: 'list_favorites',
        arguments: {
          domain: 'RO',
        },
      });

      const text = (response as { content: McpTextContent[] }).content[0]!.text;
      // Should fail with OlxAuthError for unauthenticated session, NOT Zod schema validation error!
      expect(text).toContain('Not authenticated');
    });

    it('accepts country code "PT" in list_messages (throws auth error instead of Zod schema rejection)', async () => {
      const response = await client.callTool({
        name: 'list_messages',
        arguments: {
          domain: 'PT',
        },
      });

      const text = (response as { content: McpTextContent[] }).content[0]!.text;
      expect(text).toContain('Not authenticated');
    });
  });

  // =========================================================================
  // DEF-07: Single-Query search_listings Preserves Requested Limit
  // =========================================================================
  describe('DEF-07: Single-Query search_listings limit Property Preservation', () => {
    it('returns caller requested limit instead of internal fetchLimit (50) when keyword filters are active', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 301,
              title: 'Lenovo ThinkPad T480 i7',
              url: 'https://www.olx.pl/d/oferta/item-301.html',
              created_time: '2026-10-28T10:00:00+02:00',
              description: 'Condition like new',
              params: [{ key: 'price', value: { value: 1200, currency: 'PLN' } }],
              location: { city: { name: 'Warszawa' }, region: { name: 'Mazowieckie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          exclude_terms: ['damaged', 'broken'], // Activates fetchLimit = 50
          limit: 10,
        },
      });

      const parsed = parseJsonResult<NormalizedSearchResult>(response);
      expect(parsed.limit).toBe(10); // Caller requested limit must be 10, NOT 50!
      expect(parsed.returnedCount).toBe(1);
    });
  });

  // =========================================================================
  // DEF-08: search_listings_basic category and offset Parameters
  // =========================================================================
  describe('DEF-08: search_listings_basic category and offset Support', () => {
    it('accepts category and offset in search_listings_basic and forwards to adapter', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 401,
              title: 'Basic Laptop Electronics',
              url: 'https://www.olx.pl/d/oferta/item-401.html',
              created_time: '2026-10-28T10:00:00+02:00',
              params: [{ key: 'price', value: { value: 800, currency: 'PLN' } }],
              location: { city: { name: 'Warszawa' }, region: { name: 'Mazowieckie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'laptop',
          domain: 'olx.pl',
          category: '2182',
          offset: 15,
        },
      });

      const parsed = parseJsonResult<BasicSearchResult>(response);
      expect(parsed.listings.length).toBe(1);

      // Verify call params sent to OLX API
      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.offset).toBe(15);
      expect(searchParams.category_id).toBe('2182');
    });
  });

  // =========================================================================
  // DEF-09: targetCurrency and isConverted in Adapters
  // =========================================================================
  describe('DEF-09: targetCurrency and isConverted Population in Adapters', () => {
    it('populates targetCurrency and isConverted in AtlasV1Adapter when priceFilter is applied', async () => {
      const atlasAdapter = new AtlasV1Adapter(httpClient);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 501,
              title: 'Monitor 4K',
              url: 'https://www.olx.pl/d/oferta/item-501.html',
              created_time: '2026-10-28T10:00:00+02:00',
              params: [{ key: 'price', value: { value: 1000, currency: 'PLN' } }],
              location: { city: { name: 'Warszawa' }, region: { name: 'Mazowieckie' } },
            },
          ],
          metadata: { total_elements: 1, visible_total_count: 1 },
        }),
      });

      const result = await atlasAdapter.searchListings({
        query: 'monitor',
        domain: 'olx.pl',
        currency: 'EUR', // Converts PLN to EUR
      });

      expect(result.listings[0]!.price.targetCurrency).toBe('EUR');
      expect(result.listings[0]!.price.isConverted).toBe(true);
      expect(result.listings[0]!.price.convertedAmount).toBeGreaterThan(0);
    });

    it('populates targetCurrency and isConverted in PanameraAdapter when priceFilter is applied', async () => {
      const panameraAdapter = new PanameraAdapter(httpClient);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 'pan-601',
              title: 'Smartphone Panamera',
              price: {
                value: {
                  raw: 15000,
                  currency: { iso_4217: 'INR' },
                  display: '₹ 15,000',
                },
              },
              locations_resolved: {
                COUNTRY_name: 'India',
                ADMIN_LEVEL_1_name: 'Delhi',
                ADMIN_LEVEL_3_name: 'New Delhi',
              },
              created_at: '2026-10-28T10:00:00+05:30',
            },
          ],
          metadata: { total_ads: 1 },
        }),
      });

      const result = await panameraAdapter.searchListings({
        query: 'smartphone',
        domain: 'olx.in',
        currency: 'EUR',
      });

      expect(result.listings[0]!.price.targetCurrency).toBe('EUR');
      expect(result.listings[0]!.price.isConverted).toBe(true);
    });
  });

  // =========================================================================
  // DEF-10: PanameraAdapter.getSellerListings Trimming
  // =========================================================================
  describe('DEF-10: PanameraAdapter.getSellerListings userId Trimming', () => {
    it('trims leading and trailing whitespace from userId before URI encoding', async () => {
      const panameraAdapter = new PanameraAdapter(httpClient);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [],
          metadata: { total_ads: 0 },
        }),
      });

      await panameraAdapter.getSellerListings({
        userId: '  user-778899  ',
        domain: 'olx.in',
      });

      const calledUrl = mockRequester.mock.calls[0]![0].url as string;
      expect(calledUrl).toContain('/api/v2/users/user-778899/items');
      expect(calledUrl).not.toContain('%20');
    });
  });

  // =========================================================================
  // DEF-11: MessagingService.sendMessage Structured Error
  // =========================================================================
  describe('DEF-11: MessagingService Empty Text Error Normalization', () => {
    it('throws OlxError with INVALID_PARAMETERS when message text is empty or whitespace', async () => {
      const messagingService = new MessagingService(httpClient, authManager);

      await expect(
        messagingService.sendMessage('thread-123', '   ', 'olx.pl')
      ).rejects.toSatisfy((err: unknown) => {
        return err instanceof OlxError && err.code === 'INVALID_PARAMETERS';
      });
    });
  });

  // =========================================================================
  // DEF-12: AtlasV1Adapter.resolveOfferId Unescaped Script Quotes
  // =========================================================================
  describe('DEF-12: AtlasV1Adapter.resolveOfferId Unescaped Quotes Handling', () => {
    it('resolves ad ID when script tag contains unescaped quotes {"ad":{"id":99887766}}', async () => {
      const atlasAdapter = new AtlasV1Adapter(httpClient);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<script id="hydration-data">{"props":{"pageProps":{"ad":{"id":99887766,"title":"Unescaped Offer"}}}}</script>',
      });

      const offerId = await atlasAdapter.resolveOfferId(
        'https://www.olx.pl/d/oferta/unescaped-offer-IDxyz.html',
        'olx.pl'
      );
      expect(offerId).toBe('99887766');
    });
  });

  // =========================================================================
  // DEF-13: mergeAndSortMultiRegionListings Timestamp Determinism
  // =========================================================================
  describe('DEF-13: mergeAndSortMultiRegionListings Deterministic Timestamp Ordering', () => {
    it('places items with valid timestamps ahead of items with invalid/missing timestamps', () => {
      const bucket1 = [
        {
          id: '1',
          domain: 'olx.pl' as const,
          title: 'No timestamp item',
          createdAt: undefined,
          price: { amount: 100, currency: 'PLN', display: '100 PLN' },
          location: { fullLocation: 'PL' },
          url: 'https://olx.pl/1',
        },
      ];
      const bucket2 = [
        {
          id: '2',
          domain: 'olx.ro' as const,
          title: 'Recent item',
          createdAt: '2026-10-30T10:00:00Z',
          price: { amount: 100, currency: 'RON', display: '100 RON' },
          location: { fullLocation: 'RO' },
          url: 'https://olx.ro/2',
        },
      ];

      const mergeMethod = (adapterRegistry as unknown as {
        mergeAndSortMultiRegionListings: (
          buckets: unknown[],
          sortBy: string,
          currency: string
        ) => Array<{ id: string }>;
      }).mergeAndSortMultiRegionListings.bind(adapterRegistry);

      const sorted = mergeMethod([bucket1, bucket2], 'newest', 'PLN');
      expect(sorted[0]!.id).toBe('2');
      expect(sorted[1]!.id).toBe('1');
    });
  });

  // =========================================================================
  // DEF-14: calculateBackoffDelay Retry-After: 0 Handling
  // =========================================================================
  describe('DEF-14: calculateBackoffDelay Retry-After: 0 Preservation', () => {
    it('returns 0 ms delay when Retry-After: 0 is specified', () => {
      const delay = httpClient.calculateBackoffDelay(1, '0');
      expect(delay).toBe(0);
    });

    it('returns 3000 ms delay when Retry-After: 3 is specified', () => {
      const delay = httpClient.calculateBackoffDelay(1, '3');
      expect(delay).toBe(3000);
    });
  });

  // =========================================================================
  // Seller user_id Validation & Search Tool Schema Alignment
  // =========================================================================
  describe('Seller user_id Validation & Search Tool Alignment', () => {
    it('rejects blank, zero, negative, and non-integer user_id in AtlasV1Adapter and PanameraAdapter without calling requester', async () => {
      const atlasAdapter = new AtlasV1Adapter(httpClient);
      const panameraAdapter = new PanameraAdapter(httpClient);
      const invalidIds: Array<string | number> = ['', '   ', 0, -5, 1.5, Number.NaN];

      for (const badId of invalidIds) {
        await expect(
          atlasAdapter.getSellerListings({ userId: badId, domain: 'olx.pl' })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        await expect(
          panameraAdapter.getSellerListings({ userId: badId, domain: 'olx.in' })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
      }
      expect(mockRequester).not.toHaveBeenCalled();

      // Rejects blank / invalid user_id at MCP tool schema level too
      const blankRes = await client.callTool({
        name: 'get_seller_listings',
        arguments: { user_id: '   ', domain: 'olx.pl' },
      });
      expect(blankRes.isError).toBe(true);

      const zeroRes = await client.callTool({
        name: 'get_seller_listings',
        arguments: { user_id: 0, domain: 'olx.pl' },
      });
      expect(zeroRes.isError).toBe(true);
    });

    it('accepts numeric category, defaults offset to 0, and documents currency conversion in search_listings_basic & image cap in search_listings', async () => {
      const tools = await client.listTools();
      const basicTool = tools.tools.find((t) => t.name === 'search_listings_basic');
      const fullTool = tools.tools.find((t) => t.name === 'search_listings');

      expect(basicTool?.description).toContain('currency');
      const basicProps = (basicTool?.inputSchema as { properties?: Record<string, { default?: unknown; description?: string }> })?.properties;
      expect(basicProps?.offset?.default).toBe(0);
      expect(basicProps?.currency?.description).toContain('converted');

      const fullProps = (fullTool?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties;
      expect(fullProps?.max_images_per_listing?.description).toContain('20 total images');

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [],
          metadata: { total_elements: 0, visible_total_count: 0 },
        }),
      });

      const res = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          category: 2182,
        },
      });
      expect(res.isError).toBeFalsy();
      const searchParams = mockRequester.mock.calls[0]![0].searchParams as Record<string, unknown>;
      expect(searchParams.category_id).toBe(2182);
      expect(searchParams.offset).toBe(0);
    });
  });
});
