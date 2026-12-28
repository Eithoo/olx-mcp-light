/**
 * @fileoverview Unit and integration test suite for Milestones 3 & 4:
 * Post-Query Keyword Filtering and Unified Currency Normalization.
 *
 * Verifies:
 * - Keyword filtering helper `filterListingKeywords`:
 *   - Exclusion matching on title and description
 *   - Required-all matching on title and description
 *   - Case-insensitivity and diacritic-folding (Polish, Romanian, Cyrillic)
 *   - Whitespace trimming and empty/undefined option handling
 *   - Graceful handling of missing/null/undefined title or description
 *   - Simultaneous combination of exclude_terms and require_all_terms
 * - Unified Currency Normalization helper `applyCurrencyNormalizationToListings`:
 *   - Direct conversion across currencies (e.g. PLN -> EUR, PLN -> RON)
 *   - Same-currency passthrough (isConverted: false)
 *   - Free listings (amount: null -> convertedAmount: null)
 *   - Zero amount listings (amount: 0 -> convertedAmount: 0)
 *   - Rounding up via Math.ceil on fractional converted amounts
 * - MCP Server Tool Level Integration:
 *   - search_listings_basic schema and output with currency and keyword filtering
 *   - search_listings schema and output with keyword filtering and currency normalization
 *   - Multi-query batching combined with keyword exclusion and currency normalization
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
  applyCurrencyNormalizationToListings,
  toBasicSearchResult,
} from '../../src/tools/search.tools.js';
import type {
  BasicSearchResult,
  NormalizedListingSummary,
  NormalizedSearchResult,
} from '../../src/types/domain.js';
import { filterListingKeywords } from '../../src/utils/formatters.js';

interface McpTextContent {
  type: string;
  text: string;
}

/**
 * Creates mock Atlas V1 JSON response payload for tool integration tests.
 */
function createMockAtlasSearchResponse(
  items: Array<{
    id: number | string;
    title: string;
    amount?: number | null;
    currency?: string;
    description?: string;
    city?: string;
  }>
) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      data: items.map((item) => ({
        id: typeof item.id === 'string' ? Number.parseInt(item.id, 10) || 12345 : item.id,
        title: item.title,
        url: `https://www.olx.pl/d/oferta/item-${item.id}.html`,
        created_time: '2026-10-30T12:00:00+02:00',
        description: item.description ?? '<p>Stan bardzo dobry</p>',
        business: false,
        promoted: false,
        photos: [],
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
                    label: `${item.amount} ${item.currency ?? 'zł'}`,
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
                    label: 'Za darmo',
                  },
                },
              ],
        location: {
          city: { id: 10, name: item.city ?? 'Warszawa' },
          district: { id: 20, name: 'Centrum' },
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

describe('Milestones 3 & 4: Keyword Filtering & Currency Normalization', () => {
  describe('filterListingKeywords helper', () => {
    it('returns the original array unmodified when options are omitted or empty', () => {
      const items = [
        { id: '1', title: 'ThinkPad T480' },
        { id: '2', title: 'Dell Latitude' },
      ];

      expect(filterListingKeywords(items)).toBe(items);
      expect(filterListingKeywords(items, {})).toBe(items);
      expect(filterListingKeywords(items, { excludeTerms: [], requireAllTerms: [] })).toBe(items);
    });

    it('filters out listings containing exclude_terms in title', () => {
      const items = [
        { id: '1', title: 'ThinkPad T14 sprawny 100%' },
        { id: '2', title: 'ThinkPad T14 USZKODZONY' },
        { id: '3', title: 'ThinkPad T480 na części' },
        { id: '4', title: 'MacBook Pro M1' },
      ];

      const res = filterListingKeywords(items, {
        excludeTerms: ['uszkodzony', 'części'],
      });

      expect(res.map((i) => i.id)).toEqual(['1', '4']);
    });

    it('filters out listings containing exclude_terms in description', () => {
      const items = [
        { id: '1', title: 'Laptop HP EliteBook', description: 'Wszystko działa idealnie' },
        { id: '2', title: 'Laptop Dell XPS 15', description: 'Uwaga: uszkodzona matryca' },
        { id: '3', title: 'ThinkPad X1 Carbon', description: 'Brak zasilacza, na czesci' },
      ];

      const res = filterListingKeywords(items, {
        excludeTerms: ['uszkodzona', 'czesci'],
      });

      expect(res.map((i) => i.id)).toEqual(['1']);
    });

    it('requires all terms in requireAllTerms to be present', () => {
      const items = [
        { id: '1', title: 'Lenovo ThinkPad T14 AMD Ryzen 7 16GB' },
        { id: '2', title: 'Lenovo ThinkPad T14 Intel Core i5 8GB' },
        { id: '3', title: 'Lenovo ThinkPad X1 Carbon AMD' },
        { id: '4', title: 'Dell Latitude AMD Ryzen' },
      ];

      // Requires both "thinkpad" AND "ryzen"
      const res = filterListingKeywords(items, {
        requireAllTerms: ['thinkpad', 'ryzen'],
      });

      expect(res.map((i) => i.id)).toEqual(['1']);
    });

    it('folds Polish diacritics bidirectionally for case and accent insensitivity', () => {
      const items = [
        { id: '1', title: 'Głośnik Bluetooth JBL', description: 'Kupiony w Łodzi' },
        { id: '2', title: 'Glosnik bezprzewodowy Sony Kraków', description: 'Odbiór osobisty' },
        { id: '3', title: 'Słuchawki bezprzewodowe Bose', description: 'Poznań' },
      ];

      // Exclude "głośnik" using ASCII "glosnik"
      const withoutSpeakers = filterListingKeywords(items, {
        excludeTerms: ['glosnik'],
      });
      expect(withoutSpeakers.map((i) => i.id)).toEqual(['3']);

      // Exclude using accented Polish word "głośnik"
      const withoutSpeakersAccented = filterListingKeywords(items, {
        excludeTerms: ['głośnik'],
      });
      expect(withoutSpeakersAccented.map((i) => i.id)).toEqual(['3']);

      // Require "krakow" matching accented "Kraków" in title
      const inKrakow = filterListingKeywords(items, {
        requireAllTerms: ['krakow'],
      });
      expect(inKrakow.map((i) => i.id)).toEqual(['2']);
    });

    it('folds Romanian diacritics (comma-below and cedilla) correctly', () => {
      const items = [
        { id: '1', title: 'Bicicletă de munte', description: 'București Sector 1' },
        { id: '2', title: 'Trotinetă electrică', description: 'Bucureşti Sector 2' }, // cedilla variant
        { id: '3', title: 'Căști wireless', description: 'Cluj-Napoca' },
      ];

      // Exclude "bucuresti" in ASCII matches both ș and ş
      const clujOnly = filterListingKeywords(items, {
        excludeTerms: ['bucuresti'],
      });
      expect(clujOnly.map((i) => i.id)).toEqual(['3']);
    });

    it('folds Cyrillic characters to ASCII slugs', () => {
      const items = [
        { id: '1', title: 'Ноутбук Lenovo Київ', description: 'Самовивіз' },
        { id: '2', title: 'Ноутбук Dell Харків', description: 'Доставка' },
        { id: '3', title: 'Телефон Apple София', description: 'Център' },
      ];

      const kyivOnly = filterListingKeywords(items, {
        requireAllTerms: ['kiyiv'],
      });
      expect(kyivOnly.map((i) => i.id)).toEqual(['1']);

      const sofiaOnly = filterListingKeywords(items, {
        requireAllTerms: ['sofiya'],
      });
      expect(sofiaOnly.map((i) => i.id)).toEqual(['3']);
    });

    it('eliminates description keyword-stuffing spam when required terms are absent from title', () => {
      const items = [
        {
          id: '1',
          title: 'Dell Latitude 5420 i7 16GB',
          description: 'Świetny laptop biznesowy. Lepszy niż Lenovo ThinkPad T14 czy MacBook Pro!',
        },
        {
          id: '2',
          title: 'Lenovo ThinkPad T14 Gen 2 Ryzen 7',
          description: 'Sprzedam oryginalny ThinkPad w idealnym stanie.',
        },
      ];

      // "thinkpad" appears in item 1 description as spam, but ONLY in item 2 title
      const res = filterListingKeywords(items, {
        requireAllTerms: ['thinkpad'],
      });

      expect(res.map((i) => i.id)).toEqual(['2']);
    });

    it('trims leading/trailing whitespace on terms and ignores empty string terms', () => {
      const items = [
        { id: '1', title: 'ThinkPad sprawny' },
        { id: '2', title: 'ThinkPad uszkodzony' },
      ];

      const res = filterListingKeywords(items, {
        excludeTerms: ['   uszkodzony   ', '   '],
      });
      expect(res.map((i) => i.id)).toEqual(['1']);
    });

    it('safely handles missing, null, or undefined title and description', () => {
      const items = [
        { id: '1', title: undefined as unknown as string, description: undefined },
        { id: '2', title: 'Sprawny laptop', description: null as unknown as string },
        { id: '3', title: null as unknown as string, description: 'Opis uszkodzony' },
      ];

      expect(() =>
        filterListingKeywords(items, { excludeTerms: ['uszkodzony'] })
      ).not.toThrow();

      const res = filterListingKeywords(items, { excludeTerms: ['uszkodzony'] });
      // Item 3 is excluded due to description; item 1 and item 2 survive
      expect(res.map((i) => i.id)).toEqual(['1', '2']);
    });

    it('applies excludeTerms and requireAllTerms simultaneously', () => {
      const items = [
        { id: '1', title: 'Lenovo ThinkPad T14 sprawny', description: 'Gwarancja 12 mies' },
        { id: '2', title: 'Lenovo ThinkPad T14 USZKODZONY', description: 'Na części' },
        { id: '3', title: 'Lenovo IdeaPad sprawny', description: 'Gwarancja' },
        { id: '4', title: 'Dell Latitude sprawny', description: 'Brak zasilacza' },
      ];

      const res = filterListingKeywords(items, {
        requireAllTerms: ['thinkpad'],
        excludeTerms: ['uszkodzony', 'części'],
      });

      expect(res.map((i) => i.id)).toEqual(['1']);
    });

    it('uses Unicode word-boundary matching to avoid false-positive substring hits while matching valid terms and symbols', () => {
      const boxItems = [
        { id: '1', title: 'Xbox Series X 1TB' },
        { id: '2', title: 'Xbox One (box)' },
        { id: '3', title: 'Kamera Sony 4K', description: 'Bez karty' },
        { id: '4', title: 'Pamięć 8GB RAM DDR4' },
        { id: '5', title: 'iPhone 13 nieuszkodzony' },
        { id: '6', title: 'iPhone 13 uszkodzony' },
        { id: '7', title: 'ThinkPad na   części' },
        { id: '8', title: 'Książka Programowanie C++' },
        { id: '9', title: 'Kurs ABC++ podstawy' },
      ];

      expect(
        filterListingKeywords(boxItems, { excludeTerms: ['box'] }).map((i) => i.id)
      ).toEqual(['1', '3', '4', '5', '6', '7', '8', '9']);

      expect(
        filterListingKeywords(boxItems, { requireAllTerms: ['ram'] }).map((i) => i.id)
      ).toEqual(['4']);

      expect(
        filterListingKeywords(boxItems, { excludeTerms: ['uszkodzony'] }).map((i) => i.id)
      ).toEqual(['1', '2', '3', '4', '5', '7', '8', '9']);

      expect(
        filterListingKeywords(boxItems, { requireAllTerms: ['na części'] }).map((i) => i.id)
      ).toEqual(['7']);

      expect(
        filterListingKeywords(boxItems, { requireAllTerms: ['C++'] }).map((i) => i.id)
      ).toEqual(['8']);

      // Cyrillic and Devanagari word boundaries
      const nonLatinItems = [
        { id: 'c1', title: 'Ноутбук Lenovo Київ' },
        { id: 'c2', title: 'Ноутбук Київщина' },
        { id: 'd1', title: 'मारुति सुजुकी स्विफ्ट' },
        { id: 'd2', title: 'सुजुकीकार बिक्री' },
      ];

      expect(
        filterListingKeywords(nonLatinItems, { requireAllTerms: ['київ'] }).map((i) => i.id)
      ).toEqual(['c1']);

      expect(
        filterListingKeywords(nonLatinItems, { requireAllTerms: ['सुजुकी'] }).map((i) => i.id)
      ).toEqual(['d1']);
    });
  });

  describe('applyCurrencyNormalizationToListings helper', () => {
    function makeListing(id: string, amount: number | null, currency = 'PLN'): NormalizedListingSummary {
      return {
        platform: 'olx',
        id,
        title: `Item ${id}`,
        url: `https://www.olx.pl/item-${id}`,
        domain: 'olx.pl',
        price: {
          amount,
          currency,
          display: amount !== null ? `${amount} ${currency}` : 'Za darmo',
          negotiable: false,
          free: amount === null,
          exchange: false,
        },
        location: { fullLocation: 'Warszawa' },
        createdAt: '2026-10-30T10:00:00Z',
        photosCount: 1,
        isPromoted: false,
        isBusiness: false,
        deliveryAvailable: true,
      };
    }

    it('leaves listings untouched when target currency is undefined or empty', () => {
      const listings = [makeListing('1', 1000)];
      expect(applyCurrencyNormalizationToListings(listings)).toBe(listings);
      expect(applyCurrencyNormalizationToListings(listings, '')).toBe(listings);
      expect(applyCurrencyNormalizationToListings(listings, '   ')).toBe(listings);
    });

    it('sets isConverted: false when target currency matches native marketplace currency', () => {
      const listings = [makeListing('1', 1500, 'PLN')];
      const normalized = applyCurrencyNormalizationToListings(listings, 'PLN');

      expect(normalized[0]!.price.currency).toBe('PLN');
      expect(normalized[0]!.price.targetCurrency).toBe('PLN');
      expect(normalized[0]!.price.isConverted).toBe(false);
      expect(normalized[0]!.price.convertedAmount).toBe(1500);
    });

    it('converts prices to target currency and rounds up via Math.ceil', () => {
      // 1000 PLN -> EUR (rate 0.233 => 233 EUR)
      const listings = [makeListing('1', 1000, 'PLN')];
      const normalized = applyCurrencyNormalizationToListings(listings, 'EUR');

      expect(normalized[0]!.price.currency).toBe('PLN');
      expect(normalized[0]!.price.targetCurrency).toBe('EUR');
      expect(normalized[0]!.price.isConverted).toBe(true);
      expect(normalized[0]!.price.convertedAmount).toBe(233);
    });

    it('rounds up fractional converted amounts properly (Math.ceil)', () => {
      // 399 PLN -> RON (rate 1.16 = 462.84 -> Math.ceil = 463)
      const listings = [makeListing('1', 399, 'PLN')];
      const normalized = applyCurrencyNormalizationToListings(listings, 'RON');

      expect(normalized[0]!.price.targetCurrency).toBe('RON');
      expect(normalized[0]!.price.convertedAmount).toBe(463);
      expect(Number.isInteger(normalized[0]!.price.convertedAmount)).toBe(true);
    });

    it('normalizes free offers (amount: null) with convertedAmount: null', () => {
      const listings = [makeListing('1', null, 'PLN')];
      const normalized = applyCurrencyNormalizationToListings(listings, 'EUR');

      expect(normalized[0]!.price.amount).toBeNull();
      expect(normalized[0]!.price.free).toBe(true);
      expect(normalized[0]!.price.convertedAmount).toBeNull();
      expect(normalized[0]!.price.targetCurrency).toBe('EUR');
    });

    it('normalizes zero amount offers (amount: 0) to convertedAmount: 0', () => {
      const listings = [makeListing('1', 0, 'PLN')];
      const normalized = applyCurrencyNormalizationToListings(listings, 'EUR');

      expect(normalized[0]!.price.amount).toBe(0);
      expect(normalized[0]!.price.convertedAmount).toBe(0);
      expect(normalized[0]!.price.targetCurrency).toBe('EUR');
    });

    it('preserves existing convertedAmount if already calculated', () => {
      const item = makeListing('1', 500, 'PLN');
      item.price.convertedAmount = 120; // pre-computed by adapter
      item.price.convertedCurrency = 'EUR';

      const normalized = applyCurrencyNormalizationToListings([item], 'EUR');
      expect(normalized[0]!.price.convertedAmount).toBe(120);
      expect(normalized[0]!.price.targetCurrency).toBe('EUR');
      expect(normalized[0]!.price.isConverted).toBe(true);
    });

    it('invalidates and recalculates convertedAmount if pre-existing convertedCurrency differs from targetCurrency', () => {
      const item = makeListing('1', 500, 'PLN');
      item.price.convertedAmount = 125; // Stale pre-computed amount in USD
      item.price.convertedCurrency = 'USD';

      // Request target currency 'EUR' (500 PLN * 0.233 = 116.5 -> 117 EUR)
      const normalized = applyCurrencyNormalizationToListings([item], 'EUR');
      expect(normalized[0]!.price.convertedAmount).toBe(117);
      expect(normalized[0]!.price.convertedCurrency).toBe('EUR');
      expect(normalized[0]!.price.targetCurrency).toBe('EUR');
      expect(normalized[0]!.price.isConverted).toBe(true);
    });
  });

  describe('toBasicSearchResult projection helper', () => {
    it('projects normalized currency conversion fields into BasicListingSummary', () => {
      const result: NormalizedSearchResult = {
        platform: 'olx',
        domain: 'olx.pl',
        query: 'thinkpad',
        totalCount: 1,
        returnedCount: 1,
        offset: 0,
        limit: 10,
        listings: [
          {
            platform: 'olx',
            id: '101',
            title: 'ThinkPad T480',
            url: 'https://www.olx.pl/item-101',
            domain: 'olx.pl',
            price: {
              amount: 1000,
              currency: 'PLN',
              display: '1 000 zł',
              negotiable: false,
              free: false,
              exchange: false,
              convertedAmount: 233,
              targetCurrency: 'EUR',
              isConverted: true,
            },
            location: { fullLocation: 'Warszawa, Śródmieście' },
            createdAt: '2026-10-30T10:00:00Z',
            photosCount: 2,
            isPromoted: false,
            isBusiness: false,
            deliveryAvailable: true,
          },
        ],
      };

      const basic = toBasicSearchResult(result);
      expect(basic.listings).toHaveLength(1);
      const item = basic.listings[0]!;
      expect(item.id).toBe('101');
      expect(item.currency).toBe('PLN');
      expect(item.amount).toBe(1000);
      expect(item.convertedAmount).toBe(233);
      expect(item.targetCurrency).toBe('EUR');
      expect(item.isConverted).toBe(true);
    });
  });

  describe('MCP Tool Level Integration: search_listings_basic & search_listings', () => {
    let tempAuthPath: string;
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let serverContext: OlxMcpServerContext;
    let client: Client;

    beforeEach(async () => {
      tempAuthPath = path.join(
        os.tmpdir(),
        `olx-m3m4-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
      );
      mockRequester = vi.fn<HttpRequester>();

      serverContext = createOlxMcpServer({
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await serverContext.server.connect(serverTransport);

      client = new Client({ name: 'test-m3m4-client', version: '1.0.0' });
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

    it('exposes currency, exclude_terms, and require_all_terms in tool schemas', async () => {
      const toolList = await client.listTools();

      const basicTool = toolList.tools.find((t) => t.name === 'search_listings_basic');
      expect(basicTool).toBeDefined();
      const basicProps = (basicTool?.inputSchema as { properties?: Record<string, unknown> })?.properties;
      expect(basicProps?.currency).toBeDefined();
      expect(basicProps?.exclude_terms).toBeDefined();
      expect(basicProps?.require_all_terms).toBeDefined();

      const fullTool = toolList.tools.find((t) => t.name === 'search_listings');
      expect(fullTool).toBeDefined();
      const fullProps = (fullTool?.inputSchema as { properties?: Record<string, unknown> })?.properties;
      expect(fullProps?.currency).toBeDefined();
      expect(fullProps?.exclude_terms).toBeDefined();
      expect(fullProps?.require_all_terms).toBeDefined();
    });

    it('filters listings by exclude_terms in search_listings_basic', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 1, title: 'ThinkPad T14 sprawny' },
          { id: 2, title: 'ThinkPad T14 Uszkodzony' },
          { id: 3, title: 'ThinkPad T480 Uszkodzona matryca' },
          { id: 4, title: 'ThinkPad X1 Carbon' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          exclude_terms: ['uszkodzony', 'uszkodzona'],
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as BasicSearchResult;

      expect(parsed.listings).toHaveLength(2);
      expect(parsed.listings.map((l) => l.id)).toEqual(['1', '4']);
    });

    it('filters listings by exclude_terms in description when include_details is enabled', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 1, title: 'ThinkPad T14', description: 'Stan gabinetowy, idealny' },
          { id: 2, title: 'ThinkPad T480', description: 'Uwaga: uszkodzona matryca i brak ładowarki' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          include_details: true,
          exclude_terms: ['uszkodzona'],
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as NormalizedSearchResult;

      expect(parsed.listings).toHaveLength(1);
      expect(parsed.listings[0]!.id).toBe('1');
    });

    it('filters listings by require_all_terms in search_listings_basic', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 1, title: 'Lenovo ThinkPad T14 Gen 2 AMD Ryzen 7' },
          { id: 2, title: 'Lenovo ThinkPad T14 Intel Core i7' },
          { id: 3, title: 'ThinkPad X1 Carbon Intel' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          require_all_terms: ['t14', 'ryzen'],
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as BasicSearchResult;

      expect(parsed.listings).toHaveLength(1);
      expect(parsed.listings[0]!.id).toBe('1');
    });

    it('performs currency normalization in search_listings_basic', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 101, title: 'ThinkPad T480', amount: 1000, currency: 'PLN' },
          { id: 102, title: 'Oddam monitor za darmo', amount: null, currency: 'PLN' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          currency: 'EUR',
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as BasicSearchResult;

      expect(parsed.listings).toHaveLength(2);

      const item1 = parsed.listings[0]!;
      expect(item1.currency).toBe('PLN');
      expect(item1.targetCurrency).toBe('EUR');
      expect(item1.isConverted).toBe(true);
      expect(item1.convertedAmount).toBe(233);

      const item2 = parsed.listings[1]!;
      expect(item2.amount).toBeNull();
      expect(item2.convertedAmount).toBeNull();
      expect(item2.targetCurrency).toBe('EUR');
    });

    it('performs currency normalization and keyword filtering in search_listings', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 501, title: 'Dell Latitude 7490 sprawny', amount: 800, description: 'Stan bdb' },
          { id: 502, title: 'Dell Latitude 7490 USZKODZONY', amount: 200, description: 'Części' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'dell latitude',
          domain: 'olx.pl',
          currency: 'EUR',
          exclude_terms: ['uszkodzony'],
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as NormalizedSearchResult;

      expect(parsed.listings).toHaveLength(1);
      const listing = parsed.listings[0]!;
      expect(listing.id).toBe('501');
      expect(listing.price.currency).toBe('PLN');
      expect(listing.price.targetCurrency).toBe('EUR');
      expect(listing.price.isConverted).toBe(true);
      expect(listing.price.convertedAmount).toBe(187); // 800 * 0.233 = 186.4 -> Math.ceil = 187
    });

    it('filters listings by require_all_terms in search_listings eliminating description spam', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          {
            id: 701,
            title: 'Dell Latitude 7490 i7',
            amount: 800,
            description: 'Świetny laptop, nie żaden ThinkPad T14!',
          },
          {
            id: 702,
            title: 'Lenovo ThinkPad T14 sprawny',
            amount: 1500,
            description: 'Używany w biurze.',
          },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'laptop',
          domain: 'olx.pl',
          require_all_terms: ['thinkpad'],
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as NormalizedSearchResult;

      // Item 701 has 'thinkpad' only in description, so it must be filtered out
      expect(parsed.listings).toHaveLength(1);
      expect(parsed.listings[0]!.id).toBe('702');
    });

    it('combines multi-query batching with keyword exclusion and currency normalization in search_listings_basic', async () => {
      // Sub-request 1
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 1001, title: 'Monitor 27 cali 4K', amount: 1200, currency: 'PLN' },
          { id: 1002, title: 'Monitor 24 cale uszkodzony', amount: 100, currency: 'PLN' },
        ])
      );

      // Sub-request 2 (with duplicate 1001 and new item 1003)
      mockRequester.mockResolvedValueOnce(
        createMockAtlasSearchResponse([
          { id: 1001, title: 'Monitor 27 cali 4K', amount: 1200, currency: 'PLN' },
          { id: 1003, title: 'Monitor 32 cale Dell', amount: 2000, currency: 'PLN' },
        ])
      );

      const response = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['monitor 27', 'monitor dell'],
          domain: 'olx.pl',
          currency: 'EUR',
          exclude_terms: ['uszkodzony'],
        },
      });

      expect(response.isError).toBeFalsy();
      const content = response.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as BasicSearchResult;

      // Deduplication drops duplicate 1001
      // Exclude terms drops 1002
      // Items 1001 and 1003 remain
      expect(parsed.listings).toHaveLength(2);
      const ids = parsed.listings.map((l) => l.id);
      expect(ids).toEqual(['1001', '1003']);

      // Converted currency fields present
      for (const item of parsed.listings) {
        expect(item.targetCurrency).toBe('EUR');
        expect(item.isConverted).toBe(true);
        expect(typeof item.convertedAmount).toBe('number');
        expect(item.convertedAmount!).toBeGreaterThan(0);
      }
    });

    it('matches exclude_terms against raw upstream description in search_listings_basic and default search_listings while omitting description from summaries', async () => {
      const mockPayload = {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 2001,
              title: 'ThinkPad T14 Clean',
              url: 'https://www.olx.pl/d/oferta/item-2001.html',
              created_time: '2026-10-30T12:00:00+02:00',
              description: '<p>Fully working, zero issues</p>',
              photos: [],
              params: [{ key: 'price', value: { value: 1500, currency: 'PLN', label: '1500 zł' } }],
              location: { city: { name: 'Warszawa' } },
            },
            {
              id: 2002,
              title: 'ThinkPad T14 Great Deal',
              url: 'https://www.olx.pl/d/oferta/item-2002.html',
              created_time: '2026-10-30T12:00:00+02:00',
              description: '<p>Uwaga: uszkodzona płyta główna</p>',
              photos: [],
              params: [{ key: 'price', value: { value: 500, currency: 'PLN', label: '500 zł' } }],
              location: { city: { name: 'Warszawa' } },
            },
          ],
          metadata: { total_elements: 2, visible_total_count: 2 },
          links: {},
        }),
      };

      mockRequester.mockResolvedValueOnce(mockPayload);
      const basicRes = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          exclude_terms: ['uszkodzona'],
        },
      });
      expect(basicRes.isError).toBeFalsy();
      const basicParsed = JSON.parse(
        (basicRes.content as McpTextContent[])[0]!.text
      ) as BasicSearchResult;
      expect(basicParsed.listings.map((l) => l.id)).toEqual(['2001']);
      expect('description' in basicParsed.listings[0]!).toBe(false);

      mockRequester.mockResolvedValueOnce(mockPayload);
      const defaultRes = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pl',
          exclude_terms: ['uszkodzona'],
        },
      });
      expect(defaultRes.isError).toBeFalsy();
      const defaultParsed = JSON.parse(
        (defaultRes.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;
      expect(defaultParsed.listings.map((l) => l.id)).toEqual(['2001']);
      expect('description' in defaultParsed.listings[0]!).toBe(false);
    });

    it('preserves adapter totalCount and filtered_exact scope in single-domain pipeline when only exclude_terms and price bounds ran', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 3001,
              title: 'ThinkPad T480 A',
              url: 'https://www.olx.pl/d/oferta/3001.html',
              description: '<p>Good condition</p>',
              params: [{ key: 'price', value: { value: 90, currency: 'EUR', label: '90 €' } }],
            },
            {
              id: 3002,
              title: 'ThinkPad T480 B',
              url: 'https://www.olx.pl/d/oferta/3002.html',
              description: '<p>Good condition</p>',
              params: [{ key: 'price', value: { value: 91, currency: 'EUR', label: '91 €' } }],
            },
            {
              id: 3003,
              title: 'ThinkPad T480 C',
              url: 'https://www.olx.pl/d/oferta/3003.html',
              description: '<p>Good condition</p>',
              params: [{ key: 'price', value: { value: 92, currency: 'EUR', label: '92 €' } }],
            },
            {
              id: 3004,
              title: 'ThinkPad T480 D',
              url: 'https://www.olx.pl/d/oferta/3004.html',
              description: '<p>This unit is broken</p>',
              params: [{ key: 'price', value: { value: 85, currency: 'EUR', label: '85 €' } }],
            },
          ],
          metadata: { visible_total_count: 4, total_elements: 4 },
          links: {},
        }),
      });

      const res = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad',
          domain: 'olx.pt',
          currency: 'PLN',
          max_price: 400,
          exclude_terms: ['broken'],
          limit: 2,
        },
      });
      expect(res.isError).toBeFalsy();
      const parsed = JSON.parse(
        (res.content as McpTextContent[])[0]!.text
      ) as NormalizedSearchResult;

      // 3 items matched after adapter-level exclude_terms + converted price bounds, sliced to limit=2
      expect(parsed.returnedCount).toBe(2);
      expect(parsed.totalCount).toBe(3);
      expect(parsed.upstreamTotalCount).toBe(4);
      expect(parsed.totalCountScope).toBe('filtered_exact');
    });
  });
});
