import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, of, throwError } from 'rxjs';
import { catchError, finalize, map, tap, timeout } from 'rxjs/operators';
import { BrowserSseEvent, BrowserTransportService } from '@platform-core/services/browser-transport.service';

// ============================================================================
// Interfaces
// ============================================================================

export type DocumentType = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'csv' | 'txt' | 'md' | 'other';

export interface DocumentInfo {
  id: string;
  name: string;
  type: DocumentType;
  size: number;
  uploaded_at: string;
  page_count?: number | null;
  word_count?: number | null;
  char_count?: number | null;
  has_text: boolean;
}

export interface DocumentVersion {
  version_id: string;
  operation: string;
  label: string;
  created_at: string;
  prompt?: string | null;
  base_version_id?: string | null;
  output_type?: string | null;
  wrote_file?: boolean;
}

export interface DocumentContent {
  info: DocumentInfo;
  text: string;
  truncated: boolean;
  versions: DocumentVersion[];
  messages?: DocumentConversationMessage[];
  session_key?: string | null;
  mime_type?: string | null;
  raw_url?: string | null;
  skill?: {
    id?: string | null;
    name?: string | null;
    metadata?: Record<string, unknown> | null;
    error?: string | null;
  } | null;
}

export type AIOperation =
  | 'summarize'
  | 'key_points'
  | 'action_items'
  | 'translate'
  | 'rewrite'
  | 'extract_data'
  | 'tone'
  | 'qa'
  | 'freeform';

export interface AIResult {
  operation: AIOperation;
  document_id: string;
  result: unknown;
  proposal_id?: string | null;
  version_id?: string | null;
  version_label?: string | null;
  output_type?: string | null;
  wrote_file?: boolean;
  version?: DocumentVersion | null;
}

export interface DocumentAIRun {
  id: string;
  document_id: string;
  operation: AIOperation;
  prompt?: string | null;
  kind: 'operation' | 'proposal';
  status: 'queued' | 'running' | 'done' | 'failed';
  title: string;
  result?: AIResult | null;
  error?: string | null;
  base_version_id?: string | null;
  selection_context?: DocumentSelectionContext | null;
  created_at: string;
  updated_at: string;
  started_at?: string | null;
  finished_at?: string | null;
}

export type DocumentAIStreamEvent =
  | { type: 'run'; run: DocumentAIRun }
  | { type: 'status'; label: string }
  | { type: 'result'; result: AIResult }
  | { type: 'error'; detail: string }
  | { type: 'done'; ok: boolean; run_id?: string };

export interface DocumentSelectionContext {
  text: string;
  label: string;
  source: string;
  document_id?: string;
  version_id?: string | null;
  preview_state?: string | null;
  metadata?: Record<string, unknown>;
}

export interface DocumentConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  context?: string | null;
  status?: 'accepted' | 'rejected' | null;
  proposalFor?: boolean;
  created_at?: string | null;
  metadata?: Record<string, unknown>;
}

export interface DocumentPreviewPage {
  page: number;
  image: string;
  text: string;
  width?: number;
  height?: number;
}

export interface DocumentPreview {
  type: 'html' | 'text' | 'pdf-pages';
  format?: string;
  html?: string;
  text?: string;
  pages?: DocumentPreviewPage[];
  page_count?: number;
  sheet_name?: string;
  truncated?: boolean;
}

export interface DocumentAnnotation {
  id: string;
  content: string;
  target_type: string;
  target_id?: string | null;
  created_at: string;
  author: string;
}

export interface DocumentCompareResult {
  left_ref: string;
  right_ref: string;
  identical: boolean;
  summary: {
    added_lines: number;
    removed_lines: number;
  };
  diff: string;
}

export interface SummaryResult {
  executive_summary: string;
  one_liner: string;
  length_estimate: 'court' | 'moyen' | 'long';
}

export interface KeyPointsResult {
  points: string[];
  themes: string[];
  conclusion: string;
}

export interface ActionItemsResult {
  actions: { task: string; owner: string | null; deadline: string | null; priority: 'high' | 'medium' | 'low' }[];
  decisions: string[];
}

export interface TranslationResult {
  translation: string;
  target_language: string;
}

export interface RewriteResult {
  rewritten: string;
  style_applied: string;
}

export interface ExtractDataResult {
  figures: { label: string; value: string; unit: string | null }[];
  dates: { label: string; date: string }[];
  entities: { persons: string[]; organizations: string[]; locations: string[] };
  tables: { title: string; headers: string[]; rows: string[][] }[];
}

export interface ToneResult {
  tone: string;
  sentiment: string;
  formality: number;
  complexity: number;
  target_audience: string;
  strengths: string[];
  improvements: string[];
}

export interface RuntimeInfo {
  configured: boolean;
  runtime_id: string | null;
  context_id: string;
  project_id?: string;
  agent_id?: string | null;
}

export type AgentInfo = RuntimeInfo;

export type UploadStatus = 'idle' | 'uploading' | 'done' | 'error';

interface ListDocumentsResponse {
  documents?: unknown[];
}

interface GetDocumentResponse {
  info?: unknown;
  document?: unknown;
  content?: string;
  text?: string;
  versions?: unknown[];
  messages?: unknown[];
  assistant_messages?: unknown[];
  session_key?: string | null;
  mime_type?: string | null;
  skill?: DocumentContent['skill'];
}

interface VersionContentResponse {
  result?: unknown;
  content?: unknown;
  version?: unknown;
}

interface DocumentsAIResponse {
  operation?: AIOperation;
  document_id?: string;
  result?: unknown;
  content?: unknown;
  version?: unknown;
  document?: unknown;
  version_id?: string | null;
  version_label?: string | null;
  output_type?: string | null;
  wrote_file?: boolean;
  proposal_id?: string | null;
  proposal?: unknown;
}

interface ListAIRunsResponse {
  runs?: unknown[];
}

interface ListAnnotationsResponse {
  annotations?: unknown[];
}

// ============================================================================
// Service
// ============================================================================

@Injectable({ providedIn: 'root' })
export class DocumentsService {
  static readonly DOCUMENTS_RUNTIME_CONTEXT_ID = '__documents__';
  static readonly AGENT_PROJECT_ID = DocumentsService.DOCUMENTS_RUNTIME_CONTEXT_ID;

  private readonly apiBaseUrl = '/platform/backend/m/documents';

  private readonly _documents = new BehaviorSubject<DocumentInfo[]>([]);
  private readonly _selectedDocument = new BehaviorSubject<DocumentContent | null>(null);
  private readonly _isLoading = new BehaviorSubject<boolean>(false);
  private readonly _uploadStatus = new BehaviorSubject<UploadStatus>('idle');
  private readonly _runtimeInfo = new BehaviorSubject<RuntimeInfo | null>(null);

  readonly documents$ = this._documents.asObservable();
  readonly selectedDocument$ = this._selectedDocument.asObservable();
  readonly isLoading$ = this._isLoading.asObservable();
  readonly uploadStatus$ = this._uploadStatus.asObservable();
  readonly runtimeInfo$ = this._runtimeInfo.asObservable();
  readonly agentInfo$ = this.runtimeInfo$;

  constructor(
    private http: HttpClient,
    private transport: BrowserTransportService,
  ) {}

  // --------------------------------------------------------------------------
  // Documents CRUD
  // --------------------------------------------------------------------------

  loadDocuments(): Observable<DocumentInfo[]> {
    this._isLoading.next(true);
    return this.http.get<ListDocumentsResponse>(`${this.apiBaseUrl}/`).pipe(
      timeout(15000),
      map((response) => (response.documents || []).map((doc) => this.normalizeDocumentInfo(doc))),
      tap((docs) => {
        this._documents.next(docs);
      }),
      finalize(() => {
        this._isLoading.next(false);
      }),
      catchError(() => {
        return of([]);
      }),
    );
  }

  openDocument(docId: string): Observable<DocumentContent> {
    this._isLoading.next(true);
    return this.http.get<GetDocumentResponse>(`${this.apiBaseUrl}/${encodeURIComponent(docId)}/content`).pipe(
      timeout(15000),
      map((response) => {
        const document = response.info || response.document || response;
        const versions = response.versions || (document as { versions?: unknown[] })?.versions || [];
        return {
          info: this.normalizeDocumentInfo(document),
          text: response.text || response.content || '',
          truncated: false,
          versions: versions.map((version) => this.normalizeDocumentVersion(version)),
          messages: (response.assistant_messages || response.messages || []).map((message) => this.normalizeConversationMessage(message)),
          session_key: response.session_key || null,
          mime_type: response.mime_type || null,
          raw_url: this.rawDocumentUrl(docId),
          skill: response.skill || null,
        };
      }),
      tap((content) => {
        this._selectedDocument.next(content);
      }),
      finalize(() => {
        this._isLoading.next(false);
      }),
      catchError((err) => {
        return throwError(() => err);
      }),
    );
  }

  closeDocument(): void {
    this._selectedDocument.next(null);
  }

  deleteDocument(docId: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success?: boolean }>(`${this.apiBaseUrl}/${encodeURIComponent(docId)}`).pipe(
      map((response) => ({ success: response.success !== false })),
      tap(() => {
        this._documents.next(this._documents.value.filter((doc) => doc.id !== docId));
        if (this._selectedDocument.value?.info.id === docId) {
          this._selectedDocument.next(null);
        }
      }),
    );
  }

  // --------------------------------------------------------------------------
  // Version management
  // --------------------------------------------------------------------------

  getVersionContent(docId: string, versionId: string): Observable<unknown> {
    return this.http.get<VersionContentResponse>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/versions/${encodeURIComponent(versionId)}/content`,
    ).pipe(
      map((response) => this.normalizeVersionContent(docId, versionId, response.result ?? response.content ?? response.version)),
    );
  }

  addVersionToSelected(version: DocumentVersion, baseVersionId?: string | null): void {
    const current = this._selectedDocument.value;
    if (!current) return;
    const versions = this.truncateVersionsAfter(current.versions || [], baseVersionId);
    this._selectedDocument.next({
      ...current,
      versions: [...versions, version],
    });
  }

  replaceVersionInSelected(version: DocumentVersion): void {
    const current = this._selectedDocument.value;
    if (!current) return;
    const versions = (current.versions || []).map((existing) =>
      existing.version_id === version.version_id ? version : existing,
    );
    this._selectedDocument.next({ ...current, versions });
  }

  private truncateVersionsAfter(versions: DocumentVersion[], baseVersionId?: string | null): DocumentVersion[] {
    if (baseVersionId === undefined) return [...versions];
    if (!baseVersionId) return [];
    const index = versions.findIndex((version) => version.version_id === baseVersionId);
    return index >= 0 ? versions.slice(0, index + 1) : [...versions];
  }

  private normalizeConversationMessage(raw: unknown): DocumentConversationMessage {
    const data = (raw && typeof raw === 'object') ? raw as Record<string, any> : {};
    const role = data['role'] === 'user' ? 'user' : 'assistant';
    const text = String(data['text'] ?? data['content'] ?? data['message'] ?? '');
    const status = data['status'] === 'accepted' || data['status'] === 'rejected' ? data['status'] : null;
    return {
      id: String(data['id'] || `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`),
      role,
      text,
      context: data['context'] ? String(data['context']) : null,
      status,
      proposalFor: Boolean(data['proposalFor'] ?? data['proposal_for']),
      created_at: data['created_at'] || data['timestamp'] || null,
      metadata: (data['metadata'] && typeof data['metadata'] === 'object') ? data['metadata'] : {},
    };
  }

  // --------------------------------------------------------------------------
  // Upload
  // --------------------------------------------------------------------------

  uploadFile(file: File): Observable<DocumentInfo> {
    this._uploadStatus.next('uploading');
    const formData = new FormData();
    formData.append('file', file, file.name);

    return this.http.post<{ success?: boolean; document?: unknown; error?: string } | unknown>(
      `${this.apiBaseUrl}/upload`,
      formData,
    ).pipe(
      map((response) => {
        const payload = response as { success?: boolean; document?: unknown; error?: string };
        const document = payload.document || response;
        if (payload.success === false || !document) {
          throw new Error(payload.error || 'Upload failed');
        }
        return this.normalizeDocumentInfo(document);
      }),
      tap((document) => {
        this._uploadStatus.next('done');
        this._documents.next([document, ...this._documents.value]);
      }),
      catchError((err) => {
        this._uploadStatus.next('error');
        return throwError(() => err);
      }),
    );
  }

  resetUploadStatus(): void {
    this._uploadStatus.next('idle');
  }

  // --------------------------------------------------------------------------
  // Runtime
  // --------------------------------------------------------------------------

  getRuntimeInfo(): Observable<RuntimeInfo> {
    const fallback = {
      configured: false,
      runtime_id: null,
      context_id: DocumentsService.DOCUMENTS_RUNTIME_CONTEXT_ID,
      project_id: DocumentsService.DOCUMENTS_RUNTIME_CONTEXT_ID,
      agent_id: null,
    } as RuntimeInfo;

    this._runtimeInfo.next(fallback);
    return of(fallback);
  }

  getAgentInfo(): Observable<RuntimeInfo> {
    return this.getRuntimeInfo();
  }

  // --------------------------------------------------------------------------
  // AI operations
  // --------------------------------------------------------------------------

  summarize(docId: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'summarize', undefined, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  keyPoints(docId: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'key_points', undefined, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  actionItems(docId: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'action_items', undefined, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  translate(docId: string, targetLanguage: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'translate', targetLanguage, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  rewrite(docId: string, style: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'rewrite', style, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  extractData(docId: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'extract_data', undefined, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  toneAnalysis(docId: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'tone', undefined, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  askQuestion(
    docId: string,
    question: string,
    saveMode = 'new_version',
    replaceVersionId?: string | null,
    persistResult = false,
    baseVersionId?: string | null,
  ): Observable<AIResult> {
    return this.runAI(docId, 'qa', question, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  freeformPrompt(docId: string, prompt: string, saveMode = 'new_version', replaceVersionId?: string | null, persistResult = true, baseVersionId?: string | null): Observable<AIResult> {
    return this.runAI(docId, 'freeform', prompt, saveMode, replaceVersionId, persistResult, null, baseVersionId || null);
  }

  runAIForAssistant(
    docId: string,
    operation: AIOperation,
    prompt?: string | null,
    selectionContext?: DocumentSelectionContext | null,
    baseVersionId?: string | null,
  ): Observable<AIResult> {
    return this.runAI(docId, operation, prompt || undefined, 'new_version', null, false, selectionContext || null, baseVersionId || null);
  }

  proposeAI(
    docId: string,
    operation: AIOperation,
    prompt?: string | null,
    selectionContext?: DocumentSelectionContext | null,
    baseVersionId?: string | null,
  ): Observable<AIResult> {
    return this.http.post<DocumentsAIResponse>(`${this.apiBaseUrl}/ai/propose`, {
      document_id: docId,
      operation,
      prompt: prompt || null,
      save_mode: 'new_version',
      replace_version_id: null,
      base_version_id: baseVersionId || null,
      persist_result: false,
      selection_context: selectionContext || null,
    }).pipe(
      map((response) => this.normalizeAIResponse(docId, operation, prompt || undefined, response)),
    );
  }

  createAIRun(
    docId: string,
    operation: AIOperation,
    prompt: string | null | undefined,
    kind: 'operation' | 'proposal',
    selectionContext?: DocumentSelectionContext | null,
    baseVersionId?: string | null,
  ): Observable<DocumentAIRun> {
    return this.http.post<unknown>(`${this.apiBaseUrl}/ai/runs`, {
      document_id: docId,
      operation,
      prompt: prompt || null,
      kind,
      save_mode: 'new_version',
      replace_version_id: null,
      base_version_id: baseVersionId || null,
      persist_result: false,
      selection_context: selectionContext || null,
    }).pipe(
      map((response) => this.normalizeAIRun(response)),
    );
  }

  listAIRuns(docId?: string | null, activeOnly = false): Observable<DocumentAIRun[]> {
    const params: Record<string, string> = {};
    if (docId) params['document_id'] = docId;
    if (activeOnly) params['active_only'] = 'true';
    return this.http.get<ListAIRunsResponse>(`${this.apiBaseUrl}/ai/runs`, { params }).pipe(
      map((response) => (response.runs || []).map((run) => this.normalizeAIRun(run))),
    );
  }

  getAIRun(runId: string): Observable<DocumentAIRun> {
    return this.http.get<unknown>(`${this.apiBaseUrl}/ai/runs/${encodeURIComponent(runId)}`).pipe(
      map((response) => this.normalizeAIRun(response)),
    );
  }

  streamAIRun(runId: string): Observable<DocumentAIStreamEvent> {
    return this.transport.streamSse<DocumentAIStreamEvent>(
      `${this.apiBaseUrl}/ai/runs/${encodeURIComponent(runId)}/stream`,
      {
        method: 'GET',
        mapEvent: (raw: BrowserSseEvent) => {
          const eventType = raw.event || 'message';
          try {
            const data = typeof raw.data === 'string' ? JSON.parse(raw.data) : raw.data;
            if (eventType === 'run' && data?.run) {
              return { type: 'run', run: this.normalizeAIRun(data.run) };
            }
            if (eventType === 'result' && data?.result) {
              const result = data.result as DocumentsAIResponse;
              const operation = (result.operation || 'freeform') as AIOperation;
              const docId = result.document_id || '';
              return { type: 'result', result: this.normalizeAIResponse(docId, operation, undefined, result) };
            }
            return { type: eventType, ...(data || {}) } as DocumentAIStreamEvent;
          } catch {
            return null;
          }
        },
      },
    );
  }

  acceptProposal(docId: string, proposalId: string, baseVersionId?: string | null): Observable<AIResult> {
    return this.http.post<DocumentsAIResponse>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/proposals/accept`,
      { proposal_id: proposalId, base_version_id: baseVersionId || null },
    ).pipe(
      map((response) => this.normalizeAIResponse(docId, (response.operation || 'freeform') as AIOperation, undefined, response)),
      tap((result) => {
        if (!result.version_id) return;
        this.addVersionToSelected(result.version || {
          version_id: result.version_id,
          operation: result.operation,
          label: result.version_label || result.operation,
          created_at: new Date().toISOString(),
          prompt: null,
          base_version_id: baseVersionId || null,
          output_type: result.output_type ?? null,
          wrote_file: result.wrote_file ?? false,
        }, baseVersionId || null);
      }),
    );
  }

  rejectProposal(docId: string, proposalId: string): Observable<{ success: boolean }> {
    return this.http.post<{ success?: boolean }>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/proposals/reject`,
      { proposal_id: proposalId },
    ).pipe(map((response) => ({ success: response.success !== false })));
  }

  restoreVersion(docId: string, versionId: string): Observable<AIResult> {
    return this.http.post<DocumentsAIResponse>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/versions/${encodeURIComponent(versionId)}/restore`,
      {},
    ).pipe(
      map((response) => this.normalizeAIResponse(docId, 'freeform', undefined, response)),
      tap((result) => {
        if (!result.version_id) return;
        this.addVersionToSelected(result.version || {
          version_id: result.version_id,
          operation: result.operation,
          label: result.version_label || 'Version restaurée',
          created_at: new Date().toISOString(),
          prompt: null,
          base_version_id: versionId,
          output_type: result.output_type ?? null,
          wrote_file: result.wrote_file ?? false,
        }, versionId);
      }),
    );
  }

  fetchRawDocument(docId: string, rawUrl?: string | null): Observable<Blob> {
    void docId;
    const url = rawUrl || this.rawDocumentUrl(docId);
    return this.http.get(url, { responseType: 'blob' });
  }

  fetchDocumentPreview(docId: string): Observable<DocumentPreview> {
    return this.http.get<DocumentPreview>(`${this.apiBaseUrl}/${encodeURIComponent(docId)}/preview`);
  }

  fetchVersionPreview(docId: string, versionId: string): Observable<DocumentPreview> {
    return this.http.get<DocumentPreview>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/versions/${encodeURIComponent(versionId)}/preview`,
    );
  }

  fetchProposalPreview(docId: string, proposalId: string): Observable<DocumentPreview> {
    return this.http.get<DocumentPreview>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/proposals/${encodeURIComponent(proposalId)}/preview`,
    );
  }

  downloadDocumentBlob(docId: string): Observable<Blob> {
    return this.http.get(this.downloadDocumentUrl(docId), { responseType: 'blob' });
  }

  listAnnotations(docId: string): Observable<DocumentAnnotation[]> {
    return this.http.get<ListAnnotationsResponse>(`${this.apiBaseUrl}/${encodeURIComponent(docId)}/annotations`).pipe(
      map((response) => (response.annotations || []).map((item) => this.normalizeAnnotation(item))),
    );
  }

  addAnnotation(
    docId: string,
    body: { content: string; target_type?: string; target_id?: string | null }
  ): Observable<DocumentAnnotation> {
    return this.http.post<unknown>(`${this.apiBaseUrl}/${encodeURIComponent(docId)}/annotations`, body).pipe(
      map((response) => this.normalizeAnnotation(response)),
    );
  }

  compareVersions(docId: string, leftRef: string, rightRef: string): Observable<DocumentCompareResult> {
    return this.http.get<DocumentCompareResult>(
      `${this.apiBaseUrl}/${encodeURIComponent(docId)}/compare`,
      { params: { left: leftRef, right: rightRef } },
    );
  }

  // --------------------------------------------------------------------------
  // Utilities
  // --------------------------------------------------------------------------

  formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  formatDate(iso: string): string {
    if (!iso) return '';
    const date = new Date(iso);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / 86400000);
    if (diffDays === 0) return 'Aujourd\'hui ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (diffDays === 1) return 'Hier';
    if (diffDays < 7) return date.toLocaleDateString('fr', { weekday: 'long' });
    return date.toLocaleDateString('fr', { day: 'numeric', month: 'short', year: diffDays > 365 ? 'numeric' : undefined });
  }

  formatShortDate(iso: string): string {
    if (!iso) return '';
    const date = new Date(iso);
    return date.toLocaleDateString('fr', { day: 'numeric', month: 'short' });
  }

  typeIcon(type: DocumentType): string {
    const icons: Record<DocumentType, string> = {
      pdf: 'file-pdf',
      docx: 'file-word',
      pptx: 'file-powerpoint',
      xlsx: 'file-excel',
      csv: 'file-csv',
      txt: 'file-alt',
      md: 'file-alt',
      other: 'file',
    };
    return icons[type] ?? 'file';
  }

  typeColor(type: DocumentType): string {
    const colors: Record<DocumentType, string> = {
      pdf: '#ef4444',
      docx: '#3b82f6',
      pptx: '#f59e0b',
      xlsx: '#10b981',
      csv: '#10b981',
      txt: '#6b7280',
      md: '#8b5cf6',
      other: '#6b7280',
    };
    return colors[type] ?? '#6b7280';
  }

  acceptedMimeTypes(): string {
    return [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'text/csv',
      'text/plain',
      'text/markdown',
    ].join(',');
  }

  rawDocumentUrl(docId: string): string {
    return `${this.apiBaseUrl}/${encodeURIComponent(docId)}/raw`;
  }

  versionRawUrl(docId: string, versionId: string): string {
    return `${this.apiBaseUrl}/${encodeURIComponent(docId)}/versions/${encodeURIComponent(versionId)}/raw`;
  }

  proposalRawUrl(docId: string, proposalId: string): string {
    return `${this.apiBaseUrl}/${encodeURIComponent(docId)}/proposals/${encodeURIComponent(proposalId)}/raw`;
  }

  downloadDocumentUrl(docId: string): string {
    return `${this.apiBaseUrl}/${encodeURIComponent(docId)}/download`;
  }

  private runAI(
    docId: string,
    operation: AIOperation,
    prompt: string | undefined,
    saveMode: string,
    replaceVersionId?: string | null,
    persistResult = true,
    selectionContext?: DocumentSelectionContext | null,
    baseVersionId?: string | null,
  ): Observable<AIResult> {
    return this.http.post<DocumentsAIResponse>(`${this.apiBaseUrl}/ai`, {
      document_id: docId,
      operation,
      prompt: prompt || null,
      save_mode: saveMode,
      replace_version_id: replaceVersionId || null,
      base_version_id: baseVersionId || null,
      persist_result: persistResult,
      selection_context: selectionContext || null,
    }).pipe(
      map((response) => this.normalizeAIResponse(docId, operation, prompt, response)),
    );
  }

  private normalizeAIResponse(
    docId: string,
    operation: AIOperation,
    prompt: string | undefined,
    response: DocumentsAIResponse,
  ): AIResult {
    const version = response.version as Partial<DocumentVersion> & { id?: string; content?: unknown } | undefined;
    const operationValue = (response.operation || version?.operation || operation) as AIOperation;
    const result = response.result ?? response.content ?? version?.content ?? '';
    return {
      operation: operationValue,
      document_id: response.document_id || docId,
      result: this.normalizeAIResult(operationValue, prompt, result),
      proposal_id: response.proposal_id || null,
      version_id: response.version_id || version?.version_id || version?.id || null,
      version_label: response.version_label || version?.label || null,
      output_type: response.output_type ?? version?.output_type ?? null,
      wrote_file: response.wrote_file ?? version?.wrote_file ?? false,
      version: version ? this.normalizeDocumentVersion(version) : null,
    };
  }

  private normalizeAIRun(raw: unknown): DocumentAIRun {
    const data = (raw && typeof raw === 'object') ? raw as Record<string, any> : {};
    const operation = (data['operation'] || 'freeform') as AIOperation;
    const result = data['result']
      ? this.normalizeAIResponse(String(data['document_id'] || ''), operation, undefined, data['result'] as DocumentsAIResponse)
      : null;
    const selection = (data['selection_context'] && typeof data['selection_context'] === 'object')
      ? data['selection_context'] as DocumentSelectionContext
      : null;
    return {
      id: String(data['id'] || ''),
      document_id: String(data['document_id'] || ''),
      operation,
      prompt: data['prompt'] ?? null,
      kind: data['kind'] === 'proposal' ? 'proposal' : 'operation',
      status: ['queued', 'running', 'done', 'failed'].includes(String(data['status'])) ? data['status'] : 'queued',
      title: String(data['title'] || 'Document'),
      result,
      error: data['error'] ? String(data['error']) : null,
      base_version_id: data['base_version_id'] ? String(data['base_version_id']) : null,
      selection_context: selection,
      created_at: String(data['created_at'] || new Date().toISOString()),
      updated_at: String(data['updated_at'] || data['created_at'] || new Date().toISOString()),
      started_at: data['started_at'] ? String(data['started_at']) : null,
      finished_at: data['finished_at'] ? String(data['finished_at']) : null,
    };
  }

  private normalizeDocumentInfo(raw: unknown): DocumentInfo {
    const info = raw as Partial<DocumentInfo> & { filename?: string; created_at?: string; updated_at?: string; has_text?: boolean };
    return {
      id: info.id || '',
      name: info.name || info.filename || 'untitled',
      type: this.normalizeDocumentType(info.type),
      size: info.size || 0,
      uploaded_at: info.uploaded_at || info.created_at || info.updated_at || new Date().toISOString(),
      page_count: info.page_count ?? null,
      word_count: info.word_count ?? null,
      char_count: info.char_count ?? null,
      has_text: info.has_text ?? true,
    };
  }

  private normalizeDocumentVersion(raw: unknown): DocumentVersion {
    const version = raw as Partial<DocumentVersion> & { id?: string };
    return {
      version_id: version.version_id || version.id || 'v000',
      operation: version.operation || 'freeform',
      label: version.label || version.operation || 'Version',
      created_at: version.created_at || new Date().toISOString(),
      prompt: version.prompt ?? null,
      base_version_id: version.base_version_id ?? null,
      output_type: version.output_type ?? null,
      wrote_file: version.wrote_file ?? false,
    };
  }

  private normalizeDocumentType(type: DocumentInfo['type'] | undefined): DocumentType {
    const allowed: DocumentType[] = ['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'txt', 'md', 'other'];
    return allowed.includes(type as DocumentType) ? (type as DocumentType) : 'other';
  }

  private normalizeVersionContent(docId: string, versionId: string, result: unknown): unknown {
    const selected = this._selectedDocument.value;
    const version = selected?.info.id === docId
      ? selected.versions.find((entry) => entry.version_id === versionId)
      : null;
    const operation = version?.operation as AIOperation | undefined;
    return this.normalizeAIResult(operation, version?.prompt || undefined, result);
  }

  private normalizeAIResult(
    operation: AIOperation | undefined,
    prompt: string | undefined,
    result: unknown,
  ): unknown {
    if (operation === 'translate' && typeof result === 'string') {
      return {
        translation: result,
        target_language: prompt || '',
      } as TranslationResult;
    }

    if (operation === 'rewrite' && typeof result === 'string') {
      return {
        rewritten: result,
        style_applied: prompt || '',
      } as RewriteResult;
    }

    return result;
  }

  private normalizeAnnotation(raw: unknown): DocumentAnnotation {
    const annotation = raw as Partial<DocumentAnnotation> & { text?: string; page?: number };
    return {
      id: annotation.id || '',
      content: annotation.content || annotation.text || '',
      target_type: annotation.target_type || 'document',
      target_id: annotation.target_id ?? null,
      created_at: annotation.created_at || new Date().toISOString(),
      author: annotation.author || 'unknown',
    };
  }
}
