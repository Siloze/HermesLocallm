import { HttpClient, HttpContext, HttpParams } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';

import { SUPPRESS_GLOBAL_ERROR } from '../components/error-alert/error-context';
import { AuthService } from './auth-service/auth.service';

export type BrowserTransportMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface BrowserRequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>;
  suppressGlobalError?: boolean;
}

export interface BrowserSseEvent<TData = unknown> {
  event: string;
  data: TData;
  id?: string | null;
  raw: string;
}

export interface BrowserSseOptions<TOutput = BrowserSseEvent<string>> {
  method?: Extract<BrowserTransportMethod, 'GET' | 'POST'>;
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  headers?: Record<string, string>;
  mapEvent?: (event: BrowserSseEvent<string>) => TOutput | null;
}

@Injectable({ providedIn: 'root' })
export class BrowserTransportService {
  constructor(
    private readonly http: HttpClient,
    private readonly authService: AuthService,
  ) {}

  get<T>(url: string, options: BrowserRequestOptions = {}): Observable<T> {
    return this.http.get<T>(url, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
    });
  }

  getBlob(url: string, options: BrowserRequestOptions = {}): Observable<Blob> {
    return this.http.get(url, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
      responseType: 'blob',
    });
  }

  post<T>(url: string, body: unknown = {}, options: BrowserRequestOptions = {}): Observable<T> {
    return this.http.post<T>(url, body, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
    });
  }

  put<T>(url: string, body: unknown = {}, options: BrowserRequestOptions = {}): Observable<T> {
    return this.http.put<T>(url, body, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
    });
  }

  patch<T>(url: string, body: unknown = {}, options: BrowserRequestOptions = {}): Observable<T> {
    return this.http.patch<T>(url, body, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
    });
  }

  delete<T>(url: string, options: BrowserRequestOptions = {}): Observable<T> {
    return this.http.delete<T>(url, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
    });
  }

  upload<T>(url: string, formData: FormData, options: BrowserRequestOptions = {}): Observable<T> {
    return this.http.post<T>(url, formData, {
      params: this.buildParams(options.query),
      context: this.buildContext(options),
    });
  }

  streamSse<TOutput = BrowserSseEvent<string>>(
    url: string,
    options: BrowserSseOptions<TOutput> = {},
  ): Observable<TOutput> {
    return new Observable<TOutput>((observer) => {
      const controller = new AbortController();
      const method = options.method || 'GET';
      const headers = new Headers(options.headers || {});
      headers.set('Accept', 'text/event-stream');

      const token = this.authService.getToken();
      if (token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${token}`);
      }

      const targetUrl = this.buildUrl(url, options.query);
      const requestInit: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      };

      if (method === 'POST' && options.body !== undefined) {
        headers.set('Content-Type', 'application/json');
        requestInit.body = JSON.stringify(options.body);
      }

      void fetch(targetUrl, requestInit)
        .then(async (response) => {
          if (!response.ok) {
            throw new Error(`SSE request failed: HTTP ${response.status}`);
          }

          if (!response.body) {
            throw new Error('SSE response body is empty');
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }

            buffer += decoder.decode(value, { stream: true });
            const normalized = buffer.replace(/\r\n/g, '\n');
            const chunks = normalized.split('\n\n');
            buffer = chunks.pop() || '';

            for (const chunk of chunks) {
              const parsed = this.parseSseChunk(chunk);
              if (!parsed) {
                continue;
              }
              const mapped = options.mapEvent ? options.mapEvent(parsed) : (parsed as unknown as TOutput);
              if (mapped !== null) {
                observer.next(mapped);
              }
            }
          }

          if (buffer.trim()) {
            const parsed = this.parseSseChunk(buffer);
            if (parsed) {
              const mapped = options.mapEvent ? options.mapEvent(parsed) : (parsed as unknown as TOutput);
              if (mapped !== null) {
                observer.next(mapped);
              }
            }
          }

          observer.complete();
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) {
            observer.complete();
            return;
          }
          observer.error(error);
        });

      return () => controller.abort();
    });
  }

  private buildParams(query?: BrowserRequestOptions['query']): HttpParams | undefined {
    if (!query) {
      return undefined;
    }

    let params = new HttpParams();
    let hasValue = false;
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) {
        continue;
      }
      params = params.set(key, String(value));
      hasValue = true;
    }
    return hasValue ? params : undefined;
  }

  private buildContext(options: BrowserRequestOptions): HttpContext | undefined {
    if (!options.suppressGlobalError) {
      return undefined;
    }
    return new HttpContext().set(SUPPRESS_GLOBAL_ERROR, true);
  }

  private buildUrl(url: string, query?: BrowserRequestOptions['query']): string {
    if (!query) {
      return url;
    }

    const target = new URL(url, window.location.origin);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) {
        continue;
      }
      target.searchParams.set(key, String(value));
    }
    return target.toString();
  }

  private parseSseChunk(chunk: string): BrowserSseEvent<string> | null {
    const trimmed = chunk.trim();
    if (!trimmed) {
      return null;
    }

    const lines = trimmed.split('\n');
    let event = 'message';
    let id: string | null = null;
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) {
        continue;
      }
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim() || 'message';
        continue;
      }
      if (line.startsWith('id:')) {
        id = line.slice('id:'.length).trim() || null;
        continue;
      }
      if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trimStart());
      }
    }

    return {
      event,
      data: dataLines.join('\n'),
      id,
      raw: chunk,
    };
  }
}
