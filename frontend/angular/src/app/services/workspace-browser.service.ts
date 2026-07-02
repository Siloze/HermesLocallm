import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, BehaviorSubject } from 'rxjs';
import { tap } from 'rxjs/operators';

export interface FileInfo {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'unknown';
  size: number | null;
  modified: string | null;
}

export interface FileListResponse {
  user_id: string;
  workspace_path: string;
  current_path: string;
  files: FileInfo[];
  total: number;
}

export interface RuntimeInfo {
  user_id: string;
  runtime_id: string;
  workspace: string;
  workspace_root?: string;
  exists: boolean;
  agent_id?: string;
}

@Injectable({
  providedIn: 'root'
})
export class WorkspaceBrowserService {
  private apiURL = '/openclaw/workspace';
  private currentProjectId = 'default';

  private readonly _currentPath = new BehaviorSubject<string>('');
  private readonly _files = new BehaviorSubject<FileInfo[]>([]);
  private readonly _isLoading = new BehaviorSubject<boolean>(false);
  private readonly _runtimeInfo = new BehaviorSubject<RuntimeInfo | null>(null);

  public readonly currentPath$ = this._currentPath.asObservable();
  public readonly files$ = this._files.asObservable();
  public readonly isLoading$ = this._isLoading.asObservable();
  public readonly runtimeInfo$ = this._runtimeInfo.asObservable();
  public readonly agentInfo$ = this.runtimeInfo$;

  constructor(private http: HttpClient) {}

  setProjectId(projectId: string): void {
    const nextId = projectId || 'default';
    if (nextId === this.currentProjectId) return;
    this.currentProjectId = nextId;
    this._currentPath.next('');
    this._files.next([]);
    this.getRuntimeInfo().subscribe({
      next: () => {
        this.listFiles().subscribe();
      },
      error: () => {
        this._isLoading.next(false);
      }
    });
  }

  getRuntimeInfo(): Observable<RuntimeInfo> {
    return this.http.get<RuntimeInfo & { agent_id?: string }>(`${this.apiURL}/agent`, {
      params: { project: this.currentProjectId }
    }).pipe(
      tap((info) =>
        this._runtimeInfo.next({
          ...info,
          runtime_id: info.runtime_id || info.agent_id || '',
          agent_id: info.agent_id || info.runtime_id || '',
        })
      )
    );
  }

  getAgentInfo(): Observable<RuntimeInfo> {
    return this.getRuntimeInfo();
  }

  listFiles(path: string = '', recursive: boolean = false): Observable<FileListResponse> {
    this._isLoading.next(true);

    const normalizedPath = (path === '/' || path === '') ? '' : path;
    const params: Record<string, string> = { project: this.currentProjectId };
    if (normalizedPath) params['path'] = normalizedPath;
    if (recursive) params['recursive'] = 'true';

    return this.http.get<FileListResponse>(`${this.apiURL}/files`, { params }).pipe(
      tap(response => {
        this._currentPath.next(response.current_path);
        this._files.next(response.files);
        this._isLoading.next(false);
      })
    );
  }

  navigateTo(path: string): void {
    this.listFiles(path).subscribe({
      error: (err: unknown) => {
        console.error('Failed to navigate:', err);
        this._isLoading.next(false);
      }
    });
  }

  navigateUp(): void {
    const currentPath = this._currentPath.value;
    if (!currentPath || currentPath === '/') {
      return;
    }

    const parts = currentPath.split('/').filter(p => p);
    parts.pop();
    const parentPath = parts.join('/');
    this.navigateTo(parentPath);
  }

  refresh(): void {
    this.navigateTo(this._currentPath.value);
  }

  getFileContent(filePath: string): Observable<string> {
    return this.http.get(`${this.apiURL}/files/${filePath}`, {
      responseType: 'text',
      params: { project: this.currentProjectId }
    });
  }

  getFileBlob(filePath: string): Observable<Blob> {
    return this.http.get(`${this.apiURL}/files/${filePath}`, {
      responseType: 'blob',
      params: { project: this.currentProjectId }
    });
  }

  getFileDownloadUrl(filePath: string): string {
    return `${this.apiURL}/files/${filePath}?project=${encodeURIComponent(this.currentProjectId)}`;
  }

  deleteFile(filePath: string): Observable<{ success: boolean; path: string }> {
    return this.http.delete<{ success: boolean; path: string }>(
      `${this.apiURL}/files/${filePath}`,
      { params: { project: this.currentProjectId } }
    );
  }

  getFileExtension(filename: string): string {
    const parts = filename.split('.');
    return parts.length > 1 ? parts.pop()!.toLowerCase() : '';
  }

  isTextFile(filename: string): boolean {
    const textExtensions = [
      'txt', 'md', 'json', 'yaml', 'yml', 'xml', 'html', 'css', 'csv',
      'py', 'js', 'ts', 'jsx', 'tsx', 'java', 'c', 'cpp', 'h', 'rs',
      'go', 'rb', 'php', 'sh', 'bash', 'sql', 'log', 'env', 'gitignore',
      'dockerfile', 'makefile'
    ];
    const ext = this.getFileExtension(filename);
    return textExtensions.includes(ext) || filename.startsWith('.');
  }

  formatFileSize(bytes: number | null): string {
    if (bytes === null || bytes === undefined) return '-';
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    const size = bytes / Math.pow(1024, i);
    return `${size.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
  }

  getFileIcon(file: FileInfo): string {
    if (file.type === 'directory') return 'fa-folder';

    const ext = this.getFileExtension(file.name);
    const iconMap: Record<string, string> = {
      'py': 'fa-file-code',
      'js': 'fa-file-code',
      'ts': 'fa-file-code',
      'jsx': 'fa-file-code',
      'tsx': 'fa-file-code',
      'html': 'fa-file-code',
      'css': 'fa-file-code',
      'json': 'fa-file-code',
      'yaml': 'fa-file-code',
      'yml': 'fa-file-code',
      'md': 'fa-file-lines',
      'txt': 'fa-file-lines',
      'pdf': 'fa-file-pdf',
      'doc': 'fa-file-word',
      'docx': 'fa-file-word',
      'xls': 'fa-file-excel',
      'xlsx': 'fa-file-excel',
      'png': 'fa-file-image',
      'jpg': 'fa-file-image',
      'jpeg': 'fa-file-image',
      'gif': 'fa-file-image',
      'svg': 'fa-file-image',
      'zip': 'fa-file-zipper',
      'tar': 'fa-file-zipper',
      'gz': 'fa-file-zipper',
    };
    return iconMap[ext] || 'fa-file';
  }
}
