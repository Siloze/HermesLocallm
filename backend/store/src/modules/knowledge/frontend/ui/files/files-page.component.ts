import { Component, OnInit, OnDestroy, ElementRef, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subject, forkJoin } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { KnowledgeConnection, KnowledgeService } from '../services/knowledge.service';
import { KnowledgeBrowserService } from '../services/knowledge-browser.service';
import { FileBrowserComponent } from '../components/file-browser/file-browser.component';

type PageTab = 'sources' | 'upload';
type UploadStatus = 'idle' | 'ready' | 'uploading' | 'done' | 'error';
type AiAction = 'search' | 'ask' | 'summarize' | 'organize' | 'classify' | 'extract';
type AiState = 'idle' | 'loading' | 'done' | 'error';

interface SourceProvider {
  id: string;
  name: string;
  description: string;
  icon: string;
  status: 'available' | 'coming-soon';
}

interface AiActionDef {
  id: AiAction;
  label: string;
  icon: string;
  placeholder: string;
  hint: string;
}

@Component({
  selector: 'app-files-page',
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    FormsModule,
    FontAwesomeModule,
    FileBrowserComponent,
  ],
  templateUrl: './files-page.component.html',
  styleUrls: ['./files-page.component.scss']
})
export class FilesPageComponent implements OnInit, OnDestroy {
  private destroy$ = new Subject<void>();
  private readonly manualSourceId = 'manual';
  private readonly manualSourceBase: KnowledgeConnection = {
    id: this.manualSourceId,
    name: 'Manual uploads',
    provider: this.manualSourceId,
    enabled: true,
    is_manual: true,
  };

  @ViewChild('uploadInput') uploadInput?: ElementRef<HTMLInputElement>;

  activeTab: PageTab = 'sources';
  pageTitle = 'Knowledge Hub';
  pageDescription = 'Connectez des sources, indexez des fichiers et interrogez votre base de travail.';
  pageIcon = 'folder-open';
  primaryActionLabel = 'Add source';
  sourcesTabLabel = 'Sources';
  uploadTabLabel = 'Upload';

  // ── Sources ──────────────────────────────────────────────────────────────
  connections: KnowledgeConnection[] = [];
  manualDocsCount = 0;
  expandedId: string | null = null;
  activeSourceView: 'browse' | 'ai' = 'browse';
  isLoadingConnections = false;
  connectingId: string | null = null;
  connectError: string | null = null;
  showAddSource = false;

  providers: SourceProvider[] = [
    { id: 'drive',         name: 'Google Drive',         description: 'Sync folders and keep knowledge up to date.',      icon: 'cloud',        status: 'available'    },
    { id: 'dropbox',       name: 'Dropbox',              description: 'Sync shared folders and team files.',               icon: 'hard-drive',   status: 'coming-soon'  },
    { id: 'onedrive',      name: 'OneDrive / SharePoint', description: 'Connect Microsoft 365 drives and documents.',      icon: 'globe',        status: 'available'    },
    { id: 'box',           name: 'Box',                  description: 'Enterprise file storage with access control.',      icon: 'box-open',     status: 'coming-soon'  },
    { id: 'shared-folder', name: 'Shared Folder',        description: 'Link a shared team folder.',                       icon: 'folder-open',  status: 'coming-soon'  },
  ];

  // ── AI actions ────────────────────────────────────────────────────────────
  aiPrompt = '';
  aiAction: AiAction = 'ask';
  aiState: AiState = 'idle';
  aiResultText = '';
  aiError: string | null = null;

  readonly aiActions: AiActionDef[] = [
    { id: 'search',    label: 'Search',    icon: 'magnifying-glass', placeholder: 'What are you looking for?',                       hint: 'Semantic search across all indexed files'       },
    { id: 'ask',       label: 'Ask',       icon: 'question-circle',  placeholder: 'Ask anything about the content of this source…',  hint: 'Answer a question using drive content'          },
    { id: 'summarize', label: 'Summarize', icon: 'file-lines',       placeholder: 'Folder name or topic to summarize (optional)…',   hint: 'Get a summary of files or a folder'             },
    { id: 'organize',  label: 'Organize',  icon: 'folder-tree',      placeholder: 'Describe your organization goal (optional)…',     hint: 'Suggestions for structuring your files'         },
    { id: 'classify',  label: 'Classify',  icon: 'tags',             placeholder: 'Target categories or taxonomy (optional)…',       hint: 'Auto-tag and classify documents'                },
    { id: 'extract',   label: 'Extract',   icon: 'clipboard-list',   placeholder: 'What data to extract? (e.g. contact names, dates)…', hint: 'Extract structured data from documents'      },
  ];

  get activeAiAction(): AiActionDef {
    return this.aiActions.find(a => a.id === this.aiAction)!;
  }

  // ── Upload ────────────────────────────────────────────────────────────────
  uploadFiles: File[] = [];
  uploadStatus: UploadStatus = 'idle';
  uploadError: string | null = null;
  isDragOver = false;
  incomingMeetingName: string | null = null;

  constructor(
    private route: ActivatedRoute,
    private knowledgeService: KnowledgeService,
    public knowledgeBrowser: KnowledgeBrowserService,
  ) {}

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntil(this.destroy$))
      .subscribe((params) => {
        this.activeTab = params.get('tab') === 'upload' ? 'upload' : 'sources';
      });
    this.loadConnections();
    this._handleIncomingTranscript();
  }

  private _handleIncomingTranscript(): void {
    const st = history.state as Record<string, unknown>;
    if (st?.['transcriptContent'] && st?.['transcriptName']) {
      const file = new File(
        [st['transcriptContent'] as string],
        st['transcriptName'] as string,
        { type: 'text/markdown' }
      );
      this.addFiles([file]);
      this.activeTab = 'upload';
      this.incomingMeetingName = (st['fromMeeting'] as string) || (st['transcriptName'] as string);
      history.replaceState({}, document.title, window.location.pathname);
    }
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  // ── Connections ───────────────────────────────────────────────────────────

  private loadConnections(): void {
    this.isLoadingConnections = true;
    forkJoin({
      connectors: this.knowledgeService.listConnections(),
      stats: this.knowledgeService.getStats(),
    })
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: ({ connectors, stats }) => {
          this.manualDocsCount = Number(stats?.knowledgeDocs ?? 0);
          const withManual: KnowledgeConnection[] = [
            { ...this.manualSourceBase },
            ...connectors.filter((conn) => !this.isManualConnection(conn)),
          ];

          this.connections = withManual;

          if (this.expandedId && !withManual.some((conn) => conn.id === this.expandedId)) {
            this.expandedId = null;
            this.knowledgeBrowser.setConnection(null);
          }

          this.isLoadingConnections = false;
          if (withManual.length && !this.expandedId) {
            const preferred = this.manualDocsCount > 0
              ? withManual.find((conn) => this.isManualConnection(conn)) ?? withManual[0]
              : withManual.find((conn) => !this.isManualConnection(conn)) ?? withManual[0];
            this.expandSource(preferred);
          }
        },
        error: () => { this.isLoadingConnections = false; }
      });
  }

  expandSource(conn: KnowledgeConnection): void {
    if (this.expandedId === conn.id) {
      this.expandedId = null;
      this.knowledgeBrowser.setConnection(null);
      return;
    }
    this.expandedId = conn.id;
    this.knowledgeBrowser.setConnection(conn.id);
    this.resetAi();
  }

  get expandedConn(): KnowledgeConnection | null {
    return this.connections.find(c => c.id === this.expandedId) ?? null;
  }

  isProviderConnected(providerId: string): boolean {
    return this.connections.some(c => !this.isManualConnection(c) && c.provider === providerId);
  }

  connectProvider(provider: SourceProvider): void {
    if (provider.status === 'coming-soon' || this.isProviderConnected(provider.id)) return;
    this.connectError = null;
    this.connectingId = provider.id;
    const oauthProviderId = this.toOAuthProviderId(provider.id);
    const returnUrl = window.location.href;
    const redirectUri = `${window.location.origin}/platform/backend/m/knowledge/oauth/${oauthProviderId}/callback`;
    this.knowledgeService.startOAuth(oauthProviderId, {
      name: provider.name,
      return_url: returnUrl,
      redirect_uri: redirectUri,
    }).subscribe({
      next: (result) => {
        this.connectingId = null;
        if (!result?.auth_url) {
          this.connectError = (result as any)?.error || 'OAuth did not return an authorization URL.';
          return;
        }
        window.location.href = result.auth_url;
      },
      error: (err) => {
        this.connectingId = null;
        this.connectError = err?.error?.detail || err?.message || 'Unable to start OAuth.';
      }
    });
  }

  private toOAuthProviderId(providerId: string): string {
    if (providerId === 'drive') {
      return 'google_drive';
    }
    return providerId;
  }

  disconnectSource(conn: KnowledgeConnection, event: MouseEvent): void {
    event.stopPropagation();
    if (this.isManualConnection(conn)) {
      return;
    }
    this.knowledgeService.deleteConnection(conn.id).subscribe({
      next: () => {
        if (this.expandedId === conn.id) {
          this.expandedId = null;
          this.knowledgeBrowser.setConnection(null);
        }
        this.loadConnections();
      }
    });
  }

  providerIconFor(provider: string): string {
    const map: Record<string, string> = {
      manual: 'cloud-arrow-up',
      dropbox: 'hard-drive',
      onedrive: 'globe',
      box: 'box-open',
    };
    return map[provider] ?? 'cloud';
  }

  isManualConnection(conn: KnowledgeConnection | null | undefined): boolean {
    if (!conn) return false;
    return conn.is_manual === true || conn.id === this.manualSourceId || conn.provider === this.manualSourceId;
  }

  sourceSubtitle(conn: KnowledgeConnection): string {
    if (this.isManualConnection(conn)) {
      return `Manual upload · ${this.manualDocsCount} doc${this.manualDocsCount > 1 ? 's' : ''}`;
    }
    return conn.provider;
  }

  openPrimaryAction(): void {
    this.activeTab = 'sources';
    this.showAddSource = true;
  }

  // ── AI ────────────────────────────────────────────────────────────────────

  selectAction(action: AiAction): void {
    this.aiAction = action;
    this.resetAi();
  }

  runAi(): void {
    if (!this.expandedId) return;
    this.aiState = 'loading';
    this.aiResultText = '';
    this.aiError = null;
    const scopedPrompt = this.expandedConn
      ? `Focus on the source "${this.expandedConn.name}" (${this.expandedConn.provider}) when relevant.\n\n${this.aiPrompt}`
      : this.aiPrompt;
    this.knowledgeService.assist({
      action: this.aiAction,
      prompt: scopedPrompt,
    }).pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (res) => {
          this.aiState = 'done';
          this.aiResultText = res.result ?? '';
        },
        error: (err) => {
          this.aiState = 'error';
          this.aiError = err?.error?.detail || err?.message || 'Action failed.';
        }
      });
  }

  resetAi(): void {
    this.aiState = 'idle';
    this.aiResultText = '';
    this.aiError = null;
    this.aiPrompt = '';
  }

  // ── Upload ────────────────────────────────────────────────────────────────

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver = false;
    if (!event.dataTransfer?.files?.length) return;
    this.addFiles(Array.from(event.dataTransfer.files));
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver = true;
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver = false;
  }

  onFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (!input.files) return;
    this.addFiles(Array.from(input.files));
    input.value = '';
  }

  removeFile(index: number): void {
    this.uploadFiles = this.uploadFiles.filter((_, i) => i !== index);
    if (!this.uploadFiles.length) this.uploadStatus = 'idle';
  }

  clearUpload(): void {
    this.uploadFiles = [];
    this.uploadStatus = 'idle';
    this.uploadError = null;
    this.incomingMeetingName = null;
  }

  submitUpload(): void {
    if (!this.uploadFiles.length) return;
    this.uploadStatus = 'uploading';
    this.uploadError = null;
    forkJoin(
      this.uploadFiles.map((file) => this.knowledgeService.uploadDocument(file, file.name))
    )
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: () => {
          this.uploadStatus = 'done';
          this.loadConnections();
        },
        error: (err) => {
          this.uploadStatus = 'error';
          this.uploadError = err?.error?.detail || err?.message || 'Upload failed.';
        }
      });
  }

  formatBytes(bytes: number): string {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)} ${sizes[i]}`;
  }

  private addFiles(incoming: File[]): void {
    const merged = [...this.uploadFiles, ...incoming];
    const unique = new Map<string, File>();
    merged.forEach(f => unique.set(`${f.name}-${f.size}-${f.lastModified}`, f));
    this.uploadFiles = Array.from(unique.values());
    this.uploadStatus = this.uploadFiles.length ? 'ready' : 'idle';
    this.uploadError = null;
  }
}
