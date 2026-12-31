import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OlxError } from '../../src/http/errors.js';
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

  describe('read_thread image attachments', () => {
    const url = 'https://www.olx.pl/api/partner/threads/abc-123/messages/def-456/attachments/0';
    const jpeg = Buffer.from('ffd8ffe000104a46494600ffd9', 'hex');
    const photo = {
      statusCode: 200, body: '', rawBody: jpeg, headers: { 'content-type': 'image/jpeg' },
    };

    beforeEach(async () => {
      await serverContext.authStorage.saveTokens({
        domain: 'olx.pl', accessToken: 'test-token', tokenType: 'Bearer',
        expiresAt: Date.now() + 3600_000, obtainedAt: Date.now(),
      });
    });

    function read(urls: string[], options: Record<string, unknown> = {}, id = 'm1') {
      mockRequester.mockResolvedValueOnce({
        statusCode: 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data: [{
          id, thread_id: '123', type: 'interlocutor', text: '',
          attachments: urls.map((url) => ({ url })),
        }] }),
      });
      return client.callTool({ name: 'read_thread', arguments: { thread_id: '123', ...options } });
    }

    it('does not request attachments by default', async () => {
      const result = await read([url]);
      expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining(url) }]);
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('labels image blocks and bounds downloads even with an empty message body', async () => {
      mockRequester.mockResolvedValue(photo);
      const result = await read([url, url], { include_images: true, max_images: 1 });
      expect(result.content).toEqual([
        { type: 'text', text: expect.stringContaining(url) },
        { type: 'text', text: 'Message m1, attachment 1' },
        { type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
      ]);
      expect(mockRequester).toHaveBeenCalledTimes(2);
      expect(mockRequester.mock.calls[1]![0].enforcePublicIp).toBeUndefined();
      expect(mockRequester.mock.calls[1]![0]).toMatchObject({
        url, followRedirect: false,
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          Referer: 'https://www.olx.pl/',
        }),
      });
    });

    it('never sends credentials to other hosts, paths or query strings', async () => {
      const result = await read([
        url.replace('olx.pl', 'olx.pl.example.org'), url + '?x', url.replace('threads', 'users'),
      ], { include_images: true });
      expect(result.content).toHaveLength(4);
      expect(mockRequester).toHaveBeenCalledTimes(1);
    });

    it('keeps the transcript and remaining photos after invalid data and reduces the budget', async () => {
      const pending = read([url, url, url], { include_images: true });
      mockRequester.mockResolvedValueOnce({ ...photo, rawBody: Buffer.from('<html>') })
        .mockResolvedValue(photo);
      const result = await pending;
      expect(result.content).toMatchObject([
        { type: 'text' }, { text: 'Message m1, attachment 1: image unavailable' },
        { type: 'text' }, { type: 'image' }, { type: 'text' }, { type: 'image' },
      ]);
      expect(mockRequester.mock.calls[3]![0].maxBytes).toBe(5 * 1024 * 1024 - jpeg.length);
    });

    it('keeps metadata on redirects and oversized responses without leaking errors', async () => {
      const pending = read([url, url], { include_images: true });
      mockRequester
        .mockResolvedValueOnce({ ...photo, statusCode: 302, headers: { location: 'https://example.org/' } })
        .mockResolvedValueOnce({ ...photo, headers: { ...photo.headers, 'content-length': '6000000' } });
      const result = await pending;
      expect(result.content).toEqual([
        { type: 'text', text: expect.stringContaining(url) },
        { type: 'text', text: 'Message m1, attachment 1: image unavailable' },
        { type: 'text', text: 'Message m1, attachment 2: image unavailable' },
      ]);
      expect(mockRequester).toHaveBeenCalledTimes(3);
    });

    it('keeps earlier images and stops on a WAF challenge', async () => {
      const pending = read([url, url, url], { include_images: true });
      mockRequester.mockResolvedValueOnce(photo)
        .mockResolvedValueOnce({ statusCode: 403, body: '<html>captcha</html>', headers: {} });
      const result = await pending;
      expect(result.content).toMatchObject([
        { type: 'text' }, { type: 'text' }, { type: 'image' },
        { text: 'Message m1, attachment 2: image downloads stopped (blocked or rate limited)' },
      ]);
      expect(mockRequester).toHaveBeenCalledTimes(3);
    });

    it('stops on a second 401 after one refresh and preserves the transcript', async () => {
      await serverContext.authStorage.saveTokens({
        domain: 'olx.pl', accessToken: 'test-token', refreshToken: 'test-refresh',
        tokenType: 'Bearer', expiresAt: Date.now() + 3600_000, obtainedAt: Date.now(),
      });
      const pending = read([url, url, url], { include_images: true });
      const unauthorized = { statusCode: 401, headers: {}, body: '{}' };
      mockRequester.mockResolvedValueOnce(unauthorized)
        .mockResolvedValueOnce({
          statusCode: 200, headers: {}, body: JSON.stringify({ access_token: 'fresh-token' }),
        })
        .mockResolvedValueOnce(unauthorized);
      const result = await pending;
      expect(result.content).toEqual([
        { type: 'text', text: expect.stringContaining(url) },
        { type: 'text', text: 'Message m1, attachment 1: image downloads stopped (authorization failed)' },
      ]);
      expect(mockRequester).toHaveBeenCalledTimes(4);
      expect(mockRequester.mock.calls[3]![0].headers).toMatchObject({ Authorization: 'Bearer fresh-token' });
    });

    it.each([
      [401, 'authorization failed'],
      [429, 'blocked or rate limited'],
    ] as const)('stops on HTTP %i without a refresh token', async (statusCode, reason) => {
      const pending = read([url, url], { include_images: true });
      mockRequester.mockResolvedValueOnce({ statusCode, headers: {}, body: '{}' });
      const result = await pending;
      expect(result.content).toMatchObject([
        { type: 'text' }, { text: `Message m1, attachment 1: image downloads stopped (${reason})` },
      ]);
      expect(mockRequester).toHaveBeenCalledTimes(2);
    });

    it('uses the page position for missing IDs and logs only safe failure metadata', async () => {
      const debug = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      vi.stubEnv('OLX_LOG_LEVEL', 'debug');
      try {
        const pending = read([url], { include_images: true }, '');
        mockRequester.mockResolvedValueOnce({ statusCode: 404, headers: {}, body: 'private' });
        const result = await pending;
        expect(result.content).toMatchObject([
          { type: 'text' }, { text: 'Message #1, attachment 1: image unavailable' },
        ]);
        const line = debug.mock.calls.map(([chunk]) => String(chunk))
          .find((text) => text.includes('Thread image download failed'));
        expect(line).toContain('OLX_API_ERROR');
        expect(line).toContain('404');
        expect(line).not.toContain(url);
        expect(line).not.toContain('private');
      } finally {
        debug.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it.each([
      new OlxError('Destroyed', 'OLX_HTTP_DESTROYED'),
      Object.assign(new Error('Cancelled'), { name: 'AbortError' }),
    ])('propagates %s and stops further downloads', async (error) => {
      const download = vi.spyOn(serverContext.messagingService, 'getThreadImage')
        .mockRejectedValue(error);
      const result = await read([url, url], { include_images: true });
      expect(result.isError).toBe(true);
      expect(download).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid limits before requesting a thread', async () => {
      const result = await read([url], { include_images: true, max_images: 6 });
      expect(result.isError).toBe(true);
      expect(mockRequester).not.toHaveBeenCalled();
    });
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
        expect(tool.description).toMatch(/\bOLX\b|olx-mcp-light/i);
        expect(tool.inputSchema).toBeDefined();
        expect(tool.annotations).toBeDefined();
      }
      expect(descriptionsByName.get('read_thread')).toMatch(/OLX chat conversation thread/i);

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
          expect(tool.description).toMatch(/\bOLX\b|olx-mcp-light/i);
        }
        const basicSearchTool = response.tools.find((t) => t.name === 'search_listings_basic');
        expect(basicSearchTool?.description).not.toMatch(/\bsearch_listings\b(?!_basic)/);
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

  describe.skipIf(process.env.OLX_RUN_LIVE_TESTS !== '1')(
    'Live Smoke Test against real olx.pl',
    () => {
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

describe('Milestone 3 — Batch Search, WAF Incident Replay & Health Recovery E2E', () => {
  let tempDir: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function makeAtlasPayload(
    items: Array<{ id: number; title: string; amount?: number }>,
    visibleTotalCount?: number,
    hasNext = false
  ) {
    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        data: items.map((item) => ({
          id: item.id,
          title: item.title,
          url: `https://www.olx.pl/d/oferta/item-${item.id}-ID${item.id}.html`,
          created_time: '2026-10-30T10:00:00+01:00',
          description: '<p>Opis oferty</p>',
          business: false,
          promoted: false,
          photos: [],
          params: [
            {
              key: 'price',
              name: 'Cena',
              type: 'price',
              value: {
                value: item.amount ?? 1000,
                currency: 'PLN',
                label: `${item.amount ?? 1000} zł`,
              },
            },
          ],
          location: {
            city: { id: 10, name: 'Warszawa' },
            region: { id: 30, name: 'Mazowieckie' },
          },
        })),
        metadata: {
          visible_total_count: visibleTotalCount ?? items.length,
          total_elements: visibleTotalCount ?? items.length,
        },
        links: hasNext ? { next: { href: 'https://www.olx.pl/api/v1/offers/?offset=50' } } : {},
      }),
    };
  }

  it('replays concurrent batched search_listings WAF incident with partial preservation and inside-queue circuit_breaker fast-fail', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-int-waf-batch-'));
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const requestedQueries: string[] = [];

    let markGammaEntered!: () => void;
    const gammaEntered = new Promise<void>((resolve) => {
      markGammaEntered = resolve;
    });
    let releaseGamma!: () => void;
    const gammaGate = new Promise<void>((resolve) => {
      releaseGamma = resolve;
    });

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const sp = opts.searchParams as Record<string, unknown> | undefined;
      const query = String(sp?.query ?? '');
      requestedQueries.push(query);

      if (query === 'thinkpad') {
        return makeAtlasPayload([
          { id: 101, title: 'ThinkPad T480', amount: 1100 },
          { id: 102, title: 'ThinkPad T14', amount: 1900 },
          { id: 103, title: 'ThinkPad X1', amount: 2500 },
        ]);
      }
      if (query === 'gpu') {
        return makeAtlasPayload([
          { id: 201, title: 'RTX 3070', amount: 1400 },
          { id: 202, title: 'RTX 4070', amount: 2300 },
          { id: 203, title: 'RX 6800', amount: 1500 },
        ]);
      }
      if (query === 'iphone') {
        markGammaEntered();
        await gammaGate;
        return {
          statusCode: 429,
          headers: { 'retry-after': '45' },
          body: '<html><head><title>Attention Required! | Cloudflare</title></head><body>Blocked</body></html>',
        };
      }
      throw new Error(`Unexpected upstream query hit: ${query}`);
    });

    const ctx = createOlxMcpServer({
      authFilePath: path.join(tempDir, 'auth.json'),
      enableKeepAlive: false,
      httpClientConfig: {
        requester,
        baseRetryDelayMs: 0,
        maxRetries: 0,
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
      },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const e2eClient = new Client({ name: 'int-waf-batch', version: '1.0.0' });
    await e2eClient.connect(cT);

    try {
      const batchAPromise = e2eClient.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'gpu', 'iphone', 'macbook'],
          domain: 'olx.pl',
          per_query_limit: 2,
          limit: 6,
          sort_by: 'relevance',
        },
      });

      await gammaEntered;

      const batchBPromise = e2eClient.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['rtx 4090', 'ps5'],
          domain: 'olx.pl',
          limit: 4,
        },
      });

      const queueDeadline = Date.now() + 3_000;
      while (ctx.httpClient.getRateLimitStatus('olx.pl').queuedRequests < 2) {
        if (Date.now() > queueDeadline) {
          throw new Error('Timed out waiting for Batch B to enter the per-host pacing queue');
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      releaseGamma();

      const [batchAResult, batchBResult] = await Promise.all([batchAPromise, batchBPromise]);

      expect(batchAResult.isError).toBeFalsy();
      const batchAPayload = JSON.parse(
        (batchAResult.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;

      expect(batchAPayload.partial).toBe(true);
      expect(batchAPayload.completedQueries).toEqual(['thinkpad', 'gpu']);
      expect(batchAPayload.failedQuery).toBe('iphone');
      expect(batchAPayload.skippedQueries).toEqual(['macbook']);
      expect(batchAPayload.listings.map((l) => l.id)).toEqual(['101', '201', '102', '202']);
      expect(batchAPayload.queryBreakdown).toEqual([
        { query: 'thinkpad', status: 'ok', upstreamTotalCount: 3, matchedCount: 3, returnedCount: 2 },
        { query: 'gpu', status: 'ok', upstreamTotalCount: 3, matchedCount: 3, returnedCount: 2 },
        { query: 'iphone', status: 'waf_blocked', matchedCount: 0, returnedCount: 0 },
        { query: 'macbook', status: 'skipped', matchedCount: 0, returnedCount: 0 },
      ]);
      expect(batchAPayload.wafError).toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        statusCode: 429,
        source: 'upstream',
        marker: 'cloudflare',
        retryAfterSource: 'header',
        retryAfterMs: 45_000,
        upstreamRetryAfter: '45',
        strikeCount: 1,
      });

      expect(batchBResult.isError).toBe(true);
      const batchBPayload = JSON.parse(
        (batchBResult.content as Array<{ text: string }>)[0]!.text
      ) as Record<string, unknown>;
      expect(batchBPayload).toMatchObject({
        error: true,
        code: 'OLX_WAF_BLOCKED',
        statusCode: 429,
        source: 'circuit_breaker',
        marker: 'cloudflare',
        retryAfterSource: 'header',
        upstreamRetryAfter: '45',
        strikeCount: 1,
      });
      expect(typeof batchBPayload.retryAfterMs).toBe('number');
      expect(batchBPayload.retryAfterMs as number).toBeGreaterThan(0);
      expect(batchBPayload.retryAfterMs as number).toBeLessThanOrEqual(45_000);

      expect(requestedQueries).toEqual(['thinkpad', 'gpu', 'iphone']);
      expect(requester).toHaveBeenCalledTimes(3);
      expect(ctx.httpClient.getRateLimitStatus('olx.pl')).toEqual({
        domain: 'olx.pl',
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
        recentRequestsInWindow: 3,
        queuedRequests: 0,
      });
    } finally {
      releaseGamma();
      randomSpy.mockRestore();
      await e2eClient.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });

  it('reports check_health wafStatus and rateLimit during cooldown and clears cooldown cleanly on probe_network HTTP 200', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-int-health-waf-'));
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const sp = opts.searchParams as Record<string, unknown> | undefined;
      const query = sp?.query !== undefined ? String(sp.query) : undefined;
      if (query === 'thinkpad') {
        return makeAtlasPayload([{ id: 301, title: 'ThinkPad T480' }]);
      }
      if (query === 'iphone') {
        return {
          statusCode: 429,
          headers: { 'retry-after': '45' },
          body: '<html><head><title>Attention Required! | Cloudflare</title></head><body>Blocked</body></html>',
        };
      }
      if (String(opts.url) === 'https://www.olx.pl/api/v1/offers/?limit=1') {
        return makeAtlasPayload([]);
      }
      throw new Error(`Unexpected URL ${String(opts.url)}`);
    });

    const ctx = createOlxMcpServer({
      authFilePath: path.join(tempDir, 'auth.json'),
      enableKeepAlive: false,
      httpClientConfig: {
        requester,
        baseRetryDelayMs: 0,
        maxRetries: 0,
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
      },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const e2eClient = new Client({ name: 'int-health-waf', version: '1.0.0' });
    await e2eClient.connect(cT);

    try {
      const searchResult = await e2eClient.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad', 'iphone'],
          domain: 'olx.pl',
          limit: 5,
        },
      });
      expect(searchResult.isError).toBeFalsy();
      expect(
        JSON.parse((searchResult.content as Array<{ text: string }>)[0]!.text)
      ).toMatchObject({
        partial: true,
        completedQueries: ['thinkpad'],
        failedQuery: 'iphone',
      });

      const degradedResult = await e2eClient.callTool({
        name: 'check_health',
        arguments: {},
      });
      expect(degradedResult.isError).toBeFalsy();
      const degradedReport = JSON.parse(
        (degradedResult.content as Array<{ text: string }>)[0]!.text
      ) as {
        status: string;
        wafStatus: Record<string, Record<string, unknown>>;
        rateLimit: Record<string, Record<string, unknown>>;
      };

      expect(degradedReport.status).toBe('degraded');
      expect(degradedReport.wafStatus['olx.pl']).toMatchObject({
        domain: 'olx.pl',
        blocked: true,
        strikeCount: 1,
        lastStatusCode: 429,
        lastMarker: 'cloudflare',
        lastRetryAfterSource: 'header',
        lastUpstreamRetryAfter: '45',
      });
      expect(typeof degradedReport.wafStatus['olx.pl']?.blockedUntil).toBe('string');
      expect(degradedReport.wafStatus['olx.pl']?.retryAfterMs as number).toBeGreaterThan(0);
      expect(degradedReport.rateLimit['olx.pl']).toEqual({
        domain: 'olx.pl',
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
        recentRequestsInWindow: 2,
        queuedRequests: 0,
      });

      const recoveredResult = await e2eClient.callTool({
        name: 'check_health',
        arguments: { probe_network: true, domain: 'olx.pl' },
      });
      expect(recoveredResult.isError).toBeFalsy();
      const recoveredReport = JSON.parse(
        (recoveredResult.content as Array<{ text: string }>)[0]!.text
      ) as {
        status: string;
        probeResult?: Record<string, unknown>;
        wafStatus: Record<string, Record<string, unknown>>;
        rateLimit: Record<string, Record<string, unknown>>;
      };

      expect(recoveredReport.status).toBe('ok');
      expect(recoveredReport.probeResult).toMatchObject({
        success: true,
        statusCode: 200,
        domain: 'olx.pl',
      });
      expect(recoveredReport.wafStatus['olx.pl']).toEqual({
        domain: 'olx.pl',
        blocked: false,
      });
      expect(recoveredReport.rateLimit['olx.pl']).toEqual({
        domain: 'olx.pl',
        minRequestIntervalMs: 10,
        maxRequestsPerMinute: 20,
        recentRequestsInWindow: 3,
        queuedRequests: 0,
      });

      const followUp = await e2eClient.callTool({
        name: 'search_listings',
        arguments: { query: 'thinkpad', domain: 'olx.pl', limit: 2 },
      });
      expect(followUp.isError).toBeFalsy();
      const followUpPayload = JSON.parse(
        (followUp.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;
      expect(followUpPayload.listings).toHaveLength(1);
    } finally {
      randomSpy.mockRestore();
      await e2eClient.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });

  it('executes search_listings and search_listings_basic E2E with queries[], per_query_limit, title_only: true, and exclude_terms verifying queryBreakdown, upstreamTotalCount, and totalCountScope', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-int-batch-e2e-'));

    const requester = vi.fn<HttpRequester>().mockImplementation(async (opts) => {
      const q = String((opts.searchParams as Record<string, unknown>)?.query ?? '');
      if (q === 'thinkpad t480') {
        return makeAtlasPayload(
          [
            { id: 401, title: 'Lenovo ThinkPad T480 i5', amount: 800 },
            { id: 402, title: 'Etui na laptopa', amount: 50 },
            { id: 403, title: 'Lenovo ThinkPad T480 uszkodzony', amount: 200 },
            { id: 404, title: 'Lenovo ThinkPad T480 i7', amount: 1100 },
            { id: 405, title: 'Lenovo ThinkPad T480 16GB', amount: 1200 },
          ],
          5,
          false
        );
      }
      if (q === 'thinkpad x1') {
        return makeAtlasPayload(
          [
            { id: 501, title: 'Lenovo ThinkPad X1 Carbon Gen 6', amount: 1500 },
            { id: 502, title: 'Lenovo ThinkPad X1 Yoga', amount: 1700 },
          ],
          2,
          false
        );
      }
      return makeAtlasPayload([]);
    });

    const ctx = createOlxMcpServer({
      authFilePath: path.join(tempDir, 'auth.json'),
      enableKeepAlive: false,
      httpClientConfig: { requester, baseRetryDelayMs: 0, maxRetries: 0 },
    });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await ctx.server.connect(sT);
    const e2eClient = new Client({ name: 'int-batch-e2e', version: '1.0.0' });
    await e2eClient.connect(cT);

    try {
      // search_listings with title_only: true, exclude_terms, and per_query_limit: 2
      // thinkpad t480 matches 3 items (401, 404, 405) -> truncated by per_query_limit=2 => filtered_window
      const advRes = await e2eClient.callTool({
        name: 'search_listings',
        arguments: {
          queries: ['thinkpad t480', 'thinkpad x1'],
          domain: 'olx.pl',
          title_only: true,
          exclude_terms: ['uszkodzony'],
          per_query_limit: 2,
          sort_by: 'price_asc',
          limit: 4,
        },
      });
      expect(advRes.isError).toBeFalsy();
      const advPayload = JSON.parse(
        (advRes.content as Array<{ text: string }>)[0]!.text
      ) as NormalizedSearchResult;

      expect(advPayload.listings.map((l) => l.id)).toEqual(['401', '404', '501', '502']);
      expect(advPayload.returnedCount).toBe(4);
      expect(advPayload.totalCount).toBe(5);
      expect(advPayload.upstreamTotalCount).toBe(7);
      expect(advPayload.totalCountScope).toBe('filtered_window');
      expect(advPayload.queryBreakdown).toEqual([
        { query: 'thinkpad t480', status: 'ok', upstreamTotalCount: 5, matchedCount: 3, returnedCount: 2 },
        { query: 'thinkpad x1', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 2 },
      ]);

      // search_listings_basic with exclude_terms and per_query_limit: 5 (no truncation => filtered_exact)
      const basicRes = await e2eClient.callTool({
        name: 'search_listings_basic',
        arguments: {
          queries: ['thinkpad t480', 'thinkpad x1'],
          domain: 'olx.pl',
          exclude_terms: ['uszkodzony', 'etui'],
          per_query_limit: 5,
          sort_by: 'price_asc',
          limit: 10,
        },
      });
      expect(basicRes.isError).toBeFalsy();
      const basicPayload = JSON.parse(
        (basicRes.content as Array<{ text: string }>)[0]!.text
      ) as BasicSearchResult;

      expect(basicPayload.returnedCount).toBe(5);
      expect(basicPayload.totalCount).toBe(5);
      expect(basicPayload.upstreamTotalCount).toBe(7);
      expect(basicPayload.totalCountScope).toBe('filtered_exact');
      expect(basicPayload.queryBreakdown).toEqual([
        { query: 'thinkpad t480', status: 'ok', upstreamTotalCount: 5, matchedCount: 3, returnedCount: 3 },
        { query: 'thinkpad x1', status: 'ok', upstreamTotalCount: 2, matchedCount: 2, returnedCount: 2 },
      ]);
    } finally {
      await e2eClient.close().catch(() => undefined);
      await ctx.server.close().catch(() => undefined);
      ctx.destroy();
    }
  });
});

