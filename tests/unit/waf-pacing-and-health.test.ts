import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionAlertNotifier } from '../../src/auth/alerts.js';
import { AuthManager } from '../../src/auth/manager.js';
import { AuthStorage } from '../../src/auth/storage.js';
import { SUPPORTED_DOMAINS } from '../../src/config/domains.js';
import {
  DEFAULT_MAX_REQUESTS_PER_MINUTE,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_WAF_COOLDOWN_MS,
  DEFAULT_WAF_COOLDOWN_STEPS_MS,
  OlxHttpClient,
  detectWafChallenge,
  type HttpRequester,
  type SessionRefreshProvider,
} from '../../src/http/client.js';
import {
  OlxApiError,
  OlxError,
  OlxGeoBlockError,
  OlxWafError,
  type WafChallengeMarker,
} from '../../src/http/errors.js';
import { formatHelpText } from '../../src/index.js';
import { performHealthCheck } from '../../src/tools/health.tools.js';

describe('Milestone 1 — WAF Detection, Error Redaction, Pacing, Auth & Health', () => {
  const createdClients: OlxHttpClient[] = [];
  const tempDirs: string[] = [];

  const createClient = (config: ConstructorParameters<typeof OlxHttpClient>[0] = {}) => {
    const client = new OlxHttpClient({
      baseRetryDelayMs: 0,
      minRequestIntervalMs: 0,
      ...config,
    });
    createdClients.push(client);
    return client;
  };

  const createTempAuthStorage = async (): Promise<AuthStorage> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'olx-m1-test-'));
    tempDirs.push(dir);
    return new AuthStorage(path.join(dir, 'auth.json'));
  };

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.OLX_HTTP_TIMEOUT_MS;
    delete process.env.OLX_MIN_REQUEST_INTERVAL_MS;
    delete process.env.OLX_MAX_REQUESTS_PER_MINUTE;
    delete process.env.OLX_WAF_COOLDOWN_MS;
    delete process.env.OLX_PROXY_URL;
    delete process.env.OLX_AUTH_DOMAIN;
    delete process.env.OLX_ACCESS_TOKEN;
    delete process.env.OLX_REFRESH_TOKEN;
    while (createdClients.length > 0) {
      createdClients.pop()?.destroy();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe('1. OlxWafError Construction, Metadata & Secret Redaction', () => {
    it('supports 3-arg and 5-arg construction and serializes full metadata in toJSON()', () => {
      const err3 = new OlxWafError('https://www.olx.pl/api/v1/offers/', 403, 'Challenge detected');
      expect(err3.code).toBe('OLX_WAF_BLOCKED');
      expect(err3.statusCode).toBe(403);
      expect(err3.url).toBe('https://www.olx.pl/api/v1/offers/');
      expect(err3.toJSON()).toEqual({
        error: true,
        name: 'OlxWafError',
        code: 'OLX_WAF_BLOCKED',
        message:
          'Request to https://www.olx.pl/api/v1/offers/ was blocked by WAF / anti-bot protection (HTTP 403): Challenge detected',
        statusCode: 403,
        url: 'https://www.olx.pl/api/v1/offers/',
      });

      const err5 = new OlxWafError(
        'https://www.olx.pl/api/v1/offers/',
        429,
        'CloudFront WAF challenge',
        45_000,
        {
          source: 'upstream',
          marker: 'cloudfront',
          retryAfterSource: 'header',
          upstreamRetryAfter: '45',
          usedAuthToken: true,
          strikeCount: 2,
        }
      );
      expect(err5.toJSON()).toEqual({
        error: true,
        name: 'OlxWafError',
        code: 'OLX_WAF_BLOCKED',
        message:
          'Request to https://www.olx.pl/api/v1/offers/ was blocked by WAF / anti-bot protection (HTTP 429): CloudFront WAF challenge',
        statusCode: 429,
        url: 'https://www.olx.pl/api/v1/offers/',
        retryAfterMs: 45_000,
        source: 'upstream',
        marker: 'cloudfront',
        retryAfterSource: 'header',
        upstreamRetryAfter: '45',
        usedAuthToken: true,
        strikeCount: 2,
      });
    });

    it('redacts proxy credentials, cookies, JWTs, and query secrets across OlxWafError fields and sanitizes upstreamRetryAfter', () => {
      const longRetryAfter = `120\r\n\tBearer secret_jwt_token_value ${'x'.repeat(160)}`;
      const wafErr = new OlxWafError(
        'http://proxyuser:proxypass@10.0.0.1:8080/offers?access_token=secret_access_123',
        403,
        'Cookie: session=abc_secret\nAuthorization: Bearer super_secret_token_999\neyJhbGciOi.eyJzdWIiOi.sig12345',
        30_000,
        {
          source: 'upstream',
          marker: 'cloudflare',
          retryAfterSource: 'header',
          upstreamRetryAfter: longRetryAfter,
        }
      );

      expect(wafErr.url).toBe('http://proxyuser:***@10.0.0.1:8080/offers?access_token=***');
      expect(wafErr.message).not.toContain('proxypass');
      expect(wafErr.message).not.toContain('secret_access_123');
      expect(wafErr.message).not.toContain('super_secret_token_999');
      expect(wafErr.message).not.toContain('eyJhbGciOi.eyJzdWIiOi.sig12345');
      expect(wafErr.message).toContain('Cookie: ***');
      expect(wafErr.message).toContain('Authorization: ***');
      expect(wafErr.message).toContain('eyJ***.***');

      expect(wafErr.upstreamRetryAfter).toBeDefined();
      expect(wafErr.upstreamRetryAfter).not.toMatch(/[\r\n\t]/);
      expect(wafErr.upstreamRetryAfter).not.toContain('secret_jwt_token_value');
      expect(wafErr.upstreamRetryAfter!.length).toBeLessThanOrEqual(128);

      const blankRetryErr = new OlxWafError('https://www.olx.pl/', 429, undefined, 5_000, {
        upstreamRetryAfter: ' \r\n\t ',
      });
      expect(blankRetryErr.upstreamRetryAfter).toBeUndefined();
      expect('upstreamRetryAfter' in blankRetryErr.toJSON()).toBe(false);
    });

    it('redacts secrets in OlxError, OlxApiError, and OlxGeoBlockError', () => {
      const base = new OlxError(
        'Failed via http://user:pass123@proxy.local:3128 with refresh_token=ref_secret_abc'
      );
      expect(base.message).not.toContain('pass123');
      expect(base.message).not.toContain('ref_secret_abc');
      expect(base.message).toContain('http://user:***@proxy.local:3128');
      expect(base.message).toContain('refresh_token=***');

      const longBody = `{"access_token":"tok_secret_xyz"} ${'a'.repeat(1100)}`;
      const api = new OlxApiError(
        'Bearer my_secret_bearer_token failed',
        500,
        'https://u:p@www.olx.pl/api?client_secret=cs_123',
        longBody
      );
      expect(api.message).not.toContain('my_secret_bearer_token');
      expect(api.url).toBe('https://u:***@www.olx.pl/api?client_secret=***');
      expect(api.responseBody).not.toContain('tok_secret_xyz');
      expect(api.responseBody).toContain('"access_token":"***"');
      expect(api.responseBody!.endsWith('...[truncated]')).toBe(true);
      expect(api.responseBody!.length).toBeLessThanOrEqual(1000 + '...[truncated]'.length);

      const geo = new OlxGeoBlockError('olx.in', 'https://u:geopass@www.olx.in/api/v2?id_token=id_999');
      expect(geo.url).toBe('https://u:***@www.olx.in/api/v2?id_token=***');
      expect(geo.message).not.toContain('geopass');
      expect(geo.message).not.toContain('id_999');
    });

    it('redacts secrets in requestJson redirect/parse error paths and fetchImageAsBase64 errors', async () => {
      const proxyUrl = 'http://puser:psecret@proxy.internal:8080';
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 302,
          headers: { location: 'https://www.olx.pl/login' },
          body: 'Redirecting with Bearer secret_redirect_jwt_token',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: 'not-json access_token=secret_body_token_123',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html>proxy http://puser:psecret@proxy.internal:8080 Bearer img_secret_jwt_123</html>',
        });

      const client = createClient({ requester: req, proxyUrl });

      // 1) requestJson 3xx redirect error path
      await expect(
        client.requestJson({
          url: 'https://www.olx.pl/api/v1/offers/?access_token=url_secret_1',
          followRedirect: false,
        })
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(OlxApiError);
        const json = JSON.stringify((err as OlxApiError).toJSON());
        expect(json).not.toContain('url_secret_1');
        expect(json).not.toContain('secret_redirect_jwt_token');
        expect(json).not.toContain('psecret');
        return true;
      });

      // 2) requestJson malformed JSON error path
      await expect(
        client.requestJson({
          url: 'https://www.olx.pl/api/v1/offers/?refresh_token=url_secret_2',
        })
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(OlxApiError);
        const json = JSON.stringify((err as OlxApiError).toJSON());
        expect(json).not.toContain('url_secret_2');
        expect(json).not.toContain('secret_body_token_123');
        return true;
      });

      // 3) fetchImageAsBase64 non-image error path
      await expect(
        client.fetchImageAsBase64('https://ireland.apollo.olxcdn.com/v1/files/abc/image?access_token=img_tok')
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(OlxApiError);
        const json = JSON.stringify((err as OlxApiError).toJSON());
        expect(json).not.toContain('img_tok');
        expect(json).not.toContain('img_secret_jwt_123');
        expect(json).not.toContain('psecret');
        return true;
      });
    });
  });

  describe('2. detectWafChallenge & html_on_json_endpoint', () => {
    it.each<[number, string, WafChallengeMarker]>([
      [403, '<html><title>Attention Required! | Cloudflare</title></html>', 'cloudflare'],
      [429, '<div class="cf-turnstile"></div>', 'cloudflare'],
      [200, '<html><title>Just a moment...</title>Cloudflare</html>', 'cloudflare'],
      [403, '<html>Generated by cloudfront (CloudFront)</html>', 'cloudfront'],
      [429, '<div id="x-amzn-waf-action">blocked</div>', 'cloudfront'],
      [200, '<script src="https://edge.awswaf.com/challenge.js"></script>', 'cloudfront'],
      [403, '<html><title>Access Denied</title>Reference #18.2a3b.1234</html>', 'akamai'],
      [429, '<html>AkamaiGHost error page</html>', 'akamai'],
      [403, '<html><div class="g-recaptcha"></div></html>', 'captcha'],
      [429, '<html><div class="hcaptcha"></div></html>', 'captcha'],
      [200, '<html><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe></html>', 'captcha'],
      [403, '<!doctype html><html><head><title>Blocked</title></head><body>Nope</body></html>', 'html_403_challenge'],
      [429, '<!doctype html><html><body>Rate limited HTML</body></html>', 'html_429_challenge'],
    ])('detects %i challenge as marker "%s"', (statusCode, body, expectedMarker) => {
      const detected = detectWafChallenge(statusCode, body);
      expect(detected).toBeDefined();
      expect(detected?.marker).toBe(expectedMarker);
    });

    it('detects html_on_json_endpoint when requestJson receives HTTP 200 HTML challenge', async () => {
      const req = vi.fn<HttpRequester>().mockResolvedValueOnce({
        statusCode: 200,
        headers: { 'content-type': 'text/html' },
        body: '  <!DOCTYPE html><html><body>Please enable JS</body></html>',
      });
      const client = createClient({ requester: req });

      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        statusCode: 200,
        marker: 'html_on_json_endpoint',
        source: 'upstream',
      });
    });

    it('avoids false positives on plain JSON 403/429, plain text 429, and HTTP 200 __PRERENDERED_STATE__ pages', () => {
      expect(detectWafChallenge(403, '{"error":"Forbidden"}')).toBeUndefined();
      expect(detectWafChallenge(429, '{"error":"rate_limit_exceeded"}')).toBeUndefined();
      expect(detectWafChallenge(429, 'Rate limit exceeded')).toBeUndefined();
      expect(detectWafChallenge(503, '<html>Service Unavailable</html>')).toBeUndefined();

      const prerenderedHtml = `
        <!doctype html>
        <html>
          <head>
            <script src="https://d123.cloudfront.net/app.js"></script>
            <script src="https://cdn.akamai.net/ak.js"></script>
            <script src="https://www.google.com/recaptcha/api.js"></script>
          </head>
          <body>
            <script>window.__PRERENDERED_STATE__ = JSON.stringify({"listing":{}});</script>
          </body>
        </html>
      `;
      expect(detectWafChallenge(200, prerenderedHtml)).toBeUndefined();
    });
  });

  describe('3. OlxHttpClient Constructor & Env Var Precedence', () => {
    it('applies production defaults without requester and auto-disables RPM when requester is injected', () => {
      const prodClient = new OlxHttpClient();
      createdClients.push(prodClient);
      expect(prodClient.getRateLimitStatus('olx.pl')).toEqual({
        domain: 'olx.pl',
        minRequestIntervalMs: DEFAULT_MIN_REQUEST_INTERVAL_MS,
        maxRequestsPerMinute: DEFAULT_MAX_REQUESTS_PER_MINUTE,
        recentRequestsInWindow: 0,
        queuedRequests: 0,
      });

      const mockReq = vi.fn<HttpRequester>();
      const testClient = new OlxHttpClient({ requester: mockReq });
      createdClients.push(testClient);
      expect(testClient.getRateLimitStatus('olx.pl')).toEqual({
        domain: 'olx.pl',
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 0,
        recentRequestsInWindow: 0,
        queuedRequests: 0,
      });
    });

    it('honors config > env > default precedence for timeout, interval, RPM, and WAF cooldown', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      process.env.OLX_HTTP_TIMEOUT_MS = '7500';
      process.env.OLX_MIN_REQUEST_INTERVAL_MS = '400';
      process.env.OLX_MAX_REQUESTS_PER_MINUTE = '25';
      process.env.OLX_WAF_COOLDOWN_MS = '45000';

      const envReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 403,
        headers: {},
        body: '<html><title>Access Denied</title>Reference #1</html>',
      });
      const envClient = new OlxHttpClient({ requester: envReq, baseRetryDelayMs: 0 });
      createdClients.push(envClient);

      expect(envClient.getRateLimitStatus('olx.pl')).toMatchObject({
        minRequestIntervalMs: 400,
        maxRequestsPerMinute: 25,
      });

      // Strike 1 = 30s, Strike 2 capped at 45s (instead of 120s) by OLX_WAF_COOLDOWN_MS
      await expect(
        envClient.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({ retryAfterMs: 30_000, strikeCount: 1 });
      expect((envReq.mock.calls[0]![0] as { timeout: { request: number } }).timeout.request).toBe(
        7500
      );

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(
        envClient.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({ retryAfterMs: 45_000, strikeCount: 2 });

      // Explicit config overrides env vars
      const cfgReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 403,
        headers: {},
        body: '<html><title>Access Denied</title>Reference #2</html>',
      });
      const cfgClient = new OlxHttpClient({
        requester: cfgReq,
        timeoutMs: 3200,
        minRequestIntervalMs: 120,
        maxRequestsPerMinute: 10,
        wafCooldownMs: 20_000,
        baseRetryDelayMs: 0,
      });
      createdClients.push(cfgClient);

      expect(cfgClient.getRateLimitStatus('olx.pl')).toMatchObject({
        minRequestIntervalMs: 120,
        maxRequestsPerMinute: 10,
      });
      await expect(
        cfgClient.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({ retryAfterMs: 20_000, strikeCount: 1 });
      expect((cfgReq.mock.calls[0]![0] as { timeout: { request: number } }).timeout.request).toBe(
        3200
      );

      // Invalid env strings fall back cleanly to defaults
      process.env.OLX_HTTP_TIMEOUT_MS = '0';
      process.env.OLX_MIN_REQUEST_INTERVAL_MS = '-10';
      process.env.OLX_MAX_REQUESTS_PER_MINUTE = 'abc';
      process.env.OLX_WAF_COOLDOWN_MS = 'not-int';
      const fallbackProd = new OlxHttpClient();
      createdClients.push(fallbackProd);
      expect(fallbackProd.getRateLimitStatus('olx.pl')).toMatchObject({
        minRequestIntervalMs: DEFAULT_MIN_REQUEST_INTERVAL_MS,
        maxRequestsPerMinute: DEFAULT_MAX_REQUESTS_PER_MINUTE,
      });
      expect(DEFAULT_WAF_COOLDOWN_MS).toBe(300_000);
      expect(DEFAULT_WAF_COOLDOWN_STEPS_MS).toEqual([30_000, 120_000, 300_000]);
    });
  });

  describe('4. Per-Host Pacing, Rolling 60s Window & Subdomain Aggregation', () => {
    it('allows concurrent requests when minRequestIntervalMs=0 while enforcing rolling 60s maxRequestsPerMinute', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const startTimes: number[] = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async () => {
        startTimes.push(Date.now());
        return { statusCode: 200, headers: {}, body: '{"ok":true}' };
      });

      const client = createClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 3,
      });

      const t0 = Date.now();
      const promises = [1, 2, 3, 4].map((n) =>
        client.requestJson({ url: `https://www.olx.pl/api/v1/offers/?page=${n}`, domain: 'olx.pl' })
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(startTimes).toEqual([t0, t0, t0]);
      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 3,
        queuedRequests: 1,
      });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(startTimes).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(promises);
      expect(startTimes).toEqual([t0, t0, t0, t0 + 60_000]);
      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });
    });

    it('serializes per host when minRequestIntervalMs > 0 with 0..150ms jitter', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));
      vi.spyOn(Math, 'random').mockReturnValue(0.5); // floor(0.5 * 151) = 75ms jitter

      const execTimes: number[] = [];
      const req = vi.fn<HttpRequester>().mockImplementation(async () => {
        execTimes.push(Date.now());
        return { statusCode: 200, headers: {}, body: '{"ok":true}' };
      });

      const client = createClient({
        requester: req,
        minRequestIntervalMs: 500,
        maxRequestsPerMinute: 60,
      });

      const p1 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/1' });
      const p2 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/2' });

      await vi.advanceTimersByTimeAsync(574);
      expect(execTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([p1, p2]);
      expect(execTimes).toHaveLength(2);
      expect(execTimes[1]! - execTimes[0]!).toBe(575);
    });

    it('aggregates domain + *.domain hosts in getRateLimitStatus(domain) while isolating external CDN hosts', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      let resolveWww!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      const callOrder: string[] = [];

      const req = vi.fn<HttpRequester>().mockImplementation((opts) => {
        const url = String(opts.url);
        callOrder.push(url);
        if (url.startsWith('https://www.olx.pl/')) {
          return new Promise((resolve) => {
            resolveWww = resolve;
          });
        }
        if (url.includes('olxcdn.com')) {
          return Promise.resolve({
            statusCode: 200,
            headers: { 'content-type': 'image/jpeg' },
            body: '',
            rawBody: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          });
        }
        return Promise.resolve({ statusCode: 200, headers: {}, body: '{"ok":true}' });
      });

      const client = createClient({
        requester: req,
        minRequestIntervalMs: 800,
        maxRequestsPerMinute: 30,
      });

      const wwwP1 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/1', domain: 'olx.pl' });
      const wwwP2 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/2', domain: 'olx.pl' });
      await vi.advanceTimersByTimeAsync(0);

      // www.olx.pl has 1 in-flight + 1 queued; auth.olx.pl and ireland.apollo.olxcdn.com do not contend with www.olx.pl
      const authP = client.requestJson({ url: 'https://auth.olx.pl/oauth/token', domain: 'olx.pl' });
      const chatP = client.requestJson({
        url: 'https://api.chat.olx.pl/api/threads',
        domain: 'olx.pl',
      });
      const cdnP = client.fetchImageAsBase64(
        'https://ireland.apollo.olxcdn.com/v1/files/img1/image',
        'olx.pl'
      );

      await Promise.all([authP, chatP, cdnP]);
      expect(callOrder).toEqual([
        'https://www.olx.pl/api/v1/offers/1',
        'https://auth.olx.pl/oauth/token',
        'https://api.chat.olx.pl/api/threads',
        'https://ireland.apollo.olxcdn.com/v1/files/img1/image',
      ]);

      // Aggregation includes www.olx.pl (1 done + 1 queued), auth.olx.pl (1), api.chat.olx.pl (1) = 3 recent, 2 queued (wwwP1 + wwwP2)
      // CDN host ireland.apollo.olxcdn.com is excluded from olx.pl rateLimit aggregation!
      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        domain: 'olx.pl',
        recentRequestsInWindow: 3,
        queuedRequests: 2,
      });

      resolveWww({ statusCode: 200, headers: {}, body: '{"ok":true}' });
      await wwwP1;
      await vi.advanceTimersByTimeAsync(1_000);
      resolveWww({ statusCode: 200, headers: {}, body: '{"ok":true}' });
      await wwwP2;

      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 4,
        queuedRequests: 0,
      });
    });

    it('fast-fails queued concurrent requests with source="circuit_breaker" without hitting requester or recording window timestamps', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      let resolveFirst!: (res: { statusCode: number; headers: Record<string, string>; body: string }) => void;
      const req = vi.fn<HttpRequester>().mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          })
      );

      const client = createClient({
        requester: req,
        minRequestIntervalMs: 500,
        maxRequestsPerMinute: 20,
      });

      const p1 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/a' }).catch((e) => e as unknown);
      const p2 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/b' }).catch((e) => e as unknown);
      const p3 = client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/c' }).catch((e) => e as unknown);

      await vi.advanceTimersByTimeAsync(0);
      expect(client.getRateLimitStatus('olx.pl').queuedRequests).toBe(3);
      expect(req).toHaveBeenCalledTimes(1);

      resolveFirst({
        statusCode: 403,
        headers: {},
        body: '<html><title>Attention Required! | Cloudflare</title></html>',
      });

      const [e1, e2, e3] = await Promise.all([p1, p2, p3]);
      expect(req).toHaveBeenCalledTimes(1);

      expect(e1).toBeInstanceOf(OlxWafError);
      expect((e1 as OlxWafError).toJSON()).toMatchObject({
        source: 'upstream',
        marker: 'cloudflare',
        retryAfterSource: 'fallback',
        retryAfterMs: 30_000,
        strikeCount: 1,
      });

      for (const queued of [e2, e3]) {
        expect(queued).toBeInstanceOf(OlxWafError);
        expect((queued as OlxWafError).toJSON()).toMatchObject({
          source: 'circuit_breaker',
          marker: 'cloudflare',
          retryAfterSource: 'fallback',
          retryAfterMs: 30_000,
          strikeCount: 1,
        });
      }

      expect(client.getRateLimitStatus('olx.pl')).toMatchObject({
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });
    });

    it('prunes stale requestTimestamps entries >60s apart in runWithPacing even when minRequestIntervalMs=0 and maxRequestsPerMinute=0', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 200,
        headers: {},
        body: '{"ok":true}',
      });

      const client = createClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 0,
      });

      await client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/1', domain: 'olx.pl' });
      await client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/2', domain: 'olx.pl' });
      await client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/3', domain: 'olx.pl' });
      expect(client.getRateLimitStatus('olx.pl').recentRequestsInWindow).toBe(3);

      // Advance past the 60s rolling window and execute a fresh request
      await vi.advanceTimersByTimeAsync(60_001);
      await client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/4', domain: 'olx.pl' });

      // Verify runWithPacing pruned stale timestamps on entry without relying on getRateLimitStatus()
      const hostPacing = Reflect.get(client, 'hostPacing') as Map<
        string,
        { requestTimestamps: number[] }
      >;
      const hostTimestamps = hostPacing.get('www.olx.pl')?.requestTimestamps;
      expect(hostTimestamps).toHaveLength(1);
      expect(hostTimestamps?.[0]).toBe(Date.now());
      expect(client.getRateLimitStatus('olx.pl').recentRequestsInWindow).toBe(1);
    });
  });

  describe('5. Adaptive WAF Cooldown Ladder, Retry-After, 429 Ordering, Clean Recovery & Geo-Block Precedence', () => {
    it('escalates 30s -> 120s -> 300s (capped by wafCooldownMs), tracks usedAuthToken, and resets on clean 2xx', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 403,
        headers: {},
        body: '<html>Generated by cloudfront</html>',
      });
      const client = createClient({ requester: req });

      await expect(
        client.requestJson({
          url: 'https://www.olx.pl/api/v1/offers/',
          headers: { Authorization: 'Bearer valid_jwt_token_123456' },
        })
      ).rejects.toMatchObject({
        retryAfterMs: 30_000,
        retryAfterSource: 'fallback',
        usedAuthToken: true,
        strikeCount: 1,
      });

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        retryAfterMs: 120_000,
        retryAfterSource: 'fallback',
        usedAuthToken: false,
        strikeCount: 2,
      });

      await vi.advanceTimersByTimeAsync(120_000);
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        retryAfterMs: 300_000,
        retryAfterSource: 'fallback',
        strikeCount: 3,
      });

      // After 300s, clean 200 JSON clears wafState and resets strike counter
      await vi.advanceTimersByTimeAsync(300_000);
      req.mockResolvedValueOnce({
        statusCode: 200,
        headers: {},
        body: '{"data":[]}',
      });
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).resolves.toEqual({ data: [] });

      expect(client.getWafStatus('olx.pl')).toEqual({ domain: 'olx.pl', blocked: false });

      // Next strike starts back at 1 (30s)
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        retryAfterMs: 30_000,
        strikeCount: 1,
      });
    });

    it('clamps positive fractional wafCooldownMs (0.5) and wafCooldownStepsMs ([0.5]) to 1 ms so WAF breaker still engages', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: {},
          body: '<html>Generated by cloudfront</html>',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '{"recovered":true}',
        });

      const client = createClient({
        requester: req,
        wafCooldownMs: 0.5,
        wafCooldownStepsMs: [0.5],
      });

      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        source: 'upstream',
        retryAfterMs: 1,
        strikeCount: 1,
      });

      expect(client.getWafStatus('olx.pl')).toMatchObject({
        domain: 'olx.pl',
        blocked: true,
        retryAfterMs: 1,
        strikeCount: 1,
      });

      // Immediate second call fast-fails via circuit_breaker without hitting requester
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        source: 'circuit_breaker',
        retryAfterMs: 1,
      });
      expect(req).toHaveBeenCalledTimes(1);

      // After 1 ms, cooldown expires and next request reaches upstream
      await vi.advanceTimersByTimeAsync(1);
      expect(client.getWafStatus('olx.pl').blocked).toBe(false);
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).resolves.toEqual({ recovered: true });
      expect(req).toHaveBeenCalledTimes(2);
    });

    it('clamps Retry-After [5s, 600s] and honors strike 1 vs strike >= 2 precedence', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const req = vi.fn<HttpRequester>();
      const client = createClient({ requester: req });

      // Strike 1: Retry-After: 2 -> clamped up to 5_000ms ('header')
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '2' },
        body: '<html><div class="cf-chl-widget"></div></html>',
      });
      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        retryAfterMs: 5_000,
        retryAfterSource: 'header',
        upstreamRetryAfter: '2',
        strikeCount: 1,
      });

      // Strike 2: Retry-After: 20 (< 120s ladder) -> uses ladder 120_000ms ('fallback')
      await vi.advanceTimersByTimeAsync(5_000);
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '20' },
        body: '<html><div class="cf-chl-widget"></div></html>',
      });
      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        retryAfterMs: 120_000,
        retryAfterSource: 'fallback',
        upstreamRetryAfter: '20',
        strikeCount: 2,
      });

      // Strike 3: Retry-After: 900 (>= 300s ladder) -> clamped to 600_000ms ('header')
      await vi.advanceTimersByTimeAsync(120_000);
      req.mockResolvedValueOnce({
        statusCode: 429,
        headers: { 'retry-after': '900' },
        body: '<html><div class="cf-chl-widget"></div></html>',
      });
      await expect(
        client.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        retryAfterMs: 600_000,
        retryAfterSource: 'header',
        upstreamRetryAfter: '900',
        strikeCount: 3,
      });
    });

    it('trips WAF immediately on 429 HTML without retrying, while plain JSON 429 advances pacing floor and retries', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      // 429 HTML -> 0 retries even with maxRetries=2
      const htmlReq = vi.fn<HttpRequester>().mockResolvedValue({
        statusCode: 429,
        headers: {},
        body: '<!doctype html><html><body>Blocked 429</body></html>',
      });
      const htmlClient = createClient({ requester: htmlReq, maxRetries: 2 });
      await expect(
        htmlClient.requestText({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        marker: 'html_429_challenge',
      });
      expect(htmlReq).toHaveBeenCalledTimes(1);

      // Plain JSON 429 -> advances nextAllowedAt floor & retries
      const callTimes: number[] = [];
      const jsonReq = vi
        .fn<HttpRequester>()
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return {
            statusCode: 429,
            headers: { 'retry-after': '6' },
            body: '{"error":"rate_limit_exceeded"}',
          };
        })
        .mockImplementationOnce(async () => {
          callTimes.push(Date.now());
          return {
            statusCode: 200,
            headers: {},
            body: '{"ok":true}',
          };
        });

      const jsonClient = createClient({ requester: jsonReq, maxRetries: 1, baseRetryDelayMs: 0 });
      const resPromise = jsonClient.requestJson<{ ok: boolean }>({
        url: 'https://www.olx.pl/api/v1/offers/',
      });

      await vi.advanceTimersByTimeAsync(5_999);
      expect(callTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await expect(resPromise).resolves.toEqual({ ok: true });
      expect(callTimes).toHaveLength(2);
      expect(callTimes[1]! - callTimes[0]!).toBe(6_000);
      expect(jsonClient.getWafStatus('olx.pl').blocked).toBe(false);
    });

    it('clears wafState on 200..299 JSON / 200..399 text and does not clear on 3xx JSON response', async () => {
      const req = vi.fn<HttpRequester>();
      const client = createClient({ requester: req });

      // Trip WAF on olx.pl
      req.mockResolvedValueOnce({
        statusCode: 403,
        headers: {},
        body: '<html><title>Access Denied</title>Reference #99</html>',
      });
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/' })
      ).rejects.toBeInstanceOf(OlxWafError);
      expect(client.getWafStatus('olx.pl').blocked).toBe(true);

      // 302 on requestJson (with bypassWafCheck) throws OlxApiError and MUST NOT clear wafState
      req.mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'https://www.olx.pl/login' },
        body: '',
      });
      await expect(
        client.requestJson({
          url: 'https://www.olx.pl/api/v1/offers/',
          followRedirect: false,
          bypassWafCheck: true,
        })
      ).rejects.toBeInstanceOf(OlxApiError);
      expect(client.getWafStatus('olx.pl').blocked).toBe(true);

      // 302 on requestText (with bypassWafCheck) MUST NOT clear wafState; only 2xx clears wafState
      req.mockResolvedValueOnce({
        statusCode: 302,
        headers: { location: 'https://www.olx.pl/d/oferta/123' },
        body: '',
      });
      const textRes = await client.requestText({
        url: 'https://www.olx.pl/d/oferta/123',
        followRedirect: false,
        bypassWafCheck: true,
      });
      expect(textRes.statusCode).toBe(302);
      expect(client.getWafStatus('olx.pl').blocked).toBe(true);

      // 200 OK clears wafState
      req.mockResolvedValueOnce({
        statusCode: 200,
        headers: {},
        body: '<html>ok</html>',
      });
      const okRes = await client.requestText({
        url: 'https://www.olx.pl/d/oferta/123',
        bypassWafCheck: true,
      });
      expect(okRes.statusCode).toBe(200);
      expect(client.getWafStatus('olx.pl')).toEqual({ domain: 'olx.pl', blocked: false });
    });

    it('isolates skipWafBreakerTrip=true (direct offer & fetchImageAsBase64) from domain wafState', async () => {
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: {},
          body: '<html>Generated by cloudfront</html>',
        })
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: {},
          body: '<html><title>Access Denied</title>Reference #7</html>',
        });

      const client = createClient({ requester: req });

      await expect(
        client.requestJson({
          url: 'https://www.olx.pl/api/v1/offers/12345',
          domain: 'olx.pl',
          skipWafBreakerTrip: true,
        })
      ).rejects.toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        source: 'upstream',
        marker: 'cloudfront',
      });
      expect(client.getWafStatus('olx.pl').blocked).toBe(false);

      await expect(
        client.fetchImageAsBase64('https://ireland.apollo.olxcdn.com/v1/files/xyz/image', 'olx.pl')
      ).rejects.toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        source: 'upstream',
        marker: 'akamai',
      });
      expect(client.getWafStatus('olx.pl').blocked).toBe(false);
    });

    it('gives OlxGeoBlockError precedence on olx.in / olx.co.id without setting wafState or retrying', async () => {
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 403,
          headers: {},
          body: '<html><title>Access Denied</title>Reference #18.1234</html>',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '<!doctype html><html><body>Akamai geo fence</body></html>',
        });

      const client = createClient({ requester: req, maxRetries: 2 });

      await expect(
        client.requestJson({
          url: 'https://www.olx.in/api/relevance/v4/search',
          domain: 'olx.in',
        })
      ).rejects.toBeInstanceOf(OlxGeoBlockError);
      expect(client.getWafStatus('olx.in').blocked).toBe(false);

      await expect(
        client.requestJson({
          url: 'https://www.olx.co.id/api/relevance/v4/search',
          domain: 'olx.co.id',
        })
      ).rejects.toBeInstanceOf(OlxGeoBlockError);
      expect(client.getWafStatus('olx.co.id').blocked).toBe(false);
      expect(req).toHaveBeenCalledTimes(2);
    });
  });

  describe('6. calculateBackoffDelay Strict /^\\d+$/ Parsing', () => {
    it('parses pure digit strings, uses Date.parse for ISO/HTTP dates, and falls back on non-integer suffixes like "3s"', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));

      const client = createClient({ baseRetryDelayMs: 0 });
      expect(client.calculateBackoffDelay(1, '3')).toBe(3_000);
      expect(client.calculateBackoffDelay(1, '25')).toBe(10_000);

      // ISO date 3s in the future must resolve to 3000ms (NOT 10000ms from parseInt("2026-..."))
      const isoFuture = new Date(Date.now() + 3_000).toISOString();
      expect(client.calculateBackoffDelay(1, isoFuture)).toBe(3_000);

      const utcFuture = new Date(Date.now() + 4_000).toUTCString();
      expect(client.calculateBackoffDelay(1, utcFuture)).toBe(4_000);

      // "3s" must NOT parse leading 3 as 3000ms; falls back cleanly to baseRetryDelayMs logic
      expect(client.calculateBackoffDelay(1, '3s')).toBe(0);

      const backoffClient = createClient({ baseRetryDelayMs: 200 });
      vi.spyOn(Math, 'random').mockReturnValue(0);
      expect(backoffClient.calculateBackoffDelay(1, '3s')).toBe(200);
    });
  });

  describe('7. performHealthCheck wafStatus, rateLimit & probeNetwork Recovery', () => {
    it('reports strictly camelCase wafStatus + rateLimit, marks degraded when blocked, and recovers via bypassWafCheck probe', async () => {
      const storage = await createTempAuthStorage();
      const req = vi
        .fn<HttpRequester>()
        .mockResolvedValueOnce({
          statusCode: 429,
          headers: { 'retry-after': '40' },
          body: '<html><div class="g-recaptcha"></div></html>',
        })
        .mockResolvedValueOnce({
          statusCode: 200,
          headers: {},
          body: '{"data":[]}',
        });

      const client = createClient({
        requester: req,
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 25,
      });

      // Trip WAF prior to health check
      await expect(
        client.requestJson({ url: 'https://www.olx.pl/api/v1/offers/', domain: 'olx.pl' })
      ).rejects.toBeInstanceOf(OlxWafError);

      // Offline health check reports degraded + full camelCase diagnostics
      const degradedReport = await performHealthCheck({
        probeNetwork: false,
        httpClient: client,
        authStorage: storage,
      });

      expect(degradedReport.status).toBe('degraded');
      for (const domain of SUPPORTED_DOMAINS) {
        expect(degradedReport.wafStatus[domain]).toBeDefined();
        expect(degradedReport.rateLimit[domain]).toBeDefined();
      }
      expect(degradedReport.wafStatus['olx.pl']).toMatchObject({
        domain: 'olx.pl',
        blocked: true,
        strikeCount: 1,
        lastStatusCode: 429,
        lastMarker: 'captcha',
        lastRetryAfterSource: 'header',
        lastUpstreamRetryAfter: '40',
      });
      expect(degradedReport.rateLimit['olx.pl']).toEqual({
        domain: 'olx.pl',
        minRequestIntervalMs: 0,
        maxRequestsPerMinute: 25,
        recentRequestsInWindow: 1,
        queuedRequests: 0,
      });

      const serialized = JSON.stringify(degradedReport);
      expect(serialized).not.toMatch(/"[a-z]+_[a-z_]+"/);

      // probeNetwork: true passes bypassWafCheck: true, reaches upstream despite cooldown, and clears wafState on 200
      const recoveredReport = await performHealthCheck({
        probeNetwork: true,
        domain: 'olx.pl',
        httpClient: client,
        authStorage: storage,
      });

      expect(req).toHaveBeenCalledTimes(2);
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
      expect(recoveredReport.rateLimit['olx.pl']).toMatchObject({
        recentRequestsInWindow: 2,
        queuedRequests: 0,
      });
    });
  });

  describe('8. AuthManager OlxWafError Propagation Without Manual-Intervention Lockout', () => {
    it('propagates OlxWafError from requestRefreshTokenGrant without triggering session_revoked or autoRefresh lockout', async () => {
      const storage = await createTempAuthStorage();
      await storage.saveTokens({
        domain: 'olx.pl',
        accessToken: 'expired-access',
        refreshToken: 'valid-refresh',
        tokenType: 'Bearer',
        expiresAt: Date.now() - 10_000,
        obtainedAt: Date.now() - 3600_000,
      });

      const req = vi.fn<HttpRequester>().mockResolvedValueOnce({
        statusCode: 403,
        headers: {},
        body: '<html><title>Attention Required! | Cloudflare</title></html>',
      });
      const client = createClient({ requester: req });
      const alertNotifier = new SessionAlertNotifier();
      const notifySpy = vi.spyOn(alertNotifier, 'notify').mockResolvedValue(false);
      const fallbackProvider: SessionRefreshProvider = {
        refreshSession: vi.fn(async () => 'should-not-be-called'),
      };

      const authManager = new AuthManager(client, {
        storage,
        alertNotifier,
        sessionRefreshProvider: fallbackProvider,
      });

      await expect(authManager.refreshAccessToken('olx.pl')).rejects.toMatchObject({
        name: 'OlxWafError',
        code: 'OLX_WAF_BLOCKED',
        marker: 'cloudflare',
      });

      expect(fallbackProvider.refreshSession).not.toHaveBeenCalled();
      expect(notifySpy).not.toHaveBeenCalled();
      expect(await storage.getAutoRefreshState('olx.pl')).toBeUndefined();
    });

    it('unwraps and propagates OlxWafError (direct or via cause) from attemptExternalSessionRefresh without lockout or refresh_failed alert', async () => {
      for (const mode of ['direct', 'cause_chain'] as const) {
        const storage = await createTempAuthStorage();
        const client = createClient({ requester: vi.fn<HttpRequester>() });
        const alertNotifier = new SessionAlertNotifier();
        const notifySpy = vi.spyOn(alertNotifier, 'notify').mockResolvedValue(false);

        const wafErr = new OlxWafError(
          'https://auth.olx.pl/oauth/token',
          429,
          'CloudFront challenge',
          30_000,
          { source: 'upstream', marker: 'cloudfront' }
        );

        const provider: SessionRefreshProvider = {
          refreshSession: vi.fn(async () => {
            if (mode === 'direct') {
              throw wafErr;
            }
            throw new Error('Refresh wrapper failed', { cause: wafErr });
          }),
        };

        const authManager = new AuthManager(client, {
          storage,
          alertNotifier,
          sessionRefreshProvider: provider,
        });

        await expect(authManager.getValidAccessToken('olx.pl')).rejects.toBe(wafErr);
        expect(notifySpy).not.toHaveBeenCalledWith('refresh_failed', expect.anything(), expect.anything());

        const arState = await storage.getAutoRefreshState('olx.pl');
        expect(arState?.requiresManualIntervention).not.toBe(true);
        expect(arState?.cooldownUntil).toBeUndefined();

        const status = await authManager.getAuthStatus('olx.pl');
        expect(status.autoRefresh?.cooldownActive).toBe(false);
        expect(status.autoRefresh?.requiresManualIntervention).not.toBe(true);
      }
    });
  });

  describe('9. formatHelpText() Documentation', () => {
    it('documents OLX_HTTP_TIMEOUT_MS, OLX_MIN_REQUEST_INTERVAL_MS, OLX_MAX_REQUESTS_PER_MINUTE, and OLX_WAF_COOLDOWN_MS', () => {
      const help = formatHelpText();
      expect(help).toContain('OLX_HTTP_TIMEOUT_MS');
      expect(help).toContain('OLX_MIN_REQUEST_INTERVAL_MS');
      expect(help).toContain('OLX_MAX_REQUESTS_PER_MINUTE');
      expect(help).toContain('OLX_WAF_COOLDOWN_MS');
    });
  });
});
