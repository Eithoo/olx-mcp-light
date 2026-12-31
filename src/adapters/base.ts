/**
 * @fileoverview Marketplace adapter strategy contract and domain routing registry.
 *
 * Abstracts the two OLX backend architectures (`AtlasV1Adapter` for Europe/Central Asia
 * and `PanameraAdapter` for South/Southeast Asia) behind a unified `OlxAdapter` interface.
 */

import {
  DEFAULT_DOMAIN,
  getDomainConfig,
  resolveTargetDomains,
  type OlxDomain,
} from '../config/domains.js';
import type { OlxHttpClient } from '../http/client.js';
import { OlxError, OlxWafError } from '../http/errors.js';
import type { ToolContentBlock } from '../tools/response.js';
import type {
  DomainSearchError,
  DomainSearchSummary,
  MultiRegionSearchParams,
  NormalizedListingDetails,
  NormalizedListingSummary,
  NormalizedMultiSearchResult,
  NormalizedSearchResult,
  SearchListingsParams,
  SortOption,
  TotalCountScope,
} from '../types/domain.js';
import {
  convertPrice,
  convertPriceFilter,
  normalizeCurrencyCode,
  safeConvertPrice,
} from '../utils/currency.js';
import { logger } from '../utils/logger.js';
import { AtlasV1Adapter } from './atlas-v1.js';
import { PanameraAdapter } from './panamera.js';

/**
 * Input parameters for retrieving active listings published by a specific seller.
 */
export interface SellerListingsParams {
  userId: string | number;
  domain?: OlxDomain;
  limit?: number;
  offset?: number;
}

/**
 * Validates and normalizes a seller `userId` into a trimmed non-empty string,
 * rejecting empty/whitespace strings and non-positive or non-integer numbers.
 *
 * @throws {OlxError} With code `INVALID_PARAMETERS` if validation fails.
 */
export function normalizeSellerUserId(userId: string | number, domain: OlxDomain): string {
  if (typeof userId === 'number') {
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new OlxError(
        `Seller user_id must be a non-empty string or positive integer (domain: ${domain}).`,
        'INVALID_PARAMETERS'
      );
    }
    return String(userId);
  }

  if (typeof userId === 'string') {
    const trimmed = userId.trim();
    if (!trimmed) {
      throw new OlxError(
        `Seller user_id must be a non-empty string or positive integer (domain: ${domain}).`,
        'INVALID_PARAMETERS'
      );
    }
    return trimmed;
  }

  throw new OlxError(
    `Seller user_id must be a non-empty string or positive integer (domain: ${domain}).`,
    'INVALID_PARAMETERS'
  );
}

/**
 * Options for downloading and encoding listing photos into MCP `ImageContent` blocks.
 */
export interface FetchListingImagesOptions {
  /** Maximum photos to download per listing (default: `2`, clamped `1..20`). */
  maxImagesPerListing?: number;
  /** Maximum total photos to download across the entire batch (default: `20`, clamped `1..50`). */
  maxTotalImages?: number;
}

/**
 * Result returned by `fetchListingImageBlocksWithStatus`, including optional partial WAF recovery metadata.
 */
export interface ListingImageBlocksResult {
  blocks: ToolContentBlock[];
  partial?: boolean;
  wafError?: Record<string, unknown>;
}

/**
 * Unified strategy interface implemented by all regional OLX marketplace adapters.
 */
export interface OlxAdapter {
  /** Unique identifier of the underlying adapter architecture (`'atlas-v1'` or `'panamera'`). */
  readonly adapterName: string;
  /** Searches listings with native filtering, sorting, and normalization. */
  searchListings(params: SearchListingsParams): Promise<NormalizedSearchResult>;
  /** Retrieves full details, description, photos, and parameters for a single listing. */
  getListingDetails(listingIdOrUrl: string, domain?: OlxDomain): Promise<NormalizedListingDetails>;
  /** Retrieves active listings published by a specific seller ID. */
  getSellerListings(params: SellerListingsParams): Promise<NormalizedSearchResult>;
  /** Resolves a numeric offer ID or full listing URL into a canonical offer ID string. */
  resolveOfferId(listingIdOrUrl: string, domain?: OlxDomain): Promise<string>;
}

/**
 * Routes marketplace operations to the appropriate backend adapter (`AtlasV1Adapter` or `PanameraAdapter`)
 * based on the target `OlxDomain`, and orchestrates concurrent multi-region searches and image fetching.
 */
export class AdapterRegistry {
  private readonly httpClient: OlxHttpClient;
  private readonly atlasAdapter: AtlasV1Adapter;
  private readonly panameraAdapter: PanameraAdapter;

  constructor(httpClient: OlxHttpClient) {
    this.httpClient = httpClient;
    this.atlasAdapter = new AtlasV1Adapter(httpClient);
    this.panameraAdapter = new PanameraAdapter(httpClient);
  }

  /**
   * Returns the `OlxAdapter` implementation responsible for `domain`.
   */
  public getAdapter(domain: OlxDomain = DEFAULT_DOMAIN): OlxAdapter {
    const config = getDomainConfig(domain);
    return config.adapterType === 'panamera' ? this.panameraAdapter : this.atlasAdapter;
  }

  /**
   * Returns the shared `AtlasV1Adapter` instance (Europe & Central Asia).
   */
  public getAtlasAdapter(): AtlasV1Adapter {
    return this.atlasAdapter;
  }

  /**
   * Returns the shared `PanameraAdapter` instance (India & Indonesia).
   */
  public getPanameraAdapter(): PanameraAdapter {
    return this.panameraAdapter;
  }

  /**
   * Executes a concurrent search across multiple OLX countries/regions (or all 9 marketplaces),
   * automatically converting `minPrice` and `maxPrice` from the user's chosen currency into each
   * country's local currency (applied directly when currencies match, or rounded down via
   * `Math.floor` for `minPrice` and up via `Math.ceil` for `maxPrice` when converted).
   */
  public async searchMultiRegion(
    params: MultiRegionSearchParams
  ): Promise<NormalizedMultiSearchResult> {
    const targetDomains = resolveTargetDomains(params.domains ?? 'all');
    const uniqueTargetCurrencies = new Set(
      targetDomains.map((domain) => getDomainConfig(domain).currency)
    );
    const fallbackCurrency =
      uniqueTargetCurrencies.size === 1
        ? getDomainConfig(targetDomains[0]!).currency
        : getDomainConfig(params.defaultDomain ?? DEFAULT_DOMAIN).currency;

    const hasPriceBounds = params.minPrice !== undefined || params.maxPrice !== undefined;
    const effectiveCurrency = params.currency?.trim()
      ? normalizeCurrencyCode(params.currency)
      : hasPriceBounds
        ? normalizeCurrencyCode(fallbackCurrency)
        : undefined;

    // Validate price range and currency upfront before dispatching requests
    if (hasPriceBounds || effectiveCurrency) {
      convertPriceFilter(
        params.minPrice,
        params.maxPrice,
        effectiveCurrency,
        fallbackCurrency
      );
    }

    const comparisonCurrency = effectiveCurrency ?? normalizeCurrencyCode(fallbackCurrency);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = Math.max(params.offset ?? 0, 0);
    const perDomainLimit = offset > 0 ? Math.min(50, offset + limit) : limit;
    const {
      domains: _domains,
      defaultDomain: _defaultDomain,
      skipFinalSlice,
      ...adapterBaseParams
    } = params;

    const settled = await Promise.allSettled(
      targetDomains.map(async (domain) => {
        const adapter = this.getAdapter(domain);
        const result = await adapter.searchListings({
          ...adapterBaseParams,
          domain,
          currency: effectiveCurrency,
          limit: perDomainLimit,
          offset: 0,
        });
        return { domain, result };
      })
    );

    const succeededDomains: OlxDomain[] = [];
    const failedDomains: DomainSearchError[] = [];
    const errorsByDomain: Partial<Record<OlxDomain, DomainSearchError>> = {};
    const resultsByDomain: Partial<Record<OlxDomain, DomainSearchSummary>> = {};
    const domainListingBuckets: Array<Array<NormalizedListingSummary | NormalizedListingDetails>> =
      [];
    let totalCount = 0;
    let partial = false;
    let wafError: Record<string, unknown> | undefined = undefined;
    let anyClientFiltered = false;
    let hasWindowScope = false;
    let sumUpstreamTotalCount = 0;

    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]!;
      const domain = targetDomains[i]!;
      const config = getDomainConfig(domain);

      if (outcome.status === 'fulfilled') {
        const { result } = outcome.value;
        const enrichedListings = result.listings.map((listing) => {
          if (
            listing.price.convertedAmount !== undefined &&
            listing.price.convertedCurrency === comparisonCurrency
          ) {
            return listing;
          }
          return {
            ...listing,
            price: {
              ...listing.price,
              convertedAmount: safeConvertPrice(
                listing.price.amount,
                listing.price.currency,
                comparisonCurrency
              ),
              convertedCurrency: comparisonCurrency,
            },
          };
        });

        succeededDomains.push(domain);
        totalCount += result.totalCount;
        sumUpstreamTotalCount += result.upstreamTotalCount ?? result.totalCount;

        if (result.totalCountScope !== undefined) {
          anyClientFiltered = true;
          if (result.totalCountScope === 'filtered_window') {
            hasWindowScope = true;
          }
        }
        if (result.partial) {
          partial = true;
          if (!wafError && result.wafError) {
            wafError = result.wafError;
          }
        }

        resultsByDomain[domain] = {
          platform: 'olx',
          domain,
          countryName: config.countryName,
          currency: config.currency,
          totalCount: result.totalCount,
          ...(result.upstreamTotalCount !== undefined
            ? { upstreamTotalCount: result.upstreamTotalCount }
            : {}),
          ...(result.totalCountScope !== undefined
            ? { totalCountScope: result.totalCountScope }
            : {}),
          returnedCount: enrichedListings.length,
          ...(result.priceFilter ? { priceFilter: result.priceFilter } : {}),
          ...(result.partial ? { partial: true } : {}),
          ...(result.wafError ? { wafError: result.wafError } : {}),
          listings: enrichedListings,
        };
        domainListingBuckets.push(enrichedListings);
      } else {
        const reason = outcome.reason;
        if (reason instanceof OlxWafError) {
          partial = true;
          if (!wafError) {
            wafError = reason.toJSON();
          }
        }
        const code = reason instanceof OlxError ? String(reason.code) : 'UNKNOWN_ERROR';
        const message = reason instanceof Error ? reason.message : String(reason);
        const errorRecord: DomainSearchError = {
          domain,
          countryName: config.countryName,
          code,
          message,
        };
        failedDomains.push(errorRecord);
        errorsByDomain[domain] = errorRecord;
      }
    }

    const mergedListings = this.mergeAndSortMultiRegionListings(
      domainListingBuckets,
      params.sortBy ?? 'newest',
      comparisonCurrency
    );
    const finalListings = skipFinalSlice
      ? mergedListings
      : mergedListings.slice(offset, offset + limit);

    if (!skipFinalSlice) {
      const idsByDomain = new Map<OlxDomain, string[]>();
      for (const listing of finalListings) {
        const list = idsByDomain.get(listing.domain) ?? [];
        list.push(listing.id);
        idsByDomain.set(listing.domain, list);
      }
      for (const domain of succeededDomains) {
        const summary = resultsByDomain[domain];
        if (!summary) {
          continue;
        }
        const domainIds = idsByDomain.get(domain) ?? [];
        delete summary.listings;
        summary.listingIds = domainIds;
        summary.returnedCount = domainIds.length;
      }
    }

    const totalCountScope: TotalCountScope | undefined = anyClientFiltered
      ? partial || hasWindowScope || succeededDomains.length === 0
        ? 'filtered_window'
        : 'filtered_exact'
      : undefined;

    return {
      platform: 'olx',
      domains: targetDomains,
      succeededDomains,
      failedDomains,
      errorsByDomain,
      query: params.query,
      ...(effectiveCurrency ? { requestedCurrency: effectiveCurrency } : {}),
      ...(params.minPrice !== undefined ? { requestedMinPrice: params.minPrice } : {}),
      ...(params.maxPrice !== undefined ? { requestedMaxPrice: params.maxPrice } : {}),
      totalCount,
      ...(anyClientFiltered
        ? {
            upstreamTotalCount: Math.max(sumUpstreamTotalCount, totalCount),
            totalCountScope,
          }
        : {}),
      returnedCount: finalListings.length,
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
      resultsByDomain,
      listings: finalListings,
    };
  }

  /**
   * Downloads listing photos from OLX CDN and packages them as MCP `ToolContentBlock` pairs
   * (a descriptive text label block followed by a base64 `{ type: 'image', data, mimeType }` block)
   * while preserving partial batch results if a CDN WAF challenge occurs.
   */
  public async fetchListingImageBlocksWithStatus(
    listings: ReadonlyArray<NormalizedListingSummary | NormalizedListingDetails>,
    options: FetchListingImagesOptions = {}
  ): Promise<ListingImageBlocksResult> {
    const maxPerListing = Math.min(Math.max(options.maxImagesPerListing ?? 2, 1), 20);
    const maxTotal = Math.min(Math.max(options.maxTotalImages ?? 20, 1), 50);

    interface ImageTask {
      listing: NormalizedListingSummary | NormalizedListingDetails;
      photoUrl: string;
      imageIndex: number;
      totalForListing: number;
    }

    const tasks: ImageTask[] = [];
    for (const listing of listings) {
      if (tasks.length >= maxTotal) {
        break;
      }
      const candidateUrls =
        'photos' in listing && Array.isArray(listing.photos) && listing.photos.length > 0
          ? listing.photos.slice(0, maxPerListing)
          : listing.thumbnailUrl
            ? [listing.thumbnailUrl]
            : [];

      const allowedCount = Math.min(candidateUrls.length, maxTotal - tasks.length);
      for (let idx = 0; idx < allowedCount; idx++) {
        tasks.push({
          listing,
          photoUrl: candidateUrls[idx]!,
          imageIndex: idx,
          totalForListing: allowedCount,
        });
      }
    }

    if (tasks.length === 0) {
      return { blocks: [] };
    }

    const contentBlocks: ToolContentBlock[] = [];
    const concurrency = 5;
    let partial = false;
    let wafError: Record<string, unknown> | undefined = undefined;

    for (let i = 0; i < tasks.length; i += concurrency) {
      const batch = tasks.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (task) => {
          try {
            const fetched = await this.httpClient.fetchImageAsBase64(
              task.photoUrl,
              task.listing.domain
            );
            return { status: 'ok' as const, task, fetched };
          } catch (error) {
            if (error instanceof OlxWafError) {
              return { status: 'waf' as const, task, error };
            }
            logger.warn(`Failed to download listing image ${task.photoUrl}`, error);
            return undefined;
          }
        })
      );

      for (const item of batchResults) {
        if (!item) {
          continue;
        }
        if (item.status === 'waf') {
          if (!wafError) {
            partial = true;
            wafError = item.error.toJSON();
            logger.warn(
              `WAF blocked listing image download ${item.task.photoUrl}; preserving ${contentBlocks.length / 2} downloaded image(s).`,
              item.error
            );
          }
          continue;
        }
        const { task, fetched } = item;
        contentBlocks.push({
          type: 'text',
          text: `[Offer Image ${task.imageIndex + 1}/${task.totalForListing}] domain=${task.listing.domain} id=${task.listing.id} title="${task.listing.title}" price="${task.listing.price.display}" url=${task.photoUrl}`,
        });
        contentBlocks.push({
          type: 'image',
          data: fetched.base64,
          mimeType: fetched.mimeType,
        });
      }

      if (partial) {
        break;
      }
    }

    return {
      blocks: contentBlocks,
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
    };
  }

  /**
   * Downloads listing photos from OLX CDN and packages them as MCP `ToolContentBlock` pairs
   * (a descriptive text label block followed by a base64 `{ type: 'image', data, mimeType }` block)
   * so multimodal AI agents can visually inspect offer photos (e.g. SMART disk health screenshots).
   */
  public async fetchListingImageBlocks(
    listings: ReadonlyArray<NormalizedListingSummary | NormalizedListingDetails>,
    options: FetchListingImagesOptions = {}
  ): Promise<ToolContentBlock[]> {
    const result = await this.fetchListingImageBlocksWithStatus(listings, options);
    return result.blocks;
  }

  /**
   * Interleaves and sorts listings across multiple regional marketplaces according to `sortBy`.
   */
  private mergeAndSortMultiRegionListings(
    buckets: ReadonlyArray<ReadonlyArray<NormalizedListingSummary | NormalizedListingDetails>>,
    sortBy: SortOption,
    comparisonCurrency: string
  ): Array<NormalizedListingSummary | NormalizedListingDetails> {
    // First interleave round-robin across buckets so equal-rank items from all countries are balanced
    const interleaved: Array<NormalizedListingSummary | NormalizedListingDetails> = [];
    const maxLen = buckets.reduce((max, bucket) => Math.max(max, bucket.length), 0);

    for (let rank = 0; rank < maxLen; rank++) {
      for (const bucket of buckets) {
        if (rank < bucket.length) {
          interleaved.push(bucket[rank]!);
        }
      }
    }

    if (sortBy === 'relevance') {
      return interleaved;
    }

    if (sortBy === 'price_asc' || sortBy === 'price_desc') {
      const getComparablePrice = (
        item: NormalizedListingSummary | NormalizedListingDetails
      ): number | null => {
        if (item.price.free) {
          return 0;
        }
        if (item.price.convertedAmount !== undefined && item.price.convertedAmount !== null) {
          return item.price.convertedAmount;
        }
        if (item.price.amount === null) {
          return null;
        }
        try {
          return convertPrice(item.price.amount, item.price.currency, comparisonCurrency);
        } catch {
          return item.price.amount;
        }
      };

      return [...interleaved].sort((a, b) => {
        const priceA = getComparablePrice(a);
        const priceB = getComparablePrice(b);
        if (priceA === null && priceB === null) {
          return 0;
        }
        if (priceA === null) {
          return 1;
        }
        if (priceB === null) {
          return -1;
        }
        return sortBy === 'price_asc' ? priceA - priceB : priceB - priceA;
      });
    }

    // Default 'newest': sort by createdAt timestamp descending if valid, preserving round-robin order on ties
    return [...interleaved].sort((a, b) => {
      const timeA = a.createdAt ? Date.parse(a.createdAt) : Number.NaN;
      const timeB = b.createdAt ? Date.parse(b.createdAt) : Number.NaN;
      const validA = !Number.isNaN(timeA);
      const validB = !Number.isNaN(timeB);
      if (validA && validB) {
        return timeB - timeA;
      }
      if (validA && !validB) {
        return -1;
      }
      if (!validA && validB) {
        return 1;
      }
      return 0;
    });
  }
}
