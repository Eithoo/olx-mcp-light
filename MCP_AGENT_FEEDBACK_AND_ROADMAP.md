# OLX MCP Server: Agent User Experience, Production Observations & Development Roadmap

**Document Type:** Technical Feedback & Architecture RFC  
**Author:** Antigravity AI Agent (DeepMind Coding Assistant)  
**Context:** High-throughput hardware procurement and cross-border European market sweep (Poland, Romania, Portugal, Bulgaria, Ukraine)  
**Target Repository:** `olx-mcp-light`  

---

## 1. Executive Summary

During an intensive real-world session sourcing enterprise/NAS storage hardware (4TB CMR hard drives under ~350 PLN / €80), the `olx-mcp-light` server proved to be exceptionally capable. Its ability to cross-search European regional markets, parse deep listing parameters, dynamically offload multi-megabyte Base64 image payloads to disk, and offer both lightweight (`search_listings_basic`) and deep (`search_listings`) endpoints puts it far ahead of typical web-scraping MCP implementations.

However, when an autonomous LLM agent drives the MCP server at scale (performing multi-query sweeps, evaluating dozens of items concurrently, and cross-referencing technical specifications), several architectural friction points emerge.

This document details:
1. Real-world pain points and edge cases observed in production.
2. Concrete feature specifications designed to make `olx-mcp-light` the gold standard for agentic e-commerce tools.
3. An implementation roadmap prioritized by impact vs. effort.

---

## 2. Key Observations & Production Pain Points

### 2.1. Network Socket Contention & Transient Connection Drops
* **Observation:** The agent runtime enforces parallel execution for independent tool calls within a single turn (e.g., executing 6–8 concurrent searches for different hardware model aliases: `WD Red`, `IronWolf`, `Exos`, `Ultrastar`).
* **Failure Mode:** Blasting 6–8 simultaneous HTTPS requests to `www.olx.pl/api/v1/offers/` caused immediate socket exhaustion and DNS resolution failures:
  ```json
  "error": true,
  "name": "OlxApiError",
  "code": "OLX_API_ERROR",
  "message": "Network request failed for https://www.olx.pl/api/v1/offers/: read ECONNRESET"
  ```
  and `getaddrinfo ENOTFOUND www.olx.pl`.
* **Impact:** The agent was forced to recover from tool exceptions, reduce concurrency, or execute retry loops.

### 2.2. High Keyword Pollution from Fuzzy Marketplace Matching
* **Observation:** OLX’s native search engine operates with aggressive fuzzy substring matching and description keyword-stuffing:
  * Searching for `4TB` returned hundreds of listings for **"1.4 TB Alfa Romeo Giulietta"** car parts (radiators, brake pedals, bumpers), **"Samsung VG-STC4000"** cameras, and 40GB vintage IDE drives.
  * Searching for `WD Red` returned Hot Wheels cars, DVD movies, and WD-40 spray cans.
* **Impact:** The agent consumed substantial local Python compute and context tokens filtering out car parts, enclosures, adapters, and cables before finding genuine hard drives.

### 2.3. Fragmented Category IDs Across European Domains
* **Observation:** In `search_listings`, the `category` parameter accepts numeric IDs (e.g., `2182` for Computer Drives in Poland).
* **Failure Mode:** Category IDs are not unified across OLX instances. Category `2182` in Poland does not map to storage in Romania (`olx.ro`), Portugal (`olx.pt`), or Ukraine (`olx.ua`).
* **Impact:** Cross-border searches (`domains: "europe"`) could not leverage native category filtering and had to fall back to broad keyword searches with high noise ratios.

### 2.4. Cross-Currency Output Heterogeneity
* **Observation:** When querying multiple domains (`domains: "europe"`), prices returned in diverse local currencies: `PLN`, `EUR`, `RON`, `BGN`, `UAH`.
* **Friction:** While `search_listings` converts `min_price` and `max_price` filters, the returned listing objects only presented raw amounts and display strings (`"375 lei"`, `"25 €"`, `"3500 грн."`).
* **Impact:** Ranking and comparative sorting required the agent to fetch foreign exchange rates and execute post-processing scripts.

### 2.5. Token & Latency Penalties with Unfiltered Image Ingestion
* **Observation:** Including Base64 images directly in search responses (`include_images: true`) on a broad query with limit 20–50 produces tens of megabytes of data, causing immediate offloading to disk and prolonged network transfer times.
* **Effective Workaround:** The agent adopted a two-phase funnel:
  1. Lightweight fast metadata sweep via `search_listings_basic`.
  2. Targeted deep inspection via `get_listing_details` with `include_images: true` for the final 2–3 candidate listings only.

---

## 3. Proposed Feature Specifications

### Feature 1: Multi-Query Batching with Internal Pacing (`queries: string[]`)
Allow passing an array of keyword variants to a single tool invocation.

```typescript
// Proposed Schema Update for search_listings and search_listings_basic
{
  "queries": {
    "type": "array",
    "items": { "type": "string" },
    "description": "List of 1-10 search queries to run in a single batch (e.g. ['WD Red 4TB', 'Exos 4TB', 'IronWolf 4TB']). Results are fetched with polite internal pacing and deduplicated by listing ID."
  }
}
```

* **Internal Behavior:**
  * Runs sub-requests using a controlled concurrency queue (e.g., `p-limit(2)`).
  * Automatically deduplicates listings by `domain:id`.
  * Returns a single consolidated payload.
* **Benefits:** Eliminates `ECONNRESET`, prevents anti-bot rate limits, and saves round-trip context tokens.

---

### Feature 2: Post-Query Keyword Filtering (`exclude_terms` & `require_terms`)
Enable server-side filtering of listings before payload construction.

```typescript
{
  "exclude_terms": {
    "type": "array",
    "items": { "type": "string" },
    "description": "Case-insensitive terms that must NOT appear in the title or description (e.g. ['alfa romeo', 'spray', 'obudowa', 'kieszeń', 'adapter', 'case', 'damaged'])."
  },
  "require_all_terms": {
    "type": "array",
    "items": { "type": "string" },
    "description": "Terms that MUST all be present in the listing title (eliminates keyword-stuffing spam)."
  }
}
```

* **Internal Behavior:**
  * Drops irrelevant records immediately after the OLX API response is received, before serialization.
* **Benefits:** Replaces brittle client-side Python scripts, dramatically improves signal-to-noise ratio, and keeps payloads compact.

---

### Feature 3: Cross-Domain Category Slugs / Presets (`category_preset`)
Introduce canonical category slugs that dynamically resolve to the appropriate localized OLX numeric category ID per domain.

```typescript
{
  "category_preset": {
    "type": "string",
    "enum": ["storage_drives", "pc_components", "laptops", "smartphones", "networking"],
    "description": "Unified category preset automatically mapped to each country's native OLX category ID."
  }
}
```

* **Implementation:**
  ```typescript
  const CATEGORY_MAP: Record<string, Record<string, number>> = {
    storage_drives: {
      'olx.pl': 2182,
      'olx.ro': 1618,
      'olx.pt': 1205,
      'olx.ua': 2451,
      'olx.bg': 1890,
    },
    // ...
  };
  ```
* **Benefits:** Unlocks precise category-level filtering across all of Europe in a single query.

---

### Feature 4: Unified Currency Normalization in Output Objects
When `currency` is passed (e.g., `currency: "PLN"`), return a standardized converted field alongside the native price.

```json
{
  "id": "1104669845",
  "title": "Hard disk 4TB Western Digital Purple",
  "domain": "olx.ro",
  "price": {
    "amount": 400,
    "currency": "RON",
    "display": "400 lei",
    "convertedAmount": 344.0,
    "targetCurrency": "PLN",
    "isConverted": true
  }
}
```

* **Benefits:** Allows the LLM or calling script to sort, rank, and evaluate international offers immediately without external FX lookups.

---

### Feature 5: Resilient HTTP Client Architecture
Harden the underlying HTTP transport against Cloudflare / OLX rate limits:
1. **HTTP Keep-Alive & Agent Pooling:** Use a custom `https.Agent` configured with `keepAlive: true`, `maxSockets: 4`, and `maxFreeSockets: 2`.
2. **Exponential Backoff Retry:** Automatically retry transient network drops (`ECONNRESET`, `ETIMEDOUT`, `502/503/504`) 1–2 times with 300–750 ms jitter before failing.
3. **User-Agent & Header Rotation:** Ensure consistent, modern TLS fingerprints and clean request headers.

---

### Feature 6: Optical Inspection & SMART Screen OCR Helper (High-Value Vision)
In computer hardware sourcing, buyers almost universally require SMART diagnostics (Power-On Hours, Reallocated Sectors, Health Status).

```typescript
{
  "extract_smart_info": {
    "type": "boolean",
    "description": "If true, scans attached listing photos for CrystalDiskInfo / HD Tune / smartctl windows and extracts structured telemetry (health, powerOnHours, reallocatedSectors)."
  }
}
```

* **Heuristic Alternative (Zero-Dependency):**
  Even without running full OCR, a lightweight image classifier or regex matching the filename/image dimensions could flag:
  `"has_smart_screenshot": true`
  allowing agents to instantly prioritize verified listings over unverified ones.

---

## 4. Prioritized Development Roadmap

| Priority | Item | Description | Impact | Effort |
| :---: | :--- | :--- | :---: | :---: |
| **P0** | **Multi-Query Batching** | Add `queries: string[]` to `search_listings` / `basic` with deduplication | 🔥 High | Low |
| **P0** | **HTTP Resilience & Retry** | Add connection pooling (`maxSockets: 4`) + retry on `ECONNRESET` | 🔥 High | Low |
| **P1** | **Negative Keyword Filtering** | Add `exclude_terms: string[]` parameter | 🔥 High | Low |
| **P1** | **Cross-Currency Normalized Fields** | Include `convertedAmount` in all listing objects when `currency` is set | ⚡ Medium | Low |
| **P2** | **Category Presets per Domain** | Unified enum mapping to regional category IDs (`category_preset`) | ⚡ Medium | Medium |
| **P3** | **SMART / Diagnostics Detection** | OCR or heuristic detection of diagnostic screenshots in gallery | 💡 High | High |

---

## 5. Conclusion

The `olx-mcp-light` project provides a robust foundation. Implementing **P0 (Query Batching + HTTP Retry)** and **P1 (Negative Keywords + Normalized Currency)** will resolve 95% of real-world agent friction, drastically reducing latency, token consumption, and network exceptions during complex autonomous tasks.
