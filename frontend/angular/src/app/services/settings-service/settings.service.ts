import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable } from 'rxjs';

// ============================================================================
// Interfaces
// ============================================================================

export interface AppSettings {
  // Context & retrieval
  useRag: boolean;
  autoCiteSources: boolean;
  allowBrowsing: boolean;

  // Response style
  detailedAnswers: boolean;
  creativity: number;
  structuredOutput: boolean;

  // Execution
  streamTokens: boolean;
  safeMode: boolean;
  debugTraces: boolean;

  // System
  systemPrompt: string;

  // Display
  showHiddenAgents: boolean;
}

const DEFAULT_SETTINGS: AppSettings = {
  useRag: true,
  autoCiteSources: false,
  allowBrowsing: true,
  detailedAnswers: false,
  creativity: 0.3,
  structuredOutput: true,
  streamTokens: true,
  safeMode: true,
  debugTraces: true,
  systemPrompt: '',
  showHiddenAgents: false,
};

const STORAGE_KEY = 'openclaw_settings';

// ============================================================================
// Settings Service
// ============================================================================

@Injectable({
  providedIn: 'root'
})
export class SettingsService {
  private readonly _settings = new BehaviorSubject<AppSettings>(DEFAULT_SETTINGS);

  public readonly settings$: Observable<AppSettings> = this._settings.asObservable();

  constructor() {
    this.loadFromStorage();
  }

  get settings(): AppSettings {
    return this._settings.value;
  }

  updateSettings(partial: Partial<AppSettings>): void {
    const updated = { ...this._settings.value, ...partial };
    this._settings.next(updated);
    this.saveToStorage(updated);
  }

  resetSettings(): void {
    this._settings.next({ ...DEFAULT_SETTINGS });
    this.saveToStorage(DEFAULT_SETTINGS);
  }

  private loadFromStorage(): void {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        this._settings.next({ ...DEFAULT_SETTINGS, ...parsed });
      }
    } catch (e) {
      console.warn('Failed to load settings from storage:', e);
    }
  }

  private saveToStorage(settings: AppSettings): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (e) {
      console.warn('Failed to save settings to storage:', e);
    }
  }
}

// Keep old name for backwards compatibility
export { SettingsService as SettingsServiceService };
