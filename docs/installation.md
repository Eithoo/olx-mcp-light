# Agent & Automated Setup Guide: `olx-mcp-light`

> **Note for AI Agents & Automated Runners** (Antigravity, Cursor, Windsurf, VS Code, Claude Desktop, Claude Code, Devin, Open-WebUI):  
> This file is a machine-optimized execution spec. Follow the sequential checklist below to install `olx-mcp-light` via the Official MCP Registry, `npx`, or pre-built GHCR Docker image, validate the MCP stdio handshake, and inject configuration into target MCP client configuration files.

---

## 🏪 Official MCP Registry (One-Click Install)

`olx-mcp-light` is published on the **Official MCP Registry** (`registry.modelcontextprotocol.io`) under:

- **Server Name:** `io.github.Eithoo/olx-mcp-light`
- **Title:** `OLX MCP Light`
- **Packages:** `npm` (`olx-mcp-light`) and `oci` (`ghcr.io/eithoo/olx-mcp-light`)
- **Registry Lookup:** `https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Eithoo/olx-mcp-light`

In MCP Registry-backed clients and IDE stores (e.g. **VS Code / GitHub Copilot**), search for **`OLX MCP Light`** or **`io.github.Eithoo/olx-mcp-light`** to install in one click without manually editing JSON config files.

---

## 📋 Pre-Flight System Checks

For `npx` / Node.js installation, verify runtime prerequisites:

```bash
# 1. Verify Node.js version is >= 24.0.0
node -v

# 2. Verify NPM / NPX is available
npm -v

# 3. Quick smoke test & live upstream reachability check
npx -y olx-mcp-light --check-health --probe-network --domain olx.pl
```

> **Windows PowerShell Execution Policy Note**:  
> If PowerShell blocks `npm` / `npx` with `PSSecurityException` ("running scripts is disabled on this system"), execute using `npm.cmd` / `npx.cmd` instead (e.g. `npx.cmd -y olx-mcp-light --check-health`), or configure the current user session:
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force
> ```

---

## 🤖 Automated Client Config Injection Recipes (`npx` — Recommended)

Using `npx -y olx-mcp-light` requires zero cloning, zero local build steps, and no OS-specific file paths.

### Target Config File Locations

| Client | Platform / UI Path | Target File Path |
| :--- | :--- | :--- |
| **Antigravity** | **Additional Options (`...`) → MCP Servers** | `~/.gemini/config/mcp_config.json` |
| **Cursor** | Cursor Settings → Features → MCP | `~/.cursor/mcp.json` |
| **Windsurf** | Windsurf MCP settings | `~/.codeium/windsurf/mcp_config.json` |
| **VS Code** | Workspace / User MCP config | `.vscode/mcp.json` |
| **Claude Desktop** | macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| **Claude Desktop** | Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| **Claude Desktop** | Linux | `~/.config/Claude/claude_desktop_config.json` |

### JSON Server Definition to Merge

```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "npx",
      "args": ["-y", "olx-mcp-light"],
      "env": {
        "OLX_TOOL_MODE": "full",
        "OLX_LOG_LEVEL": "info"
      }
    }
  }
}
```

- **Minimal zero-auth `basic` mode (~614 tokens eager / ~15 tokens lazy):** Set `"OLX_TOOL_MODE": "basic"` (or pass `"args": ["-y", "olx-mcp-light", "--tool-mode", "basic"]`) to expose only `search_listings_basic` and `get_listing_details`.
- **Claude Code CLI:** Register directly in one command:
  ```bash
  claude mcp add olx-mcp-light -- npx -y olx-mcp-light
  ```

> **Merge Strategy for Agents**:  
> If the target JSON file already exists, parse it, merge the `olx-mcp-light` entry under `mcpServers` (or `servers` in `.vscode/mcp.json`), and write back with 2-space indentation. If it does not exist, create parent directories and write the file.

---

## 🐳 Docker Deployment Recipe (Pre-Built GHCR Image)

Pull and run the pre-built multi-stage `node:24-alpine` image (~53 MB pull) directly from GitHub Container Registry without cloning the repo:

```bash
# 1. Create host token directory beforehand (avoids root-owned dir on Linux)
mkdir -p ~/.olx

# 2. Pull the pre-built image from GHCR
docker pull ghcr.io/eithoo/olx-mcp-light:latest

# 3. Test interactive run with persistent OAuth token storage
docker run -i --rm -v ~/.olx:/home/node/.olx ghcr.io/eithoo/olx-mcp-light:latest
```

*(On Linux, if `id -u` is not `1000` — the container's `node` UID — pass `--user "$(id -u):$(id -g)"` so `auth.json` is written as your host user.)*

### Docker MCP Configuration Block (with Optional 24/7 Headless Session Resilience)

```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "-v",
        "<USER_HOME_DIR>/.olx:/home/node/.olx",
        "ghcr.io/eithoo/olx-mcp-light:latest"
      ],
      "env": {
        "OLX_REFRESH_TOKEN": "<OPTIONAL_HEADLESS_REFRESH_TOKEN>",
        "OLX_ALERT_WEBHOOK_URL": "<OPTIONAL_HTTPS_ALERT_WEBHOOK>",
        "OLX_KEEPALIVE_INTERVAL_MS": "3600000"
      }
    }
  }
}
```

---

## 💻 CLI Flags & Tool Modes Reference

`olx-mcp-light` provides built-in CLI flags for inspection, diagnostics, and runtime profile configuration:

```bash
# Print help and usage synopsis
npx -y olx-mcp-light --help

# Print server version
npx -y olx-mcp-light --version

# Run system health diagnostics (memory, uptime, auth state, proxy)
npx -y olx-mcp-light --check-health

# Run health diagnostics with live upstream network reachability probe (3s timeout)
npx -y olx-mcp-light --check-health --probe-network --domain olx.pl

# Launch server with specific tool profile (basic or full)
npx -y olx-mcp-light --tool-mode basic

# Launch server with debug logging enabled (written strictly to stderr)
npx -y olx-mcp-light --debug
```

### Supported CLI Flags
* `-h, --help`: Displays usage synopsis, available options, environment variables, and tool lists.
* `-v, --version`: Outputs server version and exits.
* `--check-health`: Executes operational diagnostics, prints formatted JSON report to `stdout`, and exits `0` (or `1` if degraded).
* `--tool-mode <basic|full>`: Sets the tool surface area. `basic` registers 2 zero-auth tools (`search_listings_basic`, `get_listing_details`); `full` registers all 15 tools.
* `--debug`: Enables verbose debug logging to `stderr` (`OLX_LOG_LEVEL=debug`).
* `--domain <domain>`: Target marketplace domain for network probe (defaults to `olx.pl`).
* `--probe-network`: Performs a 3-second bounded network probe to verify upstream connectivity.

### Tool Profiles
* **Full Mode (`15` tools):**
  - **Public / No Login Required (`6`):** `search_listings_basic`, `search_listings`, `get_listing_details`, `get_seller_listings`, `check_health`, `get_auth_status`
  - **Account / Login Required (`6`):** `list_favorites`, `add_favorite`, `remove_favorite`, `list_messages`, `read_thread`, `send_message`
  - **Session Setup (`3`):** `login_start`, `login_complete`, `logout`
* **Basic Mode (`2` tools — zero login required):**
  - `search_listings_basic`, `get_listing_details` (minimal ~614-token schema overhead in eager clients or ~15 tokens in lazy clients).

---

## 🔌 Stdio Transport Handshake Smoke Test

To confirm `olx-mcp-light` boots cleanly over stdio without polluting `stdout` with logs:

### Windows (PowerShell)
```powershell
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test-agent","version":"1.0.0"}}}' | npx.cmd -y olx-mcp-light
```

### macOS / Linux (Bash)
```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test-agent","version":"1.0.0"}}}' | npx -y olx-mcp-light
```

**Expected JSON response on `stdout`:**
```json
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"olx-mcp-light","version":"1.2.0"}}}
```

---

## 🛠️ Build from Source (Contributors)

For local development or testing unreleased changes from a cloned repository:

```bash
git clone https://github.com/Eithoo/olx-mcp-light.git
cd olx-mcp-light

# Step 1: Install production and development dependencies
npm install

# Step 2: Compile TypeScript into self-contained ESM bundle (dist/index.js)
npm run build

# Step 3: Run full automated test suite (894 unit & integration tests across 32 files: 892 offline + 2 opt-in live)
npm test

# Step 4: Verify live smoke test with real network call (zero-browser)
npm run demo:scanner
```

### Verification Criteria
* `dist/index.js` exists and is non-empty.
* `npm test` reports all 32 test files passing (`892` offline tests passed + `2` opt-in live smoke tests skipped by default, `894` total).
* `npm run demo:scanner` successfully outputs organic matches from `olx.pl` with < 1s latency.

### Local Build Client Config (`node dist/index.js`)
```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "node",
      "args": ["<ABSOLUTE_PATH_TO_PROJECT>/dist/index.js"],
      "env": {
        "OLX_TOOL_MODE": "full",
        "OLX_LOG_LEVEL": "info"
      }
    }
  }
}
```
*(Windows: use forward slashes `/` inside JSON paths, e.g. `"C:/Projects/olx-mcp-light/dist/index.js"`. You can also build the Docker image locally with `docker build -t olx-mcp-light .`.)*

---

## ⚙️ Environment Variables Reference

| Variable | Default | Description |
| :--- | :---: | :--- |
| `OLX_TOOL_MODE` | `full` | Tool registration mode (`full` for 15 tools, `basic` / `lite` for 2 zero-auth tools) |
| `OLX_PROXY_URL` | *(unset)* | Optional HTTP/HTTPS/SOCKS proxy URL (required for geo-fenced `olx.in` / `olx.co.id` outside Asia; credentials masked in diagnostics) |
| `OLX_HTTP_TIMEOUT_MS` | `15000` | Upstream HTTP request timeout in milliseconds (clamped `[1000-120000]` ms) |
| `OLX_MIN_REQUEST_INTERVAL_MS` | `0` | Minimum per-host delay between requests in ms (`0` keeps `maxSockets: 4` concurrency; `>0` serializes per host with `0`–`150` ms jitter) |
| `OLX_MAX_REQUESTS_PER_MINUTE` | `60` | Rolling 60s per-host request cap (`0` disables; defaults to `60` on live transport) |
| `OLX_WAF_COOLDOWN_MS` | `300000` | Max fallback WAF circuit-breaker cooldown cap in ms (adaptive ladder `30s -> 120s -> 300s`; upstream `Retry-After` clamped `5s`–`600s`) |
| `OLX_REFRESH_TOKEN` | *(unset)* | Pre-authenticated OAuth `refresh_token` for zero-file headless Linux/Docker daemons |
| `OLX_ACCESS_TOKEN` | *(unset)* | Optional pre-authenticated OAuth `access_token` for headless bootstrap |
| `OLX_AUTH_DOMAIN` | `olx.pl` | Target domain for `OLX_REFRESH_TOKEN` / `OLX_ACCESS_TOKEN` |
| `OLX_AUTH_PATH` | `~/.olx/auth.json` | Custom path to persisted OAuth tokens, pending PKCE state, and refresh cooldown state |
| `OLX_AUTH_REFRESH_CMD` | *(unset)* | Optional executable path or JSON argv array run via `execFile` (`shell: false`) when refresh fails or is missing |
| `OLX_AUTH_REFRESH_TIMEOUT_MS` | `30000` | Timeout in ms for `OLX_AUTH_REFRESH_CMD` |
| `OLX_AUTH_REFRESH_COOLDOWN_MS` | `1800000` | Persisted cooldown in ms after an external refresh failure (`0` disables) |
| `OLX_ALERT_WEBHOOK_URL` | *(unset)* | Optional `https://` (or loopback `http://`) webhook URL for 6h rate-limited session lifecycle alerts |
| `OLX_EXPIRY_ALERT_HOURS` | `48` | Hours before non-refreshable token expiry to emit an `expiry_warning` alert |
| `OLX_KEEPALIVE_INTERVAL_MS` | *(unset)* | Optional proactive background refresh timer interval in ms (min `900000`) |
| `OLX_EXCHANGE_RATES_JSON` | *(unset)* | Optional JSON overrides for currency conversion rates per `1 PLN` |
| `OLX_LOG_LEVEL` | `info` | `stderr`-only logging verbosity (`debug`, `info`, `warn`, `error`, `silent`) |

---

## 🩺 Decision Tree & Automated Troubleshooting

| Issue Encountered | Root Cause | Agent Remediation Step |
| :--- | :--- | :--- |
| `SyntaxError: Unexpected token 'export'` | Node.js version is < 24 | Prompt user to upgrade Node.js to >= 24.0.0. |
| `PSSecurityException: npm.ps1 cannot be loaded` | PowerShell Restricted Policy | Use `npm.cmd` / `npx.cmd` instead of `npm` / `npx`. |
| MCP Client fails to connect | Invalid JSON path escaping | Use `npx -y olx-mcp-light`, or ensure Windows local paths use `/` instead of unescaped `\`. |
| Stdout contains non-JSON text | A `console.log` polluted `stdout` | Ensure all logging imports use `src/utils/logger.ts` which outputs strictly to `stderr`. |
| `HTTP 403 Forbidden` on Asian domains | CloudFront / Akamai Geo-Fence | Pass `OLX_PROXY_URL=http://user:pass@proxy-host:port` in `env`. |
