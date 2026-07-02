import { Component, ElementRef, Input, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Observable, Subject } from 'rxjs';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { marked } from 'marked';
import { AgentDispatchEvent, CreatedFile, Message } from '../services/chat-service.service';
import { popIn } from '@platform-animation/animations';
import { takeUntil } from 'rxjs/operators';
import { ChatService } from '../services/chat-service.service';

type ToolCallView = NonNullable<Message['toolCalls']>[number];

interface WebToolSite {
  url: string;
  label: string;
}

@Component({
  selector: 'app-chat-messages',
  standalone: true,
  imports: [CommonModule, FontAwesomeModule],
  templateUrl: './chat-messages.component.html',
  styleUrls: ['./chat-messages.component.scss'],
  animations: [popIn],
})
export class ChatMessagesComponent implements OnInit, OnDestroy {
  @Input() messages$!: Observable<Message[]>;
  @Input() subtleHistory = false;
  @Input() activeTurnId: string | null = null;
  @ViewChild('scrollContainer') private scrollContainer?: ElementRef;
  private destroy$ = new Subject<void>();
  private readonly expandedToolCallKeys = new Set<string>();
  private previousMessageIds: string[] = [];

  constructor(
    private sanitizer: DomSanitizer,
    private readonly chatService: ChatService,
  ) {}

  getSafeHtml(text: string): SafeHtml {
    if (!text) return '';
    const markdownHtml = marked.parse(text, { breaks: true }) as string;
    return this.sanitizer.bypassSecurityTrustHtml(markdownHtml);
  }

  trackByMessageId(index: number, message: Message): string {
    return message.id;
  }

  trackByToolCallId(index: number, toolCall: NonNullable<Message['toolCalls']>[number]): string {
    return toolCall.id;
  }

  isRenderableMessage(message: Message): boolean {
    return (
      !message.hidden &&
      (!!message.text ||
        !!message.isThinking ||
        !!message.isError ||
        !!message.toolCalls?.length)
    );
  }

  toolCallClass(status: NonNullable<Message['toolCalls']>[number]['status']): string {
    switch (status) {
      case 'completed':
        return 'tool-completed';
      case 'error':
        return 'tool-error';
      default:
        return 'tool-running';
    }
  }

  toolCallIcon(status: NonNullable<Message['toolCalls']>[number]['status']): [string, string] {
    switch (status) {
      case 'completed':
        return ['fas', 'check'];
      case 'error':
        return ['fas', 'triangle-exclamation'];
      default:
        return ['fas', 'spinner'];
    }
  }

  hasRunningToolCall(message: Message): boolean {
    return (message.toolCalls || []).some((toolCall) => toolCall.status === 'running');
  }

  runningToolCallStatusText(message: Message): string {
    const running = [...(message.toolCalls || [])]
      .reverse()
      .find((toolCall) => toolCall.status === 'running');
    return running ? this.toolCallStatusText(running) : 'Traitement en cours';
  }

  getThinkingAgentLabel(message: Message): string | null {
    const flow = this.getAgentFlow(message);
    if (!flow.length) {
      return null;
    }

    const label = flow[flow.length - 1].label || '';
    if (!label) {
      return null;
    }

    return label;
  }

  isMinimalThinking(message: Message): boolean {
    return Boolean(message.isThinking && !message.text && !message.isError);
  }

  toggleToolCallDetails(
    message: Message,
    toolCall: NonNullable<Message['toolCalls']>[number],
  ): void {
    const key = this.toolCallKey(message, toolCall);
    if (this.expandedToolCallKeys.has(key)) {
      this.expandedToolCallKeys.delete(key);
      return;
    }
    this.expandedToolCallKeys.add(key);
  }

  isToolCallExpanded(
    message: Message,
    toolCall: NonNullable<Message['toolCalls']>[number],
  ): boolean {
    return this.expandedToolCallKeys.has(this.toolCallKey(message, toolCall));
  }

  hasToolCallDetails(toolCall: NonNullable<Message['toolCalls']>[number]): boolean {
    return toolCall.input !== undefined || toolCall.result !== undefined;
  }

  formatToolPayload(payload: unknown): string {
    if (payload === undefined) {
      return '';
    }
    if (payload === null) {
      return 'null';
    }
    if (typeof payload === 'string') {
      return payload;
    }
    try {
      return JSON.stringify(payload, null, 2);
    } catch {
      return String(payload);
    }
  }

  isWebTool(toolCall: ToolCallView): boolean {
    return this.isWebSearch(toolCall) || this.isWebExtract(toolCall);
  }

  isWebSearch(toolCall: ToolCallView): boolean {
    return this.normalizedToolName(toolCall) === 'web_search';
  }

  isWebExtract(toolCall: ToolCallView): boolean {
    return this.normalizedToolName(toolCall) === 'web_extract';
  }

  toolCallDisplayName(toolCall: ToolCallView): string {
    if (this.isWebSearch(toolCall)) {
      return 'Recherche web';
    }
    if (this.isWebExtract(toolCall)) {
      return 'Lecture des sources';
    }
    return toolCall.name || 'Outil';
  }

  toolCallSummary(toolCall: ToolCallView): string | null {
    if (this.isWebSearch(toolCall)) {
      const query = this.webSearchQuery(toolCall);
      return query ? `"${query}"` : 'Recherche en cours';
    }

    if (this.isWebExtract(toolCall)) {
      const sites = this.getWebToolSites(toolCall);
      if (sites.length === 0) {
        return 'Ouverture des pages';
      }
      return sites.map((site) => site.label).slice(0, 3).join(', ');
    }

    return null;
  }

  toolCallStatusText(toolCall: ToolCallView): string {
    if (toolCall.status === 'running') {
      return this.isWebSearch(toolCall)
        ? 'Recherche en cours'
        : this.isWebExtract(toolCall)
          ? 'Lecture en cours'
          : 'En cours';
    }
    if (toolCall.status === 'completed') {
      return this.isWebSearch(toolCall)
        ? 'Résultats trouvés'
        : this.isWebExtract(toolCall)
          ? 'Sources lues'
          : 'Terminé';
    }
    if (toolCall.status === 'error') {
      return 'Erreur';
    }
    return 'En attente';
  }

  getWebToolSites(toolCall: ToolCallView): WebToolSite[] {
    const urls = new Set<string>();

    for (const value of [toolCall.input, toolCall.result]) {
      const parsed = this.parseToolPayload(value);
      this.collectUrls(parsed, urls);
    }

    return Array.from(urls)
      .filter((url) => /^https?:\/\//i.test(url))
      .slice(0, 8)
      .map((url) => ({
        url,
        label: this.urlHostLabel(url),
      }));
  }

  trackByWebToolSite(index: number, site: WebToolSite): string {
    return site.url || `${site.label}:${index}`;
  }

  hasAgentFlow(message: Message): boolean {
    return this.getAgentFlow(message).length > 0;
  }

  getAgentFlow(message: Message): Array<{
    id: string;
    label: string;
    status: AgentDispatchEvent['status'];
  }> {
    const events = message.agentDispatches || [];
    if (events.length === 0) {
      return [];
    }

    const turnScopedEvents =
      message.turnId && events.some((event) => event.turnId === message.turnId)
        ? events.filter((event) => event.turnId === message.turnId)
        : events;

    const byAgent = new Map<
      string,
      { id: string; label: string; status: AgentDispatchEvent['status']; firstSeen: number; lastSeen: number }
    >();

    turnScopedEvents.forEach((event, index) => {
      const identity =
        event.agentId ||
        event.agentName ||
        event.childSessionKey ||
        event.id;
      const label =
        event.agentName ||
        (event.agentId ? this.humanizeAgentLabel(event.agentId) : '') ||
        this.humanizeAgentLabel(identity);
      const timestamp = event.timestamp.getTime();

      const current = byAgent.get(identity);
      if (!current) {
        byAgent.set(identity, {
          id: identity,
          label,
          status: event.status,
          firstSeen: Number.isFinite(timestamp) ? timestamp : index,
          lastSeen: Number.isFinite(timestamp) ? timestamp : index,
        });
        return;
      }

      byAgent.set(identity, {
        ...current,
        label: label || current.label,
        status: event.status,
        lastSeen: Number.isFinite(timestamp) ? timestamp : index,
      });
    });

    return Array.from(byAgent.values())
      .sort((left, right) => left.firstSeen - right.firstSeen)
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        status: entry.status,
      }));
  }

  trackByAgentNode(index: number, node: { id: string }): string {
    return node.id;
  }

  trackByCreatedFile(index: number, file: CreatedFile): string {
    return file.path;
  }

  downloadCreatedFile(file: CreatedFile): void {
    this.chatService.downloadCreatedFile(file);
  }

  agentNodeClass(status: AgentDispatchEvent['status']): string {
    return `agent-flow-node--${status}`;
  }


  ngOnInit(): void {
    this.messages$
      ?.pipe(takeUntil(this.destroy$))
      .subscribe((messages) => this.handleMessagesChanged(messages || []));
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  private handleMessagesChanged(messages: Message[]): void {
    const container = this.scrollContainer?.nativeElement as HTMLElement | undefined;
    const wasNearBottom = this.isNearBottom(container);
    const previousLastId = this.previousMessageIds[this.previousMessageIds.length - 1] || null;
    const nextIds = messages.map((message) => message.id);
    const nextLastId = nextIds[nextIds.length - 1] || null;
    const appendedMessage = Boolean(nextLastId && nextLastId !== previousLastId && nextIds.length >= this.previousMessageIds.length);
    const firstRender = this.previousMessageIds.length === 0 && nextIds.length > 0;
    this.previousMessageIds = nextIds;

    if (firstRender || wasNearBottom || appendedMessage) {
      this.scrollToBottom();
    }
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      if (!this.scrollContainer) return;
      try {
        this.scrollContainer.nativeElement.scrollTop = this.scrollContainer.nativeElement.scrollHeight;
      } catch {
        return;
      }
    }, 50);
  }

  private isNearBottom(container?: HTMLElement): boolean {
    if (!container) {
      return true;
    }
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    return distance < 96;
  }

  private toolCallKey(
    message: Message,
    toolCall: NonNullable<Message['toolCalls']>[number],
  ): string {
    return `${message.id}:${toolCall.id}`;
  }

  private normalizedToolName(toolCall: ToolCallView): string {
    return (toolCall.name || '').trim().toLowerCase();
  }

  private webSearchQuery(toolCall: ToolCallView): string | null {
    const parsed = this.parseToolPayload(toolCall.input);
    if (!this.isPlainRecord(parsed)) {
      return null;
    }
    const query = parsed['query'];
    return typeof query === 'string' && query.trim() ? query.trim() : null;
  }

  private parseToolPayload(value: unknown): unknown {
    if (typeof value !== 'string') {
      return value;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return value;
    }

    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }

  private collectUrls(value: unknown, urls: Set<string>): void {
    const parsed = this.parseToolPayload(value);
    if (typeof parsed === 'string') {
      if (/^https?:\/\//i.test(parsed.trim())) {
        urls.add(parsed.trim());
      }
      return;
    }

    if (Array.isArray(parsed)) {
      parsed.forEach((item) => this.collectUrls(item, urls));
      return;
    }

    if (!this.isPlainRecord(parsed)) {
      return;
    }

    const directUrl = parsed['url'];
    if (typeof directUrl === 'string' && directUrl.trim()) {
      urls.add(directUrl.trim());
    }

    for (const key of ['urls', 'results', 'web', 'data']) {
      if (parsed[key] !== undefined) {
        this.collectUrls(parsed[key], urls);
      }
    }
  }

  private urlHostLabel(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return url;
    }
  }

  private isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private humanizeAgentLabel(value: string): string {
    const source = (value || '').trim();
    if (!source) {
      return 'Agent';
    }

    const normalized = source
      .replace(/^agent:/, '')
      .replace(/:.*$/, '')
      .replace(/[_-]+/g, ' ')
      .trim();

    if (!normalized) {
      return 'Agent';
    }

    return normalized
      .split(' ')
      .filter((part) => part.length > 0)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

}
