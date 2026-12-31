/**
 * @fileoverview Authenticated Direct Messaging & Chat service for OLX marketplaces.
 *
 * Interacts with the OLX Partner Messaging API v2.0 (`Version: 2.0` header):
 * - `GET /api/partner/threads` (list active conversation threads and unread counts)
 * - `GET /api/partner/threads/{threadId}/messages` (read chronological message history)
 * - `POST /api/partner/threads/{threadId}/messages` (send direct message in thread)
 */

import crypto from 'node:crypto';
import { AdapterRegistry } from '../adapters/base.js';
import type { AuthManager } from '../auth/manager.js';
import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import {
  validateThreadImageRequest,
  type FetchedImageResult,
  type OlxHttpClient,
} from '../http/client.js';
import { OlxApiError, OlxAuthError, OlxError } from '../http/errors.js';
import type {
  PartnerMessage,
  PartnerMessagesResponse,
  PartnerThread,
  PartnerThreadsResponse,
} from '../types/api.js';
import type {
  NormalizedMessage,
  NormalizedThreadMessagesResult,
  NormalizedThreadSummary,
} from '../types/domain.js';
import { parseListingIdOrUrl, validateOlxHttpsUrl } from '../utils/formatters.js';

/**
 * Options for `MessagingService.sendMessage`, supporting either an existing `threadId`
 * or an offer `listingId` (numeric ID or full listing URL) to start a conversation.
 */
export interface SendMessageOptions {
  readonly threadId?: string | undefined;
  readonly listingId?: string | undefined;
  readonly text: string;
  readonly domain?: OlxDomain | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly dryRun?: boolean | undefined;
}

/**
 * Structured preview returned by `send_message` when `dry_run: true` without sending any network request.
 */
export interface SendMessageDryRunResult {
  readonly dryRun: true;
  readonly domain: OlxDomain;
  readonly targetType: 'listing' | 'thread';
  readonly targetId: string;
  readonly endpoint: string;
  readonly messageText: string;
  readonly idempotencyKey?: string;
  readonly authenticated: boolean;
  readonly supportsAuth: boolean;
  readonly readyToSend: boolean;
  readonly warnings: string[];
}

/**
 * U2U Chat API message payload shape returned by `https://api.chat.{domain}`.
 */
interface U2uChatMessagePayload {
  id?: string | number;
  message_id?: string | number;
  conversation_id?: string | number;
  thread_id?: string | number;
  text?: string;
  created_at?: string;
  read_at?: string | null;
  is_read?: boolean;
  type?: string;
  direction?: string;
  is_from_me?: boolean;
  from_me?: boolean;
  is_my?: boolean;
  sender_id?: string | number;
  author_id?: string | number;
  user_id?: string | number;
  sender?: { id?: string | number };
  author?: { id?: string | number };
  attachments?: Array<{ name?: string; url?: string }>;
  messages?: U2uChatMessagePayload[];
  context?: unknown;
  respondent?: unknown;
}

/**
 * U2U Chat API conversation lookup response shape.
 */
interface U2uConversationsLookupResponse {
  data?: Array<{ id?: string | number }>;
}

/**
 * U2U Chat API conversation messages lookup response shape.
 */
type U2uConversationMessagesResponse =
  | U2uChatMessagePayload[]
  | {
      data?: U2uChatMessagePayload[] | { messages?: U2uChatMessagePayload[] };
      messages?: U2uChatMessagePayload[];
    };

/**
 * Union type for `POST /api/conversations` responses.
 */
type U2uChatSendResponse = { data?: U2uChatMessagePayload } | U2uChatMessagePayload;

/**
 * Cached unfinalized `POST /api/conversations` response awaiting thread-ID lookup.
 */
interface PendingFinalizationEntry {
  response: U2uChatSendResponse;
  messageId: string;
  text: string;
  expiresAt: number;
}

/**
 * Cached uncompleted fallback `POST /api/conversations/{id}/messages` send
 * awaiting caller retry after an existing conversation was discovered.
 */
interface PendingFallbackSendEntry {
  existingThreadId: string;
  fallbackMessageId: string;
  text: string;
  expiresAt: number;
  uncertain?: boolean | undefined;
}

/**
 * Cached keyed `POST /api/conversations` attempt awaiting completion or uncertain-outcome resolution.
 */
interface PendingCreateAttemptEntry {
  messageId: string;
  status: 'in_progress' | 'uncertain';
  text: string;
  expiresAt: number;
}

/**
 * Paginated thread list envelope returned by `MessagingService.listThreads`.
 */
export interface ListThreadsResult {
  domain: OlxDomain;
  totalCount: number;
  threads: NormalizedThreadSummary[];
}

/**
 * Required protocol version header for OLX `/api/partner/threads` endpoints.
 */
const PARTNER_API_VERSION = '2.0';

/**
 * Client version header required by OLX U2U Chat API (`https://api.chat.{domain}`).
 */
const U2U_CHAT_CLIENT_VERSION = '1.4.0';

/**
 * TTL (5 minutes) and capacity cap for resumable unfinalized conversation creations.
 */
const PENDING_FINALIZATION_TTL_MS = 5 * 60_000;
const PENDING_FINALIZATION_MAX_ENTRIES = 100;

/**
 * Pattern matching canonical U2U Chat API conversation UUIDs.
 */
const UUID_THREAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Maximum number of cached domain-generation user ID entries.
 */
const CURRENT_USER_ID_CACHE_MAX = 50;

/**
 * Returns `true` when `threadId` is formatted as a U2U conversation UUID rather than a Partner numeric ID.
 */
function isUuidThreadId(threadId: string): boolean {
  return UUID_THREAD_ID_PATTERN.test(threadId);
}

/**
 * Trims and converts a non-nullish primitive identifier into a non-empty string, returning `undefined` for nullish or blank values.
 */
function pickNonEmptyString(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = String(value).trim();
  return trimmed || undefined;
}

/**
 * Attempts to extract a positive numeric OLX user ID directly from JWT access token claims without a network call.
 */
function extractNumericUserIdFromJwt(accessToken: string): string | undefined {
  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const claims = JSON.parse(decoded) as Record<string, unknown>;
    if (!claims || typeof claims !== 'object') {
      return undefined;
    }
    for (const key of ['user_id', 'olx_user_id', 'custom:user_id', 'uid', 'sub']) {
      const candidate = pickNonEmptyString(claims[key]);
      if (candidate && /^\d+$/.test(candidate) && candidate !== '0') {
        return candidate;
      }
    }
  } catch {
    // Non-JWT opaque token or malformed payload
  }
  return undefined;
}

/**
 * Classifies explicit U2U message sender metadata (`type`, boolean flags, or `direction`),
 * returning `undefined` when caller/sender ID comparison is needed (e.g. `type: 'text'`).
 */
function classifyExplicitU2uSender(
  msg: U2uChatMessagePayload
): 'me' | 'interlocutor' | 'system' | undefined {
  const normalizedType = pickNonEmptyString(msg.type)?.toLowerCase();
  if (normalizedType === 'system') {
    return 'system';
  }
  if (normalizedType === 'my' || normalizedType === 'sent' || normalizedType === 'outgoing') {
    return 'me';
  }
  if (
    normalizedType === 'received' ||
    normalizedType === 'interlocutor' ||
    normalizedType === 'incoming'
  ) {
    return 'interlocutor';
  }
  if (typeof msg.is_from_me === 'boolean') {
    return msg.is_from_me ? 'me' : 'interlocutor';
  }
  if (typeof msg.from_me === 'boolean') {
    return msg.from_me ? 'me' : 'interlocutor';
  }
  if (typeof msg.is_my === 'boolean') {
    return msg.is_my ? 'me' : 'interlocutor';
  }
  const normalizedDirection = pickNonEmptyString(msg.direction)?.toLowerCase();
  if (normalizedDirection === 'outgoing' || normalizedDirection === 'out') {
    return 'me';
  }
  if (normalizedDirection === 'incoming' || normalizedDirection === 'in') {
    return 'interlocutor';
  }
  return undefined;
}

/**
 * Extracts a sender/author identifier from a U2U message payload when available.
 */
function extractU2uSenderId(msg: U2uChatMessagePayload): string | undefined {
  return (
    pickNonEmptyString(msg.sender_id) ??
    pickNonEmptyString(msg.author_id) ??
    pickNonEmptyString(msg.user_id) ??
    pickNonEmptyString(msg.sender?.id) ??
    pickNonEmptyString(msg.author?.id)
  );
}

/**
 * Extracts a truthy/present `error` field from an object API response payload.
 */
function extractPayloadError(payload: unknown): unknown {
  return payload && typeof payload === 'object' && 'error' in payload
    ? (payload as { error?: unknown }).error
    : undefined;
}

/**
 * Validates that a candidate offer identifier is a safe positive decimal integer string.
 */
function validateNumericOfferId(
  rawOfferId: string | number,
  displayListingId: string
): { trimmedOfferId: string; numericOfferId: number } {
  const trimmedOfferId = String(rawOfferId).trim();
  const numericOfferId = Number(trimmedOfferId);
  if (
    !/^\d+$/.test(trimmedOfferId) ||
    !Number.isSafeInteger(numericOfferId) ||
    numericOfferId <= 0
  ) {
    throw new OlxError(
      `Invalid listing ID "${displayListingId}" for starting a conversation.`,
      'INVALID_PARAMETERS'
    );
  }
  return { trimmedOfferId, numericOfferId };
}

interface ValidatedSendMessageInput {
  cleanThreadId?: string | undefined;
  cleanListingId?: string | undefined;
  cleanText: string;
  targetDomain: OlxDomain;
  cleanIdempotencyKey?: string | undefined;
  dryRun: boolean;
}

/**
 * Service managing buyer/seller chat threads and direct messages.
 */
export class MessagingService {
  private readonly httpClient: OlxHttpClient;
  private readonly authManager: AuthManager;
  private readonly adapterRegistry: AdapterRegistry;
  private readonly pendingFinalizations = new Map<string, PendingFinalizationEntry>();
  private readonly pendingFallbackSends = new Map<string, PendingFallbackSendEntry>();
  private readonly pendingCreateAttempts = new Map<string, PendingCreateAttemptEntry>();
  private readonly inFlightOperations = new Map<
    string,
    { text: string; promise: Promise<NormalizedMessage> }
  >();
  private readonly completedIdempotentSends = new Map<
    string,
    { text: string; result: NormalizedMessage; expiresAt: number }
  >();
  private readonly currentUserIdCache = new Map<string, string | null>();

  constructor(
    httpClient: OlxHttpClient,
    authManager: AuthManager,
    adapterRegistry?: AdapterRegistry
  ) {
    this.httpClient = httpClient;
    this.authManager = authManager;
    this.adapterRegistry = adapterRegistry ?? new AdapterRegistry(httpClient);
  }

  /**
   * Constructs standard request headers required by OLX U2U Chat API endpoints (`https://api.chat.{domain}`).
   */
  private buildU2uChatHeaders(accessToken: string, domain: OlxDomain): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'X-Site-Code': domain.replace('.', ''),
      'X-Client': 'DESKTOP',
      'X-Client-Version': U2U_CHAT_CLIENT_VERSION,
    };
  }

  /**
   * Resolves the authenticated numeric user ID for `domain` (from JWT claims or cached `GET /api/partner/users/me`).
   * Never throws; returns `undefined` if unavailable so messaging reads degrade gracefully.
   */
  private async resolveCurrentUserId(
    domain: OlxDomain,
    accessToken: string,
    generation: number
  ): Promise<string | undefined> {
    const cacheKey = `${domain}:gen-${generation}`;
    if (this.currentUserIdCache.has(cacheKey)) {
      return this.currentUserIdCache.get(cacheKey) ?? undefined;
    }

    const writeCache = (value: string | null): void => {
      if (
        typeof this.authManager.getCredentialGeneration === 'function' &&
        this.authManager.getCredentialGeneration(domain) !== generation
      ) {
        return;
      }
      const domainPrefix = `${domain}:`;
      for (const existingKey of this.currentUserIdCache.keys()) {
        if (existingKey.startsWith(domainPrefix) && existingKey !== cacheKey) {
          this.currentUserIdCache.delete(existingKey);
        }
      }
      if (!this.currentUserIdCache.has(cacheKey) && this.currentUserIdCache.size >= CURRENT_USER_ID_CACHE_MAX) {
        const oldestKey = this.currentUserIdCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.currentUserIdCache.delete(oldestKey);
        }
      }
      this.currentUserIdCache.set(cacheKey, value);
    };

    const jwtUserId = extractNumericUserIdFromJwt(accessToken);
    if (jwtUserId) {
      writeCache(jwtUserId);
      return jwtUserId;
    }

    const config = getDomainConfig(domain);
    try {
      const response = await this.httpClient.requestJson<{
        data?: { id?: string | number };
        id?: string | number;
      }>({
        url: `${config.baseUrl}/api/partner/users/me`,
        method: 'GET',
        domain,
        maxRetries: 0,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Version: PARTNER_API_VERSION,
        },
      });
      const rawId =
        response && typeof response === 'object' && 'data' in response && response.data
          ? response.data.id
          : (response as { id?: string | number } | undefined)?.id;
      const resolved = pickNonEmptyString(rawId);
      if (resolved) {
        writeCache(resolved);
        return resolved;
      }
      return undefined;
    } catch (error) {
      if (error instanceof OlxApiError && (error.statusCode === 403 || error.statusCode === 404)) {
        writeCache(null);
      }
      return undefined;
    }
  }

  /**
   * Lists active direct message conversation threads for the authenticated user.
   */
  public async listThreads(
    domain: OlxDomain = DEFAULT_DOMAIN,
    limit = 20,
    offset = 0
  ): Promise<ListThreadsResult> {
    const config = getDomainConfig(domain);

    return this.authManager.withAuth(domain, async (accessToken, generation) => {
      const response = await this.httpClient.requestJson<PartnerThreadsResponse>({
        url: `${config.baseUrl}/api/partner/threads`,
        method: 'GET',
        domain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Version: PARTNER_API_VERSION,
        },
        searchParams: {
          limit: Math.min(Math.max(limit, 1), 50),
          offset: Math.max(offset, 0),
        },
      });

      const rawThreads = Array.isArray(response.data) ? response.data : [];
      const needsSelfIdCheck = rawThreads.some(
        (thread) =>
          (pickNonEmptyString(thread.interlocutor_id) ??
            pickNonEmptyString(thread.interlocutor?.id)) !== undefined
      );
      const currentUserId = needsSelfIdCheck
        ? await this.resolveCurrentUserId(
            domain,
            accessToken,
            typeof generation === 'number' ? generation : 0
          )
        : undefined;

      const threads = rawThreads.map((thread) => this.normalizeThread(thread, currentUserId));

      return {
        domain,
        totalCount: response.metadata?.total_elements ?? threads.length,
        threads,
      };
    });
  }

  /** Load an attachment using the same session and API version as Partner messages. */
  public async getThreadImage(
    url: string,
    domain: OlxDomain,
    remainingBytes: number
  ): Promise<FetchedImageResult> {
    validateThreadImageRequest(url, domain, remainingBytes);
    return this.authManager.withAuth(domain, (token) => {
      const headers = {
        Authorization: `Bearer ${token}`,
        Version: PARTNER_API_VERSION,
        Accept: 'image/jpeg,image/png,image/webp,image/gif',
      };
      return this.httpClient.fetchThreadImage(url, domain, headers, remainingBytes);
    });
  }

  /**
   * Reads chronological messages within a specific conversation thread (`threadId`),
   * routing U2U conversation UUIDs to `api.chat.{domain}` and numeric IDs to `/api/partner/threads`.
   */
  public async readThread(
    threadId: string,
    domain: OlxDomain = DEFAULT_DOMAIN,
    limit = 50,
    offset = 0
  ): Promise<NormalizedThreadMessagesResult> {
    const config = getDomainConfig(domain);
    const cleanThreadId = threadId.trim();
    if (!cleanThreadId) {
      throw new OlxError('Thread ID cannot be empty.', 'INVALID_PARAMETERS');
    }

    const clampedLimit = Math.min(Math.max(limit, 1), 100);
    const clampedOffset = Math.max(offset, 0);

    if (isUuidThreadId(cleanThreadId)) {
      const chatBaseUrl = `https://api.chat.${domain}`;
      const messagesUrl = `${chatBaseUrl}/api/conversations/${encodeURIComponent(cleanThreadId)}/messages`;

      return this.authManager.withAuth(domain, async (accessToken, generation) => {
        const response = await this.httpClient.requestJson<U2uConversationMessagesResponse>({
          url: messagesUrl,
          method: 'GET',
          domain,
          followRedirect: false,
          headers: {
            ...this.buildU2uChatHeaders(accessToken, domain),
            'X-Api-Version': '2',
          },
          searchParams: {
            offset: clampedOffset,
            limit: clampedLimit,
          },
        });

        if (extractPayloadError(response)) {
          throw new OlxApiError(
            'Chat API message lookup returned an error payload.',
            502,
            messagesUrl
          );
        }

        const rawRows = this.extractU2uMessageRows(response);
        const needsSenderIdLookup = rawRows.some(
          (msg) =>
            classifyExplicitU2uSender(msg) === undefined && extractU2uSenderId(msg) !== undefined
        );

        const currentUserId = needsSenderIdLookup
          ? await this.resolveCurrentUserId(
              domain,
              accessToken,
              typeof generation === 'number' ? generation : 0
            )
          : undefined;

        const messages = rawRows.map((msg) =>
          this.normalizeU2uReadMessage(msg, cleanThreadId, currentUserId)
        );

        return {
          platform: 'olx',
          domain,
          threadId: cleanThreadId,
          messages,
        };
      });
    }

    const response = await this.authManager.withAuth(domain, (accessToken) =>
      this.httpClient.requestJson<PartnerMessagesResponse>({
        url: `${config.baseUrl}/api/partner/threads/${encodeURIComponent(cleanThreadId)}/messages`,
        method: 'GET',
        domain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Version: PARTNER_API_VERSION,
        },
        searchParams: {
          limit: clampedLimit,
          offset: clampedOffset,
        },
      })
    );

    const rawMessages = Array.isArray(response.data) ? response.data : [];
    const messages = rawMessages.map((msg) => this.normalizeMessage(msg, cleanThreadId));

    return {
      platform: 'olx',
      domain,
      threadId: cleanThreadId,
      messages,
    };
  }

  /**
   * Validates and normalizes `sendMessage` / `previewSendMessage` inputs.
   */
  private validateSendMessageInput(
    threadIdOrOptions: string | SendMessageOptions,
    text?: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): ValidatedSendMessageInput {
    const isLegacyArgs = typeof threadIdOrOptions === 'string';
    const rawThreadId = isLegacyArgs ? threadIdOrOptions : threadIdOrOptions.threadId;
    const rawListingId = isLegacyArgs ? undefined : threadIdOrOptions.listingId;
    const rawText = isLegacyArgs ? (text ?? '') : threadIdOrOptions.text;
    const targetDomain = isLegacyArgs ? domain : (threadIdOrOptions.domain ?? DEFAULT_DOMAIN);
    const dryRun = isLegacyArgs ? false : Boolean(threadIdOrOptions.dryRun);

    const cleanText = rawText.trim();
    if (!cleanText) {
      throw new OlxError('Message text cannot be empty.', 'INVALID_PARAMETERS');
    }

    const cleanThreadId = rawThreadId?.trim() || undefined;
    const cleanListingId = rawListingId?.trim() || undefined;
    const rawIdempotencyKey = isLegacyArgs ? undefined : threadIdOrOptions.idempotencyKey;
    if (rawIdempotencyKey !== undefined && !rawIdempotencyKey.trim()) {
      throw new OlxError(
        'idempotency_key cannot be empty or whitespace-only.',
        'INVALID_PARAMETERS'
      );
    }
    const cleanIdempotencyKey = rawIdempotencyKey?.trim() || undefined;

    if (!cleanThreadId && !cleanListingId) {
      throw new OlxError(
        'Either thread_id or listing_id must be provided to send a message.',
        'INVALID_PARAMETERS'
      );
    }

    if (cleanThreadId && cleanListingId) {
      throw new OlxError('Provide either thread_id or listing_id, not both.', 'INVALID_PARAMETERS');
    }

    if (cleanThreadId && cleanIdempotencyKey) {
      throw new OlxError(
        'idempotency_key is only supported for listing_id sends and cannot be used with thread_id.',
        'INVALID_PARAMETERS'
      );
    }

    return {
      cleanThreadId,
      cleanListingId,
      cleanText,
      targetDomain,
      cleanIdempotencyKey,
      dryRun,
    };
  }

  /**
   * Parses a listing ID or OLX HTTPS URL into target domain, resolution target, and embedded numeric ID.
   */
  private parseListingTarget(
    cleanListingId: string,
    defaultDomain: OlxDomain
  ): { effectiveDomain: OlxDomain; resolveTarget: string; rawDirectId?: string | undefined } {
    const parsed = parseListingIdOrUrl(cleanListingId);
    const looksLikeHttpUrl = /^https?:\/\//i.test(cleanListingId);
    if (parsed.url || looksLikeHttpUrl) {
      const validated = validateOlxHttpsUrl(parsed.url ?? cleanListingId);
      const validatedUrl = new URL(validated.url);
      const cleanPathnameUrl = `${validatedUrl.origin}${validatedUrl.pathname}`;
      return {
        effectiveDomain: validated.domain,
        resolveTarget: cleanPathnameUrl,
        rawDirectId: parseListingIdOrUrl(cleanPathnameUrl).numericId,
      };
    }

    return {
      effectiveDomain: defaultDomain,
      resolveTarget: cleanListingId,
      rawDirectId: parsed.numericId,
    };
  }

  /**
   * Builds a strictly read-only dry-run preview of a direct message without refreshing tokens,
   * making network requests, or reading/mutating idempotency caches.
   */
  public async previewSendMessage(options: SendMessageOptions): Promise<SendMessageDryRunResult> {
    const validated = this.validateSendMessageInput({ ...options, dryRun: true });
    return this.executePreviewSendMessage(validated);
  }

  private async executePreviewSendMessage(
    validated: ValidatedSendMessageInput
  ): Promise<SendMessageDryRunResult> {
    const warnings: string[] = [];
    let effectiveDomain: OlxDomain = validated.targetDomain;
    let targetType: 'listing' | 'thread';
    let targetId: string;
    let endpoint: string;

    if (validated.cleanThreadId) {
      targetType = 'thread';
      targetId = validated.cleanThreadId;
      endpoint = isUuidThreadId(validated.cleanThreadId)
        ? `https://api.chat.${effectiveDomain}/api/conversations/${encodeURIComponent(validated.cleanThreadId)}/messages`
        : `${getDomainConfig(effectiveDomain).baseUrl}/api/partner/threads/${encodeURIComponent(validated.cleanThreadId)}/messages`;
    } else {
      targetType = 'listing';
      const parsedTarget = this.parseListingTarget(validated.cleanListingId!, validated.targetDomain);
      effectiveDomain = parsedTarget.effectiveDomain;

      if (parsedTarget.rawDirectId) {
        const validatedOffer = validateNumericOfferId(
          parsedTarget.rawDirectId,
          validated.cleanListingId!
        );
        targetId = validatedOffer.trimmedOfferId;
      } else {
        targetId = parsedTarget.resolveTarget;
        warnings.push(
          'Offer numeric ID is not directly embedded in listing_id and will be resolved from OLX during an actual send.'
        );
      }

      endpoint = `https://api.chat.${effectiveDomain}/api/conversations`;
    }

    const domainConfig = getDomainConfig(effectiveDomain);
    const supportsAuth = domainConfig.supportsAuth;
    if (!supportsAuth) {
      warnings.push(`Authenticated messaging is not supported for domain "${effectiveDomain}".`);
    }

    const authStatus = await this.authManager.getAuthStatus(effectiveDomain);
    const authenticated = authStatus.authenticated;
    if (supportsAuth && !authenticated) {
      warnings.push(
        `Not authenticated for ${effectiveDomain}. Run login_start and login_complete before sending.`
      );
    } else if (supportsAuth && authenticated && authStatus.isExpired && authStatus.hasRefreshToken) {
      warnings.push(
        `Access token for ${effectiveDomain} is expired and will be refreshed using the stored refresh token on actual send.`
      );
    }

    return {
      dryRun: true,
      domain: effectiveDomain,
      targetType,
      targetId,
      endpoint,
      messageText: validated.cleanText,
      ...(validated.cleanIdempotencyKey ? { idempotencyKey: validated.cleanIdempotencyKey } : {}),
      authenticated,
      supportsAuth,
      readyToSend: supportsAuth && authenticated,
      warnings,
    };
  }

  /**
   * Sends a direct text message either in an existing conversation thread (`threadId`)
   * or by initiating/continuing a conversation on an offer (`listingId` or listing URL).
   */
  public async sendMessage(
    threadId: string,
    text: string,
    domain?: OlxDomain
  ): Promise<NormalizedMessage>;
  public async sendMessage(
    options: SendMessageOptions & { dryRun: true }
  ): Promise<SendMessageDryRunResult>;
  public async sendMessage(
    options: SendMessageOptions & { dryRun?: false | undefined }
  ): Promise<NormalizedMessage>;
  public async sendMessage(
    options: SendMessageOptions
  ): Promise<NormalizedMessage | SendMessageDryRunResult>;
  public async sendMessage(
    threadIdOrOptions: string | SendMessageOptions,
    text?: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<NormalizedMessage | SendMessageDryRunResult> {
    const validated = this.validateSendMessageInput(threadIdOrOptions, text, domain);

    if (validated.dryRun) {
      return this.executePreviewSendMessage(validated);
    }

    if (validated.cleanThreadId) {
      return this.sendToExistingThread(
        validated.cleanThreadId,
        validated.cleanText,
        validated.targetDomain
      );
    }

    return this.sendToListingConversation(
      validated.cleanListingId!,
      validated.cleanText,
      validated.targetDomain,
      validated.cleanIdempotencyKey
    );
  }

  /**
   * Sends a direct message to an existing thread, routing U2U conversation UUIDs to
   * `api.chat.{domain}` and Partner numeric IDs to `POST /api/partner/threads/{id}/messages`.
   */
  private async sendToExistingThread(
    cleanThreadId: string,
    cleanText: string,
    domain: OlxDomain
  ): Promise<NormalizedMessage> {
    if (isUuidThreadId(cleanThreadId)) {
      const chatBaseUrl = `https://api.chat.${domain}`;
      const messageUrl = `${chatBaseUrl}/api/conversations/${encodeURIComponent(cleanThreadId)}/messages`;
      const messageId = crypto.randomUUID();

      const response = await this.authManager.withAuth(domain, (accessToken) =>
        this.httpClient.requestJson<U2uChatSendResponse>({
          url: messageUrl,
          method: 'POST',
          domain,
          followRedirect: false,
          headers: this.buildU2uChatHeaders(accessToken, domain),
          json: {
            message: {
              text: cleanText,
              message_id: messageId,
              attachments: [],
            },
          },
        })
      );

      if (extractPayloadError(response)) {
        throw new OlxApiError(
          'Chat API returned an error body with a 2xx status.',
          201,
          messageUrl
        );
      }

      return this.normalizeU2uMessage(response, cleanThreadId, cleanText, messageId);
    }

    const config = getDomainConfig(domain);

    const response = await this.authManager.withAuth(domain, (accessToken) =>
      this.httpClient.requestJson<{ data?: PartnerMessage } | PartnerMessage>({
        url: `${config.baseUrl}/api/partner/threads/${encodeURIComponent(cleanThreadId)}/messages`,
        method: 'POST',
        domain,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Version: PARTNER_API_VERSION,
          'Content-Type': 'application/json',
        },
        json: {
          text: cleanText,
          attachments: [],
        },
      })
    );

    const rawMessage =
      response && typeof response === 'object' && 'data' in response && response.data
        ? response.data
        : (response as PartnerMessage);

    return this.normalizeMessage(
      rawMessage?.id
        ? rawMessage
        : {
            id: `sent-${Date.now()}`,
            thread_id: cleanThreadId,
            text: cleanText,
            created_at: new Date().toISOString(),
            type: 'my',
            is_read: false,
          },
      cleanThreadId
    );
  }

  /**
   * Initiates or continues a U2U Chat API conversation for an offer (`listingId` or URL)
   * at `https://api.chat.{domain}`.
   */
  private async sendToListingConversation(
    cleanListingId: string,
    cleanText: string,
    domain: OlxDomain,
    idempotencyKey?: string
  ): Promise<NormalizedMessage> {
    const { effectiveDomain, resolveTarget, rawDirectId } = this.parseListingTarget(
      cleanListingId,
      domain
    );

    const initialOfferId = rawDirectId
      ? validateNumericOfferId(rawDirectId, cleanListingId)
      : undefined;
    const initiatedGeneration =
      typeof this.authManager.getCredentialGeneration === 'function'
        ? this.authManager.getCredentialGeneration(effectiveDomain)
        : 0;
    const resolvedOffer =
      initialOfferId ??
      validateNumericOfferId(
        await this.adapterRegistry
          .getAdapter(effectiveDomain)
          .resolveOfferId(resolveTarget, effectiveDomain),
        cleanListingId
      );
    if (
      !initialOfferId &&
      typeof this.authManager.getCredentialGeneration === 'function' &&
      this.authManager.getCredentialGeneration(effectiveDomain) !== initiatedGeneration
    ) {
      throw new OlxAuthError(
        `Credentials for ${effectiveDomain} changed during the request. Aborting operation to avoid acting under a replacement account.`
      );
    }
    const cleanIdempotencyKey = idempotencyKey?.trim() || undefined;
    const isKeyed = Boolean(cleanIdempotencyKey);

    const executeListingSend = async (
      operationId: string,
      expectedGeneration: number
    ): Promise<NormalizedMessage> => {
      let cachedExistingThreadId: string | undefined;
      let cachedCreateResponse:
        | { value: U2uChatSendResponse; messageId: string; expiresAt: number }
        | undefined;
      let initialFinalizationKey: string | undefined;

      const messageId: string = crypto.randomUUID();
      let adoptedCreateMessageId: string = messageId;
      let adoptedUncertainReconcile = false;
      let adoptedReconcileThreadId: string | undefined;
      let activeFallbackMessageId: string = crypto.randomUUID();
      let activeFallbackExpiresAt: number | undefined;
      let adoptedFallbackUncertain = false;

      return this.authManager.withAuth(effectiveDomain, async (accessToken, initialGeneration) => {
        const callbackStartGen =
          typeof initialGeneration === 'number'
            ? initialGeneration
            : typeof this.authManager.getCredentialGeneration === 'function'
              ? this.authManager.getCredentialGeneration(effectiveDomain)
              : 0;

        if (callbackStartGen !== expectedGeneration) {
          throw new OlxAuthError(
            `Credentials for ${effectiveDomain} changed during the request. Aborting operation to avoid acting under a replacement account.`
          );
        }

        const { numericOfferId } = resolvedOffer;
        const finalizationKey = `gen-${callbackStartGen}:${effectiveDomain}:${numericOfferId}:${operationId}`;
        initialFinalizationKey ??= finalizationKey;
        const chatBaseUrl = `https://api.chat.${effectiveDomain}`;
        const chatHeaders = this.buildU2uChatHeaders(accessToken, effectiveDomain);

        const sendToExistingConversation = async (
          threadId: string,
          fallbackMsgId: string
        ): Promise<NormalizedMessage> => {
          const fallbackUrl = `${chatBaseUrl}/api/conversations/${encodeURIComponent(threadId)}/messages`;
          let fallbackResponse: U2uChatSendResponse;
          try {
            fallbackResponse = await this.httpClient.requestJson<U2uChatSendResponse>({
              url: fallbackUrl,
              method: 'POST',
              domain: effectiveDomain,
              headers: chatHeaders,
              followRedirect: false,
              json: {
                message: {
                  text: cleanText,
                  message_id: fallbackMsgId,
                  attachments: [],
                },
              },
            });
            if (extractPayloadError(fallbackResponse)) {
              throw new OlxApiError(
                'Chat API returned an error body with a 2xx status on fallback send.',
                201,
                fallbackUrl
              );
            }
          } catch (error) {
            if (isKeyed) {
              const isUncertainFallbackError =
                (error instanceof OlxApiError &&
                  (error.statusCode === 401 ||
                    error.statusCode === 429 ||
                    error.statusCode === 0 ||
                    (error.statusCode >= 200 && error.statusCode < 300) ||
                    error.statusCode >= 500)) ||
                !(error instanceof OlxApiError);

              if (isUncertainFallbackError || adoptedFallbackUncertain) {
                adoptedFallbackUncertain = true;
                const currentFallback = this.pendingFallbackSends.get(finalizationKey);
                if (!currentFallback || currentFallback.fallbackMessageId === fallbackMsgId) {
                  const renewedExpiresAt = Math.max(
                    activeFallbackExpiresAt ?? currentFallback?.expiresAt ?? 0,
                    Date.now() + PENDING_FINALIZATION_TTL_MS
                  );
                  activeFallbackExpiresAt = renewedExpiresAt;
                  this.setPendingFallbackSend(
                    finalizationKey,
                    threadId,
                    fallbackMsgId,
                    cleanText,
                    renewedExpiresAt,
                    true
                  );
                }
              } else if (error.statusCode >= 400 && error.statusCode < 500) {
                const currentFallback = this.pendingFallbackSends.get(finalizationKey);
                if (
                  currentFallback?.fallbackMessageId === fallbackMsgId &&
                  !currentFallback.uncertain
                ) {
                  this.pendingFallbackSends.delete(finalizationKey);
                }
              }
            }

            throw error;
          }

          if (
            isKeyed &&
            this.pendingFallbackSends.get(finalizationKey)?.fallbackMessageId === fallbackMsgId
          ) {
            this.pendingFallbackSends.delete(finalizationKey);
          }
          return this.normalizeU2uMessage(
            fallbackResponse,
            threadId,
            cleanText,
            fallbackMsgId
          );
        };

        if (cachedExistingThreadId === undefined && isKeyed) {
          const pendingFallback = this.getValidBoundedEntry(
            this.pendingFallbackSends,
            finalizationKey
          );
          if (pendingFallback) {
            if (pendingFallback.text !== cleanText) {
              throw new OlxError(
                'Idempotency key was already used with different message text for this listing.',
                'INVALID_PARAMETERS'
              );
            }
            cachedExistingThreadId = pendingFallback.existingThreadId;
            activeFallbackMessageId = pendingFallback.fallbackMessageId;
            activeFallbackExpiresAt = pendingFallback.expiresAt;
            if (pendingFallback.uncertain === true) {
              adoptedFallbackUncertain = true;
            }
          }
        }

        if (cachedExistingThreadId !== undefined) {
          return sendToExistingConversation(cachedExistingThreadId, activeFallbackMessageId);
        }

        const deleteIfOwned = (key: string | undefined, ownerMsgId: string): void => {
          if (key !== undefined && this.pendingFinalizations.get(key)?.messageId === ownerMsgId) {
            this.pendingFinalizations.delete(key);
          }
        };

        const clearPendingFinalizationKeys = (ownerMsgId: string): void => {
          deleteIfOwned(finalizationKey, ownerMsgId);
          deleteIfOwned(initialFinalizationKey, ownerMsgId);
        };

        const finalizeCreateResponse = async (
          createResponse: U2uChatSendResponse,
          msgId: string,
          expiresAt?: number
        ): Promise<NormalizedMessage> => {
          const extractedThreadId = this.extractConversationThreadId(createResponse);
          if (extractedThreadId) {
            clearPendingFinalizationKeys(msgId);
            return this.normalizeU2uMessage(createResponse, extractedThreadId, cleanText, msgId);
          }

          if (initialFinalizationKey !== undefined && initialFinalizationKey !== finalizationKey) {
            deleteIfOwned(initialFinalizationKey, msgId);
          }
          this.setPendingFinalization(
            finalizationKey,
            createResponse,
            msgId,
            cleanText,
            expiresAt ?? cachedCreateResponse?.expiresAt
          );

          const resolvedThreadId = await this.lookupExistingConversationId(
            chatBaseUrl,
            effectiveDomain,
            chatHeaders,
            numericOfferId
          );

          if (!resolvedThreadId) {
            throw new OlxApiError(
              'Chat API response did not include a conversation thread ID.',
              502,
              `${chatBaseUrl}/api/conversations`
            );
          }

          clearPendingFinalizationKeys(msgId);
          return this.normalizeU2uMessage(createResponse, resolvedThreadId, cleanText, msgId);
        };

        if (cachedCreateResponse === undefined) {
          const pending = this.getPendingFinalization(finalizationKey);
          if (pending) {
            if (pending.text !== cleanText) {
              throw new OlxError(
                'Idempotency key was already used with different message text for this listing.',
                'INVALID_PARAMETERS'
              );
            }
            cachedCreateResponse = {
              value: pending.response,
              messageId: pending.messageId,
              expiresAt: pending.expiresAt,
            };
          }
        }

        let activeMessageId = cachedCreateResponse?.messageId ?? adoptedCreateMessageId;
        if (cachedCreateResponse !== undefined) {
          adoptedCreateMessageId = activeMessageId;
        }

        if (cachedCreateResponse !== undefined) {
          return finalizeCreateResponse(
            cachedCreateResponse.value,
            activeMessageId,
            cachedCreateResponse.expiresAt
          );
        }

        const deleteCreateAttemptIfOwned = (ownerMsgId: string): void => {
          if (
            isKeyed &&
            this.pendingCreateAttempts.get(finalizationKey)?.messageId === ownerMsgId
          ) {
            this.pendingCreateAttempts.delete(finalizationKey);
          }
        };

        if (isKeyed) {
          const existingAttempt = this.getValidBoundedEntry(
            this.pendingCreateAttempts,
            finalizationKey
          );
          if (existingAttempt) {
            if (existingAttempt.text !== cleanText) {
              throw new OlxError(
                'Idempotency key was already used with different message text for this listing.',
                'INVALID_PARAMETERS'
              );
            }
            activeMessageId = existingAttempt.messageId;
            adoptedCreateMessageId = activeMessageId;
            if (existingAttempt.status === 'uncertain') {
              adoptedUncertainReconcile = true;
            }
          }

          if (adoptedUncertainReconcile) {
            const renewUncertainCreateAttempt = (): void => {
              const currentAttempt = this.pendingCreateAttempts.get(finalizationKey);
              if (!currentAttempt || currentAttempt.messageId === activeMessageId) {
                const freshExpiresAt = Date.now() + PENDING_FINALIZATION_TTL_MS;
                this.setPendingCreateAttempt(
                  finalizationKey,
                  activeMessageId,
                  'uncertain',
                  cleanText,
                  currentAttempt
                    ? Math.max(currentAttempt.expiresAt, freshExpiresAt)
                    : freshExpiresAt
                );
              }
            };

            let resolvedThreadId: string | undefined;
            try {
              resolvedThreadId =
                adoptedReconcileThreadId ??
                (await this.lookupExistingConversationId(
                  chatBaseUrl,
                  effectiveDomain,
                  chatHeaders,
                  numericOfferId
                ));
            } catch (error) {
              renewUncertainCreateAttempt();
              throw error;
            }

            if (resolvedThreadId) {
              adoptedReconcileThreadId = resolvedThreadId;
              let confirmedMsg: U2uChatMessagePayload | undefined;
              try {
                confirmedMsg = await this.confirmCreatedMessageInConversation(
                  chatBaseUrl,
                  effectiveDomain,
                  chatHeaders,
                  resolvedThreadId,
                  activeMessageId
                );
              } catch (error) {
                renewUncertainCreateAttempt();
                throw error;
              }
              if (confirmedMsg) {
                deleteCreateAttemptIfOwned(activeMessageId);
                return this.normalizeU2uMessage(
                  confirmedMsg,
                  resolvedThreadId,
                  cleanText,
                  activeMessageId
                );
              }
              renewUncertainCreateAttempt();
              throw new OlxApiError(
                `Conversation ${resolvedThreadId} exists for offer ${numericOfferId}, but message ${activeMessageId} could not be confirmed; keeping operation uncertain.`,
                502,
                `${chatBaseUrl}/api/conversations/${encodeURIComponent(resolvedThreadId)}/messages`
              );
            }
            adoptedUncertainReconcile = false;
            this.setPendingCreateAttempt(
              finalizationKey,
              activeMessageId,
              'in_progress',
              cleanText,
              Date.now() + PENDING_FINALIZATION_TTL_MS
            );
          } else if (!existingAttempt) {
            this.setPendingCreateAttempt(
              finalizationKey,
              activeMessageId,
              'in_progress',
              cleanText,
              Date.now() + PENDING_FINALIZATION_TTL_MS
            );
          }
        }

        let rawResponse: U2uChatSendResponse;
        try {
          rawResponse = await this.httpClient.requestJson<U2uChatSendResponse>({
            url: `${chatBaseUrl}/api/conversations`,
            method: 'POST',
            domain: effectiveDomain,
            headers: chatHeaders,
            followRedirect: false,
            json: {
              ad_id: numericOfferId,
              message: {
                text: cleanText,
                message_id: activeMessageId,
                attachments: [],
              },
            },
          });
          if (extractPayloadError(rawResponse)) {
            throw new OlxApiError(
              'Chat API returned an error body with a 2xx status.',
              201,
              `${chatBaseUrl}/api/conversations`
            );
          }
        } catch (error) {
          if (
            error instanceof OlxApiError &&
            (error.statusCode === 400 || error.statusCode === 409 || error.statusCode === 422)
          ) {
            deleteCreateAttemptIfOwned(activeMessageId);
            const existingThreadId = await this.lookupExistingConversationId(
              chatBaseUrl,
              effectiveDomain,
              chatHeaders,
              numericOfferId
            );
            if (!existingThreadId) {
              throw error;
            }

            cachedExistingThreadId = existingThreadId;
            if (isKeyed) {
              activeFallbackExpiresAt ??= Date.now() + PENDING_FINALIZATION_TTL_MS;
              this.setPendingFallbackSend(
                finalizationKey,
                existingThreadId,
                activeFallbackMessageId,
                cleanText,
                activeFallbackExpiresAt
              );
            }
            return sendToExistingConversation(existingThreadId, activeFallbackMessageId);
          }

          if (error instanceof OlxApiError && error.statusCode === 401) {
            throw error;
          }

          if (
            !(error instanceof OlxApiError) ||
            error.statusCode === 0 ||
            (error.statusCode >= 200 && error.statusCode < 300) ||
            error.statusCode >= 500
          ) {
            if (isKeyed) {
              const currentAttempt = this.pendingCreateAttempts.get(finalizationKey);
              const freshExpiresAt = Date.now() + PENDING_FINALIZATION_TTL_MS;
              if (!currentAttempt || currentAttempt.messageId === activeMessageId) {
                this.setPendingCreateAttempt(
                  finalizationKey,
                  activeMessageId,
                  'uncertain',
                  cleanText,
                  currentAttempt
                    ? Math.max(currentAttempt.expiresAt, freshExpiresAt)
                    : freshExpiresAt
                );
              }
            }
          } else if (error.statusCode >= 400 && error.statusCode < 500) {
            deleteCreateAttemptIfOwned(activeMessageId);
          }

          throw error;
        }

        deleteCreateAttemptIfOwned(activeMessageId);
        cachedCreateResponse = {
          value: rawResponse,
          messageId: activeMessageId,
          expiresAt: Date.now() + PENDING_FINALIZATION_TTL_MS,
        };
        return finalizeCreateResponse(
          rawResponse,
          activeMessageId,
          cachedCreateResponse.expiresAt
        );
      });
    };

    if (!cleanIdempotencyKey) {
      return executeListingSend(crypto.randomUUID(), initiatedGeneration);
    }

    const operationKey = `gen-${initiatedGeneration}:${effectiveDomain}:${resolvedOffer.numericOfferId}:${cleanIdempotencyKey}`;
    const completed = this.getCompletedIdempotentSend(operationKey);
    const pendingFallback = this.getValidBoundedEntry(this.pendingFallbackSends, operationKey);
    const pendingFinalization = this.getPendingFinalization(operationKey);
    const pendingCreateAttempt = this.getValidBoundedEntry(this.pendingCreateAttempts, operationKey);

    for (const entry of [
      completed,
      pendingFallback,
      pendingFinalization,
      pendingCreateAttempt,
    ]) {
      if (entry && entry.text !== cleanText) {
        throw new OlxError(
          'Idempotency key was already used with different message text for this listing.',
          'INVALID_PARAMETERS'
        );
      }
    }

    if (completed) {
      return this.cloneNormalizedMessage(completed.result);
    }

    const existingInFlight = this.inFlightOperations.get(operationKey);
    if (existingInFlight) {
      if (existingInFlight.text !== cleanText) {
        throw new OlxError(
          'Idempotency key was already used with different message text for this listing.',
          'INVALID_PARAMETERS'
        );
      }
      return existingInFlight.promise.then((res) => this.cloneNormalizedMessage(res));
    }

    let trackedPromise!: Promise<NormalizedMessage>;
    trackedPromise = executeListingSend(cleanIdempotencyKey, initiatedGeneration)
      .then((result) => {
        this.setCompletedIdempotentSend(operationKey, cleanText, result);
        return result;
      })
      .finally(() => {
        const current = this.inFlightOperations.get(operationKey);
        if (current?.promise === trackedPromise) {
          this.inFlightOperations.delete(operationKey);
        }
      });
    this.inFlightOperations.set(operationKey, {
      text: cleanText,
      promise: trackedPromise,
    });
    return trackedPromise;
  }

  /**
   * Retrieves a non-expired bounded cache entry, deleting it if expired.
   */
  private getValidBoundedEntry<T extends { expiresAt: number }>(
    map: Map<string, T>,
    key: string
  ): T | undefined {
    const entry = map.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      map.delete(key);
      return undefined;
    }
    return entry;
  }

  /**
   * Prunes expired entries from `map` and evicts the oldest remaining entry only if still at capacity.
   */
  private pruneAndEvictForSet<T extends { expiresAt: number }>(
    map: Map<string, T>,
    key: string,
    now: number
  ): void {
    for (const [existingKey, existingEntry] of map.entries()) {
      if (existingEntry.expiresAt <= now) {
        map.delete(existingKey);
      }
    }
    if (!map.has(key) && map.size >= PENDING_FINALIZATION_MAX_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) {
        map.delete(oldestKey);
      }
    }
  }

  /**
   * Retrieves a non-expired completed idempotent send entry, pruning expired entries.
   */
  private getCompletedIdempotentSend(
    key: string
  ): { text: string; result: NormalizedMessage; expiresAt: number } | undefined {
    return this.getValidBoundedEntry(this.completedIdempotentSends, key);
  }

  /**
   * Returns a shallow-cloned `NormalizedMessage` with cloned attachment entries
   * so caller mutations cannot corrupt cached idempotent results.
   */
  private cloneNormalizedMessage(msg: NormalizedMessage): NormalizedMessage {
    return {
      ...msg,
      attachments: msg.attachments.map((attachment) => ({ ...attachment })),
    };
  }

  /**
   * Stores a completed idempotent send entry with TTL pruning and bounded capacity.
   */
  private setCompletedIdempotentSend(key: string, text: string, result: NormalizedMessage): void {
    const now = Date.now();
    this.pruneAndEvictForSet(this.completedIdempotentSends, key, now);
    this.completedIdempotentSends.set(key, {
      text,
      result: this.cloneNormalizedMessage(result),
      expiresAt: now + PENDING_FINALIZATION_TTL_MS,
    });
  }

  /**
   * Stores a pending fallback send entry with TTL pruning and bounded capacity.
   */
  private setPendingFallbackSend(
    key: string,
    existingThreadId: string,
    fallbackMessageId: string,
    text: string,
    expiresAt = Date.now() + PENDING_FINALIZATION_TTL_MS,
    uncertain = false
  ): void {
    const now = Date.now();
    if (expiresAt <= now) {
      if (this.pendingFallbackSends.get(key)?.fallbackMessageId === fallbackMessageId) {
        this.pendingFallbackSends.delete(key);
      }
      return;
    }

    this.pruneAndEvictForSet(this.pendingFallbackSends, key, now);
    this.pendingFallbackSends.set(key, {
      existingThreadId,
      fallbackMessageId,
      text,
      expiresAt,
      ...(uncertain ? { uncertain: true } : {}),
    });
  }

  /**
   * Stores a pending create attempt entry with TTL pruning and bounded capacity.
   */
  private setPendingCreateAttempt(
    key: string,
    messageId: string,
    status: 'in_progress' | 'uncertain',
    text: string,
    expiresAt = Date.now() + PENDING_FINALIZATION_TTL_MS
  ): void {
    const now = Date.now();
    if (expiresAt <= now) {
      if (this.pendingCreateAttempts.get(key)?.messageId === messageId) {
        this.pendingCreateAttempts.delete(key);
      }
      return;
    }

    this.pruneAndEvictForSet(this.pendingCreateAttempts, key, now);
    this.pendingCreateAttempts.set(key, {
      messageId,
      status,
      text,
      expiresAt,
    });
  }

  /**
   * Retrieves a non-expired pending finalization entry, pruning expired entries.
   */
  private getPendingFinalization(key: string): PendingFinalizationEntry | undefined {
    return this.getValidBoundedEntry(this.pendingFinalizations, key);
  }

  /**
   * Stores a pending finalization entry with TTL pruning and bounded capacity.
   */
  private setPendingFinalization(
    key: string,
    response: U2uChatSendResponse,
    messageId: string,
    text: string,
    expiresAt = Date.now() + PENDING_FINALIZATION_TTL_MS
  ): void {
    const now = Date.now();
    if (expiresAt <= now) {
      if (this.pendingFinalizations.get(key)?.messageId === messageId) {
        this.pendingFinalizations.delete(key);
      }
      return;
    }

    this.pruneAndEvictForSet(this.pendingFinalizations, key, now);
    this.pendingFinalizations.set(key, {
      response,
      messageId,
      text,
      expiresAt,
    });
  }

  /**
   * Looks up an existing U2U conversation ID for `numericOfferId` via `GET /api/conversations`.
   */
  private async lookupExistingConversationId(
    chatBaseUrl: string,
    domain: OlxDomain,
    chatHeaders: Record<string, string>,
    numericOfferId: number
  ): Promise<string | undefined> {
    const lookup = await this.httpClient.requestJson<U2uConversationsLookupResponse>({
      url: `${chatBaseUrl}/api/conversations`,
      method: 'GET',
      domain,
      followRedirect: false,
      headers: {
        ...chatHeaders,
        'X-Api-Version': '2',
      },
      searchParams: {
        ad_id: numericOfferId,
        offset: 0,
        limit: 40,
      },
    });

    if (
      extractPayloadError(lookup) ||
      !lookup ||
      typeof lookup !== 'object' ||
      !Array.isArray(lookup.data)
    ) {
      throw new OlxApiError(
        'Chat API conversation lookup returned an error or invalid envelope.',
        502,
        `${chatBaseUrl}/api/conversations`
      );
    }

    const rows = lookup.data;
    if (rows.length === 0) {
      return undefined;
    }

    for (const row of rows) {
      if (row && (typeof row.id === 'string' || typeof row.id === 'number')) {
        const trimmed = String(row.id).trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
      }
    }

    throw new OlxApiError(
      'Chat API conversation lookup returned rows without a valid conversation ID.',
      502,
      `${chatBaseUrl}/api/conversations`
    );
  }

  /**
   * Extracts message rows from flexible U2U Chat API list/envelope shapes.
   */
  private extractU2uMessageRows(response: U2uConversationMessagesResponse): U2uChatMessagePayload[] {
    if (Array.isArray(response)) {
      return response;
    }
    if (Array.isArray(response?.data)) {
      return response.data;
    }
    if (Array.isArray(response?.messages)) {
      return response.messages;
    }
    if (response?.data && !Array.isArray(response.data) && Array.isArray(response.data.messages)) {
      return response.data.messages;
    }
    return [];
  }

  /**
   * Confirms whether a previously attempted message (`expectedMessageId`) exists
   * in `threadId` via `GET /api/conversations/{threadId}/messages`.
   */
  private async confirmCreatedMessageInConversation(
    chatBaseUrl: string,
    domain: OlxDomain,
    chatHeaders: Record<string, string>,
    threadId: string,
    expectedMessageId: string
  ): Promise<U2uChatMessagePayload | undefined> {
    const response = await this.httpClient.requestJson<U2uConversationMessagesResponse>({
      url: `${chatBaseUrl}/api/conversations/${encodeURIComponent(threadId)}/messages`,
      method: 'GET',
      domain,
      followRedirect: false,
      headers: {
        ...chatHeaders,
        'X-Api-Version': '2',
      },
      searchParams: {
        offset: 0,
        limit: 20,
      },
    });

    if (extractPayloadError(response)) {
      throw new OlxApiError(
        'Chat API message lookup returned an error payload.',
        502,
        `${chatBaseUrl}/api/conversations/${encodeURIComponent(threadId)}/messages`
      );
    }

    const rows = this.extractU2uMessageRows(response);

    for (const msg of rows) {
      if (
        msg &&
        typeof msg === 'object' &&
        (String(msg.message_id ?? '') === expectedMessageId ||
          String(msg.id ?? '') === expectedMessageId)
      ) {
        return msg;
      }
    }
    return undefined;
  }

  /**
   * Extracts a real conversation thread ID from a `POST /api/conversations` response,
   * never falling back to a message ID or offer ID.
   */
  private extractConversationThreadId(
    rawResponse: { data?: U2uChatMessagePayload } | U2uChatMessagePayload
  ): string | undefined {
    const payload =
      rawResponse && typeof rawResponse === 'object' && 'data' in rawResponse && rawResponse.data
        ? rawResponse.data
        : (rawResponse as U2uChatMessagePayload);

    if (!payload || typeof payload !== 'object') {
      return undefined;
    }

    const explicitThreadId = payload.conversation_id ?? payload.thread_id;
    if (explicitThreadId !== undefined && explicitThreadId !== null) {
      const trimmed = String(explicitThreadId).trim();
      if (trimmed) {
        return trimmed;
      }
    }

    const isConversationObject =
      Array.isArray(payload.messages) ||
      payload.context !== undefined ||
      payload.respondent !== undefined;
    if (isConversationObject && payload.id !== undefined && payload.id !== null) {
      const trimmed = String(payload.id).trim();
      if (trimmed) {
        return trimmed;
      }
    }

    return undefined;
  }

  /**
   * Determines whether a U2U message has been read from either `read_at` or `is_read`.
   */
  private isU2uMessageRead(readAt: unknown, isRead: unknown): boolean {
    return (
      (typeof readAt === 'string' ? readAt.trim().length > 0 : Boolean(readAt)) || Boolean(isRead)
    );
  }

  /**
   * Normalizes either a U2U conversation envelope (`{ data: { id, messages: [...] } }`)
   * or a direct U2U message envelope (`{ data: { id, conversation_id, text, ... } }`).
   */
  private normalizeU2uMessage(
    rawResponse: { data?: U2uChatMessagePayload } | U2uChatMessagePayload,
    fallbackThreadId: string,
    fallbackText: string,
    fallbackMessageId?: string
  ): NormalizedMessage {
    const payload =
      rawResponse && typeof rawResponse === 'object' && 'data' in rawResponse && rawResponse.data
        ? rawResponse.data
        : (rawResponse as U2uChatMessagePayload);

    const threadId = this.extractConversationThreadId(rawResponse) ?? fallbackThreadId;

    if (payload && Array.isArray(payload.messages)) {
      const lastMsg = payload.messages[payload.messages.length - 1];
      const lastMsgId = pickNonEmptyString(lastMsg?.id);
      return {
        id:
          (lastMsgId && lastMsgId !== threadId ? lastMsgId : undefined) ??
          pickNonEmptyString(lastMsg?.message_id) ??
          fallbackMessageId ??
          `sent-${Date.now()}`,
        threadId,
        sender: 'me',
        text: lastMsg?.text ?? fallbackText,
        createdAt: lastMsg?.created_at ?? new Date().toISOString(),
        isRead: this.isU2uMessageRead(lastMsg?.read_at, lastMsg?.is_read),
        attachments: this.mapAttachments(lastMsg?.attachments),
      };
    }

    const isConversationObject = Boolean(
      payload &&
        typeof payload === 'object' &&
        (payload.context !== undefined || payload.respondent !== undefined)
    );
    const payloadId = pickNonEmptyString(payload?.id);
    const distinctPayloadId = payloadId && payloadId !== threadId ? payloadId : undefined;
    const id =
      (isConversationObject
        ? pickNonEmptyString(payload?.message_id)
        : (distinctPayloadId ?? pickNonEmptyString(payload?.message_id))) ??
      fallbackMessageId ??
      `sent-${Date.now()}`;

    return {
      id,
      threadId,
      sender: 'me',
      text: payload?.text ?? fallbackText,
      createdAt: payload?.created_at ?? new Date().toISOString(),
      isRead: this.isU2uMessageRead(payload?.read_at, payload?.is_read),
      attachments: this.mapAttachments(payload?.attachments),
    };
  }

  /**
   * Normalizes a single historical message row fetched from `GET /api/conversations/{uuid}/messages`.
   */
  private normalizeU2uReadMessage(
    msg: U2uChatMessagePayload,
    defaultThreadId: string,
    currentUserId?: string
  ): NormalizedMessage {
    const explicitSender = classifyExplicitU2uSender(msg);
    let sender: 'me' | 'interlocutor' | 'system' = explicitSender ?? 'interlocutor';
    if (explicitSender === undefined) {
      const authorId = extractU2uSenderId(msg);
      if (authorId && currentUserId) {
        sender = authorId === currentUserId ? 'me' : 'interlocutor';
      }
    }

    const threadId =
      pickNonEmptyString(msg.conversation_id) ??
      pickNonEmptyString(msg.thread_id) ??
      defaultThreadId;
    const rawId = pickNonEmptyString(msg.id);
    const id =
      (rawId && rawId !== threadId ? rawId : undefined) ??
      pickNonEmptyString(msg.message_id) ??
      '';

    return {
      id,
      threadId,
      sender,
      text: msg.text ?? '',
      createdAt: msg.created_at ?? '',
      isRead: this.isU2uMessageRead(msg.read_at, msg.is_read),
      attachments: this.mapAttachments(msg.attachments),
    };
  }

  /**
   * Safely normalizes message attachments, omitting `name` when missing or non-string.
   */
  private mapAttachments(raw: unknown): Array<{ name?: string; url: string }> {
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .filter(
        (a): a is { name?: unknown; url: string } =>
          Boolean(a && typeof a === 'object' && typeof (a as { url?: unknown }).url === 'string')
      )
      .map((a) => ({
        ...(typeof a.name === 'string' ? { name: a.name } : {}),
        url: a.url,
      }));
  }

  /**
   * Normalizes a raw `PartnerThread` into a `NormalizedThreadSummary`, omitting misleading
   * `interlocutorId`/`interlocutorName` when `interlocutor_id` echoes `currentUserId`.
   */
  private normalizeThread(
    thread: PartnerThread,
    currentUserId?: string
  ): NormalizedThreadSummary {
    const candidateInterlocutorId =
      pickNonEmptyString(thread.interlocutor_id) ?? pickNonEmptyString(thread.interlocutor?.id);
    const isSelfInterlocutor = Boolean(
      currentUserId && candidateInterlocutorId && candidateInterlocutorId === currentUserId
    );

    return {
      id: pickNonEmptyString(thread.id) ?? '',
      listingId: pickNonEmptyString(thread.advert_id),
      interlocutorId: isSelfInterlocutor ? undefined : candidateInterlocutorId,
      interlocutorName: isSelfInterlocutor ? undefined : pickNonEmptyString(thread.interlocutor?.name),
      unreadCount: thread.unread_count ?? 0,
      totalCount: thread.total_count,
      createdAt: thread.created_at,
      updatedAt: thread.updated_at,
      isFavourite: thread.is_favourite,
      lastMessagePreview: thread.last_message?.text,
    };
  }

  /**
   * Normalizes a raw `PartnerMessage` into a `NormalizedMessage`.
   */
  private normalizeMessage(msg: PartnerMessage, defaultThreadId: string): NormalizedMessage {
    let sender: 'me' | 'interlocutor' | 'system' = 'interlocutor';
    if (msg.type === 'my' || msg.type === 'sent') {
      sender = 'me';
    } else if (msg.type === 'system') {
      sender = 'system';
    }

    return {
      id: String(msg.id),
      threadId: msg.thread_id !== undefined ? String(msg.thread_id) : defaultThreadId,
      sender,
      text: msg.text ?? '',
      createdAt: msg.created_at ?? '',
      isRead: Boolean(msg.is_read),
      attachments: this.mapAttachments(msg.attachments),
    };
  }
}
