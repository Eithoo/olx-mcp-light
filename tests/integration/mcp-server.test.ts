import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRequester } from '../../src/http/client.js';
import {
  buildServerInstructions,
  createOlxMcpServer,
  type OlxMcpServerContext,
} from '../../src/server.js';
import { SERVER_VERSION } from '../../src/version.js';
import type {
  BasicSearchResult,
  NormalizedListingDetails,
  NormalizedMultiSearchResult,
  NormalizedSearchResult,
} from '../../src/types/domain.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const EXPECTED_TOOLS = [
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
] as const;

describe('MCP Server Integration Tests', () => {
  let tempAuthPath: string;
  let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
  let serverContext: OlxMcpServerContext;
  let client: Client;

  beforeEach(async () => {
    tempAuthPath = path.join(
      os.tmpdir(),
      `olx-mcp-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
    );
    mockRequester = vi.fn<HttpRequester>();

    serverContext = createOlxMcpServer({
      httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
      authFilePath: tempAuthPath,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverContext.server.connect(serverTransport);

    client = new Client({ name: 'mcp-integration-client', version: '1.0.0' });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    try {
      await client.close();
    } catch {
      // Ignore
    }
    try {
      await serverContext.server.close();
    } catch {
      // Ignore
    }
    try {
      await fs.unlink(tempAuthPath);
    } catch {
      // Ignore
    }
  });

  describe('Tool Registration', () => {
    it('registers all 15 required tools with valid schemas and descriptions in default full mode', async () => {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('Public / No login required');
      expect(instructions).toContain('Requires login');
      expect(instructions).toContain('Session setup');

      const response = await client.listTools();
      const toolNames = response.tools.map((tool) => tool.name);

      expect(toolNames).toHaveLength(15);
      for (const expectedTool of EXPECTED_TOOLS) {
        expect(toolNames).toContain(expectedTool);
      }

      const descriptionsByName = new Map(response.tools.map((t) => [t.name, t.description ?? '']));
      const expectedPrefixes: Record<string, string> = {
        search_listings_basic: '[No login required]',
        search_listings: '[No login required]',
        get_listing_details: '[No login required]',
        get_seller_listings: '[No login required]',
        check_health: '[No login required]',
        get_auth_status: '[No login required]',
        list_favorites: '[Requires login]',
        add_favorite: '[Requires login]',
        remove_favorite: '[Requires login]',
        list_messages: '[Requires login]',
        read_thread: '[Requires login]',
        send_message: '[Requires login]',
        login_start: '[Auth setup — only for login-required tools]',
        login_complete: '[Auth setup — only for login-required tools]',
        logout: '[Auth setup — only for login-required tools]',
      };
      expect([...descriptionsByName.keys()].sort()).toEqual(Object.keys(expectedPrefixes).sort());
      for (const [name, prefix] of Object.entries(expectedPrefixes)) {
        expect(descriptionsByName.get(name)?.startsWith(prefix)).toBe(true);
      }

      for (const tool of response.tools) {
        expect(tool.description).toBeDefined();
        expect(tool.description?.length).toBeGreaterThan(10);
        expect(tool.inputSchema).toBeDefined();
        expect(tool.annotations).toBeDefined();
      }

      const prefixedBasic = buildServerInstructions('basic', 'olx_');
      expect(prefixedBasic).toContain('olx_search_listings_basic');
      expect(prefixedBasic).toContain('olx_get_listing_details');
      const prefixedNoUnderscore = buildServerInstructions('basic', 'olx');
      expect(prefixedNoUnderscore).toContain('olxsearch_listings_basic');
      const prefixedFull = buildServerInstructions('full', 'olx_');
      expect(prefixedFull).toContain('olx_login_complete');
      expect(prefixedFull).toContain('olx_list_favorites');
      expect(prefixedFull).toContain('olx_send_message');

      const byName = new Map(response.tools.map((tool) => [tool.name, tool]));
      const readOnlyNetwork = {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      };
      for (const name of [
        'search_listings_basic',
        'search_listings',
        'get_listing_details',
        'get_seller_listings',
        'list_favorites',
        'list_messages',
        'read_thread',
        'check_health',
      ]) {
        expect(byName.get(name)?.annotations).toMatchObject(readOnlyNetwork);
      }

      expect(byName.get('get_auth_status')?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(byName.get('login_start')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
      expect(byName.get('login_complete')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
      expect(byName.get('logout')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(byName.get('add_favorite')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('remove_favorite')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      });
      expect(byName.get('send_message')?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      });
    });

    it('registers only search_listings_basic and get_listing_details when toolMode is "basic"', async () => {
      const basicContext = createOlxMcpServer({
        httpClientConfig: { requester: mockRequester, baseRetryDelayMs: 0 },
        authFilePath: tempAuthPath,
        toolMode: 'basic',
      });

      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      await basicContext.server.connect(sTransport);
      const basicClient = new Client({ name: 'basic-mode-client', version: '1.0.0' });
      await basicClient.connect(cTransport);

      try {
        expect(basicContext.toolMode).toBe('basic');
        const instructions = basicClient.getInstructions() ?? '';
        expect(instructions).toMatch(/no login required/i);
        expect(instructions).toContain('search_listings_basic');
        expect(instructions).toContain('get_listing_details');
        expect(instructions).not.toMatch(/login_start|login_complete|list_favorites|send_message/i);

        const response = await basicClient.listTools();
        const toolNames = response.tools.map((tool) => tool.name);
        expect(toolNames).toEqual(['search_listings_basic', 'get_listing_details']);
        for (const tool of response.tools) {
          expect(tool.description?.startsWith('[No login required]')).toBe(true);
        }
      } finally {
        await basicClient.close().catch(() => undefined);
        await basicContext.server.close().catch(() => undefined);
      }
    });
  });

  describe('Calling tools via MCP client with mocked HTTP backend', () => {
    it('executes login_start and returns authorization URL', async () => {
      const result = await client.callTool({
        name: 'login_start',
        arguments: { domain: 'olx.pl' },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      expect(content[0]?.type).toBe('text');

      const data = JSON.parse(content[0]!.text) as {
        domain: string;
        authorizationUrl: string;
        state: string;
      };
      expect(data.domain).toBe('olx.pl');
      expect(data.authorizationUrl).toContain('https://auth.olx.pl/authorize');
      expect(data.state).toBeDefined();
    });

    it('executes get_auth_status and returns current state', async () => {
      const result = await client.callTool({
        name: 'get_auth_status',
        arguments: { domain: 'olx.pl' },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const status = JSON.parse(content[0]!.text) as {
        authenticated: boolean;
        domain: string;
      };

      expect(status.domain).toBe('olx.pl');
      expect(status.authenticated).toBe(false);
    });

    it('executes search_listings and returns parsed listings', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 998877,
              title: 'Lenovo ThinkPad X1 Carbon',
              url: 'https://www.olx.pl/d/oferta/lenovo-thinkpad-x1-carbon-ID998877.html',
              params: [
                {
                  key: 'price',
                  name: 'Cena',
                  type: 'price',
                  value: { value: 3200, currency: 'PLN', label: '3 200 zł' },
                },
              ],
            },
          ],
          metadata: { total_elements: 1 },
        }),
      });

      const result = await client.callTool({
        name: 'search_listings',
        arguments: { query: 'thinkpad', limit: 2, domain: 'olx.pl' },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const data = JSON.parse(content[0]!.text) as NormalizedSearchResult;

      expect(data.domain).toBe('olx.pl');
      expect(data.returnedCount).toBe(1);
      expect(data.listings[0]!.title).toBe('Lenovo ThinkPad X1 Carbon');
      expect(data.listings[0]!.price.amount).toBe(3200);
    });

    it('executes search_listings_basic and returns a compact token-saving listing summary', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: [
            {
              id: 554433,
              title: 'Lenovo ThinkPad T480 i5 16GB',
              url: 'https://www.olx.pl/d/oferta/lenovo-thinkpad-t480-ID554433.html',
              created_time: '2026-10-30T08:00:00+01:00',
              location: {
                city: { name: 'Warszawa' },
                region: { name: 'Mazowieckie' },
                district: { name: 'Mokotów' },
              },
              params: [
                {
                  key: 'price',
                  name: 'Cena',
                  type: 'price',
                  value: { value: 950, currency: 'PLN', label: '950 zł' },
                },
              ],
            },
          ],
          metadata: { total_elements: 1 },
        }),
      });

      const result = await client.callTool({
        name: 'search_listings_basic',
        arguments: {
          query: 'thinkpad t480',
          domain: 'PL',
          max_price: 1200,
          limit: 5,
        },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const data = JSON.parse(content[0]!.text) as BasicSearchResult;

      expect(data.platform).toBe('olx');
      expect(data.domain).toBe('olx.pl');
      expect(data.query).toBe('thinkpad t480');
      expect(data.returnedCount).toBe(1);
      expect(data.listings[0]).toEqual({
        platform: 'olx',
        domain: 'olx.pl',
        id: '554433',
        title: 'Lenovo ThinkPad T480 i5 16GB',
        price: '950 zł',
        amount: 950,
        currency: 'PLN',
        location: 'Warszawa, Mokotów, Mazowieckie',
        createdAt: '2026-10-30T08:00:00+01:00',
        url: 'https://www.olx.pl/d/oferta/lenovo-thinkpad-t480-ID554433.html',
      });
    });

    it('executes get_listing_details for a numeric listing ID', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            id: 998877,
            title: 'Lenovo ThinkPad X1 Carbon',
            description: '<p>Super laptop w dobrym stanie.</p>',
            url: 'https://www.olx.pl/d/oferta/lenovo-thinkpad-x1-carbon-ID998877.html',
            params: [],
          },
        }),
      });

      const result = await client.callTool({
        name: 'get_listing_details',
        arguments: { listing_id: '998877', domain: 'olx.pl' },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const details = JSON.parse(content[0]!.text) as NormalizedListingDetails;

      expect(details.id).toBe('998877');
      expect(details.title).toBe('Lenovo ThinkPad X1 Carbon');
      expect(details.description).toBe('Super laptop w dobrym stanie.');
    });

    it('executes logout and returns status', async () => {
      const result = await client.callTool({
        name: 'logout',
        arguments: {},
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const data = JSON.parse(content[0]!.text) as { cleared: boolean };
      expect(data.cleared).toBe(true);
    });

    it('executes check_health tool and returns structured operational report', async () => {
      const result = await client.callTool({
        name: 'check_health',
        arguments: {},
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      expect(content[0]?.type).toBe('text');

      const data = JSON.parse(content[0]!.text) as {
        status: string;
        version: string;
        uptime: number;
        nodeVersion: string;
        memory: { heapUsed: number; heapTotal: number; rss: number };
        toolMode: string;
        proxyConfigured: boolean;
        authStatus: Record<string, { authenticated: boolean }>;
      };

      expect(data.status).toBe('ok');
      expect(data.version).toBe(SERVER_VERSION);
      expect(typeof data.uptime).toBe('number');
      expect(data.nodeVersion).toBe(process.version);
      expect(data.memory.heapUsed).toBeGreaterThan(0);
      expect(data.toolMode).toBe('full');
      expect(typeof data.proxyConfigured).toBe('boolean');
      expect(data.authStatus['olx.pl']).toBeDefined();
    });

    it('executes check_health tool with probe_network: true', async () => {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
      });

      const result = await client.callTool({
        name: 'check_health',
        arguments: { probe_network: true, domain: 'olx.pl' },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const data = JSON.parse(content[0]!.text) as {
        status: string;
        probeResult?: { success: boolean; statusCode: number; latencyMs: number };
      };

      expect(data.status).toBe('ok');
      expect(data.probeResult).toBeDefined();
      expect(data.probeResult?.success).toBe(true);
      expect(data.probeResult?.statusCode).toBe(200);
      expect(typeof data.probeResult?.latencyMs).toBe('number');
    });

    it('returns error result when calling protected tool without authentication', async () => {
      const result = await client.callTool({
        name: 'list_favorites',
        arguments: { domain: 'olx.pl' },
      });

      expect(result.isError).toBe(true);
      const content = result.content as Array<{ type: string; text: string }>;
      const errorData = JSON.parse(content[0]!.text) as {
        error: boolean;
        code: string;
        message: string;
      };
      expect(errorData.error).toBe(true);
      expect(errorData.code).toBe('OLX_AUTH_ERROR');
    });

    it('executes send_message with dry_run: true without making network requests', async () => {
      const result = await client.callTool({
        name: 'send_message',
        arguments: {
          listing_id: 'https://www.olx.pt/d/anuncio/thinkpad-ID123-iid-998877.html',
          text: 'Is this still available?',
          dry_run: true,
        },
      });

      expect(result.isError).toBeFalsy();
      expect(mockRequester).not.toHaveBeenCalled();

      const content = result.content as Array<{ type: string; text: string }>;
      const preview = JSON.parse(content[0]!.text) as {
        dryRun: boolean;
        domain: string;
        targetType: string;
        targetId: string;
        endpoint: string;
        messageText: string;
        authenticated: boolean;
        supportsAuth: boolean;
        readyToSend: boolean;
        warnings: string[];
      };

      expect(preview).toMatchObject({
        dryRun: true,
        domain: 'olx.pt',
        targetType: 'listing',
        targetId: '998877',
        endpoint: 'https://api.chat.olx.pt/api/conversations',
        messageText: 'Is this still available?',
        authenticated: false,
        supportsAuth: true,
        readyToSend: false,
      });
      expect(preview.warnings.length).toBeGreaterThan(0);
    });

    it('executes multi-region search_listings with currency conversion (max_price: 400 PLN) and include_images: true', async () => {
      const fakeImageBytes = Buffer.from('FAKE_SMART_SCREENSHOT_JPEG_DATA');
      mockRequester.mockImplementation(async (opts) => {
        const url = String(opts.url);
        if (url.includes('/api/v1/offers/') && url.includes('olx.pl')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 4001,
                  title: 'Seagate 4TB HDD 15000h SMART OK',
                  url: 'https://www.olx.pl/d/oferta/seagate-4tb-ID4001.html',
                  description: '<p>Czas pracy: 15000 godzin. Stan idealny.</p>',
                  photos: [{ link: 'https://img.olx.pl/smart-4001-{width}x{height}.jpg' }],
                  params: [
                    {
                      key: 'price',
                      name: 'Cena',
                      type: 'price',
                      value: { value: 360, currency: 'PLN', label: '360 zł' },
                    },
                  ],
                },
              ],
              metadata: { total_elements: 1 },
            }),
          };
        }
        if (url.includes('/api/v1/offers/') && url.includes('olx.pt')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              data: [
                {
                  id: 4002,
                  title: 'WD Red 4TB HDD 10k hours',
                  url: 'https://www.olx.pt/d/anuncio/wd-red-4tb-ID4002.html',
                  description: '<p>Apenas 10.000 horas no CrystalDiskInfo.</p>',
                  photos: [{ link: 'https://img.olx.pt/smart-4002-{width}x{height}.jpg' }],
                  params: [
                    {
                      key: 'price',
                      name: 'Preço',
                      type: 'price',
                      value: { value: 85, currency: 'EUR', label: '85 €' },
                    },
                  ],
                },
              ],
              metadata: { total_elements: 1 },
            }),
          };
        }
        if (url.includes('smart-4001') || url.includes('smart-4002')) {
          return {
            statusCode: 200,
            headers: { 'content-type': 'image/jpeg' },
            body: fakeImageBytes.toString('binary'),
            rawBody: fakeImageBytes,
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: [], metadata: { total_elements: 0 } }),
        };
      });

      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: '4TB HDD',
          domains: ['Poland', 'Portugal', 'Romania'],
          max_price: 400,
          currency: 'PLN',
          include_images: true,
          max_images_per_listing: 1,
        },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;

      // Primary JSON block + (1 text label + 1 image block) * 2 listings = 5 content blocks
      expect(content).toHaveLength(5);
      expect(content[0]?.type).toBe('text');

      const multiData = JSON.parse(content[0]!.text!) as NormalizedMultiSearchResult;
      expect(multiData.domains).toEqual(['olx.pl', 'olx.pt', 'olx.ro']);
      expect(multiData.requestedCurrency).toBe('PLN');
      expect(multiData.requestedMaxPrice).toBe(400);
      expect(multiData.returnedCount).toBe(2);

      // Verify PLN was applied directly (400) for olx.pl and converted + rounded up for olx.pt (94 EUR) & olx.ro (464 RON)
      expect(multiData.resultsByDomain['olx.pl']?.priceFilter?.effectiveMaxPrice).toBe(400);
      expect(multiData.resultsByDomain['olx.pl']?.priceFilter?.isConverted).toBe(false);
      expect(multiData.resultsByDomain['olx.pt']?.priceFilter?.effectiveMaxPrice).toBe(94);
      expect(multiData.resultsByDomain['olx.pt']?.priceFilter?.isConverted).toBe(true);
      expect(multiData.resultsByDomain['olx.ro']?.priceFilter?.effectiveMaxPrice).toBe(464);

      // Verify image blocks are attached for the AI agent
      const imageBlocks = content.filter((block) => block.type === 'image');
      expect(imageBlocks).toHaveLength(2);
      expect(imageBlocks[0]?.mimeType).toBe('image/jpeg');
      expect(imageBlocks[0]?.data).toBe(fakeImageBytes.toString('base64'));
    });

    it('executes get_listing_details with country-name domain resolution and include_images: true', async () => {
      const fakePngBytes = Buffer.from('FAKE_PNG_IMAGE_PAYLOAD');
      mockRequester
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            data: {
              id: 778899,
              title: 'HGST Ultrastar 4TB HDD',
              description: '<p>CrystalDiskInfo: 11,500 hours.</p>',
              url: 'https://www.olx.pl/d/oferta/hgst-4tb-ID778899.html',
              photos: [{ link: 'https://img.olx.pl/hgst-smart-{width}x{height}.png' }],
              params: [],
            },
          }),
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          body: fakePngBytes.toString('binary'),
          rawBody: fakePngBytes,
        });

      const result = await client.callTool({
        name: 'get_listing_details',
        arguments: {
          listing_id: '778899',
          domain: 'Poland',
          include_images: true,
          max_images: 2,
        },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{
        type: string;
        text?: string;
        data?: string;
        mimeType?: string;
      }>;

      expect(content).toHaveLength(3);
      const details = JSON.parse(content[0]!.text!) as NormalizedListingDetails;
      expect(details.id).toBe('778899');
      expect(details.domain).toBe('olx.pl');
      expect(details.description).toBe('CrystalDiskInfo: 11,500 hours.');
      expect(content[2]?.type).toBe('image');
      expect(content[2]?.mimeType).toBe('image/png');
      expect(content[2]?.data).toBe(fakePngBytes.toString('base64'));
    });

    it('reports resultsByDomain and errorsByDomain cleanly when search_listings with domains: ["all"] fails on all markets', async () => {
      mockRequester.mockRejectedValue(new Error('Network offline'));

      const result = await client.callTool({
        name: 'search_listings',
        arguments: {
          query: '4TB HDD',
          domains: ['all'],
          max_price: 400,
          currency: 'PLN',
        },
      });

      expect(result.isError).toBeFalsy();
      const content = result.content as Array<{ type: string; text: string }>;
      const multiData = JSON.parse(content[0]!.text) as NormalizedMultiSearchResult;

      expect(multiData.succeededDomains).toEqual([]);
      expect(multiData.failedDomains).toHaveLength(9);
      expect(multiData.resultsByDomain).toEqual({});
      expect(Object.keys(multiData.errorsByDomain)).toHaveLength(9);
    });
  });

  describe('Compiled Stdio Process Transport Test (dist/index.js)', () => {
    it('spawns dist/index.js as a child process over StdioClientTransport and lists all 15 tools', async () => {
      const distEntry = path.join(ROOT_DIR, 'dist', 'index.js');
      const stdioTransport = new StdioClientTransport({
        command: process.execPath,
        args: [distEntry],
        env: {
          ...process.env,
          OLX_AUTH_PATH: tempAuthPath,
          OLX_LOG_LEVEL: 'silent',
        },
      });

      const stdioClient = new Client({ name: 'stdio-process-client', version: '1.0.0' });
      try {
        await stdioClient.connect(stdioTransport);
        const toolsResponse = await stdioClient.listTools();
        const names = toolsResponse.tools.map((tool) => tool.name);
        expect(names).toHaveLength(15);
        for (const expectedTool of EXPECTED_TOOLS) {
          expect(names).toContain(expectedTool);
        }

        const statusRes = await stdioClient.callTool({
          name: 'get_auth_status',
          arguments: { domain: 'olx.pl' },
        });
        expect(statusRes.isError).toBeFalsy();
      } finally {
        await stdioClient.close().catch(() => undefined);
      }
    });
  });

  describe('Live Smoke Test against real olx.pl', () => {
    function isTransientWafOrGeoBlock(toolResult: Record<string, unknown>): boolean {
      if (!toolResult['isError'] || !Array.isArray(toolResult['content'])) {
        return false;
      }
      const blocks = toolResult['content'] as Array<{ type?: string; text?: string }>;
      const rawText = blocks?.[0]?.text;
      if (!rawText) {
        return false;
      }
      try {
        const parsed = JSON.parse(rawText) as { code?: string; statusCode?: number };
        return (
          parsed.code === 'OLX_WAF_BLOCKED' ||
          parsed.code === 'OLX_GEO_BLOCKED' ||
          parsed.statusCode === 403
        );
      } catch {
        return false;
      }
    }

    let liveClient: Client;
    let liveServerContext: OlxMcpServerContext;
    let liveAuthPath: string;

    beforeEach(async () => {
      liveAuthPath = path.join(
        os.tmpdir(),
        `olx-live-auth-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
      );
      liveServerContext = createOlxMcpServer({
        authFilePath: liveAuthPath,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await liveServerContext.server.connect(serverTransport);

      liveClient = new Client({ name: 'live-smoke-client', version: '1.0.0' });
      await liveClient.connect(clientTransport);
    });

    afterEach(async () => {
      try {
        await liveClient.close();
      } catch {
        // Ignore
      }
      try {
        await liveServerContext.server.close();
      } catch {
        // Ignore
      }
      try {
        await fs.unlink(liveAuthPath);
      } catch {
        // Ignore
      }
    });

    it(
      'executes live search_listings and get_listing_details against olx.pl',
      async () => {
        const t0Search = performance.now();
        const searchToolResult = await liveClient.callTool({
          name: 'search_listings',
          arguments: {
            query: 'thinkpad',
            limit: 2,
            domain: 'olx.pl',
          },
        });
        const t1Search = performance.now();
        const searchLatencyMs = Math.round(t1Search - t0Search);

        if (
          isTransientWafOrGeoBlock(searchToolResult) ||
          (searchToolResult.isError && (process.env.CI || process.env.GITHUB_ACTIONS))
        ) {
          console.warn(
            '[Live Smoke Guard] Live OLX search request was blocked by Cloudflare/Akamai WAF or network restricted; skipping live assertion.'
          );
          return;
        }

        expect(searchToolResult.isError).toBeFalsy();
        const searchContent = searchToolResult.content as Array<{
          type: string;
          text: string;
        }>;
        const searchData = JSON.parse(searchContent[0]!.text) as NormalizedSearchResult;

        if (
          (process.env.CI || process.env.GITHUB_ACTIONS) &&
          searchData.listings.length === 0
        ) {
          console.warn(
            '[CI Guard] Live OLX request returned 0 items (datacenter IP challenged/geo-restricted in CI); skipping live assertion.'
          );
          return;
        }

        expect(searchData.domain).toBe('olx.pl');
        expect(searchData.returnedCount).toBeGreaterThanOrEqual(1);
        expect(searchData.listings.length).toBeGreaterThanOrEqual(1);

        const firstItem = searchData.listings[0]!;
        expect(firstItem.id).toBeDefined();
        expect(firstItem.title).toBeDefined();

        const t0Details = performance.now();
        const detailsToolResult = await liveClient.callTool({
          name: 'get_listing_details',
          arguments: {
            listing_id: firstItem.id,
            domain: 'olx.pl',
          },
        });
        const t1Details = performance.now();
        const detailsLatencyMs = Math.round(t1Details - t0Details);

        if (
          isTransientWafOrGeoBlock(detailsToolResult) ||
          (detailsToolResult.isError && (process.env.CI || process.env.GITHUB_ACTIONS))
        ) {
          console.warn(
            '[Live Smoke Guard] Live OLX get_listing_details request was blocked by WAF (403); skipping detail assertion.'
          );
          return;
        }

        expect(detailsToolResult.isError).toBeFalsy();
        const detailsContent = detailsToolResult.content as Array<{
          type: string;
          text: string;
        }>;
        const detailsData = JSON.parse(detailsContent[0]!.text) as NormalizedListingDetails;

        expect(detailsData.id).toBe(firstItem.id);
        expect(detailsData.title).toBeDefined();
        expect(detailsData.title.length).toBeGreaterThan(0);

        const memoryUsage = process.memoryUsage();
        const heapUsedMb = (memoryUsage.heapUsed / (1024 * 1024)).toFixed(2);
        const rssMb = (memoryUsage.rss / (1024 * 1024)).toFixed(2);

        console.log(
          `\n=======================================================\n` +
            `[LIVE SMOKE TEST RESULTS]\n` +
            `Domain: olx.pl\n` +
            `Query: "thinkpad" (returned ${searchData.listings.length} items)\n` +
            `First item ID: ${firstItem.id} ("${firstItem.title}")\n` +
            `Search Latency: ${searchLatencyMs} ms\n` +
            `Details Latency: ${detailsLatencyMs} ms\n` +
            `Process Memory: heapUsed = ${heapUsedMb} MB, rss = ${rssMb} MB\n` +
            `=======================================================\n`
        );
      },
      30_000
    );

    it(
      'executes live multi-region search with cross-currency max_price (400 PLN) and base64 image blocks',
      async () => {
        const result = await liveClient.callTool({
          name: 'search_listings',
          arguments: {
            query: 'HDD 4TB',
            domains: ['Poland', 'Portugal', 'Romania'],
            max_price: 400,
            currency: 'PLN',
            limit: 1,
            include_details: true,
            include_images: true,
            max_images_per_listing: 1,
          },
        });

        if (
          isTransientWafOrGeoBlock(result) ||
          (result.isError && (process.env.CI || process.env.GITHUB_ACTIONS))
        ) {
          console.warn(
            '[Live Smoke Guard] Live multi-region OLX request was blocked by Cloudflare/Akamai WAF or network restricted; skipping live assertion.'
          );
          return;
        }

        expect(result.isError).toBeFalsy();
        const content = result.content as Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }>;
        const multiData = JSON.parse(content[0]!.text!) as NormalizedMultiSearchResult;

        if (
          (process.env.CI || process.env.GITHUB_ACTIONS) &&
          multiData.listings.length === 0
        ) {
          console.warn(
            '[CI Guard] Live multi-region OLX request returned 0 items (datacenter IP challenged/geo-restricted in CI); skipping live assertion.'
          );
          return;
        }

        expect(multiData.domains).toEqual(['olx.pl', 'olx.pt', 'olx.ro']);
        expect(multiData.requestedCurrency).toBe('PLN');
        expect(multiData.requestedMaxPrice).toBe(400);
        expect(multiData.resultsByDomain['olx.pl']?.priceFilter?.effectiveMaxPrice).toBe(400);
        expect(multiData.resultsByDomain['olx.pt']?.priceFilter?.effectiveMaxPrice).toBe(94);
        expect(multiData.resultsByDomain['olx.ro']?.priceFilter?.effectiveMaxPrice).toBe(464);
        expect(multiData.listings.length).toBeGreaterThanOrEqual(1);

        const imageBlocks = content.filter((block) => block.type === 'image');
        if (
          (process.env.CI || process.env.GITHUB_ACTIONS) &&
          imageBlocks.length === 0
        ) {
          console.warn(
            '[CI Guard] Live multi-region OLX listing returned 0 downloadable images in CI; skipping image assertion.'
          );
          return;
        }
        expect(imageBlocks.length).toBeGreaterThanOrEqual(1);
        expect(imageBlocks[0]?.data?.length).toBeGreaterThan(100);
      },
      30_000
    );
  });
});
