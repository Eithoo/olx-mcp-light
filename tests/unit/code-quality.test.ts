import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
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
import { modernizeBundledEsmOutput } from '../../tsup.config.js';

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

const VAR_JUSTIFICATION_PATTERN = /\bvar-ok:\s*\S+/i;

function isAmbientDeclaration(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  if (sourceFile.isDeclarationFile) {
    return true;
  }
  let current: ts.Node | undefined = node;
  while (current) {
    if ((current.flags & ts.NodeFlags.GlobalAugmentation) !== 0) {
      return true;
    }
    if (ts.canHaveModifiers(current)) {
      const modifiers = ts.getModifiers(current);
      if (modifiers?.some((mod) => mod.kind === ts.SyntaxKind.DeclareKeyword)) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function hasVarJustificationComment(
  node: ts.Node,
  content: string,
  sourceFile: ts.SourceFile
): boolean {
  const target =
    node.parent && ts.isVariableStatement(node.parent) ? node.parent : node;
  const ranges = ts.getLeadingCommentRanges(content, target.getFullStart());
  if (!ranges) {
    return false;
  }
  return ranges.some((range) => {
    const commentText = sourceFile.text.slice(range.pos, range.end);
    return VAR_JUSTIFICATION_PATTERN.test(commentText);
  });
}

function analyzeVarDeclarations(
  content: string,
  fileName: string,
  scriptKind: ts.ScriptKind
): { unjustified: Array<{ line: number; text: string }>; justifiedRuntimeCount: number } {
  const sourceFile = ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );
  const unjustified: Array<{ line: number; text: string }> = [];
  let justifiedRuntimeCount = 0;

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.Const) === 0 &&
      (node.flags & ts.NodeFlags.Let) === 0 &&
      !isAmbientDeclaration(node, sourceFile)
    ) {
      if (hasVarJustificationComment(node, content, sourceFile)) {
        justifiedRuntimeCount++;
      } else {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        unjustified.push({
          line: line + 1,
          text: node.getText(sourceFile),
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { unjustified, justifiedRuntimeCount };
}

describe('Code Quality, LruCache & Edge-Case Guards', () => {
  describe('Modern const/let Policy Verification (Source & Compiled Bundle)', () => {
    it('enforces const/let across src/ while allowing ambient declare/global or explicit var-ok edge cases', async () => {
      const srcFiles = await collectFiles(path.join(ROOT_DIR, 'src'), '.ts');
      expect(srcFiles.length).toBeGreaterThanOrEqual(15);

      for (const file of srcFiles) {
        const content = await fs.readFile(file, 'utf-8');
        const { unjustified } = analyzeVarDeclarations(content, file, ts.ScriptKind.TS);
        expect(unjustified, `Unjustified "var" declaration in ${file}`).toEqual([]);
      }

      // Verify policy helper rejects plain runtime `var` while permitting edge cases
      expect(analyzeVarDeclarations('var legacy = 1;', 'bad.ts', ts.ScriptKind.TS).unjustified).toHaveLength(1);
      expect(
        analyzeVarDeclarations('declare global { var __olxCache: unknown; }', 'ambient.ts', ts.ScriptKind.TS)
      ).toEqual({ unjustified: [], justifiedRuntimeCount: 0 });
      expect(
        analyzeVarDeclarations('declare var __legacyGlobal: unknown;', 'declare.ts', ts.ScriptKind.TS)
      ).toEqual({ unjustified: [], justifiedRuntimeCount: 0 });
      expect(
        analyzeVarDeclarations('// var-ok: intentional function-scope edge case\nvar scoped = 1;', 'ok.ts', ts.ScriptKind.TS)
      ).toEqual({ unjustified: [], justifiedRuntimeCount: 1 });
    });

    it('contains zero unapproved runtime "var" declarations in the compiled dist/index.js bundle', async () => {
      const srcFiles = await collectFiles(path.join(ROOT_DIR, 'src'), '.ts');
      let allowedBundleVars = 0;
      for (const file of srcFiles) {
        const srcContent = await fs.readFile(file, 'utf-8');
        allowedBundleVars += analyzeVarDeclarations(srcContent, file, ts.ScriptKind.TS)
          .justifiedRuntimeCount;
      }

      const distPath = path.join(ROOT_DIR, 'dist', 'index.js');
      const content = await fs.readFile(distPath, 'utf-8');
      const { unjustified } = analyzeVarDeclarations(content, distPath, ts.ScriptKind.JS);

      expect(unjustified.length).toBeLessThanOrEqual(allowedBundleVars);
      expect(content).toContain('const SUPPORTED_DOMAINS =');
      expect(content).toContain('class OlxError extends Error');
      expect(content).toContain('class AtlasV1Adapter');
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

    it('expires entries at exact TTL boundary (>=) and ignores non-positive/non-finite TTLs without evicting', () => {
      vi.useFakeTimers();
      try {
        const cache = new LruCache<string, string>(2, 1000);
        cache.set('a', '1');
        cache.set('b', '2');
        expect(cache.size).toBe(2);

        // Non-positive and non-finite TTLs must not evict oldest entry 'a'
        cache.set('c', '3', 0);
        cache.set('d', '4', -50);
        cache.set('e', '5', Number.NaN);
        cache.set('f', '6', Number.POSITIVE_INFINITY);
        expect(cache.size).toBe(2);
        expect(cache.has('a')).toBe(true);
        expect(cache.has('b')).toBe(true);
        expect(cache.has('c')).toBe(false);

        // Setting an existing key with TTL <= 0 deletes it instead of storing
        cache.set('b', 'updated', 0);
        expect(cache.has('b')).toBe(false);
        expect(cache.size).toBe(1);

        // Exact boundary (Date.now() === expiresAt) expires immediately
        vi.advanceTimersByTime(1000);
        expect(cache.has('a')).toBe(false);
        expect(cache.get('a')).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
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

    it('enforces zero relative internal imports in src/utils/redact.ts', async () => {
      const redactPath = path.join(ROOT_DIR, 'src', 'utils', 'redact.ts');
      const redactContent = await fs.readFile(redactPath, 'utf-8');
      const redactAst = ts.createSourceFile(
        redactPath,
        redactContent,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS
      );

      const importSpecifiers: string[] = [];
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          importSpecifiers.push(node.moduleSpecifier.text);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          importSpecifiers.push(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };

      visit(redactAst);
      expect(importSpecifiers.filter((spec) => spec.startsWith('.'))).toEqual([]);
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

  describe('modernizeBundledEsmOutput', () => {
    it('restores class, class extends, and export class declarations while keeping reassigned classes as let', () => {
      const input = [
        'var Foo = class {',
        '  greet() { return "hi"; }',
        '};',
        'var Bar = class extends Foo {',
        '  greet() { return super.greet(); }',
        '};',
        'export var Baz = class {};',
        'var ReassignedClass = class {};',
        'ReassignedClass = class {};',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          'class Foo {',
          '  greet() { return "hi"; }',
          '}',
          'class Bar extends Foo {',
          '  greet() { return super.greet(); }',
          '}',
          'export class Baz {}',
          'let ReassignedClass = class {};',
          'ReassignedClass = class {};',
        ].join('\n')
      );
    });

    it('distinguishes reassigned let (=, +=, ++, destructuring, for-of), uninitialized let, and immutable const', () => {
      const input = [
        'var immutable = 42;',
        'var uninitialized;',
        'var assigned = 1;',
        'assigned = 2;',
        'var compound = 10;',
        'compound += 5;',
        'var incremented = 0;',
        'incremented++;',
        'var destructured = 0;',
        '[destructured] = [7];',
        'var loopItem;',
        'for (loopItem of [1, 2]) {}',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          'const immutable = 42;',
          'let uninitialized;',
          'let assigned = 1;',
          'assigned = 2;',
          'let compound = 10;',
          'compound += 5;',
          'let incremented = 0;',
          'incremented++;',
          'let destructured = 0;',
          '[destructured] = [7];',
          'let loopItem;',
          'for (loopItem of [1, 2]) {}',
        ].join('\n')
      );
    });

    it('lowers or removes supported duplicate top-level var declarations and throws on unsupported mixed forms', () => {
      const input = [
        'var x = 1;',
        'var x = 2;',
        'var y = 10;',
        'var y;',
      ].join('\n');

      expect(modernizeBundledEsmOutput(input)).toBe(
        [
          'let x = 1;',
          'x = 2;',
          'let y = 10;',
          '',
        ].join('\n')
      );

      expect(() => modernizeBundledEsmOutput('var a = 1, b = 2;\nvar a = 3, c = 4;')).toThrow(
        /mixed top-level var redeclaration/i
      );
      expect(() => modernizeBundledEsmOutput('var a = 1, b = 2;\nvar a = 3, b = 4;')).toThrow(
        /unsupported top-level var redeclaration/i
      );
      expect(() => modernizeBundledEsmOutput('var a = 1;\nexport var a = 2;')).toThrow(
        /unsupported top-level var redeclaration/i
      );
    });

    it('preserves template literals, strings, comments, and shebang containing var untouched', () => {
      const input = [
        '#!/usr/bin/env node',
        '// var x = 1; in line comment',
        '/* var x = 1; in block comment */',
        'var str = "var x = 1;";',
        'var tpl = `prefix ${"ok"} var x = 1;`;',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          '#!/usr/bin/env node',
          '// var x = 1; in line comment',
          '/* var x = 1; in block comment */',
          'const str = "var x = 1;";',
          'const tpl = `prefix ${"ok"} var x = 1;`;',
        ].join('\n')
      );
    });

    it('handles object destructuring assignments, ObjectBindingPattern aliases/defaults, nested function vars, class semicolons, and exports with var redeclarations', () => {
      const input = [
        'var a = 1;',
        '({ a } = { a: 2 });',
        'var propKey = 0;',
        'var { propKey: alias = 1 } = src;',
        'alias = 2;',
        'var { otherKey: constAlias = 1 } = src;',
        'function nestedScope() {',
        '  var localVar = 1;',
        '  for (var i = 0; i < 1; i++) {}',
        '  return localVar;',
        '}',
        'var SameLineClass = class {};var afterClass = 1;',
        'var NextLineArrayClass = class {};',
        '[1, 2].map((n) => n);',
        'var dup = 1;',
        'var dup = 2;',
        'export { dup };',
        'export default dup;',
        'export var expDup = 10;',
        'var expDup = 20;',
        'var nul = null; nul ??= 1;',
      ].join('\n');

      const output = modernizeBundledEsmOutput(input);
      expect(output).toBe(
        [
          'let a = 1;',
          '({ a } = { a: 2 });',
          'const propKey = 0;',
          'let { propKey: alias = 1 } = src;',
          'alias = 2;',
          'const { otherKey: constAlias = 1 } = src;',
          'function nestedScope() {',
          '  var localVar = 1;',
          '  for (var i = 0; i < 1; i++) {}',
          '  return localVar;',
          '}',
          'class SameLineClass {}const afterClass = 1;',
          'class NextLineArrayClass {}',
          '[1, 2].map((n) => n);',
          'let dup = 1;',
          'dup = 2;',
          'export { dup };',
          'export default dup;',
          'export let expDup = 10;',
          'expDup = 20;',
          'let nul = null; nul ??= 1;',
        ].join('\n')
      );

      // Output must parse cleanly as ES2022 module with zero syntax diagnostics
      const sf = ts.createSourceFile('bundle.mjs', output, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
      expect((sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).toEqual([]);
    });
  });
});

