import { Component, ElementRef, Input, ViewChild, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { AppHeaderComponent } from '@platform-components/shared/app-header/app-header.component';
import { ConnectorConnection, KnowledgeService } from '../services/knowledge.service';
import { KnowledgeBrowserService } from '../services/knowledge-browser.service';
import { FileBrowserComponent } from '../components/file-browser/file-browser.component';

type UploadStatus = 'idle' | 'ready' | 'uploading' | 'done' | 'error';
type SourceStatus = 'connected' | 'available' | 'coming-soon';

interface KnowledgeSource {
  id: string;
  name: string;
  description: string;
  icon: string;
  status: SourceStatus;
  actionLabel: string;
}

@Component({
  selector: 'app-uploads',
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    MatButtonModule,
    MatIconModule,
    FontAwesomeModule,
    AppHeaderComponent,
    FileBrowserComponent,
  ],
  templateUrl: './uploads.component.html',
  styleUrls: ['./uploads.component.scss']
})
export class UploadsComponent implements OnInit {
  @Input() embedded = false;

  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;
  @ViewChild('addSourceSection') addSourceSection?: ElementRef<HTMLElement>;

  activeKnowledgeTab: 'sources' | 'upload' | 'library' = 'sources';

  files: File[] = [];
  status: UploadStatus = 'idle';
  isDragOver = false;

  connections: ConnectorConnection[] = [];
  selectedConnection: ConnectorConnection | null = null;
  isLoadingSources = false;
  connectingSourceId: string | null = null;
  connectError: string | null = null;
  manualDocCount = 0;

  availableSources: KnowledgeSource[] = [
    {
      id: 'drive',
      name: 'Google Drive',
      description: 'Sync selected folders and keep knowledge up to date.',
      icon: 'cloud',
      status: 'available',
      actionLabel: 'Connect'
    },
    {
      id: 'dropbox',
      name: 'Dropbox',
      description: 'Sync shared folders and team files from Dropbox.',
      icon: 'box-archive',
      status: 'coming-soon',
      actionLabel: 'Connect'
    },
    {
      id: 'onedrive',
      name: 'OneDrive / SharePoint',
      description: 'Connect Microsoft 365 drives and shared docs.',
      icon: 'cloud',
      status: 'available',
      actionLabel: 'Connect'
    },
    {
      id: 'box',
      name: 'Box',
      description: 'Enterprise file storage with granular access control.',
      icon: 'box-open',
      status: 'coming-soon',
      actionLabel: 'Connect'
    },
    {
      id: 'shared-folder',
      name: 'Shared Folder',
      description: 'Link a shared team folder for collaborative knowledge.',
      icon: 'folder-open',
      status: 'coming-soon',
      actionLabel: 'Connect'
    }
  ];

  constructor(
    private knowledgeService: KnowledgeService,
    public knowledgeBrowser: KnowledgeBrowserService
  ) {}

  ngOnInit(): void {
    this.loadConnections();
    this.loadManualDocCount();
  }

  private loadManualDocCount(): void {
    this.knowledgeService.getStats().subscribe({
      next: (stats) => { this.manualDocCount = stats.knowledgeDocs ?? 0; },
      error: () => {}
    });
  }

  scrollToAddSources(): void {
    this.addSourceSection?.nativeElement.scrollIntoView({
      behavior: 'smooth',
      block: 'start'
    });
  }

  addSource(source: KnowledgeSource): void {
    if (source.status === 'coming-soon' || this.isSourceConnected(source.id)) return;
    if (source.id === 'shared-folder') return;

    this.connectError = null;
    this.connectingSourceId = source.id;
    const oauthProviderId = this.toOAuthProviderId(source.id);
    const returnUrl = window.location.href;
    const redirectUri = `${window.location.origin}/platform/backend/m/knowledge/oauth/${oauthProviderId}/callback`;
    this.knowledgeService
      .startOAuth(oauthProviderId, { name: source.name, return_url: returnUrl, redirect_uri: redirectUri })
      .subscribe({
      next: (result) => {
        this.connectingSourceId = null;
        if (!result?.auth_url) {
          const detail = (result as any)?.error || 'OAuth did not return an authorization URL.';
          this.connectError = detail;
          return;
        }
        window.location.href = result.auth_url;
      },
      error: (error) => {
        this.connectingSourceId = null;
        const detail = error?.error?.detail || error?.message || 'Unable to start OAuth.';
        this.connectError = detail;
      }
    });
  }

  private toOAuthProviderId(sourceId: string): string {
    if (sourceId === 'drive') {
      return 'google_drive';
    }
    return sourceId;
  }

  removeSource(sourceId: string): void {
    const connection = this.connections.find(conn => conn.id === sourceId);
    if (!connection) return;
    this.knowledgeService.deleteConnection(connection.id).subscribe({
      next: () => {
        if (this.selectedConnection?.id === connection.id) {
          this.selectConnection(null);
        }
        this.loadConnections();
      }
    });
  }

  isSourceConnected(sourceId: string): boolean {
    return this.connections.some(connection => connection.provider === sourceId);
  }

  selectConnection(connection: ConnectorConnection | null): void {
    this.selectedConnection = connection;
    this.knowledgeBrowser.setConnection(connection?.id ?? null);
  }

  openFileDialog(): void {
    this.fileInput?.nativeElement.click();
  }

  onFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (!input.files) return;
    this.addFiles(Array.from(input.files));
    input.value = '';
  }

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

  removeFile(index: number): void {
    this.files = this.files.filter((_, i) => i !== index);
    if (!this.files.length) {
      this.status = 'idle';
    }
  }

  clearFiles(): void {
    this.files = [];
    this.status = 'idle';
  }

  uploadPlaceholder(): void {
    if (!this.files.length) return;
    this.status = 'uploading';
    setTimeout(() => {
      this.status = 'done';
    }, 800);
  }

  formatBytes(bytes: number): string {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
    return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)} ${sizes[i]}`;
  }

  getSourceStatusLabel(status: SourceStatus): string {
    if (status === 'available') return 'Available';
    if (status === 'coming-soon') return 'Coming soon';
    return 'Connected';
  }

  private loadConnections(): void {
    this.isLoadingSources = true;
    this.knowledgeService.listConnections().subscribe({
      next: (connections) => {
        this.connections = connections;
        if (!this.selectedConnection && connections.length) {
          this.selectConnection(connections[0]);
        }
        this.isLoadingSources = false;
      },
      error: () => {
        this.isLoadingSources = false;
      }
    });
  }

  private addFiles(newFiles: File[]): void {
    const merged = [...this.files, ...newFiles];
    const unique = new Map<string, File>();
    merged.forEach((file) => {
      unique.set(`${file.name}-${file.size}-${file.lastModified}`, file);
    });
    this.files = Array.from(unique.values());
    this.status = this.files.length ? 'ready' : 'idle';
  }
}
