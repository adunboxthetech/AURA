import type {
  ApiErrorBody,
  AuditSummary,
  AuthSessionResponse,
  Conversation,
  CreateAuditAccepted,
  CreateAuditRequestBody,
  CurriculumAudit,
  DemoSessionResponse,
  DocType,
  HealthResponse,
  MessagesPageResponse,
  QuestionRequestBody,
  QuestionSseEvent,
  SourceDeleteAccepted,
  SourceDocument,
  Workspace,
} from '../types/contracts';
import { parseSseBuffer } from '../utils/validation';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly requestId: string;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    body: ApiErrorBody,
    retryAfterSeconds?: number,
  ) {
    super(body.message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = body.code;
    this.retryable = body.retryable;
    this.requestId = body.request_id;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = body.details;
  }
}

export interface UploadSourceOptions {
  /** Optional offline demo simulation hint (ignored by live HTTP backend). */
  simulateOcrPages?: number;
  simulateFailure?: boolean;
}

export interface AuraApiClient {
  readonly isOfflineDemo: boolean;

  /* Health & Sessions */
  getHealth(): Promise<HealthResponse>;
  getDemoSession(): Promise<DemoSessionResponse>;
  getAuthSession(): Promise<AuthSessionResponse | null>;

  /* Neon Auth client boundary */
  signInWithEmail(email: string, password: string): Promise<AuthSessionResponse>;
  signUpWithEmail(email: string, password: string): Promise<AuthSessionResponse>;
  signOut(): Promise<void>;

  /* Workspaces */
  listWorkspaces(): Promise<{ items: Workspace[] }>;
  createWorkspace(name: string): Promise<Workspace>;
  getWorkspace(workspaceId: string): Promise<Workspace>;
  renameWorkspace(workspaceId: string, name: string): Promise<Workspace>;
  deleteWorkspace(workspaceId: string): Promise<void>;

  /* Sources */
  listSources(workspaceId: string): Promise<{ items: SourceDocument[] }>;
  getSource(workspaceId: string, sourceId: string): Promise<SourceDocument>;
  uploadSource(
    workspaceId: string,
    file: File,
    docType: DocType,
    options?: UploadSourceOptions,
  ): Promise<SourceDocument>;
  retrySource(workspaceId: string, sourceId: string): Promise<SourceDocument>;
  deleteSource(workspaceId: string, sourceId: string): Promise<SourceDeleteAccepted>;
  getSourceFileData(workspaceId: string, sourceId: string): Promise<Uint8Array>;
  getUserQuotaUsage(): Promise<{ sourceCount: number; storageBytes: number }>;

  /* Conversations & Messages */
  listConversations(workspaceId: string): Promise<{ items: Conversation[] }>;
  createConversation(workspaceId: string, title?: string | null): Promise<Conversation>;
  deleteConversation(workspaceId: string, conversationId: string): Promise<void>;
  listMessages(
    workspaceId: string,
    conversationId: string,
    params?: { limit?: number; before?: string },
  ): Promise<MessagesPageResponse>;
  deleteUserMessage(
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<void>;

  /* Q&A SSE Stream */
  streamQuestion(
    workspaceId: string,
    body: QuestionRequestBody,
    onEvent: (event: QuestionSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void>;

  /* Curriculum Audit */
  listCurriculumAudits(workspaceId: string): Promise<{ items: AuditSummary[] }>;
  getCurriculumAudit(workspaceId: string, auditId: string): Promise<CurriculumAudit>;
  createCurriculumAudit(
    workspaceId: string,
    body: CreateAuditRequestBody,
  ): Promise<CreateAuditAccepted>;
}

/**
 * Production HTTP client implementing CONTRACTS.md REST & SSE paths.
 * Activated when VITE_OFFLINE_DEMO_MODE is false and VITE_API_BASE_URL is set.
 */
export class HttpAuraApiClient implements AuraApiClient {
  readonly isOfflineDemo = false;
  private readonly baseUrl: string;
  private accessToken: string | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  setAccessToken(token: string | null): void {
    this.accessToken = token;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    return headers;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.buildHeaders(
        init.body instanceof FormData
          ? (init.headers as Record<string, string> | undefined)
          : {
              'Content-Type': 'application/json',
              ...(init.headers as Record<string, string> | undefined),
            },
      ),
    });

    if (response.status === 204) {
      return undefined as T;
    }

    if (!response.ok) {
      const retryAfterRaw = response.headers.get('Retry-After');
      const retryAfter = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : undefined;
      let errBody: ApiErrorBody = {
        code: `HTTP_${response.status}`,
        message: response.statusText || 'Request failed.',
        retryable: response.status >= 500 || response.status === 429,
        request_id: 'unknown',
      };
      try {
        const parsed = await response.json();
        if (parsed?.error) {
          errBody = parsed.error;
        }
      } catch {
        // Use default envelope
      }
      throw new ApiClientError(
        response.status,
        errBody,
        Number.isFinite(retryAfter) ? retryAfter : undefined,
      );
    }

    return (await response.json()) as T;
  }

  getHealth(): Promise<HealthResponse> {
    return this.requestJson('/health');
  }

  getDemoSession(): Promise<DemoSessionResponse> {
    return this.requestJson('/demo/session');
  }

  async getAuthSession(): Promise<AuthSessionResponse | null> {
    if (!this.accessToken) return null;
    try {
      return await this.requestJson<AuthSessionResponse>('/auth/session');
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        return null;
      }
      throw err;
    }
  }

  async signInWithEmail(email: string, password: string): Promise<AuthSessionResponse> {
    const neonUrl = import.meta.env.VITE_NEON_AUTH_URL as string | undefined;
    if (!neonUrl) {
      throw new ApiClientError(503, {
        code: 'NEON_AUTH_NOT_CONFIGURED',
        message: 'VITE_NEON_AUTH_URL is not configured for live authentication.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    const res = await fetch(`${neonUrl.replace(/\/+$/, '')}/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      throw new ApiClientError(res.status, {
        code: 'AUTH_FAILED',
        message: 'Sign in failed. Verify your email and password.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    const data = await res.json();
    if (data?.token) {
      this.setAccessToken(data.token);
    }
    const session = await this.getAuthSession();
    if (!session) {
      throw new ApiClientError(401, {
        code: 'SESSION_INVALID',
        message: 'Unable to validate Neon Auth session.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    return session;
  }

  async signUpWithEmail(email: string, password: string): Promise<AuthSessionResponse> {
    const neonUrl = import.meta.env.VITE_NEON_AUTH_URL as string | undefined;
    if (!neonUrl) {
      throw new ApiClientError(503, {
        code: 'NEON_AUTH_NOT_CONFIGURED',
        message: 'VITE_NEON_AUTH_URL is not configured for live authentication.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    const res = await fetch(`${neonUrl.replace(/\/+$/, '')}/sign-up/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      throw new ApiClientError(res.status, {
        code: 'SIGNUP_FAILED',
        message: 'Account creation failed. Check your details and try again.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    const data = await res.json();
    if (data?.token) {
      this.setAccessToken(data.token);
    }
    const session = await this.getAuthSession();
    if (!session) {
      throw new ApiClientError(401, {
        code: 'SESSION_INVALID',
        message: 'Unable to validate Neon Auth session.',
        retryable: false,
        request_id: crypto.randomUUID(),
      });
    }
    return session;
  }

  async signOut(): Promise<void> {
    this.setAccessToken(null);
  }

  listWorkspaces(): Promise<{ items: Workspace[] }> {
    return this.requestJson('/workspaces');
  }

  createWorkspace(name: string): Promise<Workspace> {
    return this.requestJson('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  }

  getWorkspace(workspaceId: string): Promise<Workspace> {
    return this.requestJson(`/workspaces/${workspaceId}`);
  }

  renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
    return this.requestJson(`/workspaces/${workspaceId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
  }

  deleteWorkspace(workspaceId: string): Promise<void> {
    return this.requestJson(`/workspaces/${workspaceId}`, { method: 'DELETE' });
  }

  listSources(workspaceId: string): Promise<{ items: SourceDocument[] }> {
    return this.requestJson(`/workspaces/${workspaceId}/sources`);
  }

  getSource(workspaceId: string, sourceId: string): Promise<SourceDocument> {
    return this.requestJson(`/workspaces/${workspaceId}/sources/${sourceId}`);
  }

  uploadSource(
    workspaceId: string,
    file: File,
    docType: DocType,
  ): Promise<SourceDocument> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('doc_type', docType);
    return this.requestJson(`/workspaces/${workspaceId}/sources`, {
      method: 'POST',
      body: formData,
    });
  }

  retrySource(workspaceId: string, sourceId: string): Promise<SourceDocument> {
    return this.requestJson(`/workspaces/${workspaceId}/sources/${sourceId}/retry`, {
      method: 'POST',
    });
  }

  deleteSource(workspaceId: string, sourceId: string): Promise<SourceDeleteAccepted> {
    return this.requestJson(`/workspaces/${workspaceId}/sources/${sourceId}`, {
      method: 'DELETE',
    });
  }

  async getSourceFileData(workspaceId: string, sourceId: string): Promise<Uint8Array> {
    const res = await fetch(
      `${this.baseUrl}/workspaces/${workspaceId}/sources/${sourceId}/file`,
      { headers: this.buildHeaders() },
    );
    if (!res.ok) {
      throw new ApiClientError(res.status, {
        code: 'FILE_FETCH_FAILED',
        message: 'Could not load PDF file stream.',
        retryable: res.status >= 500,
        request_id: crypto.randomUUID(),
      });
    }
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  async getUserQuotaUsage(): Promise<{ sourceCount: number; storageBytes: number }> {
    const { items } = await this.listWorkspaces();
    return items.reduce(
      (acc, ws) => ({
        sourceCount: acc.sourceCount + ws.source_count,
        storageBytes: acc.storageBytes + ws.storage_used_bytes,
      }),
      { sourceCount: 0, storageBytes: 0 },
    );
  }

  listConversations(workspaceId: string): Promise<{ items: Conversation[] }> {
    return this.requestJson(`/workspaces/${workspaceId}/conversations`);
  }

  createConversation(
    workspaceId: string,
    title?: string | null,
  ): Promise<Conversation> {
    return this.requestJson(`/workspaces/${workspaceId}/conversations`, {
      method: 'POST',
      body: JSON.stringify({ title: title ?? null }),
    });
  }

  deleteConversation(workspaceId: string, conversationId: string): Promise<void> {
    return this.requestJson(
      `/workspaces/${workspaceId}/conversations/${conversationId}`,
      { method: 'DELETE' },
    );
  }

  listMessages(
    workspaceId: string,
    conversationId: string,
    params?: { limit?: number; before?: string },
  ): Promise<MessagesPageResponse> {
    const query = new URLSearchParams();
    if (params?.limit) query.set('limit', String(params.limit));
    if (params?.before) query.set('before', params.before);
    const qs = query.toString() ? `?${query.toString()}` : '';
    return this.requestJson(
      `/workspaces/${workspaceId}/conversations/${conversationId}/messages${qs}`,
    );
  }

  deleteUserMessage(
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<void> {
    return this.requestJson(
      `/workspaces/${workspaceId}/conversations/${conversationId}/messages/${messageId}`,
      { method: 'DELETE' },
    );
  }

  async streamQuestion(
    workspaceId: string,
    body: QuestionRequestBody,
    onEvent: (event: QuestionSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/workspaces/${workspaceId}/questions`, {
      method: 'POST',
      headers: this.buildHeaders({
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      }),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      let errBody: ApiErrorBody = {
        code: `HTTP_${res.status}`,
        message: 'Failed to submit question.',
        retryable: res.status >= 500 || res.status === 429,
        request_id: crypto.randomUUID(),
      };
      try {
        const parsed = await res.json();
        if (parsed?.error) errBody = parsed.error;
      } catch {
        // Fallback
      }
      throw new ApiClientError(res.status, errBody);
    }

    if (!res.body) {
      throw new ApiClientError(500, {
        code: 'EMPTY_STREAM',
        message: 'Response stream was empty.',
        retryable: true,
        request_id: crypto.randomUUID(),
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const { events, remainder } = parseSseBuffer(buffer);
      buffer = remainder;
      for (const evt of events) {
        onEvent(evt);
      }
    }
  }

  listCurriculumAudits(workspaceId: string): Promise<{ items: AuditSummary[] }> {
    return this.requestJson(`/workspaces/${workspaceId}/curriculum-audits`);
  }

  getCurriculumAudit(
    workspaceId: string,
    auditId: string,
  ): Promise<CurriculumAudit> {
    return this.requestJson(
      `/workspaces/${workspaceId}/curriculum-audit/${auditId}`,
    );
  }

  createCurriculumAudit(
    workspaceId: string,
    body: CreateAuditRequestBody,
  ): Promise<CreateAuditAccepted> {
    return this.requestJson(`/workspaces/${workspaceId}/curriculum-audit`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }
}
