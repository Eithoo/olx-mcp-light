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
import { OlxApiError, OlxAuthError, OlxError, OlxGeoBlockError, OlxWafError } from '../http/errors.js';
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
  normalizeSlug,
  parseListingIdOrUrl,
  resolvePhotoUrl,
  stripHtml,
  validateOlxHttpsUrl,
} from '../utils/formatters.js';
import { logger } from '../utils/logger.js';
import { LruCache } from '../utils/lru-cache.js';
import {
  normalizeSellerUserId,
  type OlxAdapter,
  type SellerListingsParams,
} from './base.js';

/**
 * Cooldown duration (5 minutes) for bypassing the WAF-blocked direct `/api/v1/offers/{id}`
 * endpoint per Atlas domain before re-probing.
 */
const DIRECT_OFFER_WAF_COOLDOWN_MS = 5 * 60_000;

interface PrerenderedPrice {
  free?: boolean;
  exchange?: boolean;
  displayValue?: string;
  regularPrice?: {
    value?: number;
    currencyCode?: string;
    negotiable?: boolean;
    previousValue?: number;
  };
}

interface PrerenderedLocation {
  cityName?: string;
  districtName?: string;
  regionName?: string;
  pathName?: string;
}

interface PrerenderedParam {
  key?: string;
  name?: string;
  value?: unknown;
  normalizedValue?: string | number;
}

interface PrerenderedUser {
  id?: number | string;
  name?: string;
  isOnline?: boolean;
  is_online?: boolean;
  companyName?: string;
  company_name?: string;
  created?: string;
  lastSeen?: string;
  last_seen?: string;
  photo?: string | null;
  logo?: string | null;
}

interface PrerenderedAd {
  id?: number | string;
  title?: string;
  url?: string;
  description?: string;
  price?: PrerenderedPrice;
  location?: PrerenderedLocation;
  map?: { lat?: number; lon?: number };
  createdTime?: string;
  lastRefreshTime?: string;
  validToTime?: string;
  status?: string;
  category?: { id?: number | string };
  photos?: Array<string | { link?: string }>;
  params?: PrerenderedParam[];
  itemCondition?: string;
  isPromoted?: boolean;
  isHighlighted?: boolean;
  promotion?: {
    highlighted?: boolean;
    top_ad?: boolean;
    urgent?: boolean;
  };
  isBusiness?: boolean;
  delivery?: {
    rock?: {
      active?: boolean;
    };
  };
  user?: PrerenderedUser;
  contact?: {
    chat?: boolean;
    phone?: boolean;
    negotiation?: boolean;
    courier?: boolean;
  };
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function scanJsonStringLiteralEnd(html: string, startQuoteIdx: number): number {
  let i = startQuoteIdx + 1;
  while (i < html.length) {
    const ch = html[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i + 1;
    }
    i++;
  }
  return -1;
}

function scanJsonObjectLiteralEnd(html: string, startBraceIdx: number): number {
  let i = startBraceIdx;
  let depth = 0;
  let inString = false;
  let escaped = false;

  while (i < html.length) {
    const ch = html[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
    i++;
  }

  return -1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasPrerenderedAd(candidate: unknown): candidate is Record<string, unknown> {
  if (!isPlainObject(candidate)) {
    return false;
  }
  const adContainer = candidate.ad;
  if (!isPlainObject(adContainer)) {
    return false;
  }
  return isPlainObject(adContainer.ad);
}

function isValidIdValue(value: unknown): value is string | number {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value);
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return false;
}

function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val;
    }
  }
  return undefined;
}

function normalizeNumericIdString(value: string): string {
  return value.replace(/^0+/, '') || '0';
}

function buildOfferCacheKey(domain: OlxDomain, offerId: string | number): string {
  const raw = String(offerId).trim();
  const normalizedId = /^\d+$/.test(raw) ? normalizeNumericIdString(raw) : raw;
  return `${domain}:${normalizedId}`;
}

function offerIdsMatch(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    return normalizeNumericIdString(a) === normalizeNumericIdString(b);
  }
  return false;
}

interface ResolvedOfferIdMeta {
  readonly offerId: string;
  readonly resolvedDomain: OlxDomain;
  readonly listingUrl?: string;
}

function parsePrerenderedState(html: string): Record<string, unknown> | undefined {
  const marker = 'window.__PRERENDERED_STATE__';
  let searchFrom = 0;

  while (searchFrom < html.length) {
    const markerIdx = html.indexOf(marker, searchFrom);
    if (markerIdx === -1) {
      return undefined;
    }

    let pos = markerIdx + marker.length;
    while (pos < html.length && isAsciiWhitespace(html[pos]!)) {
      pos++;
    }

    // Require assignment `=`, ignoring comparisons (`==`, `===`) or truthiness checks
    if (html[pos] !== '=' || html[pos + 1] === '=') {
      searchFrom = pos + 1;
      continue;
    }

    pos++;
    while (pos < html.length && isAsciiWhitespace(html[pos]!)) {
      pos++;
    }

    const firstChar = html[pos];
    if (firstChar === '"') {
      const end = scanJsonStringLiteralEnd(html, pos);
      if (end === -1) {
        return undefined;
      }
      try {
        const outer = JSON.parse(html.slice(pos, end)) as unknown;
        const inner = typeof outer === 'string' ? (JSON.parse(outer) as unknown) : outer;
        if (hasPrerenderedAd(inner)) {
          return inner;
        }
      } catch {
        // Malformed literal; continue scanning in case another assignment follows
      }
      searchFrom = end;
      continue;
    }

    if (firstChar === '{') {
      const end = scanJsonObjectLiteralEnd(html, pos);
      if (end === -1) {
        return undefined;
      }
      try {
        const parsed = JSON.parse(html.slice(pos, end)) as unknown;
        if (hasPrerenderedAd(parsed)) {
          return parsed;
        }
      } catch {
        // Malformed object literal; continue scanning
      }
      searchFrom = end;
      continue;
    }

    searchFrom = pos + 1;
  }

  return undefined;
}

/**
 * Extracts and normalizes full listing details from `window.__PRERENDERED_STATE__`
 * embedded in an OLX listing HTML page (`state.ad.ad`). Uses a linear, ReDoS-safe
 * quote/brace scanner supporting both JSON-encoded string literals and raw JSON objects.
 */
export function extractPrerenderedOfferDetails(
  html: string,
  domain: OlxDomain,
  fallbackUrl: string
): NormalizedListingDetails | undefined {
  const state = parsePrerenderedState(html);
  if (!state) {
    return undefined;
  }

  const adContainer = state.ad;
  if (!isPlainObject(adContainer)) {
    return undefined;
  }

  const rawAd = adContainer.ad;
  if (!isPlainObject(rawAd)) {
    return undefined;
  }

  const ad = rawAd as PrerenderedAd;
  if (!isValidIdValue(ad.id)) {
    return undefined;
  }

  const config = getDomainConfig(domain);

  const priceObj = ad.price;
  let price: NormalizedPrice;
  if (!priceObj || typeof priceObj !== 'object') {
    price = {
      amount: null,
      currency: config.currency,
      display: 'Price not specified',
      negotiable: false,
      free: false,
      exchange: false,
    };
  } else {
    const isFree = Boolean(priceObj.free);
    const isExchange = Boolean(priceObj.exchange);
    const regular = priceObj.regularPrice;
    const amount =
      !isFree && !isExchange && typeof regular?.value === 'number' ? regular.value : null;
    const previousAmount =
      typeof regular?.previousValue === 'number' ? regular.previousValue : undefined;
    const currency =
      typeof regular?.currencyCode === 'string' && regular.currencyCode
        ? regular.currencyCode
        : config.currency;
    const negotiable = Boolean(regular?.negotiable);

    let display = typeof priceObj.displayValue === 'string' ? priceObj.displayValue : '';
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

    price = {
      amount,
      ...(previousAmount !== undefined ? { previousAmount } : {}),
      currency,
      display,
      negotiable,
      free: isFree,
      exchange: isExchange,
    };
  }

  const city =
    typeof ad.location?.cityName === 'string' && ad.location.cityName
      ? ad.location.cityName
      : undefined;
  const district =
    typeof ad.location?.districtName === 'string' && ad.location.districtName
      ? ad.location.districtName
      : undefined;
  const region =
    typeof ad.location?.regionName === 'string' && ad.location.regionName
      ? ad.location.regionName
      : undefined;
  const locationParts = [city, district, region].filter(Boolean);
  const pathFallback =
    typeof ad.location?.pathName === 'string' && ad.location.pathName
      ? ad.location.pathName
      : undefined;
  const location: NormalizedLocation = {
    city,
    district,
    region,
    fullLocation: locationParts.join(', ') || pathFallback || 'Unknown location',
    latitude: typeof ad.map?.lat === 'number' ? ad.map.lat : undefined,
    longitude: typeof ad.map?.lon === 'number' ? ad.map.lon : undefined,
  };

  const rawPhotoLinks = Array.isArray(ad.photos)
    ? ad.photos
        .map((photo) => {
          if (typeof photo === 'string') {
            return photo;
          }
          if (photo && typeof photo === 'object' && typeof photo.link === 'string') {
            return photo.link;
          }
          return undefined;
        })
        .filter((link): link is string => Boolean(link))
    : [];

  const photos = rawPhotoLinks
    .map((link) => resolvePhotoUrl(link, 1200, 900))
    .filter((url): url is string => Boolean(url));
  const thumbnailUrl =
    rawPhotoLinks.length > 0 ? resolvePhotoUrl(rawPhotoLinks[0], 1000, 700) : undefined;

  const rawParams = Array.isArray(ad.params) ? ad.params : [];
  const parameters: NormalizedParameter[] = rawParams
    .filter(
      (param): param is PrerenderedParam & { key: string } =>
        Boolean(param && typeof param.key === 'string' && param.key !== 'price')
    )
    .map((param) => {
      let valueStr = '';
      let normalizedVal: string | number | undefined = undefined;
      if (param.value !== undefined && param.value !== null && typeof param.value === 'object') {
        const nested = param.value as { label?: unknown; key?: unknown; value?: unknown };
        valueStr =
          typeof nested.label === 'string'
            ? nested.label
            : nested.value !== undefined && nested.value !== null
              ? String(nested.value)
              : '';
        normalizedVal =
          typeof nested.key === 'string'
            ? nested.key
            : typeof nested.value === 'string' || typeof nested.value === 'number'
              ? nested.value
              : undefined;
      } else {
        valueStr =
          param.value !== undefined && param.value !== null ? String(param.value) : '';
        normalizedVal =
          typeof param.normalizedValue === 'string' || typeof param.normalizedValue === 'number'
            ? param.normalizedValue
            : typeof param.value === 'string' || typeof param.value === 'number'
              ? param.value
              : undefined;
      }

      return {
        key: param.key,
        name: typeof param.name === 'string' ? param.name : param.key,
        value: valueStr,
        ...(normalizedVal !== undefined ? { normalizedValue: normalizedVal } : {}),
      };
    });

  const stateParam = parameters.find((param) => param.key === 'state');
  const condition =
    normalizeItemCondition(
      stateParam?.normalizedValue !== undefined ? String(stateParam.normalizedValue) : undefined,
      stateParam?.value
    ) ??
    (typeof ad.itemCondition === 'string'
      ? normalizeItemCondition(ad.itemCondition, ad.itemCondition)
      : undefined);

  const isPromoted = Boolean(
    ad.isPromoted ||
      ad.isHighlighted ||
      ad.promotion?.highlighted ||
      ad.promotion?.top_ad ||
      ad.promotion?.urgent
  );
  const isBusiness = Boolean(ad.isBusiness);
  const deliveryAvailable = Boolean(ad.delivery?.rock?.active);

  let seller: NormalizedSeller | undefined = undefined;
  const rawUser = isPlainObject(ad.user) ? (ad.user as PrerenderedUser) : undefined;
  if (rawUser && isValidIdValue(rawUser.id)) {
    const companyName = pickNonEmptyString(rawUser.companyName, rawUser.company_name);
    const memberSince = pickNonEmptyString(rawUser.created);
    const lastSeen = pickNonEmptyString(rawUser.lastSeen, rawUser.last_seen);
    const avatarUrl = pickNonEmptyString(rawUser.photo, rawUser.logo);

    seller = {
      id: String(rawUser.id),
      name: pickNonEmptyString(rawUser.name) ?? 'OLX User',
      isBusiness,
      ...(rawUser.isOnline !== undefined
        ? { isOnline: Boolean(rawUser.isOnline) }
        : rawUser.is_online !== undefined
          ? { isOnline: Boolean(rawUser.is_online) }
          : {}),
      ...(companyName !== undefined ? { companyName } : {}),
      ...(memberSince !== undefined ? { memberSince } : {}),
      ...(lastSeen !== undefined ? { lastSeen } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    };
  }

  const contactOptions = ad.contact
    ? {
        chat: Boolean(ad.contact.chat),
        phone: Boolean(ad.contact.phone),
        negotiation: Boolean(ad.contact.negotiation),
        courier: Boolean(ad.contact.courier),
      }
    : undefined;

  return {
    platform: 'olx',
    id: String(ad.id),
    title: typeof ad.title === 'string' ? ad.title : '',
    url: typeof ad.url === 'string' && ad.url ? ad.url : fallbackUrl,
    domain,
    price,
    location,
    createdAt: typeof ad.createdTime === 'string' ? ad.createdTime : '',
    ...(typeof ad.lastRefreshTime === 'string' ? { refreshedAt: ad.lastRefreshTime } : {}),
    thumbnailUrl,
    photosCount: photos.length,
    isPromoted,
    isSponsoredSlot: false,
    isBusiness,
    deliveryAvailable,
    ...(condition !== undefined ? { condition } : {}),
    ...(seller !== undefined ? { seller } : {}),
    description: stripHtml(typeof ad.description === 'string' ? ad.description : undefined),
    photos,
    parameters,
    ...(typeof ad.category?.id === 'number' || typeof ad.category?.id === 'string'
      ? { categoryId: ad.category.id }
      : {}),
    ...(typeof ad.status === 'string' ? { status: ad.status } : {}),
    ...(typeof ad.validToTime === 'string' ? { validToTime: ad.validToTime } : {}),
    ...(contactOptions !== undefined ? { contactOptions } : {}),
  };
}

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
  private readonly offerIdCache = new LruCache<string, ResolvedOfferIdMeta>(500);
  private readonly offerCache = new LruCache<string, AtlasOffer>(200, 5 * 60_000);
  private readonly prerenderedDetailsCache = new LruCache<string, NormalizedListingDetails>(
    100,
    5 * 60_000
  );
  private readonly directOfferBlockedUntil = new Map<OlxDomain, number>();

  constructor(httpClient: OlxHttpClient) {
    this.httpClient = httpClient;
  }

  /**
   * Searches listings on an Atlas v1 marketplace with automatic location/category slug resolution,
   * cross-currency price filter conversion, optional full detail enrichment (`includeDetails`),
   * and client-side filtering (`excludePromoted`, `titleOnly`, exact converted-price bounds).
   *
   * Note: When client-side filtering is active, up to 50 candidates are fetched from `offset` and
   * filtered locally; resulting pages may contain fewer than `limit` items (short pages) and
   * callers should continue paging via `offset`.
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

    const hasExplicitPriceBounds =
      effectiveMinPrice !== undefined ||
      effectiveMaxPrice !== undefined ||
      params.minPrice !== undefined ||
      params.maxPrice !== undefined;
    const hasExcludeTerms = Boolean(params.excludeTerms?.some((t) => t.trim().length > 0));
    const needsPricePostFilter = Boolean(
      priceFilter?.isConverted && (params.minPrice !== undefined || params.maxPrice !== undefined)
    );
    const needsClientFiltering = Boolean(
      params.excludePromoted || params.titleOnly || hasExcludeTerms || needsPricePostFilter
    );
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
    for (const offer of offers) {
      if (offer && typeof offer === 'object' && offer.id != null && offer.description !== undefined) {
        this.offerCache.set(buildOfferCacheKey(domain, offer.id), offer);
      }
    }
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

    if (hasExcludeTerms) {
      const allowedSummaries = new Set(
        filterListingKeywords(
          pairedEntries.map(({ offer, summary }) => ({
            summary,
            title: summary.title,
            description: offer.description !== undefined ? stripHtml(offer.description) : undefined,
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
        const { offer, isSponsored } = entry;
        if (offer.description !== undefined) {
          return {
            status: 'ok',
            details: this.normalizeOfferDetails(offer, domain, isSponsored),
          };
        }
        try {
          const detailed = await this.getListingDetails(String(offer.id), domain);
          return {
            status: 'ok',
            details: {
              ...detailed,
              isSponsoredSlot: isSponsored,
              isPromoted: detailed.isPromoted || isSponsored,
            },
          };
        } catch (error) {
          if (error instanceof OlxAuthError || error instanceof OlxGeoBlockError) {
            throw error;
          }
          if (error instanceof OlxWafError) {
            return { status: 'waf', error };
          }
          logger.warn(
            `Failed to enrich Atlas offer ${offer.id} on ${domain}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          return {
            status: 'ok',
            details: this.normalizeOfferDetails(offer, domain, isSponsored),
          };
        }
      };

      let probeIdx = -1;
      if ((this.directOfferBlockedUntil.get(domain) ?? 0) <= Date.now()) {
        probeIdx = pairedEntries.findIndex(({ offer }) => {
          if (offer.description !== undefined) {
            return false;
          }
          const cacheKey = buildOfferCacheKey(domain, offer.id);
          return !this.offerCache.has(cacheKey) && !this.prerenderedDetailsCache.has(cacheKey);
        });
      }

      if (probeIdx !== -1) {
        const probeOutcome = await resolveEntry(pairedEntries[probeIdx]!);
        if (probeOutcome.status === 'waf') {
          partial = true;
          wafError = probeOutcome.error.toJSON();
          for (let idx = 0; idx < probeIdx; idx++) {
            const entry = pairedEntries[idx]!;
            if (entry.offer.description !== undefined) {
              resolvedByIndex[idx] = this.normalizeOfferDetails(
                entry.offer,
                domain,
                entry.isSponsored
              );
            } else {
              const cacheKey = buildOfferCacheKey(domain, entry.offer.id);
              const cachedOffer = this.offerCache.get(cacheKey);
              const cachedPrerendered = this.prerenderedDetailsCache.get(cacheKey);
              if (cachedOffer) {
                resolvedByIndex[idx] = this.normalizeOfferDetails(
                  cachedOffer,
                  domain,
                  entry.isSponsored
                );
              } else if (cachedPrerendered) {
                resolvedByIndex[idx] = {
                  ...cachedPrerendered,
                  isSponsoredSlot: entry.isSponsored,
                  isPromoted: cachedPrerendered.isPromoted || entry.isSponsored,
                };
              }
            }
          }
        } else {
          resolvedByIndex[probeIdx] = probeOutcome.details;
        }
      }

      if (!partial) {
        const remainingIndices: number[] = [];
        for (let idx = 0; idx < pairedEntries.length; idx++) {
          if (idx !== probeIdx) {
            remainingIndices.push(idx);
          }
        }

        const batchSize = 5;
        for (let i = 0; i < remainingIndices.length; i += batchSize) {
          const batchIndices = remainingIndices.slice(i, i + batchSize);
          const batchOutcomes = await Promise.all(
            batchIndices.map(async (entryIdx) => ({
              entryIdx,
              outcome: await resolveEntry(pairedEntries[entryIdx]!),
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
      }

      listings = pairedEntries.map(
        (entry, idx) =>
          resolvedByIndex[idx] ?? this.normalizeOfferDetails(entry.offer, domain, entry.isSponsored)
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
        droppedNullPriceInSummary ||
        postEnrichmentDropped > 0
    );
    const rawUpstreamTotalCount =
      response.metadata?.visible_total_count ??
      response.metadata?.total_elements ??
      offers.length;
    const hasMoreUpstream =
      response.links !== undefined
        ? Boolean(response.links.next?.href) && offers.length > 0
        : rawUpstreamTotalCount > offset + offers.length && offers.length > 0;
    const upstreamTotalCount = Math.max(rawUpstreamTotalCount, offers.length);
    const totalCount = clientSideFiltered
      ? Math.max(listings.length, matchedAfterFilterCount - postEnrichmentDropped)
      : response.metadata?.visible_total_count ??
        response.metadata?.total_elements ??
        listings.length;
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
      resolvedCategoryId,
      resolvedCityId,
      resolvedRegionId,
      ...(priceFilter ? { priceFilter } : {}),
      ...(partial ? { partial: true } : {}),
      ...(wafError ? { wafError } : {}),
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
      } catch (error) {
        if (
          error instanceof OlxWafError ||
          error instanceof OlxGeoBlockError ||
          error instanceof OlxAuthError
        ) {
          throw error;
        }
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
    } catch (error) {
      if (
        error instanceof OlxWafError ||
        error instanceof OlxGeoBlockError ||
        error instanceof OlxAuthError
      ) {
        throw error;
      }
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
      } catch (error) {
        if (
          error instanceof OlxWafError ||
          error instanceof OlxGeoBlockError ||
          error instanceof OlxAuthError
        ) {
          throw error;
        }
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
    } catch (error) {
      if (
        error instanceof OlxWafError ||
        error instanceof OlxGeoBlockError ||
        error instanceof OlxAuthError
      ) {
        throw error;
      }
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
        } catch (error) {
          if (
            error instanceof OlxWafError ||
            error instanceof OlxGeoBlockError ||
            error instanceof OlxAuthError
          ) {
            throw error;
          }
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
   * Falls back through exact-ID search queries, short-TTL in-memory caches, and
   * SSRF-validated HTML `__PRERENDERED_STATE__` extraction when CloudFront WAF returns HTTP 403.
   */
  public async getListingDetails(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<NormalizedListingDetails> {
    const initialDomain = extractDomainFromUrl(listingIdOrUrl) ?? domain;
    const { offerId, resolvedDomain, listingUrl } = await this.resolveOfferIdWithMeta(
      listingIdOrUrl,
      initialDomain
    );
    const config = getDomainConfig(resolvedDomain);
    const directUrl = `${config.baseUrl}/api/v1/offers/${encodeURIComponent(offerId)}`;

    let wafError: unknown = undefined;
    const blockedUntil = this.directOfferBlockedUntil.get(resolvedDomain) ?? 0;

    if (blockedUntil <= Date.now()) {
      try {
        const response = await this.httpClient.requestJson<AtlasSingleOfferResponse>({
          url: directUrl,
          method: 'GET',
          domain: resolvedDomain,
          skipWafBreakerTrip: true,
        });

        if (!response.data) {
          throw new OlxApiError(
            `Offer ${offerId} not found on ${resolvedDomain}`,
            404,
            `${config.baseUrl}/api/v1/offers/${offerId}`
          );
        }

        const normalized = this.normalizeOfferDetails(response.data, resolvedDomain);
        this.offerCache.set(buildOfferCacheKey(resolvedDomain, offerId), response.data);
        return normalized;
      } catch (error) {
        if (
          error instanceof OlxWafError ||
          (error instanceof OlxApiError && error.statusCode === 403)
        ) {
          this.directOfferBlockedUntil.set(
            resolvedDomain,
            Date.now() + DIRECT_OFFER_WAF_COOLDOWN_MS
          );
          logger.warn(
            `Direct offer endpoint blocked (HTTP 403/WAF) on ${resolvedDomain} for offer ${offerId}; using fallback tiers for ${DIRECT_OFFER_WAF_COOLDOWN_MS}ms`,
            error
          );
          wafError = error;
        } else {
          throw error;
        }
      }
    }

    // Fallback Tier 1: Search API exact-ID query
    let searchFallbackSucceeded = false;
    let searchFallbackError: unknown = undefined;
    let incompleteSearchFallback: NormalizedListingDetails | undefined = undefined;

    try {
      const searchResponse = await this.httpClient.requestJson<AtlasOfferSearchResponse>({
        url: `${config.baseUrl}/api/v1/offers/`,
        method: 'GET',
        domain: resolvedDomain,
        searchParams: {
          query: offerId,
          limit: 10,
        },
      });
      searchFallbackSucceeded = true;

      const candidates = Array.isArray(searchResponse.data) ? searchResponse.data : [];
      const matched = candidates.find(
        (offer) =>
          Boolean(offer && typeof offer === 'object' && offer.id != null) &&
          offerIdsMatch(String(offer.id), String(offerId))
      );
      if (matched) {
        const normalizedMatched = this.normalizeOfferDetails(matched, resolvedDomain);
        if (matched.description !== undefined) {
          this.offerCache.set(buildOfferCacheKey(resolvedDomain, offerId), matched);
          return normalizedMatched;
        }
        incompleteSearchFallback = normalizedMatched;
      }
    } catch (error) {
      searchFallbackError = error;
    }

    // Fallback Tier 2: Short-TTL in-memory caches
    const cachedOffer = this.offerCache.get(buildOfferCacheKey(resolvedDomain, offerId));
    if (cachedOffer) {
      try {
        return this.normalizeOfferDetails(cachedOffer, resolvedDomain);
      } catch (error) {
        logger.warn(
          `Failed to normalize cached offer ${offerId} on ${resolvedDomain}; falling through to next fallback tier`,
          error
        );
      }
    }

    const cachedPrerendered = this.prerenderedDetailsCache.get(
      buildOfferCacheKey(resolvedDomain, offerId)
    );
    if (cachedPrerendered) {
      return cachedPrerendered;
    }

    // Fallback Tier 3: SSRF-validated HTML __PRERENDERED_STATE__
    if (listingUrl) {
      const validated = validateOlxHttpsUrl(listingUrl);
      try {
        const { html, finalUrl, finalDomain } = await this.fetchValidatedListingHtml(
          validated.url,
          validated.domain
        );
        const details = extractPrerenderedOfferDetails(html, finalDomain, finalUrl);
        if (details && finalDomain === resolvedDomain && offerIdsMatch(details.id, offerId)) {
          this.prerenderedDetailsCache.set(buildOfferCacheKey(finalDomain, offerId), details);
          return details;
        }
      } catch (error) {
        if (error instanceof OlxError && error.code === 'INVALID_LISTING_URL') {
          throw error;
        }
        logger.warn(
          `HTML __PRERENDERED_STATE__ fallback failed for ${validated.url}`,
          error
        );
      }
    }

    if (incompleteSearchFallback) {
      return incompleteSearchFallback;
    }

    if (searchFallbackSucceeded) {
      throw new OlxApiError(
        `Offer ${offerId} not found on ${resolvedDomain} (direct endpoint WAF-blocked and search fallback returned no exact match)`,
        404,
        directUrl
      );
    }

    if (
      searchFallbackError instanceof OlxAuthError ||
      searchFallbackError instanceof OlxGeoBlockError ||
      searchFallbackError instanceof OlxWafError
    ) {
      throw searchFallbackError;
    }

    throw wafError ?? searchFallbackError;
  }

  /**
   * Retrieves active listings published by a specific seller (`user_id`).
   */
  public async getSellerListings(params: SellerListingsParams): Promise<NormalizedSearchResult> {
    const domain = params.domain ?? DEFAULT_DOMAIN;
    const normalizedUserId = normalizeSellerUserId(params.userId, domain);
    const config = getDomainConfig(domain);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = Math.max(params.offset ?? 0, 0);

    const response = await this.httpClient.requestJson<AtlasOfferSearchResponse>({
      url: `${config.baseUrl}/api/v1/offers/`,
      method: 'GET',
      domain,
      searchParams: {
        user_id: normalizedUserId,
        limit,
        offset,
        sort_by: 'created_at:desc',
      },
    });

    const offers = Array.isArray(response.data) ? response.data : [];
    for (const offer of offers) {
      if (offer && typeof offer === 'object' && offer.id != null && offer.description !== undefined) {
        this.offerCache.set(buildOfferCacheKey(domain, offer.id), offer);
      }
    }

    const listings = offers.map((offer) => this.normalizeOfferSummary(offer, domain));
    const totalCount =
      response.metadata?.visible_total_count ??
      response.metadata?.total_elements ??
      listings.length;

    return {
      platform: 'olx',
      domain,
      totalCount,
      returnedCount: listings.length,
      offset,
      limit,
      listings,
    };
  }

  /**
   * Fetches listing page HTML with strict SSRF validation on the initial URL and
   * on every manual redirect hop (up to 3 hops).
   */
  private async fetchValidatedListingHtml(
    initialUrl: string,
    initialDomain: OlxDomain,
    rejectCrossDomainRedirect = false
  ): Promise<{ html: string; finalUrl: string; finalDomain: OlxDomain }> {
    const validatedInitial = validateOlxHttpsUrl(initialUrl);
    let currentUrl = validatedInitial.url;
    let currentDomain: OlxDomain = validatedInitial.domain ?? initialDomain;
    let response: RawHttpResponse | undefined = undefined;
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
      if (rejectCrossDomainRedirect && validatedNext.domain !== initialDomain) {
        throw new OlxError(
          `Listing URL redirected across marketplaces from ${initialDomain} to ${validatedNext.domain}.`,
          'INVALID_LISTING_URL'
        );
      }
      currentUrl = validatedNext.url;
      currentDomain = validatedNext.domain;
    }

    return {
      html: response?.body ?? '',
      finalUrl: currentUrl,
      finalDomain: currentDomain,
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
    const { offerId, resolvedDomain } = await this.resolveOfferIdWithMeta(
      listingIdOrUrl,
      domain,
      true
    );
    const expectedDomain = parseListingIdOrUrl(listingIdOrUrl).detectedDomain ?? domain;
    if (resolvedDomain !== expectedDomain) {
      throw new OlxError(
        `Listing URL redirected across marketplaces from ${expectedDomain} to ${resolvedDomain}.`,
        'INVALID_LISTING_URL'
      );
    }
    return offerId;
  }

  /**
   * Internal offer ID resolver that also returns the canonical resolved `OlxDomain`
   * and validated OLX listing HTML URL (when available) for downstream fallbacks.
   */
  private async resolveOfferIdWithMeta(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN,
    rejectCrossDomainRedirect = false
  ): Promise<ResolvedOfferIdMeta> {
    const parsed = parseListingIdOrUrl(listingIdOrUrl);
    const effectiveDomain = parsed.detectedDomain ?? domain;
    if (parsed.numericId) {
      let validatedListingUrl: string | undefined = undefined;
      if (parsed.url) {
        try {
          validatedListingUrl = validateOlxHttpsUrl(parsed.url).url;
        } catch {
          validatedListingUrl = undefined;
        }
      }
      return {
        offerId: parsed.numericId,
        resolvedDomain: effectiveDomain,
        listingUrl: validatedListingUrl,
      };
    }

    let initialUrl: string | undefined = undefined;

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
        if (rejectCrossDomainRedirect && cached.resolvedDomain !== effectiveDomain) {
          throw new OlxError(
            `Listing URL redirected across marketplaces from ${effectiveDomain} to ${cached.resolvedDomain}.`,
            'INVALID_LISTING_URL'
          );
        }
        return cached;
      }

      const { html, finalUrl, finalDomain } = await this.fetchValidatedListingHtml(
        initialUrl,
        effectiveDomain,
        rejectCrossDomainRedirect
      );

      let prerenderedDetails: NormalizedListingDetails | undefined = undefined;
      try {
        prerenderedDetails = extractPrerenderedOfferDetails(html, finalDomain, finalUrl);
      } catch (error) {
        logger.warn(
          `Failed to extract __PRERENDERED_STATE__ during offer ID resolution for ${finalUrl}`,
          error
        );
      }

      const match =
        html.match(/"sku"\s*:\s*"(\d+)"/) ??
        html.match(/"ad"\s*:\s*\{"id"\s*:\s*(\d+)/) ??
        html.match(/\\"ad\\"\s*:\s*\{\\"id\\"\s*:\s*(\d+)/) ??
        html.match(/"ad_id"\s*:\s*"?(\d+)"?/) ??
        html.match(/data-id="(\d+)"/) ??
        html.match(/\/api\/v1\/offers\/(\d+)/);

      const resolvedId =
        match?.[1] ??
        (prerenderedDetails?.id && /^\d+$/.test(prerenderedDetails.id)
          ? prerenderedDetails.id
          : undefined);

      if (resolvedId) {
        const meta: ResolvedOfferIdMeta = {
          offerId: resolvedId,
          resolvedDomain: finalDomain,
          listingUrl: finalUrl,
        };
        this.offerIdCache.set(cacheKey, meta);
        if (prerenderedDetails && offerIdsMatch(prerenderedDetails.id, resolvedId)) {
          this.prerenderedDetailsCache.set(
            buildOfferCacheKey(finalDomain, resolvedId),
            prerenderedDetails
          );
        }
        return meta;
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
    const rawStateValue =
      typeof stateParam?.value?.value === 'string' ? stateParam.value.value : undefined;
    const condition = normalizeItemCondition(
      stateParam?.value?.key ?? rawStateValue,
      stateParam?.value?.label ?? rawStateValue
    );

    const isPromoted = Boolean(
      offer.promotion?.highlighted ||
        offer.promotion?.top_ad ||
        offer.promotion?.urgent ||
        isSponsoredSlot
    );

    return {
      platform: 'olx',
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
