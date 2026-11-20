# Security Policy: `olx-mcp-light`

The maintainers of `olx-mcp-light` take security and user privacy seriously. This document outlines our vulnerability reporting process, supported versions, and built-in architectural security guarantees.

---

## 🛡️ Supported Versions

We provide security patches and updates for the following versions:

| Version | Supported |
| :--- | :---: |
| 1.0.x | ✅ Yes |
| < 1.0.0 | ❌ No |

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
3. **Sensitive Data Redaction & Diagnostics Masking**:
   - Health diagnostics (`check_health` tool and `--check-health` CLI flag) automatically mask HTTP proxy passwords (replacing credentials with `***`).
4. **Strict Stdio Hygiene**:
   - All diagnostic logging writes strictly to `process.stderr`. `process.stdout` is exclusively reserved for validated JSON-RPC 2.0 protocol frames.
5. **No Telemetry or Tracking**:
   - The server contains zero analytical telemetry, usage counters, crash reporters, or external tracking SDKs.
6. **Bounded Resource Consumption**:
   - Built-in LRU caches (`LruCache`) enforce maximum entry bounds and optional TTL expiration, preventing memory exhaustion (DoS) in 24/7 background daemon processes.
