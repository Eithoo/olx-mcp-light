# olx-mcp-light

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Node Version](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-1.10.2-purple.svg)](https://modelcontextprotocol.io/)
[![Zero Browser](https://img.shields.io/badge/Chromium-Zero%20Overhead-success.svg)]()
[![Docker Alpine](https://img.shields.io/badge/Docker-Alpine%20~53MB%20pull-blue.svg)](Dockerfile)

> **Ultra-lightweight, zero-browser Model Context Protocol (MCP) server for OLX marketplaces.**
> Native HTTP/2 REST integration across 9 countries (`got-scraping` TLS impersonation), OAuth 2.0 PKCE & cookie/token authentication, favorites management, and direct buyer/seller chat.

---

## ⚡ Overview & Highlights

Most OLX MCP servers spin up headless Chromium (300–650 MB RAM, 1+ GB disk, multi-second DOM hydration). **`olx-mcp-light`** communicates directly with OLX's native REST APIs (**Atlas v1** across Europe/Central Asia and **Panamera** in India/Indonesia) over multiplexed HTTP/2 with Chrome TLS/ALPN impersonation.

| Metric / Capability | Playwright / Puppeteer MCPs | `olx-mcp-light` |
| :--- | :--- | :--- |
| **Runtime Footprint** | ~250–650 MB RSS, ~1+ GB Chromium | **Zero browser (~15–45 MB Heap, <100 ms cold stdio attach)** |
| **Warm Query Latency** | 1.2–12 s (DOM hydration) | **~100–500 ms (native REST JSON)** |
| **Docker Image (`node:24-alpine`)** | ~1.0–1.2 GB+ | **~53 MB compressed pull / ~135 MB on disk** |
| **Marketplaces** | 5–6 domains | **9 domains** (`olx.pl`, `pt`, `ro`, `bg`, `ua`, `kz`, `uz`, `in`, `co.id`) |
| **Authentication** | Anonymous only | **OAuth 2.0 PKCE + token/cookie import & auto-refresh** |
| **Authenticated Features** | None | **Watchlist CRUD + U2U/Partner direct messaging** |
| **Search & AI Ergonomics** | Basic single-market search | **15 tools (or 2 in `basic` mode), cross-currency filter, vision images** |

---

## 🚀 Quick Start & MCP Configuration

> **Automated Agent Setup:** Ask any coding assistant to read [`docs/installation.md`](docs/installation.md) and configure `olx-mcp-light` for your machine.

### Method 1: NPX (Zero Install — Recommended)

Requires [Node.js](https://nodejs.org/) (version 24 or higher) installed (`node -v`).

**Claude Desktop** (`%APPDATA%\Claude\claude_desktop_config.json` on Windows, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `~/.config/Claude/claude_desktop_config.json` on Linux) or **Antigravity / Gemini CLI** (`~/.gemini/config/mcp_config.json`):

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

**Cursor IDE:** **Settings** → **Features** → **MCP Servers** → **Add New MCP Server** → Type: `command`, Command: `npx -y olx-mcp-light`.

### Method 2: Local Source

```bash
git clone https://github.com/Eithoo/olx-mcp-light.git && cd olx-mcp-light
npm install && npm run build
```

Point your MCP client to `"command": "node"`, `"args": ["<PATH_TO_PROJECT>/dist/index.js"]` (use `npm.cmd` in restricted Windows PowerShell).

### Method 3: Docker (`node:24-alpine`)

From your cloned repository root (see Method 2 if you have not cloned the repo yet), create `~/.olx` beforehand with `mkdir -p ~/.olx` so Docker does not create it as `root` on Linux. Note that the container's `node` user is UID `1000` — on Linux, check `id -u`, and if it is not `1000`, ensure `~/.olx` is owned by/writable for UID `1000` (without making `auth.json` readable by other users) or pass `--user "$(id -u):$(id -g)"`:

```bash
mkdir -p ~/.olx
docker build -t olx-mcp-light .
docker run -i --rm -v ~/.olx:/home/node/.olx olx-mcp-light
```

> See [`docs/installation.md`](docs/installation.md) for OS-specific client paths, GitHub direct install, stdio JSON-RPC smoke tests, and troubleshooting.

### Test Your Setup

- *"Find me used Lenovo ThinkPads under 1500 PLN in Warsaw on OLX."*
- *"Search for graphics cards in Poland and Romania with max price 400 PLN and show their photos."*
- *"Log into my OLX account so I can manage my watchlist."*
- *"Check my OLX inbox for new buyer messages."*

---

## 🌍 Multi-Country Support

| Domain | Country | Currency | Architecture | Auth | Watchlist | Messaging |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `olx.pl` | 🇵🇱 Poland *(default)* | PLN | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.pt` | 🇵🇹 Portugal | EUR | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.ro` | 🇷🇴 Romania | RON | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.bg` | 🇧🇬 Bulgaria | BGN | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.ua` | 🇺🇦 Ukraine | UAH | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.kz` | 🇰🇿 Kazakhstan | KZT | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.uz` | 🇺🇿 Uzbekistan | UZS | **Atlas v1** | ✅ | ✅ | ✅ |
| `olx.in` | 🇮🇳 India | INR | **Panamera** | ❌ | ❌ | ❌ |
| `olx.co.id` | 🇮🇩 Indonesia | IDR | **Panamera** | ❌ | ❌ | ❌ |

*Every `domain` parameter accepts a domain (`"olx.pl"`), ISO code (`"PL"`, `"RO"`), or country name (`"Poland"`, `"Romania"`). Passing a full listing URL to `get_listing_details`, `add_favorite`, `remove_favorite`, or `send_message` auto-routes to that country's marketplace.*

---

## 🔐 Authentication

Use `login_start` followed by `login_complete` for Atlas v1 domains. Tokens are stored atomically in `~/.olx/auth.json` (`0600` permissions) with proactive 60s single-flight silent refresh and automatic HTTP 401 retry.

Because OLX's `/d/callback/` SPA immediately auto-redirects to `/`, `login_start` provides two ways to finish with `login_complete`:

1. **Option 1 — Direct Token / Cookie Import *(Recommended)*:** Log in normally on OLX, copy `access_token` (and `refresh_token` if present) from **DevTools → Application → Cookies** (or pass a Cookie string, JSON bundle, or `Bearer <jwt>`), and call `login_complete`.
2. **Option 2 — PKCE Callback URL:** Capture `/d/callback/?code=...&state=...` and pass it as `redirect_url_or_code`:
   - **Firefox:** Right after the redirect to `/`, click the address bar and press `Ctrl+Z` (Windows/Linux) or `Command+Z` (macOS) to restore the fleeting `/d/callback/?code=...` URL.
   - **Chrome / Chromium:** Undo (`Ctrl+Z` / `Command+Z`) does not restore the URL after redirect — copy it mid-redirect, capture it in **DevTools → Network** (with **Preserve log** enabled), or use **Option 1**.

---

## 🛠️ MCP Tools Reference (15 Tools)

### Authentication

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `login_start` | `domain` *(string, default: `"olx.pl"`)* | Starts OAuth 2.0 PKCE (`S256`, 15 min TTL) and returns `authorizationUrl` plus Option 1 / Option 2 login instructions. |
| `login_complete` | `redirect_url_or_code` *(string, optional)*,<br>`access_token` *(string, optional)*,<br>`refresh_token` *(string, optional)*,<br>`domain` *(string, default: `"olx.pl"`)* | Exchanges a PKCE callback URL/code at `/oauth2/token` OR imports direct tokens (JWT, Cookie string, JSON bundle, or explicit `access_token` / `refresh_token`) into `~/.olx/auth.json`. |
| `get_auth_status` | `domain` *(string, default: `"olx.pl"`)* | Reports token validity, expiration timestamp, remaining seconds, refresh token availability, and pending PKCE state. |
| `logout` | `domain` *(string, optional)* | Clears stored credentials for `domain`, or all domains if omitted. |

### Search & Discovery

| Tool | Key Parameters | Description |
| :--- | :--- | :--- |
| `search_listings_basic` | `query` / `queries` *(up to 10)*, `domain`, `min_price` / `max_price`, `currency`, `exclude_terms`, `require_all_terms`, `category`, `location`, `sort_by`, `limit` *(1–50, default 10)*, `offset` | Compact, token-efficient search returning essential listing summaries (`id`, `title`, `price`, `amount`, `currency`, `location`, `createdAt`, `url`, plus converted price fields when `currency` is set). |
| `search_listings` | All basic params plus `domains` (`"all"`, `"europe"`, `"asia"`, `"atlas"`, or country list), `distance_km`, `delivery_only`, `condition`, `seller_type`, `exclude_promoted`, `title_only`, `include_details`, `include_images`, `max_images_per_listing` *(1–10)* | Full multi-market search supporting concurrent fan-out, deep offer metadata (`include_details`), and base64 MCP vision image blocks (`include_images`). |
| `get_listing_details` | `listing_id` *(ID or full URL)*, `domain`, `include_images`, `max_images` *(1–20, default 5)* | Fetches sanitized plain-text description, technical parameters, high-res photos, seller info, delivery flags, and optional base64 images. Uses multi-tier search/prerendered fallbacks on WAF 403. |
| `get_seller_listings` | `user_id` *(string \| number)*, `domain`, `limit` *(1–50)*, `offset` | Lists all active offers published by a specific seller. |

**Search & Deal Hygiene Highlights:**
- **Natural-language location & category resolution:** Pass city names (`"Warszawa"`, `"Kraków"`, `"București"`, `"Kyiv"`) or category slugs (`"elektronika/komputery"`) directly.
- **Anti-spam filtering:** `exclude_promoted: true` strips boosted/sponsored slots; `title_only: true` requires query tokens in the title.
- **Multi-query batching:** Submit up to 10 `queries` with internal 150ms pacing, cross-query deduplication, and deterministic sorting.
- **Diacritic-insensitive keyword filters:** `exclude_terms` and `require_all_terms` match case- and accent-insensitively across Latin and Cyrillic scripts.
- **Cross-currency normalization:** Setting `currency` converts price filters and returned amounts with ceiling rounding (`Math.ceil`) for strict budget caps.

### Favorites / Watchlist

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `list_favorites` | `domain` *(string, default: `"olx.pl"`)*, `limit` *(1–50)*, `offset` | Lists observed/favorited offers for the authenticated user. |
| `add_favorite` | `listing_id` *(ID or URL)*, `domain` *(string, default: `"olx.pl"`)* | Adds an offer to the user's watchlist (auto-routes URLs). |
| `remove_favorite` | `listing_id` *(ID or URL)*, `domain` *(string, default: `"olx.pl"`)* | Removes an offer from the user's watchlist (auto-routes URLs). |

### Direct Messaging

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `list_messages` | `domain` *(string, default: `"olx.pl"`)*, `limit` *(1–50)*, `offset` | Lists active conversation threads, unread counts, and previews. On buyer-initiated threads where OLX Partner API does not expose seller metadata, `interlocutorId`/`interlocutorName` are omitted (use `listingId` with `get_listing_details`). |
| `read_thread` | `thread_id` *(string)*, `domain` *(string, default: `"olx.pl"`)*, `limit` *(1–100)*, `offset` | Reads chronological messages in a thread — accepts both Partner numeric IDs and U2U conversation UUIDs. |
| `send_message` | `thread_id` *(optional)*, `listing_id` *(optional ID/URL)*, `text` *(1–4000 chars)*, `domain` *(string, default: `"olx.pl"`)*, `idempotency_key` *(optional, `listing_id` only)* | Sends a message in an existing thread (Partner numeric ID or U2U UUID) or starts/continues a listing chat via the U2U Chat API (`idempotency_key` deduplicates retries). |

### Diagnostics

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `check_health` | `probe_network` *(boolean, default: `false`)*, `domain` *(string, default: `"olx.pl"`)* | Returns standardized `camelCase` diagnostics: `status`, `version`, `uptime`, `nodeVersion`, `memory` (`heapUsed`, `heapTotal`, `rss`), `toolMode`, `proxyConfigured`/`proxyUrl` (masked), per-domain `authStatus` (`authenticated`, `expiresAt`, `hasRefreshToken`), and optional `probeResult` (`statusCode`, `latencyMs`, 3s timeout). |

---

## 🪙 Token Efficiency & Tool Modes

- **`full` mode (default, 15 tools)** vs **`basic` mode (`OLX_TOOL_MODE=basic`, 2 tools):** Setting `OLX_TOOL_MODE=basic` registers only `search_listings_basic` and `get_listing_details`, significantly reducing per-turn schema overhead in eager MCP clients (Claude Desktop, Cursor); lazy-loading clients (Antigravity, Gemini CLI) defer full schemas automatically.
- **Output optimization:** Prefer `search_listings_basic` for routine triage (~80%+ fewer output tokens than `search_listings`), and keep `include_details` and `include_images` opt-in for shortlisted offers.

---

## 💻 CLI & Environment Variables

```bash
npx -y olx-mcp-light --check-health
npx -y olx-mcp-light --check-health --probe-network --domain olx.pl
npx -y olx-mcp-light --tool-mode basic
```

| Flag | Description |
| :--- | :--- |
| `-h`, `--help` | Show usage synopsis, options, environment variables, and tool catalogs. |
| `-v`, `--version` | Print server version (`1.0.0`) and exit. |
| `--check-health` | Print `camelCase` JSON diagnostics to `stdout` and exit `0` (`1` if `degraded`). |
| `--probe-network` | Execute a 3s live upstream probe with `--check-health`. |
| `--domain <domain>` | Target marketplace for `--probe-network` (default: `olx.pl`). |
| `--tool-mode <basic\|full>` | Select tool registration profile (`basic` or `full`). |
| `--debug` | Enable debug logging to `stderr` (keeps `stdout` clean for MCP JSON-RPC). |

| Variable | Default | Description |
| :--- | :---: | :--- |
| `OLX_TOOL_MODE` | `full` | `full` (15 tools) or `basic` / `lite` (2 tools). |
| `OLX_AUTH_PATH` | `~/.olx/auth.json` | Custom path for OAuth token and pending PKCE storage. |
| `OLX_PROXY_URL` | *(unset)* | Optional HTTP/HTTPS/SOCKS proxy URL (useful for geo-fenced `olx.in` / `olx.co.id`). |
| `OLX_EXCHANGE_RATES_JSON` | *(unset)* | JSON object overriding reference exchange rates per `1 PLN`. |
| `OLX_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, or `silent` (`stderr` only). |
| `OLX_HTTP_TIMEOUT_MS` | `15000` | Upstream HTTP request timeout in milliseconds. |

---

## 📡 Standalone Deal Scanner (`examples/deal-scanner.mjs`)

```bash
npm run build
npm run demo:scanner
node examples/deal-scanner.mjs --domain "olx.pl" --query "thinkpad" --max-price 1500 --location "Warszawa" --interval 60
```

---

## 📚 Documentation, Contributing & License

- **Installation & Client Recipes**: [docs/installation.md](docs/installation.md)
- **Contributing Guidelines**: [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)
- **Security Policy**: [docs/SECURITY.md](docs/SECURITY.md)
- **Test Architecture & Gates**: [docs/test-infrastructure.md](docs/test-infrastructure.md)
- **License**: GNU General Public License v3.0 (GPL-3.0) — see [LICENSE](LICENSE).

---

<sub>⚡ Vibe coded with Antigravity • Supervised by a technical human.</sub>
