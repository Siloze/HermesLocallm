import { Component, ElementRef, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { ActivatedRoute } from '@angular/router';
import { firstValueFrom, Observable, Subject, Subscription } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { FaIconLibrary, FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import {
  faFile, faFilePdf, faFileWord, faFilePowerpoint, faFileExcel, faFileCsv, faFileAlt,
  faUpload, faTrash, faDownload, faCircleNotch, faChevronLeft,
  faLanguage, faPen, faComment, faRobot, faCheck, faExclamationTriangle, faCloudUploadAlt, faEye,
  faLightbulb, faHistory,
} from '@fortawesome/free-solid-svg-icons';

import {
  DocumentAnnotation,
  DocumentCompareResult,
  DocumentsService,
  DocumentInfo,
  DocumentContent,
  DocumentConversationMessage,
  DocumentVersion,
  DocumentSelectionContext,
  DocumentPreview,
  DocumentPreviewPage,
  DocumentAIRun,
  DocumentAIStreamEvent,
  AIOperation,
  AIResult,
  DocumentType,
} from '../services/documents.service';
import { ActivityFeedService } from '@platform-services/activity-feed-service/activity-feed.service';

type AiPanel = 'none' | 'summarize' | 'key_points' | 'action_items' | 'translate' |
               'rewrite' | 'extract_data' | 'tone' | 'qa' | 'freeform';
type AiCategory = 'modify' | 'question';
type AssistantTab = 'chat' | 'history';

interface AiState {
  loading: boolean;
  result: any;
  error: string | null;
}

interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  context?: string | null;
  status?: 'accepted' | 'rejected' | null;
  proposalFor?: boolean;
}

interface PendingProposal {
  proposal_id: string;
  operation: AIOperation;
  label: string;
  summary: string;
  result: unknown;
  base_version_id?: string | null;
  output_type?: string | null;
  wrote_file?: boolean;
}

interface AssistantSuggestion {
  id: string;
  label: string;
  operation: AIOperation;
  category: AiCategory;
  prompt?: string;
}

const OPERATION_LABELS: Record<string, string> = {
  summarize:    'Résumé',
  key_points:   'Points clés',
  action_items: 'Actions',
  extract_data: 'Données',
  tone:         'Ton & Style',
  translate:    'Traduction',
  rewrite:      'Réécriture',
  qa:           'Question',
  freeform:     'Prompt libre',
};

@Component({
  selector: 'app-documents-hub',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './documents-hub.component.html',
  styleUrls: ['./documents-hub.component.scss'],
})
export class DocumentsHubComponent implements OnInit, OnDestroy {
  @ViewChild('fileInput') fileInput!: ElementRef<HTMLInputElement>;
  @ViewChild('dropZone') dropZone!: ElementRef<HTMLDivElement>;
  @ViewChild('docxPreviewHost') docxPreviewHost?: ElementRef<HTMLDivElement>;
  @ViewChild('previewCanvas') previewCanvas?: ElementRef<HTMLElement>;

  // ── State ──────────────────────────────────────────────────────────────────
  documents: DocumentInfo[] = [];
  selectedDoc: DocumentContent | null = null;
  isLoadingList = false;
  isLoadingDoc = false;
  uploadStatus: 'idle' | 'uploading' | 'done' | 'error' = 'idle';
  uploadError = '';
  listLoadError = '';
  isDragging = false;

  // Active AI panel
  activePanel: AiPanel = 'none';
  aiCategory: AiCategory = 'question';
  aiState: AiState = { loading: false, result: null, error: null };
  assistantTab: AssistantTab = 'chat';
  assistantMessages: AssistantMessage[] = [];
  pendingProposal: PendingProposal | null = null;
  assistantThinking = false;
  selectedPreviewContext: DocumentSelectionContext | null = null;
  chatSelectionContext: DocumentSelectionContext | null = null;

  // Versioning
  selectedVersionId: string | null = null;

  // AI operation inputs
  translateTarget = 'en';
  rewriteStyle = 'formal';
  freeformText = '';

  // UI
  showSidebar = true;
  readonly aiFeaturesEnabled = true;
  annotations: DocumentAnnotation[] = [];
  compareResult: DocumentCompareResult | null = null;
  reviewLoading = false;
  reviewError = '';
  compareLeftRef = 'original';
  compareRightRef = '';
  annotationText = '';

  // Raw preview state
  previewState: 'idle' | 'loading' | 'pdf' | 'docx' | 'xlsx' | 'text' | 'unsupported' | 'error' = 'idle';
  previewPdfPages: DocumentPreviewPage[] = [];
  previewPdfLoading = false;
  previewPdfRawUrl = '';
  previewXlsxHtml: SafeHtml | string = '';
  previewText = '';
  previewError = '';
  private previewObjectUrl: string | null = null;
  private previewToken = 0;
  private activeDocId: string | null = null;
  private activeRunId: string | null = null;
  private activeRunSubscription: Subscription | null = null;
  private handledRunResults = new Set<string>();
  private handledRunFailures = new Set<string>();
  private pendingRouteDocId: string | null = null;
  private listLoadTimeout: ReturnType<typeof setTimeout> | null = null;

  private destroy$ = new Subject<void>();

  readonly translateLanguages = [
    { code: 'en', label: 'Anglais' },
    { code: 'es', label: 'Espagnol' },
    { code: 'de', label: 'Allemand' },
    { code: 'it', label: 'Italien' },
    { code: 'pt', label: 'Portugais' },
    { code: 'nl', label: 'Néerlandais' },
    { code: 'zh', label: 'Chinois' },
    { code: 'ar', label: 'Arabe' },
    { code: 'ja', label: 'Japonais' },
  ];

  readonly rewriteStyles = [
    { value: 'formal',     label: 'Formel & Corporate' },
    { value: 'simplified', label: 'Simplifié' },
    { value: 'executive',  label: 'Résumé dirigeants' },
    { value: 'technical',  label: 'Technique' },
    { value: 'persuasive', label: 'Persuasif' },
    { value: 'neutral',    label: 'Neutre & Factuel' },
  ];

  readonly assistantSuggestions: AssistantSuggestion[] = [
    { id: 'summarize', label: 'Résumer', operation: 'summarize', category: 'question' },
    { id: 'key-points', label: 'Points clés', operation: 'key_points', category: 'question' },
    { id: 'actions', label: 'Actions à faire', operation: 'action_items', category: 'question' },
    { id: 'data', label: 'Extraire les données', operation: 'extract_data', category: 'question' },
    { id: 'rewrite', label: 'Réécrire proprement', operation: 'rewrite', category: 'modify', prompt: 'Réécris le document dans un style clair et professionnel.' },
    { id: 'translate', label: 'Traduire en anglais', operation: 'translate', category: 'modify', prompt: 'en' },
  ];

  constructor(
    public docsService: DocumentsService,
    private library: FaIconLibrary,
    private sanitizer: DomSanitizer,
    private route: ActivatedRoute,
    private activityFeed: ActivityFeedService,
  ) {
    library.addIcons(
      faFile, faFilePdf, faFileWord, faFilePowerpoint, faFileExcel, faFileCsv, faFileAlt,
      faUpload, faTrash, faDownload, faCircleNotch, faChevronLeft,
      faLanguage, faPen, faComment, faRobot, faCheck, faExclamationTriangle, faCloudUploadAlt, faEye,
      faLightbulb, faHistory,
    );
  }

  ngOnInit(): void {
    this.route.queryParamMap.pipe(takeUntil(this.destroy$)).subscribe(params => {
      this.pendingRouteDocId = params.get('doc');
      this.openRouteDocumentIfReady();
    });
    this.docsService.documents$.pipe(takeUntil(this.destroy$)).subscribe(d => this.documents = d);
    this.docsService.selectedDocument$.pipe(takeUntil(this.destroy$)).subscribe(d => {
      const openedNewDoc = !!d && d.info.id !== this.activeDocId;
      this.selectedDoc = d;
      if (d) {
        const latest = this.latestVersionFor(d);
        if (openedNewDoc) {
          this.activeDocId = d.info.id;
          this.selectedVersionId = latest?.version_id || null;
          this.assistantMessages = this.messagesForDocument(d);
          this.assistantTab = 'chat';
          this.pendingProposal = null;
          if (this.activeRunId === null) {
            this.assistantThinking = false;
          }
          this.resumeActiveDocumentRun(d.info.id);
        } else if (this.selectedVersionId && !d.versions.some(version => version.version_id === this.selectedVersionId)) {
          this.selectedVersionId = latest?.version_id || null;
        }
        this.loadAnnotations(d.info.id);
        this.compareLeftRef = 'original';
        this.compareRightRef = latest?.version_id || '';
      } else {
        this.activeDocId = null;
        this.assistantMessages = [];
        this.pendingProposal = null;
        this.assistantThinking = false;
        this.annotations = [];
        this.compareResult = null;
        this.reviewError = '';
      }
      void this.loadCurrentPreview();
    });
    this.docsService.isLoading$.pipe(takeUntil(this.destroy$)).subscribe(l => {
      this.isLoadingList = !this.selectedDoc && l;
      this.isLoadingDoc = !!this.selectedDoc && l;
    });
    this.docsService.uploadStatus$.pipe(takeUntil(this.destroy$)).subscribe(s => this.uploadStatus = s);
    this.beginDocumentsLoadWatchdog();
    this.docsService.loadDocuments().pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.listLoadError = '';
        this.clearDocumentsLoadWatchdog();
        this.openRouteDocumentIfReady();
      },
      error: () => {
        this.listLoadError = 'Impossible de charger la liste des documents. Rechargez la page pour réessayer.';
        this.isLoadingList = false;
        this.clearDocumentsLoadWatchdog();
      },
    });
  }

  ngOnDestroy(): void {
    void this.disposePdfPreview();
    this.stopActiveRunStream();
    this.clearPreviewObjectUrl();
    this.clearDocumentsLoadWatchdog();
    this.destroy$.next();
    this.destroy$.complete();
  }

  private beginDocumentsLoadWatchdog(): void {
    this.clearDocumentsLoadWatchdog();
    this.listLoadTimeout = setTimeout(() => {
      if (this.selectedDoc || !this.isLoadingList) {
        return;
      }
      this.listLoadError = 'Chargement trop long des documents. Rechargez la page pour réessayer.';
      this.isLoadingList = false;
    }, 12000);
  }

  private clearDocumentsLoadWatchdog(): void {
    if (!this.listLoadTimeout) {
      return;
    }
    clearTimeout(this.listLoadTimeout);
    this.listLoadTimeout = null;
  }

  // ── Computed ──────────────────────────────────────────────────────────────

  get viewingVersion(): boolean { return !!this.selectedVersionId; }
  get hasDocuments(): boolean { return this.documents.length > 0; }
  get hasVersions(): boolean { return (this.selectedDoc?.versions?.length ?? 0) > 0; }
  get latestVersionId(): string | null {
    const versions = this.selectedDoc?.versions || [];
    return versions.length ? versions[versions.length - 1].version_id : null;
  }
  get atLatestVersion(): boolean {
    return !this.selectedVersionId || this.selectedVersionId === this.latestVersionId;
  }
  get currentStatusLabel(): string {
    if (this.pendingProposal) return 'Proposition en attente';
    if (this.selectedVersion && this.atLatestVersion) return 'Version actuelle';
    if (this.selectedVersion) return `Version antérieure · ${this.formatShortDate(this.selectedVersion.created_at)}`;
    return this.latestVersionId ? 'Version actuelle' : 'Document importé';
  }
  get activePreviewLabel(): string {
    if (this.pendingProposal) return this.pendingProposal.label;
    if (this.selectedVersion) return this.selectedVersion.label || this.selectedVersion.version_id;
    return 'Original';
  }
  get selectedVersion(): DocumentVersion | null {
    if (!this.selectedDoc || !this.selectedVersionId) {
      return null;
    }
    return this.selectedDoc.versions.find((version) => version.version_id === this.selectedVersionId) || null;
  }

  private latestVersionFor(doc: DocumentContent | null): DocumentVersion | null {
    const versions = doc?.versions || [];
    return versions.length ? versions[versions.length - 1] : null;
  }

  private messagesForDocument(doc: DocumentContent): AssistantMessage[] {
    const messages = (doc.messages || []).map((message) => this.normalizeAssistantMessage(message));
    if (messages.length) {
      return messages;
    }
    return [{
      id: `welcome-${doc.info.id}`,
      role: 'assistant',
      text: `Document « ${doc.info.name} » ouvert. Je peux le résumer, l'analyser, proposer une modification et conserver chaque changement en version.`,
    }];
  }

  private normalizeAssistantMessage(message: DocumentConversationMessage): AssistantMessage {
    return {
      id: message.id,
      role: message.role,
      text: message.text,
      context: message.context || null,
      status: message.status || null,
      proposalFor: Boolean(message.proposalFor),
    };
  }

  private currentBaseVersionId(): string | null {
    return this.selectedVersionId || null;
  }

  private async loadCurrentPreview(): Promise<void> {
    const version = this.selectedVersion;
    if (version) {
      await this.loadVersionPreview(version);
      return;
    }
    await this.loadRawPreview(this.selectedDoc);
  }

  // ── Document selection ────────────────────────────────────────────────────

  openDocument(doc: DocumentInfo): void {
    if (typeof window !== 'undefined' && window.innerWidth <= 900) {
      this.showSidebar = false;
    }
    this.activePanel = 'none';
    this.aiState = { loading: false, result: null, error: null };
    this.docsService.openDocument(doc.id).subscribe({
      error: err => console.error('Failed to load document:', err),
    });
  }

  private openRouteDocumentIfReady(): void {
    const docId = this.pendingRouteDocId;
    if (!docId || !this.documents.length) {
      return;
    }
    if (this.selectedDoc?.info.id === docId) {
      this.pendingRouteDocId = null;
      return;
    }
    const doc = this.documents.find(item => item.id === docId);
    if (!doc) {
      return;
    }
    this.pendingRouteDocId = null;
    this.openDocument(doc);
  }

  closeDocument(): void {
    this.docsService.closeDocument();
    this.showSidebar = true;
    this.activePanel = 'none';
    this.aiState = { loading: false, result: null, error: null };
    this.selectedVersionId = null;
    this.annotations = [];
    this.compareResult = null;
    this.reviewError = '';
  }

  // ── Version navigation ────────────────────────────────────────────────────

  viewOriginal(): void {
    this.selectedVersionId = null;
    this.activePanel = 'none';
    this.aiState = { loading: false, result: null, error: null };
    this.clearSelectedPreviewContext();
    void this.loadRawPreview(this.selectedDoc);
  }

  selectVersion(version: DocumentVersion): void {
    this.selectedVersionId = version.version_id;
    this.activePanel = version.operation as AiPanel;
    this.aiState = { loading: true, result: null, error: null };
    this.clearSelectedPreviewContext();

    this.docsService.getVersionContent(this.selectedDoc!.info.id, version.version_id).subscribe({
      next: content => {
        this.aiState = { loading: false, result: content, error: null };
      },
      error: () => {
        this.aiState = { loading: false, result: null, error: 'Erreur lors du chargement de la version.' };
      },
    });

    void this.loadVersionPreview(version);
  }

  // ── Upload ────────────────────────────────────────────────────────────────

  triggerUpload(): void {
    this.fileInput.nativeElement.click();
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) this.doUpload(file);
    input.value = '';
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    this.isDragging = true;
  }

  onDragLeave(): void {
    this.isDragging = false;
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.isDragging = false;
    const file = event.dataTransfer?.files?.[0];
    if (file) this.doUpload(file);
  }

  private doUpload(file: File): void {
    this.uploadError = '';
    this.docsService.uploadFile(file).subscribe({
      next: doc => {
        setTimeout(() => this.docsService.resetUploadStatus(), 2500);
        this.openDocument(doc);
      },
      error: err => {
        this.uploadError = err?.message || 'Erreur lors de l\'import';
      },
    });
  }

  deleteDocument(doc: DocumentInfo, event: Event): void {
    event.stopPropagation();
    if (!confirm(`Supprimer « ${doc.name} » ?`)) return;
    this.docsService.deleteDocument(doc.id).subscribe({
      error: err => console.error('Delete failed:', err),
    });
  }

  async downloadDocument(doc: DocumentInfo, event: Event): Promise<void> {
    event.stopPropagation();
    try {
      const blob = await firstValueFrom(this.docsService.downloadDocumentBlob(doc.id));
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = doc.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) {
      console.error('Download failed:', err);
    }
  }

  async downloadCurrentSelection(event: Event): Promise<void> {
    event.stopPropagation();
    if (!this.selectedDoc) {
      return;
    }

    const doc = this.selectedDoc.info;
    const selectedVersion = this.selectedVersion;
    try {
      const blob = selectedVersion
        ? await firstValueFrom(
            this.docsService.fetchRawDocument(
              doc.id,
              this.docsService.versionRawUrl(doc.id, selectedVersion.version_id),
            ),
          )
        : await firstValueFrom(this.docsService.downloadDocumentBlob(doc.id));

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = selectedVersion
        ? this.withVersionSuffix(doc.name, selectedVersion.version_id)
        : doc.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) {
      console.error('Download failed:', err);
    }
  }

  private withVersionSuffix(fileName: string, versionId: string): string {
    const name = String(fileName || 'document').trim();
    const version = String(versionId || '').trim();
    if (!version) {
      return name || 'document';
    }
    const lastDot = name.lastIndexOf('.');
    if (lastDot <= 0 || lastDot === name.length - 1) {
      return `${name}-v${version}`;
    }
    const base = name.slice(0, lastDot);
    const ext = name.slice(lastDot);
    return `${base}-v${version}${ext}`;
  }

  // ── AI actions ────────────────────────────────────────────────────────────

  setAssistantTab(tab: AssistantTab): void {
    this.assistantTab = tab;
  }

  setAssistantCategory(category: AiCategory): void {
    this.aiCategory = category;
  }

  runSuggestion(suggestion: AssistantSuggestion): void {
    const prompt = suggestion.prompt || suggestion.label;
    this.runAssistantOperation(
      suggestion.operation,
      prompt,
      suggestion.category,
      suggestion.label,
      this.chatSelectionContext || this.selectedPreviewContext,
    );
  }

  sendAssistantPrompt(): void {
    const prompt = this.freeformText.trim();
    if (!prompt || this.assistantThinking || !this.selectedDoc || this.pendingProposal) {
      return;
    }
    const operation: AIOperation = this.aiCategory === 'modify' ? 'freeform' : 'qa';
    const selection = this.chatSelectionContext || this.selectedPreviewContext;
    this.runAssistantOperation(operation, prompt, this.aiCategory, prompt, selection);
    this.chatSelectionContext = null;
    this.freeformText = '';
  }

  capturePreviewSelection(): void {
    if (!this.selectedDoc || typeof window === 'undefined') return;
    const canvas = this.previewCanvas?.nativeElement;
    if (!canvas) return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;

    const range = selection.getRangeAt(0);
    const container = range.commonAncestorContainer;
    const element = container.nodeType === Node.ELEMENT_NODE
      ? container as Element
      : container.parentElement;
    if (!element || !canvas.contains(element)) return;

    const text = selection.toString().replace(/\s+/g, ' ').trim();
    if (text.length < 2) return;

    this.selectedPreviewContext = this.buildSelectionContext(text, element);
  }

  clearSelectedPreviewContext(clearNativeSelection = false): void {
    this.selectedPreviewContext = null;
    if (clearNativeSelection && typeof window !== 'undefined') {
      window.getSelection()?.removeAllRanges();
    }
  }

  askAIAboutSelection(): void {
    if (!this.selectedPreviewContext) return;
    this.chatSelectionContext = this.selectedPreviewContext;
    this.assistantTab = 'chat';
    this.aiCategory = 'question';
  }

  runSelectionAction(operation: AIOperation, category: AiCategory, prompt: string, displayText: string): void {
    const selection = this.selectedPreviewContext;
    if (!selection) return;
    this.runAssistantOperation(operation, prompt, category, displayText, selection);
  }

  private buildSelectionContext(text: string, element: Element): DocumentSelectionContext {
    const doc = this.selectedDoc!;
    const tableCell = element.closest('td,th');
    const table = element.closest('table');
    const pdfPage = element.closest<HTMLElement>('.pdf-page');
    const docxBlock = element.closest<HTMLElement>('p, h1, h2, h3, h4, h5, h6, li, table');
    const source = table
      ? 'spreadsheet-preview'
      : pdfPage
        ? 'pdf-preview'
        : this.previewState === 'docx'
          ? 'word-preview'
          : `${this.previewState}-preview`;
    const metadata: Record<string, unknown> = {};
    let label = `${text.length} caractères sélectionnés`;

    if (tableCell && table) {
      const row = tableCell.parentElement;
      const rowIndex = row ? Array.from(row.parentElement?.children || []).indexOf(row) + 1 : null;
      const cellIndex = Array.from(tableCell.parentElement?.children || []).indexOf(tableCell) + 1;
      metadata['row_index'] = rowIndex;
      metadata['column_index'] = cellIndex;
      label = rowIndex ? `Tableau · ligne ${rowIndex}, colonne ${cellIndex}` : `Tableau · colonne ${cellIndex}`;
    } else if (pdfPage) {
      const page = Number(pdfPage.dataset['page'] || 0) || null;
      if (page) metadata['page'] = page;
      label = page ? `PDF · page ${page}` : 'PDF · sélection';
    } else if (this.previewState === 'docx') {
      const tag = docxBlock?.tagName.toLowerCase() || '';
      metadata['block_tag'] = tag || 'text';
      if (tag === 'table') {
        label = 'Word · tableau';
      } else if (/^h[1-6]$/.test(tag)) {
        label = 'Word · titre';
      } else if (tag === 'li') {
        label = 'Word · élément de liste';
      } else {
        label = 'Word · passage sélectionné';
      }
    }

    return {
      text,
      label,
      source,
      document_id: doc.info.id,
      version_id: this.selectedVersionId,
      preview_state: this.previewState,
      metadata,
    };
  }

  acceptPendingProposal(): void {
    if (!this.selectedDoc || !this.pendingProposal) return;
    const proposal = this.pendingProposal;
    const baseVersionId = proposal.base_version_id ?? this.currentBaseVersionId();
    this.assistantThinking = true;
    this.docsService.acceptProposal(this.selectedDoc.info.id, proposal.proposal_id, baseVersionId).subscribe({
      next: (result) => {
        this.assistantThinking = false;
        this.pendingProposal = null;
        this.markLastProposal('accepted');
        if (result.version_id) {
          const version = this.selectedDoc?.versions.find(v => v.version_id === result.version_id) || null;
          if (version) {
            this.selectVersion(version);
          } else {
            this.selectedVersionId = result.version_id;
          }
        }
        this.assistantMessages.push({
          id: `accepted-${Date.now()}`,
          role: 'assistant',
          text: 'Proposition appliquée et enregistrée dans l’historique des versions.',
        });
      },
      error: (err) => {
        this.assistantThinking = false;
        this.aiState = { loading: false, result: null, error: err?.message || 'Impossible d’accepter la proposition.' };
      },
    });
  }

  rejectPendingProposal(): void {
    if (!this.selectedDoc || !this.pendingProposal) return;
    const proposal = this.pendingProposal;
    this.docsService.rejectProposal(this.selectedDoc.info.id, proposal.proposal_id).subscribe({
      next: () => {
        this.pendingProposal = null;
        this.markLastProposal('rejected');
        this.viewOriginal();
      },
      error: () => {
        this.pendingProposal = null;
        this.markLastProposal('rejected');
        this.viewOriginal();
      },
    });
  }

  restoreSelectedVersion(): void {
    if (!this.selectedDoc || !this.selectedVersionId) return;
    const restoreFrom = this.selectedVersionId;
    this.assistantThinking = true;
    this.docsService.restoreVersion(this.selectedDoc.info.id, restoreFrom).subscribe({
      next: (result) => {
        this.assistantThinking = false;
        this.assistantTab = 'history';
        this.assistantMessages.push({
          id: `restore-${Date.now()}`,
          role: 'assistant',
          text: 'Version restaurée et ajoutée comme nouvelle version courante.',
        });
        if (result.version_id) {
          this.selectedVersionId = result.version_id;
          const version = this.selectedDoc?.versions.find(v => v.version_id === result.version_id);
          if (version) void this.loadVersionPreview(version);
        }
      },
      error: (err) => {
        this.assistantThinking = false;
        this.reviewError = err?.message || 'Impossible de restaurer cette version.';
      },
    });
  }

  gotoLatestVersion(): void {
    const latest = this.latestVersionId;
    if (!latest || !this.selectedDoc) {
      this.viewOriginal();
      return;
    }
    const version = this.selectedDoc.versions.find(v => v.version_id === latest);
    if (version) this.selectVersion(version);
  }

  private runAssistantOperation(
    operation: AIOperation,
    prompt: string,
    category: AiCategory,
    displayText: string,
    selectionContext: DocumentSelectionContext | null = null,
  ): void {
    if (!this.selectedDoc || this.assistantThinking || this.pendingProposal) return;

    this.assistantMessages.push({
      id: `u-${Date.now()}`,
      role: 'user',
      text: displayText,
      context: selectionContext?.label || (this.selectedVersionId ? `Version ${this.selectedVersionId}` : null),
    });
    this.assistantThinking = true;
    this.assistantTab = 'chat';
    this.aiState = { loading: true, result: null, error: null };

    const docId = this.selectedDoc.info.id;
    const baseVersionId = this.currentBaseVersionId();
    const kind = category === 'modify' ? 'proposal' : 'operation';
    this.docsService.createAIRun(docId, operation, prompt, kind, selectionContext, baseVersionId).subscribe({
      next: (run) => {
        this.registerDocumentActivity(run, 'Traitement en cours');
        this.startDocumentRunStream(run, baseVersionId);
      },
      error: (err) => {
        this.assistantThinking = false;
        const message = err?.error?.detail || err?.message || 'Erreur IA';
        this.aiState = { loading: false, result: null, error: message };
        this.assistantMessages.push({
          id: `err-${Date.now()}`,
          role: 'assistant',
          text: `Je n’ai pas pu terminer cette demande: ${message}`,
        });
      },
    });
  }

  private resumeActiveDocumentRun(docId: string): void {
    this.docsService.listAIRuns(docId, true).pipe(takeUntil(this.destroy$)).subscribe({
      next: (runs) => {
        const run = runs.find(item => item.status === 'running' || item.status === 'queued');
        if (!run || this.activeRunId === run.id) {
          return;
        }
        this.assistantThinking = true;
        this.assistantTab = 'chat';
        this.aiState = { loading: true, result: null, error: null };
        this.registerDocumentActivity(run, run.status === 'queued' ? 'En attente' : 'Traitement en cours');
        this.startDocumentRunStream(run, run.base_version_id || this.currentBaseVersionId());
      },
    });
  }

  private startDocumentRunStream(run: DocumentAIRun, baseVersionId?: string | null): void {
    this.stopActiveRunStream();
    this.activeRunId = run.id;
    this.activeRunSubscription = this.docsService.streamAIRun(run.id).subscribe({
      next: event => this.handleDocumentRunEvent(event, run, baseVersionId || null),
      error: err => {
        const message = err?.error?.detail || err?.message || 'Le suivi du traitement a été interrompu.';
        this.finishDocumentRunWithError(run, message);
      },
      complete: () => {
        if (this.activeRunId === run.id) {
          this.activeRunId = null;
          this.activeRunSubscription = null;
        }
      },
    });
  }

  private stopActiveRunStream(): void {
    if (this.activeRunSubscription) {
      this.activeRunSubscription.unsubscribe();
      this.activeRunSubscription = null;
    }
    this.activeRunId = null;
  }

  private handleDocumentRunEvent(event: DocumentAIStreamEvent, run: DocumentAIRun, baseVersionId: string | null): void {
    switch (event.type) {
      case 'run':
        this.registerDocumentActivity(event.run, this.activityDetailForRun(event.run));
        break;
      case 'status':
        this.activityFeed.update(this.documentActivityId(run.id), { detail: event.label || 'Traitement en cours' });
        break;
      case 'result':
        this.applyDocumentRunResult(run, event.result, baseVersionId);
        break;
      case 'error':
        this.finishDocumentRunWithError(run, event.detail || 'Erreur IA');
        break;
      case 'done':
        if (!event.ok) {
          this.finishDocumentRunWithError(run, this.aiState.error || 'Le traitement a échoué.');
        } else {
          this.activityFeed.complete(this.documentActivityId(run.id), 'Traitement terminé');
        }
        this.assistantThinking = false;
        this.aiState = { ...this.aiState, loading: false };
        if (this.activeRunId === run.id) {
          this.activeRunId = null;
        }
        break;
    }
  }

  private applyDocumentRunResult(run: DocumentAIRun, result: AIResult, baseVersionId: string | null): void {
    if (this.handledRunResults.has(run.id)) {
      return;
    }
    this.handledRunResults.add(run.id);
    this.assistantThinking = false;
    this.aiState = { loading: false, result: result.result, error: null };

    if (result.proposal_id) {
      const pending: PendingProposal = {
        proposal_id: result.proposal_id,
        operation: result.operation,
        label: result.version_label || OPERATION_LABELS[result.operation] || result.operation,
        summary: this.resultSummary(result.result),
        result: result.result,
        base_version_id: baseVersionId,
        output_type: result.output_type ?? null,
        wrote_file: result.wrote_file ?? false,
      };
      this.pendingProposal = pending;
      this.assistantMessages.push({
        id: `a-${Date.now()}`,
        role: 'assistant',
        text: this.renderResultForChat(result.result) || 'J’ai préparé une proposition de modification.',
        proposalFor: true,
      });
      void this.loadProposalPreview(pending);
      return;
    }

    this.assistantMessages.push({
      id: `a-${Date.now()}`,
      role: 'assistant',
      text: this.renderResultForChat(result.result) || 'Réponse terminée.',
    });
  }

  private finishDocumentRunWithError(run: DocumentAIRun, message: string): void {
    if (this.handledRunFailures.has(run.id)) {
      return;
    }
    this.handledRunFailures.add(run.id);
    this.assistantThinking = false;
    this.aiState = { loading: false, result: null, error: message };
    this.activityFeed.fail(this.documentActivityId(run.id), message);
    this.assistantMessages.push({
      id: `err-${Date.now()}`,
      role: 'assistant',
      text: `Je n’ai pas pu terminer cette demande: ${message}`,
    });
    if (this.activeRunId === run.id) {
      this.activeRunId = null;
    }
  }

  private registerDocumentActivity(run: DocumentAIRun, detail: string): void {
    this.activityFeed.upsert({
      id: this.documentActivityId(run.id),
      module: 'documents',
      kind: 'document_run',
      sourceRef: run.document_id,
      title: run.title || this.selectedDoc?.info.name || 'Document',
      detail,
      status: run.status === 'failed' ? 'error' : run.status === 'done' ? 'success' : 'running',
      route: '/documents',
      icon: 'file-lines',
    });
  }

  private activityDetailForRun(run: DocumentAIRun): string {
    if (run.status === 'queued') return 'En attente';
    if (run.status === 'running') return 'Traitement en cours';
    if (run.status === 'done') return 'Traitement terminé';
    return run.error || 'Erreur';
  }

  private documentActivityId(runId: string): string {
    return `documents:${runId}`;
  }

  private markLastProposal(status: 'accepted' | 'rejected'): void {
    for (let index = this.assistantMessages.length - 1; index >= 0; index -= 1) {
      if (this.assistantMessages[index].proposalFor) {
        this.assistantMessages[index] = {
          ...this.assistantMessages[index],
          proposalFor: false,
          status,
        };
        this.assistantMessages = [...this.assistantMessages];
        return;
      }
    }
  }

  private resultSummary(result: unknown): string {
    const rendered = this.renderResultForChat(result);
    return rendered.length > 120 ? `${rendered.slice(0, 117)}…` : rendered || 'Modification proposée';
  }

  private renderResultForChat(result: unknown): string {
    if (result == null) return '';
    if (typeof result === 'string') return this.extractContractResult(this.stripAgentPreamble(result)) || this.stripAgentPreamble(result);
    if (typeof result === 'object') {
      const data = result as Record<string, any>;
      if (typeof data['summary'] === 'string') return data['summary'];
      if (typeof data['translation'] === 'string') return data['translation'];
      if (typeof data['rewritten'] === 'string') return data['rewritten'];
      if (typeof data['executive_summary'] === 'string') return data['executive_summary'];
      if (Array.isArray(data['points'])) return data['points'].map((item: unknown) => `- ${String(item)}`).join('\n');
      if (Array.isArray(data['actions'])) return data['actions'].map((item: any) => `- ${String(item?.task || item)}`).join('\n');
    }
    return JSON.stringify(result, null, 2);
  }

  runAI(): void {
    if (!this.aiFeaturesEnabled) {
      this.aiState = {
        loading: false,
        result: null,
        error: 'Pipeline IA texte/OCR désactivé. Utilisez les workflows fichiers bruts.',
      };
      return;
    }
    if (!this.selectedDoc || this.aiState.loading) return;

    const docId = this.selectedDoc.info.id;
    const replaceId = null;
    const sm = 'new_version';
    const persistResult = this.aiCategory === 'modify';
    const baseVersionId = this.currentBaseVersionId();

    this.aiState = { loading: true, result: null, error: null };

    let obs: Observable<AIResult>;
    switch (this.activePanel) {
      case 'summarize':    obs = this.docsService.summarize(docId, sm, replaceId, persistResult, baseVersionId); break;
      case 'key_points':   obs = this.docsService.keyPoints(docId, sm, replaceId, persistResult, baseVersionId); break;
      case 'action_items': obs = this.docsService.actionItems(docId, sm, replaceId, persistResult, baseVersionId); break;
      case 'translate':    obs = this.docsService.translate(docId, this.translateTarget, sm, replaceId, persistResult, baseVersionId); break;
      case 'rewrite':      obs = this.docsService.rewrite(docId, this.rewriteStyle, sm, replaceId, persistResult, baseVersionId); break;
      case 'extract_data': obs = this.docsService.extractData(docId, sm, replaceId, persistResult, baseVersionId); break;
      case 'tone':         obs = this.docsService.toneAnalysis(docId, sm, replaceId, persistResult, baseVersionId); break;
      case 'qa':
        if (!this.freeformText.trim()) {
          this.aiState = { loading: false, result: null, error: 'Entrez votre question.' };
          return;
        }
        obs = this.docsService.askQuestion(
          docId,
          this.freeformText.trim(),
          sm,
          replaceId,
          false,
          baseVersionId,
        );
        break;
      case 'freeform':
        if (!this.freeformText.trim()) {
          this.aiState = { loading: false, result: null, error: 'Entrez votre instruction.' };
          return;
        }
        obs = this.docsService.freeformPrompt(
          docId,
          this.freeformText,
          sm,
          replaceId,
          persistResult,
          baseVersionId,
        );
        break;
      default:
        return;
    }

    obs.subscribe({
      next: (result: AIResult) => {
        this.aiState = { loading: false, result: result.result, error: null };

        if (result.version_id) {
          this.selectedVersionId = result.version_id;
          const newVer: DocumentVersion = {
            version_id: result.version_id,
            operation: result.operation,
            label: result.version_label || OPERATION_LABELS[result.operation] || result.operation,
            created_at: new Date().toISOString(),
            prompt: this._promptForPanel(),
            base_version_id: baseVersionId,
            output_type: result.output_type ?? null,
            wrote_file: result.wrote_file ?? false,
          };

          this.docsService.addVersionToSelected(result.version || newVer, baseVersionId);
          this.compareRightRef = result.version_id;
          this.selectVersion(newVer);
        }
      },
      error: (err: any) => {
        this.aiState = { loading: false, result: null, error: err?.message || 'Erreur IA' };
      },
    });
  }

  private _promptForPanel(): string | undefined {
    switch (this.activePanel) {
      case 'translate': return this.translateTarget;
      case 'rewrite':   return this.rewriteStyle;
      case 'freeform':  return this.freeformText;
      default:          return undefined;
    }
  }

  runFreeformPrompt(): void {
    if (!this.freeformText.trim() || this.aiState.loading || !this.selectedDoc) {
      return;
    }
    this.activePanel = this.aiCategory === 'question' ? 'qa' : 'freeform';
    this.runAI();
  }

  setAiCategory(category: AiCategory): void {
    if (this.aiCategory === category) return;
    this.aiCategory = category;
    this.activePanel = 'none';
    this.aiState = { loading: false, result: null, error: null };
  }

  selectedVersionOutputType(): string | null {
    if (!this.selectedVersionId || !this.selectedDoc) return null;
    const version = this.selectedDoc.versions.find((v) => v.version_id === this.selectedVersionId);
    const raw = String(version?.output_type || '').trim();
    return raw ? raw.toUpperCase() : null;
  }

  freeformRendered(): string {
    const raw = this.aiState.result;
    if (raw == null) return '';
    if (typeof raw === 'object' && raw !== null) {
      const plain = String((raw as Record<string, unknown>)['plain_reply'] || '').trim();
      if (plain) return plain;
      const contract = (raw as Record<string, unknown>)['contract'];
      if (contract && typeof contract === 'object') {
        const summary = String((contract as Record<string, unknown>)['summary'] || '').trim();
        if (summary) return summary;
        const result = (contract as Record<string, unknown>)['result'];
        if (Array.isArray(result) && result.length) {
          return result.map((item) => `• ${String(item)}`).join('\n');
        }
      }
    }
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
    const cleaned = this.stripAgentPreamble(text);
    const contractResult = this.extractContractResult(cleaned);
    return (contractResult || cleaned).trim();
  }

  private stripAgentPreamble(text: string): string {
    const contractIdx = text.search(/\bAGENT_RESULT_VERSION:\s*\d+/);
    if (contractIdx <= 0) {
      return text.trim();
    }
    const before = text.slice(0, contractIdx).trim();
    if (!before) {
      return text.slice(contractIdx).trim();
    }
    const lines = before
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const nonPlanning = lines.filter(
      (line) => !/^je vais\b/i.test(line) && !/^comme il s'agit\b/i.test(line),
    );
    return nonPlanning.join('\n\n').trim() || text.slice(contractIdx).trim();
  }

  private extractContractResult(text: string): string | null {
    const resultMatch = text.match(/\bRESULT:\s*([\s\S]*?)(?:\n[A-Z_ ]+:\s|$)/);
    if (!resultMatch) return null;
    const block = resultMatch[1].trim();
    if (!block) return null;
    return block
      .replace(/^\-\s*/gm, '• ')
      .trim();
  }

  // ── Raw preview ────────────────────────────────────────────────────────────

  private clearPreviewObjectUrl(): void {
    if (!this.previewObjectUrl) return;
    URL.revokeObjectURL(this.previewObjectUrl);
    this.previewObjectUrl = null;
  }

  private resetPreviewState(): void {
    void this.disposePdfPreview();
    this.clearPreviewObjectUrl();
    this.previewPdfPages = [];
    this.previewPdfLoading = false;
    this.previewPdfRawUrl = '';
    this.previewXlsxHtml = '';
    this.previewText = '';
    this.previewError = '';
    if (this.docxPreviewHost?.nativeElement) {
      this.docxPreviewHost.nativeElement.innerHTML = '';
    }
  }

  private async loadRawPreview(doc: DocumentContent | null): Promise<void> {
    const token = ++this.previewToken;
    this.resetPreviewState();

    if (!doc) {
      this.previewState = 'idle';
      return;
    }

    const type = doc.info.type;
    const previewable = new Set<DocumentType>(['pdf', 'docx', 'xlsx', 'csv', 'txt', 'md']);
    if (!previewable.has(type)) {
      this.previewState = 'unsupported';
      return;
    }

    this.previewState = 'loading';

    try {
      if (type === 'pdf') {
        const rawUrl = doc.raw_url || this.docsService.rawDocumentUrl(doc.info.id);
        this.previewPdfLoading = true;
        const preview = await firstValueFrom(this.docsService.fetchDocumentPreview(doc.info.id));
        if (token !== this.previewToken) return;
        this.renderPdfPreview(preview, rawUrl);
        return;
      }

      if (type === 'xlsx') {
        const preview = await firstValueFrom(this.docsService.fetchDocumentPreview(doc.info.id));
        if (token !== this.previewToken) return;
        this.renderXlsxPreview(preview.html || '');
        return;
      }

      const blob = await firstValueFrom(
        this.docsService.fetchRawDocument(doc.info.id, doc.raw_url),
      );
      if (token !== this.previewToken) return;

      if (type === 'docx') {
        this.previewState = 'docx';
        await this.renderDocxPreview(blob, token);
        return;
      }

      await this.renderTextPreview(blob, token);
    } catch (err: unknown) {
      if (token !== this.previewToken) return;
      const status = (err as { status?: number } | null)?.status;
      const msg = status ? `HTTP ${status}` : err instanceof Error ? err.message : 'Erreur inconnue';
      this.previewState = 'error';
      this.previewError = `Impossible de charger l'aperçu (${msg}).`;
    }
  }

  private async loadVersionPreview(version: DocumentVersion): Promise<void> {
    const token = ++this.previewToken;
    this.resetPreviewState();

    const outputType = (version.output_type || 'md').toLowerCase();
    const previewable = new Set(['pdf', 'docx', 'xlsx', 'csv', 'txt', 'md']);
    if (!previewable.has(outputType)) {
      this.previewState = 'unsupported';
      return;
    }

    if (!version.wrote_file) {
      try {
        const content = await firstValueFrom(
          this.docsService.getVersionContent(this.selectedDoc!.info.id, version.version_id),
        );
        if (token !== this.previewToken) return;
        this.previewText = this.formatVersionPreviewContent(version, content);
        this.previewState = 'text';
        return;
      } catch {
        if (token !== this.previewToken) return;
        await this.loadRawPreview(this.selectedDoc);
        return;
      }
    }

    this.previewState = 'loading';
    try {
      const url = this.docsService.versionRawUrl(this.selectedDoc!.info.id, version.version_id);
      if (outputType === 'pdf') {
        this.previewPdfLoading = true;
        const preview = await firstValueFrom(
          this.docsService.fetchVersionPreview(this.selectedDoc!.info.id, version.version_id),
        );
        if (token !== this.previewToken) return;
        this.renderPdfPreview(preview, url);
        return;
      }

      if (outputType === 'xlsx') {
        const preview = await firstValueFrom(
          this.docsService.fetchVersionPreview(this.selectedDoc!.info.id, version.version_id),
        );
        if (token !== this.previewToken) return;
        this.renderXlsxPreview(preview.html || '');
        return;
      }

      const blob = await firstValueFrom(this.docsService.fetchRawDocument(this.selectedDoc!.info.id, url));
      if (token !== this.previewToken) return;

      if (outputType === 'docx') {
        this.previewState = 'docx';
        await this.renderDocxPreview(blob, token);
      } else {
        await this.renderTextPreview(blob, token);
      }
    } catch {
      // Output file unavailable for this version: keep version context and show an explicit state.
      if (token !== this.previewToken) return;
      this.previewState = 'error';
      this.previewError = 'Le fichier de sortie de cette version est indisponible.';
    }
  }

  private async loadProposalPreview(proposal: PendingProposal): Promise<void> {
    const token = ++this.previewToken;
    this.resetPreviewState();

    if (!this.selectedDoc) {
      this.previewState = 'idle';
      return;
    }

    if (!proposal.wrote_file) {
      this.previewText = this.renderResultForChat(proposal.result);
      this.previewState = 'text';
      return;
    }

    const outputType = (proposal.output_type || 'md').toLowerCase();
    this.previewState = 'loading';
    try {
      const url = this.docsService.proposalRawUrl(this.selectedDoc.info.id, proposal.proposal_id);
      if (outputType === 'pdf') {
        this.previewPdfLoading = true;
        const preview = await firstValueFrom(
          this.docsService.fetchProposalPreview(this.selectedDoc.info.id, proposal.proposal_id),
        );
        if (token !== this.previewToken) return;
        this.renderPdfPreview(preview, url);
        return;
      }

      if (outputType === 'xlsx') {
        const preview = await firstValueFrom(
          this.docsService.fetchProposalPreview(this.selectedDoc.info.id, proposal.proposal_id),
        );
        if (token !== this.previewToken) return;
        this.renderXlsxPreview(preview.html || '');
        return;
      }

      const blob = await firstValueFrom(this.docsService.fetchRawDocument(this.selectedDoc.info.id, url));
      if (token !== this.previewToken) return;

      if (outputType === 'docx') {
        this.previewState = 'docx';
        await this.renderDocxPreview(blob, token);
      } else {
        await this.renderTextPreview(blob, token);
      }
    } catch {
      if (token !== this.previewToken) return;
      this.previewText = this.renderResultForChat(proposal.result);
      this.previewState = 'text';
    }
  }

  private async waitForDocxHost(token: number): Promise<HTMLElement | null> {
    for (let i = 0; i < 40; i += 1) {
      if (token !== this.previewToken) return null;
      const host = this.docxPreviewHost?.nativeElement;
      if (host) return host;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return null;
  }

  private async renderDocxPreview(blob: Blob, token: number): Promise<void> {
    const host = await this.waitForDocxHost(token);
    if (!host) {
      throw new Error('Zone DOCX indisponible');
    }

    const buffer = await blob.arrayBuffer();
    if (token !== this.previewToken) return;

    const docxPreview = await import('docx-preview');
    if (token !== this.previewToken) return;

    host.innerHTML = '';
    await docxPreview.renderAsync(buffer, host, host, {
      className: 'docx-render',
      inWrapper: true,
      breakPages: true,
    });
  }

  private renderXlsxPreview(html: string): void {
    this.previewXlsxHtml = this.sanitizer.bypassSecurityTrustHtml(html || '<p>Classeur vide.</p>');
    this.previewState = 'xlsx';
  }

  private renderPdfPreview(preview: DocumentPreview, rawUrl: string): void {
    this.previewPdfRawUrl = rawUrl;
    this.previewPdfPages = Array.isArray(preview.pages) ? preview.pages : [];
    this.previewPdfLoading = false;
    this.previewState = 'pdf';
  }

  private async disposePdfPreview(): Promise<void> {
    this.previewPdfPages = [];
  }

  private async renderTextPreview(blob: Blob, token: number): Promise<void> {
    const text = await blob.text();
    if (token !== this.previewToken) return;
    this.previewText = text;
    this.previewState = 'text';
  }

  private formatVersionPreviewContent(version: DocumentVersion, content: unknown): string {
    if (typeof content === 'string') {
      return content;
    }

    if (!content || typeof content !== 'object') {
      return String(content ?? '');
    }

    const data = content as Record<string, any>;
    const lines: string[] = [];

    switch (version.operation) {
      case 'summarize':
        if (data['one_liner']) lines.push(String(data['one_liner']).trim());
        if (data['executive_summary']) {
          if (lines.length) lines.push('');
          lines.push(String(data['executive_summary']).trim());
        }
        return lines.filter(Boolean).join('\n');

      case 'key_points':
        this.asArray(data['points']).forEach((point) => lines.push(`- ${String(point)}`));
        if (this.asArray(data['themes']).length) {
          if (lines.length) lines.push('');
          lines.push(`Themes: ${this.asArray(data['themes']).map(String).join(', ')}`);
        }
        if (data['conclusion']) {
          if (lines.length) lines.push('');
          lines.push(`Conclusion: ${String(data['conclusion'])}`);
        }
        return lines.join('\n');

      case 'action_items':
        this.asArray(data['actions']).forEach((action) => {
          const owner = action?.owner ? ` · ${String(action.owner)}` : '';
          const deadline = action?.deadline ? ` · ${String(action.deadline)}` : '';
          const priority = action?.priority ? ` [${String(action.priority)}]` : '';
          lines.push(`- ${String(action?.task || '')}${priority}${owner}${deadline}`);
        });
        if (this.asArray(data['decisions']).length) {
          if (lines.length) lines.push('');
          lines.push('Decisions:');
          this.asArray(data['decisions']).forEach((decision) => lines.push(`- ${String(decision)}`));
        }
        return lines.join('\n');

      case 'translate':
        return String(data['translation'] || '');

      case 'rewrite':
        return String(data['rewritten'] || '');

      case 'qa':
        if (data['question']) lines.push(`Question: ${String(data['question'])}`);
        if (data['answer']) {
          if (lines.length) lines.push('');
          lines.push(String(data['answer']));
        }
        return lines.join('\n');

      case 'tone':
        if (data['tone']) lines.push(`Tone: ${String(data['tone'])}`);
        if (data['sentiment']) lines.push(`Sentiment: ${String(data['sentiment'])}`);
        if (data['target_audience']) lines.push(`Audience: ${String(data['target_audience'])}`);
        if (typeof data['formality'] !== 'undefined') lines.push(`Formality: ${String(data['formality'])}/10`);
        if (typeof data['complexity'] !== 'undefined') lines.push(`Complexity: ${String(data['complexity'])}/10`);
        if (this.asArray(data['strengths']).length) {
          lines.push('');
          lines.push('Strengths:');
          this.asArray(data['strengths']).forEach((item) => lines.push(`- ${String(item)}`));
        }
        if (this.asArray(data['improvements']).length) {
          lines.push('');
          lines.push('Improvements:');
          this.asArray(data['improvements']).forEach((item) => lines.push(`- ${String(item)}`));
        }
        return lines.join('\n');

      default:
        return JSON.stringify(data, null, 2);
    }
  }

  loadAnnotations(docId: string): void {
    this.docsService.listAnnotations(docId).subscribe({
      next: (annotations) => {
        this.annotations = annotations;
      },
      error: () => {
        this.annotations = [];
      },
    });
  }

  runCompare(): void {
    if (!this.selectedDoc || !this.compareRightRef) {
      this.reviewError = 'Sélectionnez une version à comparer.';
      return;
    }
    this.reviewLoading = true;
    this.reviewError = '';
    this.docsService.compareVersions(this.selectedDoc.info.id, this.compareLeftRef, this.compareRightRef).subscribe({
      next: (result) => {
        this.compareResult = result;
        this.reviewLoading = false;
      },
      error: (err) => {
        this.reviewError = err?.message || 'Erreur lors de la comparaison.';
        this.reviewLoading = false;
      },
    });
  }

  saveAnnotation(): void {
    if (!this.selectedDoc || !this.annotationText.trim()) {
      return;
    }
    const targetId = this.selectedVersionId || this.compareRightRef || null;
    const targetType = targetId ? 'version' : 'document';
    this.docsService.addAnnotation(this.selectedDoc.info.id, {
      content: this.annotationText,
      target_type: targetType,
      target_id: targetId,
    }).subscribe({
      next: (annotation) => {
        this.annotations = [annotation, ...this.annotations];
        this.annotationText = '';
      },
      error: (err) => {
        this.reviewError = err?.message || 'Impossible d’ajouter l’annotation.';
      },
    });
  }

  compareOptions(): Array<{ value: string; label: string }> {
    const versions = this.selectedDoc?.versions || [];
    return [
      { value: 'original', label: 'Original' },
      ...versions.map((version) => ({
        value: version.version_id,
        label: `${version.version_id} · ${version.label}`,
      })),
    ];
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  typeIcon(type: DocumentType): string  { return this.docsService.typeIcon(type); }
  typeColor(type: DocumentType): string { return this.docsService.typeColor(type); }
  formatSize(b: number): string         { return this.docsService.formatSize(b); }
  formatDate(iso: string): string       { return this.docsService.formatDate(iso); }
  formatShortDate(iso: string): string  { return this.docsService.formatShortDate(iso); }

  acceptedTypes(): string { return this.docsService.acceptedMimeTypes(); }

  priorityColor(p: string): string {
    return p === 'high' ? '#ef4444' : p === 'medium' ? '#f59e0b' : '#10b981';
  }

  asArray(v: any): any[] { return Array.isArray(v) ? v : []; }
}
