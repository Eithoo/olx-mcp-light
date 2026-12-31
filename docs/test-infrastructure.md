# Test Infrastructure & Verification Architecture: olx-mcp-light

## 1. Overview & Objectives

This document establishes the testing infrastructure, tier taxonomy, execution protocols, and quality gates for `olx-mcp-light`, covering core reliability and production-readiness features:
- **P0.1**: Multi-Query Search Batching and `${domain}:${id}` Deduplication
- **P0.2**: Resilient HTTP Client Architecture (Connection Pooling & Exponential Backoff Retry with Jitter)
- **P1.1**: Post-Query Keyword Filtering (`exclude_terms`, `require_all_terms`, Diacritic & Case-Insensitive Matching)
- **P1.2**: Unified Output Currency Normalization (`convertedAmount`, `targetCurrency`, `isConverted`)

All tests in this suite are designed to be **100% deterministic, offline, and sub-second in execution speed** by utilizing pluggable transport requesters (`HttpRequester`), offline JSON fixture envelopes, and in-memory MCP protocol transports (`InMemoryTransport`). Live network smoke tests in `tests/integration/mcp-server.test.ts` are strictly opt-in behind `OLX_RUN_LIVE_TESTS=1`, so `npm test` (`npm.cmd test`) runs 100% offline by default.

---

## 2. Test Tier Taxonomy

The automated test suite is structured across four distinct verification tiers:

```
+-----------------------------------------------------------------------+
|  Tier 4: Cross-Feature End-to-End Integration (Multi-Tool Workflows)  |
+-----------------------------------------------------------------------+
|  Tier 3: Fault Injection, Network Resilience & Socket Pooling Checks  |
+-----------------------------------------------------------------------+
|  Tier 2: Boundary Conditions, Diacritic Folding & Corner Cases        |
+-----------------------------------------------------------------------+
|  Tier 1: Core Functional Happy Paths & Schema Validations             |
+-----------------------------------------------------------------------+
```

### Tier 1: Functional Happy Paths
- Multi-query batching: `search_listings` and `search_listings_basic` executing sub-requests across arrays of search queries (`queries: string[]`).
- `${domain}:${id}` deduplication: Cross-query duplicates stripped from final result sets.
- Connection pooling: `OlxHttpClientConfig` initializing `maxSockets: 4`, `maxFreeSockets: 2`, `keepAlive: true` persistent agents on non-proxy requests.
- Exponential backoff retry: Automatic retries on transient HTTP status codes (`408, 429, 500, 502, 503, 504`) and socket error codes (`ECONNRESET, ETIMEDOUT, EAI_AGAIN, ENOTFOUND`).
- Keyword filtering: `exclude_terms` discarding items with blocked words in title or description; `require_all_terms` retaining only offers with all required terms in title.
- Currency normalization: When `currency` is requested, `convertedAmount`, `targetCurrency`, and `isConverted` populated on `NormalizedPrice` and `BasicListingSummary`.

### Tier 2: Boundary Conditions & Edge Cases
- Multi-query limits: Boundary at 1 query, maximum 10 queries (`max(10)`), rejection when exceeding 10 queries.
- Special characters & whitespace in search queries: URL encoding, hyphens, plus signs, brackets.
- Case-insensitivity: Keyword filtering matches uppercase, lowercase, mixed case terms identically.
- Diacritic insensitivity & transliteration: Polish diacritics (`ą, ć, ę, ł, ń, ó, ś, ź, ż`), Romanian comma-below / cedilla (`ă, â, î, ș/ş, ț/ţ`), Portuguese accents (`ã, á, ç, é, ô`), and Cyrillic variants.
- Missing / null fields: Filtering resilience when listing descriptions are null, undefined, or empty strings.
- Currency edge values: Free offers (`amount: null`, `free: true`), barter offers (`exchange: true`), zero price (`0 PLN`), and large amounts (`> 1,000,000 PLN`) with floor/ceiling rounding (`Math.floor` for `min_price`, `Math.ceil` for `max_price` and converted display amounts).

### Tier 3: Fault Injection & Resilience
- Network drop simulation: Mocking socket disconnects (`ECONNRESET`, `ETIMEDOUT`) and validating retry count, delay progression, and final error propagation.
- HTTP server errors: Mocking 502/503/504 upstream gateway drops and validating recovery when a retry succeeds.
- Non-retryable status codes: 400 Bad Request, 401 Unauthorized, 403 Forbidden, 404 Not Found fail fast on first attempt without wasteful retry delays.
- Idempotency guard: Non-GET verbs (`POST`, `PUT`, `DELETE`) default to zero retries to prevent duplicate mutations.
- Proxy isolation: Pooled agents are bypassed when `proxyUrl` is configured, preventing conflicts with `got-scraping` proxy tunneling agents.

### Tier 4: Cross-Feature End-to-End Integration
- Multi-query search combined with keyword exclusion and required terms.
- Multi-query search combined with cross-currency conversion and deduplication.
- Parity between `search_listings` (full model) and `search_listings_basic` (compact token-efficient model).
- Full MCP in-memory client execution via `InMemoryTransport.createLinkedPair()`.

---

## 3. Test Framework & Tooling

| Component | Technology | Version | Purpose |
|-----------|------------|---------|---------|
| Test Runner | Vitest | ^5.1.2 | Native ESM unit and integration test runner |
| Assertion Library | Vitest (`expect`) | ^5.1.2 | BDD assertion library with deep object matching |
| Mocking Utility | Vitest (`vi.fn()`, `vi.spyOn()`) | ^5.1.2 | Requester mocking and function call spying |
| Protocol Transport | `@modelcontextprotocol/sdk` | ^1.23.0 | MCP Client / Server in-memory communication |
| Schema Validation | Zod | ^4.6.7 | Input contract schema validation |
| Type Checking | TypeScript (`tsc`) | ^5.9.3 | Static verification of interfaces and types |

---

## 4. Test Directory Layout

The test suite encompasses **903 tests across 32 test files** organized into integration (`34` tests; `32` offline by default + `2` live smoke tests gated behind `OLX_RUN_LIVE_TESTS=1`) and unit (`869` tests across `31` unit test files) directories:

```
olx-mcp-light/
├── tests/
│   ├── integration/
│   │   └── mcp-server.test.ts                  <-- (34 tests) MCP Server tool discovery, stdio subprocess, WAF batch incident replay, probe recovery & opt-in live smoke tests (`OLX_RUN_LIVE_TESTS=1`)
│   └── unit/
│       ├── atlas-adapter.test.ts               <-- (51 tests) Atlas V1 European/Central Asian adapter tests
│       ├── atlas-waf-fallback.test.ts          <-- (24 tests) Atlas V1 CloudFront WAF multi-tier fallback & HTML parser tests
│       ├── auth-manager.test.ts                <-- (21 tests) OAuth2 token storage, refresh mutex & 401 retry tests
│       ├── auth-token-import.test.ts           <-- (36 tests) Direct token/cookie/refresh_token import & concurrency tests
│       ├── batch-search-and-breakdown.test.ts  <-- (22 tests) per_query_limit, round-robin vs newest tie order, queryBreakdown, multi-domain WAF isolation & include_images partial recovery
│       ├── challenger-regressions.test.ts      <-- (3 tests) Retry-After control-char/secret redaction across WAF errors/health and OlxHttpClient.destroy() timer cancellation
│       ├── cli.test.ts                         <-- (37 tests) CLI entrypoint flags (--help, --version, --check-health)
│       ├── code-quality.test.ts                <-- (20 tests) Modern const/let AST policy, LruCache, Node 24 engine guards
│       ├── composability.test.ts               <-- (14 tests) Multi-platform McpServer composition, toolPrefix, TDomain generics & condition normalization
│       ├── concurrency-idempotency.test.ts     <-- (57 tests) Concurrent requests, refresh deduplication & idempotency
│       ├── defect-remediation.test.ts          <-- (26 tests) Regression tests for DEF-01 through DEF-14 fixes
│       ├── empirical-m2-stress.test.ts         <-- (18 tests) Multi-query bounds, pacing delay & deduplication stress
│       ├── empirical-m3-m4-stress.test.ts      <-- (13 tests) Keyword filtering, diacritics & cross-currency stress
│       ├── empirical-m6-challenger2-stress.test.ts <-- (22 tests) Sorting determinism, socket teardown & ID parsing
│       ├── empirical-m7-challenger1-stress.test.ts <-- (34 tests) Diagnostic health checks, network timeouts & memory
│       ├── empirical-m7-challenger2-stress.test.ts <-- (14 tests) CLI dispatcher, stdio purity & invalid flag handling
│       ├── features.test.ts                    <-- (77 tests) Favorites and messaging domain service tests
│       ├── filtered-counts-and-details-waf.test.ts <-- (33 tests) Filtered totalCount/upstreamTotalCount/totalCountScope, Atlas chunk-1 probe & partial includeDetails WAF recovery
│       ├── health-tools.test.ts                <-- (30 tests) check_health tool schema and execution unit tests
│       ├── http-client.test.ts                 <-- (48 tests) HTTP client pooling, persistent agents and attachment images
│       ├── http-client-stress.test.ts          <-- (21 tests) Retry with jitter, transient error recovery & proxy bypass
│       ├── keyword-filter-currency.test.ts     <-- (31 tests) exclude_terms, require_all_terms & FX normalization
│       ├── multi-query.test.ts                 <-- (31 tests) Multi-query batching (queries[]), pacing & deduplication
│       ├── multi-region-and-currency.test.ts   <-- (22 tests) Multi-region concurrent fan-out & currency conversion
│       ├── panamera.test.ts                    <-- (15 tests) Panamera South/Southeast Asian adapter tests
│       ├── pkce.test.ts                        <-- (14 tests) RFC 7636 PKCE crypto & callback parser unit tests
│       ├── production-readiness.test.ts        <-- (28 tests) Primary Tier 1-4 Production Readiness Suite
│       ├── release-manifest.test.ts            <-- (5 tests) Official MCP Registry server.json, package.json mcpName & Dockerfile OCI label parity
│       ├── security-hardening.test.ts          <-- (36 tests) SSRF, PKCE state, storage locks, proxy redaction & runtime checks
│       ├── session-resilience.test.ts          <-- (28 tests) Auth0 migration, env bootstrap, mtime reload, fallback, alerts & keep-alive
│       └── waf-pacing-and-health.test.ts       <-- (38 tests) WAF detection, redaction, per-host pacing/RPM, adaptive cooldown, AuthManager WAF propagation & check_health diagnostics
```

---

## 5. Execution Protocol

### Windows PowerShell Note
On Windows systems with a restricted PowerShell execution policy, `npm` may fail to load `npm.ps1`. Invoke scripts via `npm.cmd` (or `npx.cmd`) from the repository root:

```powershell
npm.cmd test
```

### Targeted Execution Commands
- **Run Full Test Suite (100% offline by default)**:
  ```bash
  npm test
  ```
- **Run Opt-In Live Smoke Tests against `olx.pl`**:
  ```bash
  OLX_RUN_LIVE_TESTS=1 npx vitest run tests/integration/mcp-server.test.ts
  ```
  *(In PowerShell: `$env:OLX_RUN_LIVE_TESTS='1'; npm.cmd test`)*
- **Run Production Readiness Suite Only**:
  ```bash
  npx vitest run tests/unit/production-readiness.test.ts
  ```
- **Run Static Type Checking**:
  ```bash
  npm run typecheck
  ```
- **Run Code Quality & Build Verification**:
  ```bash
  npm run build
  ```

---

## 6. Determinism & Isolation Strategy

1. **Zero External Network Dependencies**:
   - Production readiness tests never issue real network sockets.
   - All HTTP traffic is intercepted via `mockRequester: ReturnType<typeof vi.fn<HttpRequester>>` passed into `OlxHttpClient({ requester: mockRequester, baseRetryDelayMs: 0 })`.
2. **Zero Delay in Test Execution**:
   - `baseRetryDelayMs: 0` is set during test instantiation, eliminating sleep timeouts while verifying retry logic counters.
3. **Isolated Auth Storage**:
   - Tests using auth contexts create isolated temporary files in `os.tmpdir()` and remove them in `afterEach` hooks.
4. **State Cleanup**:
   - Each test block instantiates fresh adapters, mock requesters, and MCP client sessions to prevent test order coupling or state bleed.

---

## 7. Quality Gates & Verification Checklist

Before publishing milestone releases or submitting pull requests:
- [ ] `npm test` passes with 100% success rate across all 32 test files (903 tests total: 901 offline passed + 2 opt-in live skipped unless `OLX_RUN_LIVE_TESTS=1`).
- [ ] `npm run typecheck` passes with 0 TypeScript compiler diagnostics.
- [ ] `npm run build` compiles clean bundles (`dist/index.js`, `dist/index.d.ts`).
- [ ] All 4 test tiers (Happy Path, Boundaries, Faults, Integration) are verified.
- [ ] No regression introduced into existing baseline tests across all 32 test files.

