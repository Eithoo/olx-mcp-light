/**
 * @fileoverview Raw wire-format JSON types returned by OLX internal REST APIs.
 *
 * Covers three distinct API families:
 * 1. **Atlas v1 Public & User APIs** (`/api/v1/offers/`, `/api/v1/friendly-links/`, `/api/v1/users/me/`)
 * 2. **OLX Partner Messaging API v2.0** (`/api/partner/threads`)
 * 3. **Panamera Relevance & Item APIs** (`/api/relevance/v4/search`, `/api/v2/items`)
 */

// ============================================================================
// 1. Atlas v1 REST API Wire Types (Europe & Central Asia)
// ============================================================================

/**
 * Value payload inside an `AtlasParam` entry.
 */
export interface AtlasParamValue {
  value?: number | string | null;
  type?: string;
  arranged?: boolean;
  budget?: boolean;
  currency?: string;
  negotiable?: boolean;
  converted_value?: number | null;
  previous_value?: number | null;
  key?: string;
  label?: string;
}

/**
 * Technical parameter or price descriptor attached to an `AtlasOffer`.
 */
export interface AtlasParam {
  key: string;
  name: string;
  type: string;
  value: AtlasParamValue;
}

/**
 * Photo template entry returned by the OLX Apollo CDN (`{width}x{height}`).
 */
export interface AtlasPhoto {
  id?: number;
  filename?: string;
  rotation?: number;
  width?: number;
  height?: number;
  link: string;
}

/**
 * Hierarchical administrative location attached to an `AtlasOffer`.
 */
export interface AtlasLocation {
  city?: {
    id: number;
    name: string;
    normalized_name?: string;
  };
  region?: {
    id: number;
    name: string;
    normalized_name?: string;
  };
  district?: {
    id: number;
    name: string;
  };
}

/**
 * Geolocation coordinates and map viewport metadata.
 */
export interface AtlasMap {
  zoom?: number;
  lat?: number;
  lon?: number;
  radius?: number;
  show_detailed?: boolean;
}

/**
 * Seller profile object embedded in an `AtlasOffer`.
 */
export interface AtlasUser {
  id: number | string;
  name?: string;
  other_ads_enabled?: boolean;
  social_network_account_type?: string | null;
  photo?: string | null;
  logo?: string | null;
  created?: string;
  last_seen?: string;
  is_online?: boolean;
  company_name?: string;
  uuid?: string;
}

/**
 * Contact channel capabilities enabled for an `AtlasOffer`.
 */
export interface AtlasContact {
  name?: string;
  phone?: boolean;
  chat?: boolean;
  negotiation?: boolean;
  courier?: boolean;
}

/**
 * OLX Delivery ("Przesyłka OLX" / Rock integration) metadata.
 */
export interface AtlasDelivery {
  rock?: {
    offer_id?: string | null;
    active?: boolean;
    mode?: string;
  };
}

/**
 * Paid promotion flags for an `AtlasOffer`.
 */
export interface AtlasPromotion {
  highlighted?: boolean;
  urgent?: boolean;
  top_ad?: boolean;
  options?: string[];
  b2c_ad_page?: boolean;
  premium_ad_page?: boolean;
}

/**
 * Primary offer entity returned by `/api/v1/offers/` and `/api/v1/offers/{id}`.
 */
export interface AtlasOffer {
  id: number | string;
  url: string;
  title: string;
  last_refresh_time?: string;
  created_time?: string;
  valid_to_time?: string;
  pushup_time?: string | null;
  description?: string;
  promotion?: AtlasPromotion;
  params?: AtlasParam[];
  key_params?: string[];
  business?: boolean;
  user?: AtlasUser;
  contact?: AtlasContact;
  status?: string;
  location?: AtlasLocation;
  photos?: AtlasPhoto[];
  delivery?: AtlasDelivery;
  map?: AtlasMap;
  category?: {
    id: number;
    type?: string;
  };
}

/**
 * Envelope returned by `GET /api/v1/offers/`.
 */
export interface AtlasOfferSearchResponse {
  data: AtlasOffer[];
  metadata?: {
    total_elements?: number;
    visible_total_count?: number;
    /** Zero-based indices in `data[]` that correspond to injected sponsored ad slots. */
    promoted?: number[];
  };
  links?: {
    self?: { href: string };
    next?: { href: string };
    first?: { href: string };
  };
}

/**
 * Envelope returned by `GET /api/v1/offers/{offer_id}`.
 */
export interface AtlasSingleOfferResponse {
  data?: AtlasOffer;
}

/**
 * Response from `GET /api/v1/friendly-links/query-params/{slug}/` used to resolve
 * human-readable city names and category slugs into numeric IDs.
 */
export interface AtlasFriendlyLinkResponse {
  data?: {
    category_id?: number;
    region_id?: number;
    city_id?: number;
    district_id?: number;
  };
  metadata?: {
    names?: {
      location?: {
        city?: { id: number; name: string; normalized_name?: string };
        region?: { id: number; name: string; normalized_name?: string };
      };
    };
  };
}

/**
 * Response from `GET /api/v1/offers/metadata/search-categories/`.
 */
export interface AtlasSearchCategoriesResponse {
  data?: {
    total_count?: number;
    categories?: Array<{
      id: number;
      count: number;
    }>;
  };
}

/**
 * Response from `GET /api/v1/offers/metadata/breadcrumbs/`.
 */
export interface AtlasBreadcrumbsResponse {
  data?: {
    breadcrumbs?: Array<{
      label: string;
      href: string;
      categoryId?: number;
    }>;
  };
}

/**
 * Observed offer wrapper returned by `GET /api/v1/users/me/observed-offers`.
 */
export interface AtlasObservedOfferEntry {
  ad_id?: number | string;
  id?: number | string;
  created_at?: string;
  offer?: AtlasOffer;
}

/**
 * Flexible response union for `GET /api/v1/users/me/observed-offers`.
 */
export type AtlasObservedOffersResponse =
  | AtlasObservedOfferEntry[]
  | {
      data?: Array<AtlasObservedOfferEntry | AtlasOffer>;
      metadata?: {
        total_elements?: number;
      };
    };

/**
 * Saved search entry returned by `GET /api/v1/users/me/observed-searches`.
 */
export interface AtlasObservedSearchEntry {
  id: number | string;
  title?: string;
  query?: Record<string, unknown> | string;
  created_at?: string;
  frequency?: string;
}

/**
 * Flexible response union for `GET /api/v1/users/me/observed-searches`.
 */
export type AtlasObservedSearchesResponse =
  | AtlasObservedSearchEntry[]
  | {
      data?: AtlasObservedSearchEntry[];
    };

// ============================================================================
// 2. OLX Partner Messaging API v2.0 Wire Types (`/api/partner/threads`)
// ============================================================================

/**
 * Chat thread summary returned by `GET /api/partner/threads`.
 */
export interface PartnerThread {
  id: number | string;
  advert_id?: number | string;
  interlocutor_id?: number | string;
  interlocutor?: {
    id?: number | string;
    name?: string;
    avatar?: string;
  };
  total_count?: number;
  unread_count?: number;
  created_at?: string;
  updated_at?: string;
  is_favourite?: boolean;
  last_message?: {
    id?: number | string;
    text?: string;
    created_at?: string;
    type?: string;
  };
}

/**
 * Paginated thread list response from `GET /api/partner/threads`.
 */
export interface PartnerThreadsResponse {
  data: PartnerThread[];
  metadata?: {
    total_elements?: number;
  };
}

/**
 * Chat message entry returned by `GET / POST /api/partner/threads/{id}/messages`.
 */
export interface PartnerMessage {
  id: number | string;
  thread_id?: number | string;
  created_at: string;
  type?: 'sent' | 'received' | 'my' | 'interlocutor' | 'system' | string;
  text: string;
  is_read?: boolean;
  attachments?: Array<{
    name?: string;
    url: string;
  }>;
  cvs?: unknown[];
}

/**
 * Envelope returned by `GET /api/partner/threads/{id}/messages`.
 */
export interface PartnerMessagesResponse {
  data: PartnerMessage[];
}

// ============================================================================
// 3. Panamera REST API Wire Types (India `olx.in` & Indonesia `olx.co.id`)
// ============================================================================

/**
 * Price structure in Panamera item payloads.
 */
export interface PanameraPrice {
  value?: {
    raw?: number;
    currency?: {
      iso_4217?: string;
      pre?: string;
    };
    display?: string;
  };
  key_name?: string;
}

/**
 * Image descriptor in Panamera item payloads.
 */
export interface PanameraImage {
  id?: string;
  url?: string;
  full?: {
    url?: string;
    width?: number;
    height?: number;
  };
  big?: {
    url?: string;
  };
  medium?: {
    url?: string;
  };
}

/**
 * Resolved administrative hierarchy for Panamera items.
 */
export interface PanameraLocationResolved {
  COUNTRY_level_name?: string;
  ADMIN_LEVEL_1_name?: string;
  ADMIN_LEVEL_3_name?: string;
  SUBLOCALITY_LEVEL_1_name?: string;
}

/**
 * Technical attribute entry on a Panamera item.
 */
export interface PanameraParameter {
  type?: string;
  name?: string;
  key?: string;
  value?: string;
  value_name?: string;
  formatted_value?: string;
}

/**
 * Listing entity returned by Panamera endpoints (`/api/relevance/v4/search`, `/api/v2/items`).
 */
export interface PanameraItem {
  id: string | number;
  title: string;
  description?: string;
  created_at?: string;
  created_at_first?: string;
  valid_to?: string;
  status?: {
    status?: string;
  };
  price?: PanameraPrice;
  images?: PanameraImage[];
  locations_resolved?: PanameraLocationResolved;
  locations?: Array<{
    lat?: number;
    lon?: number;
  }>;
  parameters?: PanameraParameter[];
  user_id?: string | number;
  user_type?: string;
  category_id?: string | number;
  package_id?: string | number | null;
}

/**
 * Envelope returned by Panamera search and item lookup endpoints.
 */
export interface PanameraSearchResponse {
  data?: PanameraItem[];
  metadata?: {
    total_ads?: number;
    total_suggested_ads?: number;
  };
}
