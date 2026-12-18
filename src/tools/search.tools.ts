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
  getDomainConfig,
  isMultiDomainSelector,
  type OlxDomain,
  resolveSingleDomain,
} from '../config/domains.js';
import {
  type BasicSearchResult,
  type DomainSearchSummary,
  ITEM_CONDITIONS,
  type NormalizedMultiSearchResult,
  type NormalizedPrice,
  type NormalizedSearchResult,
  SELLER_TYPES,
  SORT_OPTIONS,
} from '../types/domain.js';
import { safeConvertPrice } from '../utils/currency.js';
import {
  extractDomainFromUrl,
  filterListingKeywords,
  sortListingItems,
} from '../utils/formatters.js';
import {
  executeToolHandler,
  normalizeToolPrefix,
  type RegisterToolsOptions,
  withExtraContent,
} from './response.js';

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
export interface RegisterSearchToolsOptions extends RegisterToolsOptions {
  /**
   * When `'basic'`, registers only `search_listings_basic` and `get_listing_details`
   * to keep the system prompt tool schema overhead at ~600 tokens.
   * Defaults to `'full'`.
   */
  mode?: 'full' | 'basic';
}

/**
 * Projects a full `NormalizedSearchResult` into a token-efficient `BasicSearchResult`
 * (~80% fewer output tokens per listing), preserving any normalized currency conversion fields.
 */
export function toBasicSearchResult<TDomain extends string = OlxDomain>(
  result: NormalizedSearchResult<TDomain>
): BasicSearchResult<TDomain> {
  return {
    platform: 'olx',
    domain: result.domain,
    ...(result.query !== undefined ? { query: result.query } : {}),
    totalCount: result.totalCount,
    returnedCount: result.returnedCount,
    listings: result.listings.map((item) => ({
      platform: 'olx',
      domain: item.domain ?? result.domain,
      id: item.id,
      title: item.title,
      price: item.price.display,
      amount: item.price.amount,
      currency: item.price.currency,
      ...(item.price.convertedAmount !== undefined
        ? { convertedAmount: item.price.convertedAmount }
        : {}),
      ...(item.price.targetCurrency !== undefined
        ? { targetCurrency: item.price.targetCurrency }
        : {}),
      ...(item.price.isConverted !== undefined
        ? { isConverted: item.price.isConverted }
        : {}),
      location: item.location.fullLocation,
      createdAt: item.createdAt,
      url: item.url,
    })),
  };
}

/**
 * Normalizes listing prices with converted currency fields when a target currency is specified.
 */
export function applyCurrencyNormalizationToListings<T extends { price: NormalizedPrice }>(
  listings: T[],
  targetCurrency?: string
): T[] {
  if (!targetCurrency?.trim()) {
    return listings;
  }
  const normTarget = targetCurrency.trim().toUpperCase();

  return listings.map((listing) => {
    const nativeCurrency = listing.price.currency?.trim().toUpperCase() || normTarget;
    const isConverted = normTarget !== nativeCurrency;

    let convertedAmount: number | null | undefined =
      listing.price.convertedCurrency === normTarget
        ? listing.price.convertedAmount
        : undefined;
    if (convertedAmount === undefined) {
      if (listing.price.amount === null) {
        convertedAmount = null;
      } else if (listing.price.amount === 0) {
        convertedAmount = 0;
      } else if (!isConverted) {
        convertedAmount = listing.price.amount;
      } else {
        convertedAmount = safeConvertPrice(listing.price.amount, nativeCurrency, normTarget);
      }
    }

    return {
      ...listing,
      price: {
        ...listing.price,
        convertedAmount,
        convertedCurrency: normTarget,
        targetCurrency: normTarget,
        isConverted,
      },
    };
  });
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
  const prefix = normalizeToolPrefix(options.toolPrefix);

  server.registerTool(
    `${prefix}search_listings_basic`,
    {
      title: 'Search Listings (Basic)',
      description:
        '[No login required] Fast, token-efficient basic OLX search by keyword, country, price range (with automatic cross-currency conversion when currency is specified), and location. Returns a compact listing summary (~80% fewer output tokens than search_listings). Prefer this tool for standard searches; use search_listings only when advanced filters (multi-country, condition, radius, seller_type, exclude_promoted, title_only, or images) are needed.',
      inputSchema: {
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
        .describe('Minimum price filter (in local currency, or in the currency specified by "currency")'),
      max_price: z
        .number()
        .nonnegative()
        .optional()
        .describe('Maximum price filter (in local currency, or in the currency specified by "currency")'),
      currency: z
        .string()
        .optional()
        .describe(
          'Optional ISO 4217 currency code (e.g. "PLN", "EUR", "USD") for min_price/max_price filtering (converted to local currency when different) and normalized price output'
        ),
      exclude_terms: z
        .array(z.string().min(1))
        .optional()
        .describe(
          'Drop listings containing any of these terms in title or description (case-insensitive)'
        ),
      require_all_terms: z
        .array(z.string().min(1))
        .optional()
        .describe(
          'Require all of these terms in the listing title (case-insensitive)'
        ),
      category: z
        .union([z.number(), z.string()])
        .optional()
        .describe('Optional category ID or category slug (e.g. "elektronika", 2182)'),
      location: z
        .union([z.number(), z.string()])
        .optional()
        .describe('Optional city/region name or ID (e.g. "Warszawa", "Lisboa")'),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe('Pagination offset (default: 0)'),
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({
      query,
      queries,
      domain,
      min_price,
      max_price,
      currency,
      exclude_terms,
      require_all_terms,
      category,
      location,
      offset,
      sort_by,
      limit,
    }) =>
      executeToolHandler(async () => {
        const resolvedDomain = resolveSingleDomain(domain);
        const adapter = adapterRegistry.getAdapter(resolvedDomain);
        const searchQueries = resolveSearchQueries(query, queries);
        const hasKeywordFilters = Boolean(
          (exclude_terms && exclude_terms.length > 0) ||
          (require_all_terms && require_all_terms.length > 0)
        );
        const fetchLimit = hasKeywordFilters ? Math.min(50, Math.max(limit * 2, 20)) : limit;

        if (searchQueries.length <= 1) {
          const result = await adapter.searchListings({
            query: searchQueries[0] ?? query,
            domain: resolvedDomain,
            minPrice: min_price,
            maxPrice: max_price,
            currency,
            categoryId: category,
            cityId: location,
            offset,
            sortBy: sort_by,
            limit: fetchLimit,
          });

          let listings = filterListingKeywords(result.listings, {
            excludeTerms: exclude_terms,
            requireAllTerms: require_all_terms,
          });
          listings = applyCurrencyNormalizationToListings(listings, currency);
          const consolidatedListings =
            limit !== undefined ? listings.slice(0, limit) : listings;

          return toBasicSearchResult({
            ...result,
            returnedCount: consolidatedListings.length,
            listings: consolidatedListings,
          });
        }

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
            categoryId: category,
            cityId: location,
            offset,
            sortBy: sort_by,
            limit: fetchLimit,
          });
          subResults.push(subResult);
        }

        const allListings = subResults.flatMap((r) => r.listings);
        const deduplicatedListings = deduplicateListings(allListings, resolvedDomain);
        const filteredListings = filterListingKeywords(deduplicatedListings, {
          excludeTerms: exclude_terms,
          requireAllTerms: require_all_terms,
        });
        const normalizedListings = applyCurrencyNormalizationToListings(
          filteredListings,
          currency
        );
        const sortedListings = sortListingItems(normalizedListings, sort_by, currency);
        const consolidatedListings =
          limit !== undefined ? sortedListings.slice(0, limit) : sortedListings;

        const consolidatedResult: NormalizedSearchResult = {
          platform: 'olx',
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

        return toBasicSearchResult(consolidatedResult);
      })
  );

  if (mode === 'full') {
    server.registerTool(
      `${prefix}search_listings`,
      {
        title: 'Search Listings (Advanced)',
        description:
          '[No login required] Advanced search for listings across one, multiple, or all 9 OLX marketplaces (default: olx.pl) with native filtering by price (with optional cross-currency conversion and ceiling rounding), category, location, radius distance, condition, delivery, anti-spam options, deep offer details, and optional base64 images in the MCP response.',
        inputSchema: {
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
          'OLX marketplace domain (e.g. "olx.pl", "olx.ro"), country code/name (e.g. "PL", "Romania"), or "all" / "europe" / "asia" to search multiple regions (default: olx.pl)'
        ),
      domains: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
          'Optional list of OLX domains, country codes (PL, PT, RO, BG, UA, KZ, UZ, IN, ID), country names, or "all" / "europe" / "asia" to search across multiple countries in one request'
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
          'Maximum number of photos to download per listing when include_images is true (1-10, default: 2; capped at 20 total images across the response)'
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
      exclude_terms: z
        .array(z.string().min(1))
        .optional()
        .describe(
          'Drop listings containing any of these terms in title or description (case-insensitive)'
        ),
      require_all_terms: z
        .array(z.string().min(1))
        .optional()
        .describe(
          'Require all of these terms in the listing title (case-insensitive)'
        ),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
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
      exclude_terms,
      require_all_terms,
    }) =>
      executeToolHandler(async () => {
        const shouldIncludeDetails = Boolean(include_details || include_images);
        const searchQueries = resolveSearchQueries(query, queries);
        const hasKeywordFilters = Boolean(
          (exclude_terms && exclude_terms.length > 0) ||
          (require_all_terms && require_all_terms.length > 0)
        );
        const fetchLimit = hasKeywordFilters ? Math.min(50, Math.max(limit * 2, 20)) : limit;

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
              limit: fetchLimit,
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

            let filteredListings = filterListingKeywords(multiResult.listings, {
              excludeTerms: exclude_terms,
              requireAllTerms: require_all_terms,
            });
            filteredListings = applyCurrencyNormalizationToListings(filteredListings, currency);
            const finalMultiListings =
              limit !== undefined ? filteredListings.slice(0, limit) : filteredListings;

            multiResult.listings = finalMultiListings;
            multiResult.returnedCount = finalMultiListings.length;

            if (multiResult.resultsByDomain) {
              for (const d of Object.keys(multiResult.resultsByDomain)) {
                const domSummary = multiResult.resultsByDomain[d as OlxDomain];
                if (domSummary) {
                  let dListings = filterListingKeywords(domSummary.listings, {
                    excludeTerms: exclude_terms,
                    requireAllTerms: require_all_terms,
                  });
                  dListings = applyCurrencyNormalizationToListings(dListings, currency);
                  domSummary.listings =
                    limit !== undefined ? dListings.slice(0, limit) : dListings;
                  domSummary.returnedCount = domSummary.listings.length;
                }
              }
            }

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
              limit: fetchLimit,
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
          const filteredListings = filterListingKeywords(deduplicatedListings, {
            excludeTerms: exclude_terms,
            requireAllTerms: require_all_terms,
          });
          const normalizedListings = applyCurrencyNormalizationToListings(
            filteredListings,
            currency
          );
          const sortedListings = sortListingItems(normalizedListings, sort_by, currency);
          const consolidatedListings =
            limit !== undefined ? sortedListings.slice(0, limit) : sortedListings;

          const allSucceededDomains = Array.from(
            new Set(subResults.flatMap((r) => r.succeededDomains))
          );

          const resultsByDomain: Partial<Record<OlxDomain, DomainSearchSummary>> = {};
          for (const d of allSucceededDomains) {
            const config = getDomainConfig(d);
            const domainAllListings = subResults.flatMap(
              (r) => r.resultsByDomain?.[d]?.listings ?? []
            );
            const domainDedupListings = deduplicateListings(domainAllListings, d);
            const domainFiltered = filterListingKeywords(domainDedupListings, {
              excludeTerms: exclude_terms,
              requireAllTerms: require_all_terms,
            });
            const domainNormalized = applyCurrencyNormalizationToListings(domainFiltered, currency);
            const domainSorted = sortListingItems(domainNormalized, sort_by, currency);
            const domainFinalListings =
              limit !== undefined ? domainSorted.slice(0, limit) : domainSorted;

            const domainTotalCount = Math.max(
              subResults.reduce((acc, r) => acc + (r.resultsByDomain?.[d]?.totalCount ?? 0), 0),
              domainDedupListings.length
            );

            const domainPriceFilter = subResults.find(
              (r) => r.resultsByDomain?.[d]?.priceFilter
            )?.resultsByDomain?.[d]?.priceFilter;

            resultsByDomain[d] = {
              platform: 'olx',
              domain: d,
              countryName: config.countryName,
              currency: config.currency,
              totalCount: domainTotalCount,
              returnedCount: domainFinalListings.length,
              ...(domainPriceFilter ? { priceFilter: domainPriceFilter } : {}),
              listings: domainFinalListings,
            };
          }

          const seenFailed = new Set<string>();
          const dedupedFailedDomains = subResults
            .flatMap((r) => r.failedDomains)
            .filter((f) => {
              if (seenFailed.has(f.domain)) return false;
              seenFailed.add(f.domain);
              return true;
            });

          const consolidatedResult: NormalizedMultiSearchResult = {
            platform: 'olx',
            domains: subResults[0]?.domains ?? [],
            succeededDomains: allSucceededDomains,
            failedDomains: dedupedFailedDomains,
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
            resultsByDomain,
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
            limit: fetchLimit,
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

          let filtered = filterListingKeywords(singleResult.listings, {
            excludeTerms: exclude_terms,
            requireAllTerms: require_all_terms,
          });
          filtered = applyCurrencyNormalizationToListings(filtered, currency);
          const finalItems = limit !== undefined ? filtered.slice(0, limit) : filtered;

          singleResult.listings = finalItems;
          singleResult.returnedCount = finalItems.length;
          singleResult.limit = limit ?? singleResult.limit;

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
            limit: fetchLimit,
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
        const filteredListings = filterListingKeywords(deduplicatedListings, {
          excludeTerms: exclude_terms,
          requireAllTerms: require_all_terms,
        });
        const normalizedListings = applyCurrencyNormalizationToListings(
          filteredListings,
          currency
        );
        const sortedListings = sortListingItems(normalizedListings, sort_by, currency);
        const consolidatedListings =
          limit !== undefined ? sortedListings.slice(0, limit) : sortedListings;

        const consolidatedResult: NormalizedSearchResult = {
          platform: 'olx',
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

  server.registerTool(
    `${prefix}get_listing_details`,
    {
      title: 'Get Listing Details',
      description:
        '[No login required] Retrieve complete details for a specific OLX listing including full description, parameters, high-res photos, seller info, delivery options, and optional base64 images in the MCP response.',
      inputSchema: {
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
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
    server.registerTool(
      `${prefix}get_seller_listings`,
      {
        title: 'Get Seller Listings',
        description:
          '[No login required] Retrieve all active listings published by a specific seller on OLX.',
        inputSchema: {
          user_id: z
            .union([z.string().trim().min(1), z.number().int().positive()])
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
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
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
