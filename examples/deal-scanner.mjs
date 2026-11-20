/**
 * @fileoverview Standalone 24/7 Homelab Deal Scanner Demo for `olx-mcp-light`.
 *
 * Polls OLX marketplaces over multiplexed HTTP/2 without any headless browser,
 * maintaining a bounded in-memory deduplication set to alert only on brand-new organic deals.
 *
 * Usage:
 *   npm run build
 *   node examples/deal-scanner.mjs --query "thinkpad" --max-price 1500 --location "Warszawa" --once
 */

import {
  AdapterRegistry,
  DEFAULT_DOMAIN,
  LruCache,
  OlxHttpClient,
  resolveSingleDomain,
} from '../dist/index.js';

/**
 * Parses CLI flags passed to `deal-scanner.mjs`.
 */
function parseCliArgs(argv) {
  const options = {
    domain: DEFAULT_DOMAIN,
    query: 'thinkpad',
    maxPrice: undefined,
    minPrice: undefined,
    location: undefined,
    category: undefined,
    intervalSeconds: 60,
    once: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--domain' && next) {
      options.domain = next;
      i++;
    } else if (arg === '--query' && next) {
      options.query = next;
      i++;
    } else if (arg === '--max-price' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.maxPrice = parsed;
      } else {
        console.warn(`[olx-deal-scanner] Ignoring invalid --max-price value "${next}"`);
      }
      i++;
    } else if (arg === '--min-price' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed >= 0) {
        options.minPrice = parsed;
      } else {
        console.warn(`[olx-deal-scanner] Ignoring invalid --min-price value "${next}"`);
      }
      i++;
    } else if (arg === '--location' && next) {
      options.location = next;
      i++;
    } else if (arg === '--category' && next) {
      options.category = next;
      i++;
    } else if (arg === '--interval' && next) {
      const parsed = Number(next);
      if (Number.isFinite(parsed) && parsed > 0) {
        options.intervalSeconds = Math.max(10, parsed);
      } else {
        console.warn(
          `[olx-deal-scanner] Ignoring invalid --interval value "${next}"; using ${options.intervalSeconds}s`
        );
      }
      i++;
    } else if (arg === '--once') {
      options.once = true;
    }
  }

  return options;
}

/**
 * Executes the deal scanner loop.
 */
async function runScanner() {
  const options = parseCliArgs(process.argv.slice(2));
  const resolvedDomain = resolveSingleDomain(options.domain);
  const httpClient = new OlxHttpClient();
  const registry = new AdapterRegistry(httpClient);
  const adapter = registry.getAdapter(resolvedDomain);
  const seenIds = new LruCache(5000);

  let stopping = false;
  let activeSleepTimer;
  let resolvePendingSleep;

  const requestShutdown = (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`[olx-deal-scanner] Received ${signal}; shutting down cleanly...`);
    if (activeSleepTimer) {
      clearTimeout(activeSleepTimer);
      activeSleepTimer = undefined;
    }
    if (resolvePendingSleep) {
      resolvePendingSleep();
      resolvePendingSleep = undefined;
    }
  };

  process.on('SIGINT', () => requestShutdown('SIGINT'));
  process.on('SIGTERM', () => requestShutdown('SIGTERM'));

  console.log(
    `[olx-deal-scanner] Watching ${resolvedDomain} for "${options.query}"` +
      (options.maxPrice !== undefined ? ` <= ${options.maxPrice}` : '') +
      (options.location ? ` in ${options.location}` : '')
  );

  try {
    let cycle = 0;
    while (!stopping) {
      cycle++;
      try {
        const startTime = performance.now();
        const result = await adapter.searchListings({
          domain: resolvedDomain,
          query: options.query,
          minPrice: options.minPrice,
          maxPrice: options.maxPrice,
          cityId: options.location,
          categoryId: options.category,
          sortBy: 'newest',
          excludePromoted: true,
          titleOnly: true,
          limit: 15,
        });
        const latencyMs = Math.round(performance.now() - startTime);
        const heapMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1);

        const newDeals = result.listings.filter((item) => {
          if (seenIds.has(item.id)) {
            return false;
          }
          seenIds.set(item.id, true);
          return true;
        });

        console.log(
          `[Cycle #${cycle}] ${result.returnedCount} organic matches in ${latencyMs}ms (Heap: ${heapMb} MB) | ${newDeals.length} new` +
            (result.resolvedCityId ? ` | cityId=${result.resolvedCityId}` : '') +
            (result.resolvedCategoryId ? ` | categoryId=${result.resolvedCategoryId}` : '')
        );

        for (const deal of newDeals.slice(0, 5)) {
          console.log(
            `  -> [${deal.price.display}] ${deal.title} (${deal.location.fullLocation})\n     ${deal.url}`
          );
        }
      } catch (error) {
        console.error(
          `[Cycle #${cycle}] Error polling ${resolvedDomain}:`,
          error instanceof Error ? error.message : String(error)
        );
        if (options.once) {
          throw error;
        }
      }

      if (options.once || stopping) {
        break;
      }

      await new Promise((resolve) => {
        resolvePendingSleep = resolve;
        activeSleepTimer = setTimeout(() => {
          activeSleepTimer = undefined;
          resolvePendingSleep = undefined;
          resolve();
        }, options.intervalSeconds * 1000);
      });
    }
  } finally {
    httpClient.destroy();
  }
}

runScanner().catch((error) => {
  console.error('[olx-deal-scanner] Fatal error:', error);
  process.exit(1);
});
