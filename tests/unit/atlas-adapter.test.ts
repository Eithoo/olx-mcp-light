import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AtlasV1Adapter } from '../../src/adapters/atlas-v1.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError } from '../../src/http/errors.js';
import type { AtlasOffer } from '../../src/types/api.js';
import {
  extractDomainFromUrl,
  normalizeSlug,
  parseListingIdOrUrl,
} from '../../src/utils/formatters.js';

describe('AtlasV1Adapter', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let adapter: AtlasV1Adapter;

  const mockBaseOffer: AtlasOffer = {
    id: 123456789,
    title: 'Test ThinkPad T480 i7 16GB RAM',
    url: 'https://www.olx.pl/d/oferta/test-thinkpad-t480-ID123456789.html',
    created_time: '2026-10-20T10:00:00+02:00',
    last_refresh_time: '2026-10-25T12:00:00+02:00',
    valid_to_time: '2026-11-20T10:00:00+02:00',
    description: '<p>Great condition laptop!<br/>Specs:<ul><li>16GB RAM</li><li>512GB SSD</li></ul>Price: &quot;cheap&quot; &amp; only &euro;200.</p>',
    business: false,
    photos: [
      { link: 'https://img.olx.pl/v1/files/abc123xyz-{width}x{height}.jpg' },
      { link: 'https://img.olx.pl/v1/files/def456uvw-{width}x{height}.jpg' },
    ],
    params: [
      {
        key: 'price',
        name: 'Cena',
        type: 'price',
        value: {
          value: 1200,
          currency: 'PLN',
          negotiable: true,
          label: '1 200 zł do negocjacji',
        },
      },
      {
        key: 'state',
        name: 'Stan',
        type: 'select',
        value: {
          key: 'used',
          label: 'Używane',
        },
      },
    ],
    location: {
      city: { id: 10, name: 'Warszawa' },
      district: { id: 20, name: 'Mokotów' },
      region: { id: 30, name: 'Mazowieckie' },
    },
    map: {
      lat: 52.2297,
      lon: 21.0122,
    },
    user: {
      id: 998877,
      name: 'Jan Kowalski',
      created: '2020-01-01T12:00:00Z',
      last_seen: '2026-10-29T20:00:00Z',
      photo: 'https://img.olx.pl/v1/users/photo998877.jpg',
    },
    delivery: {
      rock: {
        active: true,
      },
    },
    promotion: {
      highlighted: true,
    },
    category: {
      id: 54,
    },
    status: 'active',
  };

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
    });
    adapter = new AtlasV1Adapter(httpClient);
  });

  describe('Multi-market support (olx.pl, olx.ua, olx.kz, olx.uz)', () => {
    const markets = [
      { domain: 'olx.pl' as const, expectedBaseUrl: 'https://www.olx.pl/api/v1/offers/' },
      { domain: 'olx.ua' as const, expectedBaseUrl: 'https://www.olx.ua/api/v1/offers/' },
      { domain: 'olx.kz' as const, expectedBaseUrl: 'https://www.olx.kz/api/v1/offers/' },
      { domain: 'olx.uz' as const, expectedBaseUrl: 'https://www.olx.uz/api/v1/offers/' },
    ];

    for (const { domain, expectedBaseUrl } of markets) {
      it(`queries the correct API endpoint for ${domain}`, async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [mockBaseOffer],
            metadata: { total_elements: 1 },
          }),
        });

        const result = await adapter.searchListings({
          query: 'thinkpad',
          domain,
        });

        expect(result.domain).toBe(domain);
        expect(result.listings.length).toBe(1);

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe(expectedBaseUrl);
      });
    }
  });

  describe('Query parameter mapping', () => {
    it('correctly maps search filters and sort parameters', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [mockBaseOffer],
          metadata: { visible_total_count: 100 },
        }),
      });

      const result = await adapter.searchListings({
        query: 'thinkpad',
        domain: 'olx.pl',
        minPrice: 500,
        maxPrice: 2000,
        sortBy: 'newest',
        limit: 25,
        offset: 50,
        categoryId: 123,
        cityId: 456,
        regionId: 789,
      });

      expect(result.totalCount).toBe(100);
      expect(result.returnedCount).toBe(1);
      expect(result.limit).toBe(25);
      expect(result.offset).toBe(50);

      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;

      expect(searchParams.query).toBe('thinkpad');
      expect(searchParams.sort_by).toBe('created_at:desc');
      expect(searchParams['filter_float_price:from']).toBe(500);
      expect(searchParams['filter_float_price:to']).toBe(2000);
      expect(searchParams.limit).toBe(25);
      expect(searchParams.offset).toBe(50);
      expect(searchParams.category_id).toBe(123);
      expect(searchParams.city_id).toBe(456);
      expect(searchParams.region_id).toBe(789);
    });

    it('maps sort_by for price_asc, price_desc, and relevance', async () => {
      const sortCases = [
        { sortBy: 'price_asc' as const, expectedSortParam: 'filter_float_price:asc' },
        { sortBy: 'price_desc' as const, expectedSortParam: 'filter_float_price:desc' },
        { sortBy: 'relevance' as const, expectedSortParam: undefined },
      ];

      for (const { sortBy, expectedSortParam } of sortCases) {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

        await adapter.searchListings({ domain: 'olx.pl', sortBy });
        const lastCall = mockRequester.mock.calls[mockRequester.mock.calls.length - 1]![0];
        const searchParams = lastCall.searchParams as Record<string, unknown> | undefined;

        if (expectedSortParam === undefined) {
          expect(searchParams?.sort_by).toBeUndefined();
        } else {
          expect(searchParams?.sort_by).toBe(expectedSortParam);
        }
      }
    });

    it('clamps limit to maximum 50 and minimum 1', async () => {
      mockRequester.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      await adapter.searchListings({ limit: 100 });
      let searchParams = mockRequester.mock.calls[0]![0].searchParams as Record<string, unknown>;
      expect(searchParams.limit).toBe(50);

      await adapter.searchListings({ limit: -5 });
      searchParams = mockRequester.mock.calls[1]![0].searchParams as Record<string, unknown>;
      expect(searchParams.limit).toBe(1);
    });
  });

  describe('Photo resolution and HTML stripping', () => {
    it('resolves photo templates with 1000x700 for search and 1200x900 for details', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [mockBaseOffer] }),
      });

      const searchResult = await adapter.searchListings({ domain: 'olx.pl' });
      const summaryItem = searchResult.listings[0]!;
      expect(summaryItem.thumbnailUrl).toBe(
        'https://img.olx.pl/v1/files/abc123xyz-1000x700.jpg'
      );

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: mockBaseOffer }),
      });

      const details = await adapter.getListingDetails('123456789', 'olx.pl');
      expect(details.photos[0]).toBe(
        'https://img.olx.pl/v1/files/abc123xyz-1200x900.jpg'
      );
      expect(details.photos[1]).toBe(
        'https://img.olx.pl/v1/files/def456uvw-1200x900.jpg'
      );
    });

    it('strips HTML tags and decodes entities in descriptions', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: mockBaseOffer }),
      });

      const details = await adapter.getListingDetails('123456789', 'olx.pl');

      expect(details.description).not.toContain('<p>');
      expect(details.description).not.toContain('<br/>');
      expect(details.description).not.toContain('&quot;');
      expect(details.description).not.toContain('&euro;');
      expect(details.description).toContain('Great condition laptop!');
      expect(details.description).toContain('• 16GB RAM');
      expect(details.description).toContain('"cheap" & only €200.');
    });

    it('extracts contactOptions (chat, phone, negotiation, courier) when present', async () => {
      const offerWithContact: AtlasOffer = {
        ...mockBaseOffer,
        contact: {
          chat: true,
          phone: false,
          negotiation: true,
          courier: true,
        },
      };

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: offerWithContact }),
      });

      const details = await adapter.getListingDetails('123456789', 'olx.pl');
      expect(details.contactOptions).toEqual({
        chat: true,
        phone: false,
        negotiation: true,
        courier: true,
      });
    });

    it('sets contactOptions to undefined when offer has no contact object', async () => {
      const offerWithoutContact: AtlasOffer = {
        ...mockBaseOffer,
        contact: undefined,
      };

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: offerWithoutContact }),
      });

      const details = await adapter.getListingDetails('123456789', 'olx.pl');
      expect(details.contactOptions).toBeUndefined();
    });
  });

  describe('Price normalization', () => {
    it('normalizes regular and negotiable prices', () => {
      const summary = adapter.normalizeOfferSummary(mockBaseOffer, 'olx.pl');

      expect(summary.price.amount).toBe(1200);
      expect(summary.price.currency).toBe('PLN');
      expect(summary.price.negotiable).toBe(true);
      expect(summary.price.free).toBe(false);
      expect(summary.price.exchange).toBe(false);
      expect(summary.price.display).toBe('1 200 zł do negocjacji');
    });

    it('extracts previousAmount when previous_value is present', () => {
      const discountedOffer: AtlasOffer = {
        ...mockBaseOffer,
        params: [
          {
            key: 'price',
            name: 'Cena',
            type: 'price',
            value: {
              value: 1200,
              previous_value: 1500,
              currency: 'PLN',
              label: '1 200 zł (wcześniej 1 500 zł)',
            },
          },
        ],
      };

      const summary = adapter.normalizeOfferSummary(discountedOffer, 'olx.pl');
      expect(summary.price.amount).toBe(1200);
      expect(summary.price.previousAmount).toBe(1500);
    });

    it('normalizes free offers', () => {
      const freeOffer: AtlasOffer = {
        ...mockBaseOffer,
        params: [
          {
            key: 'price',
            name: 'Cena',
            type: 'price',
            value: {
              type: 'free',
              value: null as unknown as number,
              label: 'Za darmo',
            },
          },
        ],
      };

      const summary = adapter.normalizeOfferSummary(freeOffer, 'olx.pl');
      expect(summary.price.free).toBe(true);
      expect(summary.price.amount).toBeNull();
      expect(summary.price.display).toBe('Za darmo');
    });

    it('normalizes exchange offers', () => {
      const exchangeOffer: AtlasOffer = {
        ...mockBaseOffer,
        params: [
          {
            key: 'price',
            name: 'Cena',
            type: 'price',
            value: {
              type: 'exchange',
              value: null as unknown as number,
            },
          },
        ],
      };

      const summary = adapter.normalizeOfferSummary(exchangeOffer, 'olx.pl');
      expect(summary.price.exchange).toBe(true);
      expect(summary.price.amount).toBeNull();
      expect(summary.price.display).toBe('Exchange');
    });

    it('handles offers with missing price parameter', () => {
      const noPriceOffer: AtlasOffer = {
        ...mockBaseOffer,
        params: [],
      };

      const summary = adapter.normalizeOfferSummary(noPriceOffer, 'olx.pl');
      expect(summary.price.amount).toBeNull();
      expect(summary.price.display).toBe('Price not specified');
    });
  });

  describe('Seller extraction', () => {
    it('extracts seller profile details', () => {
      const summary = adapter.normalizeOfferSummary(mockBaseOffer, 'olx.pl');

      expect(summary.seller).toBeDefined();
      expect(summary.seller?.id).toBe('998877');
      expect(summary.seller?.name).toBe('Jan Kowalski');
      expect(summary.seller?.isBusiness).toBe(false);
      expect(summary.seller?.avatarUrl).toBe('https://img.olx.pl/v1/users/photo998877.jpg');
      expect(summary.seller?.memberSince).toBe('2020-01-01T12:00:00Z');
      expect(summary.seller?.lastSeen).toBe('2026-10-29T20:00:00Z');
    });

    it('extracts isOnline and companyName when present on user object', () => {
      const businessUserOffer: AtlasOffer = {
        ...mockBaseOffer,
        user: {
          ...mockBaseOffer.user!,
          is_online: true,
          company_name: 'TechStore Sp. z o.o.',
        },
      };

      const summary = adapter.normalizeOfferSummary(businessUserOffer, 'olx.pl');
      expect(summary.seller?.isOnline).toBe(true);
      expect(summary.seller?.companyName).toBe('TechStore Sp. z o.o.');
    });
  });

  describe('resolveOfferId', () => {
    it('resolves numeric ID directly without HTTP request', async () => {
      const offerId = await adapter.resolveOfferId('987654321', 'olx.pl');
      expect(offerId).toBe('987654321');
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('resolves numeric ID from iid string format', async () => {
      const offerId = await adapter.resolveOfferId('iid-987654321', 'olx.pl');
      expect(offerId).toBe('987654321');
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('resolves numeric ID from URL containing iid', async () => {
      const offerId = await adapter.resolveOfferId(
        'https://www.olx.pl/d/oferta/laptop-iid-987654321',
        'olx.pl'
      );
      expect(offerId).toBe('987654321');
      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('resolves offer ID from slug URL via HTML page inspection, auto-detects domain, and caches result', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><head><script type="application/ld+json">{"sku": "554433221"}</script></head><body></body></html>',
      });

      const slugUrl = 'https://www.olx.ro/d/oferta/laptop-dell-slug-IDabc.html';
      const offerId1 = await adapter.resolveOfferId(slugUrl);
      const offerId2 = await adapter.resolveOfferId(slugUrl);

      expect(offerId1).toBe('554433221');
      expect(offerId2).toBe('554433221');
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const headers = mockRequester.mock.calls[0]![0].headers as Record<string, string>;
      expect(headers.Referer).toBe('https://www.olx.ro/');
    });

    it('throws OlxApiError (404) when HTML does not contain any known offer ID pattern', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '<html><body>No ad id here</body></html>',
      });

      await expect(
        adapter.resolveOfferId('https://www.olx.pl/d/oferta/unknown-slug.html', 'olx.pl')
      ).rejects.toThrow(OlxApiError);
    });
  });

  describe('extractDomainFromUrl and parseListingIdOrUrl', () => {
    it('extracts domain from valid URLs of various supported marketplaces', () => {
      expect(extractDomainFromUrl('https://www.olx.ro/d/oferta/laptop-gaming-ID123.html')).toBe('olx.ro');
      expect(extractDomainFromUrl('https://olx.ua/d/uk/oferta/iphone-15-abc.html')).toBe('olx.ua');
      expect(extractDomainFromUrl('https://www.olx.pt/d/anuncio/carro-ID456.html')).toBe('olx.pt');
      expect(extractDomainFromUrl('https://www.olx.co.id/item/mobil-bekas-iid-789')).toBe('olx.co.id');
      expect(extractDomainFromUrl('https://www.olx.in/item/car-iid-101112')).toBe('olx.in');
      expect(extractDomainFromUrl('https://www.olx.pl/d/oferta/rower-ID789.html')).toBe('olx.pl');
    });

    it('returns undefined for non-URLs or unsupported domains', () => {
      expect(extractDomainFromUrl('104829102')).toBeUndefined();
      expect(extractDomainFromUrl('iid-104829102')).toBeUndefined();
      expect(extractDomainFromUrl('warszawa')).toBeUndefined();
      expect(extractDomainFromUrl('https://example.com/item/123')).toBeUndefined();
      expect(extractDomainFromUrl('https://notolx.org')).toBeUndefined();
    });

    it('sets detectedDomain in parseListingIdOrUrl for URLs', () => {
      const roParsed = parseListingIdOrUrl('https://www.olx.ro/d/oferta/laptop-iid-987654');
      expect(roParsed.numericId).toBe('987654');
      expect(roParsed.detectedDomain).toBe('olx.ro');

      const uaParsed = parseListingIdOrUrl('https://www.olx.ua/d/oferta/slug-ID999.html');
      expect(uaParsed.detectedDomain).toBe('olx.ua');

      const numericParsed = parseListingIdOrUrl('987654');
      expect(numericParsed.numericId).toBe('987654');
      expect(numericParsed.detectedDomain).toBeUndefined();
    });

    it('automatically routes getListingDetails to detected domain when URL from another country is passed', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            ...mockBaseOffer,
            id: 987654,
            title: 'Laptop Gaming ASUS ROG',
            url: 'https://www.olx.ro/d/oferta/laptop-gaming-iid-987654.html',
          },
        }),
      });

      // Default domain passed is 'olx.pl', but URL is olx.ro
      const details = await adapter.getListingDetails(
        'https://www.olx.ro/d/oferta/laptop-gaming-iid-987654.html',
        'olx.pl'
      );

      expect(details.domain).toBe('olx.ro');
      expect(details.id).toBe('987654');
      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://www.olx.ro/api/v1/offers/987654');
    });
  });

  describe('getSellerListings', () => {
    it('calls /api/v1/offers/ with user_id query parameter', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [mockBaseOffer],
          metadata: { visible_total_count: 5 },
        }),
      });

      const result = await adapter.getSellerListings({
        userId: '998877',
        domain: 'olx.pl',
        limit: 10,
        offset: 0,
      });

      expect(result.listings.length).toBe(1);
      expect(result.totalCount).toBe(5);

      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.user_id).toBe('998877');
      expect(searchParams.limit).toBe(10);
      expect(searchParams.sort_by).toBe('created_at:desc');
    });
  });

  describe('normalizeSlug utility', () => {
    it('transliterates Polish diacritics correctly', () => {
      expect(normalizeSlug('Kraków')).toBe('krakow');
      expect(normalizeSlug('Gdańsk-Wrzeszcz')).toBe('gdansk-wrzeszcz');
      expect(normalizeSlug('Świętochłowice')).toBe('swietochlowice');
      expect(normalizeSlug('Łódź Bałuty')).toBe('lodz-baluty');
      expect(normalizeSlug('Zażółć gęślą jaźń')).toBe('zazolc-gesla-jazn');
    });

    it('transliterates Romanian characters correctly', () => {
      expect(normalizeSlug('București')).toBe('bucuresti');
      expect(normalizeSlug('Timișoara')).toBe('timisoara');
      expect(normalizeSlug('Iași')).toBe('iasi');
      expect(normalizeSlug('Câmpulung')).toBe('campulung');
      expect(normalizeSlug('Bistrița')).toBe('bistrita');
    });

    it('transliterates Portuguese characters correctly', () => {
      expect(normalizeSlug('Lisboa')).toBe('lisboa');
      expect(normalizeSlug('São João da Madeira')).toBe('sao-joao-da-madeira');
      expect(normalizeSlug('Bragança')).toBe('braganca');
      expect(normalizeSlug('Évora')).toBe('evora');
    });

    it('transliterates Cyrillic characters and applies Eastern European city aliases', () => {
      // Ukrainian
      expect(normalizeSlug('Київ')).toBe('kiev');
      expect(normalizeSlug('Харків')).toBe('kharkov');
      expect(normalizeSlug('Одеса')).toBe('odessa');
      expect(normalizeSlug('Дніпро')).toBe('dnepr');
      expect(normalizeSlug('Львів')).toBe('lvov');
      // Bulgarian
      expect(normalizeSlug('София')).toBe('sofiya');
      // Kazakh & Uzbek
      expect(normalizeSlug('Алматы')).toBe('alm/almaty');
      expect(normalizeSlug('Астана')).toBe('akm/astana');
      expect(normalizeSlug('Ташкент')).toBe('tashkent');
    });

    it('resolves English / international city aliases', () => {
      expect(normalizeSlug('warsaw')).toBe('warszawa');
      expect(normalizeSlug('cracow')).toBe('krakow');
      expect(normalizeSlug('lisbon')).toBe('lisboa');
      expect(normalizeSlug('bucharest')).toBe('bucuresti');
      expect(normalizeSlug('kyiv')).toBe('kiev');
      expect(normalizeSlug('kiiv')).toBe('kiev');
    });

    it('handles special characters, whitespace, path slashes, and breadcrumb separators', () => {
      expect(normalizeSlug('')).toBe('');
      expect(normalizeSlug('   ')).toBe('');
      expect(normalizeSlug('---Warszawa---Mokotów---')).toBe('warszawa-mokotow');
      expect(normalizeSlug('/elektronika/komputery/laptopy/')).toBe(
        'elektronika/komputery/laptopy'
      );
      expect(normalizeSlug('Elektronika / Komputery / Laptopy')).toBe(
        'elektronika/komputery/laptopy'
      );
      expect(normalizeSlug('Elektronika > Komputery > Laptopy')).toBe(
        'elektronika/komputery/laptopy'
      );
      expect(normalizeSlug('ThinkPad T480 (i7, 16GB & 512GB)!')).toBe(
        'thinkpad-t480-i7-16gb-512gb'
      );
    });
  });

  describe('resolveLocation', () => {
    it('returns numeric cityId directly for numbers or numeric strings without HTTP requests', async () => {
      const fromNumber = await adapter.resolveLocation(17871, 'olx.pl');
      expect(fromNumber).toEqual({ cityId: 17871 });

      const fromString = await adapter.resolveLocation('17871', 'olx.pl');
      expect(fromString).toEqual({ cityId: 17871 });

      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('resolves location via friendly-links API and caches result in memory', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            city_id: 17871,
            region_id: 6,
          },
          metadata: {
            names: {
              location: {
                city: { name: 'Warszawa' },
                region: { name: 'Mazowieckie' },
              },
            },
          },
        }),
      });

      const firstCall = await adapter.resolveLocation('Warszawa', 'olx.pl');
      expect(firstCall).toEqual({
        cityId: 17871,
        regionId: 6,
        cityName: 'Warszawa',
        regionName: 'Mazowieckie',
        slug: 'warszawa',
      });
      expect(mockRequester).toHaveBeenCalledTimes(1);
      const callUrl = mockRequester.mock.calls[0]![0].url;
      expect(callUrl).toBe('https://www.olx.pl/api/v1/friendly-links/query-params/warszawa/');

      // Second call should hit the cache and make no new HTTP request
      const secondCall = await adapter.resolveLocation('Warszawa', 'olx.pl');
      expect(secondCall).toEqual(firstCall);
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('falls back to offer search when friendly-links returns 404 or fails', async () => {
      // 1. Friendly-link call fails (e.g. 404 Not Found)
      mockRequester.mockResolvedValueOnce({
        statusCode: 404,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Not found' }),
      });

      // 2. Offer search returns matching city
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 999,
              title: 'Pralka w Piasecznie',
              location: {
                city: { id: 5432, name: 'Piaseczno', normalized_name: 'piaseczno' },
                region: { id: 6, name: 'Mazowieckie' },
              },
            },
          ],
        }),
      });

      const resolved = await adapter.resolveLocation('Piaseczno', 'olx.pl');
      expect(resolved).toEqual({
        cityId: 5432,
        regionId: 6,
        cityName: 'Piaseczno',
        regionName: 'Mazowieckie',
        slug: 'piaseczno',
      });
      expect(mockRequester).toHaveBeenCalledTimes(2);
      expect(mockRequester.mock.calls[1]![0].url).toBe('https://www.olx.pl/api/v1/offers/');
    });

    it('returns empty object without caching when neither friendly-links nor offers match exact city name', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: {},
          body: 'Not found',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 888,
                title: 'Some item',
                location: {
                  city: { id: 7777, name: 'Sopot' },
                  region: { id: 11, name: 'Pomorskie' },
                },
              },
            ],
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: {},
          body: 'Not found',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      const resolved = await adapter.resolveLocation('NieznanaWioska', 'olx.pl');
      expect(resolved).toEqual({});
      expect(mockRequester).toHaveBeenCalledTimes(2);

      // Empty result must not poison locationCache
      const retried = await adapter.resolveLocation('NieznanaWioska', 'olx.pl');
      expect(retried).toEqual({});
      expect(mockRequester).toHaveBeenCalledTimes(4);
    });

    it('expires cached location entries after the 1-hour TTL and refetches upstream', async () => {
      vi.useFakeTimers();
      try {
        const makeFriendlyResponse = (cityId: number) => ({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: { city_id: cityId, region_id: 6 },
            metadata: {
              names: {
                location: {
                  city: { name: 'Warszawa' },
                  region: { name: 'Mazowieckie' },
                },
              },
            },
          }),
        });

        mockRequester
          .mockResolvedValueOnce(makeFriendlyResponse(17871))
          .mockResolvedValueOnce(makeFriendlyResponse(17872));

        const first = await adapter.resolveLocation('Warszawa', 'olx.pl');
        expect(first.cityId).toBe(17871);
        expect(mockRequester).toHaveBeenCalledTimes(1);

        // Before 1h TTL expires, result is served from locationCache
        vi.advanceTimersByTime(59 * 60_000);
        const cached = await adapter.resolveLocation('Warszawa', 'olx.pl');
        expect(cached.cityId).toBe(17871);
        expect(mockRequester).toHaveBeenCalledTimes(1);

        // Once 1h TTL elapses, entry expires and refetches upstream
        vi.advanceTimersByTime(60_000);
        const refreshed = await adapter.resolveLocation('Warszawa', 'olx.pl');
        expect(refreshed.cityId).toBe(17872);
        expect(mockRequester).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns empty object when both friendly-links and offer fallback fail', async () => {
      mockRequester.mockResolvedValue({
        statusCode: 404,
        headers: {},
        body: 'Not found',
      });

      const resolved = await adapter.resolveLocation('NowhereLand12345', 'olx.pl');
      expect(resolved).toEqual({});
    });
  });

  describe('resolveCategory & suggestCategories', () => {
    it('returns numeric categoryId directly for numbers or numeric strings', async () => {
      const fromNumber = await adapter.resolveCategory(99, 'olx.pl');
      expect(fromNumber).toBe(99);

      const fromString = await adapter.resolveCategory('99', 'olx.pl');
      expect(fromString).toBe(99);

      expect(mockRequester).not.toHaveBeenCalled();
    });

    it('resolves single-segment category slug via friendly-links API and caches result', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            category_id: 99,
          },
        }),
      });

      const categoryId = await adapter.resolveCategory('elektronika', 'olx.pl');
      expect(categoryId).toBe(99);
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(mockRequester.mock.calls[0]![0].url).toBe(
        'https://www.olx.pl/api/v1/friendly-links/query-params/elektronika/'
      );

      // Second call uses cache
      const cachedId = await adapter.resolveCategory('elektronika', 'olx.pl');
      expect(cachedId).toBe(99);
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('suggests categories and fetches breadcrumbs correctly', async () => {
      // 1. Search categories response
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            categories: [
              { id: 54, count: 120 },
              { id: 88, count: 45 },
            ],
          },
        }),
      });

      // 2. Breadcrumbs for category 54
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            breadcrumbs: [
              { categoryId: 99, label: 'Elektronika', href: 'elektronika' },
              { categoryId: 54, label: 'Laptopy', href: 'elektronika/komputery/laptopy' },
            ],
          },
        }),
      });

      // 3. Breadcrumbs for category 88
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            breadcrumbs: [
              { categoryId: 99, label: 'Elektronika', href: 'elektronika' },
              { categoryId: 88, label: 'Telefony', href: 'elektronika/telefony' },
            ],
          },
        }),
      });

      const suggestions = await adapter.suggestCategories('laptop', 'olx.pl', 5);
      expect(suggestions).toHaveLength(2);
      expect(suggestions[0]).toEqual({
        id: 54,
        count: 120,
        label: 'Laptopy',
        breadcrumbTrail: 'Elektronika (99) > Laptopy (54)',
        href: 'elektronika/komputery/laptopy',
      });
      expect(suggestions[1]?.id).toBe(88);
      expect(suggestions[1]?.label).toBe('Telefony');

      // Breadcrumb caching: next suggestCategories for category 54 should reuse breadcrumb cache
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            categories: [{ id: 54, count: 150 }],
          },
        }),
      });

      const secondSuggestions = await adapter.suggestCategories('laptopy', 'olx.pl', 1);
      expect(secondSuggestions[0]?.id).toBe(54);
      expect(secondSuggestions[0]?.count).toBe(150);
      expect(secondSuggestions[0]?.label).toBe('Laptopy');
      // No extra breadcrumbs HTTP call was made
      expect(mockRequester).toHaveBeenCalledTimes(4);
    });

    it('resolves hierarchical category paths by matching href, label, or most specific trail', async () => {
      // 1. search-categories for leaf 'laptopy'
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            categories: [{ id: 54, count: 120 }],
          },
        }),
      });

      // 2. breadcrumbs for 54
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            breadcrumbs: [
              { categoryId: 99, label: 'Elektronika', href: 'elektronika' },
              { categoryId: 54, label: 'Laptopy', href: 'elektronika/komputery/laptopy' },
            ],
          },
        }),
      });

      const resolvedId = await adapter.resolveCategory(
        'elektronika/komputery/laptopy',
        'olx.pl'
      );
      expect(resolvedId).toBe(54);
    });

    it('returns undefined when category resolution fails completely', async () => {
      mockRequester.mockResolvedValue({
        statusCode: 404,
        headers: {},
        body: 'Not found',
      });

      const resolved = await adapter.resolveCategory('kategoria-która-nie-istnieje', 'olx.pl');
      expect(resolved).toBeUndefined();
    });
  });

  describe('Advanced searchListings parameters and anti-spam filters', () => {
    it('passes distanceKm as dist and deliveryOnly as courier: 1', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      await adapter.searchListings({
        domain: 'olx.pl',
        distanceKm: 30,
        deliveryOnly: true,
      });

      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.dist).toBe(30);
      expect(searchParams.courier).toBe(1);
    });

    it('leaves courier undefined when deliveryOnly is false or omitted', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      await adapter.searchListings({
        domain: 'olx.pl',
        deliveryOnly: false,
      });

      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.courier).toBeUndefined();
    });

    it('passes condition as filter_enum_state[0] and sellerType as owner_type', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [] }),
      });

      await adapter.searchListings({
        domain: 'olx.pl',
        condition: 'used',
        sellerType: 'private',
      });

      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams['filter_enum_state[0]']).toBe('used');
      expect(searchParams.owner_type).toBe('private');
    });

    it('filters out promoted / sponsored listings when excludePromoted is true', async () => {
      const organicOffer1: AtlasOffer = {
        ...mockBaseOffer,
        id: 101,
        title: 'Organic ThinkPad T480 #1',
        promotion: {},
      };
      const promotedTopAdOffer: AtlasOffer = {
        ...mockBaseOffer,
        id: 102,
        title: 'Promoted ThinkPad via top_ad',
        promotion: { top_ad: true },
      };
      const promotedMetadataIndexOffer: AtlasOffer = {
        ...mockBaseOffer,
        id: 103,
        title: 'Promoted ThinkPad in sponsored slot',
        promotion: {},
      };
      const organicOffer2: AtlasOffer = {
        ...mockBaseOffer,
        id: 104,
        title: 'Organic ThinkPad T480 #2',
        promotion: {},
      };

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            organicOffer1,
            promotedTopAdOffer,
            promotedMetadataIndexOffer,
            organicOffer2,
          ],
          metadata: {
            promoted: [2], // Offer at index 2 (id 103) is in a sponsored slot
            total_elements: 4,
          },
        }),
      });

      const result = await adapter.searchListings({
        query: 'thinkpad',
        excludePromoted: true,
        limit: 10,
      });

      // Offers 102 (top_ad) and 103 (sponsored index) must be filtered out
      expect(result.listings).toHaveLength(2);
      expect(result.listings.map((l) => l.id)).toEqual(['101', '104']);
      expect(result.listings.every((l) => !l.isPromoted && !l.isSponsoredSlot)).toBe(true);

      // Verify that fetchLimit was increased to max page size (50) to accommodate client-side filtering
      const callArgs = mockRequester.mock.calls[0]![0];
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.limit).toBe(50);
    });

    it('filters out keyword-stuffing spam when titleOnly is true', async () => {
      const exactTitleOffer1: AtlasOffer = {
        ...mockBaseOffer,
        id: 201,
        title: 'Lenovo ThinkPad T480 i7 16GB RAM',
        description: 'Super stan.',
      };
      const spamDescriptionOffer: AtlasOffer = {
        ...mockBaseOffer,
        id: 202,
        title: 'Dell Latitude 7490 i5 8GB',
        description: 'Lepszy niż ThinkPad T480, polecam!',
      };
      const exactTitleOffer2: AtlasOffer = {
        ...mockBaseOffer,
        id: 203,
        title: 'Laptop thinkpad t480 stan bdb',
        description: 'Bateria trzyma 6h.',
      };

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [exactTitleOffer1, spamDescriptionOffer, exactTitleOffer2],
          metadata: { total_elements: 3 },
        }),
      });

      const result = await adapter.searchListings({
        query: 'ThinkPad T480',
        titleOnly: true,
        limit: 10,
      });

      expect(result.listings).toHaveLength(2);
      expect(result.listings.map((l) => l.id)).toEqual(['201', '203']);
    });

    it('automatically resolves string cityId and categoryId during searchListings', async () => {
      // 1. Friendly-links response for city 'Warszawa'
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            city_id: 17871,
            region_id: 6,
          },
        }),
      });

      // 2. Friendly-links response for category 'elektronika'
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            category_id: 99,
          },
        }),
      });

      // 3. Offers search response
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [mockBaseOffer],
          metadata: { total_elements: 1 },
        }),
      });

      const result = await adapter.searchListings({
        query: 'thinkpad',
        cityId: 'Warszawa',
        categoryId: 'elektronika',
        domain: 'olx.pl',
      });

      expect(result.resolvedCityId).toBe(17871);
      expect(result.resolvedRegionId).toBe(6);
      expect(result.resolvedCategoryId).toBe(99);

      // Verify the final search request had the resolved IDs
      const searchCall = mockRequester.mock.calls[2]![0];
      const searchParams = searchCall.searchParams as Record<string, unknown>;
      expect(searchParams.city_id).toBe(17871);
      expect(searchParams.region_id).toBe(6);
      expect(searchParams.category_id).toBe(99);
    });
  });
});
