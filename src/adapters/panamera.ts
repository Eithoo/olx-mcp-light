/**
 * @fileoverview South Asian and Southeast Asian OLX adapter (`PanameraAdapter`).
 *
 * Implements the Panamera REST API architecture powering:
 * - India (`olx.in`)
 * - Indonesia (`olx.co.id`)
 *
 * Endpoints:
 * - Search: `GET /api/relevance/v4/search`
 * - Item details: `GET /api/v2/items?ids={itemId}`
 * - Seller listings: `GET /api/v2/users/{userId}/items`
 */

import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import type { OlxHttpClient } from '../http/client.js';
import { OlxApiError, OlxAuthError, OlxError, OlxGeoBlockError, OlxWafError } from '../http/errors.js';
import type { PanameraItem, PanameraSearchResponse } from '../types/api.js';
import type {
  NormalizedListingDetails,
  NormalizedListingSummary,
  NormalizedParameter,
  NormalizedPrice,
  NormalizedSearchResult,
  SearchListingsParams,
  SortOption,
  TotalCountScope,
} from '../types/domain.js';
import {
  convertPriceFilter,
  filterListingsByConvertedPrice,
  safeConvertPrice,
} from '../utils/currency.js';
import {
  extractDomainFromUrl,
  filterListingKeywords,
  matchesTitleTokens,
  normalizeItemCondition,
  parseListingIdOrUrl,
  stripHtml,
} from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import {
  normalizeSellerUserId,
  type OlxAdapter,
  type SellerListingsParams,
} from './base.js';

/**
 * Maps normalized sort options to Panamera `sorting` query parameter values.
 */
const PANAMERA_SORT_MAP: Readonly<Record<SortOption, string>> = Object.freeze({
  newest: 'desc-creation',
  relevance: 'relevance-score',
  price_asc: 'asc-price',
  price_desc: 'desc-price',
});

/**
 * Validates that a Panamera location or category filter ID is either undefined,
 * a positive integer, or a digit-only numeric string.
 *
 * @throws {OlxError} With code `INVALID_PARAMETERS` when a non-numeric slug or invalid value is provided.
 */
function validatePanameraNumericId(
  value: number | string | undefined,
  fieldName: 'cityId' | 'regionId' | 'categoryId',
  domain: OlxDomain
): number | string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0) {
      throw new OlxError(
        `Invalid ${fieldName} "${value}" for ${domain}: Panamera marketplaces require numeric IDs (positive integer or digit-only string).`,
        'INVALID_PARAMETERS'
      );
    }
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new OlxError(
        `Invalid ${fieldName} "${value}" for ${domain}: Panamera marketplaces require numeric IDs (positive integer or digit-only string).`,
        'INVALID_PARAMETERS'
      );
    }
    return trimmed;
  }
  throw new OlxError(
    `Invalid ${fieldName} "${String(value)}" for ${domain}: Panamera marketplaces require numeric IDs (positive integer or digit-only string).`,
    'INVALID_PARAMETERS'
  );
}

/**
 * Adapter for OLX marketplaces running on the Panamera backend (`olx.in`, `olx.co.id`).
 */
export class PanameraAdapter implements OlxAdapter {
  public readonly adapterName = 'panamera';
  private readonly httpClient: OlxHttpClient;

  constructor(httpClient: OlxHttpClient) {
    this.httpClient = httpClient;
  }

  /**
   * Searches listings on `olx.in` or `olx.co.id` via `/api/relevance/v4/search`,
   * supporting cross-currency price conversion and optional full detail enrichment (`includeDetails`).
   *
   * Note: When client-side filtering (`excludePromoted`, `titleOnly`, `excludeTerms`, `condition`,
   * `sellerType`, `deliveryOnly`, or exact converted-price bounds) is active, up to 50 candidates
   * are fetched and aligned to the requested `offset` window; resulting pages may contain fewer
   * than `limit` items (short pages) and callers should continue paging via `offset`.
   */
  public async searchListings(params: SearchListingsParams): Promise<NormalizedSearchResult> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const config = getDomainConfig(domain);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = Math.max(params.offset ?? 0, 0);

    const validatedCityId = validatePanameraNumericId(params.cityId, 'cityId', domain);
    const validatedRegionId = validatePanameraNumericId(params.regionId, 'regionId', domain);
    const validatedCategoryId = validatePanameraNumericId(params.categoryId, 'categoryId', domain);

    const computedPriceFilter =
      params.currency?.trim() || params.minPrice !== undefined || params.maxPrice !== undefined
        ? convertPriceFilter(params.minPrice, params.maxPrice, params.currency, config.currency)
        : undefined;
    const priceFilter = params.currency?.trim() ? computedPriceFilter : undefined;
    const effectiveMinPrice = priceFilter ? priceFilter.effectiveMinPrice : params.minPrice;
    const effectiveMaxPrice = priceFilter ? priceFilter.effectiveMaxPrice : params.maxPrice;

    const hasExplicitPriceBounds =
      effectiveMinPrice !== undefined ||
      effectiveMaxPrice !== undefined ||
      params.minPrice !== undefined ||
      params.maxPrice !== undefined;
    const hasExcludeTerms = Boolean(params.excludeTerms?.some((t) => t.trim().length > 0));
    const hasConditionFilter = params.condition !== undefined;
    const hasSellerTypeFilter = params.sellerType !== undefined;
    const hasDeliveryOnlyFilter = Boolean(params.deliveryOnly);
    const needsPricePostFilter = Boolean(
      priceFilter?.isConverted && (params.minPrice !== undefined || params.maxPrice !== undefined)
    );
    const needsClientFiltering = Boolean(
      params.excludePromoted ||
        params.titleOnly ||
        hasExcludeTerms ||
        needsPricePostFilter ||
        hasConditionFilter ||
        hasSellerTypeFilter ||
        hasDeliveryOnlyFilter
    );
    const fetchSize = needsClientFiltering ? 50 : limit;
    const page = Math.floor(offset / fetchSize);
    const skipWithinPage = offset % fetchSize;

    const searchParams: Record<string, string | number | boolean | undefined> = {
      query: params.query?.trim() || undefined,
      location: validatedCityId ?? validatedRegionId ?? config.defaultLocationId ?? '1000001',
      page,
      size: fetchSize,
      sorting: params.sortBy ? PANAMERA_SORT_MAP[params.sortBy] : PANAMERA_SORT_MAP.newest,
      category: validatedCategoryId,
    };

    if (effectiveMinPrice !== undefined || effectiveMaxPrice !== undefined) {
      const min = effectiveMinPrice ?? '';
      const max = effectiveMaxPrice ?? '';
      searchParams.price = `${min}_to_${max}`;
    }

    const response = await this.httpClient.requestJson<PanameraSearchResponse>({
      url: `${config.baseUrl}/api/relevance/v4/search`,
      method: 'GET',
      domain,
      searchParams,
    });

    const items = Array.isArray(response.data) ? response.data : [];
    const windowItems = skipWithinPage > 0 ? items.slice(skipWithinPage) : items;

    if (
      !needsClientFiltering &&
      skipWithinPage > 0 &&
      items.length === fetchSize &&
      windowItems.length < limit
    ) {
      const nextResponse = await this.httpClient.requestJson<PanameraSearchResponse>({
        url: `${config.baseUrl}/api/relevance/v4/search`,
        method: 'GET',
        domain,
        searchParams: {
          ...searchParams,
          page: page + 1,
        },
      });
      const nextItems = Array.isArray(nextResponse.data) ? nextResponse.data : [];
      windowItems.push(...nextItems.slice(0, limit - windowItems.length));
    }

    let pairedEntries = windowItems.map((item) => ({
      item,
      summary: this.normalizeItemSummary(item, domain),
    }));

    if (params.excludePromoted) {
      pairedEntries = pairedEntries.filter(({ summary }) => !summary.isPromoted);
    }

    if (params.titleOnly && params.query?.trim()) {
      const query = params.query.trim();
      pairedEntries = pairedEntries.filter(({ summary }) => matchesTitleTokens(summary.title, query));
    }

    if (hasConditionFilter) {
      pairedEntries = pairedEntries.filter(({ item, summary }) => {
        if (params.includeDetails && item.parameters === undefined) {
          return true;
        }
        return summary.condition === params.condition;
      });
    }

    if (params.sellerType === 'business') {
      pairedEntries = pairedEntries.filter(({ summary }) => summary.isBusiness);
    } else if (params.sellerType === 'private') {
      pairedEntries = pairedEntries.filter(({ summary }) => !summary.isBusiness);
    }

    if (hasDeliveryOnlyFilter) {
      pairedEntries = pairedEntries.filter(({ summary }) => summary.deliveryAvailable);
    }

    if (hasExcludeTerms) {
      const allowedSummaries = new Set(
        filterListingKeywords(
          pairedEntries.map(({ item, summary }) => ({
            summary,
            title: summary.title,
            description: item.description !== undefined ? stripHtml(item.description) : undefined,
          })),
          { excludeTerms: params.excludeTerms }
        ).map((entry) => entry.summary)
      );
      pairedEntries = pairedEntries.filter(({ summary }) => allowedSummaries.has(summary));
    }

    const prePriceNullDropCount = pairedEntries.length;
    if (hasExplicitPriceBounds) {
      pairedEntries = pairedEntries.filter(({ summary }) => summary.price.amount !== null);
    }
    const droppedNullPriceInSummary = pairedEntries.length < prePriceNullDropCount;

    if (needsPricePostFilter) {
      const allowedSummaries = new Set(
        filterListingsByConvertedPrice(
          pairedEntries.map((entry) => entry.summary),
          priceFilter
        )
      );
      pairedEntries = pairedEntries.filter(({ summary }) => allowedSummaries.has(summary));
    }

    const matchedAfterFilterCount = pairedEntries.length;

    if ((needsClientFiltering || droppedNullPriceInSummary) && pairedEntries.length > limit) {
      pairedEntries = pairedEntries.slice(0, limit);
    }
    const slicedCount = pairedEntries.length;

    let partial = false;
    let wafError: Record<string, unknown> | undefined = undefined;
    let listings: Array<NormalizedListingSummary | NormalizedListingDetails>;

    if (params.includeDetails) {
      const resolvedByIndex: Array<NormalizedListingDetails | undefined> = new Array(
        pairedEntries.length
      );

      const resolveEntry = async (
        entry: (typeof pairedEntries)[number]
      ): Promise<
        | { status: 'ok'; details: NormalizedListingDetails }
        | { status: 'waf'; error: OlxWafError }
      > => {
        const { item } = entry;
        if (item.description !== undefined) {
          return {
            status: 'ok',
            details: this.normalizeItemDetails(item, domain),
          };
        }
        try {
          const detailed = await this.getListingDetails(String(item.id), domain);
          return { status: 'ok', details: detailed };
        } catch (error) {
          if (error instanceof OlxAuthError || error instanceof OlxGeoBlockError) {
            throw error;
          }
          if (error instanceof OlxWafError) {
            return { status: 'waf', error };
          }
          logger.warn(
            `Failed to enrich Panamera item ${item.id} on ${domain}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          return {
            status: 'ok',
            details: this.normalizeItemDetails(item, domain),
          };
        }
      };

      const batchSize = 5;
      for (let i = 0; i < pairedEntries.length; i += batchSize) {
        const batch = pairedEntries.slice(i, i + batchSize);
        const batchOutcomes = await Promise.all(
          batch.map(async (entry, offsetInBatch) => ({
            entryIdx: i + offsetInBatch,
            outcome: await resolveEntry(entry),
          }))
        );

        for (const { entryIdx, outcome } of batchOutcomes) {
          if (outcome.status === 'ok') {
            resolvedByIndex[entryIdx] = outcome.details;
          } else if (!wafError) {
            partial = true;
            wafError = outcome.error.toJSON();
          }
        }

        if (partial) {
          break;
        }
      }

      listings = pairedEntries.map(
        ({ item }, idx) => resolvedByIndex[idx] ?? this.normalizeItemDetails(item, domain)
      );
    } else {
      listings = pairedEntries.map(({ summary }) => summary);
    }

    let postEnrichmentDropped = 0;
    if (params.includeDetails || needsPricePostFilter) {
      const prePostEnrichmentCount = listings.length;
      if (params.includeDetails && hasExcludeTerms) {
        listings = filterListingKeywords(
          listings as Array<NormalizedListingSummary & { description?: string }>,
          { excludeTerms: params.excludeTerms }
        );
      }
      if (params.includeDetails && hasConditionFilter) {
        listings = listings.filter((listing) => listing.condition === params.condition);
      }
      if (hasExplicitPriceBounds) {
        listings = listings.filter((listing) => listing.price.amount !== null);
      }
      if (needsPricePostFilter) {
        listings = filterListingsByConvertedPrice(listings, priceFilter);
      }
      postEnrichmentDropped = prePostEnrichmentCount - listings.length;
    }

    if (priceFilter) {
      listings = listings.map((listing) => ({
        ...listing,
        price: {
          ...listing.price,
          convertedAmount: safeConvertPrice(
            listing.price.amount,
            listing.price.currency,
            priceFilter.originalCurrency
          ),
          convertedCurrency: priceFilter.originalCurrency,
          targetCurrency: priceFilter.originalCurrency,
          isConverted: priceFilter.isConverted,
        },
      }));
    }

    const clientSideFiltered = Boolean(
      params.excludePromoted ||
        (params.titleOnly && params.query?.trim()) ||
        hasExcludeTerms ||
        needsPricePostFilter ||
        hasConditionFilter ||
        hasSellerTypeFilter ||
        hasDeliveryOnlyFilter ||
        droppedNullPriceInSummary ||
        postEnrichmentDropped > 0
    );
    const rawUpstreamTotalCount = response.metadata?.total_ads ?? items.length;
    const hasMoreUpstream =
      rawUpstreamTotalCount > offset + windowItems.length && windowItems.length > 0;
    const upstreamTotalCount = Math.max(rawUpstreamTotalCount, windowItems.length);
    const totalCount = clientSideFiltered
      ? Math.max(listings.length, matchedAfterFilterCount - postEnrichmentDropped)
      : response.metadata?.total_ads ?? listings.length;
    const totalCountScope: TotalCountScope | undefined = clientSideFiltered
      ? !partial &&
        offset === 0 &&
        !hasMoreUpstream &&
        !(postEnrichmentDropped > 0 && matchedAfterFilterCount > slicedCount)
        ? 'filtered_exact'
        : 'filtered_window'
      : undefined;

    return {
      platform: 'olx',
      domain,
      query: params.query,
      totalCount,
      ...(clientSideFiltered
        ? {
            upstreamTotalCount,
            totalCountScope,
          }
        : {}),
      returnedCount: listings.length,
      offset,
      limit,
      ...(priceFilter ? { priceFilter } : {}),
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
      listings,
    };
  }

  /**
   * Fetches complete details for a single Panamera listing via `/api/v2/items?ids={itemId}`.
   */
  public async getListingDetails(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<NormalizedListingDetails> {
    const effectiveDomain = extractDomainFromUrl(listingIdOrUrl) ?? domain;
    const config = getDomainConfig(effectiveDomain);
    const itemId = await this.resolveOfferId(listingIdOrUrl, effectiveDomain);

    const response = await this.httpClient.requestJson<PanameraSearchResponse>({
      url: `${config.baseUrl}/api/v2/items`,
      method: 'GET',
      domain: effectiveDomain,
      searchParams: {
        ids: itemId,
      },
    });

    const item = response.data?.[0];
    if (!item) {
      throw new OlxApiError(
        `Listing ${itemId} not found on ${effectiveDomain}`,
        404,
        `${config.baseUrl}/api/v2/items?ids=${itemId}`
      );
    }

    return this.normalizeItemDetails(item, effectiveDomain);
  }

  /**
   * Fetches active listings published by a specific seller via `/api/v2/users/{userId}/items`.
   */
  public async getSellerListings(params: SellerListingsParams): Promise<NormalizedSearchResult> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const normalizedUserId = normalizeSellerUserId(params.userId, domain);
    const config = getDomainConfig(domain);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = Math.max(params.offset ?? 0, 0);

    const response = await this.httpClient.requestJson<PanameraSearchResponse>({
      url: `${config.baseUrl}/api/v2/users/${encodeURIComponent(normalizedUserId)}/items`,
      method: 'GET',
      domain,
      searchParams: {
        limit,
        offset,
      },
    });

    const items = Array.isArray(response.data) ? response.data : [];
    const listings = items.map((item) => this.normalizeItemSummary(item, domain));

    return {
      platform: 'olx',
      domain,
      totalCount: response.metadata?.total_ads ?? listings.length,
      returnedCount: listings.length,
      offset,
      limit,
      listings,
    };
  }

  /**
   * Extracts a Panamera item ID from a raw ID string or `-iid-` listing URL.
   */
  public async resolveOfferId(listingIdOrUrl: string, _domain?: OlxDomain): Promise<string> {
    const parsed = parseListingIdOrUrl(listingIdOrUrl);
    return parsed.numericId ?? parsed.raw;
  }

  /**
   * Normalizes a raw `PanameraItem` into a `NormalizedListingSummary`.
   */
  public normalizeItemSummary(item: PanameraItem, domain: OlxDomain): NormalizedListingSummary {
    const config = getDomainConfig(domain);
    const rawAmount = item.price?.value?.raw ?? null;
    const currency = item.price?.value?.currency?.iso_4217 ?? config.currency;
    const display =
      item.price?.value?.display ??
      (rawAmount !== null ? `${rawAmount} ${currency}` : 'Price not specified');

    const price: NormalizedPrice = {
      amount: rawAmount,
      currency,
      display,
      negotiable: false,
      free: rawAmount === 0,
      exchange: false,
    };

    const loc = item.locations_resolved;
    const city = loc?.ADMIN_LEVEL_3_name;
    const district = loc?.SUBLOCALITY_LEVEL_1_name;
    const region = loc?.ADMIN_LEVEL_1_name;
    const fullLocation = [district, city, region].filter(Boolean).join(', ') || 'Unknown location';

    const photos = (item.images ?? [])
      .map((img) => img.full?.url ?? img.big?.url ?? img.url)
      .filter((url): url is string => Boolean(url));

    const slug =
      item.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'item';

    const conditionParam = (item.parameters ?? []).find((param) => {
      const key = param.key?.trim().toLowerCase();
      return key === 'condition' || key === 'state' || key === 'kondisi' || key === 'item_condition';
    });
    const condition = conditionParam
      ? normalizeItemCondition(
          conditionParam.value,
          conditionParam.formatted_value ?? conditionParam.value_name ?? conditionParam.value
        )
      : undefined;

    const normalizedUserType =
      typeof item.user_type === 'string' ? item.user_type.trim().toLowerCase() : undefined;
    const isBusiness = normalizedUserType === 'business' || normalizedUserType === 'dealer';

    return {
      platform: 'olx',
      id: String(item.id),
      title: item.title,
      url: `${config.baseUrl}/item/${slug}-iid-${item.id}`,
      domain,
      price,
      location: {
        city,
        district,
        region,
        fullLocation,
        latitude: item.locations?.[0]?.lat,
        longitude: item.locations?.[0]?.lon,
      },
      createdAt: item.created_at ?? item.created_at_first ?? '',
      thumbnailUrl: photos[0],
      photosCount: photos.length,
      isPromoted: Boolean(item.package_id),
      isBusiness,
      deliveryAvailable: false,
      ...(condition !== undefined ? { condition } : {}),
      seller: item.user_id
        ? {
            id: String(item.user_id),
            name: 'OLX Seller',
            isBusiness,
          }
        : undefined,
    };
  }

  /**
   * Normalizes a raw `PanameraItem` into a `NormalizedListingDetails` object.
   */
  public normalizeItemDetails(item: PanameraItem, domain: OlxDomain): NormalizedListingDetails {
    const summary = this.normalizeItemSummary(item, domain);
    const photos = (item.images ?? [])
      .map((img) => img.full?.url ?? img.big?.url ?? img.url)
      .filter((url): url is string => Boolean(url));

    const parameters: NormalizedParameter[] = (item.parameters ?? []).map((param) => ({
      key: param.key ?? param.name ?? 'param',
      name: param.name ?? param.key ?? 'Parameter',
      value: param.formatted_value ?? param.value_name ?? param.value ?? '',
      normalizedValue: param.value,
    }));

    return {
      ...summary,
      description: stripHtml(item.description),
      photos,
      parameters,
      categoryId: item.category_id,
      status: item.status?.status,
      validToTime: item.valid_to,
    };
  }
}
