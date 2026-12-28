# Security Policy: `olx-mcp-light`

The maintainers of `olx-mcp-light` take security and user privacy seriously. This document outlines our vulnerability reporting process, supported versions, and built-in architectural security guarantees.

---

## 🛡️ Supported Versions

We provide security patches and updates for the following versions:

| Version | Supported |
| :--- | :---: |
| 1.2.x | ✅ Yes |
| 1.1.x | ✅ Yes |
| < 1.1.0 | ❌ No |

---

## 🔒 Reporting a Vulnerability

If you discover a security vulnerability or potential threat in `olx-mcp-light`, please **do NOT report it in public GitHub issues or discussions**.

### How to Report:
1. **GitHub Private Vulnerability Reporting** (Preferred):
   - Navigate to the repository on GitHub: `https://github.com/Eithoo/olx-mcp-light/security/advisories`.
   - Click **Report a vulnerability** to open a confidential report directly to the repository maintainers.
2. **Direct Contact**:
   - Contact the project maintainer via GitHub profile `https://github.com/Eithoo`.

### What to Include in Your Report:
- A description of the vulnerability and its potential impact.
- Clear, step-by-step reproduction instructions or proof-of-concept code.
- Target operating system, Node.js version, and MCP client environment.
- Any suggested fixes or remediations.

### Response Timeline:
- **Initial Acknowledgment**: Within 48 hours.
- **Triage & Assessment**: Within 5 business days.
- **Remediation & Patch**: Security advisories will be published alongside patched npm releases.

---

## 🏛️ Security Architecture & Privacy Guarantees

`olx-mcp-light` was architected from the ground up with defensive security, data privacy, and minimal attack surface:

1. **Zero Browser Execution**:
   - Unlike Puppeteer or Playwright-based servers, `olx-mcp-light` does not launch Chromium. It eliminates headless browser process injection, arbitrary script evaluation, and Chromium memory vulnerabilities.
2. **Local-Only Credential Isolation**:
   - OAuth 2.0 PKCE tokens are stored strictly in the local user directory at `~/.olx/auth.json`.
   - File permissions are atomically enforced at `0600` (readable and writable only by the current OS user).
   - Tokens are never synchronized to external servers, clouds, or analytics endpoints.
3. **Unified Sensitive Data Redaction & Log Sanitization**:
   - `src/utils/redact.ts` provides zero-internal-import `maskProxyUrl`, `redactSensitiveText`, and `sanitizeLogText` helpers shared across `logger` (`stderr`), `OlxError`/`OlxApiError`/`OlxWafError`/`OlxGeoBlockError`, `toToolError()` MCP error responses, `auth/alerts.ts`, `http/client.ts`, and `check_health` (`--check-health`).
   - Redacts HTTP proxy passwords and username-only proxy tokens (including percent-encoded values), embedded URL userinfo (`user:pass@`, `:pass@`, `token@`) while preserving query-parameter email addresses (e.g., `?email=user@example.com`), raw and JSON-quoted `Cookie` / `Set-Cookie` / `Authorization` / `Proxy-Authorization` headers, `Bearer`/`Basic` tokens, OAuth `?code=` parameters, `access_token`/`refresh_token`/`id_token`/`client_secret`/`code_verifier`/`accessToken`/`refreshToken` values, JWTs (`eyJ...`), webhook capability paths and query parameters (`origin/***`), and external refresh command paths/arguments.
   - Strips ANSI CSI/OSC/2-byte escape sequences and replaces C0/DEL control characters (`\r`, `\n`, `\t`, etc.) with spaces after secret redaction so `stderr` logs remain immune to single-line log injection and terminal escape injection.
4. **SSRF-Safe Webhook Alerts & Shell-less Command Refresh Hooks**:
   - `OLX_ALERT_WEBHOOK_URL` permits `https://` or loopback `http://` (`localhost`, `127.0.0.1`, `::1`) only, blocks HTTP redirects, and pins socket-level DNS validation (`createAlertSafeDnsLookup` via `node:http`/`node:https`) against cloud metadata (`169.254.0.0/16`, `fd00:ec2::254`), link-local (`fe80::/10`), unspecified (`0.0.0.0/8`, `::`), IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96` except `::1`), and NAT64 (`64:ff9b::/96`) ranges to eliminate DNS rebinding TOCTOU.
   - `OLX_AUTH_REFRESH_CMD` runs strictly via `execFile` (`shell: false`), rejecting shell metacharacters upfront and bounding execution timeouts to 32-bit timer limits.
5. **Strict Stdio Hygiene**:
   - All diagnostic logging writes strictly to `process.stderr`. `process.stdout` is exclusively reserved for validated JSON-RPC 2.0 protocol frames.
6. **No Telemetry or Tracking**:
   - The server contains zero analytical telemetry, usage counters, crash reporters, or external tracking SDKs.
7. **Bounded Resource Consumption**:
   - Built-in LRU caches (`LruCache`) enforce maximum entry bounds and optional TTL expiration, and the per-host HTTP pacing registry (`hostPacing`) is bounded (`256` entries with `5m` idle eviction), preventing memory exhaustion (DoS) in 24/7 background daemon processes.
8. **Transport, Strict TLS & Pacing Hardening**:
   - `OlxHttpClient` enforces strict TLS certificate verification (`https: { rejectUnauthorized: true }`) by default while preserving `got-scraping` Chrome TLS/ALPN fingerprint impersonation (`rejectUnauthorized: false` requires explicit configuration).
   - `AbortSignal` propagates through per-host pacing, sleep timers, and requester dispatch (`check_health({ probe_network: true })` cancels its `AbortController` on timeout so queued probes do not linger), `OLX_HTTP_TIMEOUT_MS` is clamped to `[1_000, 120_000]` ms, `429` `Retry-After` waits exceeding `min(timeoutMs, 30_000)` fast-fail immediately (unless bypassed by explicit health probes), and WAF cooldown state resets strictly on `2xx` responses (`3xx` redirects never clear WAF state).
