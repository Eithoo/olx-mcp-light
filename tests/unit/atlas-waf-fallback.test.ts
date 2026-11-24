import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AtlasV1Adapter,
  extractPrerenderedOfferDetails,
} from '../../src/adapters/atlas-v1.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError, OlxError, OlxWafError } from '../../src/http/errors.js';
import type { AtlasOffer } from '../../src/types/api.js';

function createWaf403Response() {
  return {
    statusCode: 403,
    headers: { 'content-type': 'text/html' },
    body: '<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body><h1>CloudFront WAF Challenge</h1></body></html>',
  };
}

function createSampleAtlasOffer(overrides: Partial<AtlasOffer> = {}): AtlasOffer {
  return {
    id: 1009487607,
    title: 'Lenovo T540p i5 SSD 256GB 8GB',
    url: 'https://www.olx.pl/d/oferta/lenovo-t540p-i5-ssd-256gb-8mb-CID99-ID16jHQb.html',
    created_time: '2025-06-21T00:22:27+02:00',
    last_refresh_time: '2026-11-20T21:02:33+01:00',
    valid_to_time: '2026-12-20T21:16:33+01:00',
    description: '<p>Do sprzedania laptop biznesowy Lenovo ThinkPad t540p.</p>',
    business: false,
    status: 'active',
    category: { id: 3108, type: 'electronics' },
    photos: [
      { link: 'https://ireland.apollo.olxcdn.com/v1/files/img1-{width}x{height}.jpg' },
      { link: 'https://ireland.apollo.olxcdn.com/v1/files/img2-{width}x{height}.jpg' },
    ],
    params: [
      {
        key: 'price',
        name: 'Cena',
        type: 'price',
        value: {
          value: 499,
          currency: 'PLN',
          negotiable: true,
          label: '499 zł',
        },
      },
      {
        key: 'ramsize_laptops',
        name: 'Wielkość pamięci RAM',
        type: 'select',
        value: {
          key: '6gb-12gb',
          label: '6GB - 12GB',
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
      city: { id: 17871, name: 'Warszawa' },
      district: { id: 381, name: 'Praga-Południe' },
      region: { id: 2, name: 'Mazowieckie' },
    },
    map: { lat: 52.23876, lon: 21.08553 },
    user: {
      id: 17025631,
      name: 'Jarosław',
      is_online: false,
      created: '2013-10-20T00:17:40+02:00',
      last_seen: '2026-09-17T18:59:42+02:00',
    },
    delivery: { rock: { active: true } },
    contact: { chat: true, phone: true, negotiation: true, courier: false },
    ...overrides,
  };
}

function createSamplePrerenderedState(adOverrides: Record<string, unknown> = {}) {
  return {
    ad: {
      ad: {
        id: 1009487607,
        title: 'Lenovo T540p i5 SSD 256GB 8GB',
        url: 'https://www.olx.pl/d/oferta/lenovo-t540p-i5-ssd-256gb-8mb-CID99-ID16jHQb.html',
        description: '<p>Laptop <b>ThinkPad</b> &amp; ładowarka {braces} w zestawie.</p>',
        createdTime: '2025-06-21T00:22:27+02:00',
        lastRefreshTime: '2026-11-20T21:02:33+01:00',
        validToTime: '2026-12-20T21:16:33+01:00',
        status: 'active',
        isBusiness: false,
        isPromoted: false,
        isHighlighted: false,
        promotion: { highlighted: false, top_ad: false, urgent: false },
        category: { id: 3108, type: 'electronics' },
        price: {
          free: false,
          exchange: false,
          displayValue: '499 zł',
          regularPrice: {
            value: 499,
            previousValue: 599,
            currencyCode: 'PLN',
            negotiable: true,
          },
        },
        location: {
          cityName: 'Warszawa',
          districtName: 'Praga-Południe',
          regionName: 'Mazowieckie',
          pathName: 'Mazowieckie, Warszawa, Praga-Południe',
        },
        map: { lat: 52.23876, lon: 21.08553 },
        photos: [
          'https://ireland.apollo.olxcdn.com/v1/files/t1gz950zumjb-PL/image;s=2000x1500',
          'https://ireland.apollo.olxcdn.com/v1/files/hfuk8dytbk9m1-PL/image;s=1500x2000',
        ],
        params: [
          {
            key: 'price',
            name: 'Cena',
            type: 'price',
            value: 499,
            normalizedValue: 499,
          },
          {
            key: 'processorseries_laptops',
            name: 'Seria procesora',
            type: 'select',
            value: 'Intel Core i5',
            normalizedValue: 'intel-core-i5',
          },
          {
            key: 'state',
            name: 'Stan',
            type: 'select',
            value: 'Używane',
            normalizedValue: 'used',
          },
        ],
        delivery: { rock: { active: true, mode: 'BuyWithDelivery' } },
        user: {
          id: 17025631,
          name: 'Jarosław',
          photo: null,
          logo: 'https://img.olx.pl/users/logo.png',
          isOnline: true,
          company_name: '',
          created: '2013-10-20T00:17:40+02:00',
          lastSeen: '2026-09-17T18:59:42+02:00',
        },
        contact: { chat: true, phone: true, negotiation: true, courier: false },
        ...adOverrides,
      },
    },
  };
}

describe('AtlasV1Adapter 403 WAF Fallback & __PRERENDERED_STATE__ Extraction', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let adapter: AtlasV1Adapter;

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
      maxRetries: 0,
    });
    adapter = new AtlasV1Adapter(httpClient);
  });

  afterEach(() => {
    vi.useRealTimers();
    httpClient.destroy();
  });

  describe('Scenario 1: Direct 403 WAF -> Search API exact-ID fallback', () => {
    it('falls back to /api/v1/offers/?query={id}&limit=10 on 403 OlxWafError and picks exact ID match', async () => {
      const decoyOffer = createSampleAtlasOffer({
        id: 999999999,
        title: 'Decoy offer mentioning 1009487607 in text',
      });
      const targetOffer = createSampleAtlasOffer({ id: 1009487607 });

      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [decoyOffer, targetOffer] }),
        });

      const details = await adapter.getListingDetails('1009487607', 'olx.pl');

      expect(details.id).toBe('1009487607');
      expect(details.title).toBe('Lenovo T540p i5 SSD 256GB 8GB');
      expect(details.description).toContain('Do sprzedania laptop biznesowy');
      expect(details.photos).toEqual([
        'https://ireland.apollo.olxcdn.com/v1/files/img1-1200x900.jpg',
        'https://ireland.apollo.olxcdn.com/v1/files/img2-1200x900.jpg',
      ]);
      expect(details.parameters).toHaveLength(2);
      expect(details.parameters.find((p) => p.key === 'state')?.value).toBe('Używane');
      expect(details.condition).toBe('used');

      expect(mockRequester).toHaveBeenCalledTimes(2);
      expect(mockRequester.mock.calls[0]![0].url).toBe(
        'https://www.olx.pl/api/v1/offers/1009487607'
      );
      expect(mockRequester.mock.calls[1]![0].url).toBe('https://www.olx.pl/api/v1/offers/');
      expect(mockRequester.mock.calls[1]![0].searchParams).toEqual({
        query: '1009487607',
        limit: 10,
      });
    });

    it('also triggers fallback when direct endpoint returns JSON 403 OlxApiError', async () => {
      const targetOffer = createSampleAtlasOffer({ id: 1075719540 });

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'Forbidden' }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [targetOffer] }),
        });

      const details = await adapter.getListingDetails('1075719540', 'olx.pl');
      expect(details.id).toBe('1075719540');
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });
  });

  describe('Scenario 2: Per-domain 5-minute WAF cooldown circuit breaker', () => {
    it('skips direct /api/v1/offers/{id} during 5m cooldown and re-probes after 5m', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));

      const offer1 = createSampleAtlasOffer({ id: 1001 });
      const offer2 = createSampleAtlasOffer({ id: 1002 });
      const offer3 = createSampleAtlasOffer({ id: 1003 });

      // 1st call on olx.pl: direct 403 -> search fallback 200 (2 HTTP calls)
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [offer1] }),
        });

      const res1 = await adapter.getListingDetails('1001', 'olx.pl');
      expect(res1.id).toBe('1001');
      expect(mockRequester).toHaveBeenCalledTimes(2);

      // 2nd call within 5 minutes (e.g. after 4 minutes): skips direct endpoint -> 1 HTTP call!
      vi.advanceTimersByTime(4 * 60_000);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [offer2] }),
      });

      const res2 = await adapter.getListingDetails('1002', 'olx.pl');
      expect(res2.id).toBe('1002');
      expect(mockRequester).toHaveBeenCalledTimes(3);
      expect(mockRequester.mock.calls[2]![0].url).toBe('https://www.olx.pl/api/v1/offers/');
      expect(mockRequester.mock.calls[2]![0].searchParams).toEqual({ query: '1002', limit: 10 });

      // Independent domain (olx.kz) is NOT blocked by olx.pl cooldown
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: createSampleAtlasOffer({ id: 2001 }) }),
      });
      const kzRes = await adapter.getListingDetails('2001', 'olx.kz');
      expect(kzRes.id).toBe('2001');
      expect(mockRequester.mock.calls[3]![0].url).toBe('https://www.olx.kz/api/v1/offers/2001');

      // Advance past 5-minute cooldown from the 403 (another 1 minute -> total 5m elapsed)
      vi.advanceTimersByTime(1 * 60_000);
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: offer3 }),
      });

      const res3 = await adapter.getListingDetails('1003', 'olx.pl');
      expect(res3.id).toBe('1003');
      expect(mockRequester).toHaveBeenCalledTimes(5);
      expect(mockRequester.mock.calls[4]![0].url).toBe('https://www.olx.pl/api/v1/offers/1003');
    });
  });

  describe('Scenario 3: Tier 2 offerCache fallback from searchListings and getSellerListings', () => {
    it('recovers full details from offerCache populated by searchListings when direct is 403 and search query returns []', async () => {
      const offer = createSampleAtlasOffer({ id: 5001, title: 'Cached via searchListings' });

      mockRequester
        // searchListings
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [offer], metadata: { total_elements: 1 } }),
        })
        // getListingDetails direct 403
        .mockResolvedValueOnce(createWaf403Response())
        // getListingDetails Tier 1 search empty
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      await adapter.searchListings({ query: 'lenovo', domain: 'olx.pl' });
      const details = await adapter.getListingDetails('5001', 'olx.pl');

      expect(details.id).toBe('5001');
      expect(details.title).toBe('Cached via searchListings');
      expect(details.description).toContain('Do sprzedania laptop biznesowy');
      expect(mockRequester).toHaveBeenCalledTimes(3);
    });

    it('recovers full details from offerCache populated by getSellerListings when direct is 403 and search query returns []', async () => {
      const offer = createSampleAtlasOffer({ id: 5002, title: 'Cached via getSellerListings' });

      mockRequester
        // getSellerListings
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [offer], metadata: { total_elements: 1 } }),
        })
        // getListingDetails direct 403
        .mockResolvedValueOnce(createWaf403Response())
        // getListingDetails Tier 1 search empty
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      await adapter.getSellerListings({ userId: '17025631', domain: 'olx.pl' });
      const details = await adapter.getListingDetails('5002', 'olx.pl');

      expect(details.id).toBe('5002');
      expect(details.title).toBe('Cached via getSellerListings');
      expect(mockRequester).toHaveBeenCalledTimes(3);
    });
  });

  describe('Scenario 4: Tier 3 HTML __PRERENDERED_STATE__ parsing & caching', () => {
    it('extractPrerenderedOfferDetails parses double-encoded JSON string literal and maps all fields', () => {
      const state = createSamplePrerenderedState();
      const encoded = JSON.stringify(JSON.stringify(state));
      const html = `<!DOCTYPE html><html><head><script>if(window.__PRERENDERED_STATE__){} window.__PRERENDERED_STATE__= ${encoded};</script></head><body></body></html>`;

      const details = extractPrerenderedOfferDetails(
        html,
        'olx.pl',
        'https://www.olx.pl/fallback-url'
      );

      expect(details).toBeDefined();
      expect(details!.id).toBe('1009487607');
      expect(details!.title).toBe('Lenovo T540p i5 SSD 256GB 8GB');
      expect(details!.url).toBe(
        'https://www.olx.pl/d/oferta/lenovo-t540p-i5-ssd-256gb-8mb-CID99-ID16jHQb.html'
      );
      expect(details!.domain).toBe('olx.pl');
      expect(details!.price).toEqual({
        amount: 499,
        previousAmount: 599,
        currency: 'PLN',
        display: '499 zł',
        negotiable: true,
        free: false,
        exchange: false,
      });
      expect(details!.location).toEqual({
        city: 'Warszawa',
        district: 'Praga-Południe',
        region: 'Mazowieckie',
        fullLocation: 'Warszawa, Praga-Południe, Mazowieckie',
        latitude: 52.23876,
        longitude: 21.08553,
      });
      expect(details!.createdAt).toBe('2025-06-21T00:22:27+02:00');
      expect(details!.refreshedAt).toBe('2026-11-20T21:02:33+01:00');
      expect(details!.validToTime).toBe('2026-12-20T21:16:33+01:00');
      expect(details!.status).toBe('active');
      expect(details!.categoryId).toBe(3108);
      expect(details!.photos).toEqual([
        'https://ireland.apollo.olxcdn.com/v1/files/t1gz950zumjb-PL/image;s=1200x900',
        'https://ireland.apollo.olxcdn.com/v1/files/hfuk8dytbk9m1-PL/image;s=1200x900',
      ]);
      expect(details!.thumbnailUrl).toBe(
        'https://ireland.apollo.olxcdn.com/v1/files/t1gz950zumjb-PL/image;s=1000x700'
      );
      expect(details!.photosCount).toBe(2);
      expect(details!.description).toBe('Laptop ThinkPad & ładowarka {braces} w zestawie.');
      expect(details!.parameters).toEqual([
        {
          key: 'processorseries_laptops',
          name: 'Seria procesora',
          value: 'Intel Core i5',
          normalizedValue: 'intel-core-i5',
        },
        {
          key: 'state',
          name: 'Stan',
          value: 'Używane',
          normalizedValue: 'used',
        },
      ]);
      expect(details!.condition).toBe('used');
      expect(details!.isPromoted).toBe(false);
      expect(details!.isSponsoredSlot).toBe(false);
      expect(details!.isBusiness).toBe(false);
      expect(details!.deliveryAvailable).toBe(true);
      expect(details!.seller).toEqual({
        id: '17025631',
        name: 'Jarosław',
        isBusiness: false,
        isOnline: true,
        memberSince: '2013-10-20T00:17:40+02:00',
        lastSeen: '2026-09-17T18:59:42+02:00',
        avatarUrl: 'https://img.olx.pl/users/logo.png',
      });
      expect(details!.contactOptions).toEqual({
        chat: true,
        phone: true,
        negotiation: true,
        courier: false,
      });
    });

    it('extractPrerenderedOfferDetails parses direct raw JSON object literal and handles free/exchange/pathName fallback', () => {
      const freeState = createSamplePrerenderedState({
        id: 777,
        url: undefined,
        isHighlighted: true,
        isBusiness: true,
        price: { free: true, exchange: false, displayValue: 'Za darmo' },
        location: { pathName: 'Dolnośląskie, Wrocław' },
      });
      const freeHtml = `<script>window.__PRERENDERED_STATE__ = ${JSON.stringify(freeState)};</script>`;

      const freeDetails = extractPrerenderedOfferDetails(
        freeHtml,
        'olx.pl',
        'https://www.olx.pl/d/oferta/free-item-ID777.html'
      );
      expect(freeDetails).toBeDefined();
      expect(freeDetails!.url).toBe('https://www.olx.pl/d/oferta/free-item-ID777.html');
      expect(freeDetails!.price).toEqual({
        amount: null,
        currency: 'PLN',
        display: 'Za darmo',
        negotiable: false,
        free: true,
        exchange: false,
      });
      expect(freeDetails!.location.fullLocation).toBe('Dolnośląskie, Wrocław');
      expect(freeDetails!.isPromoted).toBe(true);
      expect(freeDetails!.isBusiness).toBe(true);

      const exchangeState = createSamplePrerenderedState({
        id: 888,
        price: { free: false, exchange: true },
        promotion: { top_ad: true },
      });
      const exchangeHtml = `<script>window.__PRERENDERED_STATE__=${JSON.stringify(exchangeState)}</script>`;
      const exchangeDetails = extractPrerenderedOfferDetails(
        exchangeHtml,
        'olx.ro',
        'https://www.olx.ro/fallback'
      );
      expect(exchangeDetails!.price).toEqual({
        amount: null,
        currency: 'RON',
        display: 'Exchange',
        negotiable: false,
        free: false,
        exchange: true,
      });
      expect(exchangeDetails!.isPromoted).toBe(true);
    });

    it('reuses HTML parsed during resolveOfferId for slug URLs without issuing a second HTML fetch', async () => {
      const state = createSamplePrerenderedState({ id: 1009487607 });
      const html = `<html><script>window.__PRERENDERED_STATE__=${JSON.stringify(JSON.stringify(state))}</script></html>`;

      mockRequester
        // 1. resolveOfferId HTML fetch
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: html,
        })
        // 2. Direct offer 403 WAF
        .mockResolvedValueOnce(createWaf403Response())
        // 3. Tier 1 search empty
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      const slugUrl = 'https://www.olx.pl/d/oferta/lenovo-t540p-CID99-ID16jHQb.html';
      const details = await adapter.getListingDetails(slugUrl, 'olx.pl');

      expect(details.id).toBe('1009487607');
      expect(details.title).toBe('Lenovo T540p i5 SSD 256GB 8GB');
      // Exact 3 HTTP calls: HTML once in resolveOfferId, direct 403, search empty — NO double HTML fetch
      expect(mockRequester).toHaveBeenCalledTimes(3);
      expect(mockRequester.mock.calls[0]![0].url).toBe(slugUrl);
      expect(mockRequester.mock.calls[1]![0].url).toBe(
        'https://www.olx.pl/api/v1/offers/1009487607'
      );
      expect(mockRequester.mock.calls[2]![0].url).toBe('https://www.olx.pl/api/v1/offers/');
    });

    it('fetches HTML on Tier 3 for -iid- URLs when direct returns 403 and search returns []', async () => {
      const state = createSamplePrerenderedState({ id: 1009487607 });
      const html = `<html><script>window.__PRERENDERED_STATE__=${JSON.stringify(state)}</script></html>`;
      const iidUrl = 'https://www.olx.pl/d/oferta/lenovo-t540p-iid-1009487607.html';

      mockRequester
        // 1. Direct offer 403 WAF
        .mockResolvedValueOnce(createWaf403Response())
        // 2. Tier 1 search empty
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        // 3. Tier 3 HTML fetch
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: html,
        });

      const details = await adapter.getListingDetails(iidUrl, 'olx.pl');

      expect(details.id).toBe('1009487607');
      expect(details.description).toBe('Laptop ThinkPad & ładowarka {braces} w zestawie.');
      expect(mockRequester).toHaveBeenCalledTimes(3);
      expect(mockRequester.mock.calls[2]![0].url).toBe(iidUrl);
      expect(mockRequester.mock.calls[2]![0].followRedirect).toBe(false);
    });
  });

  describe('Scenario 5: Error contracts', () => {
    it('rethrows direct 404 directly without attempting fallbacks', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 404,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Not found' }),
      });

      await expect(adapter.getListingDetails('123456', 'olx.pl')).rejects.toMatchObject({
        name: 'OlxApiError',
        statusCode: 404,
      });
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('rethrows direct 500 directly without attempting fallbacks', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 500,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Internal server error' }),
      });

      await expect(adapter.getListingDetails('123456', 'olx.pl')).rejects.toMatchObject({
        name: 'OlxApiError',
        statusCode: 500,
      });
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('rethrows OlxWafError when both direct endpoint and search fallback return 403', async () => {
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce(createWaf403Response());

      await expect(adapter.getListingDetails('123456', 'olx.pl')).rejects.toBeInstanceOf(
        OlxWafError
      );
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('throws OlxApiError(404) when direct returns 403 and search returns 200 empty without cache/HTML', async () => {
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      await expect(adapter.getListingDetails('123456', 'olx.pl')).rejects.toMatchObject({
        name: 'OlxApiError',
        statusCode: 404,
      });
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });
  });

  describe('Scenario 6: SSRF safety on Tier 3 HTML fallback', () => {
    it('never fetches non-OLX URLs containing -iid-12345 during Tier 3 HTML fallback', async () => {
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      const evilUrl = 'https://evil.example/item-iid-12345';
      await expect(adapter.getListingDetails(evilUrl, 'olx.pl')).rejects.toThrow(OlxApiError);

      expect(mockRequester).toHaveBeenCalledTimes(2);
      const requestedUrls = mockRequester.mock.calls.map((call) => String(call[0].url));
      expect(requestedUrls).toEqual([
        'https://www.olx.pl/api/v1/offers/12345',
        'https://www.olx.pl/api/v1/offers/',
      ]);
      expect(requestedUrls.some((url) => url.includes('evil.example'))).toBe(false);
    });

    it('rejects HTTPS off-domain redirects during Tier 3 HTML fallback without fetching the off-domain host', async () => {
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://evil.example/steal-data' },
          body: '',
        });

      try {
        await adapter.getListingDetails('https://www.olx.pl/d/oferta/item-iid-12345', 'olx.pl');
        expect.unreachable('Expected INVALID_LISTING_URL to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(OlxError);
        expect((error as OlxError).code).toBe('INVALID_LISTING_URL');
      }

      expect(mockRequester).toHaveBeenCalledTimes(3);
      const requestedUrls = mockRequester.mock.calls.map((call) => String(call[0].url));
      expect(requestedUrls.some((url) => url.includes('evil.example'))).toBe(false);
    });

    it('rejects HTTP protocol downgrade redirects to OLX hosts during Tier 3 HTML fallback without fetching the insecure URL', async () => {
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        .mockResolvedValueOnce({
          statusCode: 301,
          headers: { location: 'http://www.olx.pl/d/oferta/downgrade-iid-12345.html' },
          body: '',
        });

      try {
        await adapter.getListingDetails('https://www.olx.pl/d/oferta/item-iid-12345', 'olx.pl');
        expect.unreachable('Expected INVALID_LISTING_URL to be thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(OlxError);
        expect((error as OlxError).code).toBe('INVALID_LISTING_URL');
      }

      expect(mockRequester).toHaveBeenCalledTimes(3);
      const requestedUrls = mockRequester.mock.calls.map((call) => String(call[0].url));
      expect(requestedUrls.some((url) => url.startsWith('http://'))).toBe(false);
    });
  });

  describe('Edge-Case Hardening (CodeRabbit Review)', () => {
    it('continues scanning across multiple window.__PRERENDERED_STATE__ assignments when earlier objects lack state.ad.ad', () => {
      const validState = createSamplePrerenderedState({ id: 445566 });
      const html = [
        '<script>window.__PRERENDERED_STATE__ = {"categories":{"list":[]}};</script>',
        `<script>window.__PRERENDERED_STATE__ = ${JSON.stringify(JSON.stringify({ user: {} }))};</script>`,
        `<script>window.__PRERENDERED_STATE__ = ${JSON.stringify(validState)};</script>`,
      ].join('');

      const details = extractPrerenderedOfferDetails(html, 'olx.pl', 'https://www.olx.pl/fallback');
      expect(details?.id).toBe('445566');
    });

    it('rejects non-primitive ad.id and ad.user.id and omits empty/non-string seller fields cleanly', () => {
      const badAdIdHtml = `<script>window.__PRERENDERED_STATE__=${JSON.stringify({
        ad: { ad: { id: { nested: 1 }, title: 'Bad ID' } },
      })}</script>`;
      expect(extractPrerenderedOfferDetails(badAdIdHtml, 'olx.pl', 'https://www.olx.pl/fb')).toBeUndefined();

      const badUserHtml = `<script>window.__PRERENDERED_STATE__=${JSON.stringify(
        createSamplePrerenderedState({
          id: 555,
          user: { id: true, name: 'Bot', company_name: 'Acme' },
        })
      )}</script>`;
      const detailsBadUser = extractPrerenderedOfferDetails(badUserHtml, 'olx.pl', 'https://www.olx.pl/fb');
      expect(detailsBadUser?.id).toBe('555');
      expect(detailsBadUser?.seller).toBeUndefined();

      const emptySellerFieldsHtml = `<script>window.__PRERENDERED_STATE__=${JSON.stringify(
        createSamplePrerenderedState({
          id: 556,
          user: {
            id: 42,
            name: '   ',
            companyName: 123,
            company_name: '   ',
            created: '',
            lastSeen: null,
            photo: '',
            logo: 999,
          },
        })
      )}</script>`;
      const detailsCleanSeller = extractPrerenderedOfferDetails(
        emptySellerFieldsHtml,
        'olx.pl',
        'https://www.olx.pl/fb'
      );
      expect(detailsCleanSeller?.seller).toEqual({
        id: '42',
        name: 'OLX User',
        isBusiness: false,
      });
    });

    it('skips null/malformed candidate rows in search fallback and preserves full offerCache when search match lacks description', async () => {
      const fullOffer = createSampleAtlasOffer({
        id: 778899,
        title: 'Full Cached Offer',
        description: '<p>Full cached description</p>',
      });
      const incompleteMatch = {
        ...createSampleAtlasOffer({ id: 778899, title: 'Incomplete Search Match' }),
        description: undefined,
      };

      mockRequester
        // Populate offerCache with full offer via searchListings
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [fullOffer], metadata: { total_elements: 1 } }),
        })
        // Direct 403
        .mockResolvedValueOnce(createWaf403Response())
        // Tier 1 search returns null rows + incomplete match (no description)
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [null, { id: null }, incompleteMatch] }),
        });

      await adapter.searchListings({ query: 'full', domain: 'olx.pl' });
      const details = await adapter.getListingDetails('778899', 'olx.pl');

      // Preserved full cached description instead of overwriting offerCache with incomplete match
      expect(details.description).toBe('Full cached description');
      expect(details.title).toBe('Full Cached Offer');
    });

    it('falls back to normalized incomplete search match only when Tier 2 cache and Tier 3 HTML yield nothing', async () => {
      const incompleteMatch = {
        ...createSampleAtlasOffer({ id: 889900, title: 'Summary Only Offer' }),
        description: undefined,
      };

      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [null, { id: null }, incompleteMatch] }),
        });

      const details = await adapter.getListingDetails('889900', 'olx.pl');
      expect(details.id).toBe('889900');
      expect(details.title).toBe('Summary Only Offer');
      expect(details.description).toBe('');
    });

    it('compares large (>MAX_SAFE_INTEGER) and zero-padded numeric IDs without IEEE-754 precision loss', async () => {
      // 9007199254740993 vs 9007199254740992 have identical Number() values!
      const mismatchedLargeState = createSamplePrerenderedState({ id: '9007199254740992' });
      const htmlMismatch = `<script>window.__PRERENDERED_STATE__=${JSON.stringify(mismatchedLargeState)}</script>`;

      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: htmlMismatch,
        });

      await expect(
        adapter.getListingDetails('https://www.olx.pl/d/oferta/big-iid-9007199254740993.html', 'olx.pl')
      ).rejects.toMatchObject({ name: 'OlxApiError', statusCode: 404 });

      // Leading-zero padded numeric ID matches unpadded ID cleanly
      const paddedState = createSamplePrerenderedState({ id: '001009487607' });
      const htmlPadded = `<script>window.__PRERENDERED_STATE__=${JSON.stringify(paddedState)}</script>`;
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: htmlPadded,
        });

      const matched = await adapter.getListingDetails(
        'https://www.olx.pl/d/oferta/padded-iid-1009487607.html',
        'olx.pl'
      );
      expect(matched.id).toBe('001009487607');
    });

    it('supports Tier 3 HTML fallback for bare slugs after 5-minute cache TTL expires', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-11-20T12:00:00Z'));

      const state = createSamplePrerenderedState({ id: 1009487607 });
      const html = `<html><script>window.__PRERENDERED_STATE__=${JSON.stringify(state)}</script></html>`;

      mockRequester
        // 1st call: resolveOfferId fetches HTML -> direct 403 -> search empty -> Tier 2 hits prerenderedDetailsCache
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: html,
        })
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      const first = await adapter.getListingDetails('lenovo-t540p-ID16jHQb.html', 'olx.pl');
      expect(first.id).toBe('1009487607');
      expect(mockRequester).toHaveBeenCalledTimes(3);

      // Advance 6 minutes so prerenderedDetailsCache TTL (5m) and WAF cooldown expire,
      // while offerIdCache retains the resolved bare-slug URL metadata
      vi.advanceTimersByTime(6 * 60_000);

      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: html,
        });

      const second = await adapter.getListingDetails('lenovo-t540p-ID16jHQb.html', 'olx.pl');
      expect(second.id).toBe('1009487607');
      expect(mockRequester).toHaveBeenCalledTimes(6);
      expect(mockRequester.mock.calls[5]![0].url).toBe(
        'https://www.olx.pl/d/oferta/lenovo-t540p-ID16jHQb.html'
      );
    });

    it('rejects Tier 3 HTML fallback when redirect lands on a different OLX domain (finalDomain !== resolvedDomain)', async () => {
      const roState = createSamplePrerenderedState({ id: 1009487607 });
      const roHtml = `<html><script>window.__PRERENDERED_STATE__=${JSON.stringify(roState)}</script></html>`;

      mockRequester
        // Direct 403 on olx.pl
        .mockResolvedValueOnce(createWaf403Response())
        // Tier 1 search empty on olx.pl
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        })
        // Tier 3 HTML redirects from olx.pl -> olx.ro
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://www.olx.ro/d/oferta/cross-domain-iid-1009487607.html' },
          body: '',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: roHtml,
        });

      await expect(
        adapter.getListingDetails(
          'https://www.olx.pl/d/oferta/cross-domain-iid-1009487607.html',
          'olx.pl'
        )
      ).rejects.toMatchObject({ name: 'OlxApiError', statusCode: 404 });
      expect(mockRequester).toHaveBeenCalledTimes(4);
    });

    it('resolves offerId from an http:// -iid- URL while omitting listingUrl so Tier 3 HTML fetch is skipped cleanly', async () => {
      mockRequester
        .mockResolvedValueOnce(createWaf403Response())
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

      await expect(
        adapter.getListingDetails('http://www.olx.pl/d/oferta/insecure-iid-12345.html', 'olx.pl')
      ).rejects.toMatchObject({ name: 'OlxApiError', statusCode: 404 });

      expect(mockRequester).toHaveBeenCalledTimes(2);
      const requestedUrls = mockRequester.mock.calls.map((call) => String(call[0].url));
      expect(requestedUrls).toEqual([
        'https://www.olx.pl/api/v1/offers/12345',
        'https://www.olx.pl/api/v1/offers/',
      ]);
      expect(requestedUrls.some((url) => url.startsWith('http://'))).toBe(false);
    });
  });
});
