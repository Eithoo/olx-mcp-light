/**
 * @fileoverview European and Central Asian OLX adapter (`AtlasV1Adapter`).
 *
 * Implements the unified `/api/v1/offers/` REST architecture powering:
 * - Poland (`olx.pl`)
 * - Portugal (`olx.pt`)
 * - Romania (`olx.ro`)
 * - Bulgaria (`olx.bg`)
 * - Ukraine (`olx.ua`)
 * - Kazakhstan (`olx.kz`)
 * - Uzbekistan (`olx.uz`)
 *
 * Features smart natural-language location/category resolution with bounded LRU caching,
 * sponsored slot stripping (`excludePromoted`), keyword-stuffing filtering (`titleOnly`),
 * and HTML/entity sanitization.
 */

import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import type { OlxHttpClient, RawHttpResponse } from '../http/client.js';
import { OlxApiError, OlxError } from '../http/errors.js';
import type {
  AtlasBreadcrumbsResponse,
  AtlasFriendlyLinkResponse,
  AtlasOffer,
  AtlasOfferSearchResponse,
  AtlasParam,
  AtlasSearchCategoriesResponse,
  AtlasSingleOfferResponse,
} from '../types/api.js';
import type {
  CategorySuggestion,
  NormalizedListingDetails,
  NormalizedListingSummary,
  NormalizedLocation,
  NormalizedParameter,
  NormalizedPrice,
  NormalizedSearchResult,
  NormalizedSeller,
  ResolvedLocationResult,
  SearchListingsParams,
  SortOption,
} from '../types/domain.js';
import { convertPriceFilter, safeConvertPrice } from '../utils/currency.js';
import {
  extractDomainFromUrl,
  matchesTitleTokens,
  normalizeSlug,
  parseListingIdOrUrl,
  resolvePhotoUrl,
  stripHtml,
  validateOlxHttpsUrl,
} from '../utils/formatters.js';
import { LruCache } from '../utils/lru-cache.js';
import type { OlxAdapter, SellerListingsParams } from './base.js';

/**
 * Maps normalized sort options to Atlas v1 `sort_by` query parameter values.
 * Note: `'relevance'` omits `sort_by` so OLX uses its default relevance ranking.
 */
const ATLAS_SORT_MAP: Readonly<Record<SortOption, string | undefined>> = Object.freeze({
  newest: 'created_at:desc',
  price_asc: 'filter_float_price:asc',
  price_desc: 'filter_float_price:desc',
  relevance: undefined,
});

/**
 * Adapter for European and Central Asian OLX marketplaces running on the Atlas v1 REST backend.
 */
export class AtlasV1Adapter implements OlxAdapter {
  public readonly adapterName = 'atlas-v1';
  private readonly httpClient: OlxHttpClient;
  private readonly locationCache = new LruCache<string, ResolvedLocationResult>(500);
  private readonly categoryCache = new LruCache<string, number>(500);
  private readonly breadcrumbCache = new LruCache<string, CategorySuggestion>(500);
  private readonly offerIdCache = new LruCache<string, string>(500);

  constructor(httpClient: OlxHttpClient) {
    this.httpClient = httpClient;
  }

  /**
   * Searches listings on an Atlas v1 marketplace with automatic location/category slug resolution,
   * cross-currency price filter conversion, optional full detail enrichment (`includeDetails`),
   * and client-side anti-spam filtering (`excludePromoted`, `titleOnly`).
   */
  public async searchListings(params: SearchListingsParams): Promise<NormalizedSearchResult> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const config = getDomainConfig(domain);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = Math.max(params.offset ?? 0, 0);
    const sortBy = params.sortBy ? ATLAS_SORT_MAP[params.sortBy] : ATLAS_SORT_MAP.newest;

    const computedPriceFilter =
      params.currency?.trim() || params.minPrice !== undefined || params.maxPrice !== undefined
        ? convertPriceFilter(params.minPrice, params.maxPrice, params.currency, config.currency)
        : undefined;
    const priceFilter = params.currency?.trim() ? computedPriceFilter : undefined;
    const effectiveMinPrice = priceFilter ? priceFilter.effectiveMinPrice : params.minPrice;
    const effectiveMaxPrice = priceFilter ? priceFilter.effectiveMaxPrice : params.maxPrice;

    // Automatically resolve human-readable city/region names to numeric IDs
    let resolvedCityId: number | string | undefined = params.cityId;
    let resolvedRegionId: number | string | undefined = params.regionId;

    if (
      params.cityId !== undefined &&
      typeof params.cityId === 'string' &&
      !/^\d+$/.test(params.cityId.trim())
    ) {
      const resolvedLoc = await this.resolveLocation(params.cityId, domain);
      resolvedCityId = resolvedLoc.cityId;
      resolvedRegionId = resolvedRegionId ?? resolvedLoc.regionId;
    }

    // Automatically resolve human-readable category names/paths to numeric category IDs
    let resolvedCategoryId: number | string | undefined = params.categoryId;
    if (
      params.categoryId !== undefined &&
      typeof params.categoryId === 'string' &&
      !/^\d+$/.test(params.categoryId.trim())
    ) {
      resolvedCategoryId = await this.resolveCategory(params.categoryId, domain);
    }

    const needsClientFiltering = Boolean(params.excludePromoted || params.titleOnly);
    const fetchLimit = needsClientFiltering ? 50 : limit;

    const searchParams: Record<string, string | number | boolean | undefined> = {
      query: params.query?.trim() || undefined,
      limit: fetchLimit,
      offset,
      sort_by: sortBy,
      'filter_float_price:from': effectiveMinPrice,
      'filter_float_price:to': effectiveMaxPrice,
      category_id: resolvedCategoryId,
      city_id: resolvedCityId,
      region_id: resolvedRegionId,
      dist: params.distanceKm,
      courier: params.deliveryOnly ? 1 : undefined,
      'filter_enum_state[0]': params.condition,
      owner_type: params.sellerType,
    };

    const response = await this.httpClient.requestJson<AtlasOfferSearchResponse>({
      url: `${config.baseUrl}/api/v1/offers/`,
      method: 'GET',
      domain,
      searchParams,
    });

    const offers = Array.isArray(response.data) ? response.data : [];
    const promotedIndices = new Set<number>(response.metadata?.promoted ?? []);

    let pairedEntries = offers.map((offer, idx) => {
      const isSponsored = promotedIndices.has(idx);
      return {
        offer,
        isSponsored,
        summary: this.normalizeOfferSummary(offer, domain, isSponsored),
      };
    });

    if (params.excludePromoted) {
      pairedEntries = pairedEntries.filter(
        ({ summary }) => !summary.isSponsoredSlot && !summary.isPromoted
      );
    }

    if (params.titleOnly && params.query?.trim()) {
      const query = params.query.trim();
      pairedEntries = pairedEntries.filter(({ summary }) => matchesTitleTokens(summary.title, query));
    }

    if (needsClientFiltering && pairedEntries.length > limit) {
      pairedEntries = pairedEntries.slice(0, limit);
    }

    let listings: Array<NormalizedListingSummary | NormalizedListingDetails>;
    if (params.includeDetails) {
      const detailedResults: NormalizedListingDetails[] = [];
      const batchSize = 5;
      for (let i = 0; i < pairedEntries.length; i += batchSize) {
        const batch = pairedEntries.slice(i, i + batchSize);
        const resolvedBatch = await Promise.all(
          batch.map(async ({ offer, isSponsored }) => {
            if (offer.description !== undefined) {
              return this.normalizeOfferDetails(offer, domain, isSponsored);
            }
            try {
              const detailed = await this.getListingDetails(String(offer.id), domain);
              return {
                ...detailed,
                isSponsoredSlot: isSponsored,
                isPromoted: detailed.isPromoted || isSponsored,
              };
            } catch {
              return this.normalizeOfferDetails(offer, domain, isSponsored);
            }
          })
        );
        detailedResults.push(...resolvedBatch);
      }
      listings = detailedResults;
    } else {
      listings = pairedEntries.map(({ summary }) => summary);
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

    const totalCount =
      response.metadata?.visible_total_count ??
      response.metadata?.total_elements ??
      listings.length;

    return {
      domain,
      query: params.query,
      totalCount,
      returnedCount: listings.length,
      offset,
      limit,
      resolvedCategoryId,
      resolvedCityId,
      resolvedRegionId,
      ...(priceFilter ? { priceFilter } : {}),
      listings,
    };
  }

  /**
   * Resolves a human-readable city or region name (e.g. `"Warszawa"`, `"Kraków"`, `"Kyiv"`)
   * into OLX's internal `city_id` and `region_id` via `/api/v1/friendly-links/query-params/{slug}/`,
   * falling back to sample offer inspection if friendly-links does not match.
   */
  public async resolveLocation(
    locationInput: string | number,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<ResolvedLocationResult> {
    const raw = String(locationInput).trim();
    if (/^\d+$/.test(raw)) {
      return { cityId: Number(raw) };
    }

    const slug = normalizeSlug(raw);
    const cacheKey = `${domain}:${slug}`;
    const cached = this.locationCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const config = getDomainConfig(domain);

    if (slug) {
      try {
        const friendly = await this.httpClient.requestJson<AtlasFriendlyLinkResponse>({
          url: `${config.baseUrl}/api/v1/friendly-links/query-params/${slug}/`,
          method: 'GET',
          domain,
        });

        if (friendly.data?.city_id || friendly.data?.region_id) {
          const result: ResolvedLocationResult = {
            cityId: friendly.data.city_id,
            regionId: friendly.data.region_id,
            cityName: friendly.metadata?.names?.location?.city?.name,
            regionName: friendly.metadata?.names?.location?.region?.name,
            slug,
          };
          this.locationCache.set(cacheKey, result);
          return result;
        }
      } catch {
        // Fall through to offer-based location discovery
      }
    }

    try {
      const sample = await this.httpClient.requestJson<AtlasOfferSearchResponse>({
        url: `${config.baseUrl}/api/v1/offers/`,
        method: 'GET',
        domain,
        searchParams: {
          query: raw,
          limit: 5,
        },
      });

      const lowerRaw = raw.toLowerCase();
      for (const offer of sample.data ?? []) {
        const city = offer.location?.city;
        const region = offer.location?.region;
        if (
          city &&
          (city.name.toLowerCase() === lowerRaw ||
            city.normalized_name?.toLowerCase() === slug)
        ) {
          const result: ResolvedLocationResult = {
            cityId: city.id,
            regionId: region?.id,
            cityName: city.name,
            regionName: region?.name,
            slug: city.normalized_name ?? slug,
          };
          this.locationCache.set(cacheKey, result);
          return result;
        }
      }

      const firstWithCity = (sample.data ?? []).find((offer) => offer.location?.city?.id);
      if (firstWithCity?.location?.city) {
        const result: ResolvedLocationResult = {
          cityId: firstWithCity.location.city.id,
          regionId: firstWithCity.location.region?.id,
          cityName: firstWithCity.location.city.name,
          regionName: firstWithCity.location.region?.name,
        };
        this.locationCache.set(cacheKey, result);
        return result;
      }
    } catch {
      // Ignore fallback discovery failure and return empty object
    }

    return {};
  }

  /**
   * Resolves a human-readable category slug or hierarchical path (e.g. `"elektronika/komputery/laptopy"`)
   * into a numeric OLX `category_id`.
   */
  public async resolveCategory(
    categoryInput: string | number,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<number | undefined> {
    const raw = String(categoryInput).trim();
    if (/^\d+$/.test(raw)) {
      return Number(raw);
    }

    const slug = normalizeSlug(raw);
    const cacheKey = `${domain}:${slug}`;
    const cached = this.categoryCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    const config = getDomainConfig(domain);

    // Single-segment category slugs can be resolved directly via friendly-links
    if (slug && !slug.includes('/')) {
      try {
        const friendly = await this.httpClient.requestJson<AtlasFriendlyLinkResponse>({
          url: `${config.baseUrl}/api/v1/friendly-links/query-params/${slug}/`,
          method: 'GET',
          domain,
        });

        if (friendly.data?.category_id) {
          this.categoryCache.set(cacheKey, friendly.data.category_id);
          return friendly.data.category_id;
        }
      } catch {
        // Fall through to search-categories metadata lookup
      }
    }

    try {
      const segments = raw
        .split(/[/>]/)
        .map((segment) => segment.trim())
        .filter(Boolean);
      const leafQuery = segments[segments.length - 1] ?? raw;
      const leafSlug = normalizeSlug(leafQuery);
      const suggestions = await this.suggestCategories(leafQuery, domain, 6);

      const exactHrefMatch = suggestions.find(
        (suggestion) => suggestion.href && normalizeSlug(suggestion.href) === slug
      );
      if (exactHrefMatch) {
        this.categoryCache.set(cacheKey, exactHrefMatch.id);
        return exactHrefMatch.id;
      }

      const labelMatch = suggestions.find(
        (suggestion) =>
          normalizeSlug(suggestion.label) === leafSlug ||
          (suggestion.href && normalizeSlug(suggestion.href).endsWith(`/${leafSlug}`))
      );
      if (labelMatch) {
        this.categoryCache.set(cacheKey, labelMatch.id);
        return labelMatch.id;
      }

      // Prefer the most specific subcategory (longest breadcrumb trail)
      const mostSpecific = [...suggestions].sort(
        (a, b) => b.breadcrumbTrail.split('>').length - a.breadcrumbTrail.split('>').length
      )[0];

      if (mostSpecific) {
        this.categoryCache.set(cacheKey, mostSpecific.id);
        return mostSpecific.id;
      }
    } catch {
      // Ignore fallback discovery failure
    }

    return undefined;
  }

  /**
   * Queries `/api/v1/offers/metadata/search-categories/` for matching categories and enriches
   * each candidate with its hierarchical breadcrumb trail.
   */
  public async suggestCategories(
    query: string,
    domain: OlxDomain = DEFAULT_DOMAIN,
    maxResults = 5
  ): Promise<CategorySuggestion[]> {
    const config = getDomainConfig(domain);
    const response = await this.httpClient.requestJson<AtlasSearchCategoriesResponse>({
      url: `${config.baseUrl}/api/v1/offers/metadata/search-categories/`,
      method: 'GET',
      domain,
      searchParams: {
        query: query.trim(),
      },
    });

    const topCategories = (response.data?.categories ?? []).slice(0, maxResults);

    return Promise.all(
      topCategories.map(async (cat) => {
        const cacheKey = `${domain}:${cat.id}`;
        const cached = this.breadcrumbCache.get(cacheKey);
        if (cached) {
          return { ...cached, count: cat.count };
        }

        try {
          const breadcrumbResponse = await this.httpClient.requestJson<AtlasBreadcrumbsResponse>({
            url: `${config.baseUrl}/api/v1/offers/metadata/breadcrumbs/`,
            method: 'GET',
            domain,
            searchParams: { category_id: cat.id },
          });

          const crumbs = (breadcrumbResponse.data?.breadcrumbs ?? []).filter(
            (crumb) => crumb.categoryId
          );
          const lastCrumb = crumbs[crumbs.length - 1];
          const suggestion: CategorySuggestion = {
            id: cat.id,
            count: cat.count,
            label: lastCrumb?.label ?? `Category ${cat.id}`,
            breadcrumbTrail:
              crumbs.map((crumb) => `${crumb.label} (${crumb.categoryId})`).join(' > ') ||
              `Category ${cat.id}`,
            href: lastCrumb?.href,
          };
          this.breadcrumbCache.set(cacheKey, suggestion);
          return suggestion;
        } catch {
          return {
            id: cat.id,
            count: cat.count,
            label: `Category ${cat.id}`,
            breadcrumbTrail: `Category ${cat.id}`,
          };
        }
      })
    );
  }

  /**
   * Fetches full details for a single listing by numeric offer ID or full OLX listing URL.
   * Automatically routes the request to the domain embedded in `listingIdOrUrl` if present.
   */
  public async getListingDetails(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<NormalizedListingDetails> {
    const effectiveDomain = extractDomainFromUrl(listingIdOrUrl) ?? domain;
    const config = getDomainConfig(effectiveDomain);
    const offerId = await this.resolveOfferId(listingIdOrUrl, effectiveDomain);

    const response = await this.httpClient.requestJson<AtlasSingleOfferResponse>({
      url: `${config.baseUrl}/api/v1/offers/${encodeURIComponent(offerId)}`,
      method: 'GET',
      domain: effectiveDomain,
    });

    if (!response.data) {
      throw new OlxApiError(
        `Offer ${offerId} not found on ${effectiveDomain}`,
        404,
        `${config.baseUrl}/api/v1/offers/${offerId}`
      );
    }

    return this.normalizeOfferDetails(response.data, effectiveDomain);
  }

  /**
   * Retrieves active listings published by a specific seller (`user_id`).
   */
  public async getSellerListings(params: SellerListingsParams): Promise<NormalizedSearchResult> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const config = getDomainConfig(domain);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = Math.max(params.offset ?? 0, 0);

    const response = await this.httpClient.requestJson<AtlasOfferSearchResponse>({
      url: `${config.baseUrl}/api/v1/offers/`,
      method: 'GET',
      domain,
      searchParams: {
        user_id: String(params.userId).trim(),
        limit,
        offset,
        sort_by: 'created_at:desc',
      },
    });

    const offers = Array.isArray(response.data) ? response.data : [];
    const listings = offers.map((offer) => this.normalizeOfferSummary(offer, domain));
    const totalCount =
      response.metadata?.visible_total_count ??
      response.metadata?.total_elements ??
      listings.length;

    return {
      domain,
      totalCount,
      returnedCount: listings.length,
      offset,
      limit,
      listings,
    };
  }

  /**
   * Resolves a numeric ID, `iid-` token, or slug URL into a numeric Atlas offer ID.
   * For `-IDxxx.html` web URLs that do not embed the numeric ID in the URL string,
   * fetches the page HTML once, extracts the offer SKU / ad ID, and caches it in `offerIdCache`.
   */
  public async resolveOfferId(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<string> {
    const parsed = parseListingIdOrUrl(listingIdOrUrl);
    if (parsed.numericId) {
      return parsed.numericId;
    }

    const effectiveDomain = parsed.detectedDomain ?? domain;
    let initialUrl: string | undefined;

    if (parsed.url) {
      initialUrl = validateOlxHttpsUrl(parsed.url).url;
    } else if (parsed.slug) {
      const rawSlug = parsed.slug.trim();
      if (/^(?:https?:|\/\/)/i.test(rawSlug)) {
        throw new OlxError(`Invalid listing slug: "${parsed.slug}"`, 'INVALID_LISTING_URL');
      }
      const cleanSlug = rawSlug.replace(/^\/+/, '');
      if (
        !cleanSlug ||
        cleanSlug.includes('@') ||
        cleanSlug.includes('\\') ||
        cleanSlug.includes('..') ||
        /[\s\u0000-\u001f]/.test(cleanSlug)
      ) {
        throw new OlxError(`Invalid listing slug: "${parsed.slug}"`, 'INVALID_LISTING_URL');
      }

      const pathPrefix =
        cleanSlug.startsWith('d/') ||
        cleanSlug.startsWith('oferta/') ||
        cleanSlug.startsWith('anuncio/')
          ? cleanSlug
          : `d/oferta/${cleanSlug}`;
      initialUrl = validateOlxHttpsUrl(`https://www.${effectiveDomain}/${pathPrefix}`).url;
    }

    if (initialUrl) {
      const cacheKey = `${effectiveDomain}:${initialUrl}`;
      const cached = this.offerIdCache.get(cacheKey);
      if (cached) {
        return cached;
      }

      let currentUrl = initialUrl;
      let currentDomain = effectiveDomain;
      let response: RawHttpResponse | undefined;
      const maxRedirects = 3;

      for (let hop = 0; hop <= maxRedirects; hop++) {
        response = await this.httpClient.requestText({
          url: currentUrl,
          method: 'GET',
          domain: currentDomain,
          followRedirect: false,
        });

        const isRedirect =
          response.statusCode === 301 ||
          response.statusCode === 302 ||
          response.statusCode === 303 ||
          response.statusCode === 307 ||
          response.statusCode === 308;

        if (!isRedirect) {
          break;
        }

        const rawLocation = response.headers['location'] ?? response.headers['Location'];
        const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
        if (!location) {
          throw new OlxApiError(
            `Redirect (${response.statusCode}) without Location header from ${currentUrl}`,
            response.statusCode,
            currentUrl
          );
        }

        if (hop === maxRedirects) {
          throw new OlxError(
            `Exceeded maximum redirects (${maxRedirects}) while resolving ${initialUrl}`,
            'INVALID_LISTING_URL'
          );
        }

        const nextUrl = new URL(location, currentUrl).toString();
        const validatedNext = validateOlxHttpsUrl(nextUrl);
        currentUrl = validatedNext.url;
        currentDomain = validatedNext.domain;
      }

      const body = response?.body ?? '';
      const match =
        body.match(/"sku"\s*:\s*"(\d+)"/) ??
        body.match(/"ad"\s*:\s*\{"id"\s*:\s*(\d+)/) ??
        body.match(/\\"ad\\"\s*:\s*\{\\"id\\"\s*:\s*(\d+)/) ??
        body.match(/"ad_id"\s*:\s*"?(\d+)"?/) ??
        body.match(/data-id="(\d+)"/) ??
        body.match(/\/api\/v1\/offers\/(\d+)/);

      if (match?.[1]) {
        this.offerIdCache.set(cacheKey, match[1]);
        return match[1];
      }

      throw new OlxApiError(
        `Could not resolve numeric offer ID from listing URL: ${initialUrl}`,
        404,
        initialUrl
      );
    }

    throw new OlxError('Invalid or empty listing identifier.', 'INVALID_LISTING_URL');
  }

  /**
   * Transforms a raw `AtlasOffer` into a compact `NormalizedListingSummary`.
   */
  public normalizeOfferSummary(
    offer: AtlasOffer,
    domain: OlxDomain,
    isSponsoredSlot = false
  ): NormalizedListingSummary {
    const config = getDomainConfig(domain);
    const params = offer.params ?? [];
    const price = this.extractPrice(params, config.currency);
    const location = this.extractLocation(offer);
    const seller = this.extractSeller(offer);
    const photos = (offer.photos ?? [])
      .map((photo) => resolvePhotoUrl(photo.link, 1000, 700))
      .filter((url): url is string => Boolean(url));

    const stateParam = params.find((param) => param.key === 'state');
    const condition =
      stateParam?.value?.label ??
      (typeof stateParam?.value?.value === 'string' ? stateParam.value.value : undefined);

    const isPromoted = Boolean(
      offer.promotion?.highlighted ||
        offer.promotion?.top_ad ||
        offer.promotion?.urgent ||
        isSponsoredSlot
    );

    return {
      id: String(offer.id),
      title: offer.title,
      url: offer.url,
      domain,
      price,
      location,
      createdAt: offer.created_time ?? '',
      refreshedAt: offer.last_refresh_time,
      thumbnailUrl: photos[0],
      photosCount: photos.length,
      isPromoted,
      isSponsoredSlot,
      isBusiness: Boolean(offer.business),
      deliveryAvailable: Boolean(offer.delivery?.rock?.active),
      condition,
      seller,
    };
  }

  /**
   * Transforms a raw `AtlasOffer` into a full `NormalizedListingDetails` object.
   */
  public normalizeOfferDetails(
    offer: AtlasOffer,
    domain: OlxDomain,
    isSponsoredSlot = false
  ): NormalizedListingDetails {
    const summary = this.normalizeOfferSummary(offer, domain, isSponsoredSlot);
    const photos = (offer.photos ?? [])
      .map((photo) => resolvePhotoUrl(photo.link, 1200, 900))
      .filter((url): url is string => Boolean(url));

    const parameters: NormalizedParameter[] = (offer.params ?? [])
      .filter((param) => param.key !== 'price')
      .map((param) => ({
        key: param.key,
        name: param.name,
        value:
          param.value?.label ??
          (param.value?.value !== undefined && param.value?.value !== null
            ? String(param.value.value)
            : ''),
        normalizedValue:
          param.value?.key ??
          (typeof param.value?.value === 'string' || typeof param.value?.value === 'number'
            ? param.value.value
            : undefined),
      }));

    return {
      ...summary,
      description: stripHtml(offer.description),
      photos,
      parameters,
      categoryId: offer.category?.id,
      status: offer.status,
      validToTime: offer.valid_to_time,
      contactOptions: offer.contact
        ? {
            chat: Boolean(offer.contact.chat),
            phone: Boolean(offer.contact.phone),
            negotiation: Boolean(offer.contact.negotiation),
            courier: Boolean(offer.contact.courier),
          }
        : undefined,
    };
  }

  /**
   * Extracts and normalizes pricing metadata from `offer.params`.
   */
  private extractPrice(params: AtlasParam[], defaultCurrency: string): NormalizedPrice {
    const priceParam = params.find((param) => param.key === 'price');
    if (!priceParam?.value) {
      return {
        amount: null,
        currency: defaultCurrency,
        display: 'Price not specified',
        negotiable: false,
        free: false,
        exchange: false,
      };
    }

    const val = priceParam.value;
    const isFree = val.type === 'free';
    const isExchange = val.type === 'exchange';
    const amount = typeof val.value === 'number' ? val.value : null;
    const previousAmount =
      typeof val.previous_value === 'number' ? val.previous_value : undefined;
    const currency = val.currency ?? defaultCurrency;
    const negotiable = Boolean(val.negotiable);

    let display = val.label ?? '';
    if (!display) {
      if (isFree) {
        display = 'Free';
      } else if (isExchange) {
        display = 'Exchange';
      } else if (amount !== null) {
        display = `${amount} ${currency}`;
      } else {
        display = 'Price not specified';
      }
    }

    return {
      amount,
      ...(previousAmount !== undefined ? { previousAmount } : {}),
      currency,
      display,
      negotiable,
      free: isFree,
      exchange: isExchange,
    };
  }

  /**
   * Extracts city, district, region, and geographic coordinates from an `AtlasOffer`.
   */
  private extractLocation(offer: AtlasOffer): NormalizedLocation {
    const city = offer.location?.city?.name;
    const district = offer.location?.district?.name;
    const region = offer.location?.region?.name;

    const parts = [city, district, region].filter(Boolean);
    return {
      city,
      district,
      region,
      fullLocation: parts.join(', ') || 'Unknown location',
      latitude: offer.map?.lat,
      longitude: offer.map?.lon,
    };
  }

  /**
   * Extracts seller identity, business status, online presence, and avatar from an `AtlasOffer`.
   */
  private extractSeller(offer: AtlasOffer): NormalizedSeller | undefined {
    if (!offer.user) {
      return undefined;
    }

    return {
      id: String(offer.user.id),
      name: offer.user.name ?? 'OLX User',
      isBusiness: Boolean(offer.business),
      ...(offer.user.is_online !== undefined ? { isOnline: offer.user.is_online } : {}),
      ...(offer.user.company_name ? { companyName: offer.user.company_name } : {}),
      memberSince: offer.user.created,
      lastSeen: offer.user.last_seen,
      avatarUrl: offer.user.photo ?? offer.user.logo ?? undefined,
    };
  }
}
