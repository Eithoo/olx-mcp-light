import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { getDomainConfig, isSupportedDomain, SUPPORTED_DOMAINS } from '../../src/config/domains.js';
import {
  OlxApiError,
  OlxAuthError,
  OlxError,
  OlxGeoBlockError,
  OlxWafError,
} from '../../src/http/errors.js';
import { stripHtml } from '../../src/utils/formatters.js';
import { logger } from '../../src/utils/logger.js';
import { LruCache } from '../../src/utils/lru-cache.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function collectFiles(dir: string, extension: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath, extension)));
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('Code Quality, LruCache & Edge-Case Guards', () => {
  describe('Zero "var" Policy Verification (Source & Compiled Bundle)', () => {
    it('contains zero "var" declarations across all TypeScript source files in src/', async () => {
      const srcFiles = await collectFiles(path.join(ROOT_DIR, 'src'), '.ts');
      expect(srcFiles.length).toBeGreaterThanOrEqual(15);

      for (const file of srcFiles) {
        const content = await fs.readFile(file, 'utf-8');
        // Strip comments before checking for var keyword
        const codeOnly = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/.*$/gm, '');
        expect(codeOnly, `Unexpected "var" keyword in ${file}`).not.toMatch(/\bvar\s+/);
      }
    });

    it('contains zero "var" declarations in the compiled dist/index.js bundle', async () => {
      const distPath = path.join(ROOT_DIR, 'dist', 'index.js');
      const content = await fs.readFile(distPath, 'utf-8');
      const codeOnly = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');

      expect(codeOnly).not.toMatch(/\bvar\s+/);
      expect(codeOnly).toContain('const SUPPORTED_DOMAINS =');
      expect(codeOnly).toContain('class OlxError extends Error');
      expect(codeOnly).toContain('class AtlasV1Adapter');
    });
  });

  describe('LruCache', () => {
    it('throws RangeError if maxEntries is less than 1', () => {
      expect(() => new LruCache(0)).toThrow(RangeError);
      expect(() => new LruCache(-5)).toThrow(RangeError);
    });

    it('evicts the least recently used entry when capacity is exceeded', () => {
      const cache = new LruCache<string, number>(3);
      cache.set('a', 1);
      cache.set('b', 2);
      cache.set('c', 3);
      expect(cache.size).toBe(3);

      // Access 'a' so 'b' becomes the least recently used
      expect(cache.get('a')).toBe(1);

      // Adding 'd' should evict 'b'
      cache.set('d', 4);
      expect(cache.size).toBe(3);
      expect(cache.has('b')).toBe(false);
      expect(cache.get('b')).toBeUndefined();
      expect(cache.get('a')).toBe(1);
      expect(cache.get('c')).toBe(3);
      expect(cache.get('d')).toBe(4);
    });

    it('expires entries when TTL elapses', () => {
      vi.useFakeTimers();
      try {
        const cache = new LruCache<string, string>(10, 1000);
        cache.set('token', 'abc');
        expect(cache.has('token')).toBe(true);
        expect(cache.get('token')).toBe('abc');

        vi.advanceTimersByTime(1500);
        expect(cache.has('token')).toBe(false);
        expect(cache.get('token')).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('supports updating existing keys and clearing the store', () => {
      const cache = new LruCache<string, number>(2);
      cache.set('x', 10);
      cache.set('x', 20);
      expect(cache.size).toBe(1);
      expect(cache.get('x')).toBe(20);

      cache.clear();
      expect(cache.size).toBe(0);
    });
  });

  describe('Domain Configuration & Error Serialization', () => {
    it('validates supported domains via isSupportedDomain and throws on invalid getDomainConfig', () => {
      for (const domain of SUPPORTED_DOMAINS) {
        expect(isSupportedDomain(domain)).toBe(true);
      }
      expect(isSupportedDomain('olx.de')).toBe(false);
      expect(isSupportedDomain('')).toBe(false);

      expect(() => getDomainConfig('olx.de' as never)).toThrow(/Unsupported OLX domain/);
    });

    it('serializes OlxError subclasses via toJSON()', () => {
      const baseErr = new OlxError('Base error');
      expect(baseErr.toJSON()).toEqual({
        error: true,
        name: 'OlxError',
        code: 'OLX_ERROR',
        message: 'Base error',
      });

      const apiErr = new OlxApiError('Bad request', 400, 'https://www.olx.pl/api/v1/offers/', '{"err":1}');
      expect(apiErr.toJSON()).toEqual({
        error: true,
        name: 'OlxApiError',
        code: 'OLX_API_ERROR',
        message: 'Bad request',
        statusCode: 400,
        url: 'https://www.olx.pl/api/v1/offers/',
        responseBody: '{"err":1}',
      });

      const authErr = new OlxAuthError('Auth failed');
      expect(authErr.code).toBe('OLX_AUTH_ERROR');

      const wafErr = new OlxWafError('https://www.olx.pl/api/v1/offers/', 403, 'Challenge');
      expect(wafErr.toJSON()).toMatchObject({
        code: 'OLX_WAF_BLOCKED',
        statusCode: 403,
        url: 'https://www.olx.pl/api/v1/offers/',
      });

      const geoErr = new OlxGeoBlockError('olx.in', 'https://www.olx.in/api/v2/items');
      expect(geoErr.toJSON()).toMatchObject({
        code: 'OLX_GEO_BLOCKED',
        domain: 'olx.in',
        url: 'https://www.olx.in/api/v2/items',
      });
    });

    it('preserves full OlxError.toJSON() diagnostic fields in toToolError responses', async () => {
      const { toToolError } = await import('../../src/tools/response.js');
      const apiErr = new OlxApiError(
        'Rate limited',
        429,
        'https://www.olx.pl/api/v1/offers/',
        '{"error":"too_many_requests"}'
      );
      const toolResult = toToolError(apiErr);
      expect(toolResult.isError).toBe(true);
      const parsed = JSON.parse(toolResult.content[0]!.text) as Record<string, unknown>;
      expect(parsed).toEqual({
        error: true,
        name: 'OlxApiError',
        code: 'OLX_API_ERROR',
        message: 'Rate limited',
        statusCode: 429,
        url: 'https://www.olx.pl/api/v1/offers/',
        responseBody: '{"error":"too_many_requests"}',
      });
    });

    it('handles out-of-range numeric HTML entities in stripHtml without throwing RangeError', () => {
      const malformedHtml =
        '<p>Valid &#65; &#x42; and invalid &#999999999; &#xFFFFFFFF; &#55296; &unknownentity;</p>';
      const result = stripHtml(malformedHtml);
      expect(result).toBe(
        'Valid A B and invalid &#999999999; &#xFFFFFFFF; &#55296; &unknownentity;'
      );
    });

    it('matches titles diacritic-insensitively via foldDiacritics and matchesTitleTokens', async () => {
      const { foldDiacritics, matchesTitleTokens } = await import('../../src/utils/formatters.js');
      expect(foldDiacritics('Głośnik Żółty Łódź')).toBe('glosnik zolty lodz');
      expect(matchesTitleTokens('Głośnik Bluetooth JBL Charge 5', 'glosnik jbl')).toBe(true);
      expect(matchesTitleTokens('Glosnik Bluetooth JBL Charge 5', 'głośnik jbl')).toBe(true);
      expect(matchesTitleTokens('Słuchawki Sony', 'glosnik')).toBe(false);
    });

    it('handles circular references in logger metadata without throwing', () => {
      const circular: Record<string, unknown> = { a: 1 };
      circular.self = circular;
      expect(() => logger.debug('Testing circular meta', circular)).not.toThrow();
    });
  });

  describe('Runtime Engine Alignment & Documentation Consistency', () => {
    it('enforces Node >= 24 across package.json, workflows, Dockerfile, and docs', async () => {
      const packageJson = JSON.parse(
        await fs.readFile(path.join(ROOT_DIR, 'package.json'), 'utf-8')
      ) as { engines?: { node?: string } };
      expect(packageJson.engines?.node).toBe('>=24.0.0');

      const dockerfile = await fs.readFile(path.join(ROOT_DIR, 'Dockerfile'), 'utf-8');
      expect(dockerfile).toContain('FROM node:24-alpine AS builder');
      expect(dockerfile).toContain('FROM node:24-alpine AS runner');
      expect(dockerfile).not.toContain('node:20');
      expect(dockerfile).not.toContain('node:22');

      const ciWorkflow = await fs.readFile(
        path.join(ROOT_DIR, '.github', 'workflows', 'ci.yml'),
        'utf-8'
      );
      expect(ciWorkflow).toContain('node-version: [24.x, 26.x]');
      expect(ciWorkflow).not.toContain('20.x');
      expect(ciWorkflow).not.toContain('22.x');

      const releaseWorkflow = await fs.readFile(
        path.join(ROOT_DIR, '.github', 'workflows', 'release.yml'),
        'utf-8'
      );
      expect(releaseWorkflow).toContain('node-version: 24.x');
      expect(releaseWorkflow).not.toContain('22.x');

      const readme = await fs.readFile(path.join(ROOT_DIR, 'README.md'), 'utf-8');
      expect(readme).toContain('badge/node-%3E%3D24.0.0-brightgreen.svg');
      expect(readme).toContain('version 24 or higher');
      expect(readme).not.toContain('version 20 or higher');
      expect(readme).not.toContain('node:22-alpine');
    });
  });
});

