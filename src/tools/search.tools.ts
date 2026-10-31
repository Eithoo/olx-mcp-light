/**
 * @fileoverview MCP tool registrations for public OLX listing search and discovery.
 *
 * Exposes:
 * - `search_listings_basic`
 * - `search_listings`
 * - `get_listing_details`
 * - `get_seller_listings`
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AdapterRegistry } from '../adapters/base.js';
import {
  DEFAULT_DOMAIN,
  isMultiDomainSelector,
  type OlxDomain,
  resolveSingleDomain,
} from '../config/domains.js';
import {
  type BasicSearchResult,
  ITEM_CONDITIONS,
  type NormalizedMultiSearchResult,
  type NormalizedSearchResult,
  SELLER_TYPES,
  SORT_OPTIONS,
} from '../types/domain.js';
import { extractDomainFromUrl } from '../utils/formatters.js';
import { executeToolHandler, withExtraContent } from './response.js';

/**
 * Default pacing delay in milliseconds between consecutive sub-requests during multi-query batching.
 */
export const DEFAULT_MULTI_QUERY_DELAY_MS = 150;

/**
 * Promise-based delay helper for controlled sub-request pacing.
 */
export function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolves a list of distinct query strings from optional `query` and `queries` parameters.
 * Combines both without duplicates if both are provided.
 */
export function resolveSearchQueries(query?: string, queries?: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  const add = (q?: string) => {
    if (typeof q === 'string') {
      const trimmed = q.trim();
      if (trimmed.length > 0 && !seen.has(trimmed.toLowerCase())) {
        seen.add(trimmed.toLowerCase());
        result.push(trimmed);
      }
    }
  };

  if (query) {
    add(query);
  }
  if (queries && Array.isArray(queries)) {
    for (const q of queries) {
      add(q);
    }
  }

  return result;
}

/**
 * Formats a canonical composite key for listing deduplication: `${domain}:${id}`.
 */
export function getListingCompositeKey(
  listing: { id: string | number; domain?: string },
  fallbackDomain: string
): string {
  const domain = listing.domain ?? fallbackDomain;
  return `${domain}:${listing.id}`;
}

/**
 * Deduplicates an array of listings by canonical composite key `${domain}:${id}`.
 */
export function deduplicateListings<T extends { id: string | number; domain?: string }>(
  listings: T[],
  fallbackDomain: string
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const listing of listings) {
    const key = getListingCompositeKey(listing, fallbackDomain);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(listing);
    }
  }

  return result;
}

/**
 * Options for configuring which search tools are registered on the MCP server.
 */
export interface RegisterSearchToolsOptions {
  /**
   * When `'basic'`, registers only `search_listings_basic` and `get_listing_details`
   * to keep the system prompt tool schema overhead at ~600 tokens.
   * Defaults to `'full'`.
   */
  mode?: 'full' | 'basic';
}

/**
 * Projects a full `NormalizedSearchResult` into a token-efficient `BasicSearchResult`
 * (~80% fewer output tokens per listing).
 */
export function toBasicSearchResult(result: NormalizedSearchResult): BasicSearchResult {
  return {
    domain: result.domain,
    ...(result.query !== undefined ? { query: result.query } : {}),
    totalCount: result.totalCount,
    returnedCount: result.returnedCount,
    listings: result.listings.map((item) => ({
      id: item.id,
      title: item.title,
      price: item.price.display,
      amount: item.price.amount,
      currency: item.price.currency,
      location: item.location.fullLocation,
      createdAt: item.createdAt,
      url: item.url,
    })),
  };
}

/**
 * Registers public search and browse tools on the MCP server instance.
 */
export function registerSearchTools(
  server: McpServer,
  adapterRegistry: AdapterRegistry,
  options: RegisterSearchToolsOptions = {}
): void {
  const mode = options.mode ?? 'full';

  server.tool(
    'search_listings_basic',
    'Fast, token-efficient basic OLX search by keyword, country, price range, and location. Returns a compact listing summary (~80% fewer output tokens than search_listings). Prefer this tool for standard searches; use search_listings only when advanced filters (multi-country, cross-currency, condition, radius, anti-spam, or images) are needed.',
    {
      query: z
        .string()
        .optional()
        .describe('Search keywords (e.g. "thinkpad t480", "hdd 4tb")'),
      queries: z
        .array(z.string().min(1))
        .max(10)
        .optional()
        .describe(
          'Batch multiple search queries into a single deduplicated result set'
        ),
      domain: z
        .string()
        .default(DEFAULT_DOMAIN)
        .describe(
          'OLX domain or country code/name (e.g. "olx.pl", "PL", "Romania", default: olx.pl)'
        ),
      min_price: z
        .number()
        .nonnegative()
        .optional()
        .describe('Minimum price in local currency'),
      max_price: z
        .number()
        .nonnegative()
        .optional()
        .describe('Maximum price in local currency'),
      location: z
        .union([z.number(), z.string()])
        .optional()
        .describe('Optional city/region name or ID (e.g. "Warszawa", "Lisboa")'),
      sort_by: z
        .enum(SORT_OPTIONS)
        .default('newest')
        .describe('Sort order: newest, relevance, price_asc, or price_desc'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe('Max results to return (1-50, default: 10)'),
    },
    async ({
      query,
      queries,
      domain,
      min_price,
      max_price,
      location,
      sort_by,
      limit,
    }) =>
      executeToolHandler(async () => {
        const resolvedDomain = resolveSingleDomain(domain);
        const adapter = adapterRegistry.getAdapter(resolvedDomain);
        const searchQueries = resolveSearchQueries(query, queries);

        if (searchQueries.length <= 1) {
          const result = await adapter.searchListings({
            query: searchQueries[0] ?? query,
            domain: resolvedDomain,
            minPrice: min_price,
            maxPrice: max_price,
            cityId: location,
            sortBy: sort_by,
            limit,
          });
          return toBasicSearchResult(result);
        }

        const fetchLimit = limit !== undefined ? Math.min(50, Math.max(limit * 2, 20)) : 50;
        const subResults: NormalizedSearchResult[] = [];
        for (let i = 0; i < searchQueries.length; i++) {
          if (i > 0 && DEFAULT_MULTI_QUERY_DELAY_MS > 0) {
            await delay(DEFAULT_MULTI_QUERY_DELAY_MS);
          }
          const subResult = await adapter.searchListings({
            query: searchQueries[i],
            domain: resolvedDomain,
            minPrice: min_price,
            maxPrice: max_price,
            cityId: location,
            sortBy: sort_by,
            limit: fetchLimit,
          });
          subResults.push(subResult);
        }

        const allListings = subResults.flatMap((r) => r.listings);
        const deduplicatedListings = deduplicateListings(allListings, resolvedDomain);
        const consolidatedListings =
          limit !== undefined ? deduplicatedListings.slice(0, limit) : deduplicatedListings;

        const consolidatedResult: NormalizedSearchResult = {
          domain: resolvedDomain,
          query: searchQueries.join(', '),
          totalCount: Math.max(
            subResults.reduce((acc, r) => acc + (r.totalCount ?? 0), 0),
            deduplicatedListings.length
          ),
          returnedCount: consolidatedListings.length,
          offset: 0,
          limit: limit ?? consolidatedListings.length,
          resolvedCategoryId: subResults.find((r) => r.resolvedCategoryId)?.resolvedCategoryId,
          resolvedCityId: subResults.find((r) => r.resolvedCityId)?.resolvedCityId,
          resolvedRegionId: subResults.find((r) => r.resolvedRegionId)?.resolvedRegionId,
          priceFilter: subResults.find((r) => r.priceFilter)?.priceFilter,
          listings: consolidatedListings,
        };

        return toBasicSearchResult(consolidatedResult);
      })
  );

  if (mode === 'full') {
    server.tool(
      'search_listings',
      'Advanced search for listings across one, multiple, or all 9 OLX marketplaces (default: olx.pl) with native filtering by price (with optional cross-currency conversion and ceiling rounding), category, location, radius distance, condition, delivery, anti-spam options, deep offer details, and optional base64 images in the MCP response.',
      {
        query: z
          .string()
          .optional()
          .describe('Search keywords (e.g. "hdd 4tb", "thinkpad t480")'),
        queries: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe(
            'Batch multiple search queries into a single deduplicated result set'
          ),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'OLX marketplace domain (e.g. "olx.pl", "olx.ro"), country code/name (e.g. "PL", "Romania"), or "all" / "europe" / "asia" to search multi-region'
          ),
        domains: z
          .array(z.string())
          .optional()
          .describe(
            'Array of OLX marketplace domains or country codes/names to query in parallel'
          ),
        min_price: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            'Minimum price filter (in local currency, or in the currency specified by "currency")'
          ),
        max_price: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            'Maximum price filter (in local currency, or in the currency specified by "currency", e.g. 400 with currency="PLN")'
          ),
        currency: z
          .string()
          .optional()
          .describe(
            'Optional ISO 4217 currency code (e.g. "PLN", "EUR", "RON", "BGN", "UAH", "KZT", "UZS", "INR", "IDR", "USD") for min_price and max_price. Applied directly where that currency is used, and converted (rounded up via Math.ceil) in other countries.'
          ),
        include_details: z
          .boolean()
          .optional()
          .describe(
            'If true, checks the details of each offer so full plain-text description, high-res photo URLs, technical parameters, and contact options are included in the search response'
          ),
        include_images: z
          .boolean()
          .optional()
          .describe(
            'If true, downloads offer photos and passes them directly as base64 image content blocks in the MCP response so the AI agent can visually inspect them (e.g. SMART / CrystalDiskInfo screenshots, physical condition). Automatically enables include_details.'
          ),
        max_images_per_listing: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(2)
          .describe(
            'Maximum number of photos to download per listing when include_images is true (1-10, default: 2)'
          ),
        sort_by: z
          .enum(SORT_OPTIONS)
          .default('newest')
          .describe('Sorting order: newest (created_at:desc), relevance, price_asc, or price_desc'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe('Number of listings to return per market (1-50, default: 20)'),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Pagination offset (default: 0)'),
        category: z
          .union([z.number(), z.string()])
          .optional()
          .describe(
            'Optional category ID (e.g. 99) or category name/slug (e.g. "elektronika", "elektronika/komputery/laptopy")'
          ),
        location: z
          .union([z.number(), z.string()])
          .optional()
          .describe(
            'Optional city ID (e.g. 17871) or city/region name (e.g. "Warszawa", "Kraków", "Lisboa", "București", "Kyiv")'
          ),
        distance_km: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            'Optional search radius in kilometers around the specified location (e.g. 15, 30, 50)'
          ),
        delivery_only: z
          .boolean()
          .optional()
          .describe('If true, only return listings offering OLX Delivery / Courier (courier=1)'),
        condition: z
          .enum(ITEM_CONDITIONS)
          .optional()
          .describe('Optional item condition filter: new, used, or damaged'),
        seller_type: z
          .enum(SELLER_TYPES)
          .optional()
          .describe('Optional seller type filter: private or business'),
        exclude_promoted: z
          .boolean()
          .optional()
          .describe(
            'If true, filters out injected sponsored/promoted ads (top_ad) so only genuine organic listings are returned'
          ),
        title_only: z
          .boolean()
          .optional()
          .describe(
            'If true, requires all query words to appear in the listing title (eliminates description keyword-stuffing spam)'
          ),
      },
      async ({
        query,
        queries,
        domain,
        domains,
        min_price,
        max_price,
        currency,
        include_details,
        include_images,
        max_images_per_listing,
        sort_by,
        limit,
        offset,
        category,
        location,
        distance_km,
        delivery_only,
        condition,
        seller_type,
        exclude_promoted,
        title_only,
      }) =>
        executeToolHandler(async () => {
          const shouldIncludeDetails = Boolean(include_details || include_images);
          const searchQueries = resolveSearchQueries(query, queries);

          if (isMultiDomainSelector(domain, domains)) {
            const fallbackDomain =
              !isMultiDomainSelector(domain, undefined) && domain
                ? resolveSingleDomain(domain)
                : DEFAULT_DOMAIN;

            if (searchQueries.length <= 1) {
              const multiResult = await adapterRegistry.searchMultiRegion({
                domains: domains ?? domain,
                defaultDomain: fallbackDomain,
                query: searchQueries[0] ?? query,
                minPrice: min_price,
                maxPrice: max_price,
                currency,
                includeDetails: shouldIncludeDetails,
                sortBy: sort_by,
                limit,
                offset,
                categoryId: category,
                cityId: location,
                distanceKm: distance_km,
                deliveryOnly: delivery_only,
                condition,
                sellerType: seller_type,
                excludePromoted: exclude_promoted,
                titleOnly: title_only,
              });

              if (include_images) {
                const imageBlocks = await adapterRegistry.fetchListingImageBlocks(
                  multiResult.listings,
                  {
                    maxImagesPerListing: max_images_per_listing,
                    maxTotalImages: 20,
                  }
                );
                return withExtraContent(multiResult, imageBlocks);
              }

              return multiResult;
            }

            // Multi-domain multi-query batch execution
            const subResults: NormalizedMultiSearchResult[] = [];
            for (let i = 0; i < searchQueries.length; i++) {
              if (i > 0 && DEFAULT_MULTI_QUERY_DELAY_MS > 0) {
                await delay(DEFAULT_MULTI_QUERY_DELAY_MS);
              }
              const subResult = await adapterRegistry.searchMultiRegion({
                domains: domains ?? domain,
                defaultDomain: fallbackDomain,
                query: searchQueries[i],
                minPrice: min_price,
                maxPrice: max_price,
                currency,
                includeDetails: shouldIncludeDetails,
                sortBy: sort_by,
                limit,
                offset,
                categoryId: category,
                cityId: location,
                distanceKm: distance_km,
                deliveryOnly: delivery_only,
                condition,
                sellerType: seller_type,
                excludePromoted: exclude_promoted,
                titleOnly: title_only,
              });
              subResults.push(subResult);
            }

            const allListings = subResults.flatMap((r) => r.listings);
            const deduplicatedListings = deduplicateListings(allListings, fallbackDomain);
            const consolidatedListings =
              limit !== undefined ? deduplicatedListings.slice(0, limit) : deduplicatedListings;

            const consolidatedResult: NormalizedMultiSearchResult = {
              domains: subResults[0]?.domains ?? [],
              succeededDomains: Array.from(new Set(subResults.flatMap((r) => r.succeededDomains))),
              failedDomains: subResults.flatMap((r) => r.failedDomains),
              errorsByDomain: Object.assign({}, ...subResults.map((r) => r.errorsByDomain)),
              query: searchQueries.join(', '),
              ...(currency ? { requestedCurrency: currency } : {}),
              ...(min_price !== undefined ? { requestedMinPrice: min_price } : {}),
              ...(max_price !== undefined ? { requestedMaxPrice: max_price } : {}),
              totalCount: Math.max(
                subResults.reduce((acc, r) => acc + (r.totalCount ?? 0), 0),
                deduplicatedListings.length
              ),
              returnedCount: consolidatedListings.length,
              resultsByDomain: subResults[0]?.resultsByDomain ?? {},
              listings: consolidatedListings,
            };

            if (include_images) {
              const imageBlocks = await adapterRegistry.fetchListingImageBlocks(
                consolidatedResult.listings,
                {
                  maxImagesPerListing: max_images_per_listing,
                  maxTotalImages: 20,
                }
              );
              return withExtraContent(consolidatedResult, imageBlocks);
            }

            return consolidatedResult;
          }

          const resolvedDomain = resolveSingleDomain(domain);
          const adapter = adapterRegistry.getAdapter(resolvedDomain);

          if (searchQueries.length <= 1) {
            const singleResult = await adapter.searchListings({
              query: searchQueries[0] ?? query,
              domain: resolvedDomain,
              minPrice: min_price,
              maxPrice: max_price,
              currency,
              includeDetails: shouldIncludeDetails,
              sortBy: sort_by,
              limit,
              offset,
              categoryId: category,
              cityId: location,
              distanceKm: distance_km,
              deliveryOnly: delivery_only,
              condition,
              sellerType: seller_type,
              excludePromoted: exclude_promoted,
              titleOnly: title_only,
            });

            if (include_images) {
              const imageBlocks = await adapterRegistry.fetchListingImageBlocks(singleResult.listings, {
                maxImagesPerListing: max_images_per_listing,
                maxTotalImages: 20,
              });
              return withExtraContent(singleResult, imageBlocks);
            }

            return singleResult;
          }

          // Single-domain multi-query batch execution
          const subResults: NormalizedSearchResult[] = [];
          for (let i = 0; i < searchQueries.length; i++) {
            if (i > 0 && DEFAULT_MULTI_QUERY_DELAY_MS > 0) {
              await delay(DEFAULT_MULTI_QUERY_DELAY_MS);
            }
            const subResult = await adapter.searchListings({
              query: searchQueries[i],
              domain: resolvedDomain,
              minPrice: min_price,
              maxPrice: max_price,
              currency,
              includeDetails: shouldIncludeDetails,
              sortBy: sort_by,
              limit,
              offset,
              categoryId: category,
              cityId: location,
              distanceKm: distance_km,
              deliveryOnly: delivery_only,
              condition,
              sellerType: seller_type,
              excludePromoted: exclude_promoted,
              titleOnly: title_only,
            });
            subResults.push(subResult);
          }

          const allListings = subResults.flatMap((r) => r.listings);
          const deduplicatedListings = deduplicateListings(allListings, resolvedDomain);
          const consolidatedListings =
            limit !== undefined ? deduplicatedListings.slice(0, limit) : deduplicatedListings;

          const consolidatedResult: NormalizedSearchResult = {
            domain: resolvedDomain,
            query: searchQueries.join(', '),
            totalCount: Math.max(
              subResults.reduce((acc, r) => acc + (r.totalCount ?? 0), 0),
              deduplicatedListings.length
            ),
            returnedCount: consolidatedListings.length,
            offset: offset ?? 0,
            limit: limit ?? consolidatedListings.length,
            resolvedCategoryId: subResults.find((r) => r.resolvedCategoryId)?.resolvedCategoryId,
            resolvedCityId: subResults.find((r) => r.resolvedCityId)?.resolvedCityId,
            resolvedRegionId: subResults.find((r) => r.resolvedRegionId)?.resolvedRegionId,
            priceFilter: subResults.find((r) => r.priceFilter)?.priceFilter,
            listings: consolidatedListings,
          };

          if (include_images) {
            const imageBlocks = await adapterRegistry.fetchListingImageBlocks(
              consolidatedResult.listings,
              {
                maxImagesPerListing: max_images_per_listing,
                maxTotalImages: 20,
              }
            );
            return withExtraContent(consolidatedResult, imageBlocks);
          }

          return consolidatedResult;
        })
    );
  }

  server.tool(
    'get_listing_details',
    'Retrieve complete details for a specific OLX listing including full description, parameters, high-res photos, seller info, delivery options, and optional base64 images in the MCP response.',
    {
      listing_id: z
        .string()
        .min(1)
        .describe('Numeric listing ID (e.g. "104829102") or full OLX listing URL'),
      domain: z
        .string()
        .default(DEFAULT_DOMAIN)
        .describe(
          'OLX marketplace domain (e.g. "olx.pl", "olx.pt") or country code/name (e.g. "PL", "Portugal", default: olx.pl)'
        ),
      include_images: z
        .boolean()
        .optional()
        .describe(
          'If true, downloads the listing photos and passes them directly as base64 image content blocks in the MCP response so the AI agent can visually inspect them'
        ),
      max_images: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(5)
        .describe(
          'Maximum number of listing photos to download and attach when include_images is true (1-20, default: 5)'
        ),
    },
    async ({ listing_id, domain, include_images, max_images }) =>
      executeToolHandler(async () => {
        const effectiveDomain = extractDomainFromUrl(listing_id) ?? resolveSingleDomain(domain);
        const adapter = adapterRegistry.getAdapter(effectiveDomain);
        const details = await adapter.getListingDetails(listing_id, effectiveDomain);

        if (include_images) {
          const imageBlocks = await adapterRegistry.fetchListingImageBlocks([details], {
            maxImagesPerListing: max_images,
            maxTotalImages: max_images,
          });
          return withExtraContent(details, imageBlocks);
        }

        return details;
      })
  );

  if (mode === 'full') {
    server.tool(
      'get_seller_listings',
      'Retrieve all active listings published by a specific seller on OLX.',
      {
        user_id: z
          .union([z.string(), z.number()])
          .describe('Seller user ID (available in search/listing details seller.id)'),
        domain: z
          .string()
          .default(DEFAULT_DOMAIN)
          .describe(
            'OLX marketplace domain (e.g. "olx.pl", "olx.ro") or country code/name (e.g. "PL", "Romania", default: olx.pl)'
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe('Number of listings to return (1-50, default: 20)'),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Pagination offset (default: 0)'),
      },
      async ({ user_id, domain, limit, offset }) =>
        executeToolHandler(async () => {
          const resolvedDomain = resolveSingleDomain(domain);
          const adapter = adapterRegistry.getAdapter(resolvedDomain);
          return adapter.getSellerListings({
            userId: user_id,
            domain: resolvedDomain,
            limit,
            offset,
          });
        })
    );
  }
}
