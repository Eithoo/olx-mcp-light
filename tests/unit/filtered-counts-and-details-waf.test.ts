import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../../src/adapters/base.js';
import { AtlasV1Adapter } from '../../src/adapters/atlas-v1.js';
import { PanameraAdapter } from '../../src/adapters/panamera.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxAuthError, OlxGeoBlockError, OlxWafError } from '../../src/http/errors.js';
import type { AtlasOffer, PanameraItem } from '../../src/types/api.js';
import type {
  BasicSearchResult,
  BatchQueryBreakdown,
  DomainSearchSummary,
  NormalizedListingDetails,
  NormalizedMultiSearchResult,
  NormalizedSearchResult,
  TotalCountScope,
} from '../../src/types/domain.js';

function createWaf403HtmlResponse() {
  return {
    statusCode: 403,
    headers: { 'content-type': 'text/html' },
    body: '<!DOCTYPE html><html><head><title>403 Forbidden</title></head><body><h1>CloudFront WAF Challenge</h1></body></html>',
  };
}

function createAtlasOffer(
  id: number,
  overrides: Partial<AtlasOffer> = {}
): AtlasOffer {
  const hasDescriptionOverride = Object.prototype.hasOwnProperty.call(
    overrides,
    'description'
  );
  return {
    id,
    title: `ThinkPad T480 #${id}`,
    url: `https://www.olx.pl/d/oferta/thinkpad-t480-ID${id}.html`,
    created_time: '2026-10-20T10:00:00+02:00',
    ...(hasDescriptionOverride ? {} : { description: `<p>Full description for ${id}</p>` }),
    business: false,
    photos: [{ link: `https://img.olx.pl/v1/files/${id}-{width}x{height}.jpg` }],
    params: [
      {
        key: 'price',
        name: 'Cena',
        type: 'price',
        value: {
          value: 1000,
          currency: 'PLN',
          label: '1 000 zł',
        },
      },
    ],
    location: {
      city: { id: 10, name: 'Warszawa' },
      region: { id: 30, name: 'Mazowieckie' },
    },
    ...overrides,
  };
}

function createPanameraItem(
  id: string,
  overrides: Partial<PanameraItem> = {}
): PanameraItem {
  const hasDescriptionOverride = Object.prototype.hasOwnProperty.call(
    overrides,
    'description'
  );
  return {
    id,
    title: `Swift Car #${id}`,
    ...(hasDescriptionOverride ? {} : { description: `<p>Panamera description ${id}</p>` }),
    created_at: '2026-10-25T14:30:00+05:30',
    user_id: '55667788',
    user_type: 'private',
    category_id: '84',
    package_id: null,
    price: {
      value: {
        raw: 500000,
        currency: { iso_4217: 'INR', pre: '₹' },
        display: '₹ 5,00,000',
      },
    },
    images: [
      {
        id: `img-${id}`,
        full: { url: `https://apollo-singapore.akamaized.net/v1/files/${id}/image;s=1080x1080` },
      },
    ],
    locations_resolved: {
      ADMIN_LEVEL_1_name: 'Maharashtra',
      ADMIN_LEVEL_3_name: 'Mumbai',
    },
    ...overrides,
  };
}

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('Milestone 2: Filtered Counts, Partial WAF Details & Multi-Region Propagation', () => {
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let atlas: AtlasV1Adapter;
  let panamera: PanameraAdapter;
  let registry: AdapterRegistry;

  beforeEach(() => {
    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
      maxRetries: 0,
    });
    atlas = new AtlasV1Adapter(httpClient);
    panamera = new PanameraAdapter(httpClient);
    registry = new AdapterRegistry(httpClient);
  });

  afterEach(() => {
    vi.useRealTimers();
    httpClient.destroy();
  });

  describe('1. AtlasV1Adapter filtered totalCount, upstreamTotalCount & totalCountScope', () => {
    it('omits upstreamTotalCount and totalCountScope on unfiltered search and preserves raw upstream total', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [createAtlasOffer(1), createAtlasOffer(2)],
          metadata: { visible_total_count: 1450, total_elements: 2000 },
          links: { next: { href: 'https://www.olx.pl/api/v1/offers/?offset=20' } },
        }),
      });

      const result = await atlas.searchListings({ query: 'thinkpad', domain: 'olx.pl' });

      expect(result.totalCount).toBe(1450);
      expect(result.returnedCount).toBe(2);
      expect('upstreamTotalCount' in result).toBe(false);
      expect('totalCountScope' in result).toBe(false);
    });

    it('emits filtered_exact when offset === 0, links: {} has no next, and not partial (titleOnly + excludePromoted)', async () => {
      const offers = [
        createAtlasOffer(10, { title: 'ThinkPad T480 i5' }),
        createAtlasOffer(11, { title: 'ThinkPad T480 promoted', promotion: { highlighted: true } }),
        createAtlasOffer(12, { title: 'MacBook Pro sleeve for ThinkPad T480' }),
        createAtlasOffer(13, { title: 'ThinkPad T480 i7' }),
      ];

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: offers,
          metadata: { visible_total_count: 42, promoted: [2] },
          links: {},
        }),
      });

      const result = await atlas.searchListings({
        query: 'ThinkPad T480',
        domain: 'olx.pl',
        titleOnly: true,
        excludePromoted: true,
        limit: 1,
      });

      // Matched after filter: #10 and #13 (2 total), sliced to limit=1
      expect(result.returnedCount).toBe(1);
      expect(result.totalCount).toBe(2);
      expect(result.upstreamTotalCount).toBe(42);
      expect(result.totalCountScope).toBe('filtered_exact');
    });

    it('emits filtered_exact when links is omitted and visible_total_count <= offers.length', async () => {
      const offers = [
        createAtlasOffer(20, { title: 'ThinkPad T480 organic' }),
        createAtlasOffer(21, { title: 'Docking station' }),
      ];

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: offers,
          metadata: { visible_total_count: 2 },
        }),
      });

      const result = await atlas.searchListings({
        query: 'ThinkPad',
        domain: 'olx.pl',
        titleOnly: true,
      });

      expect(result.totalCount).toBe(1);
      expect(result.upstreamTotalCount).toBe(2);
      expect(result.totalCountScope).toBe('filtered_exact');
    });

    it('emits filtered_window when links.next is present even at offset === 0', async () => {
      const offers = [
        createAtlasOffer(30, { title: 'ThinkPad T480' }),
        createAtlasOffer(31, { title: 'ThinkPad case' }),
      ];

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: offers,
          metadata: { visible_total_count: 180 },
          links: { next: { href: 'https://www.olx.pl/api/v1/offers/?offset=50' } },
        }),
      });

      const result = await atlas.searchListings({
        query: 'ThinkPad T480',
        domain: 'olx.pl',
        titleOnly: true,
      });

      expect(result.totalCount).toBe(1);
      expect(result.upstreamTotalCount).toBe(180);
      expect(result.totalCountScope).toBe('filtered_window');
    });

    it('emits filtered_window when offset > 0 even if links.next is absent', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [createAtlasOffer(40, { title: 'ThinkPad T480' })],
          metadata: { visible_total_count: 5 },
          links: {},
        }),
      });

      const result = await atlas.searchListings({
        query: 'ThinkPad',
        domain: 'olx.pl',
        titleOnly: true,
        offset: 5,
      });

      expect(result.totalCount).toBe(1);
      expect(result.upstreamTotalCount).toBe(5);
      expect(result.totalCountScope).toBe('filtered_window');
    });

    it('emits filtered_window when links is omitted and visible_total_count > offers.length', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [createAtlasOffer(50, { title: 'ThinkPad T480' })],
          metadata: { visible_total_count: 25 },
        }),
      });

      const result = await atlas.searchListings({
        query: 'ThinkPad',
        domain: 'olx.pl',
        titleOnly: true,
      });

      expect(result.totalCount).toBe(1);
      expect(result.upstreamTotalCount).toBe(25);
      expect(result.totalCountScope).toBe('filtered_window');
    });

    it('filters converted-currency minPrice/maxPrice accurately and downgrades scope to filtered_window if postEnrichmentDropped > 0 beyond slice', async () => {
      // olx.pt EUR -> PLN rate is ~4.29: 100 EUR = 429 PLN (in [100, 500]), 115 EUR = 494 PLN (in [100, 500])
      // 200 EUR = 858 PLN (outside [100, 500])
      const ptOffer1 = createAtlasOffer(60, {
        url: 'https://www.olx.pt/d/anuncio/laptop-ID60.html',
        description: undefined,
        params: [
          {
            key: 'price',
            name: 'Preço',
            type: 'price',
            value: { value: 100, currency: 'EUR', label: '100 €' },
          },
        ],
      });
      const ptOffer2 = createAtlasOffer(61, {
        url: 'https://www.olx.pt/d/anuncio/laptop-ID61.html',
        params: [
          {
            key: 'price',
            name: 'Preço',
            type: 'price',
            value: { value: 115, currency: 'EUR', label: '115 €' },
          },
        ],
      });
      const ptOffer3 = createAtlasOffer(62, {
        url: 'https://www.olx.pt/d/anuncio/laptop-ID62.html',
        params: [
          {
            key: 'price',
            name: 'Preço',
            type: 'price',
            value: { value: 120, currency: 'EUR', label: '120 €' },
          },
        ],
      });

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [ptOffer1, ptOffer2, ptOffer3],
            metadata: { visible_total_count: 3 },
            links: {},
          }),
        })
        // Direct detail probe for offer 60 returns updated higher price outside converted maxPrice=500 PLN
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: createAtlasOffer(60, {
              url: 'https://www.olx.pt/d/anuncio/laptop-ID60.html',
              description: '<p>Updated price</p>',
              params: [
                {
                  key: 'price',
                  name: 'Preço',
                  type: 'price',
                  value: { value: 200, currency: 'EUR', label: '200 €' },
                },
              ],
            }),
          }),
        });

      // Limit 1 drops offer 61/62 beyond slice; then post-enrichment drops offer 60 -> 0 returned, matchedAfterFilterCount(2) > slicedCount(1)
      const result = await atlas.searchListings({
        domain: 'olx.pt',
        currency: 'PLN',
        minPrice: 100,
        maxPrice: 500,
        includeDetails: true,
        limit: 1,
      });

      expect(result.returnedCount).toBe(0);
      // 100 EUR (429 PLN) and 115 EUR (494 PLN) matched initially (2), 120 EUR (515 PLN) excluded; 1 dropped post-enrichment
      expect(result.totalCount).toBe(1);
      expect(result.upstreamTotalCount).toBe(3);
      expect(result.totalCountScope).toBe('filtered_window');
    });

    it('drops listings matching excludeTerms after includeDetails enrichment, decrementing totalCount and downgrading scope when sliced', async () => {
      // Offer 70 lacks inline description in search response; detail response reveals excluded term
      const offers = [
        createAtlasOffer(70, { title: 'ThinkPad T480 #70', description: undefined }),
        createAtlasOffer(71, { title: 'ThinkPad T480 #71', description: '<p>Clean unit</p>' }),
      ];

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: offers,
            metadata: { visible_total_count: 2 },
            links: {},
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: createAtlasOffer(70, {
              description: '<p>Screen is broken and needs replacement</p>',
            }),
          }),
        });

      const slicedResult = await atlas.searchListings({
        domain: 'olx.pl',
        query: 'ThinkPad',
        excludeTerms: ['broken'],
        includeDetails: true,
        limit: 1,
      });

      // Initially 2 matched, sliced to 1 (#70), then #70 dropped post-enrichment -> totalCount decrements 2 -> 1 and scope becomes filtered_window
      expect(slicedResult.returnedCount).toBe(0);
      expect(slicedResult.totalCount).toBe(1);
      expect(slicedResult.upstreamTotalCount).toBe(2);
      expect(slicedResult.totalCountScope).toBe('filtered_window');

      // When not sliced (limit >= matched), post-enrichment drop leaves exact totalCount and filtered_exact
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: offers,
            metadata: { visible_total_count: 2 },
            links: {},
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: createAtlasOffer(70, {
              description: '<p>Screen is broken and needs replacement</p>',
            }),
          }),
        });

      const exactResult = await atlas.searchListings({
        domain: 'olx.pl',
        query: 'ThinkPad',
        excludeTerms: ['broken'],
        includeDetails: true,
        limit: 10,
      });

      expect(exactResult.returnedCount).toBe(1);
      expect(exactResult.listings.map((l) => l.id)).toEqual(['71']);
      expect(exactResult.totalCount).toBe(1);
      expect(exactResult.upstreamTotalCount).toBe(2);
      expect(exactResult.totalCountScope).toBe('filtered_exact');
    });
  });

  describe('2. AtlasV1Adapter includeDetails chunk-1 race mitigation & partial WAF recovery', () => {
    it('probes first entry lacking inline description singly; 403 HTML engages directOfferBlockedUntil without tripping olx.pl wafState', async () => {
      const offers = [
        createAtlasOffer(101, { description: undefined }),
        createAtlasOffer(102, { description: undefined }),
        createAtlasOffer(103, { description: undefined }),
      ];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        if (url === 'https://www.olx.pl/api/v1/offers/' && sp?.limit === 20) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: offers, metadata: { visible_total_count: 3 } }),
          };
        }
        if (url === 'https://www.olx.pl/api/v1/offers/101') {
          return createWaf403HtmlResponse();
        }
        if (url === 'https://www.olx.pl/api/v1/offers/' && sp?.query) {
          const id = Number(sp.query);
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [createAtlasOffer(id, { description: `<p>Fallback description ${id}</p>` })],
            }),
          };
        }
        throw new Error(`Unexpected request to ${url}`);
      });

      const result = await atlas.searchListings({
        domain: 'olx.pl',
        includeDetails: true,
      });

      expect(result.partial).toBeUndefined();
      expect(result.wafError).toBeUndefined();
      expect(result.listings).toHaveLength(3);
      expect((result.listings[0] as NormalizedListingDetails).description).toBe(
        'Fallback description 101'
      );
      expect((result.listings[1] as NormalizedListingDetails).description).toBe(
        'Fallback description 102'
      );
      expect((result.listings[2] as NormalizedListingDetails).description).toBe(
        'Fallback description 103'
      );

      // Direct /offers/{id} was probed ONLY once (for 101); 102 and 103 skipped direct endpoint
      const directCalls = mockRequester.mock.calls.filter(([req]) =>
        /\/api\/v1\/offers\/\d+$/.test(String(req.url))
      );
      expect(directCalls).toHaveLength(1);
      expect(directCalls[0]![0].url).toBe('https://www.olx.pl/api/v1/offers/101');

      // olx.pl domain-wide WAF breaker must NOT be tripped by the direct /offers/{id} 403 probe
      expect(httpClient.getWafStatus('olx.pl').blocked).toBe(false);
    });

    it('stops remaining batches on mid-enrichment OlxWafError, preserves enriched items, falls back to summaries, and sets partial + filtered_window', async () => {
      // Offer 200 has inline description; 201..207 lack description.
      // Probe runs on 201 (direct returns 200). Remaining indices [202, 203, 204, 205, 206] = batch 1 (size 5), [207] = batch 2.
      // Item 203 fails with 403 HTML on direct AND 403 HTML on Tier-1 search fallback (WAF trips on Tier-1).
      // Batch 2 (offer 207) must NOT be called at all.
      const offers = Array.from({ length: 8 }, (_, idx) =>
        createAtlasOffer(200 + idx, {
          title: `ThinkPad T480 #${200 + idx}`,
          description: idx === 0 ? '<p>Inline #200</p>' : undefined,
        })
      );

      const requestedIds: string[] = [];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        if (url === 'https://www.olx.pl/api/v1/offers/' && sp?.query === 'ThinkPad') {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: offers,
              metadata: { visible_total_count: 8 },
              links: {},
            }),
          };
        }
        const directMatch = url.match(/\/api\/v1\/offers\/(\d+)$/);
        if (directMatch) {
          const id = directMatch[1]!;
          requestedIds.push(id);
          if (id === '203') {
            return createWaf403HtmlResponse();
          }
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: createAtlasOffer(Number(id), { description: `<p>Enriched #${id}</p>` }),
            }),
          };
        }
        if (url === 'https://www.olx.pl/api/v1/offers/' && sp?.query === '203') {
          return createWaf403HtmlResponse();
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        };
      });

      const result = await atlas.searchListings({
        query: 'ThinkPad',
        domain: 'olx.pl',
        titleOnly: true,
        includeDetails: true,
      });

      expect(result.partial).toBe(true);
      expect(result.wafError).toBeDefined();
      expect(result.wafError?.code).toBe('OLX_WAF_BLOCKED');
      expect(result.totalCountScope).toBe('filtered_window');
      expect(result.totalCount).toBe(8);
      expect(result.upstreamTotalCount).toBe(8);
      expect(result.listings).toHaveLength(8);

      // Enriched items preserved (#200 inline, #201 probe, #202)
      expect((result.listings[0] as NormalizedListingDetails).description).toBe('Inline #200');
      expect((result.listings[1] as NormalizedListingDetails).description).toBe('Enriched #201');
      expect((result.listings[2] as NormalizedListingDetails).description).toBe('Enriched #202');

      // Failed item #203 and skipped batch-2 item #207 fall back to summary details (empty description)
      expect((result.listings[3] as NormalizedListingDetails).description).toBe('');
      expect((result.listings[7] as NormalizedListingDetails).description).toBe('');
      expect(result.listings[7]!.id).toBe('207');

      // Batch 2 (207) was never requested
      expect(requestedIds).not.toContain('207');
    });

    it('preserves earlier inline items and skips remaining batches if the chunk-1 probe itself hits OlxWafError', async () => {
      const offers = [
        createAtlasOffer(250, { description: '<p>Inline #250</p>' }),
        createAtlasOffer(251, { description: undefined }),
        createAtlasOffer(252, { description: undefined }),
      ];
      const requestedDirectIds: string[] = [];

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const sp = opts.searchParams as Record<string, unknown> | undefined;
        if (url === 'https://www.olx.pl/api/v1/offers/' && !sp?.query) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: offers, metadata: { visible_total_count: 3 } }),
          };
        }
        const match = url.match(/\/api\/v1\/offers\/(\d+)$/);
        if (match) {
          requestedDirectIds.push(match[1]!);
          return createWaf403HtmlResponse();
        }
        if (url === 'https://www.olx.pl/api/v1/offers/' && sp?.query === '251') {
          return createWaf403HtmlResponse();
        }
        throw new Error(`Unexpected request: ${url}`);
      });

      const result = await atlas.searchListings({
        domain: 'olx.pl',
        includeDetails: true,
      });

      expect(result.partial).toBe(true);
      expect(result.wafError?.code).toBe('OLX_WAF_BLOCKED');
      expect((result.listings[0] as NormalizedListingDetails).description).toBe('Inline #250');
      expect((result.listings[1] as NormalizedListingDetails).description).toBe('');
      expect((result.listings[2] as NormalizedListingDetails).description).toBe('');
      expect(requestedDirectIds).toEqual(['251']);
    });

    it('rethrows OlxAuthError and OlxGeoBlockError immediately inside includeDetails without swallowing', async () => {
      const offers = [createAtlasOffer(301, { description: undefined })];

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: offers, metadata: { visible_total_count: 1 } }),
        })
        .mockRejectedValueOnce(new OlxAuthError('Token revoked'));

      await expect(
        atlas.searchListings({ domain: 'olx.pl', includeDetails: true })
      ).rejects.toThrow(OlxAuthError);

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: offers, metadata: { visible_total_count: 1 } }),
        })
        .mockRejectedValueOnce(new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v1/offers/301'));

      await expect(
        atlas.searchListings({ domain: 'olx.pl', includeDetails: true })
      ).rejects.toThrow(OlxGeoBlockError);
    });

    it('propagates Tier 1 OlxWafError (with breaker metadata), OlxAuthError, and OlxGeoBlockError when direct /offers/{id} returns JSON 403', async () => {
      const json403Response = {
        statusCode: 403,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Forbidden' }),
      };

      // Case A: direct JSON 403 -> Tier 1 403 HTML WAF -> propagates OlxWafError (with breaker metadata) instead of OlxApiError(403)
      mockRequester
        .mockResolvedValueOnce(json403Response)
        .mockResolvedValueOnce(createWaf403HtmlResponse());

      let thrownWaf: unknown;
      try {
        await atlas.getListingDetails('350', 'olx.pl');
      } catch (err) {
        thrownWaf = err;
      }
      expect(thrownWaf).toBeInstanceOf(OlxWafError);
      const wafErr = thrownWaf as OlxWafError;
      expect(wafErr.source).toBe('upstream');
      expect(wafErr.marker).toBe('cloudfront');
      expect(wafErr.strikeCount).toBe(1);
      expect(wafErr.retryAfterMs).toBeGreaterThan(0);

      // Case B: fresh adapter, direct JSON 403 -> Tier 1 OlxAuthError -> rethrows OlxAuthError
      const freshHttp = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 0,
      });
      const freshAtlas = new AtlasV1Adapter(freshHttp);

      try {
        mockRequester
          .mockResolvedValueOnce(json403Response)
          .mockRejectedValueOnce(new OlxAuthError('Tier 1 auth error'));
        await expect(freshAtlas.getListingDetails('351', 'olx.pl')).rejects.toThrow(OlxAuthError);

        // Case C: directOfferBlockedUntil is active -> Tier 1 OlxGeoBlockError -> rethrows OlxGeoBlockError
        mockRequester.mockRejectedValueOnce(
          new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v1/offers/')
        );
        await expect(freshAtlas.getListingDetails('352', 'olx.pl')).rejects.toThrow(
          OlxGeoBlockError
        );
      } finally {
        freshHttp.destroy();
      }
    });

    it('handles direct JSON 403 -> Tier 1 OlxWafError (partial recovery) and Tier 1 OlxAuthError (rethrow) inside searchListings includeDetails', async () => {
      const json403Response = {
        statusCode: 403,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'Forbidden' }),
      };

      const offers = [
        createAtlasOffer(360, { description: '<p>Inline #360</p>' }),
        createAtlasOffer(361, { description: undefined }),
        createAtlasOffer(362, { description: undefined }),
      ];

      // 1) Direct JSON 403 -> Tier 1 WAF triggers partial recovery with breaker metadata
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: offers, metadata: { visible_total_count: 3 } }),
        })
        .mockResolvedValueOnce(json403Response)
        .mockResolvedValueOnce(createWaf403HtmlResponse());

      const partialResult = await atlas.searchListings({
        domain: 'olx.pl',
        includeDetails: true,
      });

      expect(partialResult.partial).toBe(true);
      expect(partialResult.wafError?.code).toBe('OLX_WAF_BLOCKED');
      expect(partialResult.wafError?.source).toBe('upstream');
      expect(partialResult.wafError?.strikeCount).toBe(1);
      expect((partialResult.listings[0] as NormalizedListingDetails).description).toBe('Inline #360');
      expect((partialResult.listings[1] as NormalizedListingDetails).description).toBe('');
      expect((partialResult.listings[2] as NormalizedListingDetails).description).toBe('');

      // 2) Direct JSON 403 -> Tier 1 OlxAuthError inside includeDetails rethrows OlxAuthError
      const freshHttp = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 0,
        maxRetries: 0,
      });
      const freshAtlas = new AtlasV1Adapter(freshHttp);
      try {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [createAtlasOffer(363, { description: undefined })],
              metadata: { visible_total_count: 1 },
            }),
          })
          .mockResolvedValueOnce(json403Response)
          .mockRejectedValueOnce(new OlxAuthError('Tier 1 auth expired'));

        await expect(
          freshAtlas.searchListings({ domain: 'olx.pl', includeDetails: true })
        ).rejects.toThrow(OlxAuthError);
      } finally {
        freshHttp.destroy();
      }
    });
  });

  describe('3. AtlasV1Adapter resolveLocation & resolveCategory WAF/Geo/Auth propagation', () => {
    it.each([
      { label: 'OlxWafError', makeErr: () => new OlxWafError('https://www.olx.pl/api/v1/friendly-links/query-params/warszawa/', 403, 'CloudFront') },
      { label: 'OlxGeoBlockError', makeErr: () => new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v1/friendly-links/query-params/warszawa/') },
      { label: 'OlxAuthError', makeErr: () => new OlxAuthError('Auth required') },
    ])('propagates $label from resolveLocation primary and fallback calls', async ({ makeErr }) => {
      mockRequester.mockRejectedValueOnce(makeErr());
      await expect(atlas.resolveLocation('Warszawa', 'olx.pl')).rejects.toThrow();

      // Also when friendly-links returns 404 (falls through) and fallback /offers/ throws
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'Not Found' }),
        })
        .mockRejectedValueOnce(makeErr());
      await expect(atlas.resolveLocation('Kraków', 'olx.pl')).rejects.toThrow();
    });

    it.each([
      { label: 'OlxWafError', errClass: OlxWafError, makeErr: () => new OlxWafError('https://www.olx.pl/api/v1/friendly-links/query-params/elektronika/', 403, 'CloudFront') },
      { label: 'OlxGeoBlockError', errClass: OlxGeoBlockError, makeErr: () => new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v1/friendly-links/query-params/elektronika/') },
      { label: 'OlxAuthError', errClass: OlxAuthError, makeErr: () => new OlxAuthError('Auth required') },
    ])('propagates $label from resolveCategory primary and fallback calls', async ({ errClass, makeErr }) => {
      mockRequester.mockRejectedValueOnce(makeErr());
      await expect(atlas.resolveCategory('elektronika', 'olx.pl')).rejects.toThrow(errClass);

      // Multi-segment path skips friendly-links and hits search-categories directly
      mockRequester.mockRejectedValueOnce(makeErr());
      await expect(
        atlas.resolveCategory('elektronika/komputery/laptopy', 'olx.pl')
      ).rejects.toThrow(errClass);

      // Single-segment 404 falls through to search-categories, which throws
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'Not Found' }),
        })
        .mockRejectedValueOnce(makeErr());
      await expect(atlas.resolveCategory('komputery', 'olx.pl')).rejects.toThrow(errClass);
    });

    it('still falls back gracefully and returns empty/undefined on 404 and non-WAF lookup misses', async () => {
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'Not Found' }),
        })
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'Not Found' }),
        });
      await expect(atlas.resolveLocation('NieistniejaceMiasto', 'olx.pl')).resolves.toEqual({});

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 404,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'Not Found' }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: { categories: [] } }),
        });
      await expect(atlas.resolveCategory('unknown-cat', 'olx.pl')).resolves.toBeUndefined();
    });
  });

  describe('4. PanameraAdapter filtered counts, skipWithinPage & partial includeDetails', () => {
    it('omits upstreamTotalCount and totalCountScope on unfiltered search', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [createPanameraItem('901')],
          metadata: { total_ads: 77 },
        }),
      });

      const result = await panamera.searchListings({ domain: 'olx.in', query: 'swift' });

      expect(result.totalCount).toBe(77);
      expect('upstreamTotalCount' in result).toBe(false);
      expect('totalCountScope' in result).toBe(false);
    });

    it('distinguishes filtered_exact vs filtered_window at offset === 0', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            createPanameraItem('1001', { title: 'Swift VXI' }),
            createPanameraItem('1002', { title: 'Swift cover', package_id: 'boost' }),
            createPanameraItem('1003', { title: 'Baleno' }),
          ],
          metadata: { total_ads: 3 },
        }),
      });

      const exactResult = await panamera.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        excludePromoted: true,
        titleOnly: true,
      });

      expect(exactResult.totalCount).toBe(1);
      expect(exactResult.upstreamTotalCount).toBe(3);
      expect(exactResult.totalCountScope).toBe('filtered_exact');

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            createPanameraItem('1004', { title: 'Swift ZXI' }),
            createPanameraItem('1005', { title: 'Alto' }),
          ],
          metadata: { total_ads: 120 },
        }),
      });

      const windowResult = await panamera.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        titleOnly: true,
      });

      expect(windowResult.totalCount).toBe(1);
      expect(windowResult.upstreamTotalCount).toBe(120);
      expect(windowResult.totalCountScope).toBe('filtered_window');
    });

    it('accounts for skipWithinPage > 0 at offset > 0 and emits filtered_window', async () => {
      const items = Array.from({ length: 15 }, (_, idx) =>
        createPanameraItem(String(2000 + idx), { title: `Swift #${idx}` })
      );

      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: items,
          // total_ads=15 equals offset(10) + windowItems.length(5), so skipWithinPage=10 is properly offset-aligned
          metadata: { total_ads: 15 },
        }),
      });

      const result = await panamera.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        excludePromoted: true,
        offset: 10,
        limit: 10,
      });

      expect(result.offset).toBe(10);
      expect(result.returnedCount).toBe(5);
      expect(result.totalCount).toBe(5);
      expect(result.upstreamTotalCount).toBe(15);
      expect(result.totalCountScope).toBe('filtered_window');
      expect(result.listings[0]!.id).toBe('2010');
    });

    it('applies converted-currency price post-filter and emits exact post-filter totalCount & filtered_exact', async () => {
      // INR -> PLN rate is 0.047: 10000 INR = 470 PLN (in [100, 500]), 12000 INR = 564 PLN (out of [100, 500])
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            createPanameraItem('2501', {
              price: { value: { raw: 10000, currency: { iso_4217: 'INR' }, display: '₹ 10,000' } },
            }),
            createPanameraItem('2502', {
              price: { value: { raw: 12000, currency: { iso_4217: 'INR' }, display: '₹ 12,000' } },
            }),
          ],
          metadata: { total_ads: 2 },
        }),
      });

      const result = await panamera.searchListings({
        domain: 'olx.in',
        currency: 'PLN',
        minPrice: 100,
        maxPrice: 500,
      });

      expect(result.returnedCount).toBe(1);
      expect(result.totalCount).toBe(1);
      expect(result.upstreamTotalCount).toBe(2);
      expect(result.totalCountScope).toBe('filtered_exact');
      expect(result.listings[0]!.id).toBe('2501');
    });

    it('stops remaining batches on mid-enrichment OlxWafError, preserves enriched items + remaining summaries, and sets partial + wafError', async () => {
      const items = Array.from({ length: 7 }, (_, idx) =>
        createPanameraItem(String(3000 + idx), {
          title: `Swift #${idx}`,
          description: undefined,
        })
      );

      const fetchedItemIds: string[] = [];
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/api/relevance/v4/search')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: items, metadata: { total_ads: 7 } }),
          };
        }
        if (url.includes('/api/v2/items')) {
          const sp = opts.searchParams as Record<string, unknown> | undefined;
          const id = String(sp?.ids);
          fetchedItemIds.push(id);
          if (id === '3002') {
            throw new OlxWafError(url, 429, 'WAF challenge');
          }
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [createPanameraItem(id, { description: `<p>Detailed #${id}</p>` })],
            }),
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await panamera.searchListings({
        domain: 'olx.in',
        query: 'Swift',
        titleOnly: true,
        includeDetails: true,
      });

      expect(result.partial).toBe(true);
      expect(result.wafError?.code).toBe('OLX_WAF_BLOCKED');
      expect(result.totalCountScope).toBe('filtered_window');
      expect(result.listings).toHaveLength(7);
      expect((result.listings[0] as NormalizedListingDetails).description).toBe('Detailed #3000');
      expect((result.listings[1] as NormalizedListingDetails).description).toBe('Detailed #3001');
      expect((result.listings[2] as NormalizedListingDetails).description).toBe('');
      expect((result.listings[5] as NormalizedListingDetails).description).toBe('');
      expect((result.listings[6] as NormalizedListingDetails).description).toBe('');
      // Batch 2 (3005, 3006) was never requested
      expect(fetchedItemIds).not.toContain('3005');
      expect(fetchedItemIds).not.toContain('3006');
    });

    it('rethrows OlxAuthError and OlxGeoBlockError inside includeDetails', async () => {
      const items = [createPanameraItem('4001', { description: undefined })];

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: items, metadata: { total_ads: 1 } }),
        })
        .mockRejectedValueOnce(new OlxAuthError('Panamera auth error'));

      await expect(
        panamera.searchListings({ domain: 'olx.in', includeDetails: true })
      ).rejects.toThrow(OlxAuthError);

      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: items, metadata: { total_ads: 1 } }),
        })
        .mockRejectedValueOnce(new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v2/items?ids=4001'));

      await expect(
        panamera.searchListings({ domain: 'olx.in', includeDetails: true })
      ).rejects.toThrow(OlxGeoBlockError);
    });
  });

  describe('5. AdapterRegistry.searchMultiRegion & fetchListingImageBlocksWithStatus', () => {
    it('omits upstreamTotalCount and totalCountScope across searchMultiRegion when all domains are unfiltered', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olx.pl')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [createAtlasOffer(1)],
              metadata: { visible_total_count: 10 },
            }),
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [createAtlasOffer(2, { url: 'https://www.olx.pt/d/anuncio/x-ID2.html' })],
            metadata: { visible_total_count: 5 },
          }),
        };
      });

      const multi = await registry.searchMultiRegion({
        domains: ['olx.pl', 'olx.pt'],
        query: 'thinkpad',
      });

      expect(multi.totalCount).toBe(15);
      expect('upstreamTotalCount' in multi).toBe(false);
      expect('totalCountScope' in multi).toBe(false);
      expect('upstreamTotalCount' in (multi.resultsByDomain['olx.pl'] ?? {})).toBe(false);
      expect('totalCountScope' in (multi.resultsByDomain['olx.pl'] ?? {})).toBe(false);
    });

    it('propagates partial, wafError, upstreamTotalCount & totalCountScope non-throwingly on OlxWafError and OlxGeoBlockError', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('olx.pl')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                createAtlasOffer(501, { title: 'ThinkPad T480' }),
                createAtlasOffer(502, { title: 'Other item' }),
              ],
              metadata: { visible_total_count: 2 },
              links: {},
            }),
          };
        }
        if (url.includes('olx.pt')) {
          return createWaf403HtmlResponse();
        }
        if (url.includes('olx.in')) {
          throw new OlxGeoBlockError('olx.in', url);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const multi = await registry.searchMultiRegion({
        domains: ['olx.pl', 'olx.pt', 'olx.in'],
        query: 'ThinkPad',
        titleOnly: true,
      });

      expect(multi.succeededDomains).toEqual(['olx.pl']);
      expect(multi.failedDomains.map((d) => d.domain)).toEqual(['olx.pt', 'olx.in']);
      expect(multi.errorsByDomain['olx.pt']?.code).toBe('OLX_WAF_BLOCKED');
      expect(multi.errorsByDomain['olx.in']?.code).toBe('OLX_GEO_BLOCKED');

      expect(multi.resultsByDomain['olx.pl']?.totalCount).toBe(1);
      expect(multi.resultsByDomain['olx.pl']?.upstreamTotalCount).toBe(2);
      expect(multi.resultsByDomain['olx.pl']?.totalCountScope).toBe('filtered_exact');

      // Top-level downgraded to filtered_window due to partial WAF failure on olx.pt
      expect(multi.partial).toBe(true);
      expect(multi.wafError?.code).toBe('OLX_WAF_BLOCKED');
      expect(multi.totalCount).toBe(1);
      expect(multi.upstreamTotalCount).toBe(2);
      expect(multi.totalCountScope).toBe('filtered_window');
    });

    it('propagates filtered_exact across multi-region when all succeeded domains are filtered_exact and none are partial', async () => {
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        const domain = url.includes('olx.pt') ? 'olx.pt' : 'olx.pl';
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              createAtlasOffer(domain === 'olx.pl' ? 601 : 602, {
                title: 'ThinkPad T480',
                url: `https://www.${domain}/d/oferta/x-ID601.html`,
              }),
              createAtlasOffer(domain === 'olx.pl' ? 603 : 604, {
                title: 'Mouse pad',
                url: `https://www.${domain}/d/oferta/y-ID603.html`,
              }),
            ],
            metadata: { visible_total_count: 2 },
            links: {},
          }),
        };
      });

      const multi = await registry.searchMultiRegion({
        domains: ['olx.pl', 'olx.pt'],
        query: 'ThinkPad',
        titleOnly: true,
      });

      expect(multi.partial).toBeUndefined();
      expect(multi.totalCount).toBe(2);
      expect(multi.upstreamTotalCount).toBe(4);
      expect(multi.totalCountScope).toBe('filtered_exact');
    });

    it('fetchListingImageBlocksWithStatus preserves batch-1 blocks on batch-2 OlxWafError, stops remaining batches, and fetchListingImageBlocks returns ToolContentBlock[]', async () => {
      const listings = Array.from({ length: 11 }, (_, idx) => ({
        platform: 'olx' as const,
        id: String(700 + idx),
        title: `Offer #${idx}`,
        url: `https://www.olx.pl/d/oferta/offer-ID${700 + idx}.html`,
        domain: 'olx.pl' as const,
        price: {
          amount: 100,
          currency: 'PLN',
          display: '100 zł',
          negotiable: false,
          free: false,
          exchange: false,
        },
        location: { fullLocation: 'Warszawa' },
        createdAt: '2026-10-29T10:00:00Z',
        thumbnailUrl: `https://ireland.apollo.olxcdn.com/v1/files/img-${idx}-1000x700.jpg`,
        photosCount: 1,
        isPromoted: false,
        isBusiness: false,
        deliveryAvailable: false,
      }));

      const requestedImageUrls: string[] = [];
      const pngBuffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');

      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        requestedImageUrls.push(url);
        if (url.includes('img-6-')) {
          return createWaf403HtmlResponse();
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          body: pngBuffer.toString('latin1'),
          rawBody: pngBuffer,
        };
      });

      const statusResult = await registry.fetchListingImageBlocksWithStatus(listings, {
        maxImagesPerListing: 1,
        maxTotalImages: 20,
      });

      expect(statusResult.partial).toBe(true);
      expect(statusResult.wafError?.code).toBe('OLX_WAF_BLOCKED');
      // Batch 1 (0..4 = 5 images = 10 blocks) + batch 2 non-WAF items (5, 7, 8, 9 = 4 images = 8 blocks) = 18 blocks
      // Batch 3 (img-10) must NOT be called at all
      expect(requestedImageUrls.some((u) => u.includes('img-10-'))).toBe(false);
      expect(statusResult.blocks).toHaveLength(18);
      expect(statusResult.blocks[0]!.type).toBe('text');
      expect(statusResult.blocks[1]!.type).toBe('image');

      // Ensure CDN WAF did not trip olx.pl API WAF breaker
      expect(httpClient.getWafStatus('olx.pl').blocked).toBe(false);

      // Backwards-compatible wrapper keeps returning ToolContentBlock[]
      mockRequester.mockResolvedValue({
        statusCode: 200,
        headers: { 'content-type': 'image/png' },
        body: pngBuffer.toString('latin1'),
        rawBody: pngBuffer,
      });
      const legacyBlocks = await registry.fetchListingImageBlocks(listings.slice(0, 1));
      expect(Array.isArray(legacyBlocks)).toBe(true);
      expect(legacyBlocks).toHaveLength(2);
    });

    it('fetchListingImageBlocksWithStatus skips non-WAF 404 image errors without setting partial and returns empty blocks for no-image listings', async () => {
      const pngBuffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
      const listings = [
        {
          platform: 'olx' as const,
          id: '801',
          title: 'Missing image',
          url: 'https://www.olx.pl/d/oferta/x-ID801.html',
          domain: 'olx.pl' as const,
          price: {
            amount: 50,
            currency: 'PLN',
            display: '50 zł',
            negotiable: false,
            free: false,
            exchange: false,
          },
          location: { fullLocation: 'Warszawa' },
          createdAt: '2026-10-29T10:00:00Z',
          thumbnailUrl: 'https://ireland.apollo.olxcdn.com/v1/files/missing-1000x700.jpg',
          photosCount: 1,
          isPromoted: false,
          isBusiness: false,
          deliveryAvailable: false,
        },
        {
          platform: 'olx' as const,
          id: '802',
          title: 'Present image',
          url: 'https://www.olx.pl/d/oferta/y-ID802.html',
          domain: 'olx.pl' as const,
          price: {
            amount: 60,
            currency: 'PLN',
            display: '60 zł',
            negotiable: false,
            free: false,
            exchange: false,
          },
          location: { fullLocation: 'Warszawa' },
          createdAt: '2026-10-29T10:00:00Z',
          thumbnailUrl: 'https://ireland.apollo.olxcdn.com/v1/files/present-1000x700.jpg',
          photosCount: 1,
          isPromoted: false,
          isBusiness: false,
          deliveryAvailable: false,
        },
      ];

      mockRequester.mockImplementation(async (opts) => {
        if (String(opts.url).includes('missing')) {
          return { statusCode: 404, headers: { 'content-type': 'text/plain' }, body: 'Not Found' };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          body: pngBuffer.toString('latin1'),
          rawBody: pngBuffer,
        };
      });

      const res = await registry.fetchListingImageBlocksWithStatus(listings);
      expect(res.partial).toBeUndefined();
      expect(res.wafError).toBeUndefined();
      expect(res.blocks).toHaveLength(2);

      const emptyRes = await registry.fetchListingImageBlocksWithStatus([]);
      expect(emptyRes).toEqual({ blocks: [] });
    });
  });

  describe('6. <TDomain> genericity type check on Milestone 2 domain fields', () => {
    it('preserves custom <TDomain> across TotalCountScope, BatchQueryBreakdown, NormalizedListingDetails, and search envelopes', () => {
      type CustomDomain = 'allegro.pl' | 'vinted.pl';

      const scope: TotalCountScope = 'filtered_exact';
      const breakdown: BatchQueryBreakdown[] = [
        {
          query: 'thinkpad',
          status: 'ok',
          upstreamTotalCount: 25,
          matchedCount: 4,
          returnedCount: 2,
        },
        {
          query: 'dock',
          status: 'waf_blocked',
          matchedCount: 0,
          returnedCount: 0,
        },
      ];

      const details: NormalizedListingDetails<CustomDomain> = {
        platform: 'olx',
        id: '1',
        title: 'ThinkPad',
        url: 'https://allegro.pl/oferta/1',
        domain: 'allegro.pl',
        price: {
          amount: 1000,
          currency: 'PLN',
          display: '1000 zł',
          negotiable: false,
          free: false,
          exchange: false,
        },
        location: { fullLocation: 'Warszawa' },
        createdAt: '2026-11-01T00:00:00Z',
        photosCount: 0,
        isPromoted: false,
        isBusiness: false,
        deliveryAvailable: true,
        description: 'Details',
        photos: [],
        parameters: [],
        partial: true,
        wafError: { code: 'OLX_WAF_BLOCKED' },
      };

      const searchResult: NormalizedSearchResult<CustomDomain> = {
        platform: 'olx',
        domain: 'allegro.pl',
        totalCount: 4,
        upstreamTotalCount: 25,
        totalCountScope: scope,
        returnedCount: 1,
        offset: 0,
        limit: 20,
        partial: true,
        completedQueries: ['thinkpad'],
        failedQuery: 'dock',
        skippedQueries: [],
        wafError: { code: 'OLX_WAF_BLOCKED' },
        queryBreakdown: breakdown,
        listings: [details],
      };

      const basicResult: BasicSearchResult<CustomDomain> = {
        platform: 'olx',
        domain: 'vinted.pl',
        totalCount: 4,
        upstreamTotalCount: 25,
        totalCountScope: 'filtered_window',
        returnedCount: 0,
        partial: true,
        queryBreakdown: breakdown,
        listings: [],
      };

      const domainSummary: DomainSearchSummary<CustomDomain> = {
        platform: 'olx',
        domain: 'allegro.pl',
        countryName: 'Poland',
        currency: 'PLN',
        totalCount: 4,
        upstreamTotalCount: 25,
        totalCountScope: 'filtered_exact',
        returnedCount: 1,
        partial: false,
        queryBreakdown: breakdown,
        listings: [details],
      };

      const multiResult: NormalizedMultiSearchResult<CustomDomain> = {
        platform: 'olx',
        domains: ['allegro.pl', 'vinted.pl'],
        succeededDomains: ['allegro.pl'],
        failedDomains: [],
        errorsByDomain: {},
        totalCount: 4,
        upstreamTotalCount: 25,
        totalCountScope: 'filtered_window',
        returnedCount: 1,
        partial: true,
        completedQueries: ['thinkpad'],
        queryBreakdown: breakdown,
        resultsByDomain: { 'allegro.pl': domainSummary },
        listings: [details],
      };

      expect(searchResult.domain).toBe('allegro.pl');
      expect(basicResult.domain).toBe('vinted.pl');
      expect(multiResult.resultsByDomain['allegro.pl']?.totalCountScope).toBe('filtered_exact');
      expect(details.partial).toBe(true);
    });
  });
});
