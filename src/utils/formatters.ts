/**
 * @fileoverview Text normalization, multi-alphabet transliteration, HTML stripping,
 * CDN photo template resolution, and OLX listing URL/ID parsing utilities.
 */

import { SUPPORTED_DOMAINS, type OlxDomain } from '../config/domains.js';
import { OlxError } from '../http/errors.js';
import type { ItemCondition, SortOption } from '../types/domain.js';
import { safeConvertPrice } from './currency.js';

/**
 * Common named HTML entities encountered in OLX offer descriptions.
 */
const HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&euro;': '€',
  '&ndash;': '–',
  '&mdash;': '—',
  '&bull;': '•',
  '&hellip;': '…',
});

/**
 * Multi-alphabet character transliteration table mapping Polish, Romanian, Portuguese,
 * and Cyrillic (Ukrainian, Bulgarian, Russian, Kazakh, Uzbek) characters to ASCII slugs.
 */
const CHAR_TRANSLITERATION_MAP: Readonly<Record<string, string>> = Object.freeze({
  // Polish diacritics
  ą: 'a',
  ć: 'c',
  ę: 'e',
  ł: 'l',
  ń: 'n',
  ó: 'o',
  ś: 's',
  ź: 'z',
  ż: 'z',
  // Romanian diacritics (both comma-below and cedilla variants)
  ă: 'a',
  â: 'a',
  î: 'i',
  ș: 's',
  ş: 's',
  ț: 't',
  ţ: 't',
  // Portuguese diacritics
  ã: 'a',
  á: 'a',
  à: 'a',
  ç: 'c',
  é: 'e',
  ê: 'e',
  í: 'i',
  õ: 'o',
  ô: 'o',
  ú: 'u',
  // Cyrillic alphabet (UA / BG / RU / KZ / UZ)
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ґ: 'g',
  д: 'd',
  е: 'e',
  є: 'ye',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  і: 'i',
  ї: 'yi',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
});

/**
 * Canonical OLX URL slug aliases for major international city exonyms and regional prefixes.
 */
const CITY_SLUG_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  warsaw: 'warszawa',
  cracow: 'krakow',
  lisbon: 'lisboa',
  bucharest: 'bucuresti',
  kyiv: 'kiev',
  kiiv: 'kiev',
  kiyiv: 'kiev',
  kyyiv: 'kiev',
  lviv: 'lvov',
  odesa: 'odessa',
  kharkiv: 'kharkov',
  dnipro: 'dnepr',
  sofia: 'sofiya',
  almaty: 'alm/almaty',
  astana: 'akm/astana',
  toshkent: 'tashkent',
});

/**
 * Domains sorted by descending length so multi-label domains (`olx.co.id`) match before shorter suffixes.
 */
const DOMAINS_BY_LENGTH: readonly OlxDomain[] = Object.freeze(
  [...SUPPORTED_DOMAINS].sort((a, b) => b.length - a.length)
);

/**
 * Transliterates and normalizes a human-readable city, region, or hierarchical category path
 * into a canonical OLX URL slug (preserving internal path slashes `/`).
 *
 * @example
 * normalizeSlug('Kraków') // => 'krakow'
 * normalizeSlug('Київ') // => 'kiev'
 * normalizeSlug('/elektronika/komputery/laptopy/') // => 'elektronika/komputery/laptopy'
 */
export function normalizeSlug(input: string): string {
  const lower = input.trim().toLowerCase();
  if (!lower) {
    return '';
  }

  let transliterated = '';
  for (const ch of lower) {
    transliterated += Object.prototype.hasOwnProperty.call(CHAR_TRANSLITERATION_MAP, ch)
      ? CHAR_TRANSLITERATION_MAP[ch]!
      : ch;
  }

  const normalized = transliterated
    .replace(/>/g, '/')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9/]+/g, '-')
    .replace(/-*\/+-*/g, '/')
    .replace(/-+/g, '-')
    .replace(/^[-/]+|[-/]+$/g, '');

  return CITY_SLUG_ALIASES[normalized] ?? normalized;
}

/**
 * Lowercases text and folds regional diacritics (e.g. `"Głośnik"` -> `"glosnik"`,
 * `"București"` -> `"bucuresti"`) for diacritic-insensitive text matching.
 */
export function foldDiacritics(input: string): string {
  const lower = input.toLowerCase();
  let transliterated = '';
  for (const ch of lower) {
    transliterated += Object.prototype.hasOwnProperty.call(CHAR_TRANSLITERATION_MAP, ch)
      ? CHAR_TRANSLITERATION_MAP[ch]!
      : ch;
  }
  return transliterated.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Checks whether every whitespace-delimited token in `query` appears in `title`,
 * supporting both exact case-insensitive substring matching and diacritic-folded matching.
 */
export function matchesTitleTokens(title: string, query: string): boolean {
  const queryTokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (queryTokens.length === 0) {
    return true;
  }

  const lowerTitle = title.toLowerCase();
  const foldedTitle = foldDiacritics(lowerTitle);

  return queryTokens.every((token) => {
    if (lowerTitle.includes(token)) {
      return true;
    }
    const foldedToken = foldDiacritics(token);
    return foldedToken.length > 0 && foldedTitle.includes(foldedToken);
  });
}

/**
 * Safely converts a parsed Unicode code point integer into a string, falling back to
 * `fallback` if the code point is outside the valid Unicode range (`0x0..0x10FFFF`) or is a surrogate.
 */
function safeFromCodePoint(code: number, fallback: string): string {
  if (
    !Number.isInteger(code) ||
    code < 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  ) {
    return fallback;
  }
  return String.fromCodePoint(code);
}

/**
 * Strips HTML markup from OLX listing descriptions, converting structural elements
 * (`<br>`, `<p>`, `<div>`, `<li>`, `<tr>`) into clean plain-text paragraphs and bullet lists
 * suitable for LLM context windows.
 */
export function stripHtml(html: string | undefined | null): string {
  if (!html) {
    return '';
  }

  const textWithLineBreaks = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');

  const decodedText = textWithLineBreaks.replace(/&[a-zA-Z0-9#]+;/g, (entity) => {
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(HTML_ENTITIES, lower)) {
      return HTML_ENTITIES[lower]!;
    }
    if (lower.startsWith('&#x')) {
      const code = Number.parseInt(lower.slice(3, -1), 16);
      return safeFromCodePoint(code, entity);
    }
    if (lower.startsWith('&#')) {
      const code = Number.parseInt(lower.slice(2, -1), 10);
      return safeFromCodePoint(code, entity);
    }
    return entity;
  });

  return decodedText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Resolves OLX Apollo CDN image URL templates containing `{width}` and `{height}` placeholders
 * or `;s=WxH` dimension suffixes into concrete high-resolution URLs.
 */
export function resolvePhotoUrl(
  link: string | undefined | null,
  width = 1000,
  height = 700
): string | undefined {
  if (!link) {
    return undefined;
  }
  return link
    .replace(/\{width\}/gi, String(width))
    .replace(/\{height\}/gi, String(height))
    .replace(/;s=\d+x\d+$/i, `;s=${width}x${height}`);
}

/**
 * Structured result of parsing a user-supplied listing identifier or marketplace URL.
 */
export interface ParsedListingIdentifier {
  numericId?: string;
  url?: string;
  detectedDomain?: OlxDomain;
  slug?: string;
  raw: string;
}

/**
 * Extracts a supported OLX national domain from a full HTTP/HTTPS listing URL if present.
 *
 * @example
 * extractDomainFromUrl('https://www.olx.ro/d/oferta/laptop-ID123.html') // => 'olx.ro'
 * extractDomainFromUrl('104829102') // => undefined
 */
export function extractDomainFromUrl(input: string): OlxDomain | undefined {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return undefined;
  }

  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    for (const domain of DOMAINS_BY_LENGTH) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) {
        return domain;
      }
    }
  } catch {
    // Malformed URL string; return undefined
  }
  return undefined;
}

export const MAX_VALID_DATE_MS = 8_640_000_000_000_000;

/**
 * Formats an epoch millisecond timestamp as an ISO-8601 string if it is finite
 * and within JavaScript's valid `Date` range (`±8.64e15` ms), returning `undefined` otherwise.
 */
export function formatSafeIsoDate(epochMs: number | undefined): string | undefined {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    return undefined;
  }
  if (Math.abs(epochMs) > MAX_VALID_DATE_MS) {
    return undefined;
  }
  return new Date(epochMs).toISOString();
}

/**
 * Safely sanitizes a proxy URL by replacing any plaintext password with `***`.
 *
 * @example
 * maskProxyUrl('http://admin:secret123@proxy:8080') // 'http://admin:***@proxy:8080/'
 */
export function maskProxyUrl(rawUrl: string): string {
  if (rawUrl.includes('://')) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.password) {
        parsed.password = '***';
      }
      return parsed.toString();
    } catch {
      // Fall back to regex below
    }
  }
  return rawUrl
    .replace(/(:\/\/[^/\s:@]+):(.+)@([^/\s@]+)/, '$1:***@$3')
    .replace(/^([^/\s:@]+):(.+)@([^/\s@]+)$/, '$1:***@$3');
}

/**
 * Redacts embedded proxy URL credentials, Bearer/Basic/JWT tokens, OAuth tokens, and Cookie headers
 * from arbitrary error or log strings.
 */
export function redactSensitiveText(text: string, proxyUrl?: string): string {
  let sanitized = text;

  if (proxyUrl && proxyUrl.trim().length > 0) {
    const trimmedProxy = proxyUrl.trim();
    const masked = maskProxyUrl(trimmedProxy);
    if (sanitized.includes(trimmedProxy)) {
      sanitized = sanitized.split(trimmedProxy).join(masked);
    }

    try {
      const parsedProxy = new URL(trimmedProxy);
      if (parsedProxy.password) {
        const candidates = new Set<string>([parsedProxy.password]);
        try {
          candidates.add(decodeURIComponent(parsedProxy.password));
        } catch {
          // Ignore malformed percent-encoding
        }
        for (const secret of candidates) {
          if (secret.length >= 3 && sanitized.includes(secret)) {
            sanitized = sanitized.split(secret).join('***');
          }
        }
      }
    } catch {
      // Fall back to generic URL userinfo redaction below
    }
  }

  return sanitized
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+):([^/\s]+)@([^/\s@]+)/gi, '$1:***@$3')
    .replace(/\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '$1: ***')
    .replace(/\b(authorization)\s*:\s*(?:Bearer|Basic)\s+[^\s;"']+/gi, '$1: ***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)=[^&\s;"']+/gi,
      '$1=***'
    )
    .replace(
      /"(access_token|refresh_token|id_token|client_secret|code_verifier|accessToken|refreshToken)"\s*:\s*"[^"]*"/gi,
      '"$1":"***"'
    )
    .replace(/eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, 'eyJ***.***');
}

/**
 * Validates that a listing URL uses HTTPS without embedded credentials or custom ports
 * and points to a supported OLX marketplace domain.
 *
 * @throws {OlxError} With code `INVALID_LISTING_URL` if validation fails.
 */
export function validateOlxHttpsUrl(rawUrl: string): { url: string; domain: OlxDomain } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OlxError(`Invalid listing URL: "${trimmed}"`, 'INVALID_LISTING_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new OlxError(
      `Unsupported URL protocol "${parsed.protocol}" for listing URL. Only HTTPS OLX URLs are allowed.`,
      'INVALID_LISTING_URL'
    );
  }

  if (parsed.username || parsed.password) {
    throw new OlxError(
      'Embedded credentials are not allowed in listing URLs.',
      'INVALID_LISTING_URL'
    );
  }

  if (parsed.port !== '') {
    throw new OlxError(
      `Non-standard port "${parsed.port}" is not allowed in listing URLs.`,
      'INVALID_LISTING_URL'
    );
  }

  const domain = extractDomainFromUrl(parsed.toString());
  if (!domain) {
    throw new OlxError(
      `Unsupported listing URL host "${parsed.hostname}". Only official OLX marketplace domains are permitted.`,
      'INVALID_LISTING_URL'
    );
  }

  return { url: parsed.toString(), domain };
}

/**
 * Parses a listing identifier which may be:
 * - A pure numeric offer ID (e.g. `"104829102"`)
 * - An `iid-` prefixed identifier (e.g. `"iid-104829102"`)
 * - A full OLX listing URL containing `-iid-12345`, `/offers/12345`, or an HTML slug (`-IDxxx.html`)
 */
export function parseListingIdOrUrl(input: string): ParsedListingIdentifier {
  const trimmed = input.trim();

  if (/^\d+$/.test(trimmed)) {
    return { numericId: trimmed, raw: trimmed };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const detectedDomain = extractDomainFromUrl(trimmed);
    const iidMatch =
      trimmed.match(/iid-(\d+)/i) ??
      trimmed.match(/\/offers\/(\d+)/i) ??
      trimmed.match(/\/item\/(\d+)(?:[/?#]|$)/i);
    if (iidMatch?.[1]) {
      return { numericId: iidMatch[1], url: trimmed, detectedDomain, raw: trimmed };
    }
    return { url: trimmed, detectedDomain, raw: trimmed };
  }

  const rawDigits = trimmed.match(/^iid-(\d+)$/i);
  if (rawDigits?.[1]) {
    return { numericId: rawDigits[1], raw: trimmed };
  }

  return { slug: trimmed, raw: trimmed };
}

/**
 * Options for post-query keyword filtering across listing titles and descriptions.
 */
export interface KeywordFilterOptions {
  /**
   * Drop listings containing any of these terms in title or description (case- and diacritic-insensitive).
   */
  excludeTerms?: string[];
  /**
   * Require all of these terms to appear in the listing title (case- and diacritic-insensitive).
   */
  requireAllTerms?: string[];
}

/**
 * Compiles a case- and diacritic-insensitive Unicode word-boundary regex for a keyword term.
 */
function compileKeywordPattern(rawTerm: string): RegExp | undefined {
  if (typeof rawTerm !== 'string') {
    return undefined;
  }

  const folded = foldDiacritics(rawTerm).trim().replace(/\s+/g, ' ');
  if (!folded) {
    return undefined;
  }

  const escaped = folded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/ /g, '\\s+');
  const prefix = /^[\p{L}\p{N}\p{M}]/u.test(folded) ? '(?<![\\p{L}\\p{N}\\p{M}])' : '';
  const suffix = /[\p{L}\p{N}\p{M}]$/u.test(folded) ? '(?![\\p{L}\\p{N}\\p{M}])' : '';
  return new RegExp(`${prefix}${pattern}${suffix}`, 'u');
}

/**
 * Filters a list of items by excluding items matching any `excludeTerms` and keeping
 * only items containing all `requireAllTerms` in the listing title (anti-spam).
 *
 * Matching is case- and diacritic-insensitive using `foldDiacritics` with Unicode
 * word-boundary guards so whole terms match without false-positive substring hits.
 * Leading and trailing whitespace on filter terms is trimmed.
 * Safely handles null, undefined, or missing `title` and `description` properties.
 *
 * @param items - Array of listing items with optional `title` and `description`.
 * @param options - Filtering options specifying `excludeTerms` and/or `requireAllTerms`.
 * @returns Filtered subset of items.
 */
export function filterListingKeywords<T extends { title?: string; description?: string }>(
  items: T[],
  options?: KeywordFilterOptions
): T[] {
  if (!options) {
    return items;
  }

  const excludePatterns =
    options.excludeTerms
      ?.map((term) => compileKeywordPattern(term))
      .filter((pattern): pattern is RegExp => pattern !== undefined) ?? [];

  const requirePatterns =
    options.requireAllTerms
      ?.map((term) => compileKeywordPattern(term))
      .filter((pattern): pattern is RegExp => pattern !== undefined) ?? [];

  if (excludePatterns.length === 0 && requirePatterns.length === 0) {
    return items;
  }

  return items.filter((item) => {
    const foldedTitle = typeof item.title === 'string' ? foldDiacritics(item.title) : '';
    const foldedDesc = typeof item.description === 'string' ? foldDiacritics(item.description) : '';

    if (excludePatterns.length > 0) {
      const isExcluded = excludePatterns.some(
        (pattern) =>
          (foldedTitle.length > 0 && pattern.test(foldedTitle)) ||
          (foldedDesc.length > 0 && pattern.test(foldedDesc))
      );
      if (isExcluded) {
        return false;
      }
    }

    if (requirePatterns.length > 0) {
      const hasAllRequired = requirePatterns.every(
        (pattern) => foldedTitle.length > 0 && pattern.test(foldedTitle)
      );
      if (!hasAllRequired) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Sorts an array of listing items deterministically by the requested `sortBy` criteria.
 * Supports both `NormalizedListingSummary` / `NormalizedListingDetails` (nested `.price` object)
 * and `BasicListingSummary` (flat `.amount`, `.currency`, `.convertedAmount` fields).
 *
 * @param items - Listing summaries or details to sort.
 * @param sortBy - Sort criteria: 'relevance' (no-op), 'newest', 'price_asc', or 'price_desc'.
 * @param comparisonCurrency - Optional target ISO currency code for cross-currency price comparison.
 * @returns A freshly sorted shallow copy of the listings array (or original if relevance/length <= 1).
 */
export function sortListingItems<T>(
  items: T[],
  sortBy?: SortOption,
  comparisonCurrency?: string
): T[] {
  if (!sortBy || sortBy === 'relevance' || items.length <= 1) {
    return items;
  }

  if (sortBy === 'price_asc' || sortBy === 'price_desc') {
    const getComparablePrice = (item: unknown): number | null => {
      const record = item as {
        price?:
          | {
              amount?: number | null;
              currency?: string;
              convertedAmount?: number | null;
              free?: boolean;
            }
          | string;
        amount?: number | null;
        currency?: string;
        convertedAmount?: number | null;
      };

      const p = record.price;
      const isObjectPrice = typeof p === 'object' && p !== null;
      if (isObjectPrice && p.free) {
        return 0;
      }

      const converted = isObjectPrice ? p.convertedAmount : record.convertedAmount;
      if (converted !== undefined && converted !== null) {
        return converted;
      }

      const amount = isObjectPrice ? p.amount : record.amount;
      if (amount === null || amount === undefined) {
        return null;
      }

      const currency = isObjectPrice ? p.currency : record.currency;
      if (comparisonCurrency && currency && currency !== comparisonCurrency) {
        const safe = safeConvertPrice(amount, currency, comparisonCurrency);
        return safe ?? amount;
      }
      return amount;
    };

    return [...items].sort((a, b) => {
      const priceA = getComparablePrice(a);
      const priceB = getComparablePrice(b);
      if (priceA === null && priceB === null) {
        return 0;
      }
      if (priceA === null) {
        return 1;
      }
      if (priceB === null) {
        return -1;
      }
      return sortBy === 'price_asc' ? priceA - priceB : priceB - priceA;
    });
  }

  if (sortBy === 'newest') {
    return [...items].sort((a, b) => {
      const itemA = a as { createdAt?: string };
      const itemB = b as { createdAt?: string };
      const timeA = itemA.createdAt ? Date.parse(itemA.createdAt) : Number.NaN;
      const timeB = itemB.createdAt ? Date.parse(itemB.createdAt) : Number.NaN;
      const validA = !Number.isNaN(timeA);
      const validB = !Number.isNaN(timeB);
      if (validA && validB) {
        return timeB - timeA;
      }
      if (validA && !validB) {
        return -1;
      }
      if (!validA && validB) {
        return 1;
      }
      return 0;
    });
  }

  return items;
}

/**
 * Lookup table mapping OLX canonical condition keys and localized condition labels
 * across all 9 OLX marketplace languages (and Baltic/regional variants) to `ItemCondition`.
 */
const ITEM_CONDITION_MAP: Readonly<Record<string, ItemCondition>> = Object.freeze({
  // Canonical keys & English variants
  new: 'new',
  brand_new: 'new',
  'brand new': 'new',
  new_with_tags: 'new',
  new_without_tags: 'new',
  unused: 'new',
  used: 'used',
  second_hand: 'used',
  'second-hand': 'used',
  'second hand': 'used',
  'pre-owned': 'used',
  pre_owned: 'used',
  preowned: 'used',
  like_new: 'used',
  'like new': 'used',
  damaged: 'damaged',
  broken: 'damaged',
  for_parts: 'damaged',
  'for parts': 'damaged',
  defective: 'damaged',
  faulty: 'damaged',
  refurbished: 'refurbished',
  renewed: 'refurbished',
  reconditioned: 'refurbished',
  remanufactured: 'refurbished',

  // Polish (olx.pl)
  nowe: 'new',
  nowy: 'new',
  nowa: 'new',
  używane: 'used',
  uzywane: 'used',
  używany: 'used',
  uzywany: 'used',
  używana: 'used',
  uzywana: 'used',
  uszkodzone: 'damaged',
  uszkodzony: 'damaged',
  uszkodzona: 'damaged',
  'na części': 'damaged',
  'na czesci': 'damaged',
  odnowione: 'refurbished',
  odnowiony: 'refurbished',
  odnowiona: 'refurbished',
  regenerowane: 'refurbished',

  // Portuguese (olx.pt)
  novo: 'new',
  nova: 'new',
  novos: 'new',
  novas: 'new',
  usado: 'used',
  usada: 'used',
  usados: 'used',
  usadas: 'used',
  danificado: 'damaged',
  danificada: 'damaged',
  avariado: 'damaged',
  avariada: 'damaged',
  'para peças': 'damaged',
  'para pecas': 'damaged',
  recondicionado: 'refurbished',
  recondicionada: 'refurbished',
  remodelado: 'refurbished',
  restaurado: 'refurbished',

  // Romanian (olx.ro)
  nou: 'new',
  noua: 'new',
  noi: 'new',
  utilizat: 'used',
  utilizata: 'used',
  folosit: 'used',
  folosita: 'used',
  deteriorat: 'damaged',
  deteriorata: 'damaged',
  defect: 'damaged',
  defecta: 'damaged',
  avariat: 'damaged',
  'pentru piese': 'damaged',
  reconditionat: 'refurbished',
  reconditionata: 'refurbished',
  resigilat: 'refurbished',

  // Bulgarian (olx.bg)
  ново: 'new',
  нов: 'new',
  нова: 'new',
  нови: 'new',
  използвано: 'used',
  използван: 'used',
  използвана: 'used',
  употребявано: 'used',
  употребяван: 'used',
  употребявана: 'used',
  повредено: 'damaged',
  повреден: 'damaged',
  повредена: 'damaged',
  'за части': 'damaged',
  ремонт: 'refurbished',
  ремонтирано: 'refurbished',
  реставрирано: 'refurbished',
  обновено: 'refurbished',

  // Ukrainian (olx.ua)
  нове: 'new',
  новий: 'new',
  нові: 'new',
  вживане: 'used',
  вживаний: 'used',
  вживана: 'used',
  вживані: 'used',
  'б/в': 'used',
  'б/у': 'used',
  'б.у.': 'used',
  бу: 'used',
  пошкоджене: 'damaged',
  пошкоджений: 'damaged',
  пошкоджена: 'damaged',
  несправне: 'damaged',
  'на запчастини': 'damaged',
  відновлене: 'refurbished',
  відновлений: 'refurbished',
  відновлена: 'refurbished',

  // Russian (olx.ua / olx.kz / olx.uz)
  новое: 'new',
  новый: 'new',
  новая: 'new',
  новые: 'new',
  подержанное: 'used',
  использованное: 'used',
  поврежденное: 'damaged',
  повреждённое: 'damaged',
  сломанное: 'damaged',
  неисправное: 'damaged',
  'на запчасти': 'damaged',
  восстановленное: 'refurbished',
  восстановленный: 'refurbished',
  отремонтированное: 'refurbished',

  // Kazakh (olx.kz)
  жаңа: 'new',
  жана: 'new',
  қолданылған: 'used',
  колданылган: 'used',
  зақымдалған: 'damaged',
  бұзылған: 'damaged',
  жөнделген: 'refurbished',

  // Uzbek (olx.uz)
  yangi: 'new',
  ishlatilgan: 'used',
  foydalanilgan: 'used',
  shikastlangan: 'damaged',
  buzilgan: 'damaged',
  tiklangan: 'refurbished',
  tamirlangan: 'refurbished',
  "ta'mirlangan": 'refurbished',

  // Indonesian (olx.co.id)
  baru: 'new',
  bekas: 'used',
  seken: 'used',
  rusak: 'damaged',
  rekondisi: 'refurbished',

  // Latvian, Lithuanian, Estonian
  jauns: 'new',
  jaunam: 'new',
  lietots: 'used',
  bojāts: 'damaged',
  bojats: 'damaged',
  atjaunots: 'refurbished',
  naujas: 'new',
  naudotas: 'used',
  sugadintas: 'damaged',
  atnaujintas: 'refurbished',
  uus: 'new',
  kasutatud: 'used',
  katki: 'damaged',
  taastatud: 'refurbished',
});

function lookupItemCondition(raw?: string): ItemCondition | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(ITEM_CONDITION_MAP, normalized)) {
    return ITEM_CONDITION_MAP[normalized];
  }
  const folded = normalized
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (Object.prototype.hasOwnProperty.call(ITEM_CONDITION_MAP, folded)) {
    return ITEM_CONDITION_MAP[folded];
  }
  return undefined;
}

/**
 * Normalizes a raw OLX item condition key or localized label into a canonical `ItemCondition`
 * (`'new' | 'used' | 'damaged' | 'refurbished'`), returning `undefined` when absent or unrecognized.
 */
export function normalizeItemCondition(
  rawKey?: string,
  rawLabel?: string
): ItemCondition | undefined {
  return lookupItemCondition(rawKey) ?? lookupItemCondition(rawLabel);
}


