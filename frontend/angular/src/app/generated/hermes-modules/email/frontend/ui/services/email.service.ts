import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, of, throwError } from 'rxjs';
import { catchError, filter, map, take, tap } from 'rxjs/operators';
export interface StreamEvent {
  type: 'message' | 'chunk' | 'thinking' | 'tool_use' | 'tool_result' | 'error' | 'done' | 'connected' | 'event' | 'res' | 'task_update';
  data?: unknown;
}

// ============================================================================
// Interfaces
// ============================================================================

export interface EmailContact {
  name: string;
  email: string;
  avatar?: string;
}

export interface EmailAttachment {
  id: string;
  name: string;
  size: number;
  type: string;
  url?: string;
}

export interface Email {
  id: string;
  threadId?: string;
  sender: EmailContact;
  to: EmailContact[];
  cc?: EmailContact[];
  bcc?: EmailContact[];
  subject: string;
  body: string;
  bodyHtml?: string;
  snippet: string;
  date: Date;
  isRead: boolean;
  isStarred: boolean;
  isImportant: boolean;
  labels: string[];
  attachments?: EmailAttachment[];
  aiSummary?: string;
  aiCategory?: 'urgent' | 'important' | 'newsletter' | 'social' | 'promotional' | 'other';
  aiSentiment?: 'positive' | 'neutral' | 'negative';
  suggestedActions?: string[];
  messageId?: string;
  references?: string;
  folder?: string;
}

export interface EmailThread {
  id: string;
  subject: string;
  participants: EmailContact[];
  emails: Email[];
  lastMessageDate: Date;
  unreadCount: number;
  aiSummary?: string;
}

export interface EmailFolder {
  id: string;
  name: string;
  icon: string;
  count: number;
  unreadCount: number;
}

export interface EmailSummary {
  date: Date;
  totalEmails: number;
  unreadCount: number;
  urgentCount: number;
  importantCount: number;
  categories: { [key: string]: number };
  topSenders: { contact: EmailContact; count: number }[];
  keyTopics: string[];
  actionItems: string[];
  aiDigest: DailyDigest | string;
}

export type DigestPriority = 'urgent' | 'important' | 'normal';

export interface DigestItem {
  title: string;
  sender?: string;
  why?: string;
  due?: string | null;
}

export interface DigestAction {
  action: string;
  priority?: DigestPriority;
  due?: string | null;
  relatedTo?: string;
  why?: string;
}

export interface DailyDigest {
  overview: string;
  priorities: {
    urgent: DigestItem[];
    important: DigestItem[];
    normal: DigestItem[];
  };
  recommendedActions: DigestAction[];
  keyTopics: string[];
}

export interface EmailDraft {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  replyToId?: string;
}

export interface EmailAnalytics {
  period: 'day' | 'week' | 'month';
  totalReceived: number;
  totalSent: number;
  avgResponseTime: number;
  peakHours: { hour: number; count: number }[];
  topContacts: { contact: EmailContact; sent: number; received: number }[];
  categoryBreakdown: { category: string; count: number }[];
}

export interface EmailCredentials {
  provider?: string;
  skill_provider?: string;
  email?: string;
  password?: string;
  imap_host?: string;
  imap_port?: number;
  smtp_host?: string;
  smtp_port?: number;
  allow_self_signed?: boolean;
  accessToken?: string;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  tokenExpiryAt?: string;
  config?: Record<string, unknown>;
}

export interface ConnectionStatus {
  connected: boolean;
  provider?: string;
  email?: string;
}

export interface EmailConnectionField {
  name: string;
  label: string;
  inputType: 'text' | 'password' | 'email' | 'url' | 'textarea' | 'checkbox' | 'number';
  valueType: 'string' | 'boolean' | 'number' | 'string_array' | 'json_object';
  required: boolean;
  placeholder?: string;
  helpText?: string;
  default?: unknown;
  readonly?: boolean;
}

export interface EmailConnectionAction {
  id: string;
  label: string;
  kind: 'oauth_redirect' | string;
  description?: string;
  primary?: boolean;
}

export interface EmailConnectionSchema {
  provider: string;
  providerLabel: string;
  description?: string;
  fields: EmailConnectionField[];
  actions?: EmailConnectionAction[];
}

export interface FolderInfo {
  name: string;
  path: string;
  count: number;
  unreadCount: number;
}

export interface EmailRuntimeInfo {
  configured: boolean;
  runtime_id: string | null;
  context_id: string;
  project_id?: string;
  agent_id?: string | null;
  email?: string;
  provider?: string;
}

export type EmailAgentInfo = EmailRuntimeInfo;

interface EmailSummaryResponse extends Omit<EmailSummary, 'date'> {
  date: string;
}

interface FreeformAIResponse {
  response: string;
  emailId?: string | null;
}

// ============================================================================
// Email Service
// ============================================================================

@Injectable({
  providedIn: 'root'
})
export class EmailService {
  /** Context ID reserved for the dedicated email runtime session. */
  static readonly EMAIL_RUNTIME_CONTEXT_ID = '__email__';
  static readonly EMAIL_AGENT_PROJECT_ID = EmailService.EMAIL_RUNTIME_CONTEXT_ID;

  private readonly apiBaseUrl = '/platform/backend/m/email';
  private readonly localDraftStorageKey = 'openclaw_email_local_draft';

  // State
  private readonly _emails = new BehaviorSubject<Email[]>([]);
  private readonly _currentFolder = new BehaviorSubject<string>('inbox');
  private readonly _isLoading = new BehaviorSubject<boolean>(false);
  private readonly _selectedEmail = new BehaviorSubject<Email | null>(null);
  private readonly _dailySummary = new BehaviorSubject<EmailSummary | null>(null);
  private readonly _isConnected = new BehaviorSubject<boolean>(false);
  private readonly _connectionInfo = new BehaviorSubject<ConnectionStatus>({ connected: false });
  private readonly _runtimeInfo = new BehaviorSubject<EmailRuntimeInfo | null>(null);

  // Public observables
  public readonly emails$ = this._emails.asObservable();
  public readonly currentFolder$ = this._currentFolder.asObservable();
  public readonly isLoading$ = this._isLoading.asObservable();
  public readonly selectedEmail$ = this._selectedEmail.asObservable();
  public readonly dailySummary$ = this._dailySummary.asObservable();
  public readonly isConnected$ = this._isConnected.asObservable();
  public readonly connectionInfo$ = this._connectionInfo.asObservable();
  public readonly runtimeInfo$ = this._runtimeInfo.asObservable();
  public readonly agentInfo$ = this.runtimeInfo$;

  // Digest caching
  private _digestLoading = false;
  private _digestLoadedAt = 0;
  private readonly DIGEST_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

  // Default folders (updated by real IMAP folders when connected)
  public folders: EmailFolder[] = [
    { id: 'inbox', name: 'Inbox', icon: 'inbox', count: 0, unreadCount: 0 },
    { id: 'starred', name: 'Starred', icon: 'star', count: 0, unreadCount: 0 },
    { id: 'sent', name: 'Sent', icon: 'paper-plane', count: 0, unreadCount: 0 },
    { id: 'drafts', name: 'Drafts', icon: 'file', count: 0, unreadCount: 0 },
    { id: 'archive', name: 'Archive', icon: 'archive', count: 0, unreadCount: 0 },
    { id: 'trash', name: 'Trash', icon: 'trash', count: 0, unreadCount: 0 },
  ];

  constructor(private http: HttpClient) {}

  // ============================================================================
  // Connection & Status
  // ============================================================================

  checkConnection(): Observable<ConnectionStatus> {
    return this.http.get<{
      connected?: boolean;
      provider?: string;
      email?: string;
    }>(`${this.apiBaseUrl}/status`).pipe(
      map((response) => ({
        connected: !!response.connected,
        provider: response.provider,
        email: response.email,
      })),
      tap((status) => {
        this._isConnected.next(status.connected);
        this._connectionInfo.next(status);
        if (!status.connected) {
          this._runtimeInfo.next(null);
        }
      }),
      catchError(() => {
        this._isConnected.next(false);
        this._connectionInfo.next({ connected: false });
        this._runtimeInfo.next(null);
        return of({ connected: false } as ConnectionStatus);
      }),
    );
  }

  getConnectionSchema(): Observable<EmailConnectionSchema> {
    return this.http.get<EmailConnectionSchema>(`${this.apiBaseUrl}/connect/schema`);
  }

  startConnectionAction(
    actionId: string,
    payload: EmailCredentials,
    options?: { redirect_uri?: string; return_url?: string },
  ): Observable<{ ok?: boolean; auth_url?: string; error?: string }> {
    return this.http.post<{ ok?: boolean; auth_url?: string; url?: string; error?: string }>(
      `${this.apiBaseUrl}/connect/actions/${encodeURIComponent(actionId)}/start`,
      {
        provider: payload.provider,
        payload,
        ...options,
      },
    ).pipe(map((response) => ({ ...response, auth_url: response.auth_url || response.url })));
  }

  connectWithCredentials(
    creds: EmailCredentials,
  ): Observable<{ success: boolean; connected: boolean; provider: string; email: string; runtime_id?: string; agent_id?: string }> {
    return this.http.post<{
      success: boolean;
      connected: boolean;
      provider: string;
      email: string;
      runtime_id?: string | null;
      agent_id?: string | null;
    }>(`${this.apiBaseUrl}/connect`, creds).pipe(
      map((response) => ({
        ...response,
        success: response.success !== false && response.connected !== false,
        runtime_id: response.runtime_id || response.agent_id || undefined,
        agent_id: response.runtime_id || response.agent_id || undefined,
      })),
      tap((result) => {
        if (!result.success) {
          return;
        }
        this._isConnected.next(true);
        this._connectionInfo.next({
          connected: true,
          provider: result.provider,
          email: result.email,
        });
        this._runtimeInfo.next({
          configured: true,
          runtime_id: result.runtime_id ?? null,
          context_id: EmailService.EMAIL_RUNTIME_CONTEXT_ID,
          project_id: EmailService.EMAIL_RUNTIME_CONTEXT_ID,
          agent_id: result.runtime_id ?? null,
          email: result.email,
          provider: result.provider,
        });
      }),
    );
  }

  getEmailRuntimeInfo(): Observable<EmailRuntimeInfo> {
    const current = this._runtimeInfo.value;
    if (current) {
      return of(current);
    }

    return this.checkConnection().pipe(
      map((status) => ({
        configured: status.connected,
        runtime_id: null,
        context_id: EmailService.EMAIL_RUNTIME_CONTEXT_ID,
        project_id: EmailService.EMAIL_RUNTIME_CONTEXT_ID,
        agent_id: null,
        email: status.email,
        provider: status.provider,
      })),
      tap((info) => this._runtimeInfo.next(info)),
      catchError(() =>
        of({
          configured: false,
          runtime_id: null,
          context_id: EmailService.EMAIL_RUNTIME_CONTEXT_ID,
          project_id: EmailService.EMAIL_RUNTIME_CONTEXT_ID,
          agent_id: null,
        } as EmailRuntimeInfo),
      ),
    );
  }

  getEmailAgentInfo(): Observable<EmailRuntimeInfo> {
    return this.getEmailRuntimeInfo();
  }

  testConnection(
    creds?: {
      provider?: string;
      email: string;
      password: string;
      imap_host?: string;
      imap_port?: number;
      smtp_host?: string;
      smtp_port?: number;
      allow_self_signed?: boolean;
    },
  ): Observable<{ success: boolean; error?: string }> {
    return this.http.post<{ success: boolean; error?: string; message?: string }>(
      `${this.apiBaseUrl}/test-connection`,
      creds || {},
    ).pipe(
      map((response) => ({ success: response.success !== false && (response as { ok?: boolean }).ok !== false, error: response.error || response.message })),
    );
  }

  disconnectEmail(): Observable<{ success: boolean }> {
    return this.http.post<{ success?: boolean }>(`${this.apiBaseUrl}/disconnect`, {}).pipe(
      map((response) => ({ success: response.success !== false })),
      tap(() => {
        this._isConnected.next(false);
        this._connectionInfo.next({ connected: false });
        this._emails.next([]);
        this._selectedEmail.next(null);
        this._dailySummary.next(null);
        this._runtimeInfo.next(null);
      }),
    );
  }

  // ============================================================================
  // Folders
  // ============================================================================

  getFolders(): Observable<{ folders: FolderInfo[] }> {
    return this.http.get<{ folders?: FolderInfo[] }>(`${this.apiBaseUrl}/folders`).pipe(
      map((response) => ({ folders: response.folders || [] })),
      tap((response) => {
        const nextFolders: EmailFolder[] = response.folders.map((folder) => ({
          id: folder.path.toLowerCase(),
          name: folder.name,
          icon: this.folderIcon(folder.name),
          count: folder.count,
          unreadCount: folder.unreadCount,
        }));

        const merged = new Map<string, EmailFolder>();
        for (const folder of this.folders) {
          merged.set(folder.id, { ...folder });
        }
        for (const folder of nextFolders) {
          merged.set(folder.id, folder);
        }
        this.folders = Array.from(merged.values());
      }),
      catchError(() => of({ folders: [] })),
    );
  }

  // ============================================================================
  // Email Operations
  // ============================================================================

  getEmails(folder: string = 'inbox', page: number = 1, limit: number = 25): Observable<{ emails: Email[]; total: number }> {
    return this.getEmailsStream(folder, page, limit, limit, false).pipe(
      map((response) => ({ emails: response.emails, total: response.total })),
    );
  }

  getEmailsStream(
    folder: string = 'inbox',
    page: number = 1,
    limit: number = 25,
    chunkSize: number = 10,
    append: boolean = false,
  ): Observable<{ emails: Email[]; total: number; done: boolean }> {
    void chunkSize;
    this._isLoading.next(true);
    this._currentFolder.next(folder);

    const params = new HttpParams()
      .set('folder', folder)
      .set('page', String(page))
      .set('limit', String(limit));

    return this.http.get<{ emails?: unknown[]; total?: number }>(`${this.apiBaseUrl}/emails`, { params }).pipe(
      map((response) => ({
        emails: (response.emails || []).map((email) => this.normalizeEmail(email)),
        total: response.total || 0,
        done: true,
      })),
      tap((response) => {
        this._emails.next(append ? [...this._emails.value, ...response.emails] : response.emails);
        this._isLoading.next(false);
      }),
      catchError((err: unknown) => {
        console.error('Failed to fetch emails:', err);
        this._isLoading.next(false);
        return of({ emails: [], total: 0, done: true });
      }),
    );
  }

  getEmail(id: string): Observable<Email> {
    return this.http.get<unknown>(`${this.apiBaseUrl}/emails/${encodeURIComponent(id)}`).pipe(
      map((response) => this.normalizeEmail((response as { email?: unknown }).email || response)),
      tap((email) => this._selectedEmail.next(email)),
    );
  }

  searchEmails(query: string): Observable<Email[]> {
    this._isLoading.next(true);
    const params = new HttpParams().set('q', query);

    return this.http.get<{ emails?: unknown[] }>(`${this.apiBaseUrl}/search`, { params }).pipe(
      map((response) => (response.emails || []).map((email) => this.normalizeEmail(email))),
      tap((emails) => {
        this._emails.next(emails);
        this._isLoading.next(false);
      }),
      catchError((err: unknown) => {
        console.error('Search failed:', err);
        this._isLoading.next(false);
        return of([]);
      }),
    );
  }

  markAsRead(id: string, isRead: boolean = true): Observable<{ success: boolean }> {
    return this.http.put<{ success?: boolean; ok?: boolean }>(`${this.apiBaseUrl}/emails/${encodeURIComponent(id)}`, { read: isRead, isRead }).pipe(
      map((response) => ({ success: response.success !== false && response.ok !== false })),
      tap(() => {
        this.patchEmailState(id, { isRead });
      }),
    );
  }

  toggleStar(id: string): Observable<{ success: boolean }> {
    const email = this._emails.value.find((candidate) => candidate.id === id);
    if (!email) {
      return of({ success: false });
    }

    // The modular backend does not expose a star mutation yet.
    return of({ success: false });
  }

  archiveEmail(id: string): Observable<{ success: boolean }> {
    return this.http.post<{ success?: boolean }>(`${this.apiBaseUrl}/emails/${encodeURIComponent(id)}/archive`, {}).pipe(
      map((response) => ({ success: response.success !== false })),
      tap(() => {
        this._emails.next(this._emails.value.filter((email) => email.id !== id));
        if (this._selectedEmail.value?.id === id) {
          this._selectedEmail.next(null);
        }
      }),
    );
  }

  deleteEmail(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success?: boolean }>(`${this.apiBaseUrl}/emails/${encodeURIComponent(id)}`).pipe(
      map((response) => ({ success: response.success !== false })),
      tap(() => {
        this._emails.next(this._emails.value.filter((email) => email.id !== id));
        if (this._selectedEmail.value?.id === id) {
          this._selectedEmail.next(null);
        }
      }),
    );
  }

  // ============================================================================
  // AI Features
  // ============================================================================

  getDailySummary(force = false): Observable<EmailSummary> {
    const now = Date.now();

    if (!force && this._dailySummary.value && (now - this._digestLoadedAt) < this.DIGEST_CACHE_TTL) {
      this._digestLoading = false;
      return of(this._dailySummary.value);
    }

    if (this._digestLoading) {
      return this.dailySummary$.pipe(
        filter((summary): summary is EmailSummary => summary !== null),
        take(1),
      );
    }

    this._digestLoading = true;
    const params = new HttpParams().set('force', String(force));

    return this.http.get<Partial<EmailSummaryResponse> & { unread?: number; recent?: unknown[]; needs_setup?: boolean }>(`${this.apiBaseUrl}/summary`, { params }).pipe(
      map((response) => ({
        date: new Date(response.date || Date.now()),
        totalEmails: response.totalEmails ?? (response.recent || []).length,
        unreadCount: response.unreadCount ?? response.unread ?? 0,
        urgentCount: response.urgentCount ?? 0,
        importantCount: response.importantCount ?? 0,
        categories: response.categories ?? {},
        topSenders: response.topSenders ?? [],
        keyTopics: response.keyTopics ?? [],
        actionItems: response.actionItems ?? [],
        aiDigest: response.aiDigest ?? {
          overview: response.needs_setup ? 'Connectez un compte email pour afficher le résumé.' : '',
          priorities: { urgent: [], important: [], normal: [] },
          recommendedActions: [],
          keyTopics: [],
        },
      })),
      tap((summary) => {
        this._dailySummary.next(summary);
        this._digestLoadedAt = Date.now();
        this._digestLoading = false;
      }),
      catchError((err) => {
        this._digestLoading = false;
        return throwError(() => err);
      }),
    );
  }

  /** Whether digest is currently being fetched. */
  get isDigestLoading(): boolean {
    return this._digestLoading;
  }

  /** Initialize email data for dashboard (check connection + load digest + runtime info). */
  initForDashboard(): void {
    this.checkConnection().subscribe({
      next: (status) => {
        if (!status.connected) {
          return;
        }
        this.getDailySummary().subscribe({ error: () => {} });
        this.getEmailRuntimeInfo().subscribe({ error: () => {} });
      }
    });
  }

  getEmailSummary(id: string): Observable<{ summary: string; keyPoints: string[]; sentiment: string }> {
    return this.http.post<{
      summary?: string;
      keyPoints?: string[];
      sentiment?: string;
    } & { content?: string }>(`${this.apiBaseUrl}/ai/summarize`, { email_id: id, emailId: id }).pipe(
      map((response) => ({
        summary: response.summary || response.content || '',
        keyPoints: response.keyPoints || [],
        sentiment: response.sentiment || 'neutral',
      })),
    );
  }

  getSuggestedReply(
    id: string,
    tone?: 'professional' | 'friendly' | 'brief',
  ): Observable<{ draft: string; alternatives: string[] }> {
    return this.http.post<{
      draft?: string;
      alternatives?: string[];
    } & { content?: string }>(`${this.apiBaseUrl}/ai/suggest-reply`, { email_id: id, emailId: id, tone: tone || 'professional' }).pipe(
      map((response) => ({
        draft: response.draft || response.content || '',
        alternatives: response.alternatives || [],
      })),
    );
  }

  generateDraft(prompt: string, context?: { replyTo?: string; subject?: string }): Observable<EmailDraft> {
    const contextBlock = [
      context?.replyTo ? `Reply-to email id: ${context.replyTo}` : '',
      context?.subject ? `Suggested subject context: ${context.subject}` : '',
    ].filter(Boolean).join('\n');

    const fullPrompt = [
      'Generate an email draft.',
      'Respond with JSON only: {"to":[],"cc":[],"bcc":[],"subject":"","body":""}.',
      contextBlock,
      `User request: ${prompt}`,
    ].filter(Boolean).join('\n\n');

    return this.aiFreeform(fullPrompt).pipe(
      map((response) => this.parseDraftResponse(response.response)),
    );
  }

  categorizeEmails(emailIds: string[]): Observable<{ [emailId: string]: string }> {
    void emailIds;
    return of({});
  }

  extractActionItems(id: string): Observable<{ actionItems: string[]; deadlines: { task: string; date: Date }[] }> {
    const prompt = [
      'Extract actionable items from this email.',
      'Respond with JSON only: {"actionItems":["..."],"deadlines":[{"task":"...","date":"ISO-8601"}]}.',
    ].join('\n');

    return this.http.post<FreeformAIResponse>(`${this.apiBaseUrl}/ai/freeform`, {
      prompt,
      emailId: id,
    }).pipe(
      map((response) => {
        const parsed = this.extractJson<{
          actionItems?: string[];
          deadlines?: Array<{ task?: string; date?: string }>;
        }>(response.response || (response as { content?: string }).content || '');

        return {
          actionItems: parsed?.actionItems || [],
          deadlines: (parsed?.deadlines || [])
            .filter((deadline) => !!deadline.task && !!deadline.date)
            .map((deadline) => ({
              task: deadline.task || '',
              date: new Date(deadline.date || ''),
            })),
        };
      }),
    );
  }

  aiFreeform(prompt: string, emailId?: string): Observable<{ response: string }> {
    return this.http.post<FreeformAIResponse>(`${this.apiBaseUrl}/ai/freeform`, {
      prompt,
      email_id: emailId || null,
      emailId: emailId || null,
    }).pipe(
      map((response) => ({ response: response.response || (response as { content?: string }).content || '' })),
    );
  }

  /**
   * Browser-facing compatibility helper: the modular backend is HTTP-only, so
   * the frontend receives a single synthetic chunk followed by a done event.
   */
  aiFreeformStream(prompt: string, emailContext?: string): Observable<StreamEvent> {
    const fullPrompt = emailContext
      ? `Context (email content):\n${emailContext}\n\nUser question: ${prompt}`
      : prompt;

    return new Observable<StreamEvent>((observer) => {
      this.aiFreeform(fullPrompt).subscribe({
        next: (response) => {
          observer.next({ type: 'chunk', data: response.response });
          observer.next({ type: 'done' });
          observer.complete();
        },
        error: (err: unknown) => {
          const message = this.errorMessage(err);
          observer.next({ type: 'error', data: message });
          observer.complete();
        },
      });
    });
  }

  // ============================================================================
  // Compose & Send
  // ============================================================================

  sendEmail(draft: EmailDraft): Observable<{ success: boolean; messageId: string }> {
    return this.http.post<{ success?: boolean; ok?: boolean; messageId?: string; message?: { id?: string } }>(`${this.apiBaseUrl}/send`, {
      ...draft,
      to: Array.isArray(draft.to) ? draft.to.join(', ') : draft.to,
    }).pipe(
      map((response) => ({
        success: response.success !== false && response.ok !== false,
        messageId: response.messageId || response.message?.id || '',
      })),
    );
  }

  saveDraft(draft: EmailDraft): Observable<{ success: boolean; draftId: string }> {
    try {
      localStorage.setItem(this.localDraftStorageKey, JSON.stringify(draft));
      return of({ success: true, draftId: 'local-draft' });
    } catch {
      return of({ success: false, draftId: 'local-draft' });
    }
  }

  // ============================================================================
  // Analytics
  // ============================================================================

  getAnalytics(period: 'day' | 'week' | 'month' = 'week'): Observable<EmailAnalytics> {
    const params = new HttpParams().set('period', period);
    return this.http.get<EmailAnalytics>(`${this.apiBaseUrl}/analytics`, { params });
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  selectEmail(email: Email | null): void {
    this._selectedEmail.next(email);
    if (email && !email.isRead) {
      this.markAsRead(email.id).subscribe({ error: () => {} });
    }
  }

  clearSelection(): void {
    this._selectedEmail.next(null);
  }

  formatEmailDate(date: Date): string {
    const now = new Date();
    const emailDate = new Date(date);
    const diffMs = now.getTime() - emailDate.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays === 0) {
      return emailDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } else if (diffDays === 1) {
      return 'Yesterday';
    } else if (diffDays < 7) {
      return emailDate.toLocaleDateString([], { weekday: 'short' });
    } else {
      return emailDate.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }
  }

  getInitials(contact: EmailContact): string {
    if (contact.name) {
      const parts = contact.name.split(' ');
      if (parts.length >= 2) {
        return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
      }
      return contact.name.substring(0, 2).toUpperCase();
    }
    return contact.email.substring(0, 2).toUpperCase();
  }

  getCategoryColor(category: string): string {
    const colors: { [key: string]: string } = {
      urgent: '#ef4444',
      important: '#f59e0b',
      newsletter: '#8b5cf6',
      social: '#3b82f6',
      promotional: '#10b981',
      other: '#6b7280'
    };
    return colors[category] || colors['other'];
  }

  detectProvider(email: string): string | null {
    if (!email || !email.includes('@')) return null;
    const domain = email.split('@')[1]?.toLowerCase();
    if (!domain) return null;

    const providerMap: { [key: string]: string } = {
      'gmail.com': 'Gmail',
      'googlemail.com': 'Gmail',
      'outlook.com': 'Outlook',
      'hotmail.com': 'Outlook',
      'hotmail.fr': 'Outlook',
      'live.com': 'Outlook',
      'live.fr': 'Outlook',
      'msn.com': 'Outlook',
      'yahoo.com': 'Yahoo',
      'yahoo.fr': 'Yahoo',
      'ymail.com': 'Yahoo',
      'icloud.com': 'iCloud',
      'me.com': 'iCloud',
      'mac.com': 'iCloud',
      'protonmail.com': 'ProtonMail',
      'proton.me': 'ProtonMail',
    };
    return providerMap[domain] || null;
  }

  private normalizeEmail(raw: unknown): Email {
    const email = raw as Partial<Email> & {
      sender?: Partial<EmailContact>;
      to?: Partial<EmailContact>[];
      cc?: Partial<EmailContact>[] | null;
      bcc?: Partial<EmailContact>[] | null;
      attachments?: Partial<EmailAttachment>[] | null;
      date?: string | Date;
    };

    return {
      id: email.id || '',
      threadId: email.threadId || (email as { thread_id?: string }).thread_id,
      sender: this.normalizeContact(email.sender || this.contactFromAddress((email as { from?: string }).from)),
      to: Array.isArray(email.to) ? email.to.map((contact) => this.normalizeContact(contact)) : this.contactsFromAddressList((email as { to?: string }).to),
      cc: email.cc ? email.cc.map((contact) => this.normalizeContact(contact)) : undefined,
      bcc: email.bcc ? email.bcc.map((contact) => this.normalizeContact(contact)) : undefined,
      subject: email.subject || '(no subject)',
      body: email.body || '',
      bodyHtml: email.bodyHtml,
      snippet: email.snippet || '',
      date: this.normalizeDate(email.date),
      isRead: email.isRead ?? (email as { read?: boolean }).read ?? false,
      isStarred: !!email.isStarred,
      isImportant: !!email.isImportant,
      labels: email.labels || [],
      attachments: email.attachments
        ? email.attachments.map((attachment, index) => ({
            id: attachment.id || `${email.id || 'email'}-attachment-${index}`,
            name: attachment.name || `attachment-${index + 1}`,
            size: attachment.size || 0,
            type: attachment.type || 'application/octet-stream',
            url: attachment.url,
          }))
        : undefined,
      aiSummary: email.aiSummary,
      aiCategory: email.aiCategory,
      aiSentiment: email.aiSentiment,
      suggestedActions: email.suggestedActions,
      messageId: email.messageId,
      references: email.references,
      folder: email.folder,
    };
  }

  private normalizeContact(raw: Partial<EmailContact> | undefined): EmailContact {
    return {
      name: raw?.name || '',
      email: raw?.email || '',
      avatar: raw?.avatar,
    };
  }

  private contactFromAddress(value: string | undefined): EmailContact | undefined {
    if (!value) return undefined;
    const match = value.match(/^(.*?)\\s*<([^>]+)>$/);
    return {
      name: (match?.[1] || '').trim(),
      email: (match?.[2] || value).trim(),
    };
  }

  private contactsFromAddressList(value: string | undefined): EmailContact[] {
    if (!value) return [];
    return value.split(',').map((item) => this.normalizeContact(this.contactFromAddress(item.trim()))).filter((item) => !!item.email);
  }

  private normalizeDate(raw: string | Date | undefined): Date {
    if (raw instanceof Date) {
      return raw;
    }
    if (!raw) {
      return new Date();
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }

  private patchEmailState(id: string, patch: Partial<Email>): void {
    const emails = this._emails.value.map((email) =>
      email.id === id ? { ...email, ...patch } : email,
    );
    this._emails.next(emails);

    const selected = this._selectedEmail.value;
    if (selected?.id === id) {
      this._selectedEmail.next({ ...selected, ...patch });
    }
  }

  private folderIcon(name: string): string {
    const normalized = name.toLowerCase();
    if (normalized.includes('inbox')) return 'inbox';
    if (normalized.includes('sent')) return 'paper-plane';
    if (normalized.includes('draft')) return 'file';
    if (normalized.includes('archive')) return 'archive';
    if (normalized.includes('trash') || normalized.includes('bin')) return 'trash';
    if (normalized.includes('star')) return 'star';
    return 'folder';
  }

  private parseDraftResponse(raw: string): EmailDraft {
    const parsed = this.extractJson<Partial<EmailDraft>>(raw);
    if (parsed) {
      return {
        to: parsed.to || [],
        cc: parsed.cc || [],
        bcc: parsed.bcc || [],
        subject: parsed.subject || '',
        body: parsed.body || '',
        replyToId: parsed.replyToId,
      };
    }

    return {
      to: [],
      subject: '',
      body: raw,
    };
  }

  private extractJson<T>(raw: string): T | null {
    if (!raw) {
      return null;
    }

    const objectStart = raw.indexOf('{');
    const objectEnd = raw.lastIndexOf('}') + 1;
    if (objectStart >= 0 && objectEnd > objectStart) {
      try {
        return JSON.parse(raw.slice(objectStart, objectEnd)) as T;
      } catch {
        // Ignore parsing failure and try array-less fallback below.
      }
    }

    return null;
  }

  private errorMessage(err: unknown): string {
    const maybeError = err as {
      error?: { detail?: string; message?: string };
      message?: string;
    };
    return maybeError?.error?.detail || maybeError?.error?.message || maybeError?.message || 'Request failed';
  }
}
