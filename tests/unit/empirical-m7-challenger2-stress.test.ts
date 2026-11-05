/**
 * @fileoverview Empirical Challenger 2 Stress Test Suite for Milestone 7.
 *
 * Verifies:
 * 1. CLI Dispatcher: --help / -h, --version / -v, --check-health, --domain
 * 2. Tool Mode Configuration: --tool-mode basic / full, --tool-mode=basic
 * 3. Unknown Flags: --unknown, -x, --foo=bar must exit 1 with an error on stderr (currently FAILS)
 * 4. Stdio Transport Protocol Hygiene: stdout must remain 100% clean of diagnostic logs
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SERVER_VERSION } from '../../src/tools/health.tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_INDEX = path.join(ROOT_DIR, 'dist', 'index.js');

interface SubprocessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

function runCliSubprocess(
  args: string[],
  options: {
    env?: Record<string, string>;
    timeoutMs?: number;
    stdinInput?: string;
  } = {}
): Promise<SubprocessResult> {
  const { env = {}, timeoutMs = 3000, stdinInput } = options;
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn(process.execPath, [DIST_INDEX, ...args], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    if (stdinInput !== undefined) {
      child.stdin.write(stdinInput);
      child.stdin.end();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - start,
      });
    });
  });
}

describe('Empirical Challenger 2: CLI Dispatcher & Stdio Hygiene (Milestone 7)', () => {
  describe('Standard Help & Version Flags', () => {
    it('executes --help, exits 0, outputs help text on stdout, and leaves stderr clean', async () => {
      const res = await runCliSubprocess(['--help']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('USAGE:');
      expect(res.stdout).toContain(`olx-mcp-light v${SERVER_VERSION}`);
      expect(res.stderr.trim()).toBe('');
    });

    it('executes -h, exits 0, outputs help text on stdout, and leaves stderr clean', async () => {
      const res = await runCliSubprocess(['-h']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('USAGE:');
      expect(res.stderr.trim()).toBe('');
    });

    it('executes --version, exits 0, outputs version on stdout, and leaves stderr clean', async () => {
      const res = await runCliSubprocess(['--version']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe(SERVER_VERSION);
      expect(res.stderr.trim()).toBe('');
    });

    it('executes -v, exits 0, outputs version on stdout, and leaves stderr clean', async () => {
      const res = await runCliSubprocess(['-v']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe(SERVER_VERSION);
      expect(res.stderr.trim()).toBe('');
    });
  });

  describe('Health Diagnostics CLI Flag', () => {
    it('executes --check-health, exits 0, outputs valid JSON status=ok, and leaves stderr clean', async () => {
      const res = await runCliSubprocess(['--check-health']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      expect(res.stderr.trim()).toBe('');

      const parsed = JSON.parse(res.stdout);
      expect(parsed.status).toBe('ok');
      expect(parsed.version).toBe(SERVER_VERSION);
      expect(parsed.tool_mode).toBe('full');
      expect(typeof parsed.uptime).toBe('number');
      expect(parsed.memory.heapUsed).toBeGreaterThan(0);
    });

    it('executes --tool-mode basic --check-health and reports tool_mode="basic"', async () => {
      const res = await runCliSubprocess(['--tool-mode', 'basic', '--check-health']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.tool_mode).toBe('basic');
    });

    it('executes --tool-mode full --check-health and reports tool_mode="full"', async () => {
      const res = await runCliSubprocess(['--tool-mode', 'full', '--check-health']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.tool_mode).toBe('full');
    });

    it('executes --tool-mode=basic --check-health and reports tool_mode="basic"', async () => {
      const res = await runCliSubprocess(['--tool-mode=basic', '--check-health']);
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.tool_mode).toBe('basic');
    });
  });

  describe('Stdio Protocol Hygiene & Stdout Purity', () => {
    it('keeps stdout 100% clean (0 bytes) during startup under default info log level', async () => {
      const res = await runCliSubprocess([], {
        env: { OLX_LOG_LEVEL: 'info' },
        timeoutMs: 1200,
      });

      // The process was killed after 1.2s while awaiting stdio stdin
      expect(res.timedOut).toBe(true);
      // Stdout must NOT have received any diagnostic logs
      expect(res.stdout).toBe('');
      // Stderr must receive the server startup log
      expect(res.stderr).toContain('olx-mcp-light server started on stdio transport');
    });

    it('keeps stdout 100% clean (0 bytes) during startup under --debug flag', async () => {
      const res = await runCliSubprocess(['--debug'], {
        timeoutMs: 1200,
      });

      expect(res.timedOut).toBe(true);
      expect(res.stdout).toBe('');
      expect(res.stderr).toContain('olx-mcp-light server started on stdio transport');
    });

    it('successfully completes JSON-RPC initialize handshake without stdout corruption', async () => {
      const initRequest =
        JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'challenger2-test', version: '1.0.0' },
          },
        }) + '\n';

      const res = await runCliSubprocess([], {
        env: { OLX_LOG_LEVEL: 'info' },
        timeoutMs: 2500,
        stdinInput: initRequest,
      });

      const lines = res.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      expect(lines.length).toBeGreaterThanOrEqual(1);
      const parsed = JSON.parse(lines[0]!);
      expect(parsed.jsonrpc).toBe('2.0');
      expect(parsed.id).toBe(42);
      expect(parsed.result).toBeDefined();
      expect(parsed.result.serverInfo.name).toBe('olx-mcp-light');

      // Ensure stderr received startup logs, not stdout
      expect(res.stderr).toContain('olx-mcp-light server started on stdio transport');
    });
  });

  describe('Unknown and Invalid CLI Flags (Adversarial Challenge)', () => {
    it('exits with code 1 and writes an error message to stderr when given unknown flag --unknown', async () => {
      const res = await runCliSubprocess(['--unknown'], { timeoutMs: 2000 });
      // Defect: Currently times out because it falls through to startServer(args) and hangs!
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr.toLowerCase()).toMatch(/unknown|unrecognized|invalid/);
    });

    it('exits with code 1 and writes an error message to stderr when given unknown short flag -x', async () => {
      const res = await runCliSubprocess(['-x'], { timeoutMs: 2000 });
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr.toLowerCase()).toMatch(/unknown|unrecognized|invalid/);
    });

    it('exits with code 1 and writes an error message to stderr when given unknown flag --foo=bar', async () => {
      const res = await runCliSubprocess(['--foo=bar'], { timeoutMs: 2000 });
      expect(res.timedOut).toBe(false);
      expect(res.code).toBe(1);
      expect(res.stderr.toLowerCase()).toMatch(/unknown|unrecognized|invalid/);
    });
  });
});
