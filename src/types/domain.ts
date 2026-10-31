/**
 * @fileoverview Normalized domain models returned by `olx-mcp-light` adapters and services.
 *
 * These platform-agnostic interfaces unify the disparate backend schemas of
 * European/Central Asian OLX (`AtlasV1Adapter`) and Asian OLX (`PanameraAdapter`)
 * into a clean, consistent contract tailored for LLM tool consumption.
 */

import type { OlxDomain } from '../config/domains.js';

/**
 * Supported listing sort orders across OLX marketplaces.
 */
export const SORT_OPTIONS = ['newest', 'relevance', 'price_asc', 'price_desc'] as const;
export type SortOption = (typeof SORT_OPTIONS)[number];

/**
 * Standardized physical item condition values.
 */
export const ITEM_CONDITIONS = ['new', 'used', 'damaged'] as const;
export type ItemCondition = (typeof ITEM_CONDITIONS)[number];

/**
 * Seller account classification filters.
 */
export const SELLER_TYPES = ['private', 'business'] as const;
export type SellerType = (typeof SELLER_TYPES)[number];

/**
 * Input parameters for `searchListings` across all marketplace adapters.
 */
export interface SearchListingsParams {
  /** Free-text search keywords (e.g. `"thinkpad t480"`, `"hdd 4tb"`). */
  query?: string;
  /** Target OLX marketplace domain (defaults to `'olx.pl'`). */
  domain?: OlxDomain;
  /** Minimum price filter (in the marketplace's local currency, or in `currency` when specified). */
  minPrice?: number;
  /** Maximum price filter (in the marketplace's local currency, or in `currency` when specified). */
  maxPrice?: number;
  /**
   * Optional ISO 4217 currency code (e.g. `'PLN'`, `'EUR'`) in which `minPrice` and `maxPrice`
   * are specified. Applied directly when the marketplace uses the same currency, or converted
   * and rounded up (`Math.ceil`) to the marketplace's local currency otherwise.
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
  condition?: ItemCondition;
  /** Seller type filter (`'private'` or `'business'`). */
  sellerType?: SellerType;
  /** When `true`, strips paid/promoted/sponsored slots so only organic listings are returned. */
  excludePromoted?: boolean;
  /** When `true`, requires every whitespace-delimited query token to appear in the listing title. */
  titleOnly?: boolean;
}

/**
 * Input parameters for searching across multiple OLX countries/regions in a single request.
 */
export interface MultiRegionSearchParams extends Omit<SearchListingsParams, 'domain'> {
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
  defaultDomain?: OlxDomain;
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
  /** Effective minimum price sent to the target marketplace in `targetCurrency`. */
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
export interface NormalizedListingSummary {
  id: string;
  title: string;
  url: string;
  domain: OlxDomain;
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
  condition?: string;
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
}

/**
 * Full listing details returned by `getListingDetails` (and `searchListings` when `includeDetails: true`),
 * extending `NormalizedListingSummary` with plain-text description, full photo gallery, technical parameters, and contact flags.
 */
export interface NormalizedListingDetails extends NormalizedListingSummary {
  description: string;
  photos: string[];
  parameters: NormalizedParameter[];
  categoryId?: number | string;
  status?: string;
  validToTime?: string;
  contactOptions?: NormalizedContactOptions;
}

/**
 * Paginated search result envelope returned by `searchListings` and `getSellerListings`.
 */
export interface NormalizedSearchResult {
  domain: OlxDomain;
  query?: string;
  totalCount: number;
  returnedCount: number;
  offset: number;
  limit: number;
  resolvedCategoryId?: number | string;
  resolvedCityId?: number | string;
  resolvedRegionId?: number | string;
  /** Details of any cross-currency price filter conversion applied to this search. */
  priceFilter?: ConvertedPriceFilter;
  listings: Array<NormalizedListingSummary | NormalizedListingDetails>;
}

/**
 * Ultra-compact listing summary returned by `search_listings_basic` to minimize LLM context token usage.
 */
export interface BasicListingSummary {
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
export interface BasicSearchResult {
  domain: OlxDomain;
  query?: string;
  totalCount: number;
  returnedCount: number;
  listings: BasicListingSummary[];
}

/**
 * Per-country search result summary within a `NormalizedMultiSearchResult`.
 */
export interface DomainSearchSummary {
  domain: OlxDomain;
  countryName: string;
  currency: string;
  totalCount: number;
  returnedCount: number;
  priceFilter?: ConvertedPriceFilter;
  listings: Array<NormalizedListingSummary | NormalizedListingDetails>;
}

/**
 * Diagnostic error record for a marketplace that failed during a multi-region search.
 */
export interface DomainSearchError {
  domain: OlxDomain;
  countryName: string;
  code: string;
  message: string;
}

/**
 * Aggregated multi-country search result envelope returned when searching across multiple OLX regions.
 */
export interface NormalizedMultiSearchResult {
  domains: OlxDomain[];
  succeededDomains: OlxDomain[];
  failedDomains: DomainSearchError[];
  errorsByDomain: Partial<Record<OlxDomain, DomainSearchError>>;
  query?: string;
  requestedCurrency?: string;
  requestedMinPrice?: number;
  requestedMaxPrice?: number;
  totalCount: number;
  returnedCount: number;
  resultsByDomain: Partial<Record<OlxDomain, DomainSearchSummary>>;
  listings: Array<NormalizedListingSummary | NormalizedListingDetails>;
}

/**
 * Single observed/favorited listing entry from the user's watchlist.
 */
export interface NormalizedFavoriteItem {
  adId: string;
  observedAt?: string;
  listing?: NormalizedListingSummary;
}

/**
 * Envelope returned by `listFavorites`.
 */
export interface NormalizedFavoritesResult {
  domain: OlxDomain;
  totalCount: number;
  favorites: NormalizedFavoriteItem[];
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
export interface NormalizedThreadMessagesResult {
  domain: OlxDomain;
  threadId: string;
  messages: NormalizedMessage[];
}
