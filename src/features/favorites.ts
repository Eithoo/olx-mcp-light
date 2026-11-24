/**
 * @fileoverview Authenticated Favorites / Observed Listings service for OLX marketplaces.
 *
 * Interacts with:
 * - `GET /api/v1/users/me/observed-offers` (list watchlist)
 * - `POST /api/v1/users/me/observed-offers` (add offer to watchlist)
 * - `DELETE /api/v1/users/me/observed-offers/{offerId}` (remove offer from watchlist)
 * - `GET /api/v1/users/me/observed-searches` (list saved search subscriptions)
 */

import type { AdapterRegistry } from '../adapters/base.js';
import type { AuthManager } from '../auth/manager.js';
import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import type { OlxHttpClient } from '../http/client.js';
import type {
  AtlasObservedOfferEntry,
  AtlasObservedOffersResponse,
  AtlasObservedSearchesResponse,
  AtlasOffer,
} from '../types/api.js';
import type {
  NormalizedFavoriteItem,
  NormalizedFavoritesResult,
  NormalizedObservedSearch,
} from '../types/domain.js';
import { extractDomainFromUrl } from '../utils/formatters.js';

/**
 * Service managing the authenticated user's observed listings (favorites) and saved searches.
 */
export class FavoritesService {
  private readonly httpClient: OlxHttpClient;
  private readonly authManager: AuthManager;
  private readonly adapterRegistry: AdapterRegistry;

  constructor(
    httpClient: OlxHttpClient,
    authManager: AuthManager,
    adapterRegistry: AdapterRegistry
  ) {
    this.httpClient = httpClient;
    this.authManager = authManager;
    this.adapterRegistry = adapterRegistry;
  }

  /**
   * Lists the authenticated user's observed/favorited listings on `domain`.
   */
  public async listFavorites(
    domain: OlxDomain = DEFAULT_DOMAIN,
    limit = 20,
    offset = 0
  ): Promise<NormalizedFavoritesResult> {
    const config = getDomainConfig(domain);
    const atlasAdapter = this.adapterRegistry.getAtlasAdapter();

    const rawResponse = await this.authManager.withAuth(domain, (accessToken) =>
      this.httpClient.requestJson<AtlasObservedOffersResponse>({
        url: `${config.baseUrl}/api/v1/users/me/observed-offers`,
        method: 'GET',
        domain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        searchParams: {
          limit: Math.min(Math.max(limit, 1), 50),
          offset: Math.max(offset, 0),
        },
      })
    );

    const rawList = Array.isArray(rawResponse)
      ? rawResponse
      : Array.isArray(rawResponse.data)
        ? rawResponse.data
        : [];

    const favorites: NormalizedFavoriteItem[] = rawList.map((entry) => {
      if ('title' in entry && 'url' in entry) {
        const offer = entry as AtlasOffer;
        return {
          adId: String(offer.id),
          listing: atlasAdapter.normalizeOfferSummary(offer, domain),
        };
      }

      const observed = entry as AtlasObservedOfferEntry;
      const adId = String(observed.ad_id ?? observed.id ?? '');
      return {
        adId,
        observedAt: observed.created_at,
        listing: observed.offer
          ? atlasAdapter.normalizeOfferSummary(observed.offer, domain)
          : undefined,
      };
    });

    const totalCount =
      !Array.isArray(rawResponse) && rawResponse.metadata?.total_elements !== undefined
        ? rawResponse.metadata.total_elements
        : favorites.length;

    return {
      platform: 'olx',
      domain,
      totalCount,
      favorites,
    };
  }

  /**
   * Adds a listing (by numeric ID or full listing URL) to the authenticated user's favorites watchlist.
   */
  public async addFavorite(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<{ domain: OlxDomain; listingId: string; added: boolean }> {
    const effectiveDomain = extractDomainFromUrl(listingIdOrUrl) ?? domain;
    const config = getDomainConfig(effectiveDomain);
    const adapter = this.adapterRegistry.getAdapter(effectiveDomain);
    const offerId = await adapter.resolveOfferId(listingIdOrUrl, effectiveDomain);
    const numericId = Number(offerId);

    await this.authManager.withAuth(effectiveDomain, (accessToken) =>
      this.httpClient.requestJson<unknown>({
        url: `${config.baseUrl}/api/v1/users/me/observed-offers`,
        method: 'POST',
        domain: effectiveDomain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        json: {
          ad_id: Number.isNaN(numericId) ? offerId : numericId,
        },
      })
    );

    return {
      domain: effectiveDomain,
      listingId: offerId,
      added: true,
    };
  }

  /**
   * Removes a listing (by numeric ID or full listing URL) from the authenticated user's favorites watchlist.
   */
  public async removeFavorite(
    listingIdOrUrl: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<{ domain: OlxDomain; listingId: string; removed: boolean }> {
    const effectiveDomain = extractDomainFromUrl(listingIdOrUrl) ?? domain;
    const config = getDomainConfig(effectiveDomain);
    const adapter = this.adapterRegistry.getAdapter(effectiveDomain);
    const offerId = await adapter.resolveOfferId(listingIdOrUrl, effectiveDomain);

    await this.authManager.withAuth(effectiveDomain, (accessToken) =>
      this.httpClient.requestText({
        url: `${config.baseUrl}/api/v1/users/me/observed-offers/${encodeURIComponent(offerId)}`,
        method: 'DELETE',
        domain: effectiveDomain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    );

    return {
      domain: effectiveDomain,
      listingId: offerId,
      removed: true,
    };
  }

  /**
   * Lists the authenticated user's saved search subscriptions (`/api/v1/users/me/observed-searches`).
   */
  public async listObservedSearches(
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<{ domain: OlxDomain; searches: NormalizedObservedSearch[] }> {
    const config = getDomainConfig(domain);

    const rawResponse = await this.authManager.withAuth(domain, (accessToken) =>
      this.httpClient.requestJson<AtlasObservedSearchesResponse>({
        url: `${config.baseUrl}/api/v1/users/me/observed-searches`,
        method: 'GET',
        domain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    );

    const list = Array.isArray(rawResponse)
      ? rawResponse
      : Array.isArray(rawResponse.data)
        ? rawResponse.data
        : [];

    return {
      domain,
      searches: list.map((item) => ({
        id: String(item.id),
        title: item.title,
        queryParams: item.query,
        createdAt: item.created_at,
        frequency: item.frequency,
      })),
    };
  }
}
