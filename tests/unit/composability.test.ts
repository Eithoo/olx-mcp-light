import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AdapterRegistry,
  AtlasV1Adapter,
  AuthManager,
  AuthStorage,
  createOlxMcpServer,
  extractPrerenderedOfferDetails,
  FavoritesService,
  MessagingService,
  normalizeItemCondition,
  normalizeToolPrefix,
  OlxError,
  OlxHttpClient,
  PanameraAdapter,
  registerAuthTools,
  registerFavoritesTools,
  registerHealthTools,
  registerMessagingTools,
  registerSearchTools,
  toBasicSearchResult,
  type BasicListingSummary,
  type BasicSearchResult,
  type DomainSearchError,
  type DomainSearchSummary,
  type HttpRequester,
  type ItemCondition,
  type MultiRegionSearchParams,
  type NormalizedFavoritesResult,
  type NormalizedListingDetails,
  type NormalizedListingSummary,
  type NormalizedMultiSearchResult,
  type NormalizedSearchResult,
  type NormalizedThreadMessagesResult,
  type OlxPlatform,
  type SearchListingsParams,
} from '../../src/index.js';
import type { AtlasOffer, PanameraItem } from '../../src/types/api.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Multi-Platform & Library Composability (PR 3)', () => {
  let tempAuthDir: string;
  let tempAuthPath: string;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;

  beforeEach(async () => {
    tempAuthDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-composability-'));
    tempAuthPath = path.join(tempAuthDir, 'auth.json');
    mockRequester = vi.fn<HttpRequester>();
  });

  afterEach(async () => {
    try {
      await fs.rm(tempAuthDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('Composable createOlxMcpServer({ server, toolPrefix })', () => {
    it('composes all 15 OLX tools onto an external McpServer with toolPrefix alongside existing tools', async () => {
      const hostServer = new McpServer({ name: 'multi-platform-host', version: '2.0.0' });
      hostServer.registerTool(
        'vinted_search',
        {
          title: 'Vinted Search',
          description: 'Mock external platform tool to verify multi-platform composition',
          inputSchema: { query: z.string() },
        },
        async ({ query }) => ({
          content: [{ type: 'text', text: JSON.stringify({ platform: 'vinted', query }) }],
        })
      );

      const ctx = createOlxMcpServer({
        server: hostServer,
        toolPrefix: 'olx_',
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });

      expect(ctx.server).toBe(hostServer);

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await hostServer.connect(serverTransport);
      const client = new Client({ name: 'composed-client', version: '1.0.0' });
      await client.connect(clientTransport);

      try {
        const listed = await client.listTools();
        const names = listed.tools.map((tool) => tool.name);

        expect(names).toHaveLength(16);
        expect(names).toContain('vinted_search');
        for (const baseName of [
          'login_start',
          'login_complete',
          'get_auth_status',
          'logout',
          'search_listings_basic',
          'search_listings',
          'get_listing_details',
          'get_seller_listings',
          'list_favorites',
          'add_favorite',
          'remove_favorite',
          'list_messages',
          'read_thread',
          'send_message',
          'check_health',
        ]) {
          expect(names).toContain(`olx_${baseName}`);
        }

        const toolsByName = new Map(listed.tools.map((tool) => [tool.name, tool]));
        expect(toolsByName.get('olx_search_listings_basic')?.description).toContain(
          'olx_search_listings'
        );
        expect(toolsByName.get('olx_list_messages')?.description).toContain(
          'olx_get_listing_details'
        );
        const readThreadProps = (
          toolsByName.get('olx_read_thread')?.inputSchema as {
            properties?: Record<string, { description?: string }>;
          }
        )?.properties;
        expect(readThreadProps?.thread_id?.description).toContain('olx_list_messages');
        expect(readThreadProps?.thread_id?.description).toContain('olx_send_message');
        const sendMessageProps = (
          toolsByName.get('olx_send_message')?.inputSchema as {
            properties?: Record<string, { description?: string }>;
          }
        )?.properties;
        expect(sendMessageProps?.thread_id?.description).toContain('olx_list_messages');

        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: [
              {
                id: 112233,
                title: 'ThinkPad T14s Gen 2',
                url: 'https://www.olx.pl/d/oferta/thinkpad-t14s-ID112233.html',
                created_time: '2026-11-01T10:00:00Z',
                location: { city: { id: 1, name: 'Warszawa' } },
                params: [
                  {
                    key: 'price',
                    name: 'Cena',
                    type: 'price',
                    value: { value: 2100, currency: 'PLN', label: '2 100 zł' },
                  },
                ],
              },
            ],
            metadata: { total_elements: 1 },
          }),
        });

        const olxResult = await client.callTool({
          name: 'olx_search_listings_basic',
          arguments: { query: 'thinkpad', domain: 'olx.pl' },
        });
        expect(olxResult.isError).toBeFalsy();
        const basicPayload = JSON.parse(
          (olxResult.content as Array<{ text: string }>)[0]!.text
        ) as BasicSearchResult;
        expect(basicPayload.platform).toBe('olx');
        expect(basicPayload.domain).toBe('olx.pl');
        expect(basicPayload.listings[0]).toMatchObject({
          platform: 'olx',
          domain: 'olx.pl',
          id: '112233',
          amount: 2100,
        });

        const vintedResult = await client.callTool({
          name: 'vinted_search',
          arguments: { query: 'jacket' },
        });
        expect(vintedResult.isError).toBeFalsy();
        const vintedPayload = JSON.parse(
          (vintedResult.content as Array<{ text: string }>)[0]!.text
        ) as { platform: string; query: string };
        expect(vintedPayload).toEqual({ platform: 'vinted', query: 'jacket' });

        const loginStartResult = await client.callTool({
          name: 'olx_login_start',
          arguments: { domain: 'olx.pl' },
        });
        expect(loginStartResult.isError).toBeFalsy();
        const loginStartPayload = JSON.parse(
          (loginStartResult.content as Array<{ text: string }>)[0]!.text
        ) as { instructions: string };
        expect(loginStartPayload.instructions).toContain('olx_login_complete');
        expect(loginStartPayload.instructions).not.toMatch(/(?<!olx_)login_complete/);
      } finally {
        await client.close().catch(() => undefined);
        await hostServer.close().catch(() => undefined);
      }
    });

    it('supports basic mode composition with toolPrefix onto an external McpServer', async () => {
      const hostServer = new McpServer({ name: 'basic-host', version: '1.0.0' });
      createOlxMcpServer({
        server: hostServer,
        toolPrefix: 'market_olx_',
        toolMode: 'basic',
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await hostServer.connect(serverTransport);
      const client = new Client({ name: 'basic-composed-client', version: '1.0.0' });
      await client.connect(clientTransport);

      try {
        const listed = await client.listTools();
        expect(listed.tools.map((t) => t.name)).toEqual([
          'market_olx_search_listings_basic',
          'market_olx_get_listing_details',
        ]);
      } finally {
        await client.close().catch(() => undefined);
        await hostServer.close().catch(() => undefined);
      }
    });

    it('validates and normalizes toolPrefix cleanly', () => {
      expect(normalizeToolPrefix()).toBe('');
      expect(normalizeToolPrefix('')).toBe('');
      expect(normalizeToolPrefix('   ')).toBe('');
      expect(normalizeToolPrefix('  olx_  ')).toBe('olx_');
      expect(normalizeToolPrefix('olx-pl.v1_')).toBe('olx-pl.v1_');

      expect(() => normalizeToolPrefix('olx bad')).toThrow(OlxError);
      expect(() =>
        createOlxMcpServer({
          toolPrefix: 'olx/invalid',
          httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
          authFilePath: tempAuthPath,
        })
      ).toThrow(OlxError);
    });

    it('rolls back partially registered tools atomically if mounting onto an external McpServer hits a name conflict', async () => {
      const hostServer = new McpServer({ name: 'conflict-host', version: '1.0.0' });
      hostServer.registerTool(
        'olx_search_listings',
        {
          title: 'Existing Host Tool',
          description: 'Pre-existing tool colliding with prefixed OLX tool',
          inputSchema: { query: z.string() },
        },
        async ({ query }) => ({
          content: [{ type: 'text', text: JSON.stringify({ host: true, query }) }],
        })
      );

      expect(() =>
        createOlxMcpServer({
          server: hostServer,
          toolPrefix: 'olx_',
          httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
          authFilePath: tempAuthPath,
        })
      ).toThrow(/already registered/i);

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await hostServer.connect(serverTransport);
      const client = new Client({ name: 'rollback-client', version: '1.0.0' });
      await client.connect(clientTransport);

      try {
        // Prior host tool remains intact and zero partial olx_* tools (e.g. olx_login_start) survived
        const listed = await client.listTools();
        expect(listed.tools.map((t) => t.name)).toEqual(['olx_search_listings']);

        const hostResult = await client.callTool({
          name: 'olx_search_listings',
          arguments: { query: 'test' },
        });
        expect(hostResult.isError).toBeFalsy();
        const parsed = JSON.parse(
          (hostResult.content as Array<{ text: string }>)[0]!.text
        ) as { host: boolean; query: string };
        expect(parsed).toEqual({ host: true, query: 'test' });
      } finally {
        await client.close().catch(() => undefined);
        await hostServer.close().catch(() => undefined);
      }
    });

    it('rejects composing onto an already-connected external McpServer without mutating its tool registry', async () => {
      const hostServer = new McpServer({ name: 'connected-host', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await hostServer.connect(serverTransport);
      const client = new Client({ name: 'connected-host-client', version: '1.0.0' });
      await client.connect(clientTransport);

      try {
        expect(() =>
          createOlxMcpServer({
            server: hostServer,
            toolPrefix: 'olx_',
            httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
            authFilePath: tempAuthPath,
          })
        ).toThrow(OlxError);

        // Verify no stale tool entry was left behind: registering olx_login_start on a fresh
        // disconnected server or inspecting via close/reconnect succeeds without collision
        await client.close().catch(() => undefined);
        await hostServer.close().catch(() => undefined);

        expect(() =>
          createOlxMcpServer({
            server: hostServer,
            toolPrefix: 'olx_',
            httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
            authFilePath: tempAuthPath,
          })
        ).not.toThrow();
      } finally {
        await client.close().catch(() => undefined);
        await hostServer.close().catch(() => undefined);
      }
    });

    it('threads optional toolPrefix through all 5 register*Tools helpers while preserving positional compatibility', async () => {
      const server = new McpServer({ name: 'direct-register-test', version: '1.0.0' });
      const httpClient = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });
      const authStorage = new AuthStorage(tempAuthPath);
      const authManager = new AuthManager(httpClient, authStorage);
      const adapterRegistry = new AdapterRegistry(httpClient);
      const favoritesService = new FavoritesService(httpClient, authManager, adapterRegistry);
      const messagingService = new MessagingService(httpClient, authManager, adapterRegistry);

      registerAuthTools(server, authManager, { toolPrefix: 'ext_' });
      registerSearchTools(server, adapterRegistry, { toolPrefix: 'ext_' });
      registerFavoritesTools(server, favoritesService, { toolPrefix: 'ext_' });
      registerMessagingTools(server, messagingService, { toolPrefix: 'ext_' });
      registerHealthTools(server, { httpClient, authStorage, toolMode: 'full' }, { toolPrefix: 'ext_' });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: 'direct-register-client', version: '1.0.0' });
      await client.connect(clientTransport);

      try {
        const listed = await client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toHaveLength(15);
        expect(names.every((n) => n.startsWith('ext_'))).toBe(true);
      } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
        httpClient.destroy();
      }
    });
  });

  describe('normalizeItemCondition across OLX languages and keys', () => {
    it('maps canonical keys and English synonyms case-insensitively', () => {
      expect(normalizeItemCondition('new')).toBe('new');
      expect(normalizeItemCondition('  USED  ')).toBe('used');
      expect(normalizeItemCondition('Damaged')).toBe('damaged');
      expect(normalizeItemCondition('refurbished')).toBe('refurbished');
      expect(normalizeItemCondition('reconditioned')).toBe('refurbished');
      expect(normalizeItemCondition('broken')).toBe('damaged');
      expect(normalizeItemCondition('second_hand')).toBe('used');
    });

    it('maps localized condition labels across OLX 9 languages and Baltic markets', () => {
      const cases: Array<[string, ItemCondition]> = [
        // Polish (olx.pl)
        ['Nowe', 'new'],
        ['Używane', 'used'],
        ['Uszkodzone', 'damaged'],
        ['Odnowione', 'refurbished'],
        // Portuguese (olx.pt)
        ['Novo', 'new'],
        ['Usado', 'used'],
        ['Danificado', 'damaged'],
        ['Recondicionado', 'refurbished'],
        // Romanian (olx.ro)
        ['Nou', 'new'],
        ['Nouă', 'new'],
        ['Utilizat', 'used'],
        ['Folosit', 'used'],
        ['Deteriorat', 'damaged'],
        // Bulgarian (olx.bg)
        ['Ново', 'new'],
        ['Използвано', 'used'],
        ['Употребявано', 'used'],
        ['Повредено', 'damaged'],
        ['Ремонт', 'refurbished'],
        // Ukrainian (olx.ua)
        ['Нове', 'new'],
        ['Вживане', 'used'],
        ['Пошкоджене', 'damaged'],
        // Russian (olx.ua / olx.kz / olx.uz)
        ['Новое', 'new'],
        ['Б/у', 'used'],
        ['Поврежденное', 'damaged'],
        // Kazakh & Uzbek (olx.kz / olx.uz)
        ['Жаңа', 'new'],
        ['Қолданылған', 'used'],
        ['Yangi', 'new'],
        ['Ishlatilgan', 'used'],
        ['Buzilgan', 'damaged'],
        // Indonesian (olx.co.id)
        ['Baru', 'new'],
        ['Bekas', 'used'],
        ['Rusak', 'damaged'],
        ['Rekondisi', 'refurbished'],
        // Baltic variants
        ['Jauns', 'new'],
        ['Jaunam', 'new'],
        ['Lietots', 'used'],
        ['Bojāts', 'damaged'],
        ['Naujas', 'new'],
        ['Naudotas', 'used'],
        ['Sugadintas', 'damaged'],
        ['Uus', 'new'],
        ['Kasutatud', 'used'],
        ['Katki', 'damaged'],
      ];

      for (const [label, expected] of cases) {
        expect(normalizeItemCondition(undefined, label), `label="${label}"`).toBe(expected);
      }
    });

    it('checks rawKey first, falls back to rawLabel, and returns undefined for unrecognized values', () => {
      expect(normalizeItemCondition('new', 'Używane')).toBe('new');
      expect(normalizeItemCondition('unknown_key', 'Używane')).toBe('used');
      expect(normalizeItemCondition(undefined, undefined)).toBeUndefined();
      expect(normalizeItemCondition('   ', '')).toBeUndefined();
      expect(normalizeItemCondition('mystery', 'N/A')).toBeUndefined();
    });

    it('normalizes condition in AtlasV1Adapter and PanameraAdapter while preserving raw localized parameters', () => {
      const httpClient = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });
      try {
        const atlas = new AtlasV1Adapter(httpClient);
        const panamera = new PanameraAdapter(httpClient);

        const atlasOffer: AtlasOffer = {
          id: 500,
          title: 'Laptop',
          url: 'https://www.olx.pt/d/anuncio/laptop-ID500.html',
          params: [
            {
              key: 'state',
              name: 'Estado',
              type: 'select',
              value: { key: 'used', label: 'Usado' },
            },
          ],
        };
        const atlasDetails = atlas.normalizeOfferDetails(atlasOffer, 'olx.pt');
        expect(atlasDetails.platform).toBe('olx');
        expect(atlasDetails.condition).toBe('used');
        expect(atlasDetails.parameters[0]?.value).toBe('Usado');
        expect(atlasDetails.contactOptions).toBeUndefined();

        const panameraItem: PanameraItem = {
          id: '600',
          title: 'Laptop Bekas',
          parameters: [
            {
              key: 'condition',
              name: 'Kondisi',
              value: 'bekas',
              formatted_value: 'Bekas',
            },
          ],
        };
        const panameraDetails = panamera.normalizeItemDetails(panameraItem, 'olx.co.id');
        expect(panameraDetails.platform).toBe('olx');
        expect(panameraDetails.condition).toBe('used');
        expect(panameraDetails.parameters[0]?.value).toBe('Bekas');
        expect(panameraDetails.contactOptions).toBeUndefined();

        const prerenderedHtml = `<script>window.__PRERENDERED_STATE__=${JSON.stringify({
          ad: {
            ad: {
              id: 700,
              title: 'Phone',
              params: [{ key: 'state', name: 'Stare', value: 'Nou' }],
            },
          },
        })};</script>`;
        const prerendered = extractPrerenderedOfferDetails(
          prerenderedHtml,
          'olx.ro',
          'https://www.olx.ro/d/oferta/phone-ID700.html'
        );
        expect(prerendered?.platform).toBe('olx');
        expect(prerendered?.condition).toBe('new');
        expect(prerendered?.parameters[0]?.value).toBe('Nou');
      } finally {
        httpClient.destroy();
      }
    });
  });

  describe('platform: "olx" and BasicListingSummary.domain across services & adapters', () => {
    it('populates platform: "olx" on FavoritesService.listFavorites and MessagingService.readThread', async () => {
      const authStorage = new AuthStorage(tempAuthPath);
      await authStorage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'token-123',
        refreshToken: 'refresh-123',
        tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000,
        obtainedAt: Date.now(),
      });

      const httpClient = new OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 });
      const authManager = new AuthManager(httpClient, authStorage);
      const registry = new AdapterRegistry(httpClient);
      const favorites = new FavoritesService(httpClient, authManager, registry);
      const messaging = new MessagingService(httpClient, authManager, registry);

      try {
        mockRequester
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          })
          .mockResolvedValueOnce({
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: [] }),
          });

        const favResult = await favorites.listFavorites('olx.pl');
        expect(favResult.platform).toBe('olx');
        expect(favResult.domain).toBe('olx.pl');

        const partnerThread = await messaging.readThread('12345', 'olx.pl');
        expect(partnerThread.platform).toBe('olx');
        expect(partnerThread.domain).toBe('olx.pl');

        const u2uThread = await messaging.readThread(
          'b7431d89-9f59-481a-be55-67e16be268f5',
          'olx.pl'
        );
        expect(u2uThread.platform).toBe('olx');
        expect(u2uThread.domain).toBe('olx.pl');
      } finally {
        httpClient.destroy();
      }
    });

    it('projects platform and domain into BasicSearchResult and BasicListingSummary via toBasicSearchResult', () => {
      const searchResult: NormalizedSearchResult = {
        platform: 'olx',
        domain: 'olx.pt',
        query: 'ssd',
        totalCount: 1,
        returnedCount: 1,
        offset: 0,
        limit: 10,
        listings: [
          {
            platform: 'olx',
            id: '42',
            title: 'NVMe 2TB',
            url: 'https://www.olx.pt/d/anuncio/nvme-ID42.html',
            domain: 'olx.pt',
            price: {
              amount: 120,
              currency: 'EUR',
              display: '120 €',
              negotiable: false,
              free: false,
              exchange: false,
            },
            location: { fullLocation: 'Lisboa' },
            createdAt: '2026-11-01T12:00:00Z',
            photosCount: 1,
            isPromoted: false,
            isBusiness: false,
            deliveryAvailable: true,
          },
        ],
      };

      const basic = toBasicSearchResult(searchResult);
      expect(basic.platform).toBe('olx');
      expect(basic.domain).toBe('olx.pt');
      expect(basic.listings[0]).toMatchObject({
        platform: 'olx',
        domain: 'olx.pt',
        id: '42',
      });
    });
  });

  describe('TDomain generic extensibility and barrel/package exports', () => {
    it('supports custom non-OLX domain unions across all parameterized domain interfaces', () => {
      type CustomDomain = 'vinted.pl' | 'vinted.de';

      const searchParams: SearchListingsParams<CustomDomain> = {
        query: 'jacket',
        domain: 'vinted.pl',
        condition: 'used',
      };
      const multiParams: MultiRegionSearchParams<CustomDomain> = {
        defaultDomain: 'vinted.de',
        domains: ['vinted.pl', 'vinted.de'],
      };
      const summary: NormalizedListingSummary<CustomDomain> = {
        platform: 'olx',
        id: '1',
        title: 'Winter Jacket',
        url: 'https://vinted.pl/items/1',
        domain: 'vinted.pl',
        price: {
          amount: 100,
          currency: 'PLN',
          display: '100 PLN',
          negotiable: false,
          free: false,
          exchange: false,
        },
        location: { fullLocation: 'Kraków' },
        createdAt: '2026-11-01T00:00:00Z',
        photosCount: 1,
        isPromoted: false,
        isBusiness: false,
        deliveryAvailable: true,
        condition: 'used',
      };
      const details: NormalizedListingDetails<CustomDomain> = {
        ...summary,
        description: 'Warm jacket',
        photos: [],
        parameters: [],
        contactOptions: {
          chat: true,
          phone: false,
          negotiation: true,
          courier: true,
          buyNow: true,
          buyerProtection: true,
        },
      };
      const searchResult: NormalizedSearchResult<CustomDomain> = {
        platform: 'olx',
        domain: 'vinted.pl',
        totalCount: 1,
        returnedCount: 1,
        offset: 0,
        limit: 20,
        listings: [details],
      };
      const basicResult: BasicSearchResult<CustomDomain> = toBasicSearchResult<CustomDomain>(
        searchResult
      );
      const basicItem: BasicListingSummary<CustomDomain> = basicResult.listings[0]!;
      const domainSummary: DomainSearchSummary<CustomDomain> = {
        platform: 'olx',
        domain: 'vinted.pl',
        countryName: 'Poland',
        currency: 'PLN',
        totalCount: 1,
        returnedCount: 1,
        listings: [summary],
      };
      const domainError: DomainSearchError<CustomDomain> = {
        domain: 'vinted.de',
        countryName: 'Germany',
        code: 'TIMEOUT',
        message: 'Timed out',
      };
      const multiResult: NormalizedMultiSearchResult<CustomDomain> = {
        platform: 'olx',
        domains: ['vinted.pl', 'vinted.de'],
        succeededDomains: ['vinted.pl'],
        failedDomains: [domainError],
        errorsByDomain: { 'vinted.de': domainError },
        totalCount: 1,
        returnedCount: 1,
        resultsByDomain: { 'vinted.pl': domainSummary },
        listings: [details],
      };
      const favoritesResult: NormalizedFavoritesResult<CustomDomain> = {
        platform: 'olx',
        domain: 'vinted.pl',
        totalCount: 1,
        favorites: [{ adId: '1', listing: summary }],
      };
      const threadResult: NormalizedThreadMessagesResult<CustomDomain> = {
        platform: 'olx',
        domain: 'vinted.de',
        threadId: 't-1',
        messages: [],
      };
      const platform: OlxPlatform = 'olx';

      expect(platform).toBe('olx');
      expect(searchParams.domain).toBe('vinted.pl');
      expect(multiParams.defaultDomain).toBe('vinted.de');
      expect(basicItem.domain).toBe('vinted.pl');
      expect(multiResult.resultsByDomain['vinted.pl']?.domain).toBe('vinted.pl');
      expect(favoritesResult.domain).toBe('vinted.pl');
      expect(threadResult.domain).toBe('vinted.de');
    });

    it('exposes complete library exports from src/index.ts and package.json exports map', async () => {
      const pkgRaw = await fs.readFile(path.join(ROOT_DIR, 'package.json'), 'utf-8');
      const pkg = JSON.parse(pkgRaw) as {
        exports?: Record<string, unknown>;
      };

      expect(pkg.exports).toEqual({
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.js',
        },
        './package.json': './package.json',
      });

      expect(typeof createOlxMcpServer).toBe('function');
      expect(typeof registerAuthTools).toBe('function');
      expect(typeof registerSearchTools).toBe('function');
      expect(typeof registerFavoritesTools).toBe('function');
      expect(typeof registerMessagingTools).toBe('function');
      expect(typeof registerHealthTools).toBe('function');
      expect(typeof normalizeItemCondition).toBe('function');
      expect(typeof toBasicSearchResult).toBe('function');
    });
  });
});
