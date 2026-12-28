/**
 * @fileoverview Validates release & Official MCP Registry manifest parity across
 * `package.json`, `server.json`, and `Dockerfile`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatHelpText } from '../../src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

interface ServerJsonManifest {
  $schema: string;
  name: string;
  title?: string;
  description: string;
  version: string;
  websiteUrl?: string;
  repository?: {
    url: string;
    source: string;
  };
  packages?: Array<{
    registryType: string;
    registryBaseUrl?: string;
    identifier: string;
    version?: string;
    transport: {
      type: string;
    };
    environmentVariables?: Array<{
      name: string;
      description?: string;
      isRequired?: boolean;
      isSecret?: boolean;
    }>;
  }>;
}

describe('Release & MCP Registry Manifest Parity', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    mcpName?: string;
    bin?: Record<string, string>;
    files?: string[];
    publishConfig?: { access?: string };
  };
  const serverJson = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'server.json'), 'utf8')
  ) as ServerJsonManifest;
  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const securityMd = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'SECURITY.md'), 'utf8');
  const ciWorkflow = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8'
  );
  const releaseWorkflow = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );

  it('uses the released 2025-12-11 Official MCP Registry schema and valid description bounds', () => {
    expect(serverJson.$schema).toBe(
      'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json'
    );
    expect(serverJson.description.length).toBeGreaterThan(0);
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
    expect(serverJson.repository).toEqual({
      url: 'https://github.com/Eithoo/olx-mcp-light',
      source: 'github',
    });
  });

  it('matches mcpName, package name, bin path, and version between package.json and server.json', () => {
    expect(pkg.mcpName).toBe('io.github.Eithoo/olx-mcp-light');
    expect(pkg.publishConfig?.access).toBe('public');
    expect(pkg.bin?.['olx-mcp-light']).toBe('dist/index.js');
    expect(pkg.version).toBe('1.2.0');
    expect(serverJson.name).toBe(pkg.mcpName);
    expect(serverJson.version).toBe('1.2.0');

    const npmPackage = serverJson.packages?.find((p) => p.registryType === 'npm');
    expect(npmPackage).toBeDefined();
    expect(npmPackage?.registryBaseUrl).toBe('https://registry.npmjs.org');
    expect(npmPackage?.identifier).toBe(pkg.name);
    expect(npmPackage?.version).toBe('1.2.0');
    expect(npmPackage?.transport).toEqual({ type: 'stdio' });

    const ociPackage = serverJson.packages?.find((p) => p.registryType === 'oci');
    expect(ociPackage).toBeDefined();
    expect(ociPackage?.identifier).toBe(`ghcr.io/eithoo/${pkg.name}:${pkg.version}`);
    expect(ociPackage?.identifier.endsWith(':1.2.0')).toBe(true);
    expect(ociPackage?.transport).toEqual({ type: 'stdio' });

    expect(securityMd).toContain('1.2.x');
  });

  it('ships explicit dist/index.js and dist/index.d.ts in package.json files without source maps or whole dist/', () => {
    expect(pkg.files).toContain('dist/index.js');
    expect(pkg.files).toContain('dist/index.d.ts');
    expect(pkg.files).not.toContain('dist/index.js.map');
    expect(pkg.files).not.toContain('dist');
  });

  it('includes the matching io.modelcontextprotocol.server.name OCI label in Dockerfile without HEALTHCHECK while keeping --check-health CLI support', () => {
    expect(dockerfile).toContain(
      `io.modelcontextprotocol.server.name="${pkg.mcpName}"`
    );
    expect(dockerfile).toContain(
      'org.opencontainers.image.source="https://github.com/Eithoo/olx-mcp-light"'
    );
    expect(dockerfile).not.toMatch(/\bHEALTHCHECK\b/i);
    expect(formatHelpText()).toContain('--check-health');
  });

  it('pins every GitHub Actions uses: reference in ci.yml and release.yml to a 40-hex commit SHA and configures multi-arch release Docker build', () => {
    for (const [name, content] of [
      ['ci.yml', ciWorkflow],
      ['release.yml', releaseWorkflow],
    ] as const) {
      const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)];
      expect(usesMatches.length, `Expected uses: steps in ${name}`).toBeGreaterThan(0);
      for (const match of usesMatches) {
        expect(
          match[1],
          `Unpinned action "${match[1]}" in ${name}`
        ).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
      }
    }

    const publishDockerSection = releaseWorkflow.match(
      /publish-docker:\r?\n([\s\S]*?)\r?\n\s{2}publish-mcp-registry:/
    )?.[1];
    expect(publishDockerSection).toBeDefined();
    expect(publishDockerSection).toContain('needs: [verify, publish-npm]');
    expect(publishDockerSection).toContain('platforms: linux/amd64,linux/arm64');
  });
});
