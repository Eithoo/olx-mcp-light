/**
 * @fileoverview Authenticated Direct Messaging & Chat service for OLX marketplaces.
 *
 * Interacts with the OLX Partner Messaging API v2.0 (`Version: 2.0` header):
 * - `GET /api/partner/threads` (list active conversation threads and unread counts)
 * - `GET /api/partner/threads/{threadId}/messages` (read chronological message history)
 * - `POST /api/partner/threads/{threadId}/messages` (send direct message in thread)
 */

import type { AuthManager } from '../auth/manager.js';
import { DEFAULT_DOMAIN, getDomainConfig, type OlxDomain } from '../config/domains.js';
import type { OlxHttpClient } from '../http/client.js';
import { OlxError } from '../http/errors.js';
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
 * Service managing buyer/seller chat threads and direct messages.
 */
export class MessagingService {
  private readonly httpClient: OlxHttpClient;
  private readonly authManager: AuthManager;

  constructor(httpClient: OlxHttpClient, authManager: AuthManager) {
    this.httpClient = httpClient;
    this.authManager = authManager;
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

    const response = await this.authManager.withAuth(domain, (accessToken) =>
      this.httpClient.requestJson<PartnerThreadsResponse>({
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
      })
    );

    const rawThreads = Array.isArray(response.data) ? response.data : [];
    const threads = rawThreads.map((thread) => this.normalizeThread(thread));

    return {
      domain,
      totalCount: response.metadata?.total_elements ?? threads.length,
      threads,
    };
  }

  /**
   * Reads chronological messages within a specific conversation thread (`threadId`).
   */
  public async readThread(
    threadId: string,
    domain: OlxDomain = DEFAULT_DOMAIN,
    limit = 50,
    offset = 0
  ): Promise<NormalizedThreadMessagesResult> {
    const config = getDomainConfig(domain);
    const cleanThreadId = threadId.trim();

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
          limit: Math.min(Math.max(limit, 1), 100),
          offset: Math.max(offset, 0),
        },
      })
    );

    const rawMessages = Array.isArray(response.data) ? response.data : [];
    const messages = rawMessages.map((msg) => this.normalizeMessage(msg, cleanThreadId));

    return {
      domain,
      threadId: cleanThreadId,
      messages,
    };
  }

  /**
   * Sends a direct text message in an existing conversation thread (`threadId`).
   */
  public async sendMessage(
    threadId: string,
    text: string,
    domain: OlxDomain = DEFAULT_DOMAIN
  ): Promise<NormalizedMessage> {
    const config = getDomainConfig(domain);
    const cleanThreadId = threadId.trim();
    const cleanText = text.trim();

    if (!cleanText) {
      throw new OlxError('Message text cannot be empty.', 'INVALID_PARAMETERS');
    }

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
   * Normalizes a raw `PartnerThread` into a `NormalizedThreadSummary`.
   */
  private normalizeThread(thread: PartnerThread): NormalizedThreadSummary {
    return {
      id: String(thread.id),
      listingId: thread.advert_id !== undefined ? String(thread.advert_id) : undefined,
      interlocutorId:
        thread.interlocutor_id !== undefined
          ? String(thread.interlocutor_id)
          : thread.interlocutor?.id !== undefined
            ? String(thread.interlocutor.id)
            : undefined,
      interlocutorName: thread.interlocutor?.name,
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
      attachments: (msg.attachments ?? []).map((attachment) => ({
        name: attachment.name,
        url: attachment.url,
      })),
    };
  }
}
