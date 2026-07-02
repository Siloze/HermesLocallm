import { Component, OnInit, OnDestroy, OnChanges, Input, Output, EventEmitter, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Observable, Subject, of } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import { WorkspaceBrowserService, FileInfo, RuntimeInfo } from '@platform-core/services/workspace-browser.service';

export interface FileBrowserDataSource {
  files$: Observable<FileInfo[]>;
  currentPath$: Observable<string>;
  isLoading$: Observable<boolean>;
  runtimeInfo$?: Observable<RuntimeInfo | null>;
  agentInfo$?: Observable<RuntimeInfo | null>;
  setProjectId?: (projectId: string) => void;
  getRuntimeInfo?: () => Observable<RuntimeInfo>;
  getAgentInfo?: () => Observable<RuntimeInfo>;
  listFiles: (path?: string, recursive?: boolean) => Observable<any>;
  navigateTo: (path: string) => void;
  navigateUp: () => void;
  refresh: () => void;
  formatFileSize: (bytes: number | null) => string;
  getFileIcon: (file: FileInfo) => string;
  isTextFile?: (filename: string) => boolean;
  getFileContent?: (filePath: string) => Observable<string>;
  getFileBlob?: (filePath: string) => Observable<Blob>;
  deleteFile?: (filePath: string) => Observable<any>;
}

@Component({
  selector: 'app-file-browser',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './file-browser.component.html',
  styleUrls: ['./file-browser.component.scss']
})
export class FileBrowserComponent implements OnInit, OnDestroy, OnChanges {
  files: FileInfo[] = [];
  currentPath = '';
  isLoading = false;
  runtimeInfo: RuntimeInfo | null = null;
  selectedFile: FileInfo | null = null;
  filePreview: string | null = null;
  previewLoading = false;
  error: string | null = null;

  @Input() compact = false;  // Compact mode for slide-out panel
  @Input() projectId: string | null = null;
  @Input() dataSource?: FileBrowserDataSource;
  @Input() allowAttach = true;
  @Input() allowPreview = true;
  @Input() allowDownload = true;
  @Input() allowDelete = true;
  @Input() showRuntimeInfo?: boolean;
  @Input() showAgentInfo = true;
  @Output() fileAttach = new EventEmitter<{ path: string; name: string }>();
  @Output() closePanel = new EventEmitter<void>();

  private destroy$ = new Subject<void>();

  constructor(public workspaceService: WorkspaceBrowserService) {}

  private get source(): FileBrowserDataSource {
    return this.dataSource ?? this.workspaceService;
  }

  private get runtimeInfoSource(): Observable<RuntimeInfo | null> {
    return this.source.runtimeInfo$ ?? this.source.agentInfo$ ?? of(null);
  }

  get runtimeInfoVisible(): boolean {
    return this.showRuntimeInfo ?? this.showAgentInfo;
  }

  ngOnInit(): void {
    if (this.projectId) {
      this.source.setProjectId?.(this.projectId);
    }
    // Subscribe to state
    this.source.files$.pipe(takeUntil(this.destroy$))
      .subscribe((files: FileInfo[]) => this.files = files);

    this.source.currentPath$.pipe(takeUntil(this.destroy$))
      .subscribe((path: string) => this.currentPath = path);

    this.source.isLoading$.pipe(takeUntil(this.destroy$))
      .subscribe((loading: boolean) => this.isLoading = loading);

    this.runtimeInfoSource.pipe(takeUntil(this.destroy$))
      .subscribe((info: RuntimeInfo | null) => this.runtimeInfo = info);

    // Load initial data
    this.loadRuntimeAndFiles();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['projectId'] && this.projectId) {
      this.source.setProjectId?.(this.projectId);
    }
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  loadRuntimeAndFiles(): void {
    this.error = null;
    const getRuntimeInfo = this.source.getRuntimeInfo ?? this.source.getAgentInfo;
    if (getRuntimeInfo) {
      getRuntimeInfo.call(this.source).subscribe({
        next: () => {
          this.source.listFiles().subscribe({
            error: (err: unknown) => {
              this.error = 'Failed to load files';
              console.error(err);
            }
          });
        },
        error: (err: unknown) => {
          this.error = 'Failed to load info';
          console.error(err);
        }
      });
      return;
    }

    this.source.listFiles().subscribe({
      error: (err: unknown) => {
        this.error = 'Failed to load files';
        console.error(err);
      }
    });
  }

  loadAgentAndFiles(): void {
    this.loadRuntimeAndFiles();
  }

  // ============================================================================
  // Navigation
  // ============================================================================

  onFileClick(file: FileInfo): void {
    if (file.type === 'directory') {
      this.navigateToDirectory(file);
    } else {
      this.selectFile(file);
    }
  }

  onFileDoubleClick(file: FileInfo): void {
    if (file.type === 'directory') {
      this.navigateToDirectory(file);
    } else {
      this.previewFile(file);
    }
  }

  navigateToDirectory(file: FileInfo): void {
    this.selectedFile = null;
    this.filePreview = null;
    this.source.navigateTo(file.path);
  }

  navigateUp(): void {
    this.selectedFile = null;
    this.filePreview = null;
    this.source.navigateUp();
  }

  refresh(): void {
    this.selectedFile = null;
    this.filePreview = null;
    this.source.refresh();
  }

  navigateToBreadcrumb(index: number): void {
    const parts = this.getPathParts();
    const path = parts.slice(0, index + 1).join('/');
    this.selectedFile = null;
    this.filePreview = null;
    this.source.navigateTo(path);
  }

  navigateToRoot(): void {
    this.selectedFile = null;
    this.filePreview = null;
    this.source.navigateTo('');
  }

  // ============================================================================
  // File Selection & Preview
  // ============================================================================

  selectFile(file: FileInfo): void {
    this.selectedFile = file;
    this.filePreview = null;
  }

  previewFile(file: FileInfo): void {
    if (!this.source.isTextFile || !this.source.getFileContent) {
      return;
    }
    if (!this.source.isTextFile(file.name)) {
      // For non-text files, just download
      this.downloadFile(file);
      return;
    }

    this.previewLoading = true;
    this.source.getFileContent(file.path).subscribe({
      next: (content: string) => {
        this.filePreview = content;
        this.previewLoading = false;
      },
      error: (err: unknown) => {
        console.error('Failed to load file:', err);
        this.filePreview = 'Error loading file content';
        this.previewLoading = false;
      }
    });
  }

  closePreview(): void {
    this.filePreview = null;
  }

  downloadFile(file: FileInfo): void {
    if (!this.source.getFileBlob) {
      this.error = 'Download unavailable for this source';
      return;
    }
    this.source.getFileBlob(file.path).subscribe({
      next: (blob: Blob) => {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.name;
        link.click();
        URL.revokeObjectURL(url);
      },
      error: (err: unknown) => {
        console.error('Failed to download file:', err);
        this.error = 'Failed to download file';
      }
    });
  }

  deleteFile(file: FileInfo): void {
    if (file.type !== 'file') return;
    if (!this.source.deleteFile) {
      this.error = 'Delete unavailable for this source';
      return;
    }
    const ok = confirm(`Delete "${file.name}"? This cannot be undone.`);
    if (!ok) return;
    this.source.deleteFile(file.path).subscribe({
      next: () => {
        if (this.selectedFile?.path === file.path) {
          this.selectedFile = null;
          this.filePreview = null;
        }
        this.source.refresh();
      },
      error: (err: unknown) => {
        console.error('Failed to delete file:', err);
        this.error = 'Failed to delete file';
      }
    });
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  getPathParts(): string[] {
    if (!this.currentPath || this.currentPath === '/') {
      return [];
    }
    return this.currentPath.split('/').filter(p => p);
  }

  formatSize(size: number | null): string {
    return this.source.formatFileSize(size);
  }

  formatDate(dateStr: string | null): string {
    if (!dateStr) return '-';
    const date = new Date(dateStr);
    return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  getIcon(file: FileInfo): string {
    return this.source.getFileIcon(file);
  }

  isPreviewable(file: FileInfo): boolean {
    return !!this.source.isTextFile && file.type === 'file' && this.source.isTextFile(file.name);
  }

  get canPreview(): boolean {
    return this.allowPreview && !!this.source.isTextFile && !!this.source.getFileContent;
  }

  get canDownload(): boolean {
    return this.allowDownload && !!this.source.getFileBlob;
  }

  get canDelete(): boolean {
    return this.allowDelete && !!this.source.deleteFile;
  }

  get canAttach(): boolean {
    return this.allowAttach;
  }

  trackByPath(index: number, file: FileInfo): string {
    return file.path;
  }

  get workspaceDisplayPath(): string {
    return this.runtimeInfo?.workspace_root || this.runtimeInfo?.workspace || '';
  }

  copyWorkspacePath(event?: Event): void {
    event?.stopPropagation();
    const workspacePath = this.workspaceDisplayPath;
    if (!workspacePath) return;

    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(workspacePath).catch((err) => {
        console.error('Failed to copy workspace path:', err);
      });
      return;
    }

    const input = document.createElement('input');
    input.value = workspacePath;
    document.body.appendChild(input);
    input.select();
    document.execCommand('copy');
    document.body.removeChild(input);
  }

  openWorkspaceInFileManager(event?: Event): void {
    event?.stopPropagation();
    const workspacePath = this.workspaceDisplayPath;
    if (!workspacePath) return;

    const normalizedPath = workspacePath.startsWith('/') ? workspacePath : `/${workspacePath}`;
    const fileUrl = `file://${encodeURI(normalizedPath)}`;
    window.open(fileUrl, '_blank', 'noopener');
  }

  // ============================================================================
  // File Attach (for chat integration)
  // ============================================================================

  attachFile(file: FileInfo, event?: Event): void {
    if (event) {
      event.stopPropagation();
    }
    if (file.type === 'file') {
      this.fileAttach.emit({ path: file.path, name: file.name });
    }
  }

  onClosePanel(): void {
    this.closePanel.emit();
  }
}
