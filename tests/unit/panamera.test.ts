import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PanameraAdapter } from '../../src/adapters/panamera.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError, OlxError, OlxGeoBlockError } from '../../src/http/errors.js';
import type { PanameraItem } from '../../src/types/api.js';

describe('PanameraAdapter', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let adapter: PanameraAdapter;

  const mockPanameraItem: PanameraItem = {
    id: '1729384950',
    title: 'Maruti Suzuki Swift 2020 VXI',
    description: '<p>Well maintained car.<br/>Single owner.</p>',
    created_at: '2026-10-25T14:30:00+05:30',
    valid_to: '2026-11-25T14:30:00+05:30',
    user_id: '55667788',
    user_type: 'business',
    category_id: '84',
    package_id: 'featured_ad',
    status: {
      status: 'active',
    },
    price: {
      value: {
        raw: 550000,
        currency: {
          iso_4217: 'INR',
          pre: '₹',
        },
        display: '₹ 5,50,000',
      },
    },
    images: [
      {
        id: 'img1',
        url: 'https://apollo-singapore.akamaized.net/v1/files/img1/image',
        full: {
          url: 'https://apollo-singapore.akamaized.net/v1/files/img1/image;s=1080x1080',
        },
      },
      {
        id: 'img2',
        url: 'https://apollo-singapore.akamaized.net/v1/files/img2/image',
      },
    ],
    locations_resolved: {
      COUNTRY_level_name: 'India',
      ADMIN_LEVEL_1_name: 'Maharashtra',
      ADMIN_LEVEL_3_name: 'Mumbai',
      SUBLOCALITY_LEVEL_1_name: 'Andheri West',
    },
    locations: [
      {
        lat: 19.1136,
        lon: 72.8697,
      },
    ],
    parameters: [
      {
        key: 'year',
        name: 'Year',
        value: '2020',
        formatted_value: '2020',
      },
      {
        key: 'km_driven',
        name: 'KM driven',
        value: '35000',
        formatted_value: '35,000 km',
      },
    ],
  };

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
    });
    adapter = new PanameraAdapter(httpClient);
  });

  describe('Search listings (/api/relevance/v4/search)', () => {
    it('searches olx.in with proper query parameter translation', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [mockPanameraItem],
          metadata: { total_ads: 42 },
        }),
      });

      const result = await adapter.searchListings({
        domain: 'olx.in',
        query: 'swift car',
        minPrice: 300000,
        maxPrice: 600000,
        sortBy: 'price_asc',
        limit: 10,
        offset: 20,
        categoryId: '84',
      });

      expect(result.domain).toBe('olx.in');
      expect(result.totalCount).toBe(42);
      expect(result.returnedCount).toBe(1);
      expect(result.listings[0]!.id).toBe('1729384950');
      expect(result.listings[0]!.title).toBe('Maruti Suzuki Swift 2020 VXI');
      expect(result.listings[0]!.price.amount).toBe(550000);
      expect(result.listings[0]!.price.currency).toBe('INR');
      expect(result.listings[0]!.price.display).toBe('₹ 5,50,000');
      expect(result.listings[0]!.location.city).toBe('Mumbai');
      expect(result.listings[0]!.location.district).toBe('Andheri West');
      expect(result.listings[0]!.location.region).toBe('Maharashtra');
      expect(result.listings[0]!.isPromoted).toBe(true);
      expect(result.listings[0]!.isBusiness).toBe(true);
      expect(result.listings[0]!.seller?.id).toBe('55667788');

      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://www.olx.in/api/relevance/v4/search');
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.query).toBe('swift car');
      expect(searchParams.location).toBe('1000001');
      expect(searchParams.size).toBe(10);
      expect(searchParams.page).toBe(2);
      expect(searchParams.sorting).toBe('asc-price');
      expect(searchParams.price).toBe('300000_to_600000');
      expect(searchParams.category).toBe('84');
    });

    it('searches olx.co.id with default Indonesian location and supports excludePromoted & titleOnly', async () => {
      const organicItem: PanameraItem = {
        ...mockPanameraItem,
        id: '9001',
        title: 'Honda Beat 2022 Murah',
        package_id: null,
        price: {
          value: {
            raw: 15000000,
            currency: { iso_4217: 'IDR' },
            display: 'Rp 15.000.000',
          },
        },
      };
      const promotedItem: PanameraItem = {
        ...organicItem,
        id: '9002',
        title: 'Honda Beat 2023 Promoted',
        package_id: 'boost_1',
      };
      const unrelatedTitleItem: PanameraItem = {
        ...organicItem,
        id: '9003',
        title: 'Yamaha NMAX 2022',
      };

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [organicItem, promotedItem, unrelatedTitleItem],
          metadata: { total_ads: 3 },
        }),
      });

      const result = await adapter.searchListings({
        domain: 'olx.co.id',
        query: 'Honda Beat',
        sortBy: 'relevance',
        excludePromoted: true,
        titleOnly: true,
      });

      expect(result.domain).toBe('olx.co.id');
      expect(result.listings).toHaveLength(1);
      expect(result.listings[0]!.id).toBe('9001');
      expect(result.listings[0]!.price.currency).toBe('IDR');

      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://www.olx.co.id/api/relevance/v4/search');
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.location).toBe('2000001');
      expect(searchParams.sorting).toBe('relevance-score');
      expect(searchParams.size).toBe(50);
    });

    it('aligns Panamera pagination window with requested offset=10, limit=10 when client filtering sets fetchSize=50', async () => {
      const items: PanameraItem[] = Array.from({ length: 25 }, (_, idx) => ({
        ...mockPanameraItem,
        id: String(5000 + idx),
        title: `Swift Offer #${idx}`,
        package_id: null,
      }));

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: items,
          metadata: { total_ads: 25 },
        }),
      });

      const result = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        limit: 10,
        offset: 10,
        excludePromoted: true,
      });

      const searchParams = mockRequester.mock.calls[0]![0].searchParams as Record<string, unknown>;
      expect(searchParams.page).toBe(0);
      expect(searchParams.size).toBe(50);
      expect(result.offset).toBe(10);
      expect(result.listings).toHaveLength(10);
      expect(result.listings[0]!.id).toBe('5010');
      expect(result.listings[9]!.id).toBe('5019');
    });

    it('fetches next page when unfiltered offset and limit cross a page boundary', async () => {
      const makeItems = (start: number, count: number): PanameraItem[] =>
        Array.from({ length: count }, (_, idx) => ({
          ...mockPanameraItem,
          id: String(6000 + start + idx),
          title: `Car #${start + idx}`,
          package_id: null,
        }));

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: makeItems(0, 10),
            metadata: { total_ads: 25 },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: makeItems(10, 10),
            metadata: { total_ads: 25 },
          }),
        });

      const result = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Car',
        limit: 10,
        offset: 5,
      });

      expect(mockRequester).toHaveBeenCalledTimes(2);
      expect(mockRequester.mock.calls[0]![0].searchParams).toMatchObject({ page: 0, size: 10 });
      expect(mockRequester.mock.calls[1]![0].searchParams).toMatchObject({ page: 1, size: 10 });
      expect(result.listings).toHaveLength(10);
      expect(result.listings[0]!.id).toBe('6005');
      expect(result.listings[9]!.id).toBe('6014');
    });

    it('matches excludeTerms against raw description in summary pass and after includeDetails enrichment while dropping null-price items under price bounds', async () => {
      // 1. Summary pass: excludeTerms filters raw description while keeping description omitted on NormalizedListingSummary
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              ...mockPanameraItem,
              id: '7001',
              title: 'Swift Clean',
              description: '<p>Mint condition</p>',
              package_id: null,
            },
            {
              ...mockPanameraItem,
              id: '7002',
              title: 'Swift Deal',
              description: '<p>Accident damage, salvage parts</p>',
              package_id: null,
            },
            {
              ...mockPanameraItem,
              id: '7003',
              title: 'Swift Free Giveaway',
              description: '<p>Mint condition</p>',
              package_id: null,
              price: undefined,
            },
          ],
          metadata: { total_ads: 3 },
        }),
      });

      const summaryFiltered = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        minPrice: 1000,
        excludeTerms: ['salvage'],
      });

      expect(mockRequester.mock.calls[0]![0].searchParams).toMatchObject({ size: 50 });
      expect(summaryFiltered.listings.map((l) => l.id)).toEqual(['7001']);
      expect('description' in summaryFiltered.listings[0]!).toBe(false);
      expect(summaryFiltered.totalCount).toBe(1);
      expect(summaryFiltered.upstreamTotalCount).toBe(3);
      expect(summaryFiltered.totalCountScope).toBe('filtered_exact');

      // 2. Post-enrichment excludeTerms drop decrements totalCount when initial summary lacked description
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                ...mockPanameraItem,
                id: '7004',
                title: 'Swift Undescribed',
                description: undefined,
                package_id: null,
              },
              {
                ...mockPanameraItem,
                id: '7005',
                title: 'Swift Inline OK',
                description: '<p>Well maintained</p>',
                package_id: null,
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
                ...mockPanameraItem,
                id: '7004',
                title: 'Swift Undescribed',
                description: '<p>Engine salvage only</p>',
                package_id: null,
              },
            ],
          }),
        });

      const enrichedFiltered = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        excludeTerms: ['salvage'],
        includeDetails: true,
        limit: 10,
      });

      expect(enrichedFiltered.listings.map((l) => l.id)).toEqual(['7005']);
      expect(enrichedFiltered.totalCount).toBe(1);
      expect(enrichedFiltered.upstreamTotalCount).toBe(2);
      expect(enrichedFiltered.totalCountScope).toBe('filtered_exact');
    });

    it('falls back to /item/item-iid-{id} when title contains only non-Latin characters', () => {
      const hindiItem: PanameraItem = {
        ...mockPanameraItem,
        id: '1729384950',
        title: 'मारुति सुजुकी स्विफ्ट',
      };
      const summary = adapter.normalizeItemSummary(hindiItem, 'olx.in');
      expect(summary.url).toBe('https://www.olx.in/item/item-iid-1729384950');
    });

    it('rejects non-numeric cityId, regionId, and categoryId with INVALID_PARAMETERS without issuing HTTP requests', async () => {
      const invalidCases: Array<{
        field: 'cityId' | 'regionId' | 'categoryId';
        value: string | number;
      }> = [
        { field: 'cityId', value: 'mumbai' },
        { field: 'cityId', value: '-5' },
        { field: 'cityId', value: 0 },
        { field: 'cityId', value: -5 },
        { field: 'cityId', value: 12.5 },
        { field: 'regionId', value: 'maharashtra' },
        { field: 'regionId', value: '' },
        { field: 'regionId', value: -1 },
        { field: 'categoryId', value: 'electronics/phones' },
        { field: 'categoryId', value: 'abc123' },
        { field: 'categoryId', value: 0 },
      ];

      for (const { field, value } of invalidCases) {
        await expect(
          adapter.searchListings({
            domain: 'olx.in',
            query: 'phone',
            [field]: value,
          })
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof OlxError && err.code === 'INVALID_PARAMETERS'
        );
      }

      expect(mockRequester).not.toHaveBeenCalled();

      // Valid digit-only string and positive integer IDs succeed
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [], metadata: { total_ads: 0 } }),
      });
      await adapter.searchListings({
        domain: 'olx.in',
        cityId: '4058877',
        regionId: 2001,
        categoryId: 84,
      });
      expect(mockRequester).toHaveBeenCalledTimes(1);
      expect(mockRequester.mock.calls[0]![0].searchParams).toMatchObject({
        location: '4058877',
        category: 84,
      });
    });

    it('post-filters condition, sellerType, and deliveryOnly with accurate totalCount and totalCountScope (including includeDetails)', async () => {
      const makeConditionItem = (
        id: string,
        opts: { condition?: 'new' | 'used'; userType?: string; omitParams?: boolean }
      ): PanameraItem => ({
        ...mockPanameraItem,
        id,
        title: `Phone ${id}`,
        package_id: null,
        user_type: opts.userType ?? 'regular',
        parameters: opts.omitParams
          ? undefined
          : opts.condition
            ? [{ key: 'condition', name: 'Condition', value: opts.condition }]
            : [],
      });

      // 1. condition + sellerType filtering on summary pass (size=50, filtered_exact)
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            makeConditionItem('8001', { condition: 'new', userType: 'regular' }),
            makeConditionItem('8002', { condition: 'used', userType: 'regular' }),
            makeConditionItem('8003', { condition: 'new', userType: 'business' }),
            makeConditionItem('8004', { condition: 'new', userType: 'dealer' }),
          ],
          metadata: { total_ads: 4 },
        }),
      });

      const privateNew = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Phone',
        condition: 'new',
        sellerType: 'private',
        limit: 10,
      });
      expect(mockRequester.mock.calls[0]![0].searchParams).toMatchObject({ size: 50 });
      expect(privateNew.listings.map((l) => l.id)).toEqual(['8001']);
      expect(privateNew.totalCount).toBe(1);
      expect(privateNew.upstreamTotalCount).toBe(4);
      expect(privateNew.totalCountScope).toBe('filtered_exact');

      // 2. sellerType='business' matches both 'business' and 'dealer'
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            makeConditionItem('8011', { condition: 'new', userType: 'regular' }),
            makeConditionItem('8012', { condition: 'used', userType: 'business' }),
            makeConditionItem('8013', { condition: 'new', userType: 'dealer' }),
          ],
          metadata: { total_ads: 3 },
        }),
      });

      const businessOnly = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Phone',
        sellerType: 'business',
      });
      expect(businessOnly.listings.map((l) => l.id)).toEqual(['8012', '8013']);
      expect(businessOnly.totalCount).toBe(2);
      expect(businessOnly.upstreamTotalCount).toBe(3);
      expect(businessOnly.totalCountScope).toBe('filtered_exact');

      // 3. deliveryOnly filters cleanly when Panamera items lack delivery
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [makeConditionItem('8021', { condition: 'new' })],
          metadata: { total_ads: 1 },
        }),
      });

      const deliveryOnlyRes = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Phone',
        deliveryOnly: true,
      });
      expect(deliveryOnlyRes.listings).toEqual([]);
      expect(deliveryOnlyRes.totalCount).toBe(0);
      expect(deliveryOnlyRes.upstreamTotalCount).toBe(1);
      expect(deliveryOnlyRes.totalCountScope).toBe('filtered_exact');

      // 4. includeDetails=true with omitted summary parameters resolves condition post-enrichment
      // and downgrades totalCountScope to 'filtered_window' when matchedAfterFilterCount > slicedCount
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              makeConditionItem('8031', { omitParams: true }),
              makeConditionItem('8032', { omitParams: true }),
            ],
            metadata: { total_ads: 2 },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [makeConditionItem('8031', { condition: 'used' })],
          }),
        });

      const detailsWindowRes = await adapter.searchListings({
        domain: 'olx.in',
        query: 'Phone',
        condition: 'new',
        includeDetails: true,
        limit: 1,
      });
      expect(detailsWindowRes.listings).toEqual([]);
      expect(detailsWindowRes.totalCount).toBe(1);
      expect(detailsWindowRes.upstreamTotalCount).toBe(2);
      expect(detailsWindowRes.totalCountScope).toBe('filtered_window');
    });
  });

  describe('Listing details (/api/v2/items)', () => {
    it('fetches and normalizes listing details for an item and auto-detects domain from URL', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [mockPanameraItem],
        }),
      });

      const details = await adapter.getListingDetails(
        'https://www.olx.in/item/maruti-suzuki-swift-iid-1729384950',
        'olx.pl'
      );

      expect(details.domain).toBe('olx.in');
      expect(details.id).toBe('1729384950');
      expect(details.description).toBe('Well maintained car.\nSingle owner.');
      expect(details.photos[0]).toBe(
        'https://apollo-singapore.akamaized.net/v1/files/img1/image;s=1080x1080'
      );
      expect(details.parameters.length).toBe(2);
      expect(details.parameters[0]!.name).toBe('Year');
      expect(details.parameters[0]!.value).toBe('2020');
      expect(details.status).toBe('active');

      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://www.olx.in/api/v2/items');
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.ids).toBe('1729384950');
    });

    it('throws OlxApiError (404) if item array is empty', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [],
        }),
      });

      await expect(adapter.getListingDetails('non-existent-id', 'olx.in')).rejects.toThrow(
        OlxApiError
      );
    });
  });

  describe('Seller listings (/api/v2/users/{id}/items)', () => {
    it('fetches listings for a specific seller', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [mockPanameraItem],
          metadata: { total_ads: 15 },
        }),
      });

      const result = await adapter.getSellerListings({
        userId: '55667788',
        domain: 'olx.in',
        limit: 10,
        offset: 0,
      });

      expect(result.domain).toBe('olx.in');
      expect(result.totalCount).toBe(15);
      expect(result.listings.length).toBe(1);

      const callArgs = mockRequester.mock.calls[0]![0];
      expect(callArgs.url).toBe('https://www.olx.in/api/v2/users/55667788/items');
      const searchParams = callArgs.searchParams as Record<string, unknown>;
      expect(searchParams.limit).toBe(10);
      expect(searchParams.offset).toBe(0);
    });
  });

  describe('OlxGeoBlockError detection', () => {
    it('throws OlxGeoBlockError when Akamai HTML challenge is returned for olx.in', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<!DOCTYPE html><html><head><title>Access Denied - Akamai</title></head><body>Reference-number 1234</body></html>',
      });

      await expect(
        adapter.searchListings({
          domain: 'olx.in',
          query: 'laptop',
        })
      ).rejects.toThrow(OlxGeoBlockError);

      try {
        mockRequester.mockResolvedValueOnce({
          statusCode: 403,
          headers: { 'content-type': 'text/html' },
          body: '<!DOCTYPE html><html><head><title>Access Denied - Akamai</title></head><body>Reference-number 1234</body></html>',
        });
        await adapter.searchListings({
          domain: 'olx.in',
          query: 'laptop',
        });
      } catch (err) {
        expect(err).toBeInstanceOf(OlxGeoBlockError);
        const geoErr = err as OlxGeoBlockError;
        expect(geoErr.domain).toBe('olx.in');
        expect(geoErr.code).toBe('OLX_GEO_BLOCKED');
        expect(geoErr.message).toContain('OLX_PROXY_URL');
      }
    });

    it('throws OlxGeoBlockError when HTML challenge is returned for olx.co.id in getListingDetails', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<html><body>Cloudflare / Akamai Block reference-number</body></html>',
      });

      await expect(adapter.getListingDetails('12345', 'olx.co.id')).rejects.toThrow(
        OlxGeoBlockError
      );
    });

    it('detects uppercase AkamaiGHost HTML challenge (<HTML><HEAD><TITLE>Access Denied</TITLE>) for olx.in', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<HTML><HEAD>\n<TITLE>Access Denied</TITLE>\n</HEAD><BODY>\n<H1>Access Denied</H1>\nYou don\'t have permission to access "http://www.olx.in/api/relevance/v4/search" on this server.<P>\nReference&#32;&#35;18&#46;12345\n</BODY></HTML>',
      });

      await expect(
        adapter.searchListings({
          domain: 'olx.in',
          query: 'laptop',
        })
      ).rejects.toThrow(OlxGeoBlockError);
    });

    it('detects uppercase HTML challenge for olx.co.id and throws OlxGeoBlockError', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 403,
        headers: { 'content-type': 'text/html' },
        body: '<HTML><BODY><TITLE>ACCESS DENIED</TITLE></BODY></HTML>',
      });

      await expect(
        adapter.searchListings({
          domain: 'olx.co.id',
          query: 'laptop',
        })
      ).rejects.toThrow(OlxGeoBlockError);
    });
  });
});
