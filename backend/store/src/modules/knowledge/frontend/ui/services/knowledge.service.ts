import { Injectable } from '@angular/core';
import { Observable, map } from 'rxjs';

import { BrowserTransportService } from '@platform-core/services/browser-transport.service';

export interface KnowledgeConnection {
  id: string;
  name: string;
  provider: string;
  remote_name?: string | null;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
  is_manual?: boolean;
}

export interface OAuthStartResponse {
  auth_url: string;
  state: string;
  redirect_uri: string;
}

export interface FileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size?: number | null;
  mod_time?: string | null;
}

export interface FileListResponse {
  path: string;
  items: FileEntry[];
}

export interface KnowledgeUploadDocument {
  id: string;
  name: string;
  mime_type?: string | null;
  size?: number | null;
  uploaded_at?: string | null;
  rag_document_id?: string | null;
  chunk_count?: number | null;
  rag_job_id?: string | null;
  rag_status?: string | null;
}

export interface KnowledgeStats {
  knowledgeDocs: number;
  connectorSources: number;
}

export interface KnowledgeAssistRequest {
  action: 'search' | 'ask' | 'summarize' | 'organize' | 'classify' | 'extract';
  prompt: string;
  limit?: number;
  min_score?: number;
}

export interface KnowledgeAssistResponse {
  result?: string;
  hits?: unknown[];
  count?: number;
}

@Injectable({ providedIn: 'root' })
export class KnowledgeService {
  private readonly basePath = '/platform/backend/m/knowledge';

  constructor(private readonly transport: BrowserTransportService) {}

  getStats(): Observable<KnowledgeStats> {
    return this.transport.get<KnowledgeStats & { uploads?: number; connections?: number }>(`${this.basePath}/stats`).pipe(
      map((response) => ({
        ...response,
        knowledgeDocs: response.knowledgeDocs ?? response.uploads ?? 0,
        connectorSources: response.connectorSources ?? response.connections ?? 0,
      })),
    );
  }

  listUploads(): Observable<KnowledgeUploadDocument[]> {
    return this.transport
      .get<{ documents?: KnowledgeUploadDocument[]; uploads?: KnowledgeUploadDocument[] }>(`${this.basePath}/uploads`)
      .pipe(map((response) => response.documents || response.uploads || []));
  }

  uploadDocument(file: File | Blob, filename?: string): Observable<{ success: boolean; document: KnowledgeUploadDocument }> {
    const form = new FormData();
    const resolvedFilename = filename ?? (file instanceof File ? file.name : 'upload.bin');
    form.append('file', file, resolvedFilename);
    return this.transport.upload<{ success?: boolean; document?: KnowledgeUploadDocument } | KnowledgeUploadDocument>(
      `${this.basePath}/upload`,
      form,
    ).pipe(
      map((response) => {
        const payload = response as { success?: boolean; document?: KnowledgeUploadDocument };
        return {
          success: payload.success !== false,
          document: payload.document || (response as KnowledgeUploadDocument),
        };
      }),
    );
  }

  listConnections(): Observable<KnowledgeConnection[]> {
    return this.transport
      .get<{ connections: KnowledgeConnection[] }>(`${this.basePath}/connections`)
      .pipe(map((response) => (response.connections || []).map((connection) => {
        const raw = connection as KnowledgeConnection & { status?: string };
        return {
          ...connection,
          enabled: connection.enabled ?? (raw.status !== 'disabled'),
        };
      })));
  }

  deleteConnection(connectionId: string): Observable<{ ok: boolean }> {
    return this.transport.delete<{ ok: boolean }>(
      `${this.basePath}/connections/${encodeURIComponent(connectionId)}`
    );
  }

  startOAuth(
    provider: string,
    payload: { name: string; return_url?: string; redirect_uri?: string }
  ): Observable<OAuthStartResponse> {
    return this.transport.post<OAuthStartResponse>(
      `${this.basePath}/oauth/${encodeURIComponent(provider)}/start`,
      payload,
    );
  }

  listFiles(connectionId: string, path: string = '', recursive: boolean = false): Observable<FileListResponse> {
    return this.transport.get<FileListResponse>(
      `${this.basePath}/connections/${encodeURIComponent(connectionId)}/files`,
      {
        query: {
          path,
          recursive,
        },
      }
    ).pipe(
      map((response) => ({
        path: response.path || path,
        items: response.items || (response as unknown as { files?: FileEntry[] }).files || [],
      })),
    );
  }

  assist(request: KnowledgeAssistRequest): Observable<KnowledgeAssistResponse> {
    return this.transport.post<KnowledgeAssistResponse>(`${this.basePath}/assist`, request);
  }
}

export { KnowledgeService as ConnectorsService };
export type ConnectorConnection = KnowledgeConnection;
