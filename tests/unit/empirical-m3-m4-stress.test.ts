/**
 * @fileoverview Empirical stress tests for Milestones 3 & 4:
 * Post-Query Keyword Filtering and Unified Currency Normalization.
 *
 * Authored by: teamwork_challenger (Milestones 3 & 4 verification)
 *
 * Stress Test Dimensions:
 * 1. Diacritics folding & case permutations (Polish, Romanian, Portuguese, Cyrillic)
 * 2. Keyword exclusion and required term filtering combinations
 * 3. Cross-currency (EUR, USD, PLN, RON, UAH, etc.) and same-currency conversions
 * 4. Free, zero-amount, fractional, and boundary pricing handling
 * 5. Multi-query batching combined with keyword filtering and currency normalization
 * 6. Multi-domain searches with cross-currency conversion
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequester } from '../../src/http/client.js';
import { createOlxMcpServer, type OlxMcpServerContext } from '../../src/server.js';
import { applyCurrencyNormalizationToListings } from '../../src/tools/search.tools.js';
import type {
  BasicSearchResult,
  NormalizedMultiSearchResult,
  NormalizedPrice,
  NormalizedSearchResult,
} from '../../src/types/domain.js';
import { convertPrice, safeConvertPrice } from '../../src/utils/currency.js';
import { filterListingKeywords, foldDiacritics } from '../../src/utils/formatters.js';

interface McpTextContent {
  type: string;
  text: string;
}

function createMockAtlasPayload(
  items: Array<{
    id: number | string;
    title: string;
    description?: string;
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
        url: `https://www.olx.pl/d/oferta/item-${item.id}.html`,
        created_time: '2026-10-30T12:00:00+02:00',
        description: item.description ?? '<p>Stan idealny</p>',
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
          city: { id: 10, name: 'Warszawa' },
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

describe('Empirical Challenger: Milestones 3 & 4 Stress Harness', () => {
  describe('Dimension 1: Diacritics & Alphabet Transliteration Stress', () => {
    it('handles uppercase and lowercase Polish diacritics interchangeably in excludeTerms', () => {
      const items = [
        { id: '1', title: 'GŁOŚNIK BEZPRZEWODOWY JBL' },
        { id: '2', title: 'Głośnik Bluetooth Sony' },
        { id: '3', title: 'Słuchawki przewodowe Audio-Technica' },
        { id: '4', title: 'ŻARÓWKA SMART LED ŁÓDŹ' },
        { id: '5', title: 'Laptop ThinkPad T14' },
      ];

      // Exclude using lowercase ASCII "glosnik"
      const resAscii = filterListingKeywords(items, { excludeTerms: ['glosnik'] });
      expect(resAscii.map((i) => i.id)).toEqual(['3', '4', '5']);

      // Exclude using uppercase accented "GŁOŚNIK"
      const resUpperAccented = filterListingKeywords(items, { excludeTerms: ['GŁOŚNIK'] });
      expect(resUpperAccented.map((i) => i.id)).toEqual(['3', '4', '5']);

      // Exclude using mixed case Polish diacritics "żArÓwKa"
      const resMixed = filterListingKeywords(items, { excludeTerms: ['żArÓwKa'] });
      expect(resMixed.map((i) => i.id)).toEqual(['1', '2', '3', '5']);
    });

    it('handles Romanian diacritic variants (comma-below vs cedilla, upper vs lower)', () => {
      const items = [
        { id: '1', title: 'București Sector 1 Apartament' }, // comma-below ș
        { id: '2', title: 'BUCUREŞTI SECTOR 2 BIROU' }, // cedilla ş, uppercase
        { id: '3', title: 'Cluj-Napoca Apartament Central' },
        { id: '4', title: 'Timișoara Casă Nouă' },
      ];

      // Exclude "bucuresti" in plain ASCII drops both comma-below and cedilla
      const res = filterListingKeywords(items, { excludeTerms: ['bucuresti'] });
      expect(res.map((i) => i.id)).toEqual(['3', '4']);

      // Require "timisoara" in plain ASCII matches accented Timișoara
      const timis = filterListingKeywords(items, { requireAllTerms: ['timisoara'] });
      expect(timis.map((i) => i.id)).toEqual(['4']);
    });

    it('handles Cyrillic (Ukrainian/Russian/Bulgarian) queries and diacritic transliterations', () => {
      const items = [
        { id: '1', title: 'Ноутбук Lenovo ThinkPad Київ', description: 'Печерський район' },
        { id: '2', title: 'НОУТБУК DELL LATITUDE ХАРКІВ', description: 'ЦЕНТР' },
        { id: '3', title: 'Компютър Asus ROG София', description: 'Център' },
      ];

      // Fold verification directly (character-by-character transliteration)
      expect(foldDiacritics('КИЇВ')).toBe('kiyiv');
      expect(foldDiacritics('ХАРКІВ')).toBe('kharkiv');
      expect(foldDiacritics('София')).toBe('sofiya');

      // Filter with Cyrillic term
      const kyivItems = filterListingKeywords(items, { requireAllTerms: ['київ'] });
      expect(kyivItems.map((i) => i.id)).toEqual(['1']);

      // Filter with ASCII slug
      const kharkovItems = filterListingKeywords(items, { requireAllTerms: ['kharkiv'] });
      expect(kharkovItems.map((i) => i.id)).toEqual(['2']);
    });

    it('handles adversarial whitespace, symbols, empty strings, and nullish fields', () => {
      const items = [
        { id: '1', title: '  ThinkPad   T14   ', description: '   Stan bdb   ' },
        { id: '2', title: undefined as unknown as string, description: undefined },
        { id: '3', title: null as unknown as string, description: null as unknown as string },
      ];

      // Empty or whitespace-only filter options must not throw and not filter out items
      const resEmpty = filterListingKeywords(items, {
        excludeTerms: ['   ', ''],
        requireAllTerms: ['', '   '],
      });
      expect(resEmpty).toHaveLength(3);

      // Filtering with padded terms
      const resPadded = filterListingKeywords(items, {
        excludeTerms: ['   t14   '],
      });
      expect(resPadded.map((i) => i.id)).toEqual(['2', '3']);
    });
  });

  describe('Dimension 2: Currency Normalization Across Currency Pairs', () => {
    it('correctly handles same-currency conversions for all supported currencies', () => {
      const currencies = ['PLN', 'EUR', 'RON', 'BGN', 'UAH', 'USD', 'GBP'] as const;
      for (const curr of currencies) {
        expect(convertPrice(100, curr, curr)).toBe(100);
        expect(safeConvertPrice(500, curr, curr)).toBe(500);
      }
    });

    it('performs cross-currency conversions with Math.ceil rounding', () => {
      // 1 PLN = 0.233 EUR -> 1000 PLN = 233 EUR
      expect(convertPrice(1000, 'PLN', 'EUR')).toBe(233);

      // 100 EUR -> PLN: 100 / 0.233 = 429.1845... -> Math.ceil = 430 PLN
      expect(convertPrice(100, 'EUR', 'PLN')).toBe(430);

      // 1000 PLN -> USD (rate 0.25): 250 USD
      expect(convertPrice(1000, 'PLN', 'USD')).toBe(250);

      // 100 USD -> PLN: 100 / 0.25 = 400 PLN
      expect(convertPrice(100, 'USD', 'PLN')).toBe(400);

      // 1000 PLN -> RON (rate 1.16): 1160 RON
      expect(convertPrice(1000, 'PLN', 'RON')).toBe(1160);

      // 1000 RON -> PLN: 1000 / 1.16 = 862.068... -> Math.ceil = 863 PLN
      expect(convertPrice(1000, 'RON', 'PLN')).toBe(863);

      // 100 PLN -> UAH (rate 10.35): 1035 UAH
      expect(convertPrice(100, 'PLN', 'UAH')).toBe(1035);

      // 1000 UAH -> PLN: 1000 / 10.35 = 96.618... -> Math.ceil = 97 PLN
      expect(convertPrice(1000, 'UAH', 'PLN')).toBe(97);

      // Cross-market: EUR -> RON (via PLN)
      // 100 EUR -> 100 / 0.233 * 1.16 = 497.854... -> Math.ceil = 498 RON
      expect(convertPrice(100, 'EUR', 'RON')).toBe(498);

      // Cross-market: USD -> UAH (via PLN)
      // 100 USD -> 100 / 0.25 * 10.35 = 4140 UAH
      expect(convertPrice(100, 'USD', 'UAH')).toBe(4140);
    });

    it('handles zero, null, negative, and invalid currency amounts safely', () => {
      // safeConvertPrice edge cases
      expect(safeConvertPrice(0, 'PLN', 'EUR')).toBe(0);
      expect(safeConvertPrice(null, 'PLN', 'EUR')).toBeNull();
      expect(safeConvertPrice(-100, 'PLN', 'EUR')).toBeNull();
      expect(safeConvertPrice(Number.NaN, 'PLN', 'EUR')).toBeNull();
      expect(safeConvertPrice(Number.POSITIVE_INFINITY, 'PLN', 'EUR')).toBeNull();
      expect(safeConvertPrice(100, 'UNKNOWN_CURRENCY', 'PLN')).toBeNull();
      expect(safeConvertPrice(100, 'PLN', 'UNKNOWN_CURRENCY')).toBeNull();
    });

    it('normalizes listing prices in applyCurrencyNormalizationToListings', () => {
      const listings: Array<{ id: string; price: NormalizedPrice }> = [
        {
          id: '1',
          price: {
            amount: 1000,
            currency: 'PLN',
            display: '1000 zł',
            negotiable: false,
            free: false,
            exchange: false,
            previousAmount: null,
          },
        },
        {
          id: '2',
          price: {
            amount: null,
            currency: 'PLN',
            display: 'Za darmo',
            negotiable: false,
            free: true,
            exchange: false,
            previousAmount: null,
          },
        },
        {
          id: '3',
          price: {
            amount: 0,
            currency: 'PLN',
            display: '0 zł',
            negotiable: false,
            free: false,
            exchange: false,
            previousAmount: null,
          },
        },
      ];

      // Convert to EUR
      const normalizedEUR = applyCurrencyNormalizationToListings(listings, 'EUR');
      expect(normalizedEUR[0]!.price.convertedAmount).toBe(233);
      expect(normalizedEUR[0]!.price.targetCurrency).toBe('EUR');
      expect(normalizedEUR[0]!.price.isConverted).toBe(true);

      expect(normalizedEUR[1]!.price.convertedAmount).toBeNull();
      expect(normalizedEUR[1]!.price.targetCurrency).toBe('EUR');

      expect(normalizedEUR[2]!.price.convertedAmount).toBe(0);
      expect(normalizedEUR[2]!.price.targetCurrency).toBe('EUR');

      // Convert to PLN (same currency)
      const normalizedPLN = applyCurrencyNormalizationToListings(listings, 'PLN');
      expect(normalizedPLN[0]!.price.convertedAmount).toBe(1000);
      expect(normalizedPLN[0]!.price.targetCurrency).toBe('PLN');
      expect(normalizedPLN[0]!.price.isConverted).toBe(false);
    });
  });

  describe('Dimension 3: Multi-Query with Keyword Filtering & Currency Normalization', () => {
    let tempAuthPath: string;
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let serverContext: OlxMcpServerContext;
    let client: Client;

    beforeEach(async () => {
      tempAuthPath = path.join(
        os.tmpdir(),
        `olx-m3m4-stress-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
      );
      mockRequester = vi.fn<HttpRequester>();

      serverContext = createOlxMcpServer({
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await serverContext.server.connect(serverTransport);

      client = new Client({ name: 'test-stress-client', version: '1.0.0' });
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

    it('empirically verifies multi-query + exclude_terms + require_all_terms + currency conversion in search_listings_basic', async () => {
      // Sub-request 1 (thinkpad t14): 3 items
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 101, title: 'Lenovo ThinkPad T14 Gen 2 AMD 16GB', amount: 1500, currency: 'PLN' },
          { id: 102, title: 'ThinkPad T14 USZKODZONY EKRAN', amount: 300, currency: 'PLN' },
          { id: 103, title: 'ThinkPad T14 sprawny 8GB', amount: 1200, currency: 'PLN' },
        ])
      );

      // Sub-request 2 (thinkpad p14s): 2 items (101 is duplicate, 104 is new)
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 101, title: 'Lenovo ThinkPad T14 Gen 2 AMD 16GB', amount: 1500, currency: 'PLN' },
          { id: 104, title: 'Lenovo ThinkPad P14s 16GB SSD', amount: 2000, currency: 'PLN' },
        ])
      );

      const res = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['thinkpad t14', 'thinkpad p14s'],
          domain: 'olx.pl',
          currency: 'EUR',
          exclude_terms: ['uszkodzony'],
          require_all_terms: ['16gb'],
          limit: 10,
        },
      });

      expect(res.isError).toBeFalsy();
      const content = res.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as BasicSearchResult;

      // Analysis:
      // Item 101: ThinkPad T14 AMD 16GB -> kept (has 16gb, not uszkodzony)
      // Item 102: USZKODZONY -> excluded by exclude_terms
      // Item 103: ThinkPad T14 8GB -> excluded by require_all_terms (missing 16gb)
      // Item 104: ThinkPad P14s 16GB -> kept (has 16gb, not uszkodzony)
      // Duplicate 101 in sub-request 2 -> deduplicated
      expect(parsed.listings).toHaveLength(2);
      expect(parsed.listings.map((l) => l.id)).toEqual(['101', '104']);

      // Price verification:
      // 1500 PLN -> EUR (rate 0.233) = 349.5 -> Math.ceil = 350 EUR
      expect(parsed.listings[0]!.amount).toBe(1500);
      expect(parsed.listings[0]!.currency).toBe('PLN');
      expect(parsed.listings[0]!.convertedAmount).toBe(350);
      expect(parsed.listings[0]!.targetCurrency).toBe('EUR');
      expect(parsed.listings[0]!.isConverted).toBe(true);

      // 2000 PLN -> EUR (rate 0.233) = 466 EUR
      expect(parsed.listings[1]!.amount).toBe(2000);
      expect(parsed.listings[1]!.currency).toBe('PLN');
      expect(parsed.listings[1]!.convertedAmount).toBe(466);
      expect(parsed.listings[1]!.targetCurrency).toBe('EUR');
      expect(parsed.listings[1]!.isConverted).toBe(true);
    });

    it('empirically verifies multi-query + exclude_terms + currency conversion in search_listings', async () => {
      // Sub-request 1
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 201, title: 'Dysk 4TB WD Red Plus', description: 'Nowy w folii', amount: 350, currency: 'PLN' },
          { id: 202, title: 'Dysk 4TB Uszkodzony', description: 'Stuka głowica', amount: 50, currency: 'PLN' },
        ])
      );

      // Sub-request 2
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 203, title: 'Dysk 4TB Seagate IronWolf', description: '100% sprawny', amount: 380, currency: 'PLN' },
        ])
      );

      const res = await client.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['wd red 4tb', 'ironwolf 4tb'],
          domain: 'olx.pl',
          currency: 'USD',
          exclude_terms: ['uszkodzony'],
          limit: 10,
        },
      });

      expect(res.isError).toBeFalsy();
      const content = res.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as NormalizedSearchResult;

      // Item 202 excluded
      expect(parsed.listings).toHaveLength(2);
      expect(parsed.listings.map((l) => l.id)).toEqual(['201', '203']);

      // 350 PLN -> USD (rate 0.25) = 87.5 -> Math.ceil = 88 USD
      expect(parsed.listings[0]!.price.convertedAmount).toBe(88);
      expect(parsed.listings[0]!.price.targetCurrency).toBe('USD');
      expect(parsed.listings[0]!.price.isConverted).toBe(true);

      // 380 PLN -> USD (rate 0.25) = 95 USD
      expect(parsed.listings[1]!.price.convertedAmount).toBe(95);
      expect(parsed.listings[1]!.price.targetCurrency).toBe('USD');
      expect(parsed.listings[1]!.price.isConverted).toBe(true);
    });

    it('empirically verifies multi-domain search with cross-currency normalization and keyword filtering', async () => {
      // Mock for olx.pl
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 301, title: 'ThinkPad T14 Poland', amount: 1000, currency: 'PLN' },
          { id: 302, title: 'ThinkPad T14 Broken Poland', amount: 200, currency: 'PLN' },
        ])
      );
      // Mock for olx.ro
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 303, title: 'ThinkPad T14 Romania', amount: 1160, currency: 'RON' },
        ])
      );

      const res = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: 'thinkpad t14',
          domains: ['olx.pl', 'olx.ro'],
          currency: 'EUR',
          exclude_terms: ['broken'],
        },
      });

      expect(res.isError).toBeFalsy();
      const content = res.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as NormalizedMultiSearchResult;

      // Item 302 excluded
      expect(parsed.listings).toHaveLength(2);
      expect(parsed.listings.map((l) => l.id)).toEqual(['301', '303']);

      // 1000 PLN -> EUR (rate 0.233) = 233 EUR
      expect(parsed.listings[0]!.price.convertedAmount).toBe(233);
      expect(parsed.listings[0]!.price.targetCurrency).toBe('EUR');
      expect(parsed.listings[0]!.price.isConverted).toBe(true);

      // 1160 RON -> EUR (1160 / 1.16 * 0.233 = 233 EUR)
      expect(parsed.listings[1]!.price.convertedAmount).toBe(233);
      expect(parsed.listings[1]!.price.targetCurrency).toBe('EUR');
      expect(parsed.listings[1]!.price.isConverted).toBe(true);
    });

    it('empirically verifies free and zero-amount listings in MCP tool responses', async () => {
      mockRequester.mockResolvedValueOnce(
        createMockAtlasPayload([
          { id: 401, title: 'Oddam za darmo laptop', amount: null, currency: 'PLN' },
          { id: 402, title: 'Kabel 0 zł', amount: 0, currency: 'PLN' },
        ])
      );

      const res = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'laptop',
          domain: 'olx.pl',
          currency: 'EUR',
        },
      });

      expect(res.isError).toBeFalsy();
      const content = res.content as McpTextContent[];
      const parsed = JSON.parse(content[0]!.text) as BasicSearchResult;

      expect(parsed.listings).toHaveLength(2);

      // Free item
      expect(parsed.listings[0]!.amount).toBeNull();
      expect(parsed.listings[0]!.convertedAmount).toBeNull();
      expect(parsed.listings[0]!.targetCurrency).toBe('EUR');

      // 0 amount item
      expect(parsed.listings[1]!.amount).toBe(0);
      expect(parsed.listings[1]!.convertedAmount).toBe(0);
      expect(parsed.listings[1]!.targetCurrency).toBe('EUR');
    });

    it('folds Portuguese diacritics in keyword filtering', () => {
      const items = [
        { id: '1', title: 'Portátil Asus Não Funciona', description: 'Para peças' },
        { id: '2', title: 'Computador Portátil Excelente', description: 'Como novo' },
      ];

      // Exclude using ASCII "nao funciona" drops item 1 with "Não Funciona"
      const res = filterListingKeywords(items, { excludeTerms: ['nao funciona'] });
      expect(res.map((i) => i.id)).toEqual(['2']);

      // Require using ASCII "portatil" matches "Portátil"
      const resReq = filterListingKeywords(items, { requireAllTerms: ['portatil'] });
      expect(resReq.map((i) => i.id)).toEqual(['1', '2']);
    });
  });
});

