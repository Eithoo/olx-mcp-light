import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../../src/adapters/base.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { FavoritesService } from '../../src/features/favorites.js';
import { MessagingService } from '../../src/features/messaging.js';
import { OlxHttpClient, type HttpRequester } from '../../src/http/client.js';
import { OlxApiError, OlxAuthError, OlxError } from '../../src/http/errors.js';
import { registerMessagingTools } from '../../src/tools/messaging.tools.js';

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

      it('omits interlocutorId when flat interlocutor_id equals the authenticated user from /api/partner/users/me and caches user lookup', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: '25475179205',
                  advert_id: '1113674870',
                  interlocutor_id: '32552629',
                  unread_count: 0,
                  total_count: 1,
                },
                {
                  id: '25475179206',
                  advert_id: '1113674999',
                  interlocutor_id: '27155909',
                  unread_count: 1,
                  total_count: 2,
                },
              ],
              metadata: { total_elements: 2 },
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 32552629, name: 'Buyer Self' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: '25475179205',
                  advert_id: '1113674870',
                  interlocutor_id: '32552629',
                  unread_count: 0,
                },
              ],
              metadata: { total_elements: 1 },
            }),
          });

        const first = await messagingService.listThreads('olx.pl', 20, 0);
        expect(first.threads[0]!.interlocutorId).toBeUndefined();
        expect(first.threads[0]!.interlocutorName).toBeUndefined();
        expect(first.threads[0]!.listingId).toBe('1113674870');
        expect(first.threads[1]!.interlocutorId).toBe('27155909');

        const second = await messagingService.listThreads('olx.pl', 20, 0);
        expect(second.threads[0]!.interlocutorId).toBeUndefined();
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[1]![0].url).toBe('https://www.olx.pl/api/partner/users/me');
      });

      it('resolves currentUserId synchronously from numeric JWT user_id claim without calling /api/partner/users/me', async () => {
        const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
        const payload = Buffer.from(
          JSON.stringify({ sub: 'cognito-uuid-123', user_id: 32552629 })
        ).toString('base64url');
        const jwtWithUserId = `${header}.${payload}.sig`;
        await authStorage.saveTokens({
          domain: 'olx.pl',
          accessToken: jwtWithUserId,
          refreshToken: 'test-refresh-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          obtainedAt: Date.now(),
        });

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: '25475179205',
                advert_id: '1113674870',
                interlocutor_id: 32552629,
                unread_count: 0,
              },
            ],
            metadata: { total_elements: 1 },
          }),
        });

        const result = await messagingService.listThreads('olx.pl');
        expect(result.threads[0]!.interlocutorId).toBeUndefined();
        expect(mockRequester).toHaveBeenCalledTimes(1);
      });

      it('degrades gracefully when /api/partner/users/me returns 403 or 500, and avoids stringifying null IDs', async () => {
        // 500 transient error: not cached as unavailable, so next listThreads retries /users/me
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 't-nulls',
                  advert_id: null,
                  interlocutor_id: '32552629',
                  unread_count: 0,
                },
              ],
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'Upstream error' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 't-nulls',
                  advert_id: null,
                  interlocutor_id: null,
                  interlocutor: { id: null, name: null },
                  unread_count: 0,
                },
                {
                  id: 't-403-check',
                  advert_id: '999',
                  interlocutor_id: '32552629',
                  unread_count: 0,
                },
              ],
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 403,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'Forbidden' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 't-403-check',
                  advert_id: '999',
                  interlocutor_id: '32552629',
                  unread_count: 0,
                },
              ],
            }),
          });

        const first = await messagingService.listThreads('olx.pl');
        expect(first.threads[0]!.listingId).toBeUndefined();
        expect(first.threads[0]!.interlocutorId).toBe('32552629');

        const second = await messagingService.listThreads('olx.pl');
        expect(second.threads[0]!.listingId).toBeUndefined();
        expect(second.threads[0]!.interlocutorId).toBeUndefined();
        expect(second.threads[0]!.interlocutorName).toBeUndefined();
        expect(second.threads[1]!.interlocutorId).toBe('32552629');

        // 403 from second call is cached for this credential generation, so third call only hits /threads
        const third = await messagingService.listThreads('olx.pl');
        expect(third.threads[0]!.interlocutorId).toBe('32552629');
        expect(mockRequester).toHaveBeenCalledTimes(5);
      });

      it('omits self interlocutorId and interlocutorName even when nested interlocutor metadata is present', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 't-nested-self',
                  advert_id: '1113674870',
                  interlocutor_id: '32552629',
                  interlocutor: { id: '32552629', name: 'Self Name' },
                  unread_count: 0,
                },
                {
                  id: 't-nested-other',
                  advert_id: '1113674871',
                  interlocutor: { id: '27155909', name: 'Michał' },
                  unread_count: 1,
                },
              ],
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 32552629 } }),
          });

        const result = await messagingService.listThreads('olx.pl');
        expect(result.threads[0]!.interlocutorId).toBeUndefined();
        expect(result.threads[0]!.interlocutorName).toBeUndefined();
        expect(result.threads[1]!.interlocutorId).toBe('27155909');
        expect(result.threads[1]!.interlocutorName).toBe('Michał');
      });
    });

    describe('getThreadImage', () => {
      const url = 'https://www.olx.pl/api/partner/threads/123/messages/456/attachments/0';

      it.each([
        ['https://api.chat.olx.pl/attachments/0', 1024],
        [url, 0],
        [url, -1],
        [url, Number.NaN],
        [url, Number.POSITIVE_INFINITY],
      ] as const)('rejects %s with budget %s before auth', async (target, budget) => {
        const auth = vi.spyOn(authManager, 'withAuth');
        await expect(messagingService.getThreadImage(target, 'olx.pl', budget))
          .rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        expect(auth).not.toHaveBeenCalled();
        expect(mockRequester).not.toHaveBeenCalled();
      });
    });

    describe('readThread', () => {
      it('rejects empty or whitespace-only threadId before making network calls', async () => {
        await expect(messagingService.readThread('   ', 'olx.pl')).rejects.toMatchObject({
          name: 'OlxError',
          code: 'INVALID_PARAMETERS',
        });
        expect(mockRequester).not.toHaveBeenCalled();
      });

      it('routes U2U conversation UUIDs to api.chat.{domain}/api/conversations/{uuid}/messages and resolves sender flags/IDs', async () => {
        const uuidThread = 'b7431d89-9f59-481a-be55-67e16be268f5';
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'u2u-m1',
                  conversation_id: uuidThread,
                  sender_id: 32552629,
                  text: 'Dzień dobry, czy aktualne?',
                  created_at: '2026-11-23T10:00:00Z',
                  read_at: '2026-11-23T10:05:00Z',
                },
                {
                  id: 'u2u-m2',
                  conversation_id: uuidThread,
                  sender_id: 27155909,
                  text: 'Tak, zapraszam.',
                  created_at: '2026-11-23T10:06:00Z',
                  is_read: false,
                },
                {
                  id: uuidThread,
                  message_id: 'u2u-m3',
                  is_from_me: true,
                  text: 'Super, biorę!',
                  created_at: '2026-11-23T10:07:00Z',
                },
                {
                  id: 'u2u-m4',
                  type: 'system',
                  text: 'Przesyłka opłacona.',
                  created_at: '2026-11-23T10:08:00Z',
                },
              ],
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: '32552629' } }),
          });

        const result = await messagingService.readThread(uuidThread, 'olx.pl', 25, 0);

        expect(result.domain).toBe('olx.pl');
        expect(result.threadId).toBe(uuidThread);
        expect(result.messages).toHaveLength(4);
        expect(result.messages[0]).toMatchObject({
          id: 'u2u-m1',
          threadId: uuidThread,
          sender: 'me',
          isRead: true,
        });
        expect(result.messages[1]).toMatchObject({
          id: 'u2u-m2',
          sender: 'interlocutor',
          isRead: false,
        });
        expect(result.messages[2]).toMatchObject({
          id: 'u2u-m3',
          sender: 'me',
        });
        expect(result.messages[2]!.id).not.toBe(uuidThread);
        expect(result.messages[3]!.sender).toBe('system');

        const firstCall = mockRequester.mock.calls[0]![0];
        expect(firstCall.url).toBe(
          `https://api.chat.olx.pl/api/conversations/${uuidThread}/messages`
        );
        expect(firstCall.method).toBe('GET');
        expect(firstCall.followRedirect).toBe(false);
        expect(firstCall.headers).toMatchObject({
          Authorization: `Bearer ${validToken}`,
          'X-Api-Version': '2',
          'X-Site-Code': 'olxpl',
          'X-Client': 'DESKTOP',
        });
        expect(firstCall.searchParams).toEqual({ offset: 0, limit: 25 });
      });

      it('throws OlxApiError(502) when U2U GET /api/conversations/{uuid}/messages returns a 2xx error payload', async () => {
        const uuidThread = 'b7431d89-9f59-481a-be55-67e16be268f5';
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: { message: 'Conversation unavailable' } }),
        });

        await expect(messagingService.readThread(uuidThread, 'olx.pl')).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 502,
        });
      });

      it('resolves currentUserId for U2U messages with unrecognized type="text" when falling back to sender_id', async () => {
        const uuidThread = 'b7431d89-9f59-481a-be55-67e16be268f5';
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'u2u-text-1',
                  type: 'text',
                  sender_id: 32552629,
                  text: 'Unrecognized type self msg',
                  created_at: '2026-11-23T11:00:00Z',
                },
                {
                  id: 'u2u-text-2',
                  type: 'text',
                  sender_id: 27155909,
                  text: 'Unrecognized type seller msg',
                  created_at: '2026-11-23T11:01:00Z',
                },
              ],
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 32552629 }),
          });

        const result = await messagingService.readThread(uuidThread, 'olx.pl');
        expect(result.messages[0]!.sender).toBe('me');
        expect(result.messages[1]!.sender).toBe('interlocutor');
      });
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

      it('initiates a conversation by numeric listingId via U2U Chat API and normalizes conversation & direct message responses', async () => {
        // 1. Conversation-envelope response ({ data: { id, messages: [lastMsg] } })
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'conv-1001',
              messages: [
                {
                  id: 'u2u-msg-1',
                  text: 'Hello, is this still available?',
                  created_at: '2026-11-21T01:00:00Z',
                  read_at: null,
                  attachments: [],
                },
              ],
            },
          }),
        });

        const sentConv = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Hello, is this still available?',
          domain: 'olx.pl',
        });

        expect(sentConv).toEqual({
          id: 'u2u-msg-1',
          threadId: 'conv-1001',
          sender: 'me',
          text: 'Hello, is this still available?',
          createdAt: '2026-11-21T01:00:00Z',
          isRead: false,
          attachments: [],
        });

        const req1 = mockRequester.mock.calls[0]![0];
        expect(req1.url).toBe('https://api.chat.olx.pl/api/conversations');
        expect(req1.method).toBe('POST');
        const headers1 = req1.headers as Record<string, string>;
        expect(headers1.Authorization).toBe(`Bearer ${validToken}`);
        expect(headers1['Content-Type']).toBe('application/json');
        expect(headers1['X-Site-Code']).toBe('olxpl');
        expect(headers1['X-Client']).toBe('DESKTOP');
        expect(headers1['X-Client-Version']).toBe('1.4.0');

        const body1 = JSON.parse(req1.body as string) as {
          ad_id: number;
          message: { text: string; message_id: string; attachments: unknown[] };
        };
        expect(body1.ad_id).toBe(1009487607);
        expect(body1.message.text).toBe('Hello, is this still available?');
        expect(body1.message.message_id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        );
        expect(body1.message.attachments).toEqual([]);

        // 2. Direct-message-envelope response ({ data: { id, conversation_id, text, read_at, ... } })
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'u2u-msg-2',
              conversation_id: 'conv-1002',
              text: 'Second message',
              created_at: '2026-11-21T01:05:00Z',
              read_at: '2026-11-21T01:06:00Z',
              attachments: [{ name: 'photo.jpg', url: 'https://cdn.olx.pl/photo.jpg' }],
            },
          }),
        });

        const sentDirect = await messagingService.sendMessage({
          listingId: '1009487608',
          text: 'Second message',
          domain: 'olx.pl',
        });

        expect(sentDirect).toEqual({
          id: 'u2u-msg-2',
          threadId: 'conv-1002',
          sender: 'me',
          text: 'Second message',
          createdAt: '2026-11-21T01:05:00Z',
          isRead: true,
          attachments: [{ name: 'photo.jpg', url: 'https://cdn.olx.pl/photo.jpg' }],
        });
      });

      it('auto-detects domain from full listing URL (olx.ro) and resolves legacy -CID99-IDxxx.html URLs via adapter', async () => {
        await authStorage.saveTokens({
          domain: 'olx.ro',
          accessToken: 'ro-chat-token',
          refreshToken: 'ro-refresh',
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          obtainedAt: Date.now(),
        });

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'conv-ro-1',
              messages: [{ id: 'msg-ro-1', text: 'Salut!', created_at: '2026-11-21T01:10:00Z' }],
            },
          }),
        });

        const resRo = await messagingService.sendMessage({
          listingId: 'https://www.olx.ro/d/oferta/laptop-iid-987654321.html',
          text: 'Salut!',
        });

        expect(resRo.threadId).toBe('conv-ro-1');
        const reqRo = mockRequester.mock.calls[0]![0];
        expect(reqRo.url).toBe('https://api.chat.olx.ro/api/conversations');
        expect((reqRo.headers as Record<string, string>)['X-Site-Code']).toBe('olxro');
        expect(JSON.parse(reqRo.body as string).ad_id).toBe(987654321);

        // Legacy -CID99-IDxxx.html slug resolved via adapter
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><script>window.__PRERENDERED_STATE__="{\\"ad\\":{\\"ad\\":{\\"id\\":555444333}}}";</script></html>',
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'conv-pl-legacy',
                messages: [{ id: 'msg-pl-legacy', text: 'Cześć!' }],
              },
            }),
          });

        const resLegacy = await messagingService.sendMessage({
          listingId: 'https://www.olx.pl/d/oferta/stary-link-CID99-IDxyz123.html',
          text: 'Cześć!',
        });

        expect(resLegacy.threadId).toBe('conv-pl-legacy');
        const reqLegacyPost = mockRequester.mock.calls[2]![0];
        expect(reqLegacyPost.url).toBe('https://api.chat.olx.pl/api/conversations');
        expect(JSON.parse(reqLegacyPost.body as string).ad_id).toBe(555444333);
      });

      it('falls back to existing conversation lookup (GET /api/conversations -> POST /messages) on 409/400', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: { message: 'Conversation already exists' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'existing-conv-77' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'msg-existing-1',
                conversation_id: 'existing-conv-77',
                text: 'Following up',
                created_at: '2026-11-21T01:15:00Z',
              },
            }),
          });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Following up',
          domain: 'olx.pl',
        });

        expect(sent.threadId).toBe('existing-conv-77');
        expect(sent.id).toBe('msg-existing-1');
        expect(sent.sender).toBe('me');

        const lookupReq = mockRequester.mock.calls[1]![0];
        expect(lookupReq.url).toBe('https://api.chat.olx.pl/api/conversations');
        expect(lookupReq.method).toBe('GET');
        expect((lookupReq.headers as Record<string, string>)['X-Api-Version']).toBe('2');
        expect(lookupReq.searchParams).toEqual({ ad_id: 1009487607, offset: 0, limit: 40 });

        const postMsgReq = mockRequester.mock.calls[2]![0];
        expect(postMsgReq.url).toBe(
          'https://api.chat.olx.pl/api/conversations/existing-conv-77/messages'
        );
        expect(postMsgReq.method).toBe('POST');
        const msgBody = JSON.parse(postMsgReq.body as string) as {
          message: { text: string; message_id: string; attachments: unknown[] };
        };
        expect(msgBody.message.text).toBe('Following up');
      });

      it('validates missing target, conflicting targets, and empty text before auth or network calls', async () => {
        await expect(
          messagingService.sendMessage({ text: 'Hello' })
        ).rejects.toThrow(/Either thread_id or listing_id must be provided/);

        await expect(
          messagingService.sendMessage({
            threadId: 'thread-1',
            listingId: '123456',
            text: 'Hello',
          })
        ).rejects.toThrow(/Provide either thread_id or listing_id, not both/);

        await expect(
          messagingService.sendMessage({ listingId: '123456', text: '   ' })
        ).rejects.toThrow(/Message text cannot be empty/);

        expect(mockRequester).not.toHaveBeenCalled();
      });

      it('rejects non-OLX or non-HTTPS/credentialed listing URLs via validateOlxHttpsUrl even with -iid-12345', async () => {
        await expect(
          messagingService.sendMessage({
            listingId: 'https://evil.com/d/oferta/test-iid-12345.html',
            text: 'Hello',
          })
        ).rejects.toMatchObject({ code: 'INVALID_LISTING_URL' });

        await expect(
          messagingService.sendMessage({
            listingId: 'http://user:pass@www.olx.pl/d/oferta/test-iid-12345.html',
            text: 'Hello',
          })
        ).rejects.toMatchObject({ code: 'INVALID_LISTING_URL' });

        expect(mockRequester).not.toHaveBeenCalled();
      });

      it('preserves message_id idempotency and caches resolved offerId across withAuth 401 retry', async () => {
        mockRequester
          // 1. Adapter resolveOfferId HTML fetch for legacy URL
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><script>window.__PRERENDERED_STATE__="{\\"ad\\":{\\"ad\\":{\\"id\\":777888999}}}";</script></html>',
          })
          // 2. First POST /api/conversations returns 401
          .mockResolvedValueOnce({
            statusCode: 401,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'unauthorized' }),
          })
          // 3. Token refresh at /oauth2/token
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              access_token: 'refreshed-chat-token',
              refresh_token: 'new-refresh-token',
              expires_in: 3600,
            }),
          })
          // 4. Retried POST /api/conversations succeeds
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'conv-retry-1',
                messages: [{ id: 'msg-retry-1', text: 'Retry test' }],
              },
            }),
          });

        const sent = await messagingService.sendMessage({
          listingId: 'https://www.olx.pl/d/oferta/stary-CID99-IDretry1.html',
          text: 'Retry test',
        });

        expect(sent.threadId).toBe('conv-retry-1');
        // Total 4 calls: HTML resolve (once!), 401 POST, token refresh, retried POST
        expect(mockRequester).toHaveBeenCalledTimes(4);

        const firstPostBody = JSON.parse(mockRequester.mock.calls[1]![0].body as string) as {
          message: { message_id: string };
        };
        const retriedPostBody = JSON.parse(mockRequester.mock.calls[3]![0].body as string) as {
          message: { message_id: string };
        };
        expect(retriedPostBody.message.message_id).toBe(firstPostBody.message.message_id);
      });

      it('handles null/non-array attachments, fallback existingThreadId, and read_at="" with is_read=true', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'existing-conv-88' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'msg-fallback-88',
                text: 'Fallback check',
                read_at: '',
                is_read: true,
                attachments: [null, { name: 'valid.png', url: 'https://cdn.olx.pl/valid.png' }],
              },
            }),
          });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Fallback check',
          domain: 'olx.pl',
        });

        expect(sent.threadId).toBe('existing-conv-88');
        expect(sent.isRead).toBe(true);
        expect(sent.attachments).toEqual([{ name: 'valid.png', url: 'https://cdn.olx.pl/valid.png' }]);
      });

      it('extracts numeric offer ID from URL pathname ignoring query params like ?ref=iid-456', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'conv-pathname-123',
              messages: [{ id: 'msg-1', text: 'Pathname check' }],
            },
          }),
        });

        await messagingService.sendMessage({
          listingId: 'https://www.olx.pl/offers/123?ref=iid-456',
          text: 'Pathname check',
        });

        const req = mockRequester.mock.calls[0]![0];
        expect(JSON.parse(req.body as string).ad_id).toBe(123);
      });

      it('resumes fallback POST /api/conversations/{id}/messages directly on 401 retry without repeating create or lookup', async () => {
        mockRequester
          // 1. Initial POST /api/conversations -> 409
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'already exists' }),
          })
          // 2. GET /api/conversations?ad_id=... -> existing-conv-55
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'existing-conv-55' }] }),
          })
          // 3. Fallback POST /api/conversations/existing-conv-55/messages -> 401
          .mockResolvedValueOnce({
            statusCode: 401,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'unauthorized' }),
          })
          // 4. Token refresh at /oauth2/token
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              access_token: 'refreshed-token-55',
              refresh_token: 'ref-55',
              expires_in: 3600,
            }),
          })
          // 5. Retried POST /api/conversations/existing-conv-55/messages -> 201
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: { id: 'msg-resumed-55', text: 'Resumed send' },
            }),
          });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Resumed send',
          domain: 'olx.pl',
        });

        expect(sent.threadId).toBe('existing-conv-55');
        expect(sent.id).toBe('msg-resumed-55');
        expect(mockRequester).toHaveBeenCalledTimes(5);
        expect(mockRequester.mock.calls[4]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/existing-conv-55/messages'
        );
        const firstFallbackBody = JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
          message: { message_id: string };
        };
        const retriedFallbackBody = JSON.parse(mockRequester.mock.calls[4]![0].body as string) as {
          message: { message_id: string };
        };
        expect(retriedFallbackBody.message.message_id).toBe(firstFallbackBody.message.message_id);
      });

      it('resolves threadId via GET /api/conversations when create response omits conversation_id, and throws 502 if still missing', async () => {
        // Case A: create response has only message id, GET lookup resolves threadId
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'msg-only-1', text: 'Hi' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'looked-up-conv-99' }] }),
          });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Hi',
          domain: 'olx.pl',
        });
        expect(sent.threadId).toBe('looked-up-conv-99');
        expect(sent.id).toBe('msg-only-1');

        // Case B: create response empty and GET lookup returns empty -> throws 502 OlxApiError
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487607',
            text: 'Hi',
            domain: 'olx.pl',
          })
        ).rejects.toMatchObject({ statusCode: 502 });
      });

      it('omits attachment name when name is null or non-string', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'conv-att-1',
              messages: [
                {
                  id: 'msg-att-1',
                  text: 'With null name attachment',
                  attachments: [{ name: null, url: 'https://cdn.olx.pl/file.pdf' }],
                },
              ],
            },
          }),
        });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'With null name attachment',
          domain: 'olx.pl',
        });

        expect(sent.attachments).toEqual([{ url: 'https://cdn.olx.pl/file.pdf' }]);
        expect('name' in sent.attachments[0]!).toBe(false);
      });

      it('strips ?ref=iid-456 before adapter.resolveOfferId on legacy -CID99-IDxxx.html URLs so HTML resolution wins', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><script>window.__PRERENDERED_STATE__="{\\"ad\\":{\\"ad\\":{\\"id\\":333222111}}}";</script></html>',
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'conv-legacy-clean',
                messages: [{ id: 'msg-legacy-clean', text: 'Clean resolve' }],
              },
            }),
          });

        const sent = await messagingService.sendMessage({
          listingId: 'https://www.olx.pl/d/oferta/stary-CID99-IDretry1.html?ref=iid-456',
          text: 'Clean resolve',
        });

        expect(sent.threadId).toBe('conv-legacy-clean');
        expect(mockRequester.mock.calls[0]![0].url).toBe(
          'https://www.olx.pl/d/oferta/stary-CID99-IDretry1.html'
        );
        expect(JSON.parse(mockRequester.mock.calls[1]![0].body as string).ad_id).toBe(333222111);
      });

      it('handles conversation objects with empty messages array and whitespace thread IDs consistently', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'conv-context-only',
              conversation_id: '   ',
              context: { ad_id: 1009487607 },
              messages: [],
            },
          }),
        });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Context only',
          domain: 'olx.pl',
        });

        expect(sent.threadId).toBe('conv-context-only');
        // Message id must NOT equal the conversation id 'conv-context-only'
        expect(sent.id).not.toBe('conv-context-only');
        expect(sent.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        );
      });

      it('retains successful create response across a lookup 401 retry without re-sending POST /api/conversations', async () => {
        mockRequester
          // 1. POST /api/conversations -> 201 without conversation_id
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'msg-created-1', text: 'Created once' } }),
          })
          // 2. GET /api/conversations -> 401
          .mockResolvedValueOnce({
            statusCode: 401,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'unauthorized' }),
          })
          // 3. Token refresh at /oauth2/token
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              access_token: 'refreshed-lookup-token',
              refresh_token: 'ref-lookup',
              expires_in: 3600,
            }),
          })
          // 4. Retried GET /api/conversations -> 200
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'resolved-conv-after-401' }] }),
          });

        const sent = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Created once',
          domain: 'olx.pl',
        });

        expect(sent.threadId).toBe('resolved-conv-after-401');
        expect(sent.id).toBe('msg-created-1');
        // Total 4 calls: 1 POST /api/conversations, 1 401 GET, 1 refresh, 1 retried GET
        expect(mockRequester).toHaveBeenCalledTimes(4);
        expect(mockRequester.mock.calls[0]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[3]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[3]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
      });

      it('rejects cross-marketplace redirect during resolveOfferId with INVALID_LISTING_URL without posting to chat API', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://www.olx.ro/d/oferta/laptop-iid-987654321.html' },
          body: '',
        });

        await expect(
          messagingService.sendMessage({
            listingId: 'https://www.olx.pl/d/oferta/stary-CID99-IDcross1.html',
            text: 'Cross domain check',
          })
        ).rejects.toMatchObject({ code: 'INVALID_LISTING_URL' });

        expect(mockRequester).toHaveBeenCalledTimes(1);
      });

      it('resumes pending finalization via GET /api/conversations when idempotencyKey matches (including across token refresh, but isolated across logout/login)', async () => {
        // Call #1: POST /api/conversations returns 201 without conversation_id, GET /api/conversations returns [] -> 502
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'msg-pending-1', text: 'Resume me' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487607',
            text: 'Resume me',
            domain: 'olx.pl',
            idempotencyKey: 'idem-resume-1',
          })
        ).rejects.toMatchObject({ statusCode: 502 });

        // Rotate access token via refreshAccessToken — credentialGeneration stays constant so resume still works
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            access_token: 'rotated-token-via-refresh',
            refresh_token: 'ref-rotated-1',
            expires_in: 3600,
          }),
        });
        await authManager.refreshAccessToken('olx.pl');

        // Call #2: resumes GET /api/conversations and succeeds without a second POST /api/conversations
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [{ id: 'resumed-conv-777' }] }),
        });

        const resumed = await messagingService.sendMessage({
          listingId: '1009487607',
          text: 'Resume me',
          domain: 'olx.pl',
          idempotencyKey: 'idem-resume-1',
        });

        expect(resumed.threadId).toBe('resumed-conv-777');
        expect(resumed.id).toBe('msg-pending-1');
        expect(mockRequester).toHaveBeenCalledTimes(4);
        expect(mockRequester.mock.calls[3]![0].method).toBe('GET');

        // Scenario B: create response lacks message.id, Call #1 fails lookup (502),
        // and Call #2 hits a 401 token refresh during lookup — preserves Call #1's message_id!
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { text: 'Resume across 401' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487608',
            text: 'Resume across 401',
            domain: 'olx.pl',
            idempotencyKey: 'idem-resume-401',
          })
        ).rejects.toMatchObject({ statusCode: 502 });

        const initialCreateBody = JSON.parse(mockRequester.mock.calls[4]![0].body as string) as {
          message: { message_id: string };
        };

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 401,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'unauthorized' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              access_token: 'refreshed-pending-token',
              refresh_token: 'ref-pending',
              expires_in: 3600,
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'resumed-conv-888' }] }),
          });

        const resumedAfter401 = await messagingService.sendMessage({
          listingId: '1009487608',
          text: 'Resume across 401',
          domain: 'olx.pl',
          idempotencyKey: 'idem-resume-401',
        });

        expect(resumedAfter401.threadId).toBe('resumed-conv-888');
        expect(resumedAfter401.id).toBe(initialCreateBody.message.message_id);

        // Scenario C: logout + completeLogin (account switch) increments credentialGeneration,
        // preventing the new account from resuming the old account's pending entry.
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'old-acct-msg', text: 'Old account msg' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487609',
            text: 'Old account msg',
            domain: 'olx.pl',
            idempotencyKey: 'idem-acct-isolation',
          })
        ).rejects.toMatchObject({ statusCode: 502 });

        await authManager.logout('olx.pl');
        await authManager.completeLogin(
          { accessToken: 'new-account-access-token' },
          'olx.pl'
        );

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: { id: 'new-acct-msg', conversation_id: 'new-acct-conv', text: 'Old account msg' },
          }),
        });

        const newAccountSent = await messagingService.sendMessage({
          listingId: '1009487609',
          text: 'Old account msg',
          domain: 'olx.pl',
          idempotencyKey: 'idem-acct-isolation',
        });

        expect(newAccountSent.id).toBe('new-acct-msg');
        expect(newAccountSent.threadId).toBe('new-acct-conv');
        const lastCall = mockRequester.mock.calls[mockRequester.mock.calls.length - 1]![0];
        expect(lastCall.method).toBe('POST');
        expect(lastCall.url).toBe('https://api.chat.olx.pl/api/conversations');
      });

      it('does not reuse pendingFinalizations across separate sendMessage calls with identical text when idempotencyKey is omitted', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'msg-first', text: 'Same text' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487610',
            text: 'Same text',
            domain: 'olx.pl',
          })
        ).rejects.toMatchObject({ statusCode: 502 });

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: { id: 'msg-second', conversation_id: 'conv-second', text: 'Same text' },
          }),
        });

        const second = await messagingService.sendMessage({
          listingId: '1009487610',
          text: 'Same text',
          domain: 'olx.pl',
        });

        expect(second.id).toBe('msg-second');
        expect(second.threadId).toBe('conv-second');
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[2]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[2]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
      });

      it('throws INVALID_PARAMETERS when reusing the same idempotencyKey with different message text', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'msg-text-1', text: 'First text' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487611',
            text: 'First text',
            domain: 'olx.pl',
            idempotencyKey: 'shared-idem-key',
          })
        ).rejects.toMatchObject({ statusCode: 502 });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487611',
            text: 'Different text',
            domain: 'olx.pl',
            idempotencyKey: 'shared-idem-key',
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        expect(mockRequester).toHaveBeenCalledTimes(2);
      });

      it('disables redirect following on both chat POSTs and rejects 307 redirects with OlxApiError', async () => {
        // 1. POST /api/conversations receives 307 -> throws OlxApiError(307) with followRedirect: false
        mockRequester.mockResolvedValueOnce({
          statusCode: 307,
          headers: { location: 'https://evil.example/redirect' },
          body: '',
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487612',
            text: 'Redirect test 1',
            domain: 'olx.pl',
          })
        ).rejects.toMatchObject({ statusCode: 307 });

        expect(mockRequester.mock.calls[0]![0].followRedirect).toBe(false);

        // 2. POST /api/conversations returns 409, GET lookup finds existing thread,
        //    then POST /api/conversations/{threadId}/messages receives 307 -> throws OlxApiError(307)
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'already exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'existing-conv-307' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 307,
            headers: { location: 'https://evil.example/redirect-msg' },
            body: '',
          });

        const err = await messagingService
          .sendMessage({
            listingId: '1009487613',
            text: 'Redirect test 2',
            domain: 'olx.pl',
          })
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(OlxApiError);
        expect((err as OlxApiError).statusCode).toBe(307);
        expect(mockRequester.mock.calls[1]![0].followRedirect).toBe(false);
        expect(mockRequester.mock.calls[3]![0].followRedirect).toBe(false);
        expect(mockRequester.mock.calls[3]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/existing-conv-307/messages'
        );
      });

      it('rejects cached cross-marketplace offerIdCache hits in resolveOfferId while getListingDetails follows validated cross-marketplace redirects', async () => {
        const adapter = adapterRegistry.getAdapter('olx.pl');
        const crossUrl = 'https://www.olx.pl/d/oferta/cross-market-CID99-IDcross99.html';

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 302,
            headers: { location: 'https://www.olx.ro/d/oferta/cross-market-IDcross99.html' },
            body: '',
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><head><script type="application/ld+json">{"sku":"77889900"}</script></head></html>',
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 77889900,
                title: 'Cross Market Laptop',
                url: 'https://www.olx.ro/d/oferta/cross-market-IDcross99.html',
                description: 'Works across marketplace redirect',
                params: [
                  {
                    key: 'price',
                    name: 'Pret',
                    type: 'price',
                    value: { value: 500, currency: 'RON', label: '500 lei' },
                  },
                ],
                location: { city: { id: 1, name: 'Bucuresti' } },
                user: { id: 123, name: 'Seller RO' },
                status: 'active',
              },
            }),
          });

        const details = await adapter.getListingDetails(crossUrl, 'olx.pl');
        expect(details.id).toBe('77889900');
        expect(details.domain).toBe('olx.ro');
        expect(mockRequester).toHaveBeenCalledTimes(3);

        // Subsequent resolveOfferId hits offerIdCache populated by getListingDetails and still rejects cross-domain redirect
        const err = await adapter.resolveOfferId(crossUrl, 'olx.pl').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(OlxError);
        expect((err as OlxError).code).toBe('INVALID_LISTING_URL');
        expect(mockRequester).toHaveBeenCalledTimes(3);
      });

      it('deduplicates concurrent sendMessage calls sharing an idempotencyKey before the first network response and rejects mismatched text', async () => {
        let resolvePost!: (value: {
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }) => void;
        const deferredPost = new Promise<{
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }>((resolve) => {
          resolvePost = resolve;
        });

        mockRequester.mockImplementationOnce(() => deferredPost);

        const p1 = messagingService.sendMessage({
          listingId: '1009487620',
          text: 'Concurrent idem',
          domain: 'olx.pl',
          idempotencyKey: 'concurrent-idem-1',
        });
        const p2 = messagingService.sendMessage({
          listingId: '1009487620',
          text: 'Concurrent idem',
          domain: 'olx.pl',
          idempotencyKey: 'concurrent-idem-1',
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487620',
            text: 'Different concurrent text',
            domain: 'olx.pl',
            idempotencyKey: 'concurrent-idem-1',
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        await vi.waitFor(() => {
          expect(mockRequester).toHaveBeenCalledTimes(1);
        });

        resolvePost({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-concurrent-1',
              conversation_id: 'conv-concurrent-1',
              text: 'Concurrent idem',
            },
          }),
        });

        const [res1, res2] = await Promise.all([p1, p2]);
        expect(res1).toEqual(res2);
        expect(res1.id).toBe('msg-concurrent-1');
        expect(res1.threadId).toBe('conv-concurrent-1');
        expect(mockRequester).toHaveBeenCalledTimes(1);
        expect(mockRequester.mock.calls[0]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[0]![0].url).toBe('https://api.chat.olx.pl/api/conversations');
      });

      it('keeps concurrent and sequential sendMessage calls without idempotencyKey as separate operations', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: { id: 'msg-no-idem-1', conversation_id: 'conv-no-idem-1', text: 'Same hello' },
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: { id: 'msg-no-idem-2', conversation_id: 'conv-no-idem-2', text: 'Same hello' },
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: { id: 'msg-no-idem-3', conversation_id: 'conv-no-idem-3', text: 'Same hello' },
            }),
          });

        const [first, second] = await Promise.all([
          messagingService.sendMessage({
            listingId: '1009487621',
            text: 'Same hello',
            domain: 'olx.pl',
          }),
          messagingService.sendMessage({
            listingId: '1009487621',
            text: 'Same hello',
            domain: 'olx.pl',
          }),
        ]);

        const third = await messagingService.sendMessage({
          listingId: '1009487621',
          text: 'Same hello',
          domain: 'olx.pl',
        });

        expect(first.id).toBe('msg-no-idem-1');
        expect(second.id).toBe('msg-no-idem-2');
        expect(third.id).toBe('msg-no-idem-3');
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[0]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[1]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[2]![0].method).toBe('POST');
      });

      it('rejects idempotencyKey when threadId is provided with INVALID_PARAMETERS', async () => {
        await expect(
          messagingService.sendMessage({
            threadId: 't-1',
            text: 'Hi',
            idempotencyKey: 'k-1',
          })
        ).rejects.toMatchObject({
          code: 'INVALID_PARAMETERS',
          message: expect.stringContaining('idempotency_key is only supported for listing_id sends'),
        });
        expect(mockRequester).not.toHaveBeenCalled();
      });

      it('skips leading empty, whitespace, or null row IDs in lookupExistingConversationId across post-create and 409 fallback with followRedirect: false', async () => {
        // Case A: post-create lookup skips null/empty/whitespace rows and trims first valid ID
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { id: 'msg-post-lookup', text: 'Hi' } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                null,
                {},
                { id: null },
                { id: '' },
                { id: '   ' },
                { id: '  conv-post-valid  ' },
                { id: 'conv-post-second' },
              ],
            }),
          });

        const postLookupRes = await messagingService.sendMessage({
          listingId: '1009487630',
          text: 'Hi',
          domain: 'olx.pl',
        });

        expect(postLookupRes.threadId).toBe('conv-post-valid');
        expect(mockRequester.mock.calls[1]![0].followRedirect).toBe(false);

        // Case B: 409 fallback lookup skips empty/whitespace rows and handles numeric IDs
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [{ id: '' }, { id: '   ' }, { id: 987654 }, { id: 'conv-ignored' }],
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: { id: 'msg-409-lookup', conversation_id: '987654', text: 'Follow up' },
            }),
          });

        const fallbackRes = await messagingService.sendMessage({
          listingId: '1009487631',
          text: 'Follow up',
          domain: 'olx.pl',
        });

        expect(fallbackRes.threadId).toBe('987654');
        expect(mockRequester.mock.calls[3]![0].followRedirect).toBe(false);
        expect(mockRequester.mock.calls[4]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/987654/messages'
        );
      });

      it('coalesces concurrent legacy -IDxxx.html URL and numeric listingId sends sharing an idempotencyKey after URL resolution', async () => {
        let resolvePost!: (value: {
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }) => void;
        const deferredPost = new Promise<{
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }>((resolve) => {
          resolvePost = resolve;
        });

        mockRequester.mockImplementation(async (req) => {
          if (req.url === 'https://www.olx.pl/d/oferta/stary-CID99-IDcoalesce1.html') {
            return {
              statusCode: 200,
              headers: { 'content-type': 'text/html' },
              body: '<html><head><script type="application/ld+json">{"sku":"55667788"}</script></head></html>',
            };
          }
          if (req.url === 'https://api.chat.olx.pl/api/conversations') {
            return deferredPost;
          }
          throw new Error(`Unexpected URL: ${req.url}`);
        });

        const pNumeric = messagingService.sendMessage({
          listingId: '55667788',
          text: 'Same offer concurrent',
          domain: 'olx.pl',
          idempotencyKey: 'coalesce-legacy-numeric',
        });

        await vi.waitFor(() => {
          expect(mockRequester).toHaveBeenCalledTimes(1);
        });

        const pLegacy = messagingService.sendMessage({
          listingId: 'https://www.olx.pl/d/oferta/stary-CID99-IDcoalesce1.html',
          text: 'Same offer concurrent',
          domain: 'olx.pl',
          idempotencyKey: 'coalesce-legacy-numeric',
        });

        await vi.waitFor(() => {
          expect(mockRequester).toHaveBeenCalledTimes(2);
        });

        resolvePost({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-coalesced-1',
              conversation_id: 'conv-coalesced-1',
              text: 'Same offer concurrent',
            },
          }),
        });

        const [resNumeric, resLegacy] = await Promise.all([pNumeric, pLegacy]);
        expect(resNumeric).toEqual(resLegacy);
        expect(resNumeric.id).toBe('msg-coalesced-1');
        expect(resNumeric.threadId).toBe('conv-coalesced-1');

        const postCalls = mockRequester.mock.calls.filter(
          ([req]) => req.url === 'https://api.chat.olx.pl/api/conversations'
        );
        expect(postCalls).toHaveLength(1);
      });

      it('aborts with OlxAuthError before POST /api/conversations when credentials switch after preflightGen reservation while withCredentialLock is pending', async () => {
        let releaseSave!: () => void;
        const saveGate = new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
        let notifySaveEntered!: () => void;
        const saveEntered = new Promise<void>((resolve) => {
          notifySaveEntered = resolve;
        });

        const originalSaveTokens = authStorage.saveTokens.bind(authStorage);
        const saveSpy = vi
          .spyOn(authStorage, 'saveTokens')
          .mockImplementationOnce(async (tokens) => {
            notifySaveEntered();
            await saveGate;
            return originalSaveTokens(tokens);
          });

        // Start completeLogin so it holds withCredentialLock before bumping generation (preflightGen is still 0)
        const replacementLoginPromise = authManager.completeLogin(
          { accessToken: 'replacement-account-token' },
          'olx.pl'
        );
        await saveEntered;
        expect(authManager.getCredentialGeneration('olx.pl')).toBe(0);

        // sendMessage captures preflightGen=0 and awaits getValidAccessTokenWithGeneration / withCredentialLock
        const sendPromise = messagingService.sendMessage({
          listingId: '55667788',
          text: 'Hello during switch',
          domain: 'olx.pl',
          idempotencyKey: 'idem-switch-reserve',
        });

        await Promise.resolve();
        await Promise.resolve();

        // Release completeLogin -> bumps credentialGeneration to 1 -> withAuth callback observes callbackStartGen=1 !== reservedGeneration=0
        releaseSave();
        await replacementLoginPromise;
        expect(authManager.getCredentialGeneration('olx.pl')).toBe(1);

        const err = await sendPromise.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(OlxAuthError);
        expect((err as OlxAuthError).message).toContain(
          'Credentials for olx.pl changed during the request. Aborting operation to avoid acting under a replacement account.'
        );
        expect(mockRequester).not.toHaveBeenCalled();

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-replacement-acct',
              conversation_id: 'conv-replacement-acct',
              text: 'Hello during switch',
            },
          }),
        });

        const replacementResult = await messagingService.sendMessage({
          listingId: '55667788',
          text: 'Hello during switch',
          domain: 'olx.pl',
          idempotencyKey: 'idem-switch-reserve',
        });

        expect(replacementResult.id).toBe('msg-replacement-acct');
        expect(replacementResult.threadId).toBe('conv-replacement-acct');
        expect(mockRequester).toHaveBeenCalledTimes(1);
        expect(mockRequester.mock.calls[0]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[0]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
        expect(
          (mockRequester.mock.calls[0]![0].headers as Record<string, string>)?.Authorization
        ).toBe('Bearer replacement-account-token');
        saveSpy.mockRestore();
      });

      it('aborts with OlxAuthError for both unkeyed and keyed legacy -IDxxx.html URL sends when completeLogin replaces credentials while resolveOfferId is pending', async () => {
        for (const idempotencyKey of [undefined, 'keyed-during-resolve'] as const) {
          mockRequester.mockReset();
          const legacyUrl = `https://www.olx.pl/d/oferta/stary-CID99-IDpending${idempotencyKey ? 'keyed' : 'unkeyed'}.html`;

          let resolveHtml!: (value: {
            statusCode: number;
            headers: Record<string, string>;
            body: string;
          }) => void;
          const deferredHtml = new Promise<{
            statusCode: number;
            headers: Record<string, string>;
            body: string;
          }>((resolve) => {
            resolveHtml = resolve;
          });

          mockRequester.mockImplementation(async (req) => {
            if (req.url === legacyUrl) {
              return deferredHtml;
            }
            throw new Error(`Unexpected URL: ${req.url}`);
          });

          const sendPromise = messagingService.sendMessage({
            listingId: legacyUrl,
            text: 'Message during resolveOfferId',
            domain: 'olx.pl',
            ...(idempotencyKey ? { idempotencyKey } : {}),
          });

          await vi.waitFor(() => {
            expect(mockRequester).toHaveBeenCalledTimes(1);
          });

          await authManager.completeLogin(
            { accessToken: `replacement-during-resolve-${idempotencyKey ?? 'unkeyed'}` },
            'olx.pl'
          );

          resolveHtml({
            statusCode: 200,
            headers: { 'content-type': 'text/html' },
            body: '<html><head><script type="application/ld+json">{"sku":"88776655"}</script></head></html>',
          });

          const err = await sendPromise.catch((e: unknown) => e);
          expect(err).toBeInstanceOf(OlxAuthError);
          expect((err as OlxAuthError).message).toContain(
            'Aborting operation to avoid acting under a replacement account'
          );
          const postCalls = mockRequester.mock.calls.filter(
            ([req]) => req.url === 'https://api.chat.olx.pl/api/conversations'
          );
          expect(postCalls).toHaveLength(0);
        }
      });

      it('deduplicates overlapping keyed numeric and legacy -IDxxx.html URL sends when numeric POST completes before URL resolution finishes, while keeping unkeyed sends separate', async () => {
        const keyedUrl = 'https://www.olx.pl/d/oferta/stary-CID99-IDlatehtml1.html';
        let resolveKeyedHtml!: (value: {
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }) => void;
        const deferredKeyedHtml = new Promise<{
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }>((resolve) => {
          resolveKeyedHtml = resolve;
        });

        const unkeyedUrl = 'https://www.olx.pl/d/oferta/stary-CID99-IDlatehtml2.html';
        let resolveUnkeyedHtml!: (value: {
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }) => void;
        const deferredUnkeyedHtml = new Promise<{
          statusCode: number;
          headers: Record<string, string>;
          body: string;
        }>((resolve) => {
          resolveUnkeyedHtml = resolve;
        });

        let postSequence = 0;
        mockRequester.mockImplementation(async (req) => {
          if (req.url === keyedUrl) {
            return deferredKeyedHtml;
          }
          if (req.url === unkeyedUrl) {
            return deferredUnkeyedHtml;
          }
          if (req.url === 'https://api.chat.olx.pl/api/conversations') {
            postSequence += 1;
            const parsedBody = (
              typeof req.body === 'string' ? JSON.parse(req.body) : (req.body ?? {})
            ) as { message?: { text?: string } };
            return {
              statusCode: 201,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: {
                  id: `msg-seq-${postSequence}`,
                  conversation_id: `conv-seq-${postSequence}`,
                  text: parsedBody.message?.text ?? '',
                },
              }),
            };
          }
          throw new Error(`Unexpected URL: ${req.url}`);
        });

        // 1. Keyed: legacy URL send starts, numeric send completes FIRST, then legacy HTML fetch resolves
        const pKeyedLegacy = messagingService.sendMessage({
          listingId: keyedUrl,
          text: 'Overlapping keyed',
          domain: 'olx.pl',
          idempotencyKey: 'overlap-keyed-1',
        });

        await vi.waitFor(() => {
          expect(
            mockRequester.mock.calls.filter(([req]) => req.url === keyedUrl)
          ).toHaveLength(1);
        });

        const resKeyedNumeric = await messagingService.sendMessage({
          listingId: '77889900',
          text: 'Overlapping keyed',
          domain: 'olx.pl',
          idempotencyKey: 'overlap-keyed-1',
        });
        expect(resKeyedNumeric.id).toBe('msg-seq-1');
        expect(resKeyedNumeric.threadId).toBe('conv-seq-1');

        resolveKeyedHtml({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><script type="application/ld+json">{"sku":"77889900"}</script></head></html>',
        });

        const resKeyedLegacy = await pKeyedLegacy;
        expect(resKeyedLegacy).toEqual(resKeyedNumeric);
        expect(
          mockRequester.mock.calls.filter(
            ([req]) => req.url === 'https://api.chat.olx.pl/api/conversations'
          )
        ).toHaveLength(1);

        // 2. Unkeyed in the same timing: must still issue two separate POSTs
        const pUnkeyedLegacy = messagingService.sendMessage({
          listingId: unkeyedUrl,
          text: 'Overlapping unkeyed',
          domain: 'olx.pl',
        });

        await vi.waitFor(() => {
          expect(
            mockRequester.mock.calls.filter(([req]) => req.url === unkeyedUrl)
          ).toHaveLength(1);
        });

        const resUnkeyedNumeric = await messagingService.sendMessage({
          listingId: '77889901',
          text: 'Overlapping unkeyed',
          domain: 'olx.pl',
        });

        resolveUnkeyedHtml({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><script type="application/ld+json">{"sku":"77889901"}</script></head></html>',
        });

        const resUnkeyedLegacy = await pUnkeyedLegacy;
        expect(resUnkeyedNumeric.id).toBe('msg-seq-2');
        expect(resUnkeyedLegacy.id).toBe('msg-seq-3');
        expect(
          mockRequester.mock.calls.filter(
            ([req]) => req.url === 'https://api.chat.olx.pl/api/conversations'
          )
        ).toHaveLength(3);
      });

      it('resumes keyed 409 fallback send directly with the same message_id after a 500, rejects mismatched text, and does not persist unkeyed fallbacks', async () => {
        // 1. Keyed Call #1: POST /api/conversations -> 409, GET lookup -> conv-fb-1,
        //    POST /api/conversations/conv-fb-1/messages -> 500 (not auto-retried)
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'already exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-fb-1' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'upstream failure' }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487700',
            text: 'Keyed fallback message',
            domain: 'olx.pl',
            idempotencyKey: 'fb-retry-1',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        expect(mockRequester).toHaveBeenCalledTimes(3);
        const firstFallbackCall = mockRequester.mock.calls[2]![0];
        expect(firstFallbackCall.url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-fb-1/messages'
        );
        const firstFallbackMsgId = (
          JSON.parse(firstFallbackCall.body as string) as { message: { message_id: string } }
        ).message.message_id;

        // Mismatched text on Call #2 throws INVALID_PARAMETERS without hitting network
        await expect(
          messagingService.sendMessage({
            listingId: '1009487700',
            text: 'Different fallback message',
            domain: 'olx.pl',
            idempotencyKey: 'fb-retry-1',
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });
        expect(mockRequester).toHaveBeenCalledTimes(3);

        // Call #2 with same key & text skips create and lookup, directly calls fallback POST with same message_id
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-fb-ok',
              conversation_id: 'conv-fb-1',
              text: 'Keyed fallback message',
            },
          }),
        });

        const resumedFallback = await messagingService.sendMessage({
          listingId: '1009487700',
          text: 'Keyed fallback message',
          domain: 'olx.pl',
          idempotencyKey: 'fb-retry-1',
        });

        expect(resumedFallback.threadId).toBe('conv-fb-1');
        expect(resumedFallback.id).toBe('msg-fb-ok');
        expect(mockRequester).toHaveBeenCalledTimes(4);
        const resumedCall = mockRequester.mock.calls[3]![0];
        expect(resumedCall.method).toBe('POST');
        expect(resumedCall.url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-fb-1/messages'
        );
        const resumedMsgId = (
          JSON.parse(resumedCall.body as string) as { message: { message_id: string } }
        ).message.message_id;
        expect(resumedMsgId).toBe(firstFallbackMsgId);

        // 2. Unkeyed 409 -> 500 fallback must NOT skip POST /api/conversations on a subsequent call
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'already exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-fb-unkeyed' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'upstream failure' }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487701',
            text: 'Unkeyed fallback message',
            domain: 'olx.pl',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-unkeyed-fresh',
              conversation_id: 'conv-unkeyed-fresh',
              text: 'Unkeyed fallback message',
            },
          }),
        });

        const subsequentUnkeyed = await messagingService.sendMessage({
          listingId: '1009487701',
          text: 'Unkeyed fallback message',
          domain: 'olx.pl',
        });

        expect(subsequentUnkeyed.id).toBe('msg-unkeyed-fresh');
        expect(mockRequester.mock.calls[7]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
      });

      it('clones cached NormalizedMessage and attachments so caller mutations do not corrupt idempotent cache hits', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-clone-1',
              conversation_id: 'conv-clone-1',
              text: 'Clone check',
              attachments: [{ name: 'photo.jpg', url: 'https://cdn.olx.pl/photo.jpg' }],
            },
          }),
        });

        const first = await messagingService.sendMessage({
          listingId: '1009487702',
          text: 'Clone check',
          domain: 'olx.pl',
          idempotencyKey: 'clone-cache-1',
        });

        // Mutate the returned object and its attachment in place
        first.threadId = 'mutated-thread';
        first.attachments[0]!.url = 'https://mutated.example/evil.jpg';

        const second = await messagingService.sendMessage({
          listingId: '1009487702',
          text: 'Clone check',
          domain: 'olx.pl',
          idempotencyKey: 'clone-cache-1',
        });

        expect(second.threadId).toBe('conv-clone-1');
        expect(second.attachments).toEqual([
          { name: 'photo.jpg', url: 'https://cdn.olx.pl/photo.jpg' },
        ]);
        expect(mockRequester).toHaveBeenCalledTimes(1);
      });

      it('rejects whitespace-only idempotencyKey for both listingId and threadId sends and at the MCP tool layer', async () => {
        await expect(
          messagingService.sendMessage({
            listingId: '1009487710',
            text: 'Hello',
            domain: 'olx.pl',
            idempotencyKey: '   ',
          })
        ).rejects.toMatchObject({
          code: 'INVALID_PARAMETERS',
          message: expect.stringContaining('idempotency_key cannot be empty or whitespace-only'),
        });

        await expect(
          messagingService.sendMessage({
            threadId: 'thread-999',
            text: 'Hello',
            domain: 'olx.pl',
            idempotencyKey: '   ',
          })
        ).rejects.toMatchObject({
          code: 'INVALID_PARAMETERS',
          message: expect.stringContaining('idempotency_key cannot be empty or whitespace-only'),
        });

        expect(mockRequester).not.toHaveBeenCalled();

        const server = new McpServer({ name: 'test-messaging-tools', version: '1.0.0' });
        registerMessagingTools(server, messagingService);
        const sendSpy = vi.spyOn(messagingService, 'sendMessage');
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await server.connect(serverTransport);
        const client = new Client({ name: 'test-client', version: '1.0.0' });
        await client.connect(clientTransport);

        try {
          const listingRes = await client.callTool({
            name: 'send_message',
            arguments: {
              listing_id: '1009487710',
              text: 'Hello',
              domain: 'olx.pl',
              idempotency_key: '   ',
            },
          });
          expect((listingRes as { isError?: boolean }).isError).toBe(true);
          expect(sendSpy).not.toHaveBeenCalled();

          const threadRes = await client.callTool({
            name: 'send_message',
            arguments: {
              thread_id: 'thread-999',
              text: 'Hello',
              domain: 'olx.pl',
              idempotency_key: '   ',
            },
          });
          expect((threadRes as { isError?: boolean }).isError).toBe(true);
          expect(sendSpy).not.toHaveBeenCalled();
          expect(mockRequester).not.toHaveBeenCalled();

          mockRequester.mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'msg-valid-mcp-1',
                conversation_id: 'conv-valid-mcp-1',
                text: 'Hello',
              },
            }),
          });

          const validRes = await client.callTool({
            name: 'send_message',
            arguments: {
              listing_id: '1009487710',
              text: 'Hello',
              domain: 'olx.pl',
              idempotency_key: 'valid-mcp-key-1',
            },
          });
          expect((validRes as { isError?: boolean }).isError).not.toBe(true);
          expect(sendSpy).toHaveBeenCalledTimes(1);
          expect(sendSpy).toHaveBeenCalledWith(
            expect.objectContaining({ idempotencyKey: 'valid-mcp-key-1' })
          );
          expect(mockRequester).toHaveBeenCalledTimes(1);
        } finally {
          sendSpy.mockRestore();
          await client.close();
          await server.close();
        }
      });

      it('rejects mismatched text against active pendingFallback without blocking concurrent or subsequent matching retries', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'already exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-fb-mismatch' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'upstream failure' }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487711',
            text: 'Right text',
            domain: 'olx.pl',
            idempotencyKey: 'fb-mismatch-1',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const firstFallbackMsgId = (
          JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'msg-fb-resumed',
              conversation_id: 'conv-fb-mismatch',
              text: 'Right text',
            },
          }),
        });

        const wrongPromise = messagingService.sendMessage({
          listingId: '1009487711',
          text: 'Wrong text',
          domain: 'olx.pl',
          idempotencyKey: 'fb-mismatch-1',
        });
        const rightPromise = messagingService.sendMessage({
          listingId: '1009487711',
          text: 'Right text',
          domain: 'olx.pl',
          idempotencyKey: 'fb-mismatch-1',
        });

        const [wrongResult, rightResult] = await Promise.allSettled([wrongPromise, rightPromise]);
        expect(wrongResult.status).toBe('rejected');
        if (wrongResult.status === 'rejected') {
          expect(wrongResult.reason).toMatchObject({ code: 'INVALID_PARAMETERS' });
        }
        expect(rightResult.status).toBe('fulfilled');
        if (rightResult.status === 'fulfilled') {
          expect(rightResult.value.threadId).toBe('conv-fb-mismatch');
          expect(rightResult.value.id).toBe('msg-fb-resumed');
          expect(rightResult.value.text).toBe('Right text');
        }

        expect(mockRequester).toHaveBeenCalledTimes(4);
        const resumedCall = mockRequester.mock.calls[3]![0];
        expect(resumedCall.url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-fb-mismatch/messages'
        );
        const resumedMsgId = (
          JSON.parse(resumedCall.body as string) as { message: { message_id: string } }
        ).message.message_id;
        expect(resumedMsgId).toBe(firstFallbackMsgId);
      });

      it('recovers keyed uncertain create attempts via GET /api/conversations and GET .../messages with 0 extra POSTs', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 500,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'gateway error after create' }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487720',
            text: 'Uncertain hit',
            domain: 'olx.pl',
            idempotencyKey: 'uncertain-1',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const call1MsgId = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-uncertain-1' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'srv-msg-uncertain-1',
                  message_id: call1MsgId,
                  text: 'Uncertain hit',
                  created_at: '2026-01-01T00:00:00Z',
                },
              ],
            }),
          });

        const recovered = await messagingService.sendMessage({
          listingId: '1009487720',
          text: 'Uncertain hit',
          domain: 'olx.pl',
          idempotencyKey: 'uncertain-1',
        });

        expect(recovered.threadId).toBe('conv-uncertain-1');
        expect(recovered.id).toBe('srv-msg-uncertain-1');
        expect(recovered.text).toBe('Uncertain hit');
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[1]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
        expect(mockRequester.mock.calls[2]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[2]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-uncertain-1/messages'
        );
        expect(mockRequester.mock.calls[2]![0].searchParams).toEqual({ offset: 0, limit: 20 });
        expect(
          (mockRequester.mock.calls[2]![0].headers as Record<string, string>)['X-Api-Version']
        ).toBe('2');
      });

      it('keeps unconfirmed uncertain create attempts uncertain with 502 and confirms on a later retry without re-POSTing', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 500,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'gateway timeout on existing conversation' }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487725',
            text: 'Uncertain unconfirmed',
            domain: 'olx.pl',
            idempotencyKey: 'uncertain-unconfirmed-1',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const unconfirmedMsgId = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-existing-1' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'older-msg-1',
                  message_id: 'older-client-msg-1',
                  text: 'Previous message',
                },
              ],
            }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487725',
            text: 'Uncertain unconfirmed',
            domain: 'olx.pl',
            idempotencyKey: 'uncertain-unconfirmed-1',
          })
        ).rejects.toMatchObject({
          statusCode: 502,
          message: expect.stringContaining('could not be confirmed; keeping operation uncertain'),
        });

        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[2]![0].method).toBe('GET');

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-existing-1' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'srv-msg-confirmed-later',
                  message_id: unconfirmedMsgId,
                  text: 'Uncertain unconfirmed',
                },
              ],
            }),
          });

        const confirmedLater = await messagingService.sendMessage({
          listingId: '1009487725',
          text: 'Uncertain unconfirmed',
          domain: 'olx.pl',
          idempotencyKey: 'uncertain-unconfirmed-1',
        });
        expect(confirmedLater.threadId).toBe('conv-existing-1');
        expect(confirmedLater.id).toBe('srv-msg-confirmed-later');
        expect(mockRequester).toHaveBeenCalledTimes(5);
        expect(mockRequester.mock.calls[3]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[4]![0].method).toBe('GET');
      });

      it('retries POST with original message_id after keyed 500 when no conversation exists', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'upstream error before create' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487721',
            text: 'Uncertain miss',
            domain: 'olx.pl',
            idempotencyKey: 'uncertain-2',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const call1MsgId = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: call1MsgId,
              conversation_id: 'conv-uncertain-2',
              text: 'Uncertain miss',
            },
          }),
        });

        const retried = await messagingService.sendMessage({
          listingId: '1009487721',
          text: 'Uncertain miss',
          domain: 'olx.pl',
          idempotencyKey: 'uncertain-2',
        });

        expect(retried.threadId).toBe('conv-uncertain-2');
        expect(retried.id).toBe(call1MsgId);
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[2]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[2]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
        const call2MsgId = (
          JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;
        expect(call2MsgId).toBe(call1MsgId);
      });

      it('sends unkeyed call after 500 directly with a fresh message_id without reconciliation GET', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'unkeyed 500' }),
          })
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'msg-unkeyed-fresh-2',
                conversation_id: 'conv-unkeyed-fresh-2',
                text: 'Unkeyed 500',
              },
            }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487722',
            text: 'Unkeyed 500',
            domain: 'olx.pl',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const unkeyedMsgId1 = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        const unkeyedRes = await messagingService.sendMessage({
          listingId: '1009487722',
          text: 'Unkeyed 500',
          domain: 'olx.pl',
        });

        expect(unkeyedRes.threadId).toBe('conv-unkeyed-fresh-2');
        expect(mockRequester).toHaveBeenCalledTimes(2);
        expect(mockRequester.mock.calls[1]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[1]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
        const unkeyedMsgId2 = (
          JSON.parse(mockRequester.mock.calls[1]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;
        expect(unkeyedMsgId2).not.toBe(unkeyedMsgId1);
      });

      it('preserves uncertain status and adoptedReconcileThreadId across 401 during GET .../messages even if pendingCreateAttempts expires', async () => {
        vi.useFakeTimers();
        try {
          const baseTime = Date.now();
          vi.setSystemTime(baseTime);

          await authStorage.saveTokens({
            domain: 'olx.pl',
            accessToken: validToken,
            refreshToken: 'test-refresh-token',
            tokenType: 'Bearer',
            expiresAt: baseTime + 3600_000,
            obtainedAt: baseTime,
          });

          mockRequester.mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'initial 500' }),
          });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487732',
              text: 'Reconcile across 401',
              domain: 'olx.pl',
              idempotencyKey: 'reconcile-401-ttl-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const adoptedM1 = (
            JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;

          vi.setSystemTime(baseTime + 299_000);

          mockRequester
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [{ id: 'conv-reconcile-401' }] }),
            })
            .mockResolvedValueOnce({
              statusCode: 401,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'expired access token' }),
            })
            .mockImplementationOnce(async (req) => {
              expect(req.url).toContain('/oauth/token');
              vi.setSystemTime(baseTime + 301_000);
              return {
                statusCode: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  access_token: 'refreshed-access-token',
                  refresh_token: 'refreshed-refresh-token',
                  expires_in: 3600,
                }),
              };
            })
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: [
                  {
                    id: 'srv-msg-reconcile-401',
                    message_id: adoptedM1,
                    text: 'Reconcile across 401',
                  },
                ],
              }),
            });

          const result = await messagingService.sendMessage({
            listingId: '1009487732',
            text: 'Reconcile across 401',
            domain: 'olx.pl',
            idempotencyKey: 'reconcile-401-ttl-1',
          });

          expect(result.threadId).toBe('conv-reconcile-401');
          expect(result.id).toBe('srv-msg-reconcile-401');
          expect(mockRequester).toHaveBeenCalledTimes(5);
          expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[1]![0].url).toBe(
            'https://api.chat.olx.pl/api/conversations'
          );
          expect(mockRequester.mock.calls[2]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[2]![0].url).toBe(
            'https://api.chat.olx.pl/api/conversations/conv-reconcile-401/messages'
          );
          expect(mockRequester.mock.calls[4]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[4]![0].url).toBe(
            'https://api.chat.olx.pl/api/conversations/conv-reconcile-401/messages'
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it('marks 201 response containing an error field as uncertain and reconciles cleanly via GETs on retry', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: { detail: 'temporary failure' } }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487733',
            text: 'Error body 201',
            domain: 'olx.pl',
            idempotencyKey: 'error-body-201-1',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 201,
          message: expect.stringContaining('error body with a 2xx status'),
        });

        const originalMsgId = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-error-body-201' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'srv-msg-error-body-201',
                  message_id: originalMsgId,
                  text: 'Error body 201',
                },
              ],
            }),
          });

        const recovered = await messagingService.sendMessage({
          listingId: '1009487733',
          text: 'Error body 201',
          domain: 'olx.pl',
          idempotencyKey: 'error-body-201-1',
        });

        expect(recovered.threadId).toBe('conv-error-body-201');
        expect(recovered.id).toBe('srv-msg-error-body-201');
        expect(recovered.text).toBe('Error body 201');
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[1]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
        expect(mockRequester.mock.calls[2]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[2]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-error-body-201/messages'
        );
      });

      it('retains adopted message_id across 401 retry even if pendingCreateAttempts expires before retry', async () => {
        vi.useFakeTimers();
        try {
          const baseTime = Date.now();
          vi.setSystemTime(baseTime);

          // Ensure stored token expires well after our 5-minute TTL advance
          await authStorage.saveTokens({
            domain: 'olx.pl',
            accessToken: validToken,
            refreshToken: 'test-refresh-token',
            tokenType: 'Bearer',
            expiresAt: baseTime + 3600_000,
            obtainedAt: baseTime,
          });

          // Call #1 fails 500, recording pendingCreateAttempts (status: 'uncertain', expiresAt: baseTime + 300_000)
          mockRequester.mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'initial 500' }),
          });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487730',
              text: 'Retain across 401',
              domain: 'olx.pl',
              idempotencyKey: 'retain-401-ttl-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const adoptedM1 = (
            JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;

          // Advance right up to 1s before pendingCreateAttempts expiry
          vi.setSystemTime(baseTime + 299_000);

          // Call #2: GET /api/conversations -> [], POST -> 401, OAuth refresh advances clock past TTL,
          // then retry POST must STILL use adoptedM1 instead of generating a new UUID.
          mockRequester
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [] }),
            })
            .mockResolvedValueOnce({
              statusCode: 401,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'expired access token' }),
            })
            .mockImplementationOnce(async (req) => {
              expect(req.url).toContain('/oauth/token');
              // Expire pendingCreateAttempts during the 401 token refresh
              vi.setSystemTime(baseTime + 301_000);
              return {
                statusCode: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  access_token: 'refreshed-access-token',
                  refresh_token: 'refreshed-refresh-token',
                  expires_in: 3600,
                }),
              };
            })
            .mockResolvedValueOnce({
              statusCode: 201,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: {
                  id: adoptedM1,
                  conversation_id: 'conv-401-retained',
                  text: 'Retain across 401',
                },
              }),
            });

          const result = await messagingService.sendMessage({
            listingId: '1009487730',
            text: 'Retain across 401',
            domain: 'olx.pl',
            idempotencyKey: 'retain-401-ttl-1',
          });

          expect(result.threadId).toBe('conv-401-retained');
          expect(result.id).toBe(adoptedM1);
          expect(mockRequester).toHaveBeenCalledTimes(5);

          const firstRetryPostMsgId = (
            JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          const post401RetryMsgId = (
            JSON.parse(mockRequester.mock.calls[4]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          expect(firstRetryPostMsgId).toBe(adoptedM1);
          expect(post401RetryMsgId).toBe(adoptedM1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('treats malformed JSON with HTTP 201 on POST /api/conversations as uncertain and reconciles via GETs on retry', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: '{malformed-json',
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487731',
            text: 'Malformed 201',
            domain: 'olx.pl',
            idempotencyKey: 'malformed-201-1',
          })
        ).rejects.toMatchObject({
          statusCode: 201,
          message: expect.stringContaining('Failed to parse JSON'),
        });

        const originalMsgId = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-malformed-201' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'srv-msg-malformed-201',
                  message_id: originalMsgId,
                  text: 'Malformed 201',
                },
              ],
            }),
          });

        const recovered = await messagingService.sendMessage({
          listingId: '1009487731',
          text: 'Malformed 201',
          domain: 'olx.pl',
          idempotencyKey: 'malformed-201-1',
        });

        expect(recovered.threadId).toBe('conv-malformed-201');
        expect(recovered.id).toBe('srv-msg-malformed-201');
        expect(recovered.text).toBe('Malformed 201');
        expect(mockRequester).toHaveBeenCalledTimes(3);
        expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[1]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations'
        );
        expect(mockRequester.mock.calls[2]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[2]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-malformed-201/messages'
        );
      });

      it('preserves a fresh uncertain TTL window when replaying after an empty GET /api/conversations lookup', async () => {
        vi.useFakeTimers();
        try {
          const baseTime = Date.now();
          vi.setSystemTime(baseTime);

          await authStorage.saveTokens({
            domain: 'olx.pl',
            accessToken: validToken,
            refreshToken: 'test-refresh-token',
            tokenType: 'Bearer',
            expiresAt: baseTime + 3600_000,
            obtainedAt: baseTime,
          });

          mockRequester.mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'initial 500' }),
          });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487734',
              text: 'Replay TTL preserved',
              domain: 'olx.pl',
              idempotencyKey: 'replay-ttl-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const originalMsgId = (
            JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;

          vi.setSystemTime(baseTime + 299_000);

          mockRequester
            .mockImplementationOnce(async () => {
              // Original 300s TTL expires while awaiting empty GET /api/conversations
              vi.setSystemTime(baseTime + 301_000);
              return {
                statusCode: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ data: [] }),
              };
            })
            .mockImplementationOnce(async () => {
              // Replayed POST fails past second 601, renewing uncertain TTL from failure time
              vi.advanceTimersByTime(301_000);
              return {
                statusCode: 500,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ error: 'replayed POST 500' }),
              };
            });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487734',
              text: 'Replay TTL preserved',
              domain: 'olx.pl',
              idempotencyKey: 'replay-ttl-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const replayedPostMsgId = (
            JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          expect(replayedPostMsgId).toBe(originalMsgId);

          // Advance within 5 minutes of the late failure (well past second 601)
          vi.advanceTimersByTime(120_000);

          mockRequester
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [{ id: 'conv-replay-ttl-1' }] }),
            })
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: [
                  {
                    id: 'srv-msg-replay-ttl-1',
                    message_id: originalMsgId,
                    text: 'Replay TTL preserved',
                  },
                ],
              }),
            });

          const recovered = await messagingService.sendMessage({
            listingId: '1009487734',
            text: 'Replay TTL preserved',
            domain: 'olx.pl',
            idempotencyKey: 'replay-ttl-1',
          });

          expect(recovered.threadId).toBe('conv-replay-ttl-1');
          expect(recovered.id).toBe('srv-msg-replay-ttl-1');
          expect(recovered.text).toBe('Replay TTL preserved');
          expect(mockRequester).toHaveBeenCalledTimes(5);
          expect(mockRequester.mock.calls[3]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[4]![0].method).toBe('GET');
        } finally {
          vi.useRealTimers();
        }
      });

      it('rejects HTTP 200 error or invalid envelope on GET /api/conversations with 502 instead of re-POSTing, then reconciles on retry', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 500,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'initial 500' }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487735',
            text: 'Lookup error preserves uncertain',
            domain: 'olx.pl',
            idempotencyKey: 'lookup-error-502-1',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const originalMsgId = (
          JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: { detail: 'temporary failure' }, data: [] }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487735',
            text: 'Lookup error preserves uncertain',
            domain: 'olx.pl',
            idempotencyKey: 'lookup-error-502-1',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 502,
        });
        expect(mockRequester).toHaveBeenCalledTimes(2);

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487735',
            text: 'Lookup error preserves uncertain',
            domain: 'olx.pl',
            idempotencyKey: 'lookup-error-502-1',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 502,
        });
        expect(mockRequester).toHaveBeenCalledTimes(3);

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [{}] }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487735',
            text: 'Lookup error preserves uncertain',
            domain: 'olx.pl',
            idempotencyKey: 'lookup-error-502-1',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 502,
        });
        expect(mockRequester).toHaveBeenCalledTimes(4);

        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-lookup-err-1' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 'srv-msg-lookup-err-1',
                  message_id: originalMsgId,
                  text: 'Lookup error preserves uncertain',
                },
              ],
            }),
          });

        const recovered = await messagingService.sendMessage({
          listingId: '1009487735',
          text: 'Lookup error preserves uncertain',
          domain: 'olx.pl',
          idempotencyKey: 'lookup-error-502-1',
        });

        expect(recovered.threadId).toBe('conv-lookup-err-1');
        expect(recovered.id).toBe('srv-msg-lookup-err-1');
        expect(mockRequester).toHaveBeenCalledTimes(6);
        expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[2]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[3]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[4]![0].method).toBe('GET');
        expect(mockRequester.mock.calls[5]![0].method).toBe('GET');
      });

      it('throws OlxApiError(201) and preserves pendingFallbackSends when fallback POST returns HTTP 200 with an error body', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'conversation already exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-fb-err-200' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: { detail: 'temporary failure' } }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487736',
            text: 'Fallback error 200',
            domain: 'olx.pl',
            idempotencyKey: 'fallback-err-200-1',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 201,
          message: expect.stringContaining('error body with a 2xx status on fallback send'),
        });

        const firstFallbackMsgId = (
          JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'srv-msg-fb-err-ok',
              conversation_id: 'conv-fb-err-200',
              text: 'Fallback error 200',
            },
          }),
        });

        const resumed = await messagingService.sendMessage({
          listingId: '1009487736',
          text: 'Fallback error 200',
          domain: 'olx.pl',
          idempotencyKey: 'fallback-err-200-1',
        });

        expect(resumed.threadId).toBe('conv-fb-err-200');
        expect(resumed.id).toBe('srv-msg-fb-err-ok');
        expect(mockRequester).toHaveBeenCalledTimes(4);
        expect(mockRequester.mock.calls[3]![0].method).toBe('POST');
        expect(mockRequester.mock.calls[3]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-fb-err-200/messages'
        );
        const replayedFallbackMsgId = (
          JSON.parse(mockRequester.mock.calls[3]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;
        expect(replayedFallbackMsgId).toBe(firstFallbackMsgId);
      });

      it('preserves and renews keyed pendingFallbackSends when resumed fallback POST fails late with HTTP 200 error body past initial TTL', async () => {
        vi.useFakeTimers();
        try {
          const baseTime = Date.now();
          vi.setSystemTime(baseTime);

          await authStorage.saveTokens({
            domain: 'olx.pl',
            accessToken: validToken,
            refreshToken: 'test-refresh-token',
            tokenType: 'Bearer',
            expiresAt: baseTime + 3600_000,
            obtainedAt: baseTime,
          });

          mockRequester
            .mockResolvedValueOnce({
              statusCode: 409,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'conversation already exists' }),
            })
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [{ id: 'conv-fb-2xx-err' }] }),
            })
            .mockResolvedValueOnce({
              statusCode: 500,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'initial fallback 500' }),
            });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487737',
              text: 'Fallback late 2xx error',
              domain: 'olx.pl',
              idempotencyKey: 'fallback-late-2xx-err-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const firstFallbackMsgId = (
            JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;

          // Resume fallback at second 299, then advance past initial 300s TTL before 200-error arrives
          vi.setSystemTime(baseTime + 299_000);
          mockRequester.mockImplementationOnce(async () => {
            vi.advanceTimersByTime(3_000);
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: { detail: 'temporary failure' } }),
            };
          });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487737',
              text: 'Fallback late 2xx error',
              domain: 'olx.pl',
              idempotencyKey: 'fallback-late-2xx-err-1',
            })
          ).rejects.toMatchObject({
            name: 'OlxApiError',
            statusCode: 201,
            message: expect.stringContaining('error body with a 2xx status on fallback send'),
          });

          const resumedFallbackMsgId = (
            JSON.parse(mockRequester.mock.calls[3]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          expect(resumedFallbackMsgId).toBe(firstFallbackMsgId);

          // Retry at second 361 (well past initial 300s TTL) -> skips POST /api/conversations
          vi.setSystemTime(baseTime + 361_000);
          mockRequester.mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'srv-msg-fb-late-2xx-ok',
                conversation_id: 'conv-fb-2xx-err',
                text: 'Fallback late 2xx error',
              },
            }),
          });

          const recovered = await messagingService.sendMessage({
            listingId: '1009487737',
            text: 'Fallback late 2xx error',
            domain: 'olx.pl',
            idempotencyKey: 'fallback-late-2xx-err-1',
          });

          expect(recovered.threadId).toBe('conv-fb-2xx-err');
          expect(recovered.id).toBe('srv-msg-fb-late-2xx-ok');
          expect(mockRequester).toHaveBeenCalledTimes(5);
          expect(mockRequester.mock.calls[4]![0].method).toBe('POST');
          expect(mockRequester.mock.calls[4]![0].url).toBe(
            'https://api.chat.olx.pl/api/conversations/conv-fb-2xx-err/messages'
          );
          const finalFallbackMsgId = (
            JSON.parse(mockRequester.mock.calls[4]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          expect(finalFallbackMsgId).toBe(firstFallbackMsgId);
        } finally {
          vi.useRealTimers();
        }
      });

      it('renews keyed pendingFallbackSends on 401 when token refresh fails late at second 301 so retry at second 361 resumes without re-POSTing /api/conversations', async () => {
        vi.useFakeTimers();
        try {
          const baseTime = Date.now();
          vi.setSystemTime(baseTime);

          await authStorage.saveTokens({
            domain: 'olx.pl',
            accessToken: validToken,
            refreshToken: 'test-refresh-token',
            tokenType: 'Bearer',
            expiresAt: baseTime + 3600_000,
            obtainedAt: baseTime,
          });

          mockRequester
            .mockResolvedValueOnce({
              statusCode: 409,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'conversation already exists' }),
            })
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [{ id: 'conv-fb-401' }] }),
            })
            .mockResolvedValueOnce({
              statusCode: 500,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'initial fallback 500' }),
            });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487738',
              text: 'Fallback 401 renewal',
              domain: 'olx.pl',
              idempotencyKey: 'fallback-401-renew-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const firstFallbackMsgId = (
            JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;

          // Resume near TTL expiry (second 299), then hit 401 at second 301 and fail token refresh
          vi.setSystemTime(baseTime + 299_000);
          mockRequester
            .mockImplementationOnce(async () => {
              vi.advanceTimersByTime(2_000);
              return {
                statusCode: 401,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ error: 'unauthorized' }),
              };
            })
            .mockResolvedValueOnce({
              statusCode: 500,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ error: 'token refresh failed' }),
            });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487738',
              text: 'Fallback 401 renewal',
              domain: 'olx.pl',
              idempotencyKey: 'fallback-401-renew-1',
            })
          ).rejects.toBeInstanceOf(OlxAuthError);

          expect(mockRequester.mock.calls[4]![0].url).toContain('/oauth/token');
          const secondAttemptFallbackMsgId = (
            JSON.parse(mockRequester.mock.calls[3]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          expect(secondAttemptFallbackMsgId).toBe(firstFallbackMsgId);

          // Retry at second 361 (well past initial 300s TTL) -> still resumes saved threadId + fallbackMessageId
          vi.setSystemTime(baseTime + 361_000);
          mockRequester.mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: 'srv-msg-fb-401-ok',
                conversation_id: 'conv-fb-401',
                text: 'Fallback 401 renewal',
              },
            }),
          });

          const recovered = await messagingService.sendMessage({
            listingId: '1009487738',
            text: 'Fallback 401 renewal',
            domain: 'olx.pl',
            idempotencyKey: 'fallback-401-renew-1',
          });

          expect(recovered.threadId).toBe('conv-fb-401');
          expect(recovered.id).toBe('srv-msg-fb-401-ok');
          expect(mockRequester).toHaveBeenCalledTimes(6);
          expect(mockRequester.mock.calls[5]![0].method).toBe('POST');
          expect(mockRequester.mock.calls[5]![0].url).toBe(
            'https://api.chat.olx.pl/api/conversations/conv-fb-401/messages'
          );
          const finalFallbackMsgId = (
            JSON.parse(mockRequester.mock.calls[5]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;
          expect(finalFallbackMsgId).toBe(firstFallbackMsgId);
        } finally {
          vi.useRealTimers();
        }
      });

      it('preserves keyed pendingFallbackSends when an uncertain fallback send later hits 429', async () => {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 409,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'conversation already exists' }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [{ id: 'conv-fb-429' }] }),
          })
          .mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'initial fallback 500' }),
          });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487739',
            text: 'Fallback 429 after uncertain',
            domain: 'olx.pl',
            idempotencyKey: 'fallback-429-1',
          })
        ).rejects.toMatchObject({ statusCode: 500 });

        const firstFallbackMsgId = (
          JSON.parse(mockRequester.mock.calls[2]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;

        mockRequester.mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ error: 'too many requests' }),
        });

        await expect(
          messagingService.sendMessage({
            listingId: '1009487739',
            text: 'Fallback 429 after uncertain',
            domain: 'olx.pl',
            idempotencyKey: 'fallback-429-1',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 429,
        });

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 'srv-msg-fb-429-ok',
              conversation_id: 'conv-fb-429',
              text: 'Fallback 429 after uncertain',
            },
          }),
        });

        const recovered = await messagingService.sendMessage({
          listingId: '1009487739',
          text: 'Fallback 429 after uncertain',
          domain: 'olx.pl',
          idempotencyKey: 'fallback-429-1',
        });

        expect(recovered.threadId).toBe('conv-fb-429');
        expect(recovered.id).toBe('srv-msg-fb-429-ok');
        expect(mockRequester).toHaveBeenCalledTimes(5);
        expect(mockRequester.mock.calls[3]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-fb-429/messages'
        );
        expect(mockRequester.mock.calls[4]![0].url).toBe(
          'https://api.chat.olx.pl/api/conversations/conv-fb-429/messages'
        );
        const thirdAttemptFallbackMsgId = (
          JSON.parse(mockRequester.mock.calls[4]![0].body as string) as {
            message: { message_id: string };
          }
        ).message.message_id;
        expect(thirdAttemptFallbackMsgId).toBe(firstFallbackMsgId);
      });

      it('renews owned uncertain create record when late malformed lookup fails past TTL so retry at second 361 reconciles with original message_id', async () => {
        vi.useFakeTimers();
        try {
          const baseTime = Date.now();
          vi.setSystemTime(baseTime);

          await authStorage.saveTokens({
            domain: 'olx.pl',
            accessToken: validToken,
            refreshToken: 'test-refresh-token',
            tokenType: 'Bearer',
            expiresAt: baseTime + 3600_000,
            obtainedAt: baseTime,
          });

          mockRequester.mockResolvedValueOnce({
            statusCode: 500,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: 'initial 500' }),
          });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487740',
              text: 'Late malformed lookup renewal',
              domain: 'olx.pl',
              idempotencyKey: 'late-lookup-renew-1',
            })
          ).rejects.toMatchObject({ statusCode: 500 });

          const originalMsgId = (
            JSON.parse(mockRequester.mock.calls[0]![0].body as string) as {
              message: { message_id: string };
            }
          ).message.message_id;

          vi.setSystemTime(baseTime + 299_000);
          mockRequester.mockImplementationOnce(async () => {
            vi.advanceTimersByTime(3_000);
            return {
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [{}] }),
            };
          });

          await expect(
            messagingService.sendMessage({
              listingId: '1009487740',
              text: 'Late malformed lookup renewal',
              domain: 'olx.pl',
              idempotencyKey: 'late-lookup-renew-1',
            })
          ).rejects.toMatchObject({
            name: 'OlxApiError',
            statusCode: 502,
          });

          // Retry at second 361 (well past initial 300s TTL) -> retains original activeMessageId & reconciles with 0 duplicate POSTs
          vi.setSystemTime(baseTime + 361_000);
          mockRequester
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ data: [{ id: 'conv-late-lookup-1' }] }),
            })
            .mockResolvedValueOnce({
              statusCode: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                data: [
                  {
                    id: 'srv-msg-late-lookup-1',
                    message_id: originalMsgId,
                    text: 'Late malformed lookup renewal',
                  },
                ],
              }),
            });

          const recovered = await messagingService.sendMessage({
            listingId: '1009487740',
            text: 'Late malformed lookup renewal',
            domain: 'olx.pl',
            idempotencyKey: 'late-lookup-renew-1',
          });

          expect(recovered.threadId).toBe('conv-late-lookup-1');
          expect(recovered.id).toBe('srv-msg-late-lookup-1');
          expect(recovered.text).toBe('Late malformed lookup renewal');
          expect(mockRequester).toHaveBeenCalledTimes(4);
          expect(mockRequester.mock.calls[1]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[2]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[3]![0].method).toBe('GET');
          expect(mockRequester.mock.calls[3]![0].url).toBe(
            'https://api.chat.olx.pl/api/conversations/conv-late-lookup-1/messages'
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not reuse conversation UUID as message id when POST /api/conversations returns { data: { id: "<conv-uuid>" } }', async () => {
        const convUuid = 'b7431d89-9f59-481a-be55-67e16be268f5';
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 201,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: convUuid,
                text: 'Czy aktualne?',
                created_at: '2026-11-23T12:00:00Z',
              },
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [{ id: convUuid }],
            }),
          });

        const sent = await messagingService.sendMessage({
          listingId: '1113674870',
          text: 'Czy aktualne?',
          domain: 'olx.pl',
        });

        const sentBody = JSON.parse(String(mockRequester.mock.calls[0]![0].body)) as {
          message: { message_id: string };
        };
        expect(sent.threadId).toBe(convUuid);
        expect(sent.id).toBe(sentBody.message.message_id);
        expect(sent.id).not.toBe(convUuid);
      });

      it('routes UUID thread_id in sendMessage to U2U POST /api/conversations/{uuid}/messages and rejects 2xx error payloads', async () => {
        const convUuid = 'b7431d89-9f59-481a-be55-67e16be268f5';
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: {
                id: convUuid,
                text: 'Follow-up via UUID',
              },
            }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              error: { code: 'THREAD_CLOSED', message: 'Cannot send message' },
            }),
          });

        const sent = await messagingService.sendMessage({
          threadId: convUuid,
          text: 'Follow-up via UUID',
          domain: 'olx.pl',
        });

        const callArgs = mockRequester.mock.calls[0]![0];
        expect(callArgs.url).toBe(
          `https://api.chat.olx.pl/api/conversations/${convUuid}/messages`
        );
        expect(callArgs.method).toBe('POST');
        expect(callArgs.followRedirect).toBe(false);
        const body = JSON.parse(String(callArgs.body)) as {
          message: { text: string; message_id: string; attachments: unknown[] };
        };
        expect(body.message.text).toBe('Follow-up via UUID');
        expect(sent.threadId).toBe(convUuid);
        expect(sent.id).toBe(body.message.message_id);
        expect(sent.id).not.toBe(convUuid);

        await expect(
          messagingService.sendMessage({
            threadId: convUuid,
            text: 'Second follow-up',
            domain: 'olx.pl',
          })
        ).rejects.toMatchObject({
          name: 'OlxApiError',
          statusCode: 201,
        });
      });

      it('supports dry_run: true on threads (Partner numeric & U2U UUID) and listings (numeric, URL, slug) with zero network or token refresh calls', async () => {
        // 1. Expired access token WITH refresh token -> must report readyToSend: true + warning, WITHOUT refreshing
        await authStorage.saveTokens({
          domain: 'olx.pl',
          accessToken: 'expired-dry-run-token',
          refreshToken: 'refresh-dry-run-token',
          tokenType: 'Bearer',
          expiresAt: Date.now() - 60_000,
          obtainedAt: Date.now() - 3_600_000,
        });

        const partnerPreview = await messagingService.sendMessage({
          threadId: '445566',
          text: '  Hello thread  ',
          domain: 'olx.pl',
          dryRun: true,
        });
        expect(partnerPreview).toEqual({
          dryRun: true,
          domain: 'olx.pl',
          targetType: 'thread',
          targetId: '445566',
          endpoint: 'https://www.olx.pl/api/partner/threads/445566/messages',
          messageText: 'Hello thread',
          authenticated: true,
          supportsAuth: true,
          readyToSend: true,
          warnings: [
            expect.stringContaining('expired and will be refreshed'),
          ],
        });

        const uuid = 'b7431d89-9f59-481a-be55-67e16be268f5';
        const uuidPreview = await messagingService.sendMessage({
          threadId: uuid,
          text: 'UUID preview',
          domain: 'olx.pl',
          dryRun: true,
        });
        expect(uuidPreview.endpoint).toBe(
          `https://api.chat.olx.pl/api/conversations/${uuid}/messages`
        );

        // 2. Listing URL detects target domain (olx.ro), extracts numeric ID, and preserves idempotencyKey without mutating maps
        const urlPreview = await messagingService.sendMessage({
          listingId: 'https://www.olx.ro/d/oferta/laptop-IDabc-iid-778899.html',
          text: 'Preview msg A',
          domain: 'olx.pl',
          idempotencyKey: 'dry-run-key-1',
          dryRun: true,
        });
        expect(urlPreview).toMatchObject({
          dryRun: true,
          domain: 'olx.ro',
          targetType: 'listing',
          targetId: '778899',
          endpoint: 'https://api.chat.olx.ro/api/conversations',
          messageText: 'Preview msg A',
          idempotencyKey: 'dry-run-key-1',
          authenticated: false,
          supportsAuth: true,
          readyToSend: false,
        });
        expect(urlPreview.warnings[0]).toContain('Not authenticated for olx.ro');

        // 3. Slug URL without embedded numeric ID adds resolution warning and makes zero HTTP calls
        const slugPreview = await messagingService.previewSendMessage({
          listingId: 'https://www.olx.pl/d/oferta/thinkpad-t480-CID99-IDslug123.html',
          text: 'Slug preview',
          domain: 'olx.pl',
        });
        expect(slugPreview.targetId).toBe(
          'https://www.olx.pl/d/oferta/thinkpad-t480-CID99-IDslug123.html'
        );
        expect(slugPreview.warnings.some((w) => w.includes('not directly embedded'))).toBe(true);

        // 4. Unsupported auth domain (olx.in) reports supportsAuth: false, readyToSend: false
        const panameraPreview = await messagingService.sendMessage({
          listingId: '123456',
          text: 'India preview',
          domain: 'olx.in',
          dryRun: true,
        });
        expect(panameraPreview.supportsAuth).toBe(false);
        expect(panameraPreview.readyToSend).toBe(false);
        expect(panameraPreview.warnings.some((w) => w.includes('not supported'))).toBe(true);

        // Zero network calls were made across all dry_run previews (no token refresh, no resolveOfferId, no POST)
        expect(mockRequester).not.toHaveBeenCalled();
      });

      it('dry_run: true validates parameters and never reads or mutates idempotency maps', async () => {
        await expect(
          messagingService.sendMessage({
            listingId: '1009487601',
            text: '   ',
            dryRun: true,
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        await expect(
          messagingService.sendMessage({
            text: 'Missing target',
            dryRun: true,
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        await expect(
          messagingService.sendMessage({
            threadId: '123',
            listingId: '456',
            text: 'Both targets',
            dryRun: true,
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        await expect(
          messagingService.sendMessage({
            threadId: '123',
            text: 'Key on thread',
            idempotencyKey: 'bad-key',
            dryRun: true,
          })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMETERS' });

        // Run dry_run with key 'shared-preview-key' and text 'Text A' -> must NOT populate idempotency maps
        await messagingService.sendMessage({
          listingId: '1009487699',
          text: 'Text A',
          domain: 'olx.pl',
          idempotencyKey: 'shared-preview-key',
          dryRun: true,
        });

        // Real send with same key and different 'Text B' must succeed without conflict
        mockRequester.mockResolvedValueOnce({
          statusCode: 201,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: { id: 'real-msg-1', conversation_id: 'conv-real-1', text: 'Text B' },
          }),
        });
        const realSent = await messagingService.sendMessage({
          listingId: '1009487699',
          text: 'Text B',
          domain: 'olx.pl',
          idempotencyKey: 'shared-preview-key',
        });
        expect(realSent.id).toBe('real-msg-1');

        // Subsequent dry_run with different 'Text C' on the same key must NOT read/conflict with completedIdempotentSends
        const postSendPreview = await messagingService.sendMessage({
          listingId: '1009487699',
          text: 'Text C',
          domain: 'olx.pl',
          idempotencyKey: 'shared-preview-key',
          dryRun: true,
        });
        expect(postSendPreview.dryRun).toBe(true);
        expect(postSendPreview.messageText).toBe('Text C');
        expect(mockRequester).toHaveBeenCalledTimes(1);
      });
    });
  });
});
