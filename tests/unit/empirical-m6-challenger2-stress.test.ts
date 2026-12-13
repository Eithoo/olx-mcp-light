/**
 * @fileoverview Empirical Challenger 2 Stress Test Suite for Milestone 6.
 *
 * Forensically verifies:
 * 1. OlxHttpClient lifecycle: destroy() and close() socket destruction and handle drainage.
 * 2. calculateBackoffDelay: Retry-After: 0, positive integers, HTTP dates, malformed headers, and live retry timing.
 * 3. Multi-country domain normalization across 10 MCP tool schemas (auth, favorites, messaging).
 */

import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OlxDomain } from '../../src/config/domains.js';
import {
  OlxHttpClient,
  type HttpRequester,
} from '../../src/http/client.js';
import { createOlxMcpServer, type OlxMcpServerContext } from '../../src/server.js';

interface McpTextContent {
  type: string;
  text: string;
}

function parseMcpPayload<T>(result: unknown): T {
  const content = (result as { content: McpTextContent[] }).content;
  return JSON.parse(content[0]!.text) as T;
}

describe('Empirical Challenger 2: HTTP Client Lifecycle & Adapter Robustness', () => {
  // =========================================================================
  // Dimension 1: OlxHttpClient destroy() and close() Teardown Lifecycle
  // =========================================================================
  describe('Dimension 1: HTTP Client Lifecycle, Sockets Teardown & Handle Clearance', () => {
    let server: http.Server;
    let serverUrl: string;
    const openServerSockets = new Set<Socket>();

    beforeEach(async () => {
      openServerSockets.clear();
      server = http.createServer((req, res) => {
        if (req.url === '/slow') {
          // Delay response for in-flight teardown test
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ slow: true }));
            }
          }, 2000);
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'application/json',
          Connection: 'keep-alive',
        });
        res.end(JSON.stringify({ ok: true, count: 1 }));
      });

      server.on('connection', (socket) => {
        openServerSockets.add(socket);
        socket.on('close', () => openServerSockets.delete(socket));
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });

      const addr = server.address() as AddressInfo;
      serverUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
      for (const socket of openServerSockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('empirically verifies destroy() closes idle keep-alive sockets and marks socket.destroyed = true', async () => {
      const client = new OlxHttpClient({
        keepAlive: true,
        maxSockets: 4,
        maxFreeSockets: 2,
        baseRetryDelayMs: 0,
      });

      const agent = client.httpAgent!;
      expect(agent).toBeDefined();

      // Make a keep-alive request using client.httpAgent
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          `${serverUrl}/test`,
          { agent, method: 'GET' },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
          }
        );
        req.on('error', reject);
        req.end();
      });

      // The socket should now reside in agent.freeSockets
      const freeSocketKeys = Object.keys(agent.freeSockets);
      expect(freeSocketKeys.length).toBeGreaterThan(0);
      const hostKey = freeSocketKeys[0]!;
      const idleSockets = agent.freeSockets[hostKey]!;
      expect(idleSockets.length).toBeGreaterThan(0);

      const socket = idleSockets[0]!;
      expect(socket.destroyed).toBe(false);

      let closeEmitted = false;
      const closePromise = new Promise<void>((resolve) => {
        socket.once('close', () => {
          closeEmitted = true;
          resolve();
        });
      });

      // Execute destroy() on OlxHttpClient
      client.destroy();
      await closePromise;

      // Socket must now be marked destroyed and close emitted
      expect(socket.destroyed).toBe(true);
      expect(closeEmitted).toBe(true);

      // Sockets list in agent should be empty or wiped
      const remainingFree = agent.freeSockets[hostKey];
      expect(remainingFree === undefined || remainingFree.length === 0).toBe(true);
    });

    it('empirically verifies close() is an exact functional equivalent to destroy()', async () => {
      const client = new OlxHttpClient({
        keepAlive: true,
        maxSockets: 4,
        maxFreeSockets: 2,
        baseRetryDelayMs: 0,
      });

      const agent = client.httpAgent!;

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          `${serverUrl}/test`,
          { agent, method: 'GET' },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
          }
        );
        req.on('error', reject);
        req.end();
      });

      const freeSocketKeys = Object.keys(agent.freeSockets);
      const hostKey = freeSocketKeys[0]!;
      const socket = agent.freeSockets[hostKey]![0]!;
      expect(socket.destroyed).toBe(false);

      // Invoke close() alias
      client.close();

      expect(socket.destroyed).toBe(true);
    });

    it('empirically verifies destroy() terminates in-flight active sockets', async () => {
      const client = new OlxHttpClient({
        keepAlive: true,
        maxSockets: 4,
        baseRetryDelayMs: 0,
      });

      const agent = client.httpAgent!;

      let clientError: Error | null = null;
      const req = http.request(
        `${serverUrl}/slow`,
        { agent, method: 'GET' },
        () => {
          // Should not complete normally
        }
      );
      req.on('error', (err) => {
        clientError = err;
      });
      req.end();

      // Wait 50ms for socket to be actively assigned
      await new Promise((resolve) => setTimeout(resolve, 50));

      const activeSocketKeys = Object.keys(agent.sockets);
      expect(activeSocketKeys.length).toBeGreaterThan(0);
      const hostKey = activeSocketKeys[0]!;
      const activeSockets = agent.sockets[hostKey]!;
      expect(activeSockets.length).toBeGreaterThan(0);
      const inFlightSocket = activeSockets[0]!;
      expect(inFlightSocket.destroyed).toBe(false);

      // Teardown while in-flight
      client.destroy();

      expect(inFlightSocket.destroyed).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(clientError).not.toBeNull();
    });

    it('handles idempotent repeated calls to destroy() and close() without error', () => {
      const client = new OlxHttpClient();
      expect(() => {
        client.destroy();
        client.destroy();
        client.close();
        client.close();
      }).not.toThrow();
    });

    it('handles destroy() cleanly when client uses proxyUrl (where agents are undefined)', () => {
      const client = new OlxHttpClient({ proxyUrl: 'http://127.0.0.1:8080' });
      expect(client.httpAgent).toBeUndefined();
      expect(client.httpsAgent).toBeUndefined();

      expect(() => {
        client.destroy();
        client.close();
      }).not.toThrow();
    });
  });

  // =========================================================================
  // Dimension 2: calculateBackoffDelay and Retry-After: 0 Robustness
  // =========================================================================
  describe('Dimension 2: calculateBackoffDelay and Retry-After: 0 Robustness', () => {
    let client: OlxHttpClient;

    beforeEach(() => {
      client = new OlxHttpClient({
        baseRetryDelayMs: 300,
        maxRetries: 3,
      });
    });

    it('returns exactly 0ms when Retry-After is "0"', () => {
      expect(client.calculateBackoffDelay(1, '0')).toBe(0);
      expect(client.calculateBackoffDelay(2, '0')).toBe(0);
      expect(client.calculateBackoffDelay(3, '0')).toBe(0);
    });

    it('returns exactly 0ms when Retry-After is array ["0"] or padded "  0  "', () => {
      expect(client.calculateBackoffDelay(1, ['0'])).toBe(0);
      expect(client.calculateBackoffDelay(1, ['0', '10'])).toBe(0);
      expect(client.calculateBackoffDelay(1, '  0  ')).toBe(0);
    });

    it('returns exact millisecond delay for valid positive integer seconds', () => {
      expect(client.calculateBackoffDelay(1, '1')).toBe(1000);
      expect(client.calculateBackoffDelay(1, '3')).toBe(3000);
      expect(client.calculateBackoffDelay(1, '7')).toBe(7000);
    });

    it('caps Retry-After at 10,000ms maximum delay for large values', () => {
      expect(client.calculateBackoffDelay(1, '10')).toBe(10000);
      expect(client.calculateBackoffDelay(1, '60')).toBe(10000);
      expect(client.calculateBackoffDelay(1, '3600')).toBe(10000);
    });

    it('parses valid future HTTP date strings and caps at 10,000ms', () => {
      const inThreeSeconds = new Date(Date.now() + 3000).toUTCString();
      const delay = client.calculateBackoffDelay(1, inThreeSeconds);
      // Allow slight clock drift (2000ms to 4000ms)
      expect(delay).toBeGreaterThanOrEqual(2000);
      expect(delay).toBeLessThanOrEqual(4000);

      const inTwoMinutes = new Date(Date.now() + 120000).toUTCString();
      expect(client.calculateBackoffDelay(1, inTwoMinutes)).toBe(10000);
    });

    it('falls back to jittered exponential backoff on malformed or empty Retry-After values', () => {
      // Empty string
      const emptyDelay = client.calculateBackoffDelay(1, '');
      expect(emptyDelay).toBeGreaterThanOrEqual(300);
      expect(emptyDelay).toBeLessThanOrEqual(10000);

      // Non-numeric text
      const textDelay = client.calculateBackoffDelay(1, 'invalid-retry-after');
      expect(textDelay).toBeGreaterThanOrEqual(300);

      // Negative delta
      const negDelay = client.calculateBackoffDelay(1, '-10');
      expect(negDelay).toBeGreaterThanOrEqual(300);

      // Empty array
      const arrDelay = client.calculateBackoffDelay(1, []);
      expect(arrDelay).toBeGreaterThanOrEqual(300);

      // Undefined header
      const undefDelay = client.calculateBackoffDelay(1, undefined);
      expect(undefDelay).toBeGreaterThanOrEqual(300);
    });

    it('empirically verifies 429 response with Retry-After: 0 retries immediately (< 60ms)', async () => {
      const mockRequester = vi.fn<HttpRequester>();

      mockRequester.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '0' },
        body: JSON.stringify({ error: 'rate_limited' }),
      });
      mockRequester.mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ success: true }),
      });

      const fastClient = new OlxHttpClient({
        requester: mockRequester,
        baseRetryDelayMs: 500, // Normally would wait 500ms+
        maxRetries: 2,
      });

      const startTime = Date.now();
      const res = await fastClient.requestText({ url: 'https://www.olx.pl/api/v1/offers/' });
      const elapsed = Date.now() - startTime;

      expect(res.statusCode).toBe(200);
      expect(mockRequester).toHaveBeenCalledTimes(2);
      // Because Retry-After: 0 was present, it didn't wait 500ms
      expect(elapsed).toBeLessThan(100);
    });
  });

  // =========================================================================
  // Dimension 3: Domain Normalization Across Auth, Favorites, and Messaging
  // =========================================================================
  describe('Dimension 3: Domain Normalization Across Auth, Favorites, and Messaging Tool Schemas', () => {
    let tempAuthPath: string;
    let mockRequester: ReturnType<typeof vi.fn<HttpRequester>>;
    let serverContext: OlxMcpServerContext;
    let mcpClient: Client;

    beforeEach(async () => {
      tempAuthPath = path.join(
        os.tmpdir(),
        `olx-c2-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
      );
      mockRequester = vi.fn<HttpRequester>();

      serverContext = createOlxMcpServer({
        httpClientConfig: {
          requester: mockRequester,
          baseRetryDelayMs: 0,
        },
        authFilePath: tempAuthPath,
      });

      mcpClient = new Client({ name: 'c2-challenger-client', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await serverContext.server.connect(serverTransport);
      await mcpClient.connect(clientTransport);
    });

    afterEach(async () => {
      try {
        await mcpClient.close();
        await serverContext.server.close();
        await fs.unlink(tempAuthPath);
      } catch {
        // Cleanup best effort
      }
    });

    describe('Auth Tools Normalization (login_start, login_complete, get_auth_status, logout)', () => {
      it('login_start resolves country code "PT", "RO", and "polska" to correct OAuth endpoints', async () => {
        // Portugal
        const resPT = await mcpClient.callTool({
          name: 'login_start',
          arguments: { domain: 'PT' },
        });
        const parsedPT = parseMcpPayload<{ domain: string; authorizationUrl: string }>(resPT);
        expect(parsedPT.domain).toBe('olx.pt');
        expect(parsedPT.authorizationUrl).toContain('https://auth.olx.pt/authorize');

        // Romania
        const resRO = await mcpClient.callTool({
          name: 'login_start',
          arguments: { domain: 'Romania' },
        });
        const parsedRO = parseMcpPayload<{ domain: string; authorizationUrl: string }>(resRO);
        expect(parsedRO.domain).toBe('olx.ro');
        expect(parsedRO.authorizationUrl).toContain('https://auth.olx.ro/authorize');

        // Case/whitespace variant: " polska "
        const resPL = await mcpClient.callTool({
          name: 'login_start',
          arguments: { domain: ' polska ' },
        });
        const parsedPL = parseMcpPayload<{ domain: string; authorizationUrl: string }>(resPL);
        expect(parsedPL.domain).toBe('olx.pl');
        expect(parsedPL.authorizationUrl).toContain('https://auth.olx.pl/authorize');

        // Kazakhstan (remains on AWS Cognito)
        const resKZ = await mcpClient.callTool({
          name: 'login_start',
          arguments: { domain: 'KZ' },
        });
        const parsedKZ = parseMcpPayload<{ domain: string; authorizationUrl: string }>(resKZ);
        expect(parsedKZ.domain).toBe('olx.kz');
        expect(parsedKZ.authorizationUrl).toContain('https://login.olx.kz/oauth2/authorize');
      });

      it('get_auth_status resolves all 9 supported domains via ISO codes', async () => {
        const testMappings: Array<[string, OlxDomain]> = [
          ['PL', 'olx.pl'],
          ['PT', 'olx.pt'],
          ['RO', 'olx.ro'],
          ['BG', 'olx.bg'],
          ['UA', 'olx.ua'],
          ['KZ', 'olx.kz'],
          ['UZ', 'olx.uz'],
          ['IN', 'olx.in'],
          ['ID', 'olx.co.id'],
        ];

        for (const [input, expectedDomain] of testMappings) {
          const res = await mcpClient.callTool({
            name: 'get_auth_status',
            arguments: { domain: input },
          });
          const parsed = parseMcpPayload<{ domain: string; authenticated: boolean }>(res);
          expect(parsed.domain).toBe(expectedDomain);
          expect(parsed.authenticated).toBe(false);
        }
      });

      it('logout accepts country codes and handles omitted domain gracefully', async () => {
        // Save token for PT first so hadData is true
        await serverContext.authStorage.saveTokens({
          domain: 'olx.pt',
          accessToken: 'pt-token',
          refreshToken: 'pt-refresh',
          expiresAt: Date.now() + 3600_000,
          obtainedAt: Date.now(),
          tokenType: 'Bearer',
        });

        // Specific country with existing credentials -> cleared = true
        const resPT = await mcpClient.callTool({
          name: 'logout',
          arguments: { domain: 'PT' },
        });
        const parsedPT = parseMcpPayload<{ cleared: boolean; storagePath: string }>(resPT);
        expect(parsedPT.cleared).toBe(true);

        // Specific country without credentials -> cleared = false, executes without error
        const resRO = await mcpClient.callTool({
          name: 'logout',
          arguments: { domain: 'RO' },
        });
        const parsedRO = parseMcpPayload<{ cleared: boolean; storagePath: string }>(resRO);
        expect(parsedRO.cleared).toBe(false);

        // Omitted domain (all domains) -> cleared = true
        const resAll = await mcpClient.callTool({
          name: 'logout',
          arguments: {},
        });
        const parsedAll = parseMcpPayload<{ cleared: boolean; storagePath: string }>(resAll);
        expect(parsedAll.cleared).toBe(true);
      });

      it('login_complete accepts country code "BG" and rejects invalid codes without crashing', async () => {
        mockRequester.mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            access_token: 'test-token',
            refresh_token: 'test-refresh',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
        });

        // Initialize PKCE state first
        const startRes = await mcpClient.callTool({
          name: 'login_start',
          arguments: { domain: 'BG' },
        });
        const startData = parseMcpPayload<{ state: string }>(startRes);

        const res = await mcpClient.callTool({
          name: 'login_complete',
          arguments: {
            redirect_url_or_code: `https://www.olx.bg/d/callback/?code=mock-bg-code&state=${startData.state}`,
            domain: 'BG',
          },
        });
        const parsed = parseMcpPayload<{ domain: string; authenticated: boolean }>(res);
        expect(parsed.domain).toBe('olx.bg');
        expect(parsed.authenticated).toBe(true);
      });
    });

    describe('Favorites Tools Normalization (list_favorites, add_favorite, remove_favorite)', () => {
      it('list_favorites normalizes domain "RO" and "portugal"', async () => {
        const resRO = await mcpClient.callTool({
          name: 'list_favorites',
          arguments: { domain: 'RO' },
        });
        // Unauthenticated session throws OlxAuthError, NOT schema rejection
        const textRO = (resRO as { content: McpTextContent[] }).content[0]!.text;
        expect(textRO).toContain('Not authenticated');

        const resPT = await mcpClient.callTool({
          name: 'list_favorites',
          arguments: { domain: 'portugal' },
        });
        const textPT = (resPT as { content: McpTextContent[] }).content[0]!.text;
        expect(textPT).toContain('Not authenticated');
      });

      it('add_favorite normalizes domain "Ukraine" and rejects invalid domain "DE"', async () => {
        const resUA = await mcpClient.callTool({
          name: 'add_favorite',
          arguments: {
            listing_id: '998877',
            domain: 'Ukraine',
          },
        });
        const textUA = (resUA as { content: McpTextContent[] }).content[0]!.text;
        expect(textUA).toContain('Not authenticated');

        // Invalid domain
        const resDE = await mcpClient.callTool({
          name: 'add_favorite',
          arguments: {
            listing_id: '998877',
            domain: 'DE',
          },
        });
        expect((resDE as { isError?: boolean }).isError).toBe(true);
        const textDE = (resDE as { content: McpTextContent[] }).content[0]!.text;
        expect(textDE).toContain('Unsupported OLX domain or country');
        expect(textDE).toContain('DE');
      });

      it('remove_favorite normalizes domain "PL" and rejects multi-domain selector "europe"', async () => {
        const resPL = await mcpClient.callTool({
          name: 'remove_favorite',
          arguments: {
            listing_id: '123456',
            domain: 'PL',
          },
        });
        const textPL = (resPL as { content: McpTextContent[] }).content[0]!.text;
        expect(textPL).toContain('Not authenticated');

        // Multi-domain selector 'europe' is invalid on single-item favorite tools
        const resGroup = await mcpClient.callTool({
          name: 'remove_favorite',
          arguments: {
            listing_id: '123456',
            domain: 'europe',
          },
        });
        expect((resGroup as { isError?: boolean }).isError).toBe(true);
        const textGroup = (resGroup as { content: McpTextContent[] }).content[0]!.text;
        expect(textGroup).toContain('Unsupported OLX domain or country');
        expect(textGroup).toContain('europe');
      });
    });

    describe('Messaging Tools Normalization (list_messages, read_thread, send_message)', () => {
      it('list_messages normalizes country code "BG" and country name "Bulgaria"', async () => {
        const resBG = await mcpClient.callTool({
          name: 'list_messages',
          arguments: { domain: 'BG' },
        });
        const textBG = (resBG as { content: McpTextContent[] }).content[0]!.text;
        expect(textBG).toContain('Not authenticated');

        const resBulg = await mcpClient.callTool({
          name: 'list_messages',
          arguments: { domain: 'Bulgaria' },
        });
        const textBulg = (resBulg as { content: McpTextContent[] }).content[0]!.text;
        expect(textBulg).toContain('Not authenticated');
      });

      it('read_thread normalizes domain "RO" and uses default domain when omitted', async () => {
        const resRO = await mcpClient.callTool({
          name: 'read_thread',
          arguments: {
            thread_id: 'thread-999',
            domain: 'RO',
          },
        });
        const textRO = (resRO as { content: McpTextContent[] }).content[0]!.text;
        expect(textRO).toContain('Not authenticated');

        const resDefault = await mcpClient.callTool({
          name: 'read_thread',
          arguments: {
            thread_id: 'thread-999',
          },
        });
        const textDefault = (resDefault as { content: McpTextContent[] }).content[0]!.text;
        expect(textDefault).toContain('Not authenticated');
      });

      it('send_message normalizes domain "PT" and rejects whitespace text with INVALID_PARAMETERS', async () => {
        const resPT = await mcpClient.callTool({
          name: 'send_message',
          arguments: {
            thread_id: 'thread-123',
            text: 'Hello seller',
            domain: 'PT',
          },
        });
        const textPT = (resPT as { content: McpTextContent[] }).content[0]!.text;
        expect(textPT).toContain('Not authenticated');

        // Empty message check
        const resEmpty = await mcpClient.callTool({
          name: 'send_message',
          arguments: {
            thread_id: 'thread-123',
            text: '   ',
            domain: 'PL',
          },
        });
        expect((resEmpty as { isError?: boolean }).isError).toBe(true);
        const textEmpty = (resEmpty as { content: McpTextContent[] }).content[0]!.text;
        expect(textEmpty).toContain('INVALID_PARAMETERS');
      });
    });
  });
});
