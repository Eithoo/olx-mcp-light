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
  resolveTargetDomains,
} from '../config/domains.js';
import { OlxWafError } from '../http/errors.js';
import {
  type BasicSearchResult,
  type BatchQueryBreakdown,
  type DomainSearchError,
  type DomainSearchSummary,
  ITEM_CONDITIONS,
  type NormalizedListingDetails,
  type NormalizedListingSummary,
  type NormalizedMultiSearchResult,
  type NormalizedPrice,
  type NormalizedSearchResult,
  type SearchListingsParams,
  SELLER_TYPES,
  SORT_OPTIONS,
  type TotalCountScope,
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
 * Maximum items requested per sub-query in a single-pass multi-query search, aligned with OLX's 50-item page cap.
 */
export const MAX_MULTI_QUERY_SUB_FETCH = 50;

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
    ...(result.upstreamTotalCount !== undefined
      ? { upstreamTotalCount: result.upstreamTotalCount }
      : {}),
    ...(result.totalCountScope !== undefined ? { totalCountScope: result.totalCountScope } : {}),
    returnedCount: result.returnedCount,
    ...(result.partial !== undefined ? { partial: result.partial } : {}),
    ...(result.completedQueries !== undefined ? { completedQueries: result.completedQueries } : {}),
    ...(result.failedQuery !== undefined ? { failedQuery: result.failedQuery } : {}),
    ...(result.skippedQueries !== undefined ? { skippedQueries: result.skippedQueries } : {}),
    ...(result.wafError !== undefined ? { wafError: result.wafError } : {}),
    ...(result.queryBreakdown !== undefined ? { queryBreakdown: result.queryBreakdown } : {}),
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

type SearchListingEntry =
  | NormalizedListingSummary<OlxDomain>
  | NormalizedListingDetails<OlxDomain>;

interface BucketMergeEntry {
  queryIndex: number;
  cappedItems: SearchListingEntry[];
}

function mergeAndDeduplicateQueryBuckets(
  entries: ReadonlyArray<BucketMergeEntry>,
  sortBy: SearchListingsParams['sortBy'],
  fallbackDomain: OlxDomain
): {
  deduplicated: SearchListingEntry[];
  listingOriginQueryIndex: Map<string, number>;
} {
  const candidates: Array<{ queryIndex: number; listing: SearchListingEntry }> = [];

  if (sortBy === 'relevance') {
    let maxBucketLen = 0;
    for (const entry of entries) {
      if (entry.cappedItems.length > maxBucketLen) {
        maxBucketLen = entry.cappedItems.length;
      }
    }
    for (let rank = 0; rank < maxBucketLen; rank++) {
      for (const entry of entries) {
        const listing = entry.cappedItems[rank];
        if (listing !== undefined) {
          candidates.push({ queryIndex: entry.queryIndex, listing });
        }
      }
    }
  } else {
    for (const entry of entries) {
      for (const listing of entry.cappedItems) {
        candidates.push({ queryIndex: entry.queryIndex, listing });
      }
    }
  }

  const seenKeys = new Set<string>();
  const listingOriginQueryIndex = new Map<string, number>();
  const deduplicated: SearchListingEntry[] = [];

  for (const candidate of candidates) {
    const key = getListingCompositeKey(candidate.listing, fallbackDomain);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      listingOriginQueryIndex.set(key, candidate.queryIndex);
      deduplicated.push(candidate.listing);
    }
  }

  return { deduplicated, listingOriginQueryIndex };
}

function isSubQueryResultExact(
  sub: {
    partial?: boolean;
    totalCount: number;
    totalCountScope?: TotalCountScope;
    listings: ReadonlyArray<unknown>;
    limit?: number;
  },
  offset: number,
  effectiveLimitFallback: number
): boolean {
  if (sub.partial) {
    return false;
  }
  const effectiveSubLimit = Math.min(
    effectiveLimitFallback,
    sub.limit && sub.limit > 0 ? sub.limit : effectiveLimitFallback
  );
  if (sub.totalCountScope === 'filtered_exact') {
    return sub.listings.length >= sub.totalCount;
  }
  if (sub.totalCountScope === 'filtered_window') {
    return false;
  }
  return (
    offset === 0 &&
    sub.totalCount <= effectiveSubLimit &&
    sub.listings.length < effectiveSubLimit
  );
}

function computeSubQueryFetchLimit(
  limit: number,
  offset: number,
  fetchLimit: number,
  perQueryLimit: number | undefined,
  hasKeywordFilters: boolean,
  includeDetails: boolean | undefined
): number {
  if (offset > 0) {
    if (perQueryLimit !== undefined && !hasKeywordFilters) {
      return !includeDetails
        ? Math.min(MAX_MULTI_QUERY_SUB_FETCH, Math.max(offset + limit, perQueryLimit))
        : Math.min(MAX_MULTI_QUERY_SUB_FETCH, offset + limit, perQueryLimit);
    }
    if (perQueryLimit !== undefined && hasKeywordFilters) {
      return Math.min(
        MAX_MULTI_QUERY_SUB_FETCH,
        Math.max((offset + limit) * 2, perQueryLimit * 2, 20)
      );
    }
    return Math.min(
      MAX_MULTI_QUERY_SUB_FETCH,
      hasKeywordFilters ? Math.max((offset + limit) * 2, 20) : offset + limit
    );
  }

  return includeDetails && perQueryLimit !== undefined && !hasKeywordFilters
    ? Math.min(fetchLimit, perQueryLimit)
    : fetchLimit;
}

interface SingleDomainPipelineOptions {
  resolvedDomain: OlxDomain;
  rawQuery?: string;
  searchQueries: string[];
  baseParams: Omit<SearchListingsParams<OlxDomain>, 'domain' | 'query' | 'limit' | 'offset' | 'sortBy'>;
  limit: number;
  perQueryLimit?: number;
  offset: number;
  sortBy: SearchListingsParams['sortBy'];
  currency?: string;
  excludeTerms?: string[];
  requireAllTerms?: string[];
}

async function executeSingleDomainSearchPipeline(
  adapterRegistry: AdapterRegistry,
  options: SingleDomainPipelineOptions
): Promise<NormalizedSearchResult<OlxDomain>> {
  const {
    resolvedDomain,
    rawQuery,
    searchQueries,
    baseParams,
    limit,
    perQueryLimit,
    offset,
    sortBy,
    currency,
    excludeTerms,
    requireAllTerms,
  } = options;

  const adapter = adapterRegistry.getAdapter(resolvedDomain);
  const hasExcludeTerms = Boolean(excludeTerms?.some((t) => t.trim().length > 0));
  const hasRequireAllTerms = Boolean(requireAllTerms?.some((t) => t.trim().length > 0));
  const hasKeywordFilters = hasExcludeTerms || hasRequireAllTerms;
  const fetchLimit = hasKeywordFilters
    ? Math.min(MAX_MULTI_QUERY_SUB_FETCH, Math.max(limit * 2, 20))
    : limit;

  if (searchQueries.length <= 1) {
    const single = await adapter.searchListings({
      ...baseParams,
      query: searchQueries[0] ?? rawQuery,
      domain: resolvedDomain,
      offset,
      sortBy,
      limit: fetchLimit,
      ...(hasExcludeTerms ? { excludeTerms } : {}),
    });

    if (!hasRequireAllTerms) {
      const normalized = applyCurrencyNormalizationToListings(single.listings, currency);
      const sliced = normalized.slice(0, limit);
      return {
        ...single,
        listings: sliced,
        returnedCount: sliced.length,
        limit,
      };
    }

    let filtered = filterListingKeywords(single.listings, {
      excludeTerms,
      requireAllTerms,
    });
    filtered = applyCurrencyNormalizationToListings(filtered, currency);
    const sliced = filtered.slice(0, limit);

    const totalCountScope: TotalCountScope = isSubQueryResultExact(single, offset, fetchLimit)
      ? 'filtered_exact'
      : 'filtered_window';

    return {
      ...single,
      upstreamTotalCount: single.upstreamTotalCount ?? single.totalCount,
      totalCount: filtered.length,
      totalCountScope,
      listings: sliced,
      returnedCount: sliced.length,
      limit,
    };
  }

  const subQueryFetchLimit = computeSubQueryFetchLimit(
    limit,
    offset,
    fetchLimit,
    perQueryLimit,
    hasKeywordFilters,
    baseParams.includeDetails
  );

  interface CompletedSingleSubQuery extends BucketMergeEntry {
    query: string;
    result: NormalizedSearchResult<OlxDomain>;
    matchedItems: SearchListingEntry[];
  }

  const completedEntries: CompletedSingleSubQuery[] = [];
  const breakdownByIndex = new Map<number, BatchQueryBreakdown>();
  let partial = false;
  let failedQuery: string | undefined;
  let skippedQueries: string[] | undefined;
  let wafError: Record<string, unknown> | undefined;
  let anyTruncatedByPerQueryLimit = false;

  for (let i = 0; i < searchQueries.length; i++) {
    const currentQuery = searchQueries[i]!;
    if (i > 0 && DEFAULT_MULTI_QUERY_DELAY_MS > 0) {
      await delay(DEFAULT_MULTI_QUERY_DELAY_MS);
    }

    try {
      const subResult = await adapter.searchListings({
        ...baseParams,
        query: currentQuery,
        domain: resolvedDomain,
        offset: 0,
        sortBy,
        limit: subQueryFetchLimit,
        ...(hasExcludeTerms ? { excludeTerms } : {}),
      });

      const keywordFiltered = hasRequireAllTerms
        ? filterListingKeywords(subResult.listings, {
            excludeTerms,
            requireAllTerms,
          })
        : subResult.listings;
      const normalized = applyCurrencyNormalizationToListings(keywordFiltered, currency);
      const bucketSorted =
        perQueryLimit !== undefined
          ? sortListingItems(normalized, sortBy, currency)
          : normalized;
      const cappedItems =
        perQueryLimit !== undefined ? bucketSorted.slice(0, perQueryLimit) : bucketSorted;

      if (perQueryLimit !== undefined && normalized.length > cappedItems.length) {
        anyTruncatedByPerQueryLimit = true;
      }

      completedEntries.push({
        queryIndex: i,
        query: currentQuery,
        result: subResult,
        matchedItems: normalized,
        cappedItems,
      });

      breakdownByIndex.set(i, {
        query: currentQuery,
        status: 'ok',
        upstreamTotalCount: subResult.upstreamTotalCount ?? subResult.totalCount,
        matchedCount:
          !hasRequireAllTerms && subResult.totalCountScope !== undefined
            ? subResult.totalCount
            : normalized.length,
        returnedCount: 0,
      });

      if (subResult.partial) {
        partial = true;
        if (subResult.wafError) {
          wafError = subResult.wafError;
        }
        skippedQueries = searchQueries.slice(i + 1);
        for (let j = i + 1; j < searchQueries.length; j++) {
          breakdownByIndex.set(j, {
            query: searchQueries[j]!,
            status: 'skipped',
            matchedCount: 0,
            returnedCount: 0,
          });
        }
        break;
      }
    } catch (error) {
      if (error instanceof OlxWafError) {
        if (completedEntries.length === 0) {
          throw error;
        }
        partial = true;
        failedQuery = currentQuery;
        skippedQueries = searchQueries.slice(i + 1);
        wafError = error.toJSON();
        breakdownByIndex.set(i, {
          query: currentQuery,
          status: 'waf_blocked',
          matchedCount: 0,
          returnedCount: 0,
        });
        for (let j = i + 1; j < searchQueries.length; j++) {
          breakdownByIndex.set(j, {
            query: searchQueries[j]!,
            status: 'skipped',
            matchedCount: 0,
            returnedCount: 0,
          });
        }
        break;
      }
      throw error;
    }
  }

  const { deduplicated, listingOriginQueryIndex } = mergeAndDeduplicateQueryBuckets(
    completedEntries,
    sortBy,
    resolvedDomain
  );
  const sorted = sortListingItems(deduplicated, sortBy, currency);
  const sliced = sorted.slice(offset, offset + limit);

  for (const item of sliced) {
    const key = getListingCompositeKey(item, resolvedDomain);
    const originIdx = listingOriginQueryIndex.get(key);
    if (originIdx !== undefined) {
      const entry = breakdownByIndex.get(originIdx);
      if (entry) {
        entry.returnedCount += 1;
      }
    }
  }

  const queryBreakdown: BatchQueryBreakdown[] = searchQueries.map(
    (q, idx) =>
      breakdownByIndex.get(idx) ?? {
        query: q,
        status: 'skipped',
        matchedCount: 0,
        returnedCount: 0,
      }
  );

  const anyClientSideFiltered =
    hasKeywordFilters || completedEntries.some((e) => e.result.totalCountScope !== undefined);

  const allMatchedDeduplicatedCount =
    perQueryLimit !== undefined
      ? deduplicateListings(
          completedEntries.flatMap((e) => e.matchedItems),
          resolvedDomain
        ).length
      : deduplicated.length;

  const maxSubMatchedCount = completedEntries.reduce((max, entry) => {
    const breakdown = breakdownByIndex.get(entry.queryIndex);
    return Math.max(max, breakdown?.matchedCount ?? entry.matchedItems.length);
  }, 0);

  const resolvedTotalCount = anyClientSideFiltered
    ? Math.max(allMatchedDeduplicatedCount, maxSubMatchedCount)
    : Math.max(
        completedEntries.reduce((acc, e) => acc + (e.result.totalCount ?? 0), 0),
        deduplicated.length
      );

  const sumUpstreamTotalCount = completedEntries.reduce(
    (sum, e) => sum + (e.result.upstreamTotalCount ?? e.result.totalCount),
    0
  );

  const allSubQueriesExact =
    !partial &&
    !anyTruncatedByPerQueryLimit &&
    offset + limit <= MAX_MULTI_QUERY_SUB_FETCH &&
    completedEntries.every((entry) => isSubQueryResultExact(entry.result, 0, subQueryFetchLimit));

  const resolvedCategoryId = completedEntries.find(
    (e) => e.result.resolvedCategoryId !== undefined
  )?.result.resolvedCategoryId;
  const resolvedCityId = completedEntries.find(
    (e) => e.result.resolvedCityId !== undefined
  )?.result.resolvedCityId;
  const resolvedRegionId = completedEntries.find(
    (e) => e.result.resolvedRegionId !== undefined
  )?.result.resolvedRegionId;
  const priceFilter = completedEntries.find(
    (e) => e.result.priceFilter !== undefined
  )?.result.priceFilter;

  return {
    platform: 'olx',
    domain: resolvedDomain,
    query: searchQueries.join(', '),
    totalCount: resolvedTotalCount,
    ...(anyClientSideFiltered
      ? {
          upstreamTotalCount: Math.max(sumUpstreamTotalCount, resolvedTotalCount),
          totalCountScope: allSubQueriesExact ? 'filtered_exact' : 'filtered_window',
        }
      : {}),
    returnedCount: sliced.length,
    offset,
    limit,
    ...(resolvedCategoryId !== undefined ? { resolvedCategoryId } : {}),
    ...(resolvedCityId !== undefined ? { resolvedCityId } : {}),
    ...(resolvedRegionId !== undefined ? { resolvedRegionId } : {}),
    ...(priceFilter !== undefined ? { priceFilter } : {}),
    ...(partial
      ? {
          partial: true,
          completedQueries: completedEntries.map((e) => e.query),
          ...(failedQuery !== undefined ? { failedQuery } : {}),
          skippedQueries: skippedQueries ?? [],
          ...(wafError !== undefined ? { wafError } : {}),
        }
      : {}),
    queryBreakdown,
    listings: sliced,
  };
}

interface MultiDomainPipelineOptions {
  domainInput: string;
  domainsInput?: string | string[];
  rawQuery?: string;
  searchQueries: string[];
  baseParams: Omit<SearchListingsParams<OlxDomain>, 'domain' | 'query' | 'limit' | 'offset' | 'sortBy'>;
  limit: number;
  perQueryLimit?: number;
  offset: number;
  sortBy: SearchListingsParams['sortBy'];
  currency?: string;
  minPrice?: number;
  maxPrice?: number;
  excludeTerms?: string[];
  requireAllTerms?: string[];
}

async function executeMultiDomainSearchPipeline(
  adapterRegistry: AdapterRegistry,
  options: MultiDomainPipelineOptions
): Promise<NormalizedMultiSearchResult<OlxDomain>> {
  const {
    domainInput,
    domainsInput,
    rawQuery,
    searchQueries,
    baseParams,
    limit,
    perQueryLimit,
    offset,
    sortBy,
    currency,
    minPrice,
    maxPrice,
    excludeTerms,
    requireAllTerms,
  } = options;

  const fallbackDomain =
    !isMultiDomainSelector(domainInput, undefined) && domainInput
      ? resolveSingleDomain(domainInput)
      : DEFAULT_DOMAIN;

  const hasExcludeTerms = Boolean(excludeTerms?.some((t) => t.trim().length > 0));
  const hasRequireAllTerms = Boolean(requireAllTerms?.some((t) => t.trim().length > 0));
  const hasKeywordFilters = hasExcludeTerms || hasRequireAllTerms;
  const fetchLimit = hasKeywordFilters
    ? Math.min(MAX_MULTI_QUERY_SUB_FETCH, Math.max(limit * 2, 20))
    : limit;

  if (searchQueries.length <= 1) {
    const singleQueryFetchLimit = Math.min(
      MAX_MULTI_QUERY_SUB_FETCH,
      Math.max(offset + limit, fetchLimit)
    );
    const multiResult = await adapterRegistry.searchMultiRegion({
      ...baseParams,
      domains: domainsInput ?? domainInput,
      defaultDomain: fallbackDomain,
      query: searchQueries[0] ?? rawQuery,
      limit: singleQueryFetchLimit,
      offset: 0,
      sortBy,
      currency,
      skipFinalSlice: true,
      ...(hasExcludeTerms ? { excludeTerms } : {}),
    });

    let filteredListings = hasRequireAllTerms
      ? filterListingKeywords(multiResult.listings, {
          excludeTerms,
          requireAllTerms,
        })
      : multiResult.listings;
    filteredListings = applyCurrencyNormalizationToListings(filteredListings, currency);
    const finalMultiListings = filteredListings.slice(offset, offset + limit);

    multiResult.listings = finalMultiListings;
    multiResult.returnedCount = finalMultiListings.length;

    const finalIdsByDomain = new Map<OlxDomain, string[]>();
    for (const item of finalMultiListings) {
      const list = finalIdsByDomain.get(item.domain) ?? [];
      list.push(item.id);
      finalIdsByDomain.set(item.domain, list);
    }

    if (multiResult.resultsByDomain) {
      for (const d of Object.keys(multiResult.resultsByDomain)) {
        const domSummary = multiResult.resultsByDomain[d as OlxDomain];
        if (!domSummary) {
          continue;
        }
        const rawDomainListings = domSummary.listings ?? [];
        const rawDomainCount = rawDomainListings.length;
        const origTotalCount = domSummary.totalCount;
        const origUpstreamTotalCount = domSummary.upstreamTotalCount ?? origTotalCount;
        const origScope = domSummary.totalCountScope;

        if (hasRequireAllTerms) {
          const dListings = filterListingKeywords(rawDomainListings, {
            excludeTerms,
            requireAllTerms,
          });
          domSummary.upstreamTotalCount = origUpstreamTotalCount;
          domSummary.totalCount = dListings.length;
          domSummary.totalCountScope =
            !domSummary.partial &&
            ((origScope === 'filtered_exact' && rawDomainCount >= origTotalCount) ||
              (origScope === undefined &&
                origTotalCount <= singleQueryFetchLimit &&
                rawDomainCount < singleQueryFetchLimit))
              ? 'filtered_exact'
              : 'filtered_window';
        }

        delete domSummary.listings;
        const domainIds = finalIdsByDomain.get(d as OlxDomain) ?? [];
        domSummary.listingIds = domainIds;
        domSummary.returnedCount = domainIds.length;
      }
    }

    if (hasRequireAllTerms) {
      const domainSummaries = multiResult.succeededDomains
        .map((d) => multiResult.resultsByDomain[d])
        .filter((s): s is DomainSearchSummary<OlxDomain> => s !== undefined);
      const sumUpstream = domainSummaries.reduce(
        (acc, s) => acc + (s.upstreamTotalCount ?? s.totalCount),
        0
      );
      const allDomainsExact =
        !multiResult.partial &&
        domainSummaries.length > 0 &&
        domainSummaries.every((s) => s.totalCountScope === 'filtered_exact');

      multiResult.totalCount = filteredListings.length;
      multiResult.upstreamTotalCount = Math.max(
        multiResult.upstreamTotalCount ?? sumUpstream,
        filteredListings.length
      );
      multiResult.totalCountScope = allDomainsExact ? 'filtered_exact' : 'filtered_window';
    }

    return multiResult;
  }

  // Multi-domain multi-query batch execution
  const targetDomains = resolveTargetDomains(domainsInput ?? domainInput);
  const subQueryFetchLimit = computeSubQueryFetchLimit(
    limit,
    offset,
    fetchLimit,
    perQueryLimit,
    hasKeywordFilters,
    baseParams.includeDetails
  );

  interface CompletedMergedSubQuery extends BucketMergeEntry {
    query: string;
    subResult: NormalizedMultiSearchResult<OlxDomain>;
    matchedItems: SearchListingEntry[];
  }

  interface CompletedDomainSubQuery extends BucketMergeEntry {
    subSummary: DomainSearchSummary<OlxDomain>;
    matchedItems: SearchListingEntry[];
    truncatedByPerQueryLimit: boolean;
  }

  let activeDomains: OlxDomain[] = [...targetDomains];
  const persistentErrorsByDomain: Partial<Record<OlxDomain, DomainSearchError<OlxDomain>>> = {};
  const domainSubEntries = new Map<OlxDomain, CompletedDomainSubQuery[]>();
  const domainHitWaf = new Set<OlxDomain>();
  const domainWafErrorObj = new Map<OlxDomain, Record<string, unknown>>();
  const succeededDomainSet = new Set<OlxDomain>();

  const completedMergedEntries: CompletedMergedSubQuery[] = [];
  const breakdownByIndex = new Map<number, BatchQueryBreakdown>();

  let anyDomainHitWaf = false;
  let partial = false;
  let failedQuery: string | undefined;
  let skippedQueries: string[] | undefined;
  let topWafError: Record<string, unknown> | undefined;
  let anyMergedTruncatedByPerQueryLimit = false;
  let requestedCurrency: string | undefined = currency?.trim()
    ? currency.trim().toUpperCase()
    : undefined;

  for (let i = 0; i < searchQueries.length; i++) {
    if (activeDomains.length === 0) {
      break;
    }

    const currentQuery = searchQueries[i]!;
    if (i > 0 && DEFAULT_MULTI_QUERY_DELAY_MS > 0) {
      await delay(DEFAULT_MULTI_QUERY_DELAY_MS);
    }

    const subResult = await adapterRegistry.searchMultiRegion({
      ...baseParams,
      domains: activeDomains,
      defaultDomain: fallbackDomain,
      query: currentQuery,
      limit: subQueryFetchLimit,
      offset: 0,
      sortBy,
      currency,
      skipFinalSlice: true,
      ...(hasExcludeTerms ? { excludeTerms } : {}),
    });

    if (!requestedCurrency && subResult.requestedCurrency) {
      requestedCurrency = subResult.requestedCurrency;
    }
    if (subResult.partial && subResult.wafError && !topWafError) {
      topWafError = subResult.wafError;
    }

    let queryHadWaf = false;
    const nextActiveDomains: OlxDomain[] = [];

    for (const d of activeDomains) {
      const err = subResult.errorsByDomain[d];
      const domSummary = subResult.resultsByDomain[d];

      if (err) {
        const prevErr = persistentErrorsByDomain[d];
        if (!prevErr || (prevErr.code !== 'OLX_WAF_BLOCKED' && err.code === 'OLX_WAF_BLOCKED')) {
          persistentErrorsByDomain[d] = err;
        }
        if (err.code === 'OLX_WAF_BLOCKED') {
          queryHadWaf = true;
          domainHitWaf.add(d);
          if (subResult.wafError && !domainWafErrorObj.has(d)) {
            domainWafErrorObj.set(d, subResult.wafError);
          }
          continue;
        }
        nextActiveDomains.push(d);
        continue;
      }

      if (domSummary?.partial) {
        queryHadWaf = true;
        domainHitWaf.add(d);
        if (domSummary.wafError && !domainWafErrorObj.has(d)) {
          domainWafErrorObj.set(d, domSummary.wafError);
        }
        continue;
      }

      nextActiveDomains.push(d);
    }

    if (queryHadWaf) {
      anyDomainHitWaf = true;
    }
    activeDomains = nextActiveDomains;

    for (const d of subResult.succeededDomains) {
      succeededDomainSet.add(d);
      const domSummary = subResult.resultsByDomain[d];
      if (!domSummary) {
        continue;
      }
      const rawDomListings = domSummary.listings ?? [];
      const dFiltered = hasRequireAllTerms
        ? filterListingKeywords(rawDomListings, {
            excludeTerms,
            requireAllTerms,
          })
        : rawDomListings;
      const dNormalized = applyCurrencyNormalizationToListings(dFiltered, currency);
      const dBucketSorted =
        perQueryLimit !== undefined
          ? sortListingItems(dNormalized, sortBy, currency)
          : dNormalized;
      const dCapped =
        perQueryLimit !== undefined ? dBucketSorted.slice(0, perQueryLimit) : dBucketSorted;
      const dTruncated = perQueryLimit !== undefined && dNormalized.length > dCapped.length;

      const list = domainSubEntries.get(d) ?? [];
      list.push({
        queryIndex: i,
        subSummary: domSummary,
        matchedItems: dNormalized,
        cappedItems: dCapped,
        truncatedByPerQueryLimit: dTruncated,
      });
      domainSubEntries.set(d, list);
    }

    const subFiltered = hasRequireAllTerms
      ? filterListingKeywords(subResult.listings, {
          excludeTerms,
          requireAllTerms,
        })
      : subResult.listings;
    const subNormalized = applyCurrencyNormalizationToListings(subFiltered, currency);
    const subBucketSorted =
      perQueryLimit !== undefined
        ? sortListingItems(subNormalized, sortBy, currency)
        : subNormalized;
    const subCapped =
      perQueryLimit !== undefined ? subBucketSorted.slice(0, perQueryLimit) : subBucketSorted;

    if (perQueryLimit !== undefined && subNormalized.length > subCapped.length) {
      anyMergedTruncatedByPerQueryLimit = true;
    }

    if (subResult.succeededDomains.length > 0 || !queryHadWaf) {
      completedMergedEntries.push({
        queryIndex: i,
        query: currentQuery,
        subResult,
        matchedItems: subNormalized,
        cappedItems: subCapped,
      });
      breakdownByIndex.set(i, {
        query: currentQuery,
        status: 'ok',
        upstreamTotalCount: subResult.upstreamTotalCount ?? subResult.totalCount,
        matchedCount:
          !hasRequireAllTerms && subResult.totalCountScope !== undefined
            ? subResult.totalCount
            : subNormalized.length,
        returnedCount: 0,
      });
    } else {
      breakdownByIndex.set(i, {
        query: currentQuery,
        status: 'waf_blocked',
        matchedCount: 0,
        returnedCount: 0,
      });
    }

    if (activeDomains.length === 0 && anyDomainHitWaf) {
      partial = true;
      if (subResult.succeededDomains.length === 0) {
        failedQuery = currentQuery;
      }
      skippedQueries = searchQueries.slice(i + 1);
      for (let j = i + 1; j < searchQueries.length; j++) {
        breakdownByIndex.set(j, {
          query: searchQueries[j]!,
          status: 'skipped',
          matchedCount: 0,
          returnedCount: 0,
        });
      }
      break;
    }
  }

  if (anyDomainHitWaf) {
    partial = true;
  }

  const { deduplicated, listingOriginQueryIndex } = mergeAndDeduplicateQueryBuckets(
    completedMergedEntries,
    sortBy,
    fallbackDomain
  );
  const sortedListings = sortListingItems(deduplicated, sortBy, currency);
  const consolidatedListings = sortedListings.slice(offset, offset + limit);

  const finalIdsByDomain = new Map<OlxDomain, string[]>();
  for (const item of consolidatedListings) {
    const list = finalIdsByDomain.get(item.domain) ?? [];
    list.push(item.id);
    finalIdsByDomain.set(item.domain, list);
  }

  for (const item of consolidatedListings) {
    const key = getListingCompositeKey(item, fallbackDomain);
    const originIdx = listingOriginQueryIndex.get(key);
    if (originIdx !== undefined) {
      const entry = breakdownByIndex.get(originIdx);
      if (entry) {
        entry.returnedCount += 1;
      }
    }
  }

  const queryBreakdown: BatchQueryBreakdown[] = searchQueries.map(
    (q, idx) =>
      breakdownByIndex.get(idx) ?? {
        query: q,
        status: 'skipped',
        matchedCount: 0,
        returnedCount: 0,
      }
  );

  const allSucceededDomains = targetDomains.filter((d) => succeededDomainSet.has(d));
  const resultsByDomain: Partial<Record<OlxDomain, DomainSearchSummary<OlxDomain>>> = {};

  for (const d of allSucceededDomains) {
    const config = getDomainConfig(d);
    const entries = domainSubEntries.get(d) ?? [];
    const { deduplicated: domDedup } = mergeAndDeduplicateQueryBuckets(entries, sortBy, d);

    const domClientFiltered =
      hasKeywordFilters || entries.some((e) => e.subSummary.totalCountScope !== undefined);
    const domTruncatedByPerQuery = entries.some((e) => e.truncatedByPerQueryLimit);
    const domIsPartial = domainHitWaf.has(d) || entries.some((e) => Boolean(e.subSummary.partial));
    const domWafErr =
      entries.find((e) => e.subSummary.wafError)?.subSummary.wafError ?? domainWafErrorObj.get(d);

    const domAllMatchedDedup =
      perQueryLimit !== undefined
        ? deduplicateListings(
            entries.flatMap((e) => e.matchedItems),
            d
          ).length
        : domDedup.length;

    const domMaxSubMatched = entries.reduce((max, e) => {
      const count =
        !hasRequireAllTerms && e.subSummary.totalCountScope !== undefined
          ? e.subSummary.totalCount
          : e.matchedItems.length;
      return Math.max(max, count);
    }, 0);

    const domTotalCount = domClientFiltered
      ? Math.max(domAllMatchedDedup, domMaxSubMatched)
      : Math.max(
          entries.reduce((acc, e) => acc + (e.subSummary.totalCount ?? 0), 0),
          domDedup.length
        );

    const domUpstreamTotalCount = entries.reduce(
      (acc, e) => acc + (e.subSummary.upstreamTotalCount ?? e.subSummary.totalCount),
      0
    );

    const domAllExact =
      !domIsPartial &&
      !domTruncatedByPerQuery &&
      offset + limit <= MAX_MULTI_QUERY_SUB_FETCH &&
      entries.every((e) =>
        isSubQueryResultExact(
          {
            partial: e.subSummary.partial,
            totalCount: e.subSummary.totalCount,
            totalCountScope: e.subSummary.totalCountScope,
            listings: e.subSummary.listings ?? [],
            limit: subQueryFetchLimit,
          },
          0,
          subQueryFetchLimit
        )
      );

    const domainPriceFilter = entries.find((e) => e.subSummary.priceFilter)?.subSummary.priceFilter;
    const domainIds = finalIdsByDomain.get(d) ?? [];

    resultsByDomain[d] = {
      platform: 'olx',
      domain: d,
      countryName: config.countryName,
      currency: config.currency,
      totalCount: domTotalCount,
      ...(domClientFiltered
        ? {
            upstreamTotalCount: Math.max(domUpstreamTotalCount, domTotalCount),
            totalCountScope: domAllExact ? 'filtered_exact' : 'filtered_window',
          }
        : {}),
      returnedCount: domainIds.length,
      listingIds: domainIds,
      ...(domainPriceFilter ? { priceFilter: domainPriceFilter } : {}),
      ...(domIsPartial ? { partial: true } : {}),
      ...(domIsPartial && domWafErr ? { wafError: domWafErr } : {}),
    };
  }

  const dedupedFailedDomains: DomainSearchError<OlxDomain>[] = [];
  for (const d of targetDomains) {
    const err = persistentErrorsByDomain[d];
    if (err) {
      dedupedFailedDomains.push(err);
    }
  }

  const anyClientFiltered =
    hasKeywordFilters ||
    completedMergedEntries.some((e) => e.subResult.totalCountScope !== undefined);

  const allMatchedDeduplicatedCount =
    perQueryLimit !== undefined
      ? deduplicateListings(
          completedMergedEntries.flatMap((e) => e.matchedItems),
          fallbackDomain
        ).length
      : deduplicated.length;

  const maxSubMatchedCount = completedMergedEntries.reduce((max, entry) => {
    const breakdown = breakdownByIndex.get(entry.queryIndex);
    return Math.max(max, breakdown?.matchedCount ?? entry.matchedItems.length);
  }, 0);

  const resolvedTotalCount = anyClientFiltered
    ? Math.max(allMatchedDeduplicatedCount, maxSubMatchedCount)
    : Math.max(
        completedMergedEntries.reduce((acc, e) => acc + (e.subResult.totalCount ?? 0), 0),
        deduplicated.length
      );

  const sumUpstreamTotalCount = completedMergedEntries.reduce(
    (sum, e) => sum + (e.subResult.upstreamTotalCount ?? e.subResult.totalCount),
    0
  );

  const allDomainsExact =
    !partial &&
    !anyMergedTruncatedByPerQueryLimit &&
    offset + limit <= MAX_MULTI_QUERY_SUB_FETCH &&
    allSucceededDomains.length > 0 &&
    allSucceededDomains.every((d) => resultsByDomain[d]?.totalCountScope === 'filtered_exact');

  return {
    platform: 'olx',
    domains: targetDomains,
    succeededDomains: allSucceededDomains,
    failedDomains: dedupedFailedDomains,
    errorsByDomain: persistentErrorsByDomain,
    query: searchQueries.join(', '),
    ...(requestedCurrency ? { requestedCurrency } : {}),
    ...(minPrice !== undefined ? { requestedMinPrice: minPrice } : {}),
    ...(maxPrice !== undefined ? { requestedMaxPrice: maxPrice } : {}),
    totalCount: resolvedTotalCount,
    ...(anyClientFiltered
      ? {
          upstreamTotalCount: Math.max(sumUpstreamTotalCount, resolvedTotalCount),
          totalCountScope: allDomainsExact ? 'filtered_exact' : 'filtered_window',
        }
      : {}),
    returnedCount: consolidatedListings.length,
    ...(partial
      ? {
          partial: true,
          completedQueries: completedMergedEntries.map((e) => e.query),
          ...(failedQuery !== undefined ? { failedQuery } : {}),
          skippedQueries: skippedQueries ?? [],
          ...(topWafError !== undefined ? { wafError: topWafError } : {}),
        }
      : {}),
    queryBreakdown,
    resultsByDomain,
    listings: consolidatedListings,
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
  const prefix = normalizeToolPrefix(options.toolPrefix);

  const basicSearchDescription =
    mode === 'full'
      ? `[No login required] Fast, token-efficient basic OLX search by keyword, country, price range (with automatic cross-currency conversion when currency is specified), category, and location. Returns a compact listing summary (~80% fewer output tokens than ${prefix}search_listings). Prefer one queries[] batch with per_query_limit when mixing broad and niche queries (bounded single-pass ceiling: offset + limit <= 50 per sub-query); use ${prefix}search_listings only when advanced filters (multi-country, condition, radius, seller_type, exclude_promoted, title_only, or images) are needed.`
      : '[No login required] Fast, token-efficient basic OLX search by keyword, country, price range (with automatic cross-currency conversion when currency is specified), category, and location. Returns a compact listing summary. Prefer one queries[] batch with per_query_limit when mixing broad and niche queries (bounded single-pass ceiling: offset + limit <= 50 per sub-query).';

  server.registerTool(
    `${prefix}search_listings_basic`,
    {
      title: 'Search Listings (Basic)',
      description: basicSearchDescription,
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
          'Batch multiple search queries into a single deduplicated result set (bounded single-pass ceiling: offset + limit <= 50 per sub-query; switch to single-query pagination or narrower queries for deeper paging)'
        ),
      per_query_limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Max listings contributed per sub-query when batching queries[] (1-50)'),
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
        .describe(
          'Pagination offset (default: 0; for batched queries[], bounded single-pass ceiling is offset + limit <= 50 per sub-query)'
        ),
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
      per_query_limit,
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
        const result = await executeSingleDomainSearchPipeline(adapterRegistry, {
          resolvedDomain: resolveSingleDomain(domain),
          rawQuery: query,
          searchQueries: resolveSearchQueries(query, queries),
          baseParams: {
            minPrice: min_price,
            maxPrice: max_price,
            currency,
            categoryId: category,
            cityId: location,
          },
          limit,
          perQueryLimit: per_query_limit,
          offset,
          sortBy: sort_by,
          currency,
          excludeTerms: exclude_terms,
          requireAllTerms: require_all_terms,
        });
        return toBasicSearchResult(result);
      })
  );

  if (mode === 'full') {
    server.registerTool(
      `${prefix}search_listings`,
      {
        title: 'Search Listings (Advanced)',
        description:
          '[No login required] Advanced search for listings across one, multiple, or all 9 OLX marketplaces (default: olx.pl) with native filtering by price (with optional cross-currency conversion and floor/ceiling rounding), category, location, radius distance, condition, delivery, anti-spam options, deep offer details, and optional base64 images in the MCP response. Use queries[] with per_query_limit when combining broad and niche terms (multi-query and multi-domain searches share a bounded 50-item single-pass pagination ceiling: offset + limit <= 50), and pair title_only: true with category when sorting by price_asc to filter accessory noise.',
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
          'Batch multiple search queries into a single deduplicated result set (bounded single-pass ceiling: offset + limit <= 50 per sub-query; switch to single-query single-market pagination or narrower queries for deeper paging)'
        ),
      per_query_limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Max listings contributed per sub-query when batching queries[] (1-50)'),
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
          'Optional ISO 4217 currency code (e.g. "PLN", "EUR", "RON", "BGN", "UAH", "KZT", "UZS", "INR", "IDR", "USD") for min_price and max_price. Applied directly where that currency is used, and converted with floor/ceiling rounding (min_price down via Math.floor, max_price up via Math.ceil) in other countries.'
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
        .describe('Maximum total listings to return (1-50, default: 20)'),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Pagination offset (default: 0; for batched queries[] or multi-domain searches, bounded single-pass ceiling is offset + limit <= 50)'
        ),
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
      per_query_limit,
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
        const baseParams = {
          minPrice: min_price,
          maxPrice: max_price,
          currency,
          includeDetails: shouldIncludeDetails,
          categoryId: category,
          cityId: location,
          distanceKm: distance_km,
          deliveryOnly: delivery_only,
          condition,
          sellerType: seller_type,
          excludePromoted: exclude_promoted,
          titleOnly: title_only,
        };

        const finalResult: NormalizedSearchResult<OlxDomain> | NormalizedMultiSearchResult<OlxDomain> =
          isMultiDomainSelector(domain, domains)
            ? await executeMultiDomainSearchPipeline(adapterRegistry, {
                domainInput: domain,
                domainsInput: domains,
                rawQuery: query,
                searchQueries,
                baseParams,
                limit,
                perQueryLimit: per_query_limit,
                offset,
                sortBy: sort_by,
                currency,
                minPrice: min_price,
                maxPrice: max_price,
                excludeTerms: exclude_terms,
                requireAllTerms: require_all_terms,
              })
            : await executeSingleDomainSearchPipeline(adapterRegistry, {
                resolvedDomain: resolveSingleDomain(domain),
                rawQuery: query,
                searchQueries,
                baseParams,
                limit,
                perQueryLimit: per_query_limit,
                offset,
                sortBy: sort_by,
                currency,
                excludeTerms: exclude_terms,
                requireAllTerms: require_all_terms,
              });

        if (include_images && !(finalResult.partial && finalResult.wafError)) {
          const imageResult = await adapterRegistry.fetchListingImageBlocksWithStatus(
            finalResult.listings,
            {
              maxImagesPerListing: max_images_per_listing,
              maxTotalImages: 20,
            }
          );
          if (imageResult.partial && imageResult.wafError) {
            return withExtraContent(
              {
                ...finalResult,
                partial: true,
                wafError: finalResult.wafError ?? imageResult.wafError,
              },
              imageResult.blocks
            );
          }
          return withExtraContent(finalResult, imageResult.blocks);
        }

        return finalResult;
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
            'OLX marketplace domain (e.g. "olx.pl", "olx.pt") or country code/name (e.g. "PL", "Portugal", default: olx.pl; ignored when listing_id is a full OLX URL)'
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
          const imageResult = await adapterRegistry.fetchListingImageBlocksWithStatus([details], {
            maxImagesPerListing: max_images,
            maxTotalImages: max_images,
          });
          if (imageResult.partial && imageResult.wafError) {
            return withExtraContent(
              {
                ...details,
                partial: true,
                wafError: imageResult.wafError,
              },
              imageResult.blocks
            );
          }
          return withExtraContent(details, imageResult.blocks);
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
          '[No login required] Retrieve paginated active listings published by a specific seller on OLX.',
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
