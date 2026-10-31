/**
 * @fileoverview Multi-country marketplace configuration for `olx-mcp-light`.
 *
 * Defines the 9 supported OLX national domains across Europe, Central Asia,
 * South Asia, and Southeast Asia, routing each marketplace to its underlying
 * backend API architecture:
 * - `atlas-v1`: European & Central Asian OLX platform (`/api/v1/offers/`, AWS Cognito OAuth 2.0 PKCE)
 * - `panamera`: Asian OLX platform (`/api/relevance/v4/search`, `/api/v2/items`)
 */

import { OlxError } from '../http/errors.js';

/**
 * Tuple of all OLX marketplace domains supported by `olx-mcp-light`.
 * Poland (`olx.pl`) is the first-class default marketplace.
 */
export const SUPPORTED_DOMAINS = [
  'olx.pl',
  'olx.pt',
  'olx.ro',
  'olx.bg',
  'olx.ua',
  'olx.kz',
  'olx.uz',
  'olx.in',
  'olx.co.id',
] as const;

/**
 * Union type representing any supported OLX national domain.
 */
export type OlxDomain = (typeof SUPPORTED_DOMAINS)[number];

/**
 * Default OLX marketplace domain used whenever a caller omits `domain`.
 */
export const DEFAULT_DOMAIN: OlxDomain = 'olx.pl';

/**
 * Backend REST API architecture identifier:
 * - `'atlas-v1'`: Unified European/CIS REST API (`/api/v1/offers/`, `/api/partner/threads`)
 * - `'panamera'`: South/Southeast Asian Relevance API (`/api/relevance/v4/search`, `/api/v2/items`)
 */
export type AdapterType = 'atlas-v1' | 'panamera';

/**
 * Per-country marketplace configuration descriptor.
 */
export interface DomainConfig {
  /** Canonical OLX domain name (e.g. `'olx.pl'`). */
  readonly domain: OlxDomain;
  /** Human-readable country name in English. */
  readonly countryName: string;
  /** Base HTTPS origin for web and API requests (no trailing slash). */
  readonly baseUrl: string;
  /** OAuth 2.0 / AWS Cognito authorization server base URL (if supported). */
  readonly authBaseUrl?: string;
  /** Public OAuth 2.0 PKCE client identifier used by the OLX web frontend. */
  readonly cognitoClientId?: string;
  /** Registered OAuth 2.0 redirect URI for authorization code callbacks. */
  readonly redirectUri?: string;
  /** Default ISO 4217 currency code for the country (e.g. `'PLN'`, `'EUR'`). */
  readonly currency: string;
  /** Default `Accept-Language` HTTP header tailored to the national locale. */
  readonly acceptLanguage: string;
  /** Underlying REST API adapter architecture. */
  readonly adapterType: AdapterType;
  /** Whether conversational OAuth 2.0 PKCE authentication is supported. */
  readonly supportsAuth: boolean;
  /** Default country-wide location ID required by Panamera relevance search endpoints. */
  readonly defaultLocationId?: string;
}

/**
 * Shared public AWS Cognito client ID used across European & Central Asian OLX web frontends.
 */
const ATLAS_COGNITO_CLIENT_ID = '6j7elk01p32o648o1io8lvhhab';

/**
 * Immutable registry mapping each supported OLX domain to its protocol and locale configuration.
 */
export const DOMAIN_CONFIGS: Readonly<Record<OlxDomain, Readonly<DomainConfig>>> = Object.freeze({
  'olx.pl': Object.freeze({
    domain: 'olx.pl',
    countryName: 'Poland',
    baseUrl: 'https://www.olx.pl',
    authBaseUrl: 'https://login.olx.pl',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.pl/d/callback/',
    currency: 'PLN',
    acceptLanguage: 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.pt': Object.freeze({
    domain: 'olx.pt',
    countryName: 'Portugal',
    baseUrl: 'https://www.olx.pt',
    authBaseUrl: 'https://login.olx.pt',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.pt/d/callback/',
    currency: 'EUR',
    acceptLanguage: 'pt-PT,pt;q=0.9,en-US;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.ro': Object.freeze({
    domain: 'olx.ro',
    countryName: 'Romania',
    baseUrl: 'https://www.olx.ro',
    authBaseUrl: 'https://login.olx.ro',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.ro/d/callback/',
    currency: 'RON',
    acceptLanguage: 'ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.bg': Object.freeze({
    domain: 'olx.bg',
    countryName: 'Bulgaria',
    baseUrl: 'https://www.olx.bg',
    authBaseUrl: 'https://login.olx.bg',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.bg/d/callback/',
    currency: 'BGN',
    acceptLanguage: 'bg-BG,bg;q=0.9,en-US;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.ua': Object.freeze({
    domain: 'olx.ua',
    countryName: 'Ukraine',
    baseUrl: 'https://www.olx.ua',
    authBaseUrl: 'https://login.olx.ua',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.ua/d/callback/',
    currency: 'UAH',
    acceptLanguage: 'uk-UA,uk;q=0.9,ru;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.kz': Object.freeze({
    domain: 'olx.kz',
    countryName: 'Kazakhstan',
    baseUrl: 'https://www.olx.kz',
    authBaseUrl: 'https://login.olx.kz',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.kz/d/callback/',
    currency: 'KZT',
    acceptLanguage: 'ru-KZ,ru;q=0.9,kk;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.uz': Object.freeze({
    domain: 'olx.uz',
    countryName: 'Uzbekistan',
    baseUrl: 'https://www.olx.uz',
    authBaseUrl: 'https://login.olx.uz',
    cognitoClientId: ATLAS_COGNITO_CLIENT_ID,
    redirectUri: 'https://www.olx.uz/d/callback/',
    currency: 'UZS',
    acceptLanguage: 'uz-UZ,uz;q=0.9,ru;q=0.8,en;q=0.7',
    adapterType: 'atlas-v1',
    supportsAuth: true,
  }),
  'olx.in': Object.freeze({
    domain: 'olx.in',
    countryName: 'India',
    baseUrl: 'https://www.olx.in',
    currency: 'INR',
    acceptLanguage: 'en-IN,en;q=0.9,hi;q=0.8',
    adapterType: 'panamera',
    supportsAuth: false,
    defaultLocationId: '1000001',
  }),
  'olx.co.id': Object.freeze({
    domain: 'olx.co.id',
    countryName: 'Indonesia',
    baseUrl: 'https://www.olx.co.id',
    currency: 'IDR',
    acceptLanguage: 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
    adapterType: 'panamera',
    supportsAuth: false,
    defaultLocationId: '2000001',
  }),
});

/**
 * Type guard checking whether an arbitrary string is a valid `OlxDomain`.
 */
export function isSupportedDomain(value: string): value is OlxDomain {
  return Object.prototype.hasOwnProperty.call(DOMAIN_CONFIGS, value);
}

/**
 * Retrieves the immutable configuration descriptor for the specified OLX domain.
 *
 * @param domain - Target OLX marketplace domain (defaults to `'olx.pl'`).
 * @returns The corresponding `DomainConfig` object.
 * @throws {Error} If the domain is not in `SUPPORTED_DOMAINS`.
 */
export function getDomainConfig(domain: OlxDomain = DEFAULT_DOMAIN): Readonly<DomainConfig> {
  const config = DOMAIN_CONFIGS[domain];
  if (!config) {
    throw new OlxError(
      `Unsupported OLX domain "${String(domain)}". Supported domains: ${SUPPORTED_DOMAINS.join(', ')}`
    );
  }
  return config;
}

/**
 * Case-insensitive mapping from ISO 3166-1 country codes and English/local country names
 * to canonical `OlxDomain` identifiers.
 */
const COUNTRY_TO_DOMAIN_MAP: Readonly<Record<string, OlxDomain>> = Object.freeze({
  // Poland
  'olx.pl': 'olx.pl',
  pl: 'olx.pl',
  pol: 'olx.pl',
  poland: 'olx.pl',
  polska: 'olx.pl',
  // Portugal
  'olx.pt': 'olx.pt',
  pt: 'olx.pt',
  prt: 'olx.pt',
  portugal: 'olx.pt',
  // Romania
  'olx.ro': 'olx.ro',
  ro: 'olx.ro',
  rou: 'olx.ro',
  romania: 'olx.ro',
  'românia': 'olx.ro',
  // Bulgaria
  'olx.bg': 'olx.bg',
  bg: 'olx.bg',
  bgr: 'olx.bg',
  bulgaria: 'olx.bg',
  'българия': 'olx.bg',
  // Ukraine
  'olx.ua': 'olx.ua',
  ua: 'olx.ua',
  ukr: 'olx.ua',
  ukraine: 'olx.ua',
  ukraina: 'olx.ua',
  'україна': 'olx.ua',
  // Kazakhstan
  'olx.kz': 'olx.kz',
  kz: 'olx.kz',
  kaz: 'olx.kz',
  kazakhstan: 'olx.kz',
  'казахстан': 'olx.kz',
  // Uzbekistan
  'olx.uz': 'olx.uz',
  uz: 'olx.uz',
  uzb: 'olx.uz',
  uzbekistan: 'olx.uz',
  ozbekiston: 'olx.uz',
  // India
  'olx.in': 'olx.in',
  in: 'olx.in',
  ind: 'olx.in',
  india: 'olx.in',
  // Indonesia
  'olx.co.id': 'olx.co.id',
  id: 'olx.co.id',
  idn: 'olx.co.id',
  indonesia: 'olx.co.id',
});

/**
 * Named multi-country regional group selectors for searching multiple OLX markets at once.
 */
export const DOMAIN_GROUP_ALIASES: Readonly<Record<string, readonly OlxDomain[]>> = Object.freeze({
  all: SUPPORTED_DOMAINS,
  '*': SUPPORTED_DOMAINS,
  europe: Object.freeze(['olx.pl', 'olx.pt', 'olx.ro', 'olx.bg', 'olx.ua'] as const),
  eu: Object.freeze(['olx.pl', 'olx.pt', 'olx.ro', 'olx.bg', 'olx.ua'] as const),
  atlas: Object.freeze([
    'olx.pl',
    'olx.pt',
    'olx.ro',
    'olx.bg',
    'olx.ua',
    'olx.kz',
    'olx.uz',
  ] as const),
  cis: Object.freeze(['olx.ua', 'olx.kz', 'olx.uz'] as const),
  asia: Object.freeze(['olx.in', 'olx.co.id'] as const),
  panamera: Object.freeze(['olx.in', 'olx.co.id'] as const),
});

/**
 * Resolves a single domain string, ISO country code (e.g. `'PL'`, `'RO'`), or country name
 * (e.g. `'Poland'`, `'Romania'`) into its canonical `OlxDomain`.
 *
 * @param input - Domain, country code, or country name.
 * @returns Canonical `OlxDomain`.
 * @throws {OlxError} If the input does not match any supported OLX marketplace.
 */
export function resolveSingleDomain(input: string = DEFAULT_DOMAIN): OlxDomain {
  const normalized = input.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(COUNTRY_TO_DOMAIN_MAP, normalized)) {
    return COUNTRY_TO_DOMAIN_MAP[normalized]!;
  }
  throw new OlxError(
    `Unsupported OLX domain or country "${input}". Supported domains: ${SUPPORTED_DOMAINS.join(', ')}`
  );
}

/**
 * Determines whether the provided `domain` / `domains` parameters request a multi-region search
 * (e.g. `domains` is provided, or `domain` is a group selector like `'all'`, `'europe'`, `'asia'`,
 * or a comma-separated list of countries/domains).
 */
export function isMultiDomainSelector(
  domainInput?: string,
  domainsInput?: string | readonly string[]
): boolean {
  if (domainsInput !== undefined) {
    return true;
  }
  if (!domainInput) {
    return false;
  }
  const normalized = domainInput.trim().toLowerCase();
  return (
    Object.prototype.hasOwnProperty.call(DOMAIN_GROUP_ALIASES, normalized) ||
    normalized.includes(',')
  );
}

/**
 * Resolves a flexible multi-region selector (`'all'`, `'europe'`, `'asia'`, comma-separated string,
 * or array of domain names / ISO country codes / country names) into a deduplicated array of `OlxDomain`s.
 *
 * @param input - Domain selector string or array of domain/country strings.
 * @returns Non-empty deduplicated array of `OlxDomain` values.
 * @throws {OlxError} If no valid domains are provided or any entry is unsupported.
 */
export function resolveTargetDomains(input: string | readonly string[]): OlxDomain[] {
  const rawTokens: string[] =
    typeof input === 'string'
      ? input
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : input
          .flatMap((item) => String(item).split(','))
          .map((item) => item.trim())
          .filter((item) => item.length > 0);

  if (rawTokens.length === 0) {
    throw new OlxError(
      `At least one target OLX domain or country must be specified. Supported domains: ${SUPPORTED_DOMAINS.join(', ')}`
    );
  }

  const resolvedSet = new Set<OlxDomain>();
  for (const token of rawTokens) {
    const lower = token.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(DOMAIN_GROUP_ALIASES, lower)) {
      for (const groupDomain of DOMAIN_GROUP_ALIASES[lower]!) {
        resolvedSet.add(groupDomain);
      }
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(COUNTRY_TO_DOMAIN_MAP, lower)) {
      resolvedSet.add(COUNTRY_TO_DOMAIN_MAP[lower]!);
      continue;
    }

    throw new OlxError(
      `Unsupported OLX domain or country "${token}". Supported domains: ${SUPPORTED_DOMAINS.join(', ')} (or group selectors: all, europe, asia, atlas)`
    );
  }

  return [...resolvedSet];
}

