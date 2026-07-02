import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';

export interface TranscriptSegment {
  speaker_id: string;
  timecode: string;
  start: number;
  end: number;
  text: string;
}

export interface TranscribeResponse {
  language: string;
  segments: TranscriptSegment[];
  full_text: string;
}

export interface MeetingPromptResponse {
  response: string;
}

@Injectable({ providedIn: 'root' })
export class MeetingsService {
  private readonly base = '/platform/backend/m/meetings';

  constructor(private http: HttpClient) {}

  // --------------------------------------------------------------------------
  // Transcription — multipart upload (auth header injected by authInterceptor)
  // --------------------------------------------------------------------------

  transcribeFile(
    file: File | Blob,
    options: { filename?: string; language?: string; align?: boolean; diarize?: boolean } = {},
  ): Observable<TranscribeResponse> {
    const form = new FormData();
    const filename = options.filename ?? (file instanceof File ? file.name : 'recording.webm');
    form.append('file', file, filename);
    if (options.language) form.append('language', options.language);
    form.append('align', String(options.align ?? false));
    form.append('diarize', String(options.diarize ?? false));

    return this.http
      .post<TranscribeResponse>(`${this.base}/transcribe/file`, form)
      .pipe(catchError(this._handleError));
  }

  // --------------------------------------------------------------------------
  // AI prompt on transcript
  // --------------------------------------------------------------------------

  prompt(transcript: string, question: string, assetName?: string): Observable<string> {
    return this.http
      .post<MeetingPromptResponse>(`${this.base}/prompt`, {
        transcript,
        prompt: question,
        asset_name: assetName ?? null,
      })
      .pipe(
        map((r) => r.response),
        catchError(this._handleError),
      );
  }

  // --------------------------------------------------------------------------

  private _handleError(err: any): Observable<never> {
    const detail =
      err?.error?.detail ?? err?.error?.message ?? err?.message ?? 'Unknown error';
    return throwError(() => new Error(detail));
  }
}
