import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../../src/adapters/base.js';
import {
  getDomainConfig,
  isMultiDomainSelector,
  resolveSingleDomain,
  resolveTargetDomains,
  SUPPORTED_DOMAINS,
} from '../../src/config/domains.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxError, OlxGeoBlockError } from '../../src/http/errors.js';
import { createOlxMcpServer } from '../../src/server.js';
import type { ToolImageContent, ToolTextContent } from '../../src/tools/response.js';
import type {
  NormalizedListingDetails,
  NormalizedMultiSearchResult,
} from '../../src/types/domain.js';
import {
  foldDiacritics,
  matchesTitleTokens,
  normalizeSlug,
} from '../../src/utils/formatters.js';
import {
  convertPrice,
  convertPriceExact,
  convertPriceFilter,
  convertPriceFloor,
  filterListingsByConvertedPrice,
  isSupportedCurrency,
  normalizeCurrencyCode,
  safeConvertPrice,
  SUPPORTED_CURRENCIES,
} from '../../src/utils/currency.js';

describe('Multi-Region Search, Currency Conversion & Image Content Blocks', () => {
  describe('Currency Conversion Utilities (src/utils/currency.ts)', () => {
    it('supports all 9 OLX marketplace currencies and major reference currencies', () => {
      const expected = [
        'PLN',
        'EUR',
        'RON',
        'BGN',
        'UAH',
        'KZT',
        'UZS',
        'INR',
        'IDR',
        'USD',
        'GBP',
        'CHF',
        'CZK',
      ];
      for (const code of expected) {
        expect(SUPPORTED_CURRENCIES).toContain(code);
        expect(isSupportedCurrency(code)).toBe(true);
        expect(isSupportedCurrency(code.toLowerCase())).toBe(true);
        expect(normalizeCurrencyCode(`  ${code.toLowerCase()} `)).toBe(code);
      }
      expect(isSupportedCurrency('XYZ')).toBe(false);
      expect(() => normalizeCurrencyCode('XYZ')).toThrow(OlxError);
    });

    it('applies price directly without modification when fromCurrency matches toCurrency', () => {
      expect(convertPrice(400, 'PLN', 'PLN')).toBe(400);
      expect(convertPrice(400, 'pln', 'PLN')).toBe(400);
      expect(convertPrice(125.5, 'EUR', 'EUR')).toBe(125.5);
      expect(convertPrice(0, 'PLN', 'PLN')).toBe(0);
    });

    it('converts price to target currency and rounds UP to full integer value (Math.ceil)', () => {
      // 400 PLN -> EUR (400 * 0.233 = 93.2 -> Math.ceil = 94)
      expect(convertPrice(400, 'PLN', 'EUR')).toBe(94);
      // 399 PLN -> RON (399 * 1.16 = 462.84 -> Math.ceil = 463)
      expect(convertPrice(399, 'PLN', 'RON')).toBe(463);
      // 400 PLN -> RON (400 * 1.16 = 464 -> exact integer 464)
      expect(convertPrice(400, 'PLN', 'RON')).toBe(464);
      // 399 PLN -> BGN (399 * 0.455 = 181.545 -> Math.ceil = 182)
      expect(convertPrice(399, 'PLN', 'BGN')).toBe(182);
      // 400 PLN -> UAH (400 * 10.35 = 4140)
      expect(convertPrice(400, 'PLN', 'UAH')).toBe(4140);
      // 400 PLN -> KZT (400 * 122.5 = 49000)
      expect(convertPrice(400, 'PLN', 'KZT')).toBe(49000);
      // 400 PLN -> UZS (400 * 3200 = 1280000)
      expect(convertPrice(400, 'PLN', 'UZS')).toBe(1280000);
      // 400 PLN -> INR (400 * 21.3 = 8520)
      expect(convertPrice(400, 'PLN', 'INR')).toBe(8520);
      // 400 PLN -> IDR (400 * 4000 = 1600000)
      expect(convertPrice(400, 'PLN', 'IDR')).toBe(1600000);
      // Reverse: 100 EUR -> PLN (100 / 0.233 = 429.1845... -> Math.ceil = 430)
      expect(convertPrice(100, 'EUR', 'PLN')).toBe(430);
      // Zero in any currency converts to 0
      expect(convertPrice(0, 'PLN', 'EUR')).toBe(0);
    });

    it('supports custom exchange rate overrides, OLX_EXCHANGE_RATES_JSON runtime overrides, and validates invalid inputs', () => {
      expect(convertPrice(100, 'PLN', 'EUR', { EUR: 0.251 })).toBe(26);
      expect(convertPrice(0.001, 'IDR', 'EUR')).toBe(1);
      expect(() => convertPrice(-10, 'PLN', 'EUR')).toThrow(OlxError);
      expect(() => convertPrice(Number.NaN, 'PLN', 'EUR')).toThrow(OlxError);
      expect(() => convertPrice(Number.POSITIVE_INFINITY, 'PLN', 'EUR')).toThrow(OlxError);
      expect(() => convertPrice(100, 'PLN', 'EUR', { EUR: 0 })).toThrow(OlxError);
      expect(() => convertPrice(100, 'PLN', 'EUR', { EUR: -1 })).toThrow(OlxError);

      const prevEnv = process.env.OLX_EXCHANGE_RATES_JSON;
      try {
        // 1. Valid runtime override via OLX_EXCHANGE_RATES_JSON (case-insensitive keys)
        process.env.OLX_EXCHANGE_RATES_JSON = JSON.stringify({ eur: 0.25, RON: 1.25 });
        expect(convertPrice(400, 'PLN', 'EUR')).toBe(100);
        expect(convertPrice(400, 'PLN', 'RON')).toBe(500);

        // 2. Malformed JSON falls back to DEFAULT_EXCHANGE_RATES_FROM_PLN
        process.env.OLX_EXCHANGE_RATES_JSON = '{malformed json';
        expect(convertPrice(400, 'PLN', 'EUR')).toBe(94);

        // 3. Zero, negative, NaN, or non-numeric entries in OLX_EXCHANGE_RATES_JSON fall back to defaults
        process.env.OLX_EXCHANGE_RATES_JSON = JSON.stringify({
          EUR: 0,
          RON: -5,
          BGN: 'invalid',
          UAH: null,
          KZT: 150,
        });
        expect(convertPrice(400, 'PLN', 'EUR')).toBe(94);
        expect(convertPrice(400, 'PLN', 'RON')).toBe(464);
        expect(convertPrice(400, 'PLN', 'KZT')).toBe(60000);
      } finally {
        if (prevEnv === undefined) {
          delete process.env.OLX_EXCHANGE_RATES_JSON;
        } else {
          process.env.OLX_EXCHANGE_RATES_JSON = prevEnv;
        }
      }
    });

    it('computes convertPriceFilter metadata, rejects minPrice > maxPrice, and handles safeConvertPrice edge cases', () => {
      expect(convertPriceFilter(undefined, undefined, undefined, 'PLN')).toBeUndefined();
      expect(() => convertPriceFilter(500, 400, 'PLN', 'EUR')).toThrow(OlxError);
      expect(() => convertPriceFilter(-1, 400, 'PLN', 'EUR')).toThrow(OlxError);
      expect(() => convertPriceFilter(100, -5, 'PLN', 'EUR')).toThrow(OlxError);

      const sameCurrency = convertPriceFilter(100, 400, 'PLN', 'PLN');
      expect(sameCurrency).toEqual({
        originalMinPrice: 100,
        originalMaxPrice: 400,
        originalCurrency: 'PLN',
        effectiveMinPrice: 100,
        effectiveMaxPrice: 400,
        targetCurrency: 'PLN',
        isConverted: false,
      });

      const converted = convertPriceFilter(100, 400, 'PLN', 'EUR');
      expect(converted).toEqual({
        originalMinPrice: 100,
        originalMaxPrice: 400,
        originalCurrency: 'PLN',
        effectiveMinPrice: 23, // 100 * 0.233 = 23.3 -> floor 23
        effectiveMaxPrice: 94, // 400 * 0.233 = 93.2 -> ceil 94
        targetCurrency: 'EUR',
        isConverted: true,
      });

      expect(safeConvertPrice(null, 'EUR', 'PLN')).toBeNull();
      expect(safeConvertPrice(-5, 'EUR', 'PLN')).toBeNull();
      expect(safeConvertPrice(100, 'UNKNOWN_CURRENCY', 'PLN')).toBeNull();
      expect(safeConvertPrice(100, 'EUR', 'PLN')).toBe(430);
    });

    it('floor-rounds lower bounds via convertPriceFloor and widens tight equal min/max cross-currency ranges', () => {
      expect(convertPriceFloor(0, 'PLN', 'EUR')).toBe(0);
      expect(convertPriceFloor(100, 'PLN', 'PLN')).toBe(100);
      expect(convertPriceFloor(100, 'PLN', 'EUR')).toBe(23); // 23.3 -> 23
      expect(convertPriceFloor(100, 'EUR', 'PLN')).toBe(429); // 429.1845... -> 429
      expect(convertPriceFloor(0.1, 'EUR', 'PLN')).toBe(0); // 0.429 -> 0
      expect(convertPriceFloor(100, 'EUR', 'PLN', { EUR: 0.25 })).toBe(400);
      expect(() => convertPriceFloor(-5, 'EUR', 'PLN')).toThrow(OlxError);

      // Tight equal bounds: 100..100 EUR in PLN -> effective [429, 430]
      const tightFilter = convertPriceFilter(100, 100, 'EUR', 'PLN');
      expect(tightFilter).toEqual({
        originalMinPrice: 100,
        originalMaxPrice: 100,
        originalCurrency: 'EUR',
        effectiveMinPrice: 429,
        effectiveMaxPrice: 430,
        targetCurrency: 'PLN',
        isConverted: true,
      });

      // Exact rate override (1 EUR = 4 PLN) yields exact [400, 400]
      const exactFilter = convertPriceFilter(100, 100, 'EUR', 'PLN', { EUR: 0.25 });
      expect(exactFilter?.effectiveMinPrice).toBe(400);
      expect(exactFilter?.effectiveMaxPrice).toBe(400);
    });

    it('computes exact unrounded conversion via convertPriceExact and post-filters foreign-currency bounds via filterListingsByConvertedPrice', () => {
      expect(convertPriceExact(400, 'PLN', 'EUR')).toBe(93.2);
      expect(convertPriceExact(94, 'EUR', 'PLN')).toBeCloseTo(403.433476395, 6);
      expect(convertPriceExact(400, 'PLN', 'PLN')).toBe(400);
      expect(convertPriceExact(0, 'PLN', 'EUR')).toBe(0);

      const filter = convertPriceFilter(undefined, 400, 'PLN', 'EUR');
      expect(filter?.effectiveMaxPrice).toBe(94);

      const candidates = [
        { id: 'keep-93', price: { amount: 93, currency: 'EUR' } },
        { id: 'drop-94', price: { amount: 94, currency: 'EUR' } },
        { id: 'keep-free', price: { amount: null, currency: 'EUR' } },
        { id: 'keep-unknown-ccy', price: { amount: 500, currency: 'XYZ' } },
      ];

      const filtered = filterListingsByConvertedPrice(candidates, filter);
      expect(filtered.map((item) => item.id)).toEqual(['keep-93', 'keep-free', 'keep-unknown-ccy']);

      // Same-currency filter is a no-op
      const sameCurrencyFilter = convertPriceFilter(undefined, 400, 'PLN', 'PLN');
      expect(filterListingsByConvertedPrice(candidates, sameCurrencyFilter)).toBe(candidates);
    });
  });

  describe('Multi-Country & Region Resolution (src/config/domains.ts)', () => {
    it('resolves single domains from domain names, ISO country codes, and country names', () => {
      expect(resolveSingleDomain('olx.pl')).toBe('olx.pl');
      expect(resolveSingleDomain('PL')).toBe('olx.pl');
      expect(resolveSingleDomain('Poland')).toBe('olx.pl');
      expect(resolveSingleDomain('Polska')).toBe('olx.pl');
      expect(resolveSingleDomain('PT')).toBe('olx.pt');
      expect(resolveSingleDomain('Portugal')).toBe('olx.pt');
      expect(resolveSingleDomain('RO')).toBe('olx.ro');
      expect(resolveSingleDomain('Romania')).toBe('olx.ro');
      expect(resolveSingleDomain('BG')).toBe('olx.bg');
      expect(resolveSingleDomain('Bulgaria')).toBe('olx.bg');
      expect(getDomainConfig('olx.bg').currency).toBe('EUR');
      expect(resolveSingleDomain('UA')).toBe('olx.ua');
      expect(resolveSingleDomain('Ukraine')).toBe('olx.ua');
      expect(resolveSingleDomain('KZ')).toBe('olx.kz');
      expect(resolveSingleDomain('Kazakhstan')).toBe('olx.kz');
      expect(resolveSingleDomain('UZ')).toBe('olx.uz');
      expect(resolveSingleDomain('Uzbekistan')).toBe('olx.uz');
      expect(resolveSingleDomain('IN')).toBe('olx.in');
      expect(resolveSingleDomain('India')).toBe('olx.in');
      expect(resolveSingleDomain('ID')).toBe('olx.co.id');
      expect(resolveSingleDomain('Indonesia')).toBe('olx.co.id');
      expect(() => resolveSingleDomain('Germany')).toThrow(OlxError);
    });

    it('resolves group selectors (all, europe, atlas, cis, asia) and mixed country lists', () => {
      expect(resolveTargetDomains('all')).toEqual([...SUPPORTED_DOMAINS]);
      expect(resolveTargetDomains('*')).toEqual([...SUPPORTED_DOMAINS]);
      expect(resolveTargetDomains('europe')).toEqual([
        'olx.pl',
        'olx.pt',
        'olx.ro',
        'olx.bg',
        'olx.ua',
      ]);
      expect(resolveTargetDomains('asia')).toEqual(['olx.in', 'olx.co.id']);
      expect(resolveTargetDomains('cis')).toEqual(['olx.ua', 'olx.kz', 'olx.uz']);
      expect(resolveTargetDomains(['PL', 'Romania', 'olx.pt', 'Poland'])).toEqual([
        'olx.pl',
        'olx.ro',
        'olx.pt',
      ]);
      expect(resolveTargetDomains('olx.pl, PT, ukraine')).toEqual([
        'olx.pl',
        'olx.pt',
        'olx.ua',
      ]);
    });

    it('detects multi-domain selectors accurately and throws OlxError on empty/invalid inputs', () => {
      expect(isMultiDomainSelector('olx.pl', undefined)).toBe(false);
      expect(isMultiDomainSelector('Poland', undefined)).toBe(false);
      expect(isMultiDomainSelector('all', undefined)).toBe(true);
      expect(isMultiDomainSelector('europe', undefined)).toBe(true);
      expect(isMultiDomainSelector('olx.pl,olx.ro', undefined)).toBe(true);
      expect(isMultiDomainSelector('olx.pl', ['olx.pl', 'olx.ro'])).toBe(true);

      expect(() => resolveTargetDomains([])).toThrow(OlxError);
      expect(() => resolveTargetDomains('   ')).toThrow(OlxError);
      expect(() => resolveTargetDomains(['olx.pl', 'olx.de'])).toThrow(OlxError);
    });

    it('transliterates Kazakh Cyrillic extensions in foldDiacritics, normalizeSlug, and matchesTitleTokens', () => {
      expect(foldDiacritics('ӘҒҚҢӨҰҮҺ әғқңөұүһ')).toBe('agknouuh agknouuh');
      expect(normalizeSlug('Қарағанды')).toBe('karagandy');
      expect(normalizeSlug('Өскемен')).toBe('oskemen');
      expect(normalizeSlug('Шымкент Ғарыш Ұя')).toBe('shymkent-garysh-uya');
      expect(normalizeSlug('Үй Һәм Әлем')).toBe('uy-ham-alem');
      expect(matchesTitleTokens('Қазақстан Ноутбук', 'kazakstan noutbuk')).toBe(true);
    });

    it('strips Uzbek apostrophe variants in normalizeSlug, resolveSingleDomain, and resolveTargetDomains', () => {
      expect(normalizeSlug("Farg'ona")).toBe('fargona');
      expect(normalizeSlug('Qoʻqon')).toBe('qoqon');
      expect(normalizeSlug('Oʼzbekiston')).toBe('ozbekiston');
      expect(normalizeSlug('O‘zbekiston')).toBe('ozbekiston');
      expect(normalizeSlug('O’zbekiston')).toBe('ozbekiston');
      expect(normalizeSlug('O`zbekiston')).toBe('ozbekiston');

      const variants = [
        "O'zbekiston",
        'Oʻzbekiston',
        'Oʼzbekiston',
        'O‘zbekiston',
        'O’zbekiston',
        'O`zbekiston',
      ];
      for (const variant of variants) {
        expect(resolveSingleDomain(variant)).toBe('olx.uz');
        expect(resolveTargetDomains([variant, 'PL'])).toEqual(['olx.uz', 'olx.pl']);
      }
    });
  });

  describe('AdapterRegistry.searchMultiRegion & Deep Inspection', () => {
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let httpClient: OlxHttpClient;
    let registry: AdapterRegistry;

    beforeEach(() => {
      mockRequester = vi.fn<HttpRequester>();
      httpClient = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
      });
      registry = new AdapterRegistry(httpClient);
    });

    it('searches across multiple countries with maxPrice in PLN applied directly in PL and converted (Math.ceil) in others', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olx.pl')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 101,
                  title: 'Seagate IronWolf 4TB HDD NAS',
                  url: 'https://www.olx.pl/d/oferta/hdd-4tb-ID101.html',
                  created_time: '2026-10-29T10:00:00Z',
                  description: '<p>Przebieg 12000h, SMART 100% OK.</p>',
                  photos: [{ link: 'https://img.olx.pl/photo1-{width}x{height}.jpg' }],
                  params: [
                    {
                      key: 'price',
                      name: 'Cena',
                      type: 'price',
                      value: { value: 350, currency: 'PLN', label: '350 zł' },
                    },
                  ],
                },
              ],
              metadata: { total_elements: 1 },
            }),
          };
        }
        if (url.includes('olx.pt')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 202,
                  title: 'WD Red Plus 4TB HDD',
                  url: 'https://www.olx.pt/d/anuncio/wd-red-4tb-ID202.html',
                  created_time: '2026-10-29T12:00:00Z',
                  description: '<p>Apenas 8000 horas de uso.</p>',
                  photos: [{ link: 'https://img.olx.pt/photo2-{width}x{height}.jpg' }],
                  params: [
                    {
                      key: 'price',
                      name: 'Preço',
                      type: 'price',
                      value: { value: 70, currency: 'EUR', label: '70 €' },
                    },
                  ],
                },
              ],
              metadata: { total_elements: 1 },
            }),
          };
        }
        if (url.includes('olx.in')) {
          throw new OlxGeoBlockError('olx.in', url);
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
        };
      });

      const multiResult = await registry.searchMultiRegion({
        domains: ['olx.pl', 'olx.pt', 'olx.ro', 'olx.in'],
        query: '4TB HDD',
        maxPrice: 400,
        currency: 'PLN',
        includeDetails: true,
        sortBy: 'price_asc',
      });

      expect(multiResult.domains).toEqual(['olx.pl', 'olx.pt', 'olx.ro', 'olx.in']);
      expect(multiResult.succeededDomains).toEqual(['olx.pl', 'olx.pt', 'olx.ro']);
      expect(multiResult.failedDomains).toHaveLength(1);
      expect(multiResult.failedDomains[0]?.domain).toBe('olx.in');
      expect(multiResult.failedDomains[0]?.code).toBe('OLX_GEO_BLOCKED');
      expect(multiResult.errorsByDomain['olx.in']?.code).toBe('OLX_GEO_BLOCKED');

      // Check priceFilter per country
      expect(multiResult.resultsByDomain['olx.pl']?.priceFilter).toEqual({
        originalMaxPrice: 400,
        originalCurrency: 'PLN',
        effectiveMaxPrice: 400,
        targetCurrency: 'PLN',
        isConverted: false,
      });
      expect(multiResult.resultsByDomain['olx.pt']?.priceFilter).toEqual({
        originalMaxPrice: 400,
        originalCurrency: 'PLN',
        effectiveMaxPrice: 94, // 400 * 0.233 = 93.2 -> Math.ceil = 94 EUR
        targetCurrency: 'EUR',
        isConverted: true,
      });
      expect(multiResult.resultsByDomain['olx.ro']?.priceFilter).toEqual({
        originalMaxPrice: 400,
        originalCurrency: 'PLN',
        effectiveMaxPrice: 464, // 400 * 1.16 = 464 RON
        targetCurrency: 'RON',
        isConverted: true,
      });

      // Verify sortBy: 'price_asc' ordered 70 EUR (~301 PLN) before 350 PLN!
      expect(multiResult.listings).toHaveLength(2);
      expect(multiResult.listings[0]?.domain).toBe('olx.pt');
      expect(multiResult.listings[0]?.price.amount).toBe(70);
      expect(multiResult.listings[0]?.price.convertedAmount).toBe(301);
      expect(multiResult.listings[0]?.price.convertedCurrency).toBe('PLN');

      expect(multiResult.listings[1]?.domain).toBe('olx.pl');
      expect(multiResult.listings[1]?.price.amount).toBe(350);
      expect(multiResult.listings[1]?.price.convertedAmount).toBe(350);

      // Verify includeDetails enriched descriptions and high-res photos
      const ptDetails = multiResult.listings[0] as NormalizedListingDetails;
      expect(ptDetails.description).toBe('Apenas 8000 horas de uso.');
      expect(ptDetails.photos).toEqual(['https://img.olx.pt/photo2-1200x900.jpg']);
    });

    it('reports resultsByDomain and errorsByDomain cleanly when all target domains fail simultaneously', async () => {
      mockRequester.mockRejectedValue(new Error('ECONNREFUSED offline network'));

      const multiResult = await registry.searchMultiRegion({
        domains: 'all',
        query: '4TB HDD',
        maxPrice: 400,
        currency: 'PLN',
      });

      expect(multiResult.domains).toEqual([...SUPPORTED_DOMAINS]);
      expect(multiResult.succeededDomains).toEqual([]);
      expect(multiResult.failedDomains).toHaveLength(SUPPORTED_DOMAINS.length);
      expect(multiResult.resultsByDomain).toEqual({});
      expect(multiResult.listings).toEqual([]);
      expect(multiResult.totalCount).toBe(0);
      expect(multiResult.returnedCount).toBe(0);

      for (const domain of SUPPORTED_DOMAINS) {
        expect(multiResult.errorsByDomain[domain]).toBeDefined();
        expect(multiResult.errorsByDomain[domain]?.domain).toBe(domain);
        expect(multiResult.errorsByDomain[domain]?.code).toBe('OLX_API_ERROR');
      }
    });

    it('uses native target currency when a single country is passed via domains without explicit currency', async () => {
      mockRequester.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
      });

      const multiResult = await registry.searchMultiRegion({
        domains: ['PT'],
        defaultDomain: 'olx.pl',
        query: '4TB HDD',
        maxPrice: 100,
      });

      expect(multiResult.requestedCurrency).toBe('EUR');
      expect(multiResult.resultsByDomain['olx.pt']?.priceFilter).toEqual({
        originalMaxPrice: 100,
        originalCurrency: 'EUR',
        effectiveMaxPrice: 100,
        targetCurrency: 'EUR',
        isConverted: false,
      });
    });

    it('fetches full listing details via getListingDetails when search payload omits description and includeDetails is true', async () => {
      // 1. Search response without description
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 555,
              title: 'WD Gold 4TB Enterprise HDD',
              url: 'https://www.olx.pl/d/oferta/wd-gold-4tb-ID555.html',
              params: [
                {
                  key: 'price',
                  name: 'Cena',
                  type: 'price',
                  value: { value: 380, currency: 'PLN', label: '380 zł' },
                },
              ],
            },
          ],
          metadata: { total_elements: 1 },
        }),
      });

      // 2. Detail response for offer 555
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            id: 555,
            title: 'WD Gold 4TB Enterprise HDD',
            url: 'https://www.olx.pl/d/oferta/wd-gold-4tb-ID555.html',
            description: '<p>Condition: 14,200 hours power-on time, zero bad sectors.</p>',
            photos: [{ link: 'https://img.olx.pl/smart-screen-{width}x{height}.jpg' }],
            params: [
              {
                key: 'price',
                name: 'Cena',
                type: 'price',
                value: { value: 380, currency: 'PLN', label: '380 zł' },
              },
              {
                key: 'state',
                name: 'Stan',
                type: 'select',
                value: { key: 'used', label: 'Używane' },
              },
            ],
          },
        }),
      });

      const result = await registry.getAdapter('olx.pl').searchListings({
        domain: 'olx.pl',
        query: '4TB HDD',
        includeDetails: true,
      });

      expect(mockRequester).toHaveBeenCalledTimes(2);
      const item = result.listings[0] as NormalizedListingDetails;
      expect(item.description).toBe('Condition: 14,200 hours power-on time, zero bad sectors.');
      expect(item.photos).toEqual(['https://img.olx.pl/smart-screen-1200x900.jpg']);
      expect(item.parameters).toHaveLength(1);
    });

    it('downloads listing photos into MCP ImageContent blocks and rejects non-image content-types or empty streams', async () => {
      const fakeJpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
      // 1st image: valid JPEG
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg; charset=binary' },
        body: fakeJpegBuffer.toString('binary'),
        rawBody: fakeJpegBuffer,
      });
      // 2nd image: fails with HTTP 404
      mockRequester.mockResolvedValueOnce({
        statusCode: 404,
        headers: { 'content-type': 'text/plain' },
        body: 'Not found',
      });
      // 3rd image: returns HTTP 200 with non-image content-type (text/html challenge)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: '<!doctype html><html><body>Challenge</body></html>',
      });
      // 4th image: returns HTTP 200 with empty 0-byte body
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'image/jpeg' },
        body: '',
        rawBody: Buffer.alloc(0),
      });

      const sampleListing: NormalizedListingDetails = {
        platform: 'olx',
        id: '777',
        title: 'Toshiba N300 4TB HDD',
        url: 'https://www.olx.pl/d/oferta/toshiba-4tb-ID777.html',
        domain: 'olx.pl',
        price: {
          amount: 320,
          currency: 'PLN',
          display: '320 zł',
          negotiable: false,
          free: false,
          exchange: false,
        },
        location: { fullLocation: 'Warszawa' },
        createdAt: '2026-10-29T10:00:00Z',
        photosCount: 4,
        isPromoted: false,
        isBusiness: false,
        deliveryAvailable: true,
        description: 'CrystalDiskInfo screenshot attached in photos.',
        photos: [
          'https://img.olx.pl/crystaldisk-777.jpg',
          'https://img.olx.pl/missing-photo-777.jpg',
          'https://img.olx.pl/html-challenge-777.jpg',
          'https://img.olx.pl/empty-stream-777.jpg',
        ],
        parameters: [],
      };

      const blocks = await registry.fetchListingImageBlocks([sampleListing], {
        maxImagesPerListing: 4,
      });

      // Only the 1st valid image succeeded -> 1 text block + 1 image block; 2nd/3rd/4th skipped gracefully
      expect(blocks).toHaveLength(2);
      const labelBlock = blocks[0] as ToolTextContent;
      const imageBlock = blocks[1] as ToolImageContent;

      expect(labelBlock.type).toBe('text');
      expect(labelBlock.text).toContain('domain=olx.pl id=777');
      expect(labelBlock.text).toContain('Toshiba N300 4TB HDD');

      expect(imageBlock.type).toBe('image');
      expect(imageBlock.mimeType).toBe('image/jpeg');
      expect(imageBlock.data).toBe(fakeJpegBuffer.toString('base64'));
    });

    it('post-filters foreign-currency listings exceeding originalMaxPrice in AtlasV1Adapter and PanameraAdapter while keeping same-currency fetchLimit unchanged', async () => {
      // 1. AtlasV1Adapter cross-currency: maxPrice 400 PLN on olx.pt (EUR) -> effectiveMaxPrice=94 EUR, fetchLimit=50
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 101,
              title: 'Within budget 93 EUR',
              url: 'https://www.olx.pt/d/anuncio/ok-ID101.html',
              params: [{ key: 'price', value: { value: 93, currency: 'EUR', label: '93 €' } }],
            },
            {
              id: 102,
              title: 'Exceeds 400 PLN exact bound at 94 EUR',
              url: 'https://www.olx.pt/d/anuncio/over-ID102.html',
              params: [{ key: 'price', value: { value: 94, currency: 'EUR', label: '94 €' } }],
            },
          ],
          metadata: { total_elements: 2 },
        }),
      });

      const atlasPtResult = await registry.getAdapter('olx.pt').searchListings({
        domain: 'olx.pt',
        query: 'ssd',
        maxPrice: 400,
        currency: 'PLN',
        limit: 10,
      });

      expect(mockRequester.mock.calls[0]![0].searchParams).toMatchObject({
        limit: 50,
        'filter_float_price:to': 94,
      });
      expect(atlasPtResult.listings.map((l) => l.id)).toEqual(['101']);

      // 2. Same-currency Atlas search keeps fetchLimit === limit (10)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
      });

      await registry.getAdapter('olx.pl').searchListings({
        domain: 'olx.pl',
        query: 'ssd',
        maxPrice: 400,
        currency: 'PLN',
        limit: 10,
      });
      expect(mockRequester.mock.calls[1]![0].searchParams).toMatchObject({
        limit: 10,
        'filter_float_price:to': 400,
      });

      // 3. PanameraAdapter cross-currency: maxPrice 100 PLN on olx.in (INR, 1 PLN = 21.3 INR => 2130 INR)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 'in-1',
              title: 'Exactly 2130 INR',
              price: { value: { raw: 2130, currency: { iso_4217: 'INR' }, display: '₹ 2130' } },
            },
            {
              id: 'in-2',
              title: 'Over exact bound 2131 INR',
              price: { value: { raw: 2131, currency: { iso_4217: 'INR' }, display: '₹ 2131' } },
            },
          ],
          metadata: { total_ads: 2 },
        }),
      });

      const panameraResult = await registry.getAdapter('olx.in').searchListings({
        domain: 'olx.in',
        query: 'ssd',
        maxPrice: 100,
        currency: 'PLN',
        limit: 10,
      });

      expect(mockRequester.mock.calls[2]![0].searchParams).toMatchObject({
        size: 50,
        price: '_to_2130',
      });
      expect(panameraResult.listings.map((l) => l.id)).toEqual(['in-1']);
    });

    it('re-applies converted-price filter after includeDetails enrichment when detail price exceeds maxPrice', async () => {
      // AtlasV1Adapter: search summary says 93 EUR (<= 400 PLN), detail endpoint returns 94 EUR (> 400 PLN)
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 301,
                title: 'Price changed in details',
                url: 'https://www.olx.pt/d/anuncio/item-301.html',
                params: [{ key: 'price', value: { value: 93, currency: 'EUR', label: '93 €' } }],
              },
            ],
            metadata: { total_elements: 1 },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 301,
              title: 'Price changed in details',
              url: 'https://www.olx.pt/d/anuncio/item-301.html',
              description: '<p>Full details</p>',
              params: [{ key: 'price', value: { value: 94, currency: 'EUR', label: '94 €' } }],
            },
          }),
        });

      const atlasDetailed = await registry.getAdapter('olx.pt').searchListings({
        domain: 'olx.pt',
        query: 'ssd',
        maxPrice: 400,
        currency: 'PLN',
        includeDetails: true,
      });
      expect(atlasDetailed.listings).toEqual([]);

      // PanameraAdapter: search summary says 2130 INR (<= 100 PLN), detail endpoint returns 2131 INR (> 100 PLN)
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 'in-301',
                title: 'Panamera detail price bump',
                price: { value: { raw: 2130, currency: { iso_4217: 'INR' }, display: '₹ 2130' } },
              },
            ],
            metadata: { total_ads: 1 },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 'in-301',
                title: 'Panamera detail price bump',
                description: '<p>Full details</p>',
                price: { value: { raw: 2131, currency: { iso_4217: 'INR' }, display: '₹ 2131' } },
              },
            ],
          }),
        });

      const panameraDetailed = await registry.getAdapter('olx.in').searchListings({
        domain: 'olx.in',
        query: 'ssd',
        maxPrice: 100,
        currency: 'PLN',
        includeDetails: true,
      });
      expect(panameraDetailed.listings).toEqual([]);
    });

    it('supports tight equal-bound cross-currency search (100..100 EUR on olx.pl) via floor/ceil upstream bounds', async () => {
      const exactPlnFor100Eur = 100 / 0.233; // 429.184549356...
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 401,
              title: 'Slightly below 100 EUR',
              url: 'https://www.olx.pl/d/oferta/below-ID401.html',
              params: [{ key: 'price', value: { value: 429, currency: 'PLN', label: '429 zł' } }],
            },
            {
              id: 402,
              title: 'Exact 100 EUR equivalent',
              url: 'https://www.olx.pl/d/oferta/exact-ID402.html',
              params: [
                {
                  key: 'price',
                  value: { value: exactPlnFor100Eur, currency: 'PLN', label: '429.18 zł' },
                },
              ],
            },
            {
              id: 403,
              title: 'Slightly above 100 EUR',
              url: 'https://www.olx.pl/d/oferta/above-ID403.html',
              params: [{ key: 'price', value: { value: 430, currency: 'PLN', label: '430 zł' } }],
            },
          ],
          metadata: { visible_total_count: 3 },
          links: {},
        }),
      });

      const res = await registry.getAdapter('olx.pl').searchListings({
        domain: 'olx.pl',
        query: 'router',
        minPrice: 100,
        maxPrice: 100,
        currency: 'EUR',
        limit: 10,
      });

      expect(mockRequester.mock.calls[0]![0].searchParams).toMatchObject({
        limit: 50,
        'filter_float_price:from': 429,
        'filter_float_price:to': 430,
      });
      expect(res.listings.map((l) => l.id)).toEqual(['402']);
      expect(res.totalCount).toBe(1);
      expect(res.totalCountScope).toBe('filtered_exact');
    });

    it('drops amount === null free and exchange listings whenever explicit or converted price bounds are active', async () => {
      // 1. AtlasV1Adapter: explicit same-currency minPrice drops free/exchange items
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 501,
              title: 'Paid item',
              url: 'https://www.olx.pl/d/oferta/paid-ID501.html',
              params: [{ key: 'price', value: { value: 150, currency: 'PLN', label: '150 zł' } }],
            },
            {
              id: 502,
              title: 'Free item',
              url: 'https://www.olx.pl/d/oferta/free-ID502.html',
              params: [{ key: 'price', value: { value: null, type: 'free', label: 'Za darmo' } }],
            },
            {
              id: 503,
              title: 'Exchange item',
              url: 'https://www.olx.pl/d/oferta/swap-ID503.html',
              params: [{ key: 'price', value: { value: null, type: 'exchange', label: 'Zamienię' } }],
            },
          ],
          metadata: { visible_total_count: 3 },
          links: {},
        }),
      });

      const atlasBounded = await registry.getAdapter('olx.pl').searchListings({
        domain: 'olx.pl',
        minPrice: 50,
      });
      expect(atlasBounded.listings.map((l) => l.id)).toEqual(['501']);
      expect(atlasBounded.totalCount).toBe(1);
      expect(atlasBounded.totalCountScope).toBe('filtered_exact');

      // 2. AtlasV1Adapter: converted cross-currency maxPrice also drops amount === null items
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 504,
              title: 'PT Paid',
              url: 'https://www.olx.pt/d/anuncio/paid-ID504.html',
              params: [{ key: 'price', value: { value: 50, currency: 'EUR', label: '50 €' } }],
            },
            {
              id: 505,
              title: 'PT Free',
              url: 'https://www.olx.pt/d/anuncio/free-ID505.html',
              params: [{ key: 'price', value: { value: null, type: 'free', label: 'Grátis' } }],
            },
          ],
          metadata: { visible_total_count: 2 },
          links: {},
        }),
      });

      const atlasConverted = await registry.getAdapter('olx.pt').searchListings({
        domain: 'olx.pt',
        maxPrice: 300,
        currency: 'PLN',
      });
      expect(atlasConverted.listings.map((l) => l.id)).toEqual(['504']);

      // 3. PanameraAdapter: explicit maxPrice and post-enrichment price drop amount === null items
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 'in-501',
                title: 'IN Paid',
                price: { value: { raw: 5000, currency: { iso_4217: 'INR' }, display: '₹ 5000' } },
              },
              {
                id: 'in-502',
                title: 'IN No Price',
              },
            ],
            metadata: { total_ads: 2 },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 'in-501',
                title: 'IN Paid became unpriced',
                description: '<p>Updated</p>',
              },
            ],
          }),
        });

      const panameraBounded = await registry.getAdapter('olx.in').searchListings({
        domain: 'olx.in',
        maxPrice: 10000,
        includeDetails: true,
      });
      expect(panameraBounded.listings).toEqual([]);
      expect(panameraBounded.totalCount).toBe(0);
      expect(panameraBounded.totalCountScope).toBe('filtered_exact');
    });

    it('applies global offset > 0 and total limit across domains in searchMultiRegion and executeMultiDomainSearchPipeline without duplicating listings in resultsByDomain', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olx.pl')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 1,
                  title: 'PL 100',
                  url: 'https://www.olx.pl/d/oferta/1-ID1.html',
                  params: [{ key: 'price', value: { value: 100, currency: 'PLN', label: '100 zł' } }],
                },
                {
                  id: 2,
                  title: 'PL 300',
                  url: 'https://www.olx.pl/d/oferta/2-ID2.html',
                  params: [{ key: 'price', value: { value: 300, currency: 'PLN', label: '300 zł' } }],
                },
              ],
              metadata: { visible_total_count: 2 },
              links: {},
            }),
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 3,
                title: 'RO 200',
                url: 'https://www.olx.ro/d/oferta/3-ID3.html',
                params: [{ key: 'price', value: { value: 200, currency: 'PLN', label: '200 zł' } }],
              },
              {
                id: 4,
                title: 'RO 400',
                url: 'https://www.olx.ro/d/oferta/4-ID4.html',
                params: [{ key: 'price', value: { value: 400, currency: 'PLN', label: '400 zł' } }],
              },
            ],
            metadata: { visible_total_count: 2 },
            links: {},
          }),
        };
      });

      // Merged sorted by price_asc: [1(PL,100), 3(RO,200), 2(PL,300), 4(RO,400)]
      // With offset=1, limit=2 -> [3(RO), 2(PL)]
      const directMulti = await registry.searchMultiRegion({
        domains: ['olx.pl', 'olx.ro'],
        query: 'ssd',
        sortBy: 'price_asc',
        currency: 'PLN',
        offset: 1,
        limit: 2,
      });

      // Upstream adapters were called with offset: 0 and limit: offset + limit (3)
      for (const call of mockRequester.mock.calls) {
        expect(call[0].searchParams).toMatchObject({ offset: 0, limit: 3 });
      }
      expect(directMulti.returnedCount).toBe(2);
      expect(directMulti.listings.map((l) => l.id)).toEqual(['3', '2']);
      expect(directMulti.resultsByDomain['olx.pl']?.listings).toBeUndefined();
      expect(directMulti.resultsByDomain['olx.ro']?.listings).toBeUndefined();
      expect(directMulti.resultsByDomain['olx.pl']?.listingIds).toEqual(['2']);
      expect(directMulti.resultsByDomain['olx.ro']?.listingIds).toEqual(['3']);
      const directSum = Object.values(directMulti.resultsByDomain).reduce(
        (acc, d) => acc + (d?.returnedCount ?? 0),
        0
      );
      expect(directSum).toBe(directMulti.returnedCount);

      // Verify identical total limit & offset > 0 semantics via MCP search_listings (executeMultiDomainSearchPipeline)
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-multi-offset-'));
      const serverCtx = createOlxMcpServer({
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: path.join(tempDir, 'auth.json'),
        enableKeepAlive: false,
      });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await serverCtx.server.connect(sT);
      const mcpClient = new Client({ name: 'multi-offset-client', version: '1.0.0' });
      await mcpClient.connect(cT);

      try {
        const toolRes = await mcpClient.callTool({
          name: 'search_listings',
          arguments: {
            query: 'ssd',
            domains: ['olx.pl', 'olx.ro'],
            sort_by: 'price_asc',
            currency: 'PLN',
            offset: 1,
            limit: 2,
          },
        });
        expect(toolRes.isError).toBeFalsy();
        const toolData = JSON.parse(
          (toolRes.content as ToolTextContent[])[0]!.text
        ) as NormalizedMultiSearchResult;

        expect(toolData.returnedCount).toBe(2);
        expect(toolData.listings.map((l) => l.id)).toEqual(['3', '2']);
        expect(toolData.resultsByDomain['olx.pl']?.listings).toBeUndefined();
        expect(toolData.resultsByDomain['olx.ro']?.listings).toBeUndefined();
        expect(toolData.resultsByDomain['olx.pl']?.listingIds).toEqual(['2']);
        expect(toolData.resultsByDomain['olx.ro']?.listingIds).toEqual(['3']);
        const pipelineSum = Object.values(toolData.resultsByDomain).reduce(
          (acc, d) => acc + (d?.returnedCount ?? 0),
          0
        );
        expect(pipelineSum).toBe(toolData.returnedCount);
      } finally {
        await mcpClient.close().catch(() => undefined);
        await serverCtx.server.close().catch(() => undefined);
        serverCtx.destroy();
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });
});
