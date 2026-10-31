import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../../src/adapters/base.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { FavoritesService } from '../../src/features/favorites.js';
import { MessagingService } from '../../src/features/messaging.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';

describe('Feature Services (FavoritesService & MessagingService)', () => {
  let tempAuthPath: string;
  let authStorage: AuthStorage;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let httpClient: OlxHttpClient;
  let authManager: AuthManager;
  let adapterRegistry: AdapterRegistry;
  let favoritesService: FavoritesService;
  let messagingService: MessagingService;

  const validToken = 'test-bearer-access-token-12345';

  beforeEach(async () => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `olx-features-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    authStorage = new AuthStorage(tempAuthPath);
    await authStorage.saveTokens({
      domain: 'olx.pl',
      accessToken: validToken,
      refreshToken: 'test-refresh-token',
      tokenType: 'Bearer',
      expiresAt: Date.now() + 3600_000,
      obtainedAt: Date.now(),
    });

    mockRequester = vi.fn<HttpRequester>();
    httpClient = new OlxHttpClient({
      requester: mockRequester,
      baseRetryDelayMs: 0,
    });
    authManager = new AuthManager(httpClient, authStorage);
    adapterRegistry = new AdapterRegistry(httpClient);
    favoritesService = new FavoritesService(httpClient, authManager, adapterRegistry);
    messagingService = new MessagingService(httpClient, authManager);
  });

  afterEach(async () => {
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore
    }
  });

  describe('FavoritesService', () => {
    describe('listFavorites', () => {
      it('calls /api/v1/users/me/observed-offers with Bearer token and returns normalized favorites', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                ad_id: '104829102',
                created_at: '2026-10-28T10:00:00Z',
                offer: {
                  id: 104829102,
                  title: 'ThinkPad T14 Gen 2',
                  url: 'https://www.olx.pl/d/oferta/thinkpad-t14-gen-2-ID104829102.html',
                  params: [
                    {
                      key: 'price',
                      name: 'Cena',
                      type: 'price',
                      value: { value: 2500, currency: 'PLN', label: '2 500 zł' },
                    },
                  ],
                },
              },
            ],
            metadata: { total_elements: 1 },
          }),
        });

        const result = await favoritesService.listFavorites('olx.pl', 10, 0);

        expect(result.domain).toBe('olx.pl');
        expect(result.totalCount).toBe(1);
        expect(result.favorites.length).toBe(1);
        expect(result.favorites[0]!.adId).toBe('104829102');
        expect(result.favorites[0]!.listing?.title).toBe('ThinkPad T14 Gen 2');
        expect(result.favorites[0]!.listing?.price.amount).toBe(2500);

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.pl/api/v1/users/me/observed-offers');
        expect(callArgs.method).toBe('GET');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
        const searchParams = callArgs.searchParams as Record<string, unknown>;
        expect(searchParams.limit).toBe(10);
        expect(searchParams.offset).toBe(0);
      });

      it('normalizes direct AtlasOffer objects when observed-offers returns unwrapped offer entries', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify([
            {
              id: 555666,
              title: 'Direct Offer Entry',
              url: 'https://www.olx.pl/d/oferta/direct-ID555666.html',
              params: [],
            },
          ]),
        });

        const result = await favoritesService.listFavorites('olx.pl');
        expect(result.totalCount).toBe(1);
        expect(result.favorites[0]!.adId).toBe('555666');
        expect(result.favorites[0]!.listing?.title).toBe('Direct Offer Entry');
      });
    });

    describe('addFavorite', () => {
      it('posts offer ID to /api/v1/users/me/observed-offers with Bearer token', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: { success: true } }),
        });

        const result = await favoritesService.addFavorite('88776655', 'olx.pl');

        expect(result).toEqual({
          domain: 'olx.pl',
          listingId: '88776655',
          added: true,
        });

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.pl/api/v1/users/me/observed-offers');
        expect(callArgs.method).toBe('POST');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
        expect(callArgs.body).toBe(JSON.stringify({ ad_id: 88776655 }));
      });

      it('automatically detects domain from listing URL (e.g. olx.ro) and routes request accordingly', async () => {
        await authStorage.saveTokens({
          domain: 'olx.ro',
          accessToken: 'ro-test-token-777',
          refreshToken: 'ro-refresh-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          obtainedAt: Date.now(),
        });

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: { success: true } }),
        });

        const result = await favoritesService.addFavorite(
          'https://www.olx.ro/d/oferta/laptop-asus-rog-iid-88776655.html'
        );

        expect(result).toEqual({
          domain: 'olx.ro',
          listingId: '88776655',
          added: true,
        });

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.ro/api/v1/users/me/observed-offers');
        expect(callArgs.method).toBe('POST');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer ro-test-token-777');
        expect(callArgs.body).toBe(JSON.stringify({ ad_id: 88776655 }));
      });
    });

    describe('removeFavorite', () => {
      it('sends DELETE request to /api/v1/users/me/observed-offers/{id} with Bearer token', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 204,
          headers: {},
          body: '',
        });

        const result = await favoritesService.removeFavorite('88776655', 'olx.pl');

        expect(result).toEqual({
          domain: 'olx.pl',
          listingId: '88776655',
          removed: true,
        });

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe(
          'https://www.olx.pl/api/v1/users/me/observed-offers/88776655'
        );
        expect(callArgs.method).toBe('DELETE');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
      });

      it('automatically detects domain from listing URL (e.g. olx.ua) and routes DELETE request accordingly', async () => {
        await authStorage.saveTokens({
          domain: 'olx.ua',
          accessToken: 'ua-test-token-666',
          refreshToken: 'ua-refresh-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          obtainedAt: Date.now(),
        });

        mockRequester.mockResolvedValueOnce({
          statusCode: 204,
          headers: {},
          body: '',
        });

        const result = await favoritesService.removeFavorite(
          'https://www.olx.ua/d/uk/oferta/iphone-15-iid-99887766.html'
        );

        expect(result).toEqual({
          domain: 'olx.ua',
          listingId: '99887766',
          removed: true,
        });

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe(
          'https://www.olx.ua/api/v1/users/me/observed-offers/99887766'
        );
        expect(callArgs.method).toBe('DELETE');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer ua-test-token-666');
      });
    });

    describe('listObservedSearches', () => {
      it('calls /api/v1/users/me/observed-searches with Bearer token and returns normalized observed searches', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 101,
                title: 'ThinkPad w Warszawie',
                query: 'search%5Bfilter_float_price%3Ato%5D=1500&search%5Bcity_id%5D=17871',
                created_at: '2026-10-25T10:00:00Z',
                frequency: 'daily',
              },
              {
                id: '102',
                title: 'MacBook Air M2',
                query: 'category_id=99',
                created_at: '2026-10-26T12:00:00Z',
                frequency: 'instant',
              },
            ],
          }),
        });

        const result = await favoritesService.listObservedSearches('olx.pl');

        expect(result.domain).toBe('olx.pl');
        expect(result.searches).toHaveLength(2);
        expect(result.searches[0]).toEqual({
          id: '101',
          title: 'ThinkPad w Warszawie',
          queryParams:
            'search%5Bfilter_float_price%3Ato%5D=1500&search%5Bcity_id%5D=17871',
          createdAt: '2026-10-25T10:00:00Z',
          frequency: 'daily',
        });
        expect(result.searches[1]?.id).toBe('102');
        expect(result.searches[1]?.frequency).toBe('instant');

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.pl/api/v1/users/me/observed-searches');
        expect(callArgs.method).toBe('GET');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
      });

      it('handles observed searches returned as a raw array instead of wrapped data', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify([
            {
              id: 201,
              title: 'RTX 4090',
              query: 'query=rtx+4090',
              created_at: '2026-10-27T08:00:00Z',
            },
          ]),
        });

        const result = await favoritesService.listObservedSearches('olx.pl');
        expect(result.searches).toHaveLength(1);
        expect(result.searches[0]?.id).toBe('201');
        expect(result.searches[0]?.title).toBe('RTX 4090');
        expect(result.searches[0]?.queryParams).toBe('query=rtx+4090');
      });

      it('returns empty array when response has no items', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [] }),
        });

        const result = await favoritesService.listObservedSearches('olx.pl');
        expect(result.searches).toEqual([]);
      });
    });
  });

  describe('MessagingService', () => {
    describe('listThreads', () => {
      it('calls /api/partner/threads verifying Version: 2.0 and Authorization: Bearer ...', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 'thread-999',
                advert_id: '12345678',
                interlocutor: {
                  id: 'buyer-1',
                  name: 'Piotr',
                },
                unread_count: 2,
                total_count: 5,
                created_at: '2026-10-28T15:00:00Z',
                last_message: {
                  id: 'msg-1',
                  text: 'Dzień dobry, czy oferta jest aktualna?',
                  created_at: '2026-10-28T15:30:00Z',
                },
              },
            ],
            metadata: { total_elements: 1 },
          }),
        });

        const result = await messagingService.listThreads('olx.pl', 20, 0);

        expect(result.domain).toBe('olx.pl');
        expect(result.totalCount).toBe(1);
        expect(result.threads.length).toBe(1);
        expect(result.threads[0]!.id).toBe('thread-999');
        expect(result.threads[0]!.interlocutorName).toBe('Piotr');
        expect(result.threads[0]!.unreadCount).toBe(2);
        expect(result.threads[0]!.lastMessagePreview).toBe(
          'Dzień dobry, czy oferta jest aktualna?'
        );

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.pl/api/partner/threads');
        expect(callArgs.method).toBe('GET');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
        expect(headers.Version).toBe('2.0');
        const searchParams = callArgs.searchParams as Record<string, unknown>;
        expect(searchParams.limit).toBe(20);
        expect(searchParams.offset).toBe(0);
      });
    });

    describe('readThread', () => {
      it('calls /api/partner/threads/{id}/messages verifying Version: 2.0 and Authorization headers', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 'msg-101',
                thread_id: 'thread-999',
                type: 'interlocutor',
                text: 'Czy cena podlega negocjacji?',
                created_at: '2026-10-28T16:00:00Z',
                is_read: true,
                attachments: [],
              },
              {
                id: 'msg-102',
                thread_id: 'thread-999',
                type: 'my',
                text: 'Mogę opuścić 50 zł przy odbiorze osobistym.',
                created_at: '2026-10-28T16:05:00Z',
                is_read: true,
                attachments: [],
              },
              {
                id: 'msg-103',
                type: 'system',
                text: 'Przesyłka została nadana.',
                created_at: '2026-10-28T16:10:00Z',
                is_read: true,
              },
            ],
          }),
        });

        const result = await messagingService.readThread('thread-999', 'olx.pl', 50, 0);

        expect(result.domain).toBe('olx.pl');
        expect(result.threadId).toBe('thread-999');
        expect(result.messages.length).toBe(3);

        expect(result.messages[0]!.sender).toBe('interlocutor');
        expect(result.messages[0]!.text).toBe('Czy cena podlega negocjacji?');

        expect(result.messages[1]!.sender).toBe('me');
        expect(result.messages[1]!.text).toBe('Mogę opuścić 50 zł przy odbiorze osobistym.');

        expect(result.messages[2]!.sender).toBe('system');
        expect(result.messages[2]!.threadId).toBe('thread-999');

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.pl/api/partner/threads/thread-999/messages');
        expect(callArgs.method).toBe('GET');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
        expect(headers.Version).toBe('2.0');
        const searchParams = callArgs.searchParams as Record<string, unknown>;
        expect(searchParams.limit).toBe(50);
        expect(searchParams.offset).toBe(0);
      });
    });

    describe('sendMessage', () => {
      it('sends message via POST to /api/partner/threads/{id}/messages with Version: 2.0 and Bearer auth', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'new-msg-202',
              thread_id: 'thread-999',
              type: 'my',
              text: 'Zgadzam się na warunki.',
              created_at: '2026-10-28T17:00:00Z',
              is_read: false,
            },
          }),
        });

        const sent = await messagingService.sendMessage(
          'thread-999',
          'Zgadzam się na warunki.',
          'olx.pl'
        );

        expect(sent.id).toBe('new-msg-202');
        expect(sent.threadId).toBe('thread-999');
        expect(sent.sender).toBe('me');
        expect(sent.text).toBe('Zgadzam się na warunki.');

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe('https://www.olx.pl/api/partner/threads/thread-999/messages');
        expect(callArgs.method).toBe('POST');
        const headers = callArgs.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${validToken}`);
        expect(headers.Version).toBe('2.0');
        expect(callArgs.body).toBe(
          JSON.stringify({ text: 'Zgadzam się na warunki.', attachments: [] })
        );
      });

      it('throws an error if message text is empty or whitespace', async () => {
        await expect(messagingService.sendMessage('thread-999', '   ', 'olx.pl')).rejects.toThrow(
          /Message text cannot be empty/
        );
        expect(mockRequester).not.toHaveBeenCalled();
      });
    });
  });
});
