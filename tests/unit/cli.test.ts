/**
 * @fileoverview Unit and subprocess test suite for Feature 23: CLI Entrypoint Options.
 *
 * Verifies command-line argument parsing, help formatting, version printing,
 * direct `--check-health` execution, `--tool-mode` resolution, `--debug` activation,
 * and compiled child process CLI executions.
 */

import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OlxHttpClient } from '../../src/http/client.js';
import {
  formatHelpText,
  handleCliCommand,
  parseCliArgs,
  runCli,
  startServer,
} from '../../src/index.js';
import { SERVER_VERSION } from '../../src/tools/health.tools.js';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_INDEX = path.join(ROOT_DIR, 'dist', 'index.js');

describe('Feature 23: CLI Entrypoint Options', () => {
  describe('parseCliArgs', () => {
    it('returns false for all flags when argv is empty', () => {
      const args = parseCliArgs([]);
      expect(args.help).toBe(false);
      expect(args.version).toBe(false);
      expect(args.checkHealth).toBe(false);
      expect(args.debug).toBe(false);
      expect(args.toolMode).toBeUndefined();
    });

    it('parses --help and -h', () => {
      expect(parseCliArgs(['--help']).help).toBe(true);
      expect(parseCliArgs(['-h']).help).toBe(true);
    });

    it('parses --version and -v', () => {
      expect(parseCliArgs(['--version']).version).toBe(true);
      expect(parseCliArgs(['-v']).version).toBe(true);
    });

    it('parses --check-health and probe flags', () => {
      const args = parseCliArgs(['--check-health', '--probe-network', '--domain', 'olx.ro']);
      expect(args.checkHealth).toBe(true);
      expect(args.probeNetwork).toBe(true);
      expect(args.domain).toBe('olx.ro');
    });

    it('parses --domain=value syntax', () => {
      const args = parseCliArgs(['--check-health', '--domain=olx.pt']);
      expect(args.checkHealth).toBe(true);
      expect(args.domain).toBe('olx.pt');
    });

    it('parses --debug flag', () => {
      expect(parseCliArgs(['--debug']).debug).toBe(true);
    });

    it('parses --tool-mode with separate argument', () => {
      expect(parseCliArgs(['--tool-mode', 'basic']).toolMode).toBe('basic');
      expect(parseCliArgs(['--tool-mode', 'full']).toolMode).toBe('full');
      expect(parseCliArgs(['--tool-mode', 'lite']).toolMode).toBe('basic');
    });

    it('parses --tool-mode=value syntax', () => {
      expect(parseCliArgs(['--tool-mode=basic']).toolMode).toBe('basic');
      expect(parseCliArgs(['--tool-mode=full']).toolMode).toBe('full');
    });

    it('captures unknown options starting with "-" in unknownOptions', () => {
      expect(parseCliArgs(['--unknown']).unknownOptions).toEqual(['--unknown']);
      expect(parseCliArgs(['-x']).unknownOptions).toEqual(['-x']);
      expect(parseCliArgs(['--foo=bar']).unknownOptions).toEqual(['--foo=bar']);
      expect(parseCliArgs(['--check-health', '--invalid']).unknownOptions).toEqual(['--invalid']);
    });

    it('strictly validates --tool-mode and --domain values, missing args, flag-like tokens, and empty "=" values', () => {
      expect(parseCliArgs(['--tool-mode']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--tool-mode', '--check-health']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--tool-mode=']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--tool-mode=   ']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--tool-mode', 'unknown']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--tool-mode=admin']).validationErrors).toHaveLength(1);

      expect(parseCliArgs(['--tool-mode', 'LITE']).toolMode).toBe('basic');
      expect(parseCliArgs(['--tool-mode=lite']).toolMode).toBe('basic');

      expect(parseCliArgs(['--domain']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--domain', '-v']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--domain=']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--domain=   ']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--domain', 'olx.de']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--domain=invalid']).validationErrors).toHaveLength(1);
      expect(parseCliArgs(['--domain', 'invalid']).validationErrors).toHaveLength(1);

      const polandArgs = parseCliArgs(['--domain=Poland']);
      expect(polandArgs.validationErrors).toBeUndefined();
      expect(polandArgs.domain).toBe('olx.pl');

      const plArgs = parseCliArgs(['--domain', 'PL']);
      expect(plArgs.validationErrors).toBeUndefined();
      expect(plArgs.domain).toBe('olx.pl');

      expect(parseCliArgs(['--domain', 'OLX.PL']).domain).toBe('olx.pl');
    });

    it('rejects unexpected positional CLI arguments', () => {
      const positional = parseCliArgs(['unexpected-arg']);
      expect(positional.validationErrors).toEqual([
        "Unexpected positional argument 'unexpected-arg'.",
      ]);

      const mixed = parseCliArgs(['--check-health', 'extra']);
      expect(mixed.validationErrors).toEqual(["Unexpected positional argument 'extra'."]);
    });
  });

  describe('formatHelpText', () => {
    it('generates comprehensive help text with usage, options, env vars, and tools', () => {
      const help = formatHelpText();

      expect(help).toContain(`olx-mcp-light v${SERVER_VERSION}`);
      expect(help).toContain('USAGE:');
      expect(help).toContain('olx-mcp-light [options]');
      expect(help).toContain('npx olx-mcp-light [options]');

      expect(help).toContain('-h, --help');
      expect(help).toContain('-v, --version');
      expect(help).toContain('--check-health');
      expect(help).toContain('--tool-mode <basic|full>');
      expect(help).toContain('--debug');

      expect(help).toContain('OLX_TOOL_MODE');
      expect(help).toContain('OLX_PROXY_URL');
      expect(help).toContain('OLX_LOG_LEVEL');
      expect(help).toContain('OLX_AUTH_PATH');
      expect(help).toContain('OLX_HTTP_TIMEOUT_MS');
      expect(help).toContain('1000-120000');
      expect(help).toContain('OLX_EXCHANGE_RATES_JSON');

      expect(help).toContain('Full mode (15 tools):');
      expect(help).toContain('check_health');
      expect(help).toContain('search_listings_basic');
      expect(help).toContain('Basic mode (2 tools):');
    });
  });

  describe('handleCliCommand (in-process)', () => {
    let logSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    it('handles --help command, logs help text, and returns 0', async () => {
      const code = await handleCliCommand({
        help: true,
        version: false,
        checkHealth: false,
        debug: false,
      });

      expect(code).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('USAGE:'));
    });

    it('handles --version command, logs server version, and returns 0', async () => {
      const code = await handleCliCommand({
        help: false,
        version: true,
        checkHealth: false,
        debug: false,
      });

      expect(code).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(SERVER_VERSION);
    });

    it('handles --check-health command, outputs JSON to stdout, and returns 0', async () => {
      const code = await handleCliCommand({
        help: false,
        version: false,
        checkHealth: true,
        debug: false,
      });

      expect(code).toBe(0);
      expect(logSpy).toHaveBeenCalled();
      const output = logSpy.mock.calls[0]?.[0];
      const parsed = JSON.parse(output);
      expect(parsed.status).toBe('ok');
      expect(parsed.version).toBe(SERVER_VERSION);
    });

    it('returns null when no standalone command flag is set', async () => {
      const code = await handleCliCommand({
        help: false,
        version: false,
        checkHealth: false,
        debug: false,
        toolMode: 'basic',
      });

      expect(code).toBeNull();
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('handles unknown options by writing error to stderr and returning 1', async () => {
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const code = await handleCliCommand({
        help: false,
        version: false,
        checkHealth: false,
        debug: false,
        unknownOptions: ['--unknown'],
      });

      expect(code).toBe(1);
      expect(stderrSpy).toHaveBeenCalledWith(
        "Error: Unknown option '--unknown'\nSee --help for a list of available options.\n"
      );
      stderrSpy.mockRestore();
    });
  });

  describe('runCli dispatcher', () => {
    let logSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      logSpy.mockRestore();
      delete process.env.OLX_LOG_LEVEL;
      delete process.env.OLX_TOOL_MODE;
    });

    it('executes --help and returns 0', async () => {
      const exitCode = await runCli(['--help']);
      expect(exitCode).toBe(0);
    });

    it('executes -v and returns 0', async () => {
      const exitCode = await runCli(['-v']);
      expect(exitCode).toBe(0);
      expect(logSpy).toHaveBeenCalledWith(SERVER_VERSION);
    });

    it('executes --check-health and returns 0', async () => {
      const exitCode = await runCli(['--check-health']);
      expect(exitCode).toBe(0);
    });

    it('configures OLX_LOG_LEVEL=debug when --debug is passed', async () => {
      await runCli(['--debug', '--version']);
      expect(process.env.OLX_LOG_LEVEL).toBe('debug');
    });

    it('configures OLX_TOOL_MODE when --tool-mode is passed', async () => {
      await runCli(['--tool-mode', 'basic', '--version']);
      expect(process.env.OLX_TOOL_MODE).toBe('basic');
    });

    it('returns 1 and writes error to stderr when unknown option is provided', async () => {
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const exitCode = await runCli(['--unknown']);
      expect(exitCode).toBe(1);
      expect(stderrSpy).toHaveBeenCalledWith(
        "Error: Unknown option '--unknown'\nSee --help for a list of available options.\n"
      );
      stderrSpy.mockRestore();
    });

    it('exits 1 without mutating process.env when --tool-mode or --domain validation fails', async () => {
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        expect(await runCli(['--debug', '--tool-mode', 'invalid'])).toBe(1);
        expect(process.env.OLX_LOG_LEVEL).toBeUndefined();
        expect(process.env.OLX_TOOL_MODE).toBeUndefined();
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringContaining("Invalid value 'invalid' for '--tool-mode'")
        );

        stderrSpy.mockClear();
        expect(await runCli(['--debug', '--domain='])).toBe(1);
        expect(process.env.OLX_LOG_LEVEL).toBeUndefined();
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringContaining("Missing value for '--domain'")
        );

        stderrSpy.mockClear();
        expect(await runCli(['--debug', 'stray-positional'])).toBe(1);
        expect(process.env.OLX_LOG_LEVEL).toBeUndefined();
        expect(stderrSpy).toHaveBeenCalledWith(
          expect.stringContaining("Unexpected positional argument 'stray-positional'")
        );
      } finally {
        stderrSpy.mockRestore();
      }
    });
  });

  describe('Graceful Shutdown (startServer)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      delete process.env.OLX_LOG_LEVEL;
      delete process.env.OLX_TOOL_MODE;
    });

    it('registers protocol-level onclose, unregisters SIGINT/SIGTERM, closes server, and destroys httpClient on SIGINT', async () => {
      let capturedServer: McpServer | undefined;
      const signalHandlers = new Map<string, () => void>();

      const onSpy = vi
        .spyOn(process, 'on')
        .mockImplementation(((event: string, listener: () => void) => {
          if (event === 'SIGINT' || event === 'SIGTERM') {
            signalHandlers.set(event, listener);
          }
          return process;
        }) as never);
      const offSpy = vi.spyOn(process, 'off').mockImplementation((() => process) as never);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const connectSpy = vi
        .spyOn(McpServer.prototype, 'connect')
        .mockImplementation(async function (this: McpServer) {
          capturedServer = this;
        });
      const closeSpy = vi.spyOn(McpServer.prototype, 'close').mockResolvedValue(undefined);
      const destroySpy = vi.spyOn(OlxHttpClient.prototype, 'destroy').mockImplementation(() => {});

      await startServer({ help: false, version: false, checkHealth: false, debug: false });

      expect(connectSpy).toHaveBeenCalledTimes(1);
      expect(typeof capturedServer?.server.onclose).toBe('function');
      expect(onSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(onSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));

      const sigintHandler = signalHandlers.get('SIGINT');
      expect(sigintHandler).toBeDefined();

      // Trigger SIGINT twice + protocol onclose() to verify re-entrancy guard
      sigintHandler!();
      sigintHandler!();
      capturedServer?.server.onclose?.();

      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(0);
      });

      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(destroySpy).toHaveBeenCalledTimes(1);
      expect(offSpy).toHaveBeenCalledWith('SIGINT', sigintHandler);
      expect(offSpy).toHaveBeenCalledWith('SIGTERM', signalHandlers.get('SIGTERM'));
    });

    it('destroys httpClient and exits 0 on SIGTERM even if server.close rejects', async () => {
      const signalHandlers = new Map<string, () => void>();
      vi.spyOn(process, 'on').mockImplementation(((event: string, listener: () => void) => {
        if (event === 'SIGINT' || event === 'SIGTERM') {
          signalHandlers.set(event, listener);
        }
        return process;
      }) as never);
      vi.spyOn(process, 'off').mockImplementation((() => process) as never);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      vi.spyOn(McpServer.prototype, 'connect').mockResolvedValue(undefined);
      vi.spyOn(McpServer.prototype, 'close').mockRejectedValue(new Error('close failed'));
      const destroySpy = vi.spyOn(OlxHttpClient.prototype, 'destroy').mockImplementation(() => {});

      await startServer({ help: false, version: false, checkHealth: false, debug: false });
      signalHandlers.get('SIGTERM')!();

      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(0);
      });
      expect(destroySpy).toHaveBeenCalledTimes(1);
    });

    it('runs shutdown cleanup through real Protocol.connect() when transport closes without calling process.exit', async () => {
      let capturedTransport: StdioServerTransport | undefined;
      const originalConnect = McpServer.prototype.connect;
      vi.spyOn(process, 'on').mockImplementation((() => process) as never);
      const offSpy = vi.spyOn(process, 'off').mockImplementation((() => process) as never);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      vi.spyOn(StdioServerTransport.prototype, 'start').mockResolvedValue(undefined);
      vi.spyOn(McpServer.prototype, 'connect').mockImplementation(function (
        this: McpServer,
        transport
      ) {
        capturedTransport = transport as StdioServerTransport;
        return originalConnect.call(this, transport);
      });
      const closeSpy = vi.spyOn(McpServer.prototype, 'close');
      const destroySpy = vi.spyOn(OlxHttpClient.prototype, 'destroy').mockImplementation(() => {});

      await startServer({ help: false, version: false, checkHealth: false, debug: false });
      expect(capturedTransport).toBeDefined();

      // Closing the transport triggers real Protocol._onclose() -> server.server.onclose -> shutdown()
      await capturedTransport!.close();

      await vi.waitFor(() => {
        expect(destroySpy).toHaveBeenCalledTimes(1);
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(offSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
      expect(offSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
      expect(exitSpy).not.toHaveBeenCalled();
    });
  });

  describe('Subprocess Executions (node dist/index.js)', () => {
    it('executes "node dist/index.js --help" and exits with code 0', async () => {
      const { stdout, stderr } = await execFileAsync(process.execPath, [DIST_INDEX, '--help']);
      expect(stdout).toContain(`olx-mcp-light v${SERVER_VERSION}`);
      expect(stdout).toContain('USAGE:');
      expect(stdout).toContain('--check-health');
      expect(stderr).toBe('');
    });

    it('executes "node dist/index.js -h" and exits with code 0', async () => {
      const { stdout } = await execFileAsync(process.execPath, [DIST_INDEX, '-h']);
      expect(stdout).toContain('USAGE:');
    });

    it('executes "node dist/index.js --version" and outputs current SERVER_VERSION', async () => {
      const { stdout } = await execFileAsync(process.execPath, [DIST_INDEX, '--version']);
      expect(stdout.trim()).toBe(SERVER_VERSION);
    });

    it('executes "node dist/index.js -v" and outputs current SERVER_VERSION', async () => {
      const { stdout } = await execFileAsync(process.execPath, [DIST_INDEX, '-v']);
      expect(stdout.trim()).toBe(SERVER_VERSION);
    });

    it('executes "node dist/index.js --check-health" and returns parseable JSON', async () => {
      const { stdout } = await execFileAsync(process.execPath, [DIST_INDEX, '--check-health']);
      const parsed = JSON.parse(stdout);
      expect(parsed.status).toBe('ok');
      expect(parsed.version).toBe(SERVER_VERSION);
      expect(typeof parsed.uptime).toBe('number');
      expect(parsed.memory.heapUsed).toBeGreaterThan(0);
      expect(parsed.toolMode).toBe('full');
      expect(parsed.authStatus['olx.pl']).toBeDefined();
    });

    it('executes "node dist/index.js --tool-mode basic --check-health" and reflects basic mode', async () => {
      const { stdout } = await execFileAsync(process.execPath, [
        DIST_INDEX,
        '--tool-mode',
        'basic',
        '--check-health',
      ]);
      const parsed = JSON.parse(stdout);
      expect(parsed.status).toBe('ok');
      expect(parsed.toolMode).toBe('basic');
    });

    it('executes "node dist/index.js --unknown" and exits with code 1 and error on stderr', async () => {
      await expect(
        execFileAsync(process.execPath, [DIST_INDEX, '--unknown'])
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Error: Unknown option '--unknown'"),
      });
    });

    it('executes "node dist/index.js -x" and exits with code 1 and error on stderr', async () => {
      await expect(
        execFileAsync(process.execPath, [DIST_INDEX, '-x'])
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Error: Unknown option '-x'"),
      });
    });

    it('executes "node dist/index.js --foo=bar" and exits with code 1 and error on stderr', async () => {
      await expect(
        execFileAsync(process.execPath, [DIST_INDEX, '--foo=bar'])
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Error: Unknown option '--foo=bar'"),
      });
    });

    it('rejects missing/empty/invalid --tool-mode and --domain flags with exit code 1', async () => {
      for (const args of [
        ['--tool-mode'],
        ['--tool-mode', '--check-health'],
        ['--tool-mode='],
        ['--tool-mode', 'invalid'],
        ['--domain'],
        ['--domain', '-v'],
        ['--domain='],
        ['--domain', 'olx.de'],
        ['--domain=invalid'],
        ['unexpected-positional'],
      ]) {
        await expect(execFileAsync(process.execPath, [DIST_INDEX, ...args])).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('Error:'),
        });
      }
    });
  });
});
