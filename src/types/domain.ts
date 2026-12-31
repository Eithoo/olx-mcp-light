/**
 * @fileoverview Normalized domain models returned by `olx-mcp-light` adapters and services.
 *
 * These platform-agnostic interfaces unify the disparate backend schemas of
 * European/Central Asian OLX (`AtlasV1Adapter`) and Asian OLX (`PanameraAdapter`)
 * into a clean, consistent contract tailored for LLM tool consumption.
 */

import type { OlxDomain } from '../config/domains.js';

/**
 * Canonical platform identifier for OLX marketplaces in multi-platform compositions.
 */
export type OlxPlatform = 'olx';

/**
 * Supported listing sort orders across OLX marketplaces.
 */
export const SORT_OPTIONS = ['newest', 'relevance', 'price_asc', 'price_desc'] as const;
export type SortOption = (typeof SORT_OPTIONS)[number];

/**
 * Standardized physical item condition filter values accepted by OLX search endpoints.
 */
export const ITEM_CONDITIONS = ['new', 'used', 'damaged'] as const;

/**
 * Search filter condition values accepted by OLX search endpoints.
 */
export type SearchCondition = (typeof ITEM_CONDITIONS)[number];

/**
 * Normalized physical item condition values returned across marketplace listings.
 */
export type ItemCondition = SearchCondition | 'refurbished';

/**
 * Seller account classification filters.
 */
export const SELLER_TYPES = ['private', 'business'] as const;
export type SellerType = (typeof SELLER_TYPES)[number];

/**
 * Input parameters for `searchListings` across all marketplace adapters.
 */
export interface SearchListingsParams<TDomain extends string = OlxDomain> {
  /** Free-text search keywords (e.g. `"thinkpad t480"`, `"hdd 4tb"`). */
  query?: string;
  /** Target marketplace domain (defaults to `'olx.pl'`). */
  domain?: TDomain;
  /** Minimum price filter (in the marketplace's local currency, or in `currency` when specified). */
  minPrice?: number;
  /** Maximum price filter (in the marketplace's local currency, or in `currency` when specified). */
  maxPrice?: number;
  /**
   * Optional ISO 4217 currency code (e.g. `'PLN'`, `'EUR'`) in which `minPrice` and `maxPrice`
   * are specified. Applied directly when the marketplace uses the same currency, or converted
   * to the marketplace's local currency with floor/ceiling rounding (`Math.floor` for `minPrice`,
   * `Math.ceil` for `maxPrice`) otherwise.
   */
  currency?: string;
  /**
   * When `true`, includes full listing details (`description`, `photos[]`, `parameters[]`, `contactOptions`)
   * for every returned offer in the search results.
   */
  includeDetails?: boolean;
  /** Result ordering rule (defaults to `'newest'`). */
  sortBy?: SortOption;
  /** Maximum number of listings to return (clamped to `1..50`, default `20`). */
  limit?: number;
  /** Zero-based pagination offset (default `0`). */
  offset?: number;
  /** Numeric category ID or human-readable category slug/path (e.g. `"elektronika/komputery"`). */
  categoryId?: number | string;
  /** Numeric city ID or human-readable city name (e.g. `"Warszawa"`, `"Kraków"`, `"Kyiv"`). */
  cityId?: number | string;
  /** Numeric region/voivodeship ID. */
  regionId?: number | string;
  /** Search radius in kilometers around the specified city/location. */
  distanceKm?: number;
  /** When `true`, restricts results to offers with integrated OLX Delivery / courier shipping. */
  deliveryOnly?: boolean;
  /** Item condition filter (`'new'`, `'used'`, or `'damaged'`). */
  condition?: SearchCondition;
  /** Seller type filter (`'private'` or `'business'`). */
  sellerType?: SellerType;
  /** When `true`, strips paid/promoted/sponsored slots so only organic listings are returned. */
  excludePromoted?: boolean;
  /** When `true`, requires every whitespace-delimited query token to appear in the listing title. */
  titleOnly?: boolean;
  /** Drop listings matching any whole term/phrase in title or description (case- and diacritic-insensitive). */
  excludeTerms?: string[];
}

/**
 * Input parameters for searching across multiple OLX countries/regions in a single request.
 */
export interface MultiRegionSearchParams<TDomain extends string = OlxDomain>
  extends Omit<SearchListingsParams<TDomain>, 'domain'> {
  /**
   * Target marketplaces to search:
   * - `'all'` or `'*'` (all 9 supported countries)
   * - `'europe'` / `'eu'` (European markets: PL, PT, RO, BG, UA)
   * - `'atlas'` (Europe + Central Asia: PL, PT, RO, BG, UA, KZ, UZ)
   * - `'asia'` / `'panamera'` (Asian markets: IN, ID)
   * - Array or comma-separated list of domains (`'olx.pl'`), ISO country codes (`'PL'`, `'RO'`),
   *   or country names (`'Poland'`, `'Romania'`).
   */
  domains?: string | readonly string[];
  /** Fallback default domain used to infer default price currency if `currency` is omitted. */
  defaultDomain?: TDomain;
  /**
   * Internal-only flag used by the tool pipeline to retrieve un-sliced merged listings and
   * per-domain buckets before outer keyword filtering, multi-query merging, and pagination slicing.
   */
  skipFinalSlice?: boolean;
}

/**
 * Metadata describing how a user-supplied price filter was applied or converted for a marketplace.
 */
export interface ConvertedPriceFilter {
  /** User-supplied minimum price in `originalCurrency`. */
  originalMinPrice?: number;
  /** User-supplied maximum price in `originalCurrency`. */
  originalMaxPrice?: number;
  /** ISO 4217 currency code chosen by the user (e.g. `'PLN'`). */
  originalCurrency: string;
  /** Effective minimum price sent to the target marketplace in `targetCurrency` (rounded down via `Math.floor` if converted). */
  effectiveMinPrice?: number;
  /** Effective maximum price sent to the target marketplace in `targetCurrency` (rounded up via `Math.ceil` if converted). */
  effectiveMaxPrice?: number;
  /** Native ISO 4217 currency code of the target marketplace (e.g. `'EUR'`, `'RON'`). */
  targetCurrency: string;
  /** `true` if `originalCurrency !== targetCurrency` and currency conversion was performed. */
  isConverted: boolean;
}

/**
 * Result of resolving a human-readable location name or slug to internal OLX geolocation IDs.
 */
export interface ResolvedLocationResult {
  cityId?: number;
  regionId?: number;
  cityName?: string;
  regionName?: string;
  slug?: string;
}

/**
 * Enriched category match returned by OLX category discovery endpoints.
 */
export interface CategorySuggestion {
  id: number;
  count: number;
  label: string;
  breadcrumbTrail: string;
  href?: string;
}

/**
 * Normalized price representation across currencies and transaction types.
 */
export interface NormalizedPrice {
  /** Numeric price value in `currency`, or `null` for free/exchange/unspecified offers. */
  amount: number | null;
  /** Previous numeric price before discount, when available. */
  previousAmount?: number | null;
  /** ISO 4217 currency code (e.g. `'PLN'`, `'EUR'`, `'RON'`, `'UAH'`, `'INR'`). */
  currency: string;
  /** Formatted human-readable price string (e.g. `'1 200 zł do negocjacji'`). */
  display: string;
  /** Whether the seller marked the price as open to negotiation. */
  negotiable: boolean;
  /** Whether the item is offered free of charge. */
  free: boolean;
  /** Whether the item is offered for barter/exchange. */
  exchange: boolean;
  /** Price amount converted into the user's requested filter currency (rounded up via `Math.ceil`), when `currency` is specified. */
  convertedAmount?: number | null;
  /** ISO 4217 currency code of `convertedAmount`, when `currency` is specified. */
  convertedCurrency?: string;
  /** Target ISO 4217 currency code requested by the user. */
  targetCurrency?: string;
  /** Whether the price was converted from another native currency. */
  isConverted?: boolean;
}

/**
 * Normalized geographic metadata for a listing.
 */
export interface NormalizedLocation {
  city?: string;
  region?: string;
  district?: string;
  /** Combined human-readable location string (e.g. `'Warszawa, Mokotów, Mazowieckie'`). */
  fullLocation: string;
  latitude?: number;
  longitude?: number;
}

/**
 * Normalized seller profile summary.
 */
export interface NormalizedSeller {
  id: string;
  name: string;
  isBusiness: boolean;
  isOnline?: boolean;
  companyName?: string;
  memberSince?: string;
  lastSeen?: string;
  avatarUrl?: string;
  rating?: number;
  reviewCount?: number;
  profileUrl?: string;
}

/**
 * Normalized key-value technical attribute of a listing (e.g. Condition, Brand, Capacity).
 */
export interface NormalizedParameter {
  key: string;
  name: string;
  value: string;
  normalizedValue?: string | number;
}

/**
 * Compact normalized listing summary returned in search results, seller listings, and favorites.
 */
export interface NormalizedListingSummary<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  id: string;
  title: string;
  url: string;
  domain: TDomain;
  price: NormalizedPrice;
  location: NormalizedLocation;
  createdAt: string;
  refreshedAt?: string;
  thumbnailUrl?: string;
  photosCount: number;
  isPromoted: boolean;
  isSponsoredSlot?: boolean;
  isBusiness: boolean;
  deliveryAvailable: boolean;
  condition?: ItemCondition;
  seller?: NormalizedSeller;
}

/**
 * Available contact and transaction channels enabled on a listing.
 */
export interface NormalizedContactOptions {
  chat: boolean;
  phone: boolean;
  negotiation: boolean;
  courier: boolean;
  buyNow?: boolean;
  buyerProtection?: boolean;
}

/**
 * Full listing details returned by `getListingDetails` (and `searchListings` when `includeDetails: true`),
 * extending `NormalizedListingSummary` with plain-text description, full photo gallery, technical parameters, and contact flags.
 */
export interface NormalizedListingDetails<TDomain extends string = OlxDomain>
  extends NormalizedListingSummary<TDomain> {
  description: string;
  photos: string[];
  parameters: NormalizedParameter[];
  categoryId?: number | string;
  status?: string;
  validToTime?: string;
  contactOptions?: NormalizedContactOptions;
  partial?: boolean;
  wafError?: Record<string, unknown>;
}

/**
 * Scope describing whether `totalCount` reflects raw upstream totals, an exact
 * post-filter count across all upstream pages, or a filtered count over the fetched window.
 */
export type TotalCountScope = 'upstream' | 'filtered_exact' | 'filtered_window';

/**
 * Per-query status and coverage breakdown emitted for batched `queries[]` searches.
 */
export interface BatchQueryBreakdown {
  query: string;
  status: 'ok' | 'waf_blocked' | 'skipped';
  upstreamTotalCount?: number;
  matchedCount: number;
  returnedCount: number;
}

/**
 * Paginated search result envelope returned by `searchListings` and `getSellerListings`.
 */
export interface NormalizedSearchResult<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domain: TDomain;
  query?: string;
  totalCount: number;
  upstreamTotalCount?: number;
  totalCountScope?: TotalCountScope;
  returnedCount: number;
  offset: number;
  limit: number;
  resolvedCategoryId?: number | string;
  resolvedCityId?: number | string;
  resolvedRegionId?: number | string;
  /** Details of any cross-currency price filter conversion applied to this search. */
  priceFilter?: ConvertedPriceFilter;
  partial?: boolean;
  completedQueries?: string[];
  failedQuery?: string;
  skippedQueries?: string[];
  wafError?: Record<string, unknown>;
  queryBreakdown?: BatchQueryBreakdown[];
  listings: Array<NormalizedListingSummary<TDomain> | NormalizedListingDetails<TDomain>>;
}

/**
 * Ultra-compact listing summary returned by `search_listings_basic` to minimize LLM context token usage.
 */
export interface BasicListingSummary<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domain: TDomain;
  id: string;
  title: string;
  price: string;
  amount: number | null;
  currency: string;
  convertedAmount?: number | null;
  targetCurrency?: string;
  isConverted?: boolean;
  location: string;
  createdAt: string;
  url: string;
}

/**
 * Token-efficient search result envelope returned by `search_listings_basic`.
 */
export interface BasicSearchResult<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domain: TDomain;
  query?: string;
  totalCount: number;
  upstreamTotalCount?: number;
  totalCountScope?: TotalCountScope;
  returnedCount: number;
  partial?: boolean;
  completedQueries?: string[];
  failedQuery?: string;
  skippedQueries?: string[];
  wafError?: Record<string, unknown>;
  queryBreakdown?: BatchQueryBreakdown[];
  listings: BasicListingSummary<TDomain>[];
}

/**
 * Per-country search result summary within a `NormalizedMultiSearchResult`.
 */
export interface DomainSearchSummary<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domain: TDomain;
  countryName: string;
  currency: string;
  totalCount: number;
  upstreamTotalCount?: number;
  totalCountScope?: TotalCountScope;
  returnedCount: number;
  priceFilter?: ConvertedPriceFilter;
  partial?: boolean;
  completedQueries?: string[];
  failedQuery?: string;
  skippedQueries?: string[];
  wafError?: Record<string, unknown>;
  queryBreakdown?: BatchQueryBreakdown[];
  listingIds?: string[];
  listings?: Array<NormalizedListingSummary<TDomain> | NormalizedListingDetails<TDomain>>;
}

/**
 * Diagnostic error record for a marketplace that failed during a multi-region search.
 */
export interface DomainSearchError<TDomain extends string = OlxDomain> {
  domain: TDomain;
  countryName: string;
  code: string;
  message: string;
}

/**
 * Aggregated multi-country search result envelope returned when searching across multiple OLX regions.
 */
export interface NormalizedMultiSearchResult<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domains: TDomain[];
  succeededDomains: TDomain[];
  failedDomains: DomainSearchError<TDomain>[];
  errorsByDomain: Partial<Record<TDomain, DomainSearchError<TDomain>>>;
  query?: string;
  requestedCurrency?: string;
  requestedMinPrice?: number;
  requestedMaxPrice?: number;
  totalCount: number;
  upstreamTotalCount?: number;
  totalCountScope?: TotalCountScope;
  returnedCount: number;
  partial?: boolean;
  completedQueries?: string[];
  failedQuery?: string;
  skippedQueries?: string[];
  wafError?: Record<string, unknown>;
  queryBreakdown?: BatchQueryBreakdown[];
  resultsByDomain: Partial<Record<TDomain, DomainSearchSummary<TDomain>>>;
  listings: Array<NormalizedListingSummary<TDomain> | NormalizedListingDetails<TDomain>>;
}

/**
 * Single observed/favorited listing entry from the user's watchlist.
 */
export interface NormalizedFavoriteItem<TDomain extends string = OlxDomain> {
  adId: string;
  observedAt?: string;
  listing?: NormalizedListingSummary<TDomain>;
}

/**
 * Envelope returned by `listFavorites`.
 */
export interface NormalizedFavoritesResult<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domain: TDomain;
  totalCount: number;
  favorites: NormalizedFavoriteItem<TDomain>[];
}

/**
 * Saved search subscription entry from `/api/v1/users/me/observed-searches`.
 */
export interface NormalizedObservedSearch {
  id: string;
  title?: string;
  queryParams?: Record<string, unknown> | string;
  createdAt?: string;
  frequency?: string;
}

/**
 * Summary of a direct message conversation thread.
 */
export interface NormalizedThreadSummary {
  id: string;
  listingId?: string;
  interlocutorId?: string;
  interlocutorName?: string;
  unreadCount: number;
  totalCount?: number;
  createdAt?: string;
  updatedAt?: string;
  isFavourite?: boolean;
  lastMessagePreview?: string;
}

/**
 * Single direct message within a conversation thread.
 */
export interface NormalizedMessage {
  id: string;
  threadId: string;
  sender: 'me' | 'interlocutor' | 'system';
  text: string;
  createdAt: string;
  isRead: boolean;
  attachments: Array<{
    name?: string;
    url: string;
  }>;
}

/**
 * Chronological message list for a conversation thread returned by `readThread`.
 */
export interface NormalizedThreadMessagesResult<TDomain extends string = OlxDomain> {
  platform: OlxPlatform;
  domain: TDomain;
  threadId: string;
  messages: NormalizedMessage[];
}
