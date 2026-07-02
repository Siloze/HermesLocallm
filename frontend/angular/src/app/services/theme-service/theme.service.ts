import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

export type ThemeId = 'aurora' | 'graphite' | 'sand' | 'forest';

export interface ThemeOption {
  id: ThemeId;
  label: string;
  description: string;
  accent: string;
  surface: string;
}

@Injectable({
  providedIn: 'root'
})
export class ThemeService {
  private static readonly STORAGE_KEY = 'openclaw.theme';

  readonly themes: ThemeOption[] = [
    {
      id: 'aurora',
      label: 'Aurora',
      description: 'Crisp blue glass',
      accent: '#3b82f6',
      surface: '#f8fafc'
    },
    {
      id: 'graphite',
      label: 'Graphite',
      description: 'Cool slate + indigo',
      accent: '#4f46e5',
      surface: '#eef2f7'
    },
    {
      id: 'sand',
      label: 'Sand',
      description: 'Warm neutral palette',
      accent: '#d97706',
      surface: '#f6f1ea'
    },
    {
      id: 'forest',
      label: 'Forest',
      description: 'Fresh green energy',
      accent: '#16a34a',
      surface: '#f3f7f4'
    }
  ];

  private readonly _theme = new BehaviorSubject<ThemeId>(this.getInitialTheme());
  readonly theme$ = this._theme.asObservable();

  constructor() {
    this.initialize();
  }

  get currentTheme(): ThemeId {
    return this._theme.value;
  }

  setTheme(theme: ThemeId): void {
    if (theme === this._theme.value) {
      return;
    }
    this._theme.next(theme);
    this.applyTheme(theme);
    this.persistTheme(theme);
  }

  initialize(): void {
    this.applyTheme(this._theme.value);
  }

  private getInitialTheme(): ThemeId {
    if (typeof window === 'undefined') {
      return 'aurora';
    }
    const saved = window.localStorage.getItem(ThemeService.STORAGE_KEY) as ThemeId | null;
    return saved ?? 'aurora';
  }

  private persistTheme(theme: ThemeId): void {
    if (typeof window === 'undefined') {
      return;
    }
    window.localStorage.setItem(ThemeService.STORAGE_KEY, theme);
  }

  private applyTheme(theme: ThemeId): void {
    if (typeof document === 'undefined') {
      return;
    }
    const body = document.body;
    Array.from(body.classList)
      .filter((className) => className.startsWith('theme-'))
      .forEach((className) => body.classList.remove(className));
    body.classList.add(`theme-${theme}`);
  }
}
