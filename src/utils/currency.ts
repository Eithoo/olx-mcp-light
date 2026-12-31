/**
 * @fileoverview Multi-currency price conversion utilities for `olx-mcp-light`.
 *
 * Enables filtering and comparing listings across all 9 national OLX marketplaces
 * using any supported user currency (e.g. `"max 400 PLN"` across Poland, Portugal,
 * Romania, Bulgaria, Ukraine, Kazakhstan, Uzbekistan, India, and Indonesia).
 *
 * Conversion Rules:
 * 1. If the target marketplace uses the same currency as the user's filter currency
 *    (e.g. `PLN` -> `PLN` on `olx.pl`), the filter value is applied directly without modification.
 * 2. If the target marketplace uses a different currency (e.g. `PLN` -> `EUR` on `olx.pt`),
 *    `minPrice` is converted and rounded DOWN (`Math.floor`), while `maxPrice` and converted
 *    display prices are rounded UP (`Math.ceil`) to full integer values.
 */

import { OlxError } from '../http/errors.js';
import type { ConvertedPriceFilter } from '../types/domain.js';
import { logger } from './logger.js';

/**
 * Tuple of all ISO 4217 currency codes supported for cross-market price filtering.
 * Includes all 9 native OLX marketplace currencies plus major international reference currencies.
 */
export const SUPPORTED_CURRENCIES = [
  'PLN',
  'EUR',
  'RON',
  'BGN',
  'UAH',
  'KZT',
  'UZS',
  'INR',
  'IDR',
  'USD',
  'GBP',
  'CHF',
  'CZK',
] as const;

/**
 * Union type representing any supported ISO 4217 currency code.
 */
export type OlxCurrency = (typeof SUPPORTED_CURRENCIES)[number];

/**
 * Reference exchange rates expressed as units of target currency per `1 PLN`.
 *
 * Used for deterministic, zero-latency cross-border price filter calculation across
 * European, Central Asian, and Asian OLX marketplaces:
 * - Poland (`olx.pl`): `1 PLN = 1 PLN`
 * - Portugal (`olx.pt`): `1 PLN ≈ 0.233 EUR` (`1 EUR ≈ 4.29 PLN`)
 * - Romania (`olx.ro`): `1 PLN ≈ 1.16 RON` (`1 RON ≈ 0.86 PLN`)
 * - Legacy Bulgaria (`BGN`, pre-2026): `1 PLN ≈ 0.455 BGN` (`1 BGN ≈ 2.20 PLN`); `olx.bg` now uses `EUR`
 * - Ukraine (`olx.ua`): `1 PLN ≈ 10.35 UAH` (`1 UAH ≈ 0.097 PLN`)
 * - Kazakhstan (`olx.kz`): `1 PLN ≈ 122.5 KZT`
 * - Uzbekistan (`olx.uz`): `1 PLN ≈ 3200 UZS`
 * - India (`olx.in`): `1 PLN ≈ 21.3 INR`
 * - Indonesia (`olx.co.id`): `1 PLN ≈ 4000 IDR`
 */
export const DEFAULT_EXCHANGE_RATES_FROM_PLN: Readonly<Record<OlxCurrency, number>> = Object.freeze({
  PLN: 1,
  EUR: 0.233,
  RON: 1.16,
  BGN: 0.455,
  UAH: 10.35,
  KZT: 122.5,
  UZS: 3200,
  INR: 21.3,
  IDR: 4000,
  USD: 0.25,
  GBP: 0.195,
  CHF: 0.22,
  CZK: 5.85,
});

const envRatesCache: {
  raw: string | undefined;
  rates: Readonly<Partial<Record<string, number>>>;
} = {
  raw: undefined,
  rates: Object.freeze({}),
};

/**
 * Parses optional runtime exchange rate overrides from `process.env.OLX_EXCHANGE_RATES_JSON`.
 * Caches the parsed overrides keyed by raw environment string value to avoid repeated JSON.parse calls.
 * Invalid JSON or non-positive/non-finite rate entries are ignored with a warning,
 * falling back gracefully to `DEFAULT_EXCHANGE_RATES_FROM_PLN`.
 */
export function getEnvExchangeRatesFromPln(): Readonly<Partial<Record<string, number>>> {
  const rawJson = process.env.OLX_EXCHANGE_RATES_JSON?.trim() ?? '';
  if (envRatesCache.raw === rawJson) {
    return envRatesCache.rates;
  }

  if (!rawJson) {
    envRatesCache.raw = rawJson;
    envRatesCache.rates = Object.freeze({});
    return envRatesCache.rates;
  }

  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn('OLX_EXCHANGE_RATES_JSON must be a JSON object mapping currency codes to rates.');
      envRatesCache.raw = rawJson;
      envRatesCache.rates = Object.freeze({});
      return envRatesCache.rates;
    }

    const validOverrides: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const code = key.trim().toUpperCase();
      const numericRate = typeof value === 'number' ? value : Number.NaN;
      if (code && Number.isFinite(numericRate) && numericRate > 0) {
        validOverrides[code] = numericRate;
      } else {
        logger.warn(
          `Ignoring invalid exchange rate for "${key}" in OLX_EXCHANGE_RATES_JSON: must be a positive finite number.`
        );
      }
    }
    envRatesCache.raw = rawJson;
    envRatesCache.rates = Object.freeze(validOverrides);
    return envRatesCache.rates;
  } catch (error) {
    logger.warn('Failed to parse OLX_EXCHANGE_RATES_JSON; falling back to default rates.', error);
    envRatesCache.raw = rawJson;
    envRatesCache.rates = Object.freeze({});
    return envRatesCache.rates;
  }
}

/**
 * Type guard checking whether a string (after uppercase normalization) is a supported `OlxCurrency`.
 */
export function isSupportedCurrency(value: string): value is OlxCurrency {
  const normalized = value.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(DEFAULT_EXCHANGE_RATES_FROM_PLN, normalized);
}

/**
 * Validates and normalizes an arbitrary currency string into its canonical uppercase `OlxCurrency` code.
 *
 * @param currency - User-supplied ISO 4217 currency code (case-insensitive, e.g. `'pln'`, `'EUR'`).
 * @returns Normalized uppercase `OlxCurrency`.
 * @throws {OlxError} If the currency code is empty or not supported.
 */
export function normalizeCurrencyCode(currency: string): OlxCurrency {
  const normalized = currency.trim().toUpperCase();
  if (!isSupportedCurrency(normalized)) {
    throw new OlxError(
      `Unsupported currency "${currency}". Supported currencies: ${SUPPORTED_CURRENCIES.join(', ')}`
    );
  }
  return normalized;
}

/**
 * Resolves the exchange rate (relative to `1 PLN`) for a given currency code,
 * supporting explicit `customRatesFromPln` overrides and `OLX_EXCHANGE_RATES_JSON` environment overrides.
 */
function resolveRateFromPln(
  currency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  const normalized = currency.trim().toUpperCase();
  const customRate = customRatesFromPln?.[normalized];
  if (customRate !== undefined) {
    if (!Number.isFinite(customRate) || customRate <= 0) {
      throw new OlxError(
        `Invalid custom exchange rate for "${normalized}": must be a positive finite number.`
      );
    }
    return customRate;
  }

  const envRates = getEnvExchangeRatesFromPln();
  const envRate = envRates[normalized];
  if (envRate !== undefined) {
    return envRate;
  }

  const validCurrency = normalizeCurrencyCode(normalized);
  return DEFAULT_EXCHANGE_RATES_FROM_PLN[validCurrency];
}

/**
 * Converts a price amount from `fromCurrency` to `toCurrency` without ceiling rounding,
 * preserving sub-unit precision for exact client-side range post-filtering.
 *
 * @param amount - Non-negative numeric price amount to convert.
 * @param fromCurrency - Source ISO 4217 currency code.
 * @param toCurrency - Target ISO 4217 currency code.
 * @param customRatesFromPln - Optional custom exchange rate overrides relative to `1 PLN`.
 * @returns Exact converted amount rounded only to 9 decimal places to strip IEEE-754 noise.
 */
export function convertPriceExact(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new OlxError(
      `Invalid price amount "${String(amount)}": must be a non-negative finite number.`
    );
  }

  const fromCode = fromCurrency.trim().toUpperCase();
  const toCode = toCurrency.trim().toUpperCase();

  const fromRate = resolveRateFromPln(fromCode, customRatesFromPln);
  const toRate = resolveRateFromPln(toCode, customRatesFromPln);

  if (fromCode === toCode) {
    return amount;
  }

  if (amount === 0) {
    return 0;
  }

  return Number(((amount / fromRate) * toRate).toFixed(9));
}

/**
 * Converts a price amount from `fromCurrency` to `toCurrency`.
 *
 * - When `fromCurrency` and `toCurrency` are identical (e.g. `PLN` -> `PLN`), returns `amount` directly.
 * - When `fromCurrency` and `toCurrency` differ, calculates the converted value in `toCurrency`
 *   and rounds UP to the full integer value (`Math.ceil`).
 *
 * @param amount - Non-negative numeric price amount to convert.
 * @param fromCurrency - Source ISO 4217 currency code (e.g. `'PLN'`).
 * @param toCurrency - Target marketplace ISO 4217 currency code (e.g. `'EUR'`, `'RON'`).
 * @param customRatesFromPln - Optional custom exchange rate overrides relative to `1 PLN`.
 * @returns Direct amount if currencies match, or converted amount rounded up (`Math.ceil`) to a full integer.
 */
export function convertPrice(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  const cleanConverted = convertPriceExact(amount, fromCurrency, toCurrency, customRatesFromPln);
  const fromCode = fromCurrency.trim().toUpperCase();
  const toCode = toCurrency.trim().toUpperCase();

  if (fromCode === toCode || amount === 0) {
    return cleanConverted;
  }

  return Math.max(1, Math.ceil(cleanConverted));
}

/**
 * Converts a price amount from `fromCurrency` to `toCurrency`, rounding down (`Math.floor`)
 * when currencies differ. Used for lower-bound upstream price filters so valid foreign-currency
 * listings are not excluded prior to exact client-side post-filtering.
 */
export function convertPriceFloor(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number {
  const cleanConverted = convertPriceExact(amount, fromCurrency, toCurrency, customRatesFromPln);
  const fromCode = fromCurrency.trim().toUpperCase();
  const toCode = toCurrency.trim().toUpperCase();

  if (fromCode === toCode || amount === 0) {
    return cleanConverted;
  }

  return Math.max(0, Math.floor(cleanConverted));
}

/**
 * Post-filters listings whose upstream query used a ceiling-rounded foreign currency bound
 * so items exceeding the exact `originalMaxPrice` or falling below `originalMinPrice`
 * (e.g. 400 PLN -> ceil(93.2)=94 EUR where 94 EUR ≈ 403.43 PLN) are excluded.
 *
 * @param listings - Listings returned by the marketplace adapter.
 * @param priceFilter - Converted price filter descriptor for the query.
 * @returns Filtered listings within exact converted bounds (or `listings` untouched if not converted).
 */
export function filterListingsByConvertedPrice<
  T extends { price: { amount: number | null; currency: string } },
>(listings: T[], priceFilter: ConvertedPriceFilter | undefined): T[] {
  if (
    !priceFilter?.isConverted ||
    (priceFilter.originalMinPrice === undefined && priceFilter.originalMaxPrice === undefined)
  ) {
    return listings;
  }

  return listings.filter((listing) => {
    if (listing.price.amount === null) {
      return true;
    }

    try {
      const exactAmount = convertPriceExact(
        listing.price.amount,
        listing.price.currency,
        priceFilter.originalCurrency
      );
      if (
        priceFilter.originalMinPrice !== undefined &&
        exactAmount < priceFilter.originalMinPrice
      ) {
        return false;
      }
      if (
        priceFilter.originalMaxPrice !== undefined &&
        exactAmount > priceFilter.originalMaxPrice
      ) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  });
}

/**
 * Safely converts a listing price amount from `fromCurrency` to `toCurrency`,
 * returning `null` instead of throwing if the listing carries an unrecognized currency string.
 */
export function safeConvertPrice(
  amount: number | null,
  fromCurrency: string,
  toCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): number | null {
  if (amount === null || !Number.isFinite(amount) || amount < 0) {
    return null;
  }
  try {
    return convertPrice(amount, fromCurrency, toCurrency, customRatesFromPln);
  } catch {
    return null;
  }
}

/**
 * Computes effective `minPrice` and `maxPrice` filters for a target marketplace currency.
 *
 * @param minPrice - Optional minimum price specified by the user.
 * @param maxPrice - Optional maximum price specified by the user.
 * @param fromCurrency - Optional currency code chosen by the user. If omitted, `targetCurrency` is assumed.
 * @param targetCurrency - The native currency code of the target OLX marketplace (e.g. `'PLN'`, `'EUR'`).
 * @param customRatesFromPln - Optional custom exchange rate overrides relative to `1 PLN`.
 * @returns `ConvertedPriceFilter` metadata descriptor, or `undefined` if neither `minPrice`, `maxPrice`, nor `fromCurrency` was provided.
 */
export function convertPriceFilter(
  minPrice: number | undefined,
  maxPrice: number | undefined,
  fromCurrency: string | undefined,
  targetCurrency: string,
  customRatesFromPln?: Readonly<Partial<Record<string, number>>>
): ConvertedPriceFilter | undefined {
  if (minPrice !== undefined && (!Number.isFinite(minPrice) || minPrice < 0)) {
    throw new OlxError(
      `Invalid minPrice "${String(minPrice)}": must be a non-negative finite number.`
    );
  }
  if (maxPrice !== undefined && (!Number.isFinite(maxPrice) || maxPrice < 0)) {
    throw new OlxError(
      `Invalid maxPrice "${String(maxPrice)}": must be a non-negative finite number.`
    );
  }
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    throw new OlxError(
      `Invalid price range: minPrice (${minPrice}) cannot be greater than maxPrice (${maxPrice}).`
    );
  }

  const trimmedFrom = fromCurrency?.trim();
  if (!trimmedFrom && minPrice === undefined && maxPrice === undefined) {
    return undefined;
  }

  const normalizedTarget = targetCurrency.trim().toUpperCase();
  const normalizedSource = trimmedFrom ? trimmedFrom.toUpperCase() : normalizedTarget;

  // Validate currencies early
  resolveRateFromPln(normalizedSource, customRatesFromPln);
  resolveRateFromPln(normalizedTarget, customRatesFromPln);

  const isConverted = normalizedSource !== normalizedTarget;
  const effectiveMinPrice =
    minPrice !== undefined
      ? convertPriceFloor(minPrice, normalizedSource, normalizedTarget, customRatesFromPln)
      : undefined;
  const effectiveMaxPrice =
    maxPrice !== undefined
      ? convertPrice(maxPrice, normalizedSource, normalizedTarget, customRatesFromPln)
      : undefined;

  return {
    ...(minPrice !== undefined ? { originalMinPrice: minPrice } : {}),
    ...(maxPrice !== undefined ? { originalMaxPrice: maxPrice } : {}),
    originalCurrency: normalizedSource,
    ...(effectiveMinPrice !== undefined ? { effectiveMinPrice } : {}),
    ...(effectiveMaxPrice !== undefined ? { effectiveMaxPrice } : {}),
    targetCurrency: normalizedTarget,
    isConverted,
  };
}
