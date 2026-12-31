# olx-mcp-light

[![npm version](https://img.shields.io/npm/v/olx-mcp-light.svg)](https://www.npmjs.com/package/olx-mcp-light)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.Eithoo%2Folx--mcp--light-6f42c1.svg)](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Eithoo/olx-mcp-light)
[![Docker Alpine](https://img.shields.io/badge/Docker-Alpine%20~53MB%20pull-blue.svg)](https://github.com/Eithoo/olx-mcp-light/pkgs/container/olx-mcp-light)
[![Node Version](https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen.svg)](https://nodejs.org/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-1.32.3-purple.svg)](https://modelcontextprotocol.io/)
[![Zero Browser](https://img.shields.io/badge/Chromium-Zero%20Overhead-success.svg)]()
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)

> **Ultra-lightweight, zero-browser Model Context Protocol (MCP) server for OLX marketplaces.**  
> Powered by multiplexed HTTP/2 TLS fingerprint impersonation (`got-scraping`) with native 9-country support, conversational OAuth 2.0 PKCE authentication, watchlist management, and direct buyer/seller chat.  
> Companion marketplace MCP alongside [`allegro-lokalnie-mcp`](https://github.com/Eithoo/allegro-lokalnie-mcp) — sharing normalized schemas, `basic`/`full` modes, and multi-MCP programmatic composability.

---

## ⚡ Overview & Performance Comparison

Existing open-source OLX MCP servers rely on heavyweight headless browser automation (Playwright / Puppeteer). Launching headless Chromium consumes 300–600+ MB of RAM, requires 1+ GB of disk space, introduces 2–12 second latency per query, leaks memory in long-running processes, and breaks whenever frontend CSS selectors change.

**`olx-mcp-light`** eliminates the browser entirely. It communicates directly with OLX's native backend REST APIs (**Atlas v1** in Europe/Central Asia and **Panamera** in South/Southeast Asia) over multiplexed HTTP/2 with Chrome TLS cipher/ALPN impersonation (`got-scraping`).

### Benchmark & Feature Comparison

| Metric / Capability | Playwright / Puppeteer MCPs | `olx-mcp-light` |
| :--- | :--- | :--- |
| **Runtime Footprint** | ~250–650 MB RSS, ~1+ GB Chromium | **Zero browser (~15–45 MB Heap, <100 ms cold stdio attach)** |
| **Warm Query Latency** | 1.2–12 s (DOM hydration) | **~100–500 ms (native REST JSON)** |
| **Docker Image (`node:24-alpine`)** | ~1.0–1.2 GB+ | **~53 MB pull / ~135 MB on disk** |
| **Supported Countries** | 5–6 domains | **9 domains** (`olx.pl`, `pt`, `ro`, `bg`, `ua`, `kz`, `uz`, `in`, `co.id`) |
| **Authentication** | Anonymous only | **OAuth 2.0 PKCE + token/cookie import & auto-refresh** |
| **Authenticated Features** | None | **Watchlist CRUD + Partner v2.0 & U2U direct messaging** |
| **Search & AI Ergonomics** | Basic single-market search | **15 tools (or 2 in `basic` mode), cross-currency filter, vision images** |

<details>
<summary>Detailed 22-point benchmark & feature comparison (<code>l-margiela/olx-mcp</code> vs <code>Harsh-2002/OLX-MCP</code> vs <code>olx-mcp-light</code>)</summary>

| Feature / Metric | `l-margiela/olx-mcp` | `Harsh-2002/OLX-MCP` | `olx-mcp-light` (This Project) |
| :--- | :--- | :--- | :--- |
| **Engine Architecture** | TypeScript + Playwright (Chromium) | TypeScript + Playwright (Chromium) | **TypeScript + got-scraping (Zero-Browser HTTP/2)** |
| **Browser Dependency** | Required (~1.5 GB Chromium install) | Required (~1.06 GB Chromium container) | **None (Zero browser footprint / 100% native Node.js)** |
| **Memory Footprint (RAM)** | ~350–650 MB RSS (Browser + Node) | ~250–500 MB RSS (Browser + Node) | **~15–35 MB Heap / ~60–75 MB RSS** *(~90% reduction)* |
| **Request Latency (Warm)** | 6,000–12,000 ms (DOM hydration) | 1,200–2,500 ms (DOM hydration) | **100–350 ms (Native REST JSON)** *(up to 30x faster)* |
| **Cold Startup Time** | ~3.5–5.0 s (Browser binary launch) | ~4.8 s (Container & browser launch) | **< 0.1 s (< 100 ms stdio attach)** *(instantaneous)* |
| **Docker Image Size** | ~1.2 GB+ uncompressed | ~1.06 GB uncompressed | **~53 MB pull / ~135 MB on disk** *(`node:24-alpine`)* |
| **Supported Countries** | 5 domains (PL, PT, RO, BG, UA) | 6 domains (IN, PL, PT, RO, BG, UA) | **9 domains (PL, PT, RO, BG, UA, KZ, UZ, IN, ID)** |
| **Backend Architecture** | DOM Scraping (CSS Selectors / XPath) | DOM Scraping (CSS Selectors / XPath) | **Dual REST Adapters (Atlas v1 + Panamera)** |
| **Immunity to UI Redesigns** | ❌ Fragile (Breaks on React DOM updates) | ❌ Fragile (Breaks on React DOM updates) | ✅ **Immune (Stable internal REST API contracts)** |
| **Anti-Bot / WAF Strategy** | Browser stealth scripts (CDP flags) | Browser stealth scripts (CDP flags) | **Chrome JA3/TLS & ALPN fingerprint impersonation** |
| **Authentication Flow** | ❌ None (Anonymous access only) | ❌ None (Anonymous access only) | ✅ **OAuth 2.0 PKCE + Token/Cookie Import + Auto Refresh** |
| **Tool Surface Area** | 2 tools (`searchListings`, `getListingDetails`) | 4 tools (`searchListings`, `getListingDetails`, `getListingImages`, `searchLocations`) | **15 tools** *(or 2 tools via `OLX_TOOL_MODE=basic`)* |
| **Base Context Overhead (Schema)** | ~394 tokens (eager) / ~12 tokens (lazy) | ~816 tokens (eager) / ~24 tokens (lazy) | **~614 tokens (`basic`) / ~3,720 tokens (`full` eager) / 86 tokens (lazy mode)** |
| **User Watchlist / Favorites** | ❌ No | ❌ No | ✅ **Full CRUD (`/api/v1/users/me/observed-offers`)** |
| **Buyer / Seller Chat** | ❌ No | ❌ No | ✅ **Full Messaging (Partner API v2.0 + U2U Chat API)** |
| **Multi-Country Search** | ❌ Single domain only | ❌ Single domain only | ✅ **Concurrent fan-out (`domains: "all"` / `"europe"`)** |
| **Currency Normalization** | ❌ Raw display strings (`"1 200 zł"`) | ❌ Raw display strings (`"₹25,000"`) | ✅ **Numeric models + dynamic cross-conversion** |
| **Multimodal / Vision Support** | ❌ External image URLs only | ❌ External image URLs only | ✅ **Direct Base64 MCP Image content blocks** |
| **Search Hygiene & Anti-Spam** | ❌ Ingests promoted ads & keyword spam | ❌ Ingests promoted ads & keyword spam | ✅ **`exclude_promoted` + `title_only` filters** |
| **Location & Category Resolver** | ❌ Requires exact internal numeric IDs | ❌ Requires exact internal numeric IDs | ✅ **Natural language slugs + transliteration & LRU** |
| **Homelab & VPS Fitness** | ❌ Poor (OOM crashes on 512MB VPS) | ❌ Poor (Heavy 1GB+ container footprint) | ✅ **Ideal (Runs on Raspberry Pi & 256MB VPS)** |

</details>

---

## 🏗️ System Architecture

<details>
<summary>View source tree (<code>src/</code>)</summary>

```text
src/
├── config/
│   └── domains.ts          # Immutable per-country protocol, currency, locale & OAuth descriptors
├── types/
│   ├── api.ts              # Wire-format types for Atlas v1, Partner Messaging v2.0 & Panamera APIs
│   └── domain.ts           # Normalized, platform-agnostic models returned to MCP clients
├── http/
│   ├── client.ts           # HTTP/2 TLS client, per-host pacing/RPM, adaptive WAF/Geo breaker & backoff
│   └── errors.ts           # Structured error hierarchy with secret redaction & WAF marker metadata
├── auth/
│   ├── pkce.ts             # RFC 7636 S256 PKCE verifier/challenge generator & JWT/callback parser (node:crypto)
│   ├── storage.ts          # Atomic 0600 credential & auto-refresh state persistence in ~/.olx/auth.json
│   ├── alerts.ts           # SSRF-safe, 6h rate-limited webhook notifier for session lifecycle alerts
│   ├── refresh-providers.ts # shell:false ExecFileSessionRefreshProvider (OLX_AUTH_REFRESH_CMD)
│   └── manager.ts          # Auth0/Cognito PKCE lifecycle, env bootstrap, mtime reload, fallback & keep-alive
├── adapters/
│   ├── base.ts             # OlxAdapter strategy interface & domain-routing AdapterRegistry
│   ├── atlas-v1.ts         # European & Central Asian adapter (/api/v1/offers/) + smart slug resolution
│   └── panamera.ts         # Indian & Indonesian adapter (/api/relevance/v4/search, /api/v2/items)
├── features/
│   ├── favorites.ts        # Watchlist CRUD & saved searches (/api/v1/users/me/observed-offers)
│   └── messaging.ts        # Buyer/seller chat threads & messages (/api/partner/threads v2.0 & U2U Chat API)
├── tools/
│   ├── response.ts         # Shared MCP CallToolResult formatter & error boundary wrapper
│   ├── auth.tools.ts       # login_start, login_complete, get_auth_status, logout
│   ├── search.tools.ts     # search_listings_basic, search_listings, get_listing_details, get_seller_listings
│   ├── favorites.tools.ts  # list_favorites, add_favorite, remove_favorite
│   ├── messaging.tools.ts  # list_messages, read_thread, send_message
│   └── health.tools.ts     # check_health operational, WAF/rateLimit & live network reachability diagnostics
├── utils/
│   ├── currency.ts         # Cross-currency conversion & ceiling rounding across all 9 OLX markets
│   ├── formatters.ts       # Multi-script transliteration (normalizeSlug), HTML stripper & URL parser
│   ├── logger.ts           # Stderr-only structured logger preserving stdout for MCP JSON-RPC frames
│   ├── lru-cache.ts        # Bounded LRU cache with optional TTL for 24/7 daemon memory safety
│   └── redact.ts           # Zero-dependency proxy, token, header & log/ANSI sanitization helpers
├── server.ts               # Dependency injection container & McpServer factory
└── index.ts                # Public ESM-only library barrel export, CLI dispatcher & stdio entrypoint
```

> **Library Usage Note (ESM-only):** `olx-mcp-light` is an ESM-only package (`"type": "module"`, Node.js `>=24.0.0`) whose `"exports"` map exposes `"import"` (`./dist/index.js`) and `"types"` (`./dist/index.d.ts`) only. CommonJS `require('olx-mcp-light')` is not supported; use ESM `import` (or dynamic `await import('olx-mcp-light')`). Use `createOlxMcpServer({ server, toolPrefix })` to compose OLX tools onto an existing `McpServer` instance — note that `toolPrefix` namespaces tool names only, so shared hosts should enforce caller authorization, use `toolMode: 'basic'` for search-only mounts, or isolate per-tenant credentials with distinct `authFilePath` values.

</details>

---

## 🌍 Multi-Country Support

`olx-mcp-light` unifies the two backend architectures used by OLX globally:
1. **Atlas v1 Architecture**: Powers European and Central Asian marketplaces (`olx.pl`, `olx.pt`, `olx.ro`, `olx.bg`, `olx.ua`, `olx.kz`, `olx.uz`) with `/api/v1/offers/`, Auth0 Universal Login (`auth.olx.*` for EU) & AWS Cognito (`login.olx.*` for KZ/UZ) OAuth 2.0 PKCE authentication, user watchlists, and `/api/partner/threads` v2.0 messaging.
2. **Panamera Architecture**: Powers South Asian and Southeast Asian marketplaces (`olx.in`, `olx.co.id`) via `/api/relevance/v4/search` and `/api/v2/items`.

| Domain | Country | Currency | Architecture | Auth (PKCE) | Watchlist | Messaging |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `olx.pl` | 🇵🇱 Poland *(Default)* | PLN | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.pt` | 🇵🇹 Portugal | EUR | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.ro` | 🇷🇴 Romania | RON | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.bg` | 🇧🇬 Bulgaria | EUR | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.ua` | 🇺🇦 Ukraine | UAH | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.kz` | 🇰🇿 Kazakhstan | KZT | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.uz` | 🇺🇿 Uzbekistan | UZS | **Atlas v1** | ✅ Yes | ✅ Yes | ✅ Yes |
| `olx.in` | 🇮🇳 India | INR | **Panamera** | ❌ Public API | ❌ N/A | ❌ N/A |
| `olx.co.id` | 🇮🇩 Indonesia | IDR | **Panamera** | ❌ Public API | ❌ N/A | ❌ N/A |

*All tools accept an optional `domain` parameter (defaulting to `"olx.pl"`, supporting domain names, ISO country codes like `"PL"`, `"RO"`, or country names like `"Poland"`, `"Romania"`). Additionally, `search_listings` supports `domains` (e.g. `domains: "all"`, `domains: "europe"`, or `domains: ["PL", "RO", "UA"]`) and `currency` (e.g. `max_price: 400, currency: "PLN"`, applied directly in Poland and converted with floor/ceiling rounding in other markets). Passing a full listing URL from any supported country to `get_listing_details`, `add_favorite`, `remove_favorite`, or `send_message` automatically routes the request to that country's marketplace.*

---

## 🛠️ Complete MCP Tools Reference (`2` Basic / `15` Full)

All **6 public tools** work immediately without logging in; use the default `full` profile (`15` tools) or `--tool-mode basic` (`OLX_TOOL_MODE=basic`) for `2` zero-auth search and listing-details tools.

### 🌐 Public Tools — No Login Required (Default)

| Tool Name | `basic` | Parameters | Description |
| :--- | :---: | :--- | :--- |
| `search_listings_basic` | Yes | `query` *(string, optional)*,<br>`queries` *(string[], max 10, optional)*,<br>`per_query_limit` *(int: 1–50, optional)*,<br>`domain` *(string, default: `"olx.pl"`, supports country codes/names)*,<br>`min_price` *(number, optional)*,<br>`max_price` *(number, optional)*,<br>`currency` *(string, optional, e.g. `"PLN"`, `"EUR"`)*,<br>`exclude_terms` *(string[], optional)*,<br>`require_all_terms` *(string[], optional)*,<br>`category` *(string \| number, optional)*,<br>`offset` *(int, default: 0)*,<br>`location` *(string \| number, optional)*,<br>`sort_by` *(enum: `"newest"`, `"relevance"`, `"price_asc"`, `"price_desc"`, default: `"newest"`)*,<br>`limit` *(int: 1–50, default: 10)* | **Token-efficient basic search** by keyword or query batch (up to 10 queries with `per_query_limit`, `'relevance'` round-robin vs `'newest'` tie-preserving order, `queryBreakdown`, deduplication, and partial WAF recovery), country, price range, normalized currency output (`convertedAmount`, `targetCurrency`, `isConverted`), post-query keyword/filtered count tracking (`upstreamTotalCount`, `totalCountScope`), category, and location. Returns a compact listing summary consuming **~80% fewer output tokens** than `search_listings` (~75 tokens/listing vs ~475 tokens/listing). |
| `search_listings` | — | `query` *(string, optional)*,<br>`queries` *(string[], max 10, optional)*,<br>`per_query_limit` *(int: 1–50, optional)*,<br>`domain` *(string, default: `"olx.pl"`, supports `"all"`, `"europe"`, `"asia"`, country codes/names)*,<br>`domains` *(string \| string[], optional)*,<br>`min_price` *(number, optional)*,<br>`max_price` *(number, optional)*,<br>`currency` *(string, optional, e.g. `"PLN"`, `"EUR"`)*,<br>`exclude_terms` *(string[], optional)*,<br>`require_all_terms` *(string[], optional)*,<br>`include_details` *(boolean, optional)*,<br>`include_images` *(boolean, optional)*,<br>`max_images_per_listing` *(int: 1–10, default: 2)*,<br>`sort_by` *(enum: `"newest"`, `"relevance"`, `"price_asc"`, `"price_desc"`, default: `"newest"`)*,<br>`limit` *(int: 1–50, default: 20; maximum total listings to return)*,<br>`offset` *(int, default: 0)*,<br>`category` *(string \| number, optional)*,<br>`location` *(string \| number, optional)*,<br>`distance_km` *(number, optional)*,<br>`delivery_only` *(boolean, optional)*,<br>`condition` *(enum: `"new"`, `"used"`, `"damaged"`, optional)*,<br>`seller_type` *(enum: `"private"`, `"business"`, optional)*,<br>`exclude_promoted` *(boolean, optional)*,<br>`title_only` *(boolean, optional)* | **Advanced multi-market search** across one, multiple, or all 9 OLX markets concurrently with multi-query batching (`queries[]`, `per_query_limit`, `queryBreakdown`), cross-currency price conversion (floor/ceiling rounding), post-query keyword filtering (`upstreamTotalCount`, `totalCountScope`: `'filtered_exact'`/`'filtered_window'`), smart city/category resolution, deep offer inspection (`include_details`), base64 MCP image blocks (`include_images`), and partial WAF recovery. Pair `title_only: true` with `category` when sorting by `price_asc` to filter accessory noise. |
| `get_listing_details` | Yes | `listing_id` *(string, required: numeric ID or full listing URL)*,<br>`domain` *(string, default: `"olx.pl"`, supports domain, country code/name, or auto-URL routing)*,<br>`include_images` *(boolean, optional)*,<br>`max_images` *(int: 1–20, default: 5)* | Retrieves full listing details: plain-text sanitized description, technical parameters, high-res gallery URLs (`1200x900`), seller profile, delivery options, and optional base64 MCP image blocks (`include_images`, preserving partial details/images on image CDN WAF). |
| `get_seller_listings` | — | `user_id` *(string \| number, required)*,<br>`domain` *(string, default: `"olx.pl"`, supports domain, country code/name, or auto-URL routing)*,<br>`limit` *(int: 1–50, default: 20)*,<br>`offset` *(int, default: 0)* | Retrieves all active listings published by a specific seller (`seller.id`). |
| `check_health` | — | `probe_network` *(boolean, optional, default: `false`)*,<br>`domain` *(string, optional, default: `"olx.pl"`)* | Inspects the operational health of `olx-mcp-light` in standardized `camelCase`. Reports server version (`1.2.0`), process uptime (seconds), `nodeVersion`, `memory` usage (`heapUsed`, `heapTotal`, `rss` in MB), active `toolMode` (`full` or `basic`), `proxyConfigured`/`proxyUrl` (passwords masked with `***`), per-domain `authStatus`, `wafStatus` (cooldown, `strikeCount`, `lastMarker`), `rateLimit` (60s rolling request counts & queued requests), non-secret `autoRefresh` telemetry, and an optional live upstream `probeResult` (`statusCode`, `latencyMs`, 3s timeout; also recovers WAF cooldown on clean response). |
| `get_auth_status` | — | `domain` *(string, optional, default: `"olx.pl"`, supports country codes/names)* | Checks whether the user is authenticated on the target domain and reports credential `source` (`env`/`stored`/`none`), `authProvider`, expiration timestamp, refresh token availability, pending PKCE state, and non-secret `autoRefresh` telemetry. |

### 🔐 Account Tools — Login Required

Requires an authenticated OLX OAuth session (via `login_start` + `login_complete` or `~/.olx/auth.json` on Atlas v1 markets: `olx.pl`, `olx.pt`, `olx.ro`, `olx.bg`, `olx.ua`, `olx.kz`, `olx.uz`).

| Tool Name | Parameters | Description |
| :--- | :--- | :--- |
| `list_favorites` | `domain` *(string, default: `"olx.pl"`, supports country codes/names)*,<br>`limit` *(int: 1–50, default: 20)*,<br>`offset` *(int, default: 0)* | Lists the authenticated user's observed/favorited offers (`GET /api/v1/users/me/observed-offers`). |
| `add_favorite` | `listing_id` *(string, required: numeric ID or full URL)*,<br>`domain` *(string, default: `"olx.pl"`, supports country codes/names)* | Adds an offer to the authenticated user's watchlist (`POST /api/v1/users/me/observed-offers`). |
| `remove_favorite` | `listing_id` *(string, required: numeric ID or full URL)*,<br>`domain` *(string, default: `"olx.pl"`, supports country codes/names)* | Removes an offer from the authenticated user's watchlist (`DELETE /api/v1/users/me/observed-offers/{id}`). |
| `list_messages` | `domain` *(string, default: `"olx.pl"`, supports country codes/names)*,<br>`limit` *(int: 1–50, default: 20)*,<br>`offset` *(int, default: 0)* | Lists active conversation threads, unread counts, and last message previews (`GET /api/partner/threads`). On buyer-initiated threads where Partner API omits seller info, `interlocutorId`/`interlocutorName` are omitted (use `listingId` with `get_listing_details` to inspect seller info). |
| `read_thread` | `thread_id` *(string, required)*,<br>`domain` *(string, default: `"olx.pl"`, supports country codes/names)*,<br>`limit` *(int: 1–100, default: 50)*,<br>`offset` *(int, default: 0)*,<br>`include_images` *(boolean, default: false)*,<br>`max_images` *(int: 1–5, default: 3)* | Reads chronological messages and attachment metadata. Accepts either a Partner API numeric `thread_id` or a U2U conversation UUID (`GET /api/partner/threads/{id}/messages` or `GET https://api.chat.{domain}/api/conversations/{uuid}/messages`). |
| `send_message` | `thread_id` *(string, optional)*,<br>`listing_id` *(string, optional: offer ID or listing URL)*,<br>`text` *(string: 1–4000 chars, required)*,<br>`domain` *(string, default: `"olx.pl"`, supports country codes/names)*,<br>`idempotency_key` *(string: 1–128 chars, optional, `listing_id` only)*,<br>`dry_run` *(boolean, optional, default: `false`)* | Sends a direct message in an existing thread (accepting either a Partner numeric `thread_id` or U2U conversation UUID) or initiates/continues a conversation on an offer via the U2U Chat API (`POST https://api.chat.{domain}/api/conversations`). Pass `dry_run: true` for a zero-network preview of target, endpoint, and local auth readiness. |

**Reading photos in a chat** — Call `read_thread` with `{"thread_id":"123","include_images":true,"max_images":2}`. The first content block retains the original JSON transcript. Each photo follows a label with the message ID and one-based attachment number. If the ID is missing, the label uses the one-based message position on that page. Enabling this sends private photos to your MCP client.

The tool tries the first `max_images` attachments on the requested page in message order, with a combined 5 MiB limit on returned image bytes before base64 encoding. Only same-market Partner attachment URLs returning JPEG, PNG, GIF or WebP directly are supported. Failed or unsupported attempts produce an unavailable label and count toward the limit. A WAF challenge, rate limit or unresolved authorization failure stops further downloads for that page. The transcript and any images already fetched remain available. Omit `include_images` to avoid all attachment requests.

### 🔑 Session Setup Tools (Optional — Only Needed for Account Tools)

Only needed if you want to log in or manage credentials for Account Tools above (`list_favorites`, `add_favorite`, `remove_favorite`, `list_messages`, `read_thread`, `send_message`). Public tools work immediately without calling these.

| Tool Name | Parameters | Description |
| :--- | :--- | :--- |
| `login_start` | `domain` *(string, optional, default: `"olx.pl"`, supports country codes/names)* | Initiates an OAuth 2.0 PKCE flow. Generates a 32-byte cryptographic `code_verifier` and `S256` challenge, saves the pending session (`15 min` TTL), and returns `authorizationUrl` plus Option 1 / Option 2 login instructions. |
| `login_complete` | `redirect_url_or_code` *(string, optional)*,<br>`access_token` *(string, optional)*,<br>`refresh_token` *(string, optional)*,<br>`domain` *(string, optional, default: `"olx.pl"`, supports country codes/names)* | Completes authentication via a PKCE callback URL/code exchange at `/oauth/token` (Auth0) or `/oauth2/token` (Cognito) OR imports direct credentials (`access_token`/`refresh_token`, Cookie string, JSON token bundle, or `Bearer <jwt>`) and atomically persists them to `~/.olx/auth.json`. |
| `logout` | `domain` *(string, optional, supports country codes/names)* | Clears stored session tokens from `~/.olx/auth.json` for a specific domain or all domains if omitted. |

---

## 🛡️ Smart Location / Category Resolution & Deal Hygiene

### 1. Natural-Language Location & Category Resolution
- **City & Region Names**: Pass human-readable names (`location: "Warszawa"`, `"Kraków"`, `"Lisboa"`, `"București"`, `"Kyiv"`, `"Алматы"`). `AtlasV1Adapter` transliterates diacritics and Cyrillic scripts (`normalizeSlug`), queries `/api/v1/friendly-links/query-params/{slug}/` (with offer-based fallback), and caches resolved IDs in a bounded `LruCache`.
- **Category Paths**: Pass category slugs or paths (`category: "elektronika"`, `"elektronika/komputery/laptopy"`). The adapter resolves them via friendly-links or `/api/v1/offers/metadata/search-categories/` + `/api/v1/offers/metadata/breadcrumbs/`.

### 2. Anti-Spam Filters
- **Promoted Slot Stripping (`exclude_promoted: true`)**: Strips both badge-promoted offers (`top_ad`, `highlighted`, `urgent`) and injected sponsored slots (`metadata.promoted[]`), automatically expanding the upstream fetch window so organic results are not starved.
- **Title-Only Matching (`title_only: true`)**: Eliminates description keyword-stuffing spam by requiring every query token to appear in the listing title.

### 3. Multi-Query Batching, Fair Interleaving & Deduplication (`queries: string[]`)
- **Query Batching (`queries[]`) & `per_query_limit` (`1–50`)**: Submit up to 10 search terms in one call (e.g. `queries: ["thinkpad t480", "thinkpad t490", "thinkpad t14"]`) and optionally cap each sub-query's contribution via `per_query_limit` so broad queries cannot crowd out niche terms. Emits per-subquery `queryBreakdown` attribution (`returnedCount` sums strictly to `returnedCount`).
- **Internal Sub-Request Pacing**: Paces sub-queries with a `150 ms` delay between upstream calls alongside per-host HTTP client rate limiting.
- **Composite Key Deduplication**: Consolidates listings across all queries and deduplicates offers matching the same `${domain}:${id}`.
- **`'relevance'` Round-Robin vs. `'newest'` Tie Preservation**: `sort_by: "relevance"` interleaves sub-query buckets round-robin before deduplication; `sort_by: "newest"`, `"price_asc"`, and `"price_desc"` preserve sequential tie order (`q1` before `q2` on timestamp ties) and sort deterministically before final pagination slicing. Pair `title_only: true` with `category` when using `price_asc` to filter accessory noise.

### 4. Post-Query Keyword Filtering & Filtered Count Scope (`exclude_terms`, `require_all_terms`)
- **Negative Keyword Filter (`exclude_terms`)**: Drops listings matching unwanted terms in the title or description (e.g. `exclude_terms: ["uszkodzony", "damaged", "icloud", "lock"]`).
- **Required Keywords (`require_all_terms`)**: Ensures that every specified keyword must appear in the offer title.
- **Diacritic- and Case-Insensitive**: Powered by `foldDiacritics`, seamlessly handling international character sets (Polish `ą/ę/ł/ń/ó/ś/ź/ż`, Romanian `ă/â/î/ș/ț`, Portuguese `ã/é/ç`, Ukrainian/Kazakh Cyrillic).
- **Accurate Filtered Counts (`upstreamTotalCount` & `totalCountScope`)**: When client-side filters run (`exclude_promoted`, `title_only`, `exclude_terms`, `require_all_terms`, or cross-currency price post-filtering), `totalCount` reports the post-filter count alongside `upstreamTotalCount` and `totalCountScope` (`"filtered_exact"` when the full matching result set was inspected, or `"filtered_window"` when truncated by pagination, `per_query_limit`, or partial WAF recovery). Unfiltered queries omit both fields.

### 5. Unified Cross-Market Currency Normalization
- Specify target output currency via `currency: "PLN"` (or `"EUR"`, `"USD"`, `"RON"`, etc.).
- Direct matches keep native amounts; cross-currency filters and prices use reference rates with floor/ceiling rounding (`Math.floor` for `min_price`, `Math.ceil` for `max_price` and converted display amounts) to avoid missing valid matches while enforcing strict budget caps.
- Output models include `convertedAmount`, `targetCurrency`, and `isConverted: true` for downstream financial analysis.

---

## 🚦 WAF Resilience, Per-Host Pacing & Partial Recovery

- **Non-serializing rolling RPM + opt-in per-host pacing:** Rate limits are tracked per hostname (`www.olx.pl`, `api.chat.olx.pl`, `auth.olx.pl`), isolating image CDN hosts (`ireland.apollo.olxcdn.com`, `img.olx.pl`) from marketplace APIs. By default, `OLX_MIN_REQUEST_INTERVAL_MS=0` preserves `maxSockets: 4` HTTP/2 concurrency under a rolling 60s `OLX_MAX_REQUESTS_PER_MINUTE=60` per-host cap (`0` disables). Setting `OLX_MIN_REQUEST_INTERVAL_MS > 0` enables serialized per-host pacing with `0–150 ms` jitter. Waiting callers re-check the WAF breaker before dispatch so parallel calls fast-fail cleanly without hitting upstream.
- **Adaptive WAF cooldown & isolation:** Upstream WAF challenges (`cloudfront`, `akamai`, `cloudflare`, `captcha`, `html_403_challenge`, `html_429_challenge`, `html_on_json_endpoint`) respect clamped `Retry-After` headers (`5s–600s`) or escalate along `30s -> 120s -> 300s` (capped by `OLX_WAF_COOLDOWN_MS`, default `300000`), while isolating `OlxGeoBlockError` (`olx.in` / `olx.co.id`), direct offer `/api/v1/offers/{id}` fallbacks (`directOfferBlockedUntil`), and image CDN challenges from tripping the domain API breaker. `OLX_WAF_BLOCKED` errors carry redacted non-secret metadata (`source`, `marker`, `retryAfterSource`, `upstreamRetryAfter`, `strikeCount`, `usedAuthToken`), `check_health` exposes `wafStatus` + `rateLimit`, and clean responses (or `check_health({ probe_network: true })`) clear the cooldown automatically.
- **Partial WAF recovery across batches, details & images:** Mid-batch WAF trips (`queries[]`, including multi-domain × multi-query isolation), mid-enrichment trips (`include_details: true`), and mid-download image CDN trips (`include_images: true` in `search_listings` and `get_listing_details`) preserve already-collected results with `partial: true`, `completedQueries`, `failedQuery`, `skippedQueries`, `wafError`, and `queryBreakdown` instead of discarding completed work.

---

## 📡 Standalone 24/7 Homelab Deal Scanner (`examples/deal-scanner.mjs`)

```bash
# Build the project
npm run build

# Single scan cycle (smoke test)
npm run demo:scanner

# Continuous 24/7 deal monitoring
node examples/deal-scanner.mjs \
  --domain "olx.pl" \
  --query "thinkpad" \
  --max-price 1500 \
  --location "Warszawa" \
  --interval 60
```

---

## 🔐 Conversational OAuth 2.0 PKCE Flow

### Practical Login Options (`/d/callback/` Auto-Redirect)

Because OLX's `/d/callback/` SPA immediately auto-redirects to `/`, `login_start` provides two ways to complete login via `login_complete`:

- **Option 1 (Recommended — Token/Cookie Import):** Log in normally on OLX, open **DevTools → Application → Cookies**, copy `access_token` (and `refresh_token` if present) — or pass a Cookie string, JSON token bundle, or `Bearer <jwt>` — and call `login_complete`.
- **Option 2 (PKCE Callback URL):** Capture `/d/callback/?code=...&state=...` and pass it as `redirect_url_or_code`:
  - **Firefox:** Right after the redirect to `/`, click the address bar and press `Ctrl+Z` (Windows/Linux) or `Command+Z` (macOS) to reliably restore the fleeting `/d/callback/?code=...` URL.
  - **Chrome / Chromium:** Undo (`Ctrl+Z` / `Command+Z`) does not restore the URL after redirect — copy it quickly mid-redirect, capture it in **DevTools → Network** (with **Preserve log** enabled), or fall back to **Option 1**.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Agent as AI Agent / MCP Client
    participant MCP as olx-mcp-light
    participant OAuth as OLX Auth0 / Cognito

    User->>Agent: "Log into my OLX account"
    Agent->>MCP: login_start(domain: "olx.pl")
    MCP->>MCP: Generate 32-byte code_verifier & S256 code_challenge
    MCP->>MCP: Save pending PKCE session in ~/.olx/auth.json (TTL: 15 min)
    MCP-->>Agent: Return authorizationUrl + instructions
    Agent-->>User: "Open this link in your browser and paste the final callback URL"
    User->>OAuth: Signs in naturally in browser (auth.olx.pl or login.olx.kz)
    OAuth-->>User: Redirects to https://www.olx.pl/d/callback/?code=XYZ&state=...
    User->>Agent: Pastes redirect URL
    Agent->>MCP: login_complete(redirect_url_or_code: "https://...")
    MCP->>OAuth: POST /oauth/token or /oauth2/token (code + code_verifier)
    OAuth-->>MCP: Returns { access_token, refresh_token, expires_in }
    MCP->>MCP: Atomically save tokens to ~/.olx/auth.json (0600 permissions)
    MCP-->>Agent: { authenticated: true, expiresAt: "..." }
```

### Automatic Background Token Refresh & 24/7 Homelab Session Resilience
- **Proactive 60s Buffer & Single-Flight Mutex**: `AuthManager.getValidAccessToken()` refreshes tokens automatically before they expire, sharing a single in-flight promise (`inFlightRefreshes`) with generation-guarded locks (`credentialGenerations` + `credentialLocks`).
- **Reactive 401 Recovery**: `AuthManager.withAuth()` catches unexpected `HTTP 401` responses, forces a token refresh, and transparently retries the request once.
- **Zero-File Headless Env Bootstrap**: Set `OLX_REFRESH_TOKEN` (and optional `OLX_ACCESS_TOKEN`, `OLX_AUTH_DOMAIN`) for Linux/Docker daemons; refresh-token rotation stays in memory without writing disk files.
- **Live `auth.json` `mtime` Hot-Reload**: Automatically detects external updates to `~/.olx/auth.json` (e.g., from a sidecar or sync script) without restarting long-lived MCP processes.
- **Pluggable External Refresh & Cooldown Breaker**: Set `OLX_AUTH_REFRESH_CMD` (`execFile`, `shell: false`) as a fallback strictly when `refresh_token` is missing or rejected (`invalid_grant` / `400` / `401`), guarded by a persisted 30-min cooldown (`OLX_AUTH_REFRESH_COOLDOWN_MS`, cleared on `login_complete`).
- **SSRF-Safe Webhook Alerts & Optional Keep-Alive**: Set `OLX_ALERT_WEBHOOK_URL` (`https://` or loopback `http://`, 6h rate limit, DNS IP & `redirect: 'manual'` checks) for `expiry_warning`, `session_revoked`, `refresh_failed`, and `refresh_recovered` events, and optionally enable `OLX_KEEPALIVE_INTERVAL_MS` (`>= 900000` ms) to proactively keep rolling refresh tokens alive.

---

## 📊 Context Window & Token Consumption Analysis

MCP tools consume LLM context tokens in two distinct phases:
1. **Base System Prompt Overhead** (incurred on *every turn* as tool schemas are sent to the LLM).
2. **Tool Execution Payload** (incurred only when a tool is executed and returns data).

### 1. Base Tool Schema Overhead (Per-Turn Context Cost)

How tool definitions impact your context window depends heavily on your **MCP host architecture**:

#### ⚡ Lazy Loading vs. Eager Full-Schema Injection

* **Lazy Clients (e.g. Antigravity, Gemini CLI)**: Modern agentic environments use deferred/lazy tool loading. Instead of dumping full JSON schemas into every prompt, they only place lightweight tool name stubs into the active prompt context (~3–8 tokens per tool). Full schemas are kept on disk and loaded on-demand.  
  👉 In Antigravity, all 15 `olx` tools consume **86 tokens total** across the entire server!
* **Eager Clients (e.g. Claude Desktop, Cursor)**: Standard MCP hosts serialize the entire JSON schema (descriptions, types, enums, parameter constraints) into the LLM system prompt on every single turn.

#### Empirical Schema Comparison (Measured via BPE `o200k_base` Tokenizer):

| Server / Mode | Tools Registered | Schema Size (Chars) | Eager Mode Tokens (Claude / Cursor) | Lazy Mode Tokens (Antigravity) | Trade-Off Rationale |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `l-margiela/olx-mcp` | 2 tools | 1,468 chars | **~394 tokens** | **~12 tokens** | Only basic search & ad details; no filters, auth, or chat |
| `Harsh-2002/OLX-MCP` | 4 tools | 2,894 chars | **~816 tokens** | **~24 tokens** | Basic search, details, image URLs & location query |
| **`olx-mcp-light`** (`OLX_TOOL_MODE=basic`) | **2 tools** | **2,535 chars** | **~614 tokens** | **~15 tokens** | **Exposes only `search_listings_basic` & `get_listing_details` for minimal context footprint** |
| **`olx-mcp-light`** (`full` mode, default) | **15 tools** | **14,693 chars** | **~3,720 tokens** | **86 tokens** | **All 15 tools: OAuth 2.0 PKCE, 23 search filters, watchlist CRUD, direct messaging & health diagnostics** |

> ⚖️ **Full Mode vs. Basic Mode (`OLX_TOOL_MODE=basic`)**:  
> In default `full` mode, `olx-mcp-light` uses ~3,720 base tokens in eager clients (or only 86 tokens in lazy clients) to expose all 15 tools. If you use Claude Desktop or Cursor, only need basic searching, and want the lowest possible per-turn system prompt cost, set `OLX_TOOL_MODE=basic` in your MCP `env` block to drop base overhead down to **~614 tokens**.

<details>
<summary>Exact Breakdown by Tool (15 tools: Eager Full Schema vs. Lazy Prompt Stub)</summary>

| Tool Name | Eager Schema (Compact JSON) | Eager Tokens (`o200k_base`) | Lazy Stub Tokens (Antigravity UI) | What it Describes |
| :--- | :---: | :---: | :---: | :--- |
| `search_listings` | 4,320 chars | **1,065 tokens** | 6 tokens | 23 rich parameters (multi-query batching, multi-domain fan-out, currency conversion, anti-spam, keyword filters, sort enums) |
| `search_listings_basic` | 1,650 chars | **410 tokens** | 8 tokens | Token-efficient basic search (query, queries, domain, min/max price, currency, keyword filters, category, offset, location, sort, limit) |
| `get_listing_details` | 1,131 chars | **263 tokens** | 7 tokens | Numeric ID / URL routing, gallery limits & multimodal image options |
| `check_health` | 650 chars | **170 tokens** | 6 tokens | System operational diagnostics (version, uptime, memory, proxy, auth state, network probe) |
| `read_thread` | 847 chars | **218 tokens** | 5 tokens | Chat pagination & chronological message extraction (Partner numeric ID or U2U UUID) |
| `get_seller_listings` | 832 chars | **213 tokens** | 7 tokens | User ID extraction & pagination |
| `login_complete` | 770 chars | **199 tokens** | 6 tokens | PKCE callback exchange OR direct `access_token` / `refresh_token` / cookie import |
| `list_messages` | 725 chars | **189 tokens** | 5 tokens | Conversation thread list & unread counters |
| `list_favorites` | 708 chars | **188 tokens** | 6 tokens | User watchlist listing & pagination |
| `send_message` | 673 chars | **178 tokens** | 5 tokens | Direct chat send via existing `thread_id` (Partner or U2U UUID) or `listing_id` + `idempotency_key` |
| `remove_favorite` | 634 chars | **163 tokens** | 6 tokens | Watchlist item removal |
| `add_favorite` | 621 chars | **163 tokens** | 5 tokens | Watchlist item addition |
| `login_start` | 545 chars | **145 tokens** | 5 tokens | S256 PKCE code_challenge & authorization URL creation |
| `get_auth_status` | 524 chars | **134 tokens** | 6 tokens | Session validity & expiration status |
| `logout` | 469 chars | **124 tokens** | 3 tokens | Session deletion across target or all domains |
| **Total (15 Tools)** | **14,693 chars** | **~3,720 tokens** | **86 tokens** | Full Model Context Protocol schema payload *(legacy baseline pre-token-import/U2U extensions)* |

</details>

---

### 2. Tool Execution Output Tokens (Payload Cost)

When an AI assistant executes an OLX tool, the response payload is returned into the conversation context:

| Tool Execution | Typical Size | Estimated Tokens | Notes |
| :--- | :---: | :---: | :--- |
| **`search_listings_basic`** (`limit: 10`, default) | **~2.9 KB** | **~780 tokens** | **~78 tokens/listing (`id`, `title`, `price`, `amount`, `currency`, `location`, `createdAt`, `url`) — >90% token savings!** |
| `search_listings_basic` (`limit: 20`) | ~5.8 KB | **~1,550 tokens** | Compact 20-listing summary (~84% smaller than full `search_listings`) |
| `search_listings` (`limit: 20`, default) | ~35.5 KB | **~9,500 tokens** | ~475 tokens per listing with full seller profile, location coordinates, badges & delivery |
| `search_listings` (`limit: 10`) | ~17.4 KB | **~4,700 tokens** | Rich metadata for 10 listings |
| `get_listing_details` | ~4.0 KB | **~1,000–1,100 tokens** | Sanitized plain-text description (`stripHtml`) + structured parameters |
| `list_favorites` (`limit: 10`) | ~7.5 KB | **~2,000 tokens** | Watchlist items with current price and availability |
| `list_messages` (`limit: 10`) | ~4.5 KB | **~1,200 tokens** | Active chat threads with interlocutor details & unread counts |
| `read_thread` (20 messages) | ~3.8 KB | **~1,000 tokens** | Clean message text & chronological timestamps |
| `include_images: true` | Base64 blocks | **~1,000–1,600 vision tokens** | Per image (standard Claude/Gemini vision tile rate); opt-in only |

### 💡 Context Window Optimization Tips

1. **Prefer `search_listings_basic` for routine searches**: It returns a streamlined summary consuming only **~780 tokens** for 10 results instead of ~9,500 tokens in `search_listings` (saving over **8,700 tokens** per search call!).
2. **Use `OLX_TOOL_MODE=basic` if you don't need account/advanced tools**: Setting `"OLX_TOOL_MODE": "basic"` in your client `env` registers only `search_listings_basic` and `get_listing_details`, cutting eager per-turn schema overhead from ~3,720 tokens to **~614 tokens** (or down to **~15 tokens** in lazy clients like Antigravity).
3. **Keep `include_details` and `include_images` opt-in**: Only request deep details or base64 vision images for offers you want to inspect closely.

---

## 🚀 Quick Start & Installation

### 🏪 Official MCP Registry / IDE Store (Recommended)

`olx-mcp-light` is published on the **Official MCP Registry** as **`io.github.Eithoo/olx-mcp-light`** (**`OLX MCP Light`**) with verified `npm` (`olx-mcp-light`) and Docker (`ghcr.io/eithoo/olx-mcp-light`) packages.

- In MCP Registry-backed stores (such as **VS Code / GitHub Copilot** and compatible MCP galleries), search for **`OLX MCP Light`** or **`io.github.Eithoo/olx-mcp-light`** for one-click installation over `npm` or `ghcr.io`.
- **AI Agent automated setup:** Tell your assistant *"Read https://github.com/Eithoo/olx-mcp-light/blob/main/docs/installation.md and set up `olx-mcp-light` for my machine."*

<details>
<summary><strong>Install via <code>npx</code> (Antigravity, Cursor, Windsurf, VS Code, Claude Desktop, Claude Code)</strong></summary>

Requires **[Node.js](https://nodejs.org/) version 24 or higher** (`node -v`).

- **Antigravity:** Open **Additional Options (`...`) → MCP Servers**, or edit `~/.gemini/config/mcp_config.json`.
- **Cursor / Windsurf / VS Code / Claude Desktop:** Add the block below to `~/.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json`, `.vscode/mcp.json`, or `claude_desktop_config.json` (`%APPDATA%\Claude\claude_desktop_config.json` on Windows, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `~/.config/Claude/claude_desktop_config.json` on Linux).

```json
{
  "mcpServers": {
    "olx-mcp-light": {
      "command": "npx",
      "args": ["-y", "olx-mcp-light"]
    }
  }
}
```

- **Minimal 2-tool zero-auth profile (~614 tokens):** pass `"args": ["-y", "olx-mcp-light", "--tool-mode", "basic"]` (or `"env": { "OLX_TOOL_MODE": "basic" }`).
- **Claude Code CLI:** `claude mcp add olx-mcp-light -- npx -y olx-mcp-light`
- **Verify connectivity:** `npx -y olx-mcp-light --check-health --probe-network`

</details>

<details>
<summary><strong>Pre-built Docker image (<code>ghcr.io</code>)</strong></summary>

Pull and run the pre-built multi-stage `node:24-alpine` image (~53 MB pull) directly from GitHub Container Registry. Create `~/.olx` beforehand (`mkdir -p ~/.olx`) so Docker does not create it as `root` on Linux (if `id -u` is not `1000`, pass `--user "$(id -u):$(id -g)"`):

```bash
mkdir -p ~/.olx
docker run -i --rm -v ~/.olx:/home/node/.olx ghcr.io/eithoo/olx-mcp-light:latest
```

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
      ]
    }
  }
}
```

</details>

<details>
<summary><strong>Programmatic Multi-MCP Composition (<code>npm</code> library)</strong></summary>

Install as an ESM library (`Node.js >=24.0.0`) to mount OLX tools alongside other marketplace MCPs (e.g. `allegro-lokalnie-mcp`) onto a single `McpServer`:

```bash
npm install olx-mcp-light
```

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createOlxMcpServer } from 'olx-mcp-light';

const server = new McpServer({ name: 'marketplace-hub', version: '1.0.0' });
const olx = createOlxMcpServer({ server, toolPrefix: 'olx_', toolMode: 'full' });

// Clean up keep-alive timers and HTTP sockets on shutdown:
// olx.destroy();
```

*(For cloning and building from source, see [docs/installation.md](docs/installation.md).)*

</details>

### 🎯 Test Your Setup!

Once connected, verify your setup by asking your AI assistant:

- *"Find me used Lenovo ThinkPads under 1500 PLN in Warsaw on OLX."*
- *"Search for graphics cards in Poland and Romania with max price 400 PLN and show their photos."*
- *"Log into my OLX account so I can manage my watchlist."*
- *"Check my OLX inbox for new buyer messages."*

---

## 💻 Command-Line Interface (CLI)

`olx-mcp-light` includes a built-in CLI for diagnostics, version checks, and runtime mode selection:

```bash
# Display help synopsis and available options
npx -y olx-mcp-light --help

# Display server version
npx -y olx-mcp-light --version

# Run system health diagnostics (process memory, uptime, proxy, auth status)
npx -y olx-mcp-light --check-health

# Run health diagnostics with live 3-second upstream network probe
npx -y olx-mcp-light --check-health --probe-network --domain olx.pl

# Launch server in basic tool mode (~614 tokens schema overhead)
npx -y olx-mcp-light --tool-mode basic

# Launch server with verbose debug logging to stderr
npx -y olx-mcp-light --debug
```

### CLI Flags Reference:
| Flag | Short | Description |
| :--- | :---: | :--- |
| `--help` | `-h` | Display usage synopsis, available options, environment variables, and tool catalogs. |
| `--version` | `-v` | Display server version and exit. |
| `--check-health` | | Run operational health check, print formatted `camelCase` JSON to `stdout`, and exit `0` (or `1` if degraded). |
| `--tool-mode <basic\|full>` | | Configure tool registration profile (`basic` exposes 2 tools; `full` exposes all 15 tools). |
| `--debug` | | Enable verbose debug logging written strictly to `stderr`. |
| `--domain <domain>` | | Specify target marketplace domain for network probe (default: `olx.pl`). |
| `--probe-network` | | Enable live upstream reachability ping with `--check-health` (bounded to 3s). |

---

## ⚙️ Environment Variables

| Variable | Default | Description |
| :--- | :---: | :--- |
| `OLX_TOOL_MODE` | `full` | Tool registration profile (`full` exposes all 15 tools; `basic` or `lite` exposes only `search_listings_basic` and `get_listing_details` for a ~614-token base schema overhead in eager clients or ~15 tokens in lazy clients). |
| `OLX_REFRESH_TOKEN` | *(unset)* | Pre-authenticated OAuth `refresh_token` for zero-file headless Linux/Docker daemons (takes precedence over `auth.json` for `OLX_AUTH_DOMAIN`). |
| `OLX_ACCESS_TOKEN` | *(unset)* | Optional pre-authenticated OAuth `access_token` used alongside or independently of `OLX_REFRESH_TOKEN` for headless env bootstrap. |
| `OLX_AUTH_DOMAIN` | `olx.pl` | Target OLX domain or country alias for `OLX_REFRESH_TOKEN` / `OLX_ACCESS_TOKEN`. |
| `OLX_AUTH_PATH` | `~/.olx/auth.json` | Path to the JSON file storing OAuth tokens, pending PKCE sessions, and auto-refresh cooldown state. |
| `OLX_AUTH_REFRESH_CMD` | *(unset)* | Optional executable path or JSON argv array executed via `execFile` (`shell: false`) when `refresh_token` is missing or rejected (`invalid_grant`/`400`/`401`). |
| `OLX_AUTH_REFRESH_TIMEOUT_MS` | `30000` | Timeout in milliseconds for `OLX_AUTH_REFRESH_CMD` (clamped `[1000, 2147483647]`). |
| `OLX_AUTH_REFRESH_COOLDOWN_MS` | `1800000` | Persisted cooldown duration in ms after an external refresh failure (`0` disables; positive values clamped `[1000, 2147483647]`). |
| `OLX_ALERT_WEBHOOK_URL` | *(unset)* | Optional `https://` (or loopback `http://`) webhook URL for non-secret, 6h rate-limited session lifecycle alerts. |
| `OLX_EXPIRY_ALERT_HOURS` | `48` | Hours before non-refreshable `access_token` expiration to emit an `expiry_warning` webhook alert. |
| `OLX_KEEPALIVE_INTERVAL_MS` | *(unset)* | Optional proactive background refresh timer interval in ms (clamped `[900000, 2147483647]`). |
| `OLX_PROXY_URL` | *(unset)* | Optional HTTP/HTTPS/SOCKS proxy URL passed to `got-scraping` (required when querying geo-fenced `olx.in` / `olx.co.id` from outside Asia). |
| `OLX_EXCHANGE_RATES_JSON` | *(unset)* | Optional JSON object overriding reference exchange rates per `1 PLN` (e.g. `'{"EUR":0.235,"RON":1.17}'`). |
| `OLX_LOG_LEVEL` | `info` | Logging verbosity (`debug`, `info`, `warn`, `error`, `silent`). Written strictly to `stderr`. |
| `OLX_HTTP_TIMEOUT_MS` | `15000` | Upstream HTTP request timeout in milliseconds (clamped `[1000-120000]` ms). |
| `OLX_MIN_REQUEST_INTERVAL_MS` | `0` | Minimum per-host pacing delay in ms (`0` preserves `maxSockets: 4` concurrency; `> 0` serializes per host with `0–150 ms` jitter). |
| `OLX_MAX_REQUESTS_PER_MINUTE` | `60` | Rolling 60s per-host request cap (`0` disables; defaults to `60` on live transport). |
| `OLX_WAF_COOLDOWN_MS` | `300000` | Max fallback WAF circuit-breaker cooldown cap in ms (adaptive ladder `30s -> 120s -> 300s`). |

---

## 🤝 Documentation & Ecosystem

- **Installation & Client Recipes**: See [docs/installation.md](docs/installation.md) for OS-specific client configs, Windows PowerShell tips, GitHub direct install, and troubleshooting.
- **Contributing**: See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) for local setup, coding guidelines (modern `const`/`let`, stdio hygiene), testing expectations, and the PR workflow.
- **Test Infrastructure (`32` test files / `903` tests):** See [docs/test-infrastructure.md](docs/test-infrastructure.md) for test tiers, architecture, and quality gates.
- **Security Policy**: See [docs/SECURITY.md](docs/SECURITY.md) for private vulnerability reporting and architectural privacy guarantees.
- **Companion Allegro Lokalnie Marketplace MCP**: [`allegro-lokalnie-mcp`](https://github.com/Eithoo/allegro-lokalnie-mcp)

---

## 📄 License

GNU General Public License v3.0 (GPL-3.0) — see [LICENSE](LICENSE) for details.

---

<sub>⚡ Vibe coded with Antigravity • Supervised by a technical human.</sub>
