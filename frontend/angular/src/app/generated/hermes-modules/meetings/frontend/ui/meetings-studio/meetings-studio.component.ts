import { Component, ElementRef, OnDestroy, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Router } from '@angular/router';
import { PageHelpComponent, HelpSection } from '@platform-components/shared/page-help/page-help.component';
import { MeetingsService, TranscriptSegment } from '../services/meetings.service';

type MeetingsView = 'home' | 'record' | 'upload' | 'library';
type AssetSource = 'upload' | 'recording';
type AssetStatus = 'queued' | 'processing' | 'ready' | 'error';
type RecordMode = 'mic' | 'mic+system';

interface MeetingAsset {
  id: string;
  name: string;
  source: AssetSource;
  sizeLabel: string;
  durationLabel: string;
  createdAt: Date;
  status: AssetStatus;
  errorMessage?: string;
  language?: string;
}

interface TranscriptBlock {
  speakerId: string;
  timecode: string;
  text: string;
}

@Component({
  selector: 'app-meetings-studio',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule, PageHelpComponent],
  templateUrl: './meetings-studio.component.html',
  styleUrls: ['./meetings-studio.component.scss']
})
export class MeetingsStudioComponent implements OnDestroy {
  @ViewChild('audioInput') audioInput?: ElementRef<HTMLInputElement>;

  readonly helpSections: HelpSection[] = [
    {
      title: 'À quoi sert cette page ?',
      items: [
        'Enregistrez une réunion depuis votre microphone ou avec le son du PC (Teams, Zoom…).',
        'Uploadez un fichier audio existant (mp3, wav, webm…).',
        'Générez une transcription automatique avec détection des interlocuteurs.',
        'Envoyez la transcription vers Documents pour la manipuler avec l\'IA.',
      ]
    },
    {
      title: 'Comment utiliser ?',
      items: [
        '1. Choisissez "Record" (microphone) ou "Upload" (fichier existant).',
        '2. Pour capturer Teams/Zoom, choisissez "Micro + Son PC" : partagez l\'onglet ou l\'application et cochez "Partager le son".',
        '3. Dans la bibliothèque, sélectionnez un enregistrement et cliquez "Générer la transcription".',
        '4. Renommez les interlocuteurs si besoin.',
        '5. Cliquez "Envoyer vers Documents" pour indexer et manipuler avec l\'IA.',
      ]
    },
    {
      title: 'Manipulation IA',
      items: [
        'Une fois envoyée vers Documents, la transcription est indexée dans la base de connaissance.',
        'Vous pouvez alors la résumer, l\'interroger, en extraire des données ou la classer via l\'onglet Sources.',
        'Les versions successives du document sont conservées.',
      ]
    }
  ];

  activeView: MeetingsView = 'home';
  isDragOver = false;
  isRecording = false;
  recordingSeconds = 0;
  recordMode: RecordMode = 'mic';
  isRunningPipeline = false;
  hasRunOnce = false;
  isSendingToDocuments = false;

  diarizationEnabled = true;

  assets: MeetingAsset[] = [];
  selectedAssetId: string | null = null;
  transcriptBlocks: TranscriptBlock[] = [];
  speakerNames: Record<string, string> = {};

  // Real recording state
  private mediaStream: MediaStream | null = null;
  private displayStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: Blob[] = [];

  // Asset ID → raw File/Blob for transcription
  private fileMap = new Map<string, File | Blob>();

  private recordingTimer: ReturnType<typeof setInterval> | null = null;
  private pipelineSubscription: any = null;

  constructor(
    private meetingsService: MeetingsService,
    private router: Router,
  ) {}

  // --------------------------------------------------------------------------
  // Computed
  // --------------------------------------------------------------------------

  get selectedAsset(): MeetingAsset | null {
    return this.assets.find((a) => a.id === this.selectedAssetId) ?? null;
  }

  get recordingTimeLabel(): string {
    const m = Math.floor(this.recordingSeconds / 60);
    const s = this.recordingSeconds % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }

  get readyAssetCount(): number {
    return this.assets.filter((a) => a.status === 'ready').length;
  }

  get speakerIds(): string[] {
    return Array.from(new Set(this.transcriptBlocks.map((b) => b.speakerId)));
  }

  get summaryPreview(): string {
    if (!this.transcriptBlocks.length) return '';
    const participants = this.speakerIds.map((id) => this.getSpeakerName(id)).join(', ');
    const highlights = this.transcriptBlocks
      .slice(0, 3)
      .map((b) => `- [${b.timecode}] ${this.getSpeakerName(b.speakerId)}: ${b.text}`)
      .join('\n');
    return [
      `Participants: ${participants}`,
      '',
      'Highlights:',
      highlights,
      '',
      'Action items:',
      '- Confirm scope and milestones.',
      '- Assign an owner for each task.',
      '- Share written recap with the team.'
    ].join('\n');
  }

  get transcriptPlainText(): string {
    return this.transcriptBlocks
      .map((b) => `[${b.timecode}] ${this.getSpeakerName(b.speakerId)}: ${b.text}`)
      .join('\n');
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  ngOnDestroy(): void {
    this._stopRecordingTimer();
    this._stopMediaRecorder();
    this.pipelineSubscription?.unsubscribe();
    if (this.audioContext) { this.audioContext.close(); this.audioContext = null; }
  }

  // --------------------------------------------------------------------------
  // Navigation
  // --------------------------------------------------------------------------

  setView(view: MeetingsView): void { this.activeView = view; }
  isView(view: MeetingsView): boolean { return this.activeView === view; }

  // --------------------------------------------------------------------------
  // File upload
  // --------------------------------------------------------------------------

  openAudioPicker(): void { this.audioInput?.nativeElement.click(); }

  onAudioPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (!input.files?.length) return;
    this.addUploadedFiles(Array.from(input.files));
    this.activeView = 'library';
    input.value = '';
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.isDragOver = false;
    if (!event.dataTransfer?.files?.length) return;
    this.addUploadedFiles(Array.from(event.dataTransfer.files));
    this.activeView = 'library';
  }

  onDragOver(event: DragEvent): void { event.preventDefault(); this.isDragOver = true; }
  onDragLeave(event: DragEvent): void { event.preventDefault(); this.isDragOver = false; }

  // --------------------------------------------------------------------------
  // Recording
  // --------------------------------------------------------------------------

  async toggleRecording(): Promise<void> {
    if (this.isRecording) {
      this.mediaRecorder?.stop();
      return;
    }
    if (this.recordMode === 'mic+system') {
      await this._startMicAndSystemRecording();
    } else {
      await this._startMicOnlyRecording();
    }
  }

  private async _startMicOnlyRecording(): Promise<void> {
    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      this._startFallbackRecording();
      return;
    }
    this._initMediaRecorder(this.mediaStream);
  }

  private async _startMicAndSystemRecording(): Promise<void> {
    let displayStream: MediaStream | null = null;
    try {
      // Must request video too; stop video tracks immediately
      displayStream = await (navigator.mediaDevices as any).getDisplayMedia({
        video: true,
        audio: true,
      });
      displayStream?.getVideoTracks().forEach((t: MediaStreamTrack) => t.stop());
    } catch {
      // User cancelled or browser unsupported — fall back to mic only
      await this._startMicOnlyRecording();
      return;
    }

    let micStream: MediaStream | null = null;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      // Mic unavailable, use system audio only
    }

    // Mix streams via Web Audio API
    const audioContext = new AudioContext();
    this.audioContext = audioContext;
    this.displayStream = displayStream;
    this.mediaStream = micStream;

    const destination = audioContext.createMediaStreamDestination();
    const ds = displayStream!;
    if (ds.getAudioTracks().length > 0) {
      audioContext.createMediaStreamSource(ds).connect(destination);
    }
    if (micStream && micStream.getAudioTracks().length > 0) {
      audioContext.createMediaStreamSource(micStream).connect(destination);
    }

    this._initMediaRecorder(destination.stream);
  }

  private _initMediaRecorder(stream: MediaStream): void {
    this.audioChunks = [];
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    this.mediaRecorder = new MediaRecorder(stream, { mimeType });

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) this.audioChunks.push(e.data);
    };

    this.mediaRecorder.onstop = () => {
      const blob = new Blob(this.audioChunks, { type: mimeType });
      this._stopRecordingTimer();
      this._finaliseRecording(blob, mimeType);
      this._cleanupStreams();
    };

    this.mediaRecorder.start(1000);
    this.isRecording = true;
    this.recordingSeconds = 0;
    this.activeView = 'record';
    this.recordingTimer = setInterval(() => this.recordingSeconds++, 1000);
  }

  // --------------------------------------------------------------------------
  // Transcription
  // --------------------------------------------------------------------------

  runPipelinePlaceholder(): void { this.runTranscription(); }

  runTranscription(): void {
    const asset = this.selectedAsset;
    const file = asset ? this.fileMap.get(asset.id) : null;
    if (!asset || !file || this.isRunningPipeline) return;

    this.isRunningPipeline = true;
    this.hasRunOnce = true;
    this._setAssetStatus(asset.id, 'processing');
    this.resetOutputs();

    this.pipelineSubscription?.unsubscribe();
    this.pipelineSubscription = this.meetingsService
      .transcribeFile(file, {
        filename: asset.name,
        diarize: this.diarizationEnabled,
        align: false,
      })
      .subscribe({
        next: (result) => {
          this._setAssetStatus(asset.id, 'ready', { language: result.language });
          this.transcriptBlocks = this._segmentsToBlocks(result.segments);
          this.ensureSpeakerNames();
          this.isRunningPipeline = false;
        },
        error: (err: Error) => {
          this._setAssetStatus(asset.id, 'error', { errorMessage: err.message });
          this.isRunningPipeline = false;
        },
      });
  }

  // --------------------------------------------------------------------------
  // Send to Documents
  // --------------------------------------------------------------------------

  sendToDocuments(): void {
    const asset = this.selectedAsset;
    if (!asset || !this.transcriptBlocks.length) return;

    const content = this.buildTranscriptMarkdown(asset);
    const baseName = this.fileBaseName(asset.name);

    this.router.navigate(['/knowledge'], {
      state: {
        transcriptContent: content,
        transcriptName: `${baseName}-transcription.md`,
        fromMeeting: asset.name,
      },
    });
  }

  private buildTranscriptMarkdown(asset: MeetingAsset): string {
    const date = new Date().toLocaleDateString('fr-FR', {
      year: 'numeric', month: 'long', day: 'numeric',
      hour: '2-digit', minute: '2-digit',
    });
    const speakers = this.speakerIds.map(id => this.getSpeakerName(id)).join(', ');
    const lines = this.transcriptBlocks
      .map(b => `**[${b.timecode}] ${this.getSpeakerName(b.speakerId)} :** ${b.text}`)
      .join('\n\n');

    return [
      `# Transcription — ${asset.name}`,
      '',
      `**Date :** ${date}`,
      `**Durée :** ${asset.durationLabel}`,
      `**Participants :** ${speakers}`,
      '',
      '---',
      '',
      '## Transcription',
      '',
      lines,
    ].join('\n');
  }

  // --------------------------------------------------------------------------
  // Asset management
  // --------------------------------------------------------------------------

  selectAsset(assetId: string): void {
    this.selectedAssetId = assetId;
    this.resetOutputs();
  }

  removeAsset(assetId: string): void {
    this.fileMap.delete(assetId);
    this.assets = this.assets.filter((a) => a.id !== assetId);
    if (this.selectedAssetId === assetId) {
      this.selectedAssetId = this.assets[0]?.id ?? null;
      this.resetOutputs();
    }
    if (!this.assets.length) {
      this.activeView = 'home';
      this.resetOutputs();
    }
  }

  // --------------------------------------------------------------------------
  // Export
  // --------------------------------------------------------------------------

  saveTranscriptTxt(): void {
    const asset = this.selectedAsset;
    if (!asset || !this.transcriptBlocks.length) return;
    this.downloadTextFile(
      `${this.fileBaseName(asset.name)}-transcript.txt`,
      `Meeting file: ${asset.name}\nGenerated at: ${new Date().toISOString()}\n\n${this.transcriptPlainText}\n`,
    );
  }

  saveSummaryTxt(): void {
    const asset = this.selectedAsset;
    const summary = this.summaryPreview;
    if (!asset || !summary) return;
    this.downloadTextFile(
      `${this.fileBaseName(asset.name)}-summary.txt`,
      `Meeting file: ${asset.name}\nGenerated at: ${new Date().toISOString()}\n\n${summary}\n`,
    );
  }

  // --------------------------------------------------------------------------
  // Speaker helpers
  // --------------------------------------------------------------------------

  getSpeakerName(speakerId: string): string {
    return this.speakerNames[speakerId] || this.defaultSpeakerName(speakerId);
  }

  defaultSpeakerName(speakerId: string): string {
    const map: Record<string, string> = {
      'speaker-main': 'Speaker',
      'speaker-a': 'Speaker A',
      'speaker-b': 'Speaker B',
      'speaker-c': 'Speaker C',
    };
    return map[speakerId] || speakerId;
  }

  trackByAsset(_: number, asset: MeetingAsset): string { return asset.id; }
  trackBySpeaker(_: number, speakerId: string): string { return speakerId; }

  // --------------------------------------------------------------------------
  // Private helpers
  // --------------------------------------------------------------------------

  private addUploadedFiles(files: File[]): void {
    const prepared = files.map((f) => {
      const asset = this.toQueuedAsset(f);
      this.fileMap.set(asset.id, f);
      return asset;
    });
    this.assets = [...prepared, ...this.assets];
    if (!this.selectedAssetId && this.assets.length) {
      this.selectedAssetId = this.assets[0].id;
    }
  }

  private _finaliseRecording(blob: Blob, mimeType: string): void {
    const ext = mimeType.includes('webm') ? 'webm' : 'ogg';
    const name = `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
    const durationSec = Math.max(this.recordingSeconds, 1);
    const asset: MeetingAsset = {
      id: this.makeId(),
      name,
      source: 'recording',
      sizeLabel: this.formatBytes(blob.size),
      durationLabel: this.formatDuration(durationSec),
      createdAt: new Date(),
      status: 'queued',
    };
    this.fileMap.set(asset.id, blob);
    this.assets = [asset, ...this.assets];
    this.selectedAssetId = asset.id;
    this.isRecording = false;
    this.recordingSeconds = 0;
    this.activeView = 'library';
  }

  private _startFallbackRecording(): void {
    this.isRecording = true;
    this.recordingSeconds = 0;
    this.activeView = 'record';
    this.recordingTimer = setInterval(() => this.recordingSeconds++, 1000);
  }

  private _stopMediaRecorder(): void {
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }
    this._cleanupStreams();
  }

  private _cleanupStreams(): void {
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.displayStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
    this.displayStream = null;
    this.mediaRecorder = null;
    this.audioChunks = [];
    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }
  }

  private _stopRecordingTimer(): void {
    if (this.recordingTimer) {
      clearInterval(this.recordingTimer);
      this.recordingTimer = null;
    }
  }

  private _setAssetStatus(
    id: string,
    status: AssetStatus,
    extra: { language?: string; errorMessage?: string } = {},
  ): void {
    this.assets = this.assets.map((a) =>
      a.id === id ? { ...a, status, ...extra } : a,
    );
  }

  private _segmentsToBlocks(segments: TranscriptSegment[]): TranscriptBlock[] {
    return segments
      .map((seg) => ({
        speakerId: seg.speaker_id || 'speaker-main',
        timecode: seg.timecode,
        text: seg.text.trim(),
      }))
      .filter((b) => b.text.length > 0);
  }

  private toQueuedAsset(file: File): MeetingAsset {
    return {
      id: this.makeId(),
      name: file.name,
      source: 'upload',
      sizeLabel: this.formatBytes(file.size),
      durationLabel: this.formatDuration(Math.max(30, Math.round(file.size / 22000))),
      createdAt: new Date(),
      status: 'queued',
    };
  }

  private ensureSpeakerNames(): void {
    for (const id of this.speakerIds) {
      if (!this.speakerNames[id]) {
        this.speakerNames[id] = this.defaultSpeakerName(id);
      }
    }
  }

  private resetOutputs(): void {
    this.transcriptBlocks = [];
    this.speakerNames = {};
    this.pipelineSubscription?.unsubscribe();
    this.pipelineSubscription = null;
  }

  private downloadTextFile(name: string, content: string): void {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  private fileBaseName(name: string): string {
    const noExt = name.replace(/\.[^/.]+$/, '');
    return (
      noExt.toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') ||
      'meeting'
    );
  }

  private formatBytes(bytes: number): string {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, exp)).toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
  }

  private formatDuration(totalSeconds: number): string {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }

  private makeId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
}
