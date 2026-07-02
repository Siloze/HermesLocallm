import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, of } from 'rxjs';
import { finalize, map, tap } from 'rxjs/operators';

import { FileEntry, KnowledgeService } from './knowledge.service';
import { FileInfo } from '@platform-core/services/workspace-browser.service';

@Injectable({ providedIn: 'root' })
export class KnowledgeBrowserService {
  private connectionId: string | null = null;
  private readonly _files = new BehaviorSubject<FileInfo[]>([]);
  private readonly _currentPath = new BehaviorSubject<string>('');
  private readonly _isLoading = new BehaviorSubject<boolean>(false);

  readonly files$ = this._files.asObservable();
  readonly currentPath$ = this._currentPath.asObservable();
  readonly isLoading$ = this._isLoading.asObservable();
  readonly agentInfo$ = of(null);

  constructor(private knowledgeService: KnowledgeService) {}

  setConnection(connectionId: string | null): void {
    if (connectionId === this.connectionId) return;
    this.connectionId = connectionId;
    this._currentPath.next('');
    this._files.next([]);
    if (connectionId) {
      this.listFiles('').subscribe({
        error: () => this._isLoading.next(false)
      });
    }
  }

  listFiles(path: string = '', recursive: boolean = false): Observable<FileInfo[]> {
    if (!this.connectionId) {
      this._files.next([]);
      return of([]);
    }
    this._isLoading.next(true);
    return this.knowledgeService.listFiles(this.connectionId, path, recursive).pipe(
      tap((response) => {
        const entries = response.items || [];
        const files = entries.map((entry) => this.mapEntry(entry));
        this._currentPath.next(response.path || path || '');
        this._files.next(files);
      }),
      map((response) => (response.items || []).map((entry) => this.mapEntry(entry))),
      finalize(() => this._isLoading.next(false))
    );
  }

  navigateTo(path: string): void {
    this.listFiles(path).subscribe({
      error: () => this._isLoading.next(false)
    });
  }

  navigateUp(): void {
    const currentPath = this._currentPath.value;
    if (!currentPath || currentPath === '/') return;
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    const parentPath = parts.join('/');
    this.navigateTo(parentPath);
  }

  refresh(): void {
    this.navigateTo(this._currentPath.value);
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

  private getFileExtension(filename: string): string {
    const parts = filename.split('.');
    return parts.length > 1 ? parts.pop()!.toLowerCase() : '';
  }

  private mapEntry(entry: FileEntry): FileInfo {
    const entryPath = entry.path || entry.name || '';
    return {
      name: entry.name || entryPath,
      path: entryPath,
      type: entry.isDir ? 'directory' : 'file',
      size: entry.size ?? null,
      modified: entry.mod_time ?? null,
    };
  }
}
