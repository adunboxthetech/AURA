import { PDFDocument } from 'pdf-lib';
import type {
  AuditSummary,
  AuthSessionResponse,
  AuthUser,
  ChatMessage,
  CitationItem,
  Conversation,
  CreateAuditAccepted,
  CreateAuditRequestBody,
  CurriculumAudit,
  DemoSessionResponse,
  DocType,
  GroundingMode,
  HealthResponse,
  MessagesPageResponse,
  QuestionRequestBody,
  QuestionSseEvent,
  RetrievalTraceItem,
  SourceDeleteAccepted,
  SourceDocument,
  WebCitationItem,
  Workspace,
} from '../types/contracts';
import { getGeneratedDemoPdfs } from '../utils/samplePdfs';
import {
  normalizeVerifiedDisplayName,
  validateDisplayNameInput,
} from '../utils/displayName';
import {
  OCR_PAGE_LIMIT_RECOVERY_MESSAGE,
  chunkStreamTokens,
  resolveSelectedReadySources,
  validatePdfUpload,
} from '../utils/validation';
import {
  ApiClientError,
  type AuraApiClient,
  type AuthAttemptResult,
  type AuthIntent,
  type AuthenticateOptions,
  type EmailVerificationActionResult,
  type EmailVerificationStatusResult,
  type GetWorkspaceOptions,
  type GoogleSignInStartResult,
  type LinkedAccountsResult,
  type SpacesLoadResult,
  type UploadSourceOptions,
} from './client';
import { DEMO_WORKSPACE_ID } from './constants';

export { DEMO_WORKSPACE_ID };
export const DEMO_SYLLABUS_SOURCE_ID = '00000000-0000-4000-8000-000000000101';
export const DEMO_NOTES_SOURCE_ID = '00000000-0000-4000-8000-000000000102';
export const DEMO_AUDIT_ID = '00000000-0000-4000-8000-000000000201';

function nowIso(): string {
  return new Date().toISOString();
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

interface DemoAnswerFixture {
  markdown: string;
  citations: CitationItem[];
  retrievalTrace: RetrievalTraceItem[];
  abstained?: boolean;
  abstentionReason?: string;
  abstentionMessage?: string;
}

export const DEMO_SUGGESTED_QUESTIONS = [
  {
    id: 'q-belady',
    label: "Compare page replacement policies & explain Belady's Anomaly",
    tag: 'Table + Embedded Citation',
  },
  {
    id: 'q-ocr-thrashing',
    label: 'How does Denning’s Working-Set Model prevent thrashing?',
    tag: 'OCR Citation + KaTeX',
  },
  {
    id: 'q-master-tlb',
    label: 'State the Master Theorem cases and TLB Effective Access Time formula',
    tag: 'KaTeX Formulas',
  },
  {
    id: 'q-abstain',
    label: 'What Kubernetes autoscaling policies are covered in this course?',
    tag: 'Triggers Abstention',
  },
] as const;

/**
 * Deterministic, interactive OFFLINE_DEMO_MODE client adapter implementing
 * the full CONTRACTS.md specification without external network or LLM calls.
 */
export class OfflineDemoApiClient implements AuraApiClient {
  readonly isOfflineDemo = true;

  private authUser: AuthUser | null = null;
  private workspaces: Workspace[] = [];
  private sourcesByWorkspace = new Map<string, SourceDocument[]>();
  private pdfBytesBySource = new Map<string, Uint8Array>();
  private conversationsByWorkspace = new Map<string, Conversation[]>();
  private messagesByConversation = new Map<string, ChatMessage[]>();
  private auditsByWorkspace = new Map<string, CurriculumAudit[]>();
  private initializedDemoPdfs = false;

  constructor() {
    this.seedDemoWorkspace();
  }

  private seedDemoWorkspace(): void {
    const seededAt = '2026-11-20T09:00:00.000Z';

    const demoWorkspace: Workspace = {
      id: DEMO_WORKSPACE_ID,
      name: 'CS701 · Operating Systems & Algorithms (Demo)',
      is_demo: true,
      source_count: 2,
      storage_used_bytes: 28_400,
      created_at: seededAt,
      updated_at: seededAt,
    };

    const syllabusSource: SourceDocument = {
      id: DEMO_SYLLABUS_SOURCE_ID,
      workspace_id: DEMO_WORKSPACE_ID,
      filename: 'CS701_Syllabus_2026.pdf',
      doc_type: 'syllabus',
      status: 'ready',
      total_pages: 3,
      processed_pages: 3,
      size_bytes: 11_200,
      extraction_summary: { embedded_pages: 3, ocr_pages: 0 },
      error_code: null,
      error_message: null,
      retryable: false,
      created_at: seededAt,
      updated_at: seededAt,
    };

    const notesSource: SourceDocument = {
      id: DEMO_NOTES_SOURCE_ID,
      workspace_id: DEMO_WORKSPACE_ID,
      filename: 'OS_Algorithms_Lecture_Notes.pdf',
      doc_type: 'notes',
      status: 'ready',
      total_pages: 5,
      processed_pages: 5,
      size_bytes: 17_200,
      extraction_summary: { embedded_pages: 4, ocr_pages: 1 },
      error_code: null,
      error_message: null,
      retryable: false,
      created_at: seededAt,
      updated_at: seededAt,
    };

    const demoAudit: CurriculumAudit = {
      id: DEMO_AUDIT_ID,
      workspace_id: DEMO_WORKSPACE_ID,
      syllabus_source_id: DEMO_SYLLABUS_SOURCE_ID,
      comparison_source_ids: [DEMO_NOTES_SOURCE_ID],
      status: 'ready',
      error_code: null,
      error_message: null,
      created_at: seededAt,
      updated_at: seededAt,
      topics: [
        {
          module: 'Module 1: Process Synchronization & Deadlock Avoidance',
          topic: "Banker's Algorithm Safety & Resource-Request Checks",
          status: 'covered',
          coverage_score: 0.91,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 1,
              page_end: 1,
              chunk_id: 'chk-notes-p1-banker',
              excerpt:
                'In the Banker Algorithm safety check, Work is initialized to Available and Finish[i] is set to false for all n processes.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 1: Process Synchronization & Deadlock Avoidance',
          topic: 'Hardware Synchronization Primitives & Counting Semaphores',
          status: 'weak',
          coverage_score: 0.34,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 1,
              page_end: 1,
              chunk_id: 'chk-notes-p1-sync',
              excerpt:
                'Deadlock avoidance requires each process to declare its maximum claim for each resource type in advance.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 2: Memory Management & Virtual Memory',
          topic: "Page Replacement Policies (FIFO, OPT, LRU) & Belady's Anomaly",
          status: 'covered',
          coverage_score: 0.95,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 2,
              page_end: 2,
              chunk_id: 'chk-notes-p2-belady',
              excerpt:
                'Belady anomaly occurs under FIFO page replacement when increasing the number of allocated physical page frames paradoxically causes an increase in the total number of page faults.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 2: Memory Management & Virtual Memory',
          topic: 'Thrashing Dynamics & Denning Working-Set Model',
          status: 'covered',
          coverage_score: 0.86,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 4,
              page_end: 4,
              chunk_id: 'chk-notes-p4-thrashing-ocr',
              excerpt:
                'Denning Working-Set Model defines the working set W(t, Delta) as the set of distinct pages referenced in the most recent Delta virtual time window. If total demand D = sum(WSS_i) exceeds total available physical frames m, the scheduler must suspend one or more processes to restore locality.',
              extraction_method: 'ocr',
            },
          ],
        },
        {
          module: 'Module 2: Memory Management & Virtual Memory',
          topic: 'TLB Hardware & Effective Access Time (EAT)',
          status: 'covered',
          coverage_score: 0.92,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 5,
              page_end: 5,
              chunk_id: 'chk-notes-p5-tlb',
              excerpt:
                'The Translation Lookaside Buffer (TLB) is a high-speed associative hardware cache that stores recent virtual-to-physical page frame translations.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 3: Recurrence Analysis & Dynamic Programming',
          topic: 'Master Theorem Regularity Cases for Divide-and-Conquer',
          status: 'covered',
          coverage_score: 0.94,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 3,
              page_end: 3,
              chunk_id: 'chk-notes-p3-master',
              excerpt:
                'The Master Theorem provides direct asymptotic bounds for divide-and-conquer recurrences of the form T(n) = aT(n/b) + f(n), where a >= 1, b > 1, and f(n) is asymptotically positive.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 3: Recurrence Analysis & Dynamic Programming',
          topic: 'Dynamic Programming Optimal Substructure & Tabulation Proofs',
          status: 'weak',
          coverage_score: 0.37,
          citations: [
            {
              source_id: DEMO_NOTES_SOURCE_ID,
              source_name: 'OS_Algorithms_Lecture_Notes.pdf',
              doc_type: 'notes',
              page_start: 5,
              page_end: 5,
              chunk_id: 'chk-notes-p5-dp',
              excerpt:
                'Dynamic programming applies when problems exhibit optimal substructure and overlapping subproblems, such as 0/1 Knapsack or Longest Common Subsequence',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 4: Distributed Consensus & Fault Tolerance',
          topic: 'Raft Leader Election, Log Replication & Safety Invariants',
          status: 'missing',
          coverage_score: 0.08,
          citations: [],
        },
        {
          module: 'Module 4: Distributed Consensus & Fault Tolerance',
          topic: 'Byzantine Fault Tolerance (PBFT) Message Complexity Bounds',
          status: 'missing',
          coverage_score: 0.05,
          citations: [],
        },
      ],
    };

    this.workspaces = [demoWorkspace];
    this.sourcesByWorkspace.set(DEMO_WORKSPACE_ID, [syllabusSource, notesSource]);
    this.auditsByWorkspace.set(DEMO_WORKSPACE_ID, [demoAudit]);
  }

  private async ensureDemoPdfsLoaded(): Promise<void> {
    if (this.initializedDemoPdfs) return;
    const { syllabusBytes, notesBytes } = await getGeneratedDemoPdfs();
    this.pdfBytesBySource.set(DEMO_SYLLABUS_SOURCE_ID, syllabusBytes);
    this.pdfBytesBySource.set(DEMO_NOTES_SOURCE_ID, notesBytes);

    // Sync actual generated byte sizes into demo sources
    const demoSources = this.sourcesByWorkspace.get(DEMO_WORKSPACE_ID);
    if (demoSources) {
      for (const src of demoSources) {
        if (src.id === DEMO_SYLLABUS_SOURCE_ID) src.size_bytes = syllabusBytes.byteLength;
        if (src.id === DEMO_NOTES_SOURCE_ID) src.size_bytes = notesBytes.byteLength;
      }
      const demoWs = this.workspaces.find((w) => w.id === DEMO_WORKSPACE_ID);
      if (demoWs) {
        demoWs.storage_used_bytes = syllabusBytes.byteLength + notesBytes.byteLength;
      }
    }
    this.initializedDemoPdfs = true;
  }

  private requireAuth(): AuthUser {
    if (!this.authUser) {
      throw new ApiClientError(401, {
        code: 'UNAUTHORIZED',
        message: 'Sign in to modify spaces or upload PDFs.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    return this.authUser;
  }

  private assertNotDemoMutation(workspaceId: string): void {
    if (workspaceId === DEMO_WORKSPACE_ID) {
      throw new ApiClientError(403, {
        code: 'DEMO_READ_ONLY',
        message: 'The shared Demo Workspace is read-only. Sign in to create an owned workspace.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
  }

  private syncWorkspaceStats(workspaceId: string): void {
    const ws = this.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return;
    const sources = (this.sourcesByWorkspace.get(workspaceId) ?? []).filter(
      (s) => s.status !== 'deleting',
    );
    ws.source_count = sources.length;
    ws.storage_used_bytes = sources.reduce((sum, s) => sum + s.size_bytes, 0);
    ws.updated_at = nowIso();
  }

  async getHealth(): Promise<HealthResponse> {
    return { status: 'ok', version: '0.1.0-offline-demo' };
  }

  async getDemoSession(): Promise<DemoSessionResponse> {
    await this.ensureDemoPdfsLoaded();
    const demo = this.workspaces.find((w) => w.is_demo)!;
    return {
      demo: true,
      workspace: { id: demo.id, name: demo.name },
      read_only: true,
      persistent_chat: false,
    };
  }

  async getAuthSession(): Promise<AuthSessionResponse | null> {
    if (!this.authUser) return null;
    return { user: { ...this.authUser } };
  }

  isGoogleSignInEnabled(): boolean {
    return false;
  }

  async startGoogleSignIn(): Promise<GoogleSignInStartResult> {
    return {
      ok: false,
      error: {
        code: 'GOOGLE_SIGN_IN_DISABLED',
        message: 'Google sign-in is disabled in offline demo mode.',
        retryable: false,
      },
    };
  }

  async listLinkedAccounts(): Promise<LinkedAccountsResult> {
    return {
      status: 'unsupported',
      message: 'Google connection is disabled in offline demo mode.',
    };
  }

  async startGoogleAccountLink(): Promise<GoogleSignInStartResult> {
    return {
      ok: false,
      error: {
        code: 'GOOGLE_SIGN_IN_DISABLED',
        message: 'Google connection is disabled in offline demo mode.',
        retryable: false,
      },
    };
  }

  isEmailVerificationEnabled(): boolean {
    return false;
  }

  async getEmailVerificationStatus(): Promise<EmailVerificationStatusResult> {
    return {
      status: 'unsupported',
      message: 'Email verification is disabled in offline demo mode.',
    };
  }

  async sendEmailVerificationCode(): Promise<EmailVerificationActionResult> {
    return {
      ok: false,
      code: 'EMAIL_VERIFICATION_UNSUPPORTED',
      message: 'Email verification is disabled in offline demo mode.',
      retryable: false,
    };
  }

  async verifyEmailCode(): Promise<EmailVerificationActionResult> {
    return {
      ok: false,
      code: 'EMAIL_VERIFICATION_UNSUPPORTED',
      message: 'Email verification is disabled in offline demo mode.',
      retryable: false,
    };
  }

  async requestPasswordResetCode(): Promise<EmailVerificationActionResult> {
    return {
      ok: false,
      code: 'PASSWORD_RESET_UNSUPPORTED',
      message: 'Password reset is disabled in offline demo mode.',
      retryable: false,
    };
  }

  async resetPasswordWithCode(): Promise<EmailVerificationActionResult> {
    return {
      ok: false,
      code: 'PASSWORD_RESET_UNSUPPORTED',
      message: 'Password reset is disabled in offline demo mode.',
      retryable: false,
    };
  }

  async authenticate(
    intent: AuthIntent,
    options?: AuthenticateOptions,
  ): Promise<AuthAttemptResult> {
    const attemptId = options?.attemptId ?? 1;
    if (options?.signal?.aborted) {
      return {
        status: 'error',
        code: 'ABORTED',
        message: 'Account check was cancelled.',
        retryable: false,
        superseded: true,
      };
    }
    if (intent.kind === 'google_callback') {
      return {
        status: 'error',
        code: 'GOOGLE_SIGN_IN_DISABLED',
        message: 'Google sign-in is disabled in offline demo mode.',
        retryable: false,
      };
    }
    if (intent.kind === 'restore') {
      if (!this.authUser) return { status: 'guest' };
      const spaces: Promise<SpacesLoadResult> = this.listWorkspaces().then(
        (res): SpacesLoadResult => ({ status: 'ok', items: res.items }),
        (): SpacesLoadResult => ({
          status: 'error',
          code: 'LIST_FAILED',
          message: 'Could not load your spaces right now. Please try again.',
          retryable: true,
        }),
      );
      return {
        status: 'verified',
        session: { user: { ...this.authUser } },
        spaces,
        attemptId,
      };
    }
    try {
      const session =
        intent.kind === 'signin'
          ? await this.signInWithEmail(intent.email, intent.password)
          : await this.signUpWithEmail(intent.email, intent.password, intent.name);
      const spaces: Promise<SpacesLoadResult> = this.listWorkspaces().then(
        (res): SpacesLoadResult => ({ status: 'ok', items: res.items }),
        (): SpacesLoadResult => ({
          status: 'error',
          code: 'LIST_FAILED',
          message: 'Could not load your spaces right now. Please try again.',
          retryable: true,
        }),
      );
      return {
        status: 'verified',
        session,
        spaces,
        attemptId,
      };
    } catch (err) {
      if (err instanceof ApiClientError) {
        return {
          status: 'error',
          code: err.code,
          message: err.message,
          retryable: err.retryable,
          httpStatus: err.status,
        };
      }
      return {
        status: 'error',
        code: 'AUTH_FAILED',
        message: 'Unable to continue right now. Please try again.',
        retryable: true,
      };
    }
  }

  async signInWithEmail(
    email: string,
    _password: string,
    name?: string,
  ): Promise<AuthSessionResponse> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new ApiClientError(422, {
        code: 'INVALID_EMAIL',
        message: 'Please enter a valid academic or personal email address.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    const normalizedName = normalizeVerifiedDisplayName(name, cleanEmail);
    this.authUser = {
      id: 'usr-neon-demo-01',
      email: cleanEmail,
      ...(normalizedName ? { name: normalizedName } : {}),
    };

    // Provision a starter owned workspace on first sign-in so user can test uploads & audits immediately
    const hasOwned = this.workspaces.some((w) => !w.is_demo);
    if (!hasOwned) {
      await this.ensureDemoPdfsLoaded();
      const wsId = makeUuid();
      const created = nowIso();
      const ownedWs: Workspace = {
        id: wsId,
        name: 'Semester VII · Personal Study Studio',
        is_demo: false,
        source_count: 0,
        storage_used_bytes: 0,
        created_at: created,
        updated_at: created,
      };
      this.workspaces.push(ownedWs);

      // Copy starter syllabus + notes into owned workspace (plus a retryable failed example? No, keep clean ready + let users upload)
      const sylId = makeUuid();
      const notesId = makeUuid();
      const sylBytes = this.pdfBytesBySource.get(DEMO_SYLLABUS_SOURCE_ID)!;
      const notesBytes = this.pdfBytesBySource.get(DEMO_NOTES_SOURCE_ID)!;
      this.pdfBytesBySource.set(sylId, sylBytes);
      this.pdfBytesBySource.set(notesId, notesBytes);

      const seededOwnedSources: SourceDocument[] = [
        {
          id: sylId,
          workspace_id: wsId,
          filename: 'CS701_Syllabus_2026.pdf',
          doc_type: 'syllabus',
          status: 'ready',
          total_pages: 3,
          processed_pages: 3,
          size_bytes: sylBytes.byteLength,
          extraction_summary: { embedded_pages: 3, ocr_pages: 0 },
          error_code: null,
          error_message: null,
          retryable: false,
          created_at: created,
          updated_at: created,
        },
        {
          id: notesId,
          workspace_id: wsId,
          filename: 'OS_Algorithms_Lecture_Notes.pdf',
          doc_type: 'notes',
          status: 'ready',
          total_pages: 5,
          processed_pages: 5,
          size_bytes: notesBytes.byteLength,
          extraction_summary: { embedded_pages: 4, ocr_pages: 1 },
          error_code: null,
          error_message: null,
          retryable: false,
          created_at: created,
          updated_at: created,
        },
      ];
      this.sourcesByWorkspace.set(wsId, seededOwnedSources);
      this.conversationsByWorkspace.set(wsId, []);
      this.auditsByWorkspace.set(wsId, []);
      this.syncWorkspaceStats(wsId);

      // Also provision two empty subject spaces so users immediately experience
      // the NotebookLM bird's-eye gallery and upload-sources-first onboarding
      const starterEmptySpaces = [
        'PHYS 401 · Quantum Mechanics',
        'MATH 312 · Linear Algebra & Topology',
      ];
      for (const spaceName of starterEmptySpaces) {
        const emptyId = makeUuid();
        this.workspaces.push({
          id: emptyId,
          name: spaceName,
          is_demo: false,
          source_count: 0,
          storage_used_bytes: 0,
          created_at: created,
          updated_at: created,
        });
        this.sourcesByWorkspace.set(emptyId, []);
        this.conversationsByWorkspace.set(emptyId, []);
        this.auditsByWorkspace.set(emptyId, []);
      }
    }

    return { user: { ...this.authUser } };
  }

  async signUpWithEmail(
    email: string,
    password: string,
    name?: string,
  ): Promise<AuthSessionResponse> {
    if (name !== undefined) {
      const checked = validateDisplayNameInput(name);
      if (!checked.ok) {
        throw new ApiClientError(422, {
          code: 'INVALID_NAME',
          message: checked.message,
          retryable: false,
          request_id: makeUuid(),
        });
      }
      return this.signInWithEmail(email, password, checked.value);
    }
    return this.signInWithEmail(email, password);
  }

  async updateDisplayName(name: string) {
    const checked = validateDisplayNameInput(name, {
      emptyMessage: 'Enter a name to save.',
    });
    if (!checked.ok) {
      return {
        ok: false as const,
        code: 'INVALID_NAME',
        message: checked.message,
        retryable: false,
      };
    }
    if (!this.authUser) {
      return {
        ok: false as const,
        code: 'UNAUTHENTICATED',
        message: 'Sign in again to update your name.',
        retryable: false,
      };
    }
    this.authUser = { ...this.authUser, name: checked.value };
    return { ok: true as const, message: 'Name updated.', name: checked.value };
  }

  clearLocalSession(): void {
    this.authUser = null;
  }

  async signOut(): Promise<void> {
    this.authUser = null;
  }

  async listWorkspaces(): Promise<{ items: Workspace[] }> {
    this.requireAuth();
    return {
      items: this.workspaces.filter((w) => !w.is_demo).map((w) => ({ ...w })),
    };
  }

  async createWorkspace(name: string): Promise<Workspace> {
    this.requireAuth();
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) {
      throw new ApiClientError(422, {
        code: 'INVALID_WORKSPACE_NAME',
        message: 'Workspace name must be between 1 and 120 characters.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    const created = nowIso();
    const ws: Workspace = {
      id: makeUuid(),
      name: trimmed,
      is_demo: false,
      source_count: 0,
      storage_used_bytes: 0,
      created_at: created,
      updated_at: created,
    };
    this.workspaces.push(ws);
    this.sourcesByWorkspace.set(ws.id, []);
    this.conversationsByWorkspace.set(ws.id, []);
    this.auditsByWorkspace.set(ws.id, []);
    return { ...ws };
  }

  async getWorkspace(workspaceId: string, _options?: GetWorkspaceOptions): Promise<Workspace> {
    const ws = this.workspaces.find((w) => w.id === workspaceId);
    if (!ws) {
      throw new ApiClientError(404, {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace was not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    if (!ws.is_demo) this.requireAuth();
    return { ...ws };
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const ws = this.workspaces.find((w) => w.id === workspaceId);
    if (!ws) {
      throw new ApiClientError(404, {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace was not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    ws.name = name.trim();
    ws.updated_at = nowIso();
    return { ...ws };
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    this.workspaces = this.workspaces.filter((w) => w.id !== workspaceId);
    this.sourcesByWorkspace.delete(workspaceId);
    this.conversationsByWorkspace.delete(workspaceId);
    this.auditsByWorkspace.delete(workspaceId);
  }

  async getUserQuotaUsage(): Promise<{ sourceCount: number; storageBytes: number }> {
    const owned = this.workspaces.filter((w) => !w.is_demo);
    return owned.reduce(
      (acc, ws) => {
        const active = (this.sourcesByWorkspace.get(ws.id) ?? []).filter(
          (s) => s.status !== 'deleting',
        );
        return {
          sourceCount: acc.sourceCount + active.length,
          storageBytes: acc.storageBytes + active.reduce((sum, s) => sum + s.size_bytes, 0),
        };
      },
      { sourceCount: 0, storageBytes: 0 },
    );
  }

  async listSources(workspaceId: string): Promise<{ items: SourceDocument[] }> {
    await this.ensureDemoPdfsLoaded();
    if (workspaceId !== DEMO_WORKSPACE_ID) this.requireAuth();
    const list = this.sourcesByWorkspace.get(workspaceId) ?? [];
    return { items: list.map((s) => ({ ...s, extraction_summary: { ...s.extraction_summary } })) };
  }

  async getSource(workspaceId: string, sourceId: string): Promise<SourceDocument> {
    if (workspaceId !== DEMO_WORKSPACE_ID) this.requireAuth();
    const found = (this.sourcesByWorkspace.get(workspaceId) ?? []).find(
      (s) => s.id === sourceId,
    );
    if (!found) {
      throw new ApiClientError(404, {
        code: 'SOURCE_NOT_FOUND',
        message: 'Source was not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    return { ...found, extraction_summary: { ...found.extraction_summary } };
  }

  async uploadSource(
    workspaceId: string,
    file: File,
    docType: DocType,
    options?: UploadSourceOptions,
  ): Promise<SourceDocument> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);

    const quota = await this.getUserQuotaUsage();
    const rawBuf = await file.arrayBuffer();
    const bytes = new Uint8Array(rawBuf);

    // Inspect actual PDF page count via pdf-lib when valid PDF bytes are provided
    let detectedPages: number | null = null;
    let hasValidPdfBytes = false;
    try {
      const parsedPdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
      detectedPages = parsedPdf.getPageCount();
      hasValidPdfBytes = detectedPages > 0;
    } catch {
      detectedPages = docType === 'syllabus' ? 3 : 5;
    }

    const ocrCount = options?.simulateOcrPages ?? 0;

    const validationError = validatePdfUpload({
      filename: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      pageCount: detectedPages,
      ocrPageCount: ocrCount,
      currentUserSourceCount: quota.sourceCount,
      currentUserStorageBytes: quota.storageBytes,
    });

    if (validationError) {
      const httpStatus =
        validationError.code === 'PDF_PAGE_LIMIT_EXCEEDED' ||
        validationError.code === 'OCR_PAGE_LIMIT_EXCEEDED' ||
        validationError.code === 'FILE_TOO_LARGE'
          ? 413
          : 422;
      throw new ApiClientError(httpStatus, {
        code: validationError.code,
        message: validationError.message,
        retryable: false,
        request_id: makeUuid(),
      });
    }

    const id = makeUuid();
    const created = nowIso();
    const totalPages = Math.max(1, detectedPages ?? 4);

    // Ensure valid PDF bytes exist for viewer rendering
    if (hasValidPdfBytes) {
      this.pdfBytesBySource.set(id, bytes);
    } else {
      await this.ensureDemoPdfsLoaded();
      const fallbackSourceId =
        docType === 'syllabus' ? DEMO_SYLLABUS_SOURCE_ID : DEMO_NOTES_SOURCE_ID;
      this.pdfBytesBySource.set(id, this.pdfBytesBySource.get(fallbackSourceId)!);
    }

    const source: SourceDocument = {
      id,
      workspace_id: workspaceId,
      filename: file.name,
      doc_type: docType,
      status: 'pending',
      total_pages: null,
      processed_pages: 0,
      size_bytes: file.size,
      extraction_summary: { embedded_pages: 0, ocr_pages: 0 },
      error_code: null,
      error_message: null,
      retryable: false,
      created_at: created,
      updated_at: created,
    };

    const list = this.sourcesByWorkspace.get(workspaceId) ?? [];
    this.sourcesByWorkspace.set(workspaceId, [source, ...list]);
    this.syncWorkspaceStats(workspaceId);

    this.runSimulatedIngestion(
      workspaceId,
      id,
      totalPages,
      ocrCount,
      Boolean(options?.simulateFailure),
    );

    return { ...source };
  }

  private runSimulatedIngestion(
    workspaceId: string,
    sourceId: string,
    totalPages: number,
    ocrPages: number,
    shouldFail: boolean,
  ): void {
    const update = (patch: Partial<SourceDocument>) => {
      const list = this.sourcesByWorkspace.get(workspaceId);
      if (!list) return false;
      const target = list.find((s) => s.id === sourceId);
      if (!target || target.status === 'deleting') return false;
      Object.assign(target, patch, { updated_at: nowIso() });
      return true;
    };

    void (async () => {
      await sleep(350);
      if (!update({ status: 'parsing', total_pages: totalPages, processed_pages: 0 })) return;

      const stepCount = Math.min(totalPages, 5);
      for (let step = 1; step <= stepCount; step++) {
        await sleep(320);
        const processed = Math.min(totalPages, Math.ceil((step / stepCount) * totalPages));
        const curOcr = Math.min(ocrPages, Math.floor((processed / totalPages) * ocrPages));
        const curEmbedded = Math.max(0, processed - curOcr);

        if (shouldFail && step === Math.ceil(stepCount / 2)) {
          update({
            status: 'failed',
            processed_pages: processed,
            error_code: 'EMBEDDING_PROVIDER_TIMEOUT',
            error_message:
              'Hosted embedding batch timed out during indexing. Safe to retry.',
            retryable: true,
          });
          return;
        }

        if (
          !update({
            status: 'parsing',
            processed_pages: processed,
            extraction_summary: { embedded_pages: curEmbedded, ocr_pages: curOcr },
          })
        ) {
          return;
        }
      }

      if (!update({ status: 'indexing', processed_pages: totalPages })) return;
      await sleep(450);

      if (ocrPages > 40) {
        update({
          status: 'failed',
          error_code: 'OCR_PAGE_LIMIT_EXCEEDED',
          error_message: OCR_PAGE_LIMIT_RECOVERY_MESSAGE,
          retryable: false,
        });
        return;
      }

      update({
        status: 'ready',
        processed_pages: totalPages,
        extraction_summary: {
          embedded_pages: Math.max(0, totalPages - ocrPages),
          ocr_pages: ocrPages,
        },
        error_code: null,
        error_message: null,
        retryable: false,
      });
    })();
  }

  async retrySource(workspaceId: string, sourceId: string): Promise<SourceDocument> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const list = this.sourcesByWorkspace.get(workspaceId) ?? [];
    const target = list.find((s) => s.id === sourceId);
    if (!target) {
      throw new ApiClientError(404, {
        code: 'SOURCE_NOT_FOUND',
        message: 'Source was not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    if (target.status !== 'failed' || !target.retryable) {
      throw new ApiClientError(409, {
        code: 'SOURCE_NOT_RETRYABLE',
        message: 'Only retryable failed sources can be retried.',
        retryable: false,
        request_id: makeUuid(),
      });
    }

    const total = target.total_pages ?? 4;
    target.status = 'pending';
    target.processed_pages = 0;
    target.error_code = null;
    target.error_message = null;
    target.retryable = false;
    target.updated_at = nowIso();

    this.runSimulatedIngestion(workspaceId, sourceId, total, 0, false);
    return { ...target };
  }

  async deleteSource(
    workspaceId: string,
    sourceId: string,
  ): Promise<SourceDeleteAccepted> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const list = this.sourcesByWorkspace.get(workspaceId) ?? [];
    const target = list.find((s) => s.id === sourceId);
    if (!target) {
      throw new ApiClientError(404, {
        code: 'SOURCE_NOT_FOUND',
        message: 'Source was not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }

    target.status = 'deleting';
    target.updated_at = nowIso();

    setTimeout(() => {
      const current = this.sourcesByWorkspace.get(workspaceId) ?? [];
      this.sourcesByWorkspace.set(
        workspaceId,
        current.filter((s) => s.id !== sourceId),
      );
      this.pdfBytesBySource.delete(sourceId);
      this.syncWorkspaceStats(workspaceId);
    }, 650);

    return { id: sourceId, status: 'deleting' };
  }

  async getSourceFileData(workspaceId: string, sourceId: string): Promise<Uint8Array> {
    await this.ensureDemoPdfsLoaded();
    if (workspaceId !== DEMO_WORKSPACE_ID) this.requireAuth();
    const bytes = this.pdfBytesBySource.get(sourceId);
    if (!bytes) {
      throw new ApiClientError(404, {
        code: 'SOURCE_NOT_FOUND',
        message: 'PDF bytes for this source were not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    // Return a fresh copy because PDF.js transfers the ArrayBuffer to its web worker
    return new Uint8Array(bytes);
  }

  async listConversations(workspaceId: string): Promise<{ items: Conversation[] }> {
    if (workspaceId === DEMO_WORKSPACE_ID) {
      return { items: [] };
    }
    this.requireAuth();
    const list = this.conversationsByWorkspace.get(workspaceId) ?? [];
    return { items: list.map((c) => ({ ...c })) };
  }

  async createConversation(
    workspaceId: string,
    title?: string | null,
  ): Promise<Conversation> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const created = nowIso();
    const conv: Conversation = {
      id: makeUuid(),
      workspace_id: workspaceId,
      title: title?.trim() || 'New conversation',
      created_at: created,
      updated_at: created,
    };
    const list = this.conversationsByWorkspace.get(workspaceId) ?? [];
    this.conversationsByWorkspace.set(workspaceId, [conv, ...list]);
    this.messagesByConversation.set(conv.id, []);
    return { ...conv };
  }

  async deleteConversation(
    workspaceId: string,
    conversationId: string,
  ): Promise<void> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const list = this.conversationsByWorkspace.get(workspaceId) ?? [];
    this.conversationsByWorkspace.set(
      workspaceId,
      list.filter((c) => c.id !== conversationId),
    );
    this.messagesByConversation.delete(conversationId);
  }

  async listMessages(
    workspaceId: string,
    conversationId: string,
  ): Promise<MessagesPageResponse> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const items = this.messagesByConversation.get(conversationId) ?? [];
    return { items: items.map((m) => ({ ...m })), next_before: null };
  }

  async deleteUserMessage(
    workspaceId: string,
    conversationId: string,
    messageId: string,
  ): Promise<void> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);
    const list = this.messagesByConversation.get(conversationId) ?? [];
    const target = list.find((m) => m.id === messageId);
    if (!target) {
      throw new ApiClientError(404, {
        code: 'MESSAGE_NOT_FOUND',
        message: 'Message not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    if (target.role !== 'user') {
      throw new ApiClientError(403, {
        code: 'ASSISTANT_MESSAGE_PROTECTED',
        message: 'Assistant messages are retained for citation integrity.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    this.messagesByConversation.set(
      conversationId,
      list.filter((m) => m.id !== messageId),
    );
  }

  private resolveFixtureAnswer(
    question: string,
    activeSources: SourceDocument[],
  ): DemoAnswerFixture {
    const q = question.toLowerCase();
    const notesSource = activeSources.find((s) =>
      s.filename.toLowerCase().includes('notes') || s.doc_type === 'notes',
    );
    const syllabusSource = activeSources.find((s) =>
      s.filename.toLowerCase().includes('syllabus') || s.doc_type === 'syllabus',
    );
    const otherCustomSource = activeSources.find(
      (s) => s !== notesSource && s !== syllabusSource,
    );

    // Explicit out-of-scope or missing-coverage queries trigger honest abstention
    if (
      q.includes('kubernetes') ||
      q.includes('docker') ||
      q.includes('autoscal') ||
      q.includes('weather') ||
      q.includes('raft') ||
      q.includes('pbft') ||
      q.includes('byzantine') ||
      q.includes('stock price')
    ) {
      const isModule4 = q.includes('raft') || q.includes('pbft') || q.includes('byzantine');
      return {
        markdown: '',
        citations: [],
        retrievalTrace: syllabusSource && isModule4
          ? [
              {
                chunk_id: 'chk-syl-p3-m4',
                source_name: syllabusSource.filename,
                page_start: 3,
                dense_rank: 1,
                lexical_rank: 2,
                rrf_score: 0.0114,
                extraction_method: 'embedded',
              },
            ]
          : [],
        abstained: true,
        abstentionReason: 'insufficient_evidence',
        abstentionMessage: isModule4
          ? 'The syllabus lists Module 4 topics (Raft / PBFT), but the selected sources do not contain explanatory evidence to answer this question accurately.'
          : 'The selected sources do not contain enough evidence to answer this.',
      };
    }

    // Thrashing & Denning Working-Set Model (OCR citation on p. 4)
    if (q.includes('thrash') || q.includes('working-set') || q.includes('working set') || q.includes('denning') || q.includes('ocr')) {
      if (!notesSource) {
        return {
          markdown: '',
          citations: [],
          retrievalTrace: [],
          abstained: true,
          abstentionReason: 'insufficient_evidence',
          abstentionMessage:
            'Thrashing and Denning’s Working-Set Model are explained in the lecture notes, which are not currently selected. Select the notes source and try again.',
        };
      }
      return {
        markdown: `### Thrashing & Denning’s Working-Set Model

**Thrashing** occurs when a process spends more CPU time servicing continuous page faults than executing useful instructions, causing CPU utilization to collapse once multiprogramming exceeds physical memory capacity.

To prevent thrashing, **Denning’s Working-Set Model** tracks each process's active locality window $W(t, \\Delta)$—the set of distinct pages referenced in the most recent $\\Delta$ virtual time steps:

$$D = \\sum_{i=1}^{n} \\text{WSS}_i$$

- **Stability condition:** $D \\le m$, where $m$ is the total number of available physical page frames.
- **Thrashing condition:** When $D > m$, the operating system suspends one or more processes so remaining processes keep their working sets resident in memory.
- **Window tuning:** A $\\Delta$ that is too small misses the active locality, whereas an overly large $\\Delta$ spans multiple program phases and overestimates demand. **Page-Fault Frequency (PFF)** serves as a direct feedback alternative using upper and lower fault-rate bounds.`,
        citations: [
          {
            chunk_id: 'chk-notes-p4-thrashing-ocr',
            source_id: notesSource.id,
            source_name: notesSource.filename,
            page_start: 4,
            page_end: 4,
            excerpt:
              'Denning Working-Set Model defines the working set W(t, Delta) as the set of distinct pages referenced in the most recent Delta virtual time window. If total demand D = sum(WSS_i) exceeds total available physical frames m, the scheduler must suspend one or more processes to restore locality.',
            extraction_method: 'ocr',
          },
          ...(syllabusSource
            ? [
                {
                  chunk_id: 'chk-syl-p2-m2',
                  source_id: syllabusSource.id,
                  source_name: syllabusSource.filename,
                  page_start: 2,
                  page_end: 2,
                  excerpt:
                    'Frame allocation strategies, global vs. local replacement, thrashing dynamics, and Denning Working-Set Model for preventing thrashing.',
                  extraction_method: 'embedded' as const,
                },
              ]
            : []),
        ],
        retrievalTrace: [
          {
            chunk_id: 'chk-notes-p4-thrashing-ocr',
            source_name: notesSource.filename,
            page_start: 4,
            dense_rank: 1,
            lexical_rank: 1,
            rrf_score: 0.0328,
            extraction_method: 'ocr',
          },
          ...(syllabusSource
            ? [
                {
                  chunk_id: 'chk-syl-p2-m2',
                  source_name: syllabusSource.filename,
                  page_start: 2,
                  dense_rank: 3,
                  lexical_rank: 4,
                  rrf_score: 0.0315,
                  extraction_method: 'embedded' as const,
                },
              ]
            : []),
          {
            chunk_id: 'chk-notes-p2-belady',
            source_name: notesSource.filename,
            page_start: 2,
            dense_rank: 7,
            lexical_rank: null,
            rrf_score: 0.0149,
            extraction_method: 'embedded',
          },
        ],
      };
    }

    // Page Replacement & Belady's Anomaly (Markdown Table + Embedded citation on p. 2)
    if (
      q.includes('belady') ||
      q.includes('page replacement') ||
      q.includes('fifo') ||
      q.includes('lru') ||
      q.includes('stack algorithm')
    ) {
      if (!notesSource) {
        return {
          markdown: '',
          citations: [],
          retrievalTrace: [],
          abstained: true,
          abstentionReason: 'insufficient_evidence',
          abstentionMessage:
            'Page replacement policy comparisons and Belady’s Anomaly examples appear in the lecture notes, which are not selected in the current filter.',
        };
      }
      return {
        markdown: `### Page Replacement Policies & Belady’s Anomaly

**Belady’s Anomaly** occurs under **FIFO** page replacement when allocating *more* physical page frames paradoxically increases the total number of page faults. On the lecture reference string \`1, 2, 3, 4, 1, 2, 5, 1, 2, 3, 4, 5\`, FIFO yields **9 faults** with 3 frames but **10 faults** with 4 frames.

**Stack algorithms** (Optimal and LRU) satisfy the inclusion property and are mathematically immune to Belady’s Anomaly.

| Policy | Stack Property | Belady’s Anomaly | Implementation Cost |
| --- | --- | --- | --- |
| **FIFO** | No | Yes (Vulnerable) | Low (Circular queue) |
| **Optimal (OPT)** | Yes | No (Immune) | Offline only (Oracle) |
| **LRU** | Yes | No (Immune) | Medium (Counters / Stack) |
| **Clock (2nd Chance)** | No (Approx.) | Rare in practice | Low (Reference bit) |`,
        citations: [
          {
            chunk_id: 'chk-notes-p2-belady',
            source_id: notesSource.id,
            source_name: notesSource.filename,
            page_start: 2,
            page_end: 2,
            excerpt:
              'Belady anomaly occurs under FIFO page replacement when increasing the number of allocated physical page frames paradoxically causes an increase in the total number of page faults.',
            extraction_method: 'embedded',
          },
          {
            chunk_id: 'chk-notes-p2-stack',
            source_id: notesSource.id,
            source_name: notesSource.filename,
            page_start: 2,
            page_end: 2,
            excerpt:
              'Stack algorithms (such as LRU and Optimal) satisfy the inclusion property and are mathematically immune to Belady anomaly.',
            extraction_method: 'embedded',
          },
        ],
        retrievalTrace: [
          {
            chunk_id: 'chk-notes-p2-belady',
            source_name: notesSource.filename,
            page_start: 2,
            dense_rank: 1,
            lexical_rank: 1,
            rrf_score: 0.0328,
            extraction_method: 'embedded',
          },
          {
            chunk_id: 'chk-notes-p2-stack',
            source_name: notesSource.filename,
            page_start: 2,
            dense_rank: 2,
            lexical_rank: 3,
            rrf_score: 0.0320,
            extraction_method: 'embedded',
          },
          {
            chunk_id: 'chk-notes-p4-thrashing-ocr',
            source_name: notesSource.filename,
            page_start: 4,
            dense_rank: 6,
            lexical_rank: null,
            rrf_score: 0.0152,
            extraction_method: 'ocr',
          },
        ],
      };
    }

    // Master Theorem & TLB Effective Access Time (KaTeX formulas + citations p. 3 & p. 5)
    if (
      q.includes('master') ||
      q.includes('recurrence') ||
      q.includes('tlb') ||
      q.includes('effective access') ||
      q.includes('formula') ||
      q.includes('strassen')
    ) {
      if (!notesSource) {
        return {
          markdown: '',
          citations: [],
          retrievalTrace: [],
          abstained: true,
          abstentionReason: 'insufficient_evidence',
          abstentionMessage:
            'The formal Master Theorem regularity cases and TLB Effective Access Time derivation are located in the lecture notes, which are not selected.',
        };
      }
      return {
        markdown: `### Master Theorem & TLB Effective Access Time

#### 1. The Master Theorem
For divide-and-conquer recurrences $T(n) = aT(n/b) + f(n)$ with $a \\ge 1$, $b > 1$, compare $f(n)$ against the watershed $n^{\\log_b a}$:

1. **Case 1 (Leaves dominate):** If $f(n) = O\\!\\left(n^{\\log_b a - \\varepsilon}\\right)$, then $T(n) = \\Theta\\!\\left(n^{\\log_b a}\\right)$.
2. **Case 2 (Balanced levels):** If $f(n) = \\Theta\\!\\left(n^{\\log_b a} \\log^k n\\right)$, then $T(n) = \\Theta\\!\\left(n^{\\log_b a} \\log^{k+1} n\\right)$ — e.g., Merge Sort gives $T(n) = \\Theta(n \\log n)$.
3. **Case 3 (Root dominates):** If $f(n) = \\Omega\\!\\left(n^{\\log_b a + \\varepsilon}\\right)$ and $a f(n/b) \\le c f(n)$ for $c < 1$, then $T(n) = \\Theta(f(n))$.

#### 2. TLB Effective Access Time (EAT)
Given TLB hit ratio $\\alpha$, TLB lookup latency $\\varepsilon$, and main memory access time $m$:

$$\\text{EAT} = \\alpha(\\varepsilon + m) + (1 - \\alpha)(\\varepsilon + 2m) = \\varepsilon + (2 - \\alpha)m$$

For the lecture example ($\\alpha = 0.98$, $\\varepsilon = 10\\text{ ns}$, $m = 100\\text{ ns}$), $\\text{EAT} = 0.98(110) + 0.02(210) = 112\\text{ ns}$ (only 12% overhead over bare physical memory).`,
        citations: [
          {
            chunk_id: 'chk-notes-p3-master',
            source_id: notesSource.id,
            source_name: notesSource.filename,
            page_start: 3,
            page_end: 3,
            excerpt:
              'The Master Theorem provides direct asymptotic bounds for divide-and-conquer recurrences of the form T(n) = aT(n/b) + f(n), where a >= 1, b > 1, and f(n) is asymptotically positive.',
            extraction_method: 'embedded',
          },
          {
            chunk_id: 'chk-notes-p5-tlb',
            source_id: notesSource.id,
            source_name: notesSource.filename,
            page_start: 5,
            page_end: 5,
            excerpt:
              'Given a TLB hit ratio alpha = 0.98, TLB lookup time epsilon = 10 ns, and main memory access time m = 100 ns',
            extraction_method: 'embedded',
          },
        ],
        retrievalTrace: [
          {
            chunk_id: 'chk-notes-p3-master',
            source_name: notesSource.filename,
            page_start: 3,
            dense_rank: 1,
            lexical_rank: 2,
            rrf_score: 0.0325,
            extraction_method: 'embedded',
          },
          {
            chunk_id: 'chk-notes-p5-tlb',
            source_name: notesSource.filename,
            page_start: 5,
            dense_rank: 2,
            lexical_rank: 1,
            rrf_score: 0.0325,
            extraction_method: 'embedded',
          },
          ...(syllabusSource
            ? [
                {
                  chunk_id: 'chk-syl-p3-m3',
                  source_name: syllabusSource.filename,
                  page_start: 3,
                  dense_rank: 5,
                  lexical_rank: 4,
                  rrf_score: 0.0310,
                  extraction_method: 'embedded' as const,
                },
              ]
            : []),
        ],
      };
    }

    // Banker's Algorithm / Deadlock
    if (q.includes('banker') || q.includes('deadlock') || q.includes('safe state')) {
      if (!notesSource && syllabusSource) {
        return {
          markdown: `### Deadlock Avoidance in the CS701 Syllabus

Module 1 covers deadlock characterization (mutual exclusion, hold and wait, no preemption, circular wait), resource-allocation graphs, and Banker's Algorithm safety and resource-request checks across 10 contact hours.`,
          citations: [
            {
              chunk_id: 'chk-syl-p1-m1',
              source_id: syllabusSource.id,
              source_name: syllabusSource.filename,
              page_start: 1,
              page_end: 1,
              excerpt:
                'Deadlock characterization (mutual exclusion, hold and wait, no preemption, circular wait), resource-allocation graphs, and Banker Algorithm safety and resource-request checks.',
              extraction_method: 'embedded',
            },
          ],
          retrievalTrace: [
            {
              chunk_id: 'chk-syl-p1-m1',
              source_name: syllabusSource.filename,
              page_start: 1,
              dense_rank: 1,
              lexical_rank: 1,
              rrf_score: 0.0328,
              extraction_method: 'embedded',
            },
          ],
        };
      }
      if (notesSource) {
        return {
          markdown: `### Banker’s Algorithm Safety Check

A system state is **safe** if there exists a safe sequence $\\langle P_1, P_2, \\dots, P_n \\rangle$ where each process can satisfy its remaining need:

$$\\text{Need}[i, j] = \\text{Max}[i, j] - \\text{Allocation}[i, j]$$

1. Initialize $\\text{Work} = \\text{Available}$ and $\\text{Finish}[i] = \\text{false}$ for all $n$ processes.
2. Repeatedly find an unfinished process $i$ with $\\text{Need}[i] \\le \\text{Work}$, then simulate completion by updating $\\text{Work} = \\text{Work} + \\text{Allocation}[i]$ and $\\text{Finish}[i] = \\text{true}$.
3. The safety check executes in $O(m \\cdot n^2)$ time for $m$ resource types and $n$ processes. Every safe state is guaranteed deadlock-free; an unsafe state is not necessarily deadlocked immediately, but forfeits the avoidance guarantee.`,
          citations: [
            {
              chunk_id: 'chk-notes-p1-banker',
              source_id: notesSource.id,
              source_name: notesSource.filename,
              page_start: 1,
              page_end: 1,
              excerpt:
                'In the Banker Algorithm safety check, Work is initialized to Available and Finish[i] is set to false for all n processes.',
              extraction_method: 'embedded',
            },
          ],
          retrievalTrace: [
            {
              chunk_id: 'chk-notes-p1-banker',
              source_name: notesSource.filename,
              page_start: 1,
              dense_rank: 1,
              lexical_rank: 1,
              rrf_score: 0.0328,
              extraction_method: 'embedded',
            },
          ],
        };
      }
    }

    // Syllabus / Modules overview
    if (q.includes('syllabus') || q.includes('module') || q.includes('credit') || q.includes('hours') || q.includes('course')) {
      const target = syllabusSource ?? notesSource ?? otherCustomSource;
      if (target) {
        return {
          markdown: `### CS701 Course Syllabus Overview

The **CS701: Operating Systems & Design of Algorithms** course (4 Credits, Semester VII) is organized into four modules totaling 40 contact hours:

| Module | Core Outcomes | Contact Hours |
| --- | --- | --- |
| **Module 1** | Synchronization & Banker Algorithm | 10 hrs |
| **Module 2** | Paging, TLB & Replacement Policies | 12 hrs |
| **Module 3** | Divide-and-Conquer & Master Theorem | 10 hrs |
| **Module 4** | Distributed Consensus & Raft Protocol | 8 hrs |`,
          citations: [
            {
              chunk_id: 'chk-syl-p1-table',
              source_id: target.id,
              source_name: target.filename,
              page_start: 1,
              page_end: 1,
              excerpt:
                'Module 1: Process Synchronization & Deadlock Avoidance',
              extraction_method: 'embedded',
            },
          ],
          retrievalTrace: [
            {
              chunk_id: 'chk-syl-p1-table',
              source_name: target.filename,
              page_start: 1,
              dense_rank: 1,
              lexical_rank: 2,
              rrf_score: 0.0325,
              extraction_method: 'embedded',
            },
          ],
        };
      }
    }

    // Default: if query looks related to OS/algorithms and notes exist, provide grounded summary; otherwise abstain honestly
    const academicTerms = [
      'memory', 'paging', 'page', 'algorithm', 'complexity', 'dynamic programming',
      'knapsack', 'process', 'synchronization', 'semaphore', 'mutex', 'merge sort',
      'summary', 'explain', 'notes', 'topics', 'what is', 'compare',
    ];
    const hasAcademicOverlap = academicTerms.some((t) => q.includes(t));

    if (!hasAcademicOverlap) {
      return {
        markdown: '',
        citations: [],
        retrievalTrace: [],
        abstained: true,
        abstentionReason: 'insufficient_evidence',
        abstentionMessage:
          'The selected sources do not contain enough evidence to answer this.',
      };
    }

    const primary = notesSource ?? syllabusSource ?? otherCustomSource!;
    return {
      markdown: `### Grounded Summary from Selected Sources

Based on **${primary.filename}**, the selected coursework covers:

- **Deadlock Avoidance:** Safe sequences and $O(m \\cdot n^2)$ Banker’s Algorithm verification.
- **Virtual Memory & Replacement:** Belady’s Anomaly in FIFO vs. stack algorithms (OPT, LRU), Denning’s Working-Set threshold $D > m$, and TLB Effective Access Time $\\text{EAT} = \\varepsilon + (2 - \\alpha)m$.
- **Algorithm Analysis:** The three Master Theorem cases for $T(n) = aT(n/b) + f(n)$ and an overview of dynamic programming optimal substructure.`,
      citations: [
        {
          chunk_id: 'chk-summary-p1',
          source_id: primary.id,
          source_name: primary.filename,
          page_start: 1,
          page_end: 1,
          excerpt:
            primary.doc_type === 'syllabus'
              ? 'Module 1: Process Synchronization & Deadlock Avoidance'
              : 'Deadlock avoidance requires each process to declare its maximum claim for each resource type in advance.',
          extraction_method: 'embedded',
        },
      ],
      retrievalTrace: [
        {
          chunk_id: 'chk-summary-p1',
          source_name: primary.filename,
          page_start: 1,
          dense_rank: 1,
          lexical_rank: 3,
          rrf_score: 0.0320,
          extraction_method: 'embedded',
        },
      ],
    };
  }

  async streamQuestion(
    workspaceId: string,
    body: QuestionRequestBody,
    onEvent: (event: QuestionSseEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.ensureDemoPdfsLoaded();
    const isDemo = workspaceId === DEMO_WORKSPACE_ID;

    if (!isDemo) {
      this.requireAuth();
    } else {
      const violation = body.allow_web_search
        ? { status: 403, code: 'DEMO_WEB_SEARCH_FORBIDDEN', message: 'Web search is unavailable in Demo.' }
        : body.preferred_provider && body.preferred_provider !== 'default'
          ? { status: 403, code: 'DEMO_READ_ONLY', message: 'Answer engine settings are unavailable in Demo.' }
          : body.conversation_id !== null
            ? {
                status: 422, code: 'DEMO_NON_PERSISTENT_CHAT',
                message: 'Demo Q&A is non-persistent; conversation_id must be null.',
              }
            : null;
      if (violation) {
        throw new ApiClientError(violation.status, {
          code: violation.code,
          message: violation.message,
          retryable: false,
          request_id: makeUuid(),
        });
      }
    }

    const questionText = body.question.trim();
    if (!questionText) {
      throw new ApiClientError(422, {
        code: 'EMPTY_QUESTION',
        message: 'Question cannot be empty.',
        retryable: false,
        request_id: makeUuid(),
      });
    }

    const workspaceSources = this.sourcesByWorkspace.get(workspaceId) ?? [];
    const resolved = resolveSelectedReadySources(
      workspaceSources,
      body.selected_source_ids,
    );
    if (!resolved.valid) {
      throw new ApiClientError(422, {
        code: resolved.code,
        message: resolved.message,
        retryable: false,
        request_id: makeUuid(),
      });
    }

    if (resolved.sources.length === 0) {
      throw new ApiClientError(422, {
        code: 'NO_READY_SOURCES',
        message: 'Upload or select at least one ready PDF source before asking a question.',
        retryable: false,
        request_id: makeUuid(),
      });
    }

    const requestId = makeUuid();

    // Stage 1: Rewriting
    onEvent({
      event: 'status',
      data: {
        request_id: requestId,
        stage: 'rewriting',
        message: 'Normalizing query against recent turns…',
      },
    });
    await sleep(340, signal);

    // Stage 2: Retrieving
    onEvent({
      event: 'status',
      data: {
        request_id: requestId,
        stage: 'retrieving',
        message: `Running hybrid pgvector + tsvector RRF across ${resolved.sources.length} source${resolved.sources.length === 1 ? '' : 's'}…`,
      },
    });
    await sleep(580, signal);

    const fixture = this.resolveFixtureAnswer(questionText, resolved.sources);

    let conversationId: string | null = null;
    let userMessageId: string | null = null;
    let assistantMessageId: string | null = null;

    if (!isDemo) {
      let convId = body.conversation_id;
      if (!convId) {
        const createdConv = await this.createConversation(
          workspaceId,
          questionText.slice(0, 64),
        );
        convId = createdConv.id;
      }
      conversationId = convId;
      userMessageId = makeUuid();
      assistantMessageId = makeUuid();
    }

    const webFallback = Boolean(!isDemo && body.allow_web_search && fixture.abstained);
    const groundingMode: GroundingMode = webFallback
      ? 'web_fallback'
      : fixture.abstained ? 'abstained' : 'sources';
    const abstentionMessage =
      fixture.abstentionMessage ?? 'The selected sources do not contain enough evidence to answer this.';
    const content = webFallback
      ? '**Offline preview.** This example shows how a web answer and its links appear when your selected PDFs lack evidence. No web search was performed.'
      : fixture.abstained ? abstentionMessage : fixture.markdown;
    const webCitations: WebCitationItem[] = webFallback ? [
      { title: 'Example web source', url: 'https://example.com/' },
    ] : [];

    if (groundingMode === 'abstained') {
      onEvent({
        event: 'abstained',
        data: {
          request_id: requestId,
          abstained: true,
          reason: fixture.abstentionReason ?? 'insufficient_evidence',
          message: abstentionMessage,
        },
      });
    } else {
      onEvent({
        event: 'status',
        data: {
          request_id: requestId,
          stage: 'generating',
          message: webFallback
            ? 'Preparing an offline web fallback preview…'
            : 'Synthesizing source-grounded response…',
        },
      });
      await sleep(420, signal);

      for (const text of chunkStreamTokens(content, 28)) {
        onEvent({ event: 'token', data: { request_id: requestId, text } });
        await sleep(22, signal);
      }
    }

    const citations = fixture.abstained ? [] : fixture.citations;
    onEvent({ event: 'citations', data: { request_id: requestId, items: citations } });
    if (webFallback) {
      onEvent({
        event: 'web_citations',
        data: { request_id: requestId, grounding_mode: 'web_fallback', items: webCitations },
      });
    }

    onEvent({
      event: 'retrieval_trace',
      data: { request_id: requestId, items: fixture.retrievalTrace },
    });

    if (!isDemo && conversationId && userMessageId && assistantMessageId) {
      onEvent({
        event: 'status',
        data: {
          request_id: requestId,
          stage: 'saving',
          message: 'Persisting conversation turn…',
        },
      });
      await sleep(120, signal);
      const list = this.messagesByConversation.get(conversationId) ?? [];
      const ts = nowIso();
      list.push(
        {
          id: userMessageId,
          conversation_id: conversationId,
          role: 'user',
          content: questionText,
          citations_json: [],
          retrieval_trace_json: [],
          abstained: false,
          created_at: ts,
        },
        {
          id: assistantMessageId,
          conversation_id: conversationId,
          role: 'assistant',
          content,
          original_question: questionText,
          citations_json: citations,
          retrieval_trace_json: fixture.retrievalTrace,
          abstained: Boolean(fixture.abstained),
          abstention_reason: fixture.abstentionReason,
          grounding_mode: groundingMode,
          web_citations_json: webCitations,
          created_at: nowIso(),
        },
      );
      this.messagesByConversation.set(conversationId, list);
      const conv = (this.conversationsByWorkspace.get(workspaceId) ?? []).find(
        (c) => c.id === conversationId,
      );
      if (conv) conv.updated_at = nowIso();
    }

    onEvent({
      event: 'done',
      data: {
        request_id: requestId,
        conversation_id: conversationId,
        user_message_id: userMessageId,
        assistant_message_id: assistantMessageId,
        abstained: Boolean(fixture.abstained),
        grounding_mode: groundingMode,
      },
    });
  }

  async listCurriculumAudits(workspaceId: string): Promise<{ items: AuditSummary[] }> {
    if (workspaceId !== DEMO_WORKSPACE_ID) this.requireAuth();
    const audits = this.auditsByWorkspace.get(workspaceId) ?? [];
    return {
      items: audits.map((a) => ({
        id: a.id,
        workspace_id: a.workspace_id,
        syllabus_source_id: a.syllabus_source_id,
        status: a.status,
        topic_count: a.topics.length,
        error_code: a.error_code,
        created_at: a.created_at,
        updated_at: a.updated_at,
      })),
    };
  }

  async getCurriculumAudit(
    workspaceId: string,
    auditId: string,
  ): Promise<CurriculumAudit> {
    if (workspaceId !== DEMO_WORKSPACE_ID) this.requireAuth();
    const found = (this.auditsByWorkspace.get(workspaceId) ?? []).find(
      (a) => a.id === auditId,
    );
    if (!found) {
      throw new ApiClientError(404, {
        code: 'AUDIT_NOT_FOUND',
        message: 'Curriculum audit was not found.',
        retryable: false,
        request_id: makeUuid(),
      });
    }
    return {
      ...found,
      topics: found.topics.map((t) => ({ ...t, citations: [...t.citations] })),
    };
  }

  async createCurriculumAudit(
    workspaceId: string,
    body: CreateAuditRequestBody,
  ): Promise<CreateAuditAccepted> {
    this.requireAuth();
    this.assertNotDemoMutation(workspaceId);

    const sources = this.sourcesByWorkspace.get(workspaceId) ?? [];
    const syllabus = sources.find(
      (s) =>
        s.id === body.syllabus_source_id &&
        s.status === 'ready' &&
        s.doc_type === 'syllabus',
    );
    if (!syllabus) {
      throw new ApiClientError(422, {
        code: 'INVALID_SYLLABUS_SOURCE',
        message: 'Select a ready source tagged as syllabus to run a curriculum audit.',
        retryable: false,
        request_id: makeUuid(),
      });
    }

    const comparisons = body.comparison_source_ids
      .map((id) =>
        sources.find(
          (s) =>
            s.id === id &&
            s.status === 'ready' &&
            (s.doc_type === 'notes' || s.doc_type === 'pyq'),
        ),
      )
      .filter((s): s is SourceDocument => Boolean(s));

    if (
      comparisons.length === 0 ||
      comparisons.length !== body.comparison_source_ids.length
    ) {
      throw new ApiClientError(422, {
        code: 'INVALID_COMPARISON_SOURCES',
        message: 'Select one or more ready notes or PYQ sources for comparison.',
        retryable: false,
        request_id: makeUuid(),
      });
    }

    const auditId = makeUuid();
    const created = nowIso();
    const audit: CurriculumAudit = {
      id: auditId,
      workspace_id: workspaceId,
      syllabus_source_id: syllabus.id,
      comparison_source_ids: comparisons.map((c) => c.id),
      status: 'processing',
      topics: [],
      error_code: null,
      error_message: null,
      created_at: created,
      updated_at: created,
    };

    const list = this.auditsByWorkspace.get(workspaceId) ?? [];
    this.auditsByWorkspace.set(workspaceId, [audit, ...list]);

    // Resolve asynchronously into a realistic curriculum audit referencing the selected comparison sources
    const primaryComp = comparisons[0];
    const compDocType: 'notes' | 'pyq' =
      primaryComp.doc_type === 'pyq' ? 'pyq' : 'notes';

    setTimeout(() => {
      const target = (this.auditsByWorkspace.get(workspaceId) ?? []).find(
        (a) => a.id === auditId,
      );
      if (!target) return;
      const hasMoreSources = comparisons.length > 1;
      const secondaryComp = comparisons[1] ?? primaryComp;
      const secDocType: 'notes' | 'pyq' =
        secondaryComp.doc_type === 'pyq' ? 'pyq' : 'notes';

      target.status = 'ready';
      target.updated_at = nowIso();
      target.topics = [
        {
          module: 'Module 1: Process Synchronization & Deadlock Avoidance',
          topic: "Banker's Algorithm Safety & Resource-Request Checks",
          status: 'covered',
          coverage_score: 0.90,
          citations: [
            {
              source_id: primaryComp.id,
              source_name: primaryComp.filename,
              doc_type: compDocType,
              page_start: 1,
              page_end: 1,
              chunk_id: `chk-${primaryComp.id.slice(0, 6)}-p1`,
              excerpt:
                'In the Banker Algorithm safety check, Work is initialized to Available and Finish[i] is set to false for all n processes.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 2: Memory Management & Virtual Memory',
          topic: "Page Replacement Policies & Belady's Anomaly",
          status: 'covered',
          coverage_score: 0.94,
          citations: [
            {
              source_id: primaryComp.id,
              source_name: primaryComp.filename,
              doc_type: compDocType,
              page_start: Math.min(2, primaryComp.total_pages ?? 1),
              page_end: Math.min(2, primaryComp.total_pages ?? 1),
              chunk_id: `chk-${primaryComp.id.slice(0, 6)}-p2`,
              excerpt:
                'Belady anomaly occurs under FIFO page replacement when increasing the number of allocated physical page frames paradoxically causes an increase in the total number of page faults.',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 2: Memory Management & Virtual Memory',
          topic: 'Thrashing & Denning Working-Set Model',
          status: 'covered',
          coverage_score: 0.85,
          citations: [
            {
              source_id: primaryComp.id,
              source_name: primaryComp.filename,
              doc_type: compDocType,
              page_start: Math.min(4, primaryComp.total_pages ?? 1),
              page_end: Math.min(4, primaryComp.total_pages ?? 1),
              chunk_id: `chk-${primaryComp.id.slice(0, 6)}-p4`,
              excerpt:
                'Denning Working-Set Model defines the working set W(t, Delta) as the set of distinct pages referenced in the most recent Delta virtual time window.',
              extraction_method:
                (primaryComp.extraction_summary.ocr_pages ?? 0) > 0
                  ? 'ocr'
                  : 'embedded',
            },
          ],
        },
        {
          module: 'Module 3: Recurrence Analysis & Dynamic Programming',
          topic: 'Master Theorem Regularity Cases',
          status: 'covered',
          coverage_score: 0.93,
          citations: [
            {
              source_id: primaryComp.id,
              source_name: primaryComp.filename,
              doc_type: compDocType,
              page_start: Math.min(3, primaryComp.total_pages ?? 1),
              page_end: Math.min(3, primaryComp.total_pages ?? 1),
              chunk_id: `chk-${primaryComp.id.slice(0, 6)}-p3`,
              excerpt:
                'The Master Theorem provides direct asymptotic bounds for divide-and-conquer recurrences of the form T(n) = aT(n/b) + f(n)',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 3: Recurrence Analysis & Dynamic Programming',
          topic: 'Dynamic Programming Optimal Substructure Proofs',
          status: hasMoreSources ? 'covered' : 'weak',
          coverage_score: hasMoreSources ? 0.78 : 0.36,
          citations: [
            {
              source_id: secondaryComp.id,
              source_name: secondaryComp.filename,
              doc_type: secDocType,
              page_start: Math.min(5, secondaryComp.total_pages ?? 1),
              page_end: Math.min(5, secondaryComp.total_pages ?? 1),
              chunk_id: `chk-${secondaryComp.id.slice(0, 6)}-p5`,
              excerpt:
                'Dynamic programming applies when problems exhibit optimal substructure and overlapping subproblems',
              extraction_method: 'embedded',
            },
          ],
        },
        {
          module: 'Module 4: Distributed Consensus & Fault Tolerance',
          topic: 'Raft Leader Election & Log Replication Safety',
          status: 'missing',
          coverage_score: 0.07,
          citations: [],
        },
      ];
    }, 1100);

    return { audit_id: auditId, status: 'processing' };
  }
}
