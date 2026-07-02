import { Injectable } from '@angular/core';
import { BehaviorSubject, Observable, Subscription } from 'rxjs';
import { v4 as uuidv4 } from 'uuid';

import {
  BrowserSseEvent,
  BrowserTransportService,
} from '@platform-core/services/browser-transport.service';
import { AuthService } from '@platform-core/services/auth-service/auth.service';
import { ChatError, classifyGatewayError } from './chat-error';

export interface Conversation {
  id: string;
  title?: string;
  created_at?: string;
  updated_at?: string;
  has_messages?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  input?: unknown;
  result?: unknown;
  status: 'pending' | 'running' | 'completed' | 'error';
}

export interface AgentDispatchEvent {
  id: string;
  source: string;
  agentId?: string;
  agentName?: string;
  phase: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'unknown';
  displayLine?: string;
  childSessionKey?: string;
  turnId?: string;
  messageId?: string;
  timestamp: Date;
}

export interface CreatedFile {
  name: string;
  path: string;
}

export interface ChatAttachment {
  id: string;
  name: string;
  path: string;
  size: number;
  content_type?: string | null;
}

interface PendingChatPayload {
  prompt: string;
  files: File[];
}

interface ChatAttachmentUploadResponse {
  attachments?: ChatAttachment[];
}

export interface Message {
  id: string;
  text: string;
  sender: 'user' | 'bot';
  timestamp: Date;
  turnId?: string;
  isThinking?: boolean;
  isFinal?: boolean;
  toolCalls?: ToolCall[];
  isTaskResponse?: boolean;
  intermediateMessages?: string[];
  hidden?: boolean;
  isError?: boolean;
  errorData?: ChatError;
  agentDispatches?: AgentDispatchEvent[];
  createdFiles?: CreatedFile[];
}

export interface SubagentEvent {
  id: string;
  source: string;
  agentId?: string;
  agentName?: string;
  childSessionKey: string;
  childSessionId?: string;
  announceType?: string;
  uiEvent?: string;
  phase?: string;
  displayLine?: string;
  task: string;
  status: string;
  result: string;
  stats?: string;
  action?: string;
  timestamp: Date;
}

interface ChatHistoryMessage {
  id: string;
  role: string;
  content: unknown;
  timestamp?: string | null;
  is_final?: boolean;
  turn_id?: string | null;
  turnId?: string | null;
}

interface ChatHistorySubagentEvent {
  id?: string;
  source?: string;
  agent_id?: string;
  agent_name?: string;
  child_session_key?: string;
  child_session_id?: string | null;
  announce_type?: string;
  ui_event?: string;
  phase?: string;
  display_line?: string;
  task?: string;
  status?: string;
  result?: string;
  stats?: string | null;
  action?: string | null;
  timestamp?: string | null;
}

interface ChatHistoryAgentDispatchEvent {
  id?: string;
  source?: string;
  agent_id?: string;
  agent_name?: string;
  phase?: string;
  status?: string;
  display_line?: string;
  child_session_key?: string;
  turn_id?: string;
  message_id?: string;
  timestamp?: string | null;
}

interface ChatHistoryResponse {
  session_key: string | null;
  messages: ChatHistoryMessage[];
  subagent_events?: ChatHistorySubagentEvent[];
  agent_dispatch_events?: ChatHistoryAgentDispatchEvent[];
  total: number;
  active_run?: boolean;
}

interface ChatConversationListResponse {
  conversations: Conversation[];
  total: number;
}

type ChatStreamEventName = 'session' | 'thinking' | 'reply' | 'error' | 'done';
type ChatStreamStreamingEventName =
  | 'reply_delta'
  | 'reply_replace'
  | 'tool_call'
  | 'tool_call_update'
  | 'subagent_spawned'
  | 'subagent_completed'
  | 'created_files'
  | 'orchestrator_agent_dispatch'
  | 'orchestrator_agent_dispatch_update';

interface ChatStreamEvent {
  event: ChatStreamEventName | ChatStreamStreamingEventName;
  data: Record<string, unknown>;
}

interface StreamTelemetry {
  startedAtMs: number;
  firstEventAtMs?: number;
  firstReplyAtMs?: number;
  conversationId: string;
  promptChars: number;
}

@Injectable({
  providedIn: 'root',
})
export class ChatService {
  private readonly basePath = '/platform/backend/m/chat';
  private readonly streamRecoveryPollMs = 2000;
  private readonly streamRecoveryMaxMs = 180000;
  private readonly defaultConversationTitle = 'New chat';
  private readonly conversationStoragePrefix = 'openclaw_modular_chat';
  private readonly gatewaySystemPrefixLineRe = /^\s*System(?:\s+\(untrusted\))?:\s+/i;
  private readonly gatewaySystemTimestampPrefixRe =
    /^\[[A-Za-z]{3}\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+UTC\]\s*/;
  private readonly gatewayInternalContextMarker = 'OpenClaw runtime context (internal):';
  private readonly gatewayInternalContextBeginMarker = '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>';
  private readonly gatewayInternalTaskEventMarker = '[Internal task completion event]';
  private readonly gatewayInternalResultBeginMarker = '<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>';
  private readonly gatewayObjectSentinel = '[object Object]';
  private readonly gatewayReplyNoisePatterns = [/NO_REPLY/gi, /<<>>/g];
  private readonly createdFilesBeginMarker = '<<<BEGIN_CREATED_FILES>>>';
  private readonly createdFilesEndMarker = '<<<END_CREATED_FILES>>>';

  private readonly _messages = new BehaviorSubject<Message[]>([]);
  private readonly _subagentEvents = new BehaviorSubject<SubagentEvent[]>([]);
  private readonly _liveAgentDispatches = new BehaviorSubject<AgentDispatchEvent[]>([]);
  private readonly _conversations = new BehaviorSubject<Conversation[]>([]);
  private readonly _currentConversationId = new BehaviorSubject<string | null>(null);
  private readonly _runtimeStatus = new BehaviorSubject<string | null>('Ready');
  private readonly _isLoading = new BehaviorSubject<boolean>(false);
  private readonly _activeTurnId = new BehaviorSubject<string | null>(null);

  readonly messages$: Observable<Message[]> = this._messages.asObservable();
  readonly subagentEvents$: Observable<SubagentEvent[]> = this._subagentEvents.asObservable();
  readonly liveAgentDispatches$: Observable<AgentDispatchEvent[]> =
    this._liveAgentDispatches.asObservable();
  readonly conversations$: Observable<Conversation[]> = this._conversations.asObservable();
  readonly currentConversationId$: Observable<string | null> = this._currentConversationId.asObservable();
  readonly runtimeStatus$: Observable<string | null> = this._runtimeStatus.asObservable();
  readonly agentStatus$: Observable<string | null> = this.runtimeStatus$;
  readonly isLoading$: Observable<boolean> = this._isLoading.asObservable();
  readonly activeTurnId$: Observable<string | null> = this._activeTurnId.asObservable();

  private currentQuerySubscription: Subscription | null = null;
  private currentSessionSubscription: Subscription | null = null;
  private currentSessionStreamConversationId: string | null = null;
  private currentSessionStreamBotMessageId: string | null = null;
  private historyLoadToken = 0;
  private historyLoadInFlightFor: string | null = null;
  private streamTerminationSeen = false;
  private streamRecoveryHandle: number | null = null;
  private conversationsLoaded = false;
  private conversationsLoadInFlight = false;
  private pendingPayload: PendingChatPayload | null = null;
  private streamTelemetryByBotId = new Map<string, StreamTelemetry>();
  private warmupInFlight = false;
  private lastWarmupAtMs = 0;
  private readonly warmupCooldownMs = 120000;

  constructor(
    private readonly browserTransport: BrowserTransportService,
    private readonly authService: AuthService,
  ) {
    this.authService.currentUser$.subscribe((user) => {
      this.stopHistoryPolling();
      this.stopCurrentQuery();
      this.stopUnexpectedStreamRecovery();

      if (!user) {
        this._messages.next([]);
        this._subagentEvents.next([]);
        this._liveAgentDispatches.next([]);
        this._conversations.next([]);
        this._currentConversationId.next(null);
        this._runtimeStatus.next('Ready');
        this._isLoading.next(false);
        this._activeTurnId.next(null);
        this.conversationsLoaded = false;
        this.pendingPayload = null;
        return;
      }

      this.conversationsLoaded = false;
    });
  }

  ensureConversationsLoaded(): void {
    if (this.conversationsLoaded || this.conversationsLoadInFlight) {
      return;
    }
    this.loadConversations();
  }

  sendMessage(text: string, files: File[] = []): void {
    const prompt = text.trim();
    const attachedFiles = [...files];
    if ((!prompt && !attachedFiles.length) || this._isLoading.value) {
      return;
    }

    if (!this.conversationsLoaded) {
      this.pendingPayload = { prompt, files: attachedFiles };
      return;
    }

    this.sendMessageInternal(prompt, attachedFiles);
  }

  getRuntimeStatusSnapshot(): string | null {
    return this._runtimeStatus.value;
  }

  hasCompletedAssistantReplySnapshot(conversationId: string | null = this._currentConversationId.value): boolean {
    const targetConversationId = (conversationId || '').trim();
    const messages =
      targetConversationId && targetConversationId !== this._currentConversationId.value
        ? this.readStoredMessages(targetConversationId)
        : this._messages.value;
    return messages.some((message) =>
      message.sender === 'bot' &&
      !message.isThinking &&
      !message.isError &&
      message.text.trim().length > 0
    );
  }

  downloadCreatedFile(file: CreatedFile): void {
    const target = (file?.path || '').trim();
    if (!target) {
      return;
    }
    this.browserTransport
      .getBlob(`${this.basePath}/files/download`, {
        query: { value: target },
      })
      .subscribe({
        next: (blob) => {
          const objectUrl = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = objectUrl;
          anchor.download = (file.name || target.split('/').pop() || 'download').trim();
          anchor.click();
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        },
        error: (error) => {
          console.error('Failed to download chat file', error);
        },
      });
  }

  private sendMessageInternal(prompt: string, files: File[] = []): void {
    const conversation = this.ensureConversationForSend(prompt);
    const now = new Date();
    const userMessage: Message = {
      id: uuidv4(),
      text: this.formatUserMessageText(prompt, files),
      sender: 'user',
      timestamp: now,
    };
    const botMessage: Message = {
      id: uuidv4(),
      text: '',
      sender: 'bot',
      timestamp: now,
      isThinking: true,
      isFinal: false,
    };
    this.streamTelemetryByBotId.set(botMessage.id, {
      startedAtMs: performance.now(),
      conversationId: conversation.id,
      promptChars: prompt.length,
    });
    console.info('[chat.telemetry] send.start', {
      conversationId: conversation.id,
      promptChars: prompt.length,
    });

    this.setMessages([...this._messages.value, userMessage, botMessage], conversation.id);
    this.streamTerminationSeen = false;
    this._activeTurnId.next(null);
    this._liveAgentDispatches.next([]);
    this._isLoading.next(true);
    this._runtimeStatus.next(files.length ? 'Upload des fichiers...' : 'Thinking...');
    this.stopHistoryPolling();
    this.stopCurrentQuery();

    const startStream = (attachments: ChatAttachment[]) => {
      this._runtimeStatus.next('Thinking...');
      this.currentQuerySubscription = this.browserTransport
        .streamSse<ChatStreamEvent>(`${this.basePath}/stream`, {
          method: 'POST',
          body: {
            message: prompt,
            session_key: conversation.id,
            attachments,
          },
          mapEvent: (event) => this.mapStreamEvent(event),
        })
        .subscribe({
          next: (event) => this.handleStreamEvent(event, botMessage.id, conversation.id),
          error: (error: unknown) => this.handleStreamFailure(error, botMessage.id),
          complete: () => {
            this.currentQuerySubscription = null;
            const streamTerminated = this.streamTerminationSeen;
            this.streamTerminationSeen = false;

            if (this._isLoading.value && !streamTerminated) {
              this._runtimeStatus.next('Synchronizing...');
              this.startUnexpectedStreamRecovery(
                conversation.id,
                botMessage.id,
                now,
              );
            } else if (this._isLoading.value) {
              this._isLoading.next(false);
              this._runtimeStatus.next('Ready');
              this.updateMessage(botMessage.id, { isThinking: false, isFinal: true });
            }
            if (!this._isLoading.value) {
              this._activeTurnId.next(null);
            }
            this.restartHistoryPolling();
          },
        });
    };

    if (files.length) {
      this.currentQuerySubscription = this.uploadAttachments(files, conversation.id).subscribe({
        next: (attachments) => startStream(attachments),
        error: (error: unknown) => this.handleStreamFailure(error, botMessage.id),
      });
      return;
    }

    startStream([]);
  }

  private uploadAttachments(files: File[], sessionKey: string): Observable<ChatAttachment[]> {
    const form = new FormData();
    files.forEach((file) => form.append('files', file, file.name));
    form.append('session_key', sessionKey);
    return new Observable<ChatAttachment[]>((observer) => {
      const subscription = this.browserTransport
        .upload<ChatAttachmentUploadResponse>(`${this.basePath}/attachments`, form)
        .subscribe({
          next: (response) => {
            observer.next(Array.isArray(response.attachments) ? response.attachments : []);
            observer.complete();
          },
          error: (error: unknown) => observer.error(error),
        });
      return () => subscription.unsubscribe();
    });
  }

  private formatUserMessageText(prompt: string, files: File[]): string {
    if (!files.length) {
      return prompt;
    }
    const header = prompt || 'Analyse les fichiers joints.';
    const lines = files.map((file) => `- ${file.name} (${file.size} octets)`);
    return `${header}\n\nFichiers joints:\n${lines.join('\n')}`;
  }

  cancelCurrentQuery(): void {
    if (!this.currentQuerySubscription) {
      return;
    }
    this.streamTerminationSeen = true;
    this.stopCurrentQuery();
    this._isLoading.next(false);
    this._runtimeStatus.next('Cancelled');
    this._activeTurnId.next(null);
    this._liveAgentDispatches.next([]);
    this.setMessages(
      this._messages.value.map((message) =>
        message.isThinking ? { ...message, isThinking: false, isFinal: true } : message
      )
    );
  }

  loadConversations(): void {
    if (this.conversationsLoadInFlight) {
      return;
    }
    this.conversationsLoadInFlight = true;
    this.browserTransport.get<ChatConversationListResponse>(`${this.basePath}/conversations`).subscribe({
        next: (response) => {
        this.conversationsLoadInFlight = false;
        const conversations = this.sortConversations(
          Array.isArray(response.conversations) ? response.conversations : []
        );
        this._conversations.next(conversations);

        const storedCurrentId = this.readStoredCurrentConversationId();
        const safeConversations = conversations.filter((conversation) =>
          this.isChatConversationSessionKey(conversation.id)
        );
        const currentId =
          storedCurrentId &&
          this.isChatConversationSessionKey(storedCurrentId) &&
          conversations.some((conversation) => conversation.id === storedCurrentId)
            ? storedCurrentId
            : safeConversations[0]?.id ?? null;

        const activeId = this._currentConversationId.value;
        if (
          activeId &&
          this.isChatConversationSessionKey(activeId) &&
          conversations.some((conversation) => conversation.id === activeId)
        ) {
          this.conversationsLoaded = true;
          this.flushPendingPromptIfAny();
          return;
        }

        if (currentId) {
          this.selectConversation(currentId, false);
          this.conversationsLoaded = true;
          this.flushPendingPromptIfAny();
          return;
        }

        this.createNewConversation();
      },
      error: (error: unknown) => {
        this.conversationsLoadInFlight = false;
        console.error('Failed to load chat conversations', error);
        this._conversations.next([]);
        this.createNewConversation();
      },
    });
  }

  selectConversation(conversationId: string, loadHistory: boolean = false): void {
    const isSameConversation = this._currentConversationId.value === conversationId;
    if (isSameConversation && this._isLoading.value) {
      this.persistCurrentConversationId(conversationId);
      if (loadHistory) {
        this.loadHistory(conversationId, false);
      }
      return;
    }

    this.stopCurrentQuery();
    this.stopHistoryPolling();
    this._isLoading.next(false);
    this._currentConversationId.next(conversationId);
    this.persistCurrentConversationId(conversationId);
    if (!isSameConversation) {
      this._messages.next([]);
      this._subagentEvents.next([]);
      this._liveAgentDispatches.next([]);
    }
    this._activeTurnId.next(null);
    this._runtimeStatus.next('Loading...');
    this.maybeWarmupRuntime();
    if (loadHistory) {
      this.loadHistory(conversationId, true);
    } else {
      this._runtimeStatus.next('Ready');
    }
  }

  loadConversationHistory(conversationId: string | null = this._currentConversationId.value): void {
    const currentId = (conversationId || '').trim();
    if (!currentId) {
      return;
    }
    this.loadHistory(currentId, true);
  }

  private maybeWarmupRuntime(force: boolean = false): void {
    const now = Date.now();
    if (!force && (now - this.lastWarmupAtMs) < this.warmupCooldownMs) {
      return;
    }
    if (this.warmupInFlight) {
      return;
    }

    this.warmupInFlight = true;
    this.browserTransport.post<{ ok?: boolean }>(`${this.basePath}/warmup`, {}).subscribe({
      next: () => {
        this.lastWarmupAtMs = Date.now();
        this.warmupInFlight = false;
      },
      error: () => {
        this.warmupInFlight = false;
      },
    });
  }

  createNewConversation(): void {
    this.browserTransport
      .post<Conversation>(`${this.basePath}/conversations`, {
        title: this.defaultConversationTitle,
      })
      .subscribe({
        next: (conversation) => {
          const conversations = this.upsertConversation(conversation);
          this._conversations.next(conversations);
          this._currentConversationId.next(conversation.id);
          this.persistCurrentConversationId(conversation.id);
          this.setMessages([], conversation.id);
          this._subagentEvents.next([]);
          this._activeTurnId.next(null);
          this._liveAgentDispatches.next([]);
          this._runtimeStatus.next('Ready');
          this.maybeWarmupRuntime(true);
          this.stopHistoryPolling();
          this.conversationsLoaded = true;
          this.flushPendingPromptIfAny();
        },
        error: (error: unknown) => {
          console.error('Failed to create chat conversation', error);
        },
      });
  }

  private flushPendingPromptIfAny(): void {
    if (this._isLoading.value || !this.pendingPayload) {
      return;
    }

    const payload = this.pendingPayload;
    this.pendingPayload = null;
    this.sendMessageInternal(payload.prompt, payload.files);
  }

  renameConversation(conversationId: string, newTitle: string): void {
    const title = newTitle.trim();
    if (!title) {
      return;
    }

    this.browserTransport
      .patch<Conversation>(`${this.basePath}/conversations/${encodeURIComponent(conversationId)}`, {
        title,
      })
      .subscribe({
        next: (conversation) => {
          this._conversations.next(this.upsertConversation(conversation));
        },
        error: (error: unknown) => {
          console.error('Failed to rename chat conversation', error);
        },
      });
  }

  deleteConversation(conversationId: string): void {
    this.browserTransport
      .delete<{ success: boolean }>(
        `${this.basePath}/conversations/${encodeURIComponent(conversationId)}`
      )
      .subscribe({
        next: () => {
          const remaining = this._conversations.value.filter(
            (conversation) => conversation.id !== conversationId
          );

          this.deleteStoredMessages(conversationId);
          this._conversations.next(remaining);

          if (this._currentConversationId.value !== conversationId) {
            return;
          }

          if (remaining.length > 0) {
            this.selectConversation(remaining[0].id, true);
            return;
          }

          this.createNewConversation();
        },
        error: (error: unknown) => {
          console.error('Failed to delete chat conversation', error);
        },
      });
  }

  private loadHistory(conversationId: string, updateStatus: boolean): void {
    if (this.historyLoadInFlightFor === conversationId) {
      return;
    }
    this.historyLoadInFlightFor = conversationId;
    const loadToken = ++this.historyLoadToken;
    if (updateStatus) {
      this._runtimeStatus.next('Loading...');
    }

    this.browserTransport
      .get<ChatHistoryResponse>(`${this.basePath}/history`, {
        query: {
          session_key: conversationId,
          limit: 200,
        },
      })
      .subscribe({
        next: (response) => {
          this.historyLoadInFlightFor = null;
          if (!this.isLatestHistoryLoad(loadToken, conversationId)) {
            return;
          }

          const responseSessionKey = this.readString(response.session_key);
          const resolvedConversationId = responseSessionKey
            ? this.reconcileConversationSessionKey(conversationId, responseSessionKey)
            : conversationId;
          const messages = this.normalizeHistoryMessages(response.messages);
          const dispatchEvents = this.normalizeHistoryAgentDispatchEvents(
            response.agent_dispatch_events || []
          );
          const messagesWithDispatches = this.attachDispatchEventsToMessages(
            messages,
            dispatchEvents,
          );
          const subagentEvents = this.normalizeSubagentEvents(response.subagent_events || []);
          const cachedMessages = this.readStoredMessages(resolvedConversationId);
          const effectiveMessages =
            messagesWithDispatches.length > 0 ? messagesWithDispatches : cachedMessages;

          if (this._isLoading.value) {
            const liveMessages = this.attachDispatchEventsToMessages(
              this._messages.value,
              dispatchEvents,
            );
            if (
              this.messagesSignature(liveMessages) !==
              this.messagesSignature(this._messages.value)
            ) {
              this.setMessages(liveMessages, resolvedConversationId);
            }
            this._subagentEvents.next(subagentEvents);
            if (this.hasActiveSubagentEvents(subagentEvents)) {
              this._runtimeStatus.next(this.subagentLockStatusText(subagentEvents));
            }
            this.touchConversation(
              resolvedConversationId,
              this.lastMessageTimestamp(liveMessages) || new Date().toISOString()
            );
            return;
          }

          const stableMessages = this.mergeHistoryWithCurrentMessages(
            this._messages.value,
            effectiveMessages,
          );
          if (
            this.messagesSignature(stableMessages) !==
            this.messagesSignature(this._messages.value)
          ) {
            this.setMessages(stableMessages, resolvedConversationId);
          }
          this._subagentEvents.next(subagentEvents);
          if (this.hasActiveSubagentEvents(subagentEvents)) {
            this._runtimeStatus.next(this.subagentLockStatusText(subagentEvents));
          }

          this.touchConversation(
            resolvedConversationId,
            this.lastMessageTimestamp(stableMessages) || new Date().toISOString()
          );

          if (response.active_run === true) {
            this.resumeActiveRunStream(resolvedConversationId);
          } else if (!this._isLoading.value) {
            this._runtimeStatus.next('Ready');
          }
        },
        error: (error: unknown) => {
          this.historyLoadInFlightFor = null;
          if (!this.isLatestHistoryLoad(loadToken, conversationId)) {
            return;
          }

          console.error('Failed to load chat history', error);
          const chatError = classifyGatewayError(error);
          const cachedMessages = this.readStoredMessages(conversationId);
          if (cachedMessages.length > 0) {
            this.setMessages(cachedMessages, conversationId);
          } else if (updateStatus && !this._messages.value.length) {
            this.setMessages([this.buildErrorMessage(chatError)], conversationId);
          }
          if (!this._isLoading.value) {
            this._runtimeStatus.next(this.runtimeStatusFromError(chatError, 'Offline'));
          }
        },
      });
  }

  private handleStreamEvent(
    event: ChatStreamEvent,
    botMessageId: string,
    conversationId: string,
  ): void {
    const telemetry = this.streamTelemetryByBotId.get(botMessageId);
    if (telemetry && telemetry.firstEventAtMs === undefined) {
      telemetry.firstEventAtMs = performance.now();
      console.info('[chat.telemetry] stream.first_event', {
        event: event.event,
        conversationId: telemetry.conversationId,
        dtMs: Math.round(telemetry.firstEventAtMs - telemetry.startedAtMs),
      });
    }
    const activeConversationId = this.resolveConversationIdForEvent(
      conversationId,
      event.data,
    );

    switch (event.event) {
      case 'session': {
        const turnId =
          this.readString(event.data['turn_id']) ||
          this.readString(event.data['turnId']) ||
          undefined;
        if (turnId) {
          this.updateMessage(botMessageId, { turnId });
        }
        this.updateActiveTurnId(event.data);
        return;
      }
      case 'thinking': {
        const status = this.readString(event.data['status']) || 'Thinking...';
        this._runtimeStatus.next(status);
        return;
      }
      case 'reply_delta': {
        if (telemetry && telemetry.firstReplyAtMs === undefined) {
          telemetry.firstReplyAtMs = performance.now();
          console.info('[chat.telemetry] stream.first_reply', {
            event: 'reply_delta',
            conversationId: telemetry.conversationId,
            dtMs: Math.round(telemetry.firstReplyAtMs - telemetry.startedAtMs),
          });
        }
        const reply = this.stripCreatedFilesBlock(this.readTextContent(event.data['reply']) || '');
        const delta = this.readTextContent(event.data['delta']) || '';
        this.patchStreamingReply(botMessageId, reply, delta);
        this.touchConversation(activeConversationId, new Date().toISOString());
        this._runtimeStatus.next('Responding...');
        return;
      }
      case 'reply_replace': {
        if (telemetry && telemetry.firstReplyAtMs === undefined) {
          telemetry.firstReplyAtMs = performance.now();
          console.info('[chat.telemetry] stream.first_reply', {
            event: 'reply_replace',
            conversationId: telemetry.conversationId,
            dtMs: Math.round(telemetry.firstReplyAtMs - telemetry.startedAtMs),
          });
        }
        const reply = this.stripCreatedFilesBlock(this.readTextContent(event.data['reply']) || '');
        this.updateMessage(botMessageId, {
          text: reply,
          isThinking: false,
          isError: false,
          errorData: undefined,
        });
        this.touchConversation(activeConversationId, new Date().toISOString());
        this._runtimeStatus.next('Responding...');
        return;
      }
      case 'reply': {
        if (telemetry && telemetry.firstReplyAtMs === undefined) {
          telemetry.firstReplyAtMs = performance.now();
          console.info('[chat.telemetry] stream.first_reply', {
            event: 'reply',
            conversationId: telemetry.conversationId,
            dtMs: Math.round(telemetry.firstReplyAtMs - telemetry.startedAtMs),
          });
        }
        const reply = this.stripCreatedFilesBlock(this.readTextContent(event.data['reply']) || '');
        this.updateMessage(botMessageId, {
          text: reply,
          isThinking: false,
          isError: false,
          errorData: undefined,
        });
        this.touchConversation(activeConversationId, new Date().toISOString());
        this._runtimeStatus.next('Responding...');
        return;
      }
      case 'tool_call': {
        const tool = this.upsertToolCall(botMessageId, {
          id: this.readString(event.data['id']) || uuidv4(),
          name: this.readString(event.data['name']) || 'Tool',
          input: event.data['input'],
          status: this.readToolStatus(event.data['status'], 'running'),
        });
        this._runtimeStatus.next(this.runtimeStatusForTool(tool));
        return;
      }
      case 'tool_call_update': {
        const toolCallId = this.readString(event.data['id']);
        if (!toolCallId) {
          return;
        }
        const tool = this.upsertToolCall(botMessageId, {
          id: toolCallId,
          name: this.readString(event.data['name']) || 'Tool',
          result: event.data['output'],
          status: this.readToolStatus(event.data['status'], 'running'),
        });
        this._runtimeStatus.next(this.runtimeStatusForTool(tool));
        return;
      }
      case 'subagent_spawned': {
        const updated = this.upsertLiveSubagentEvent(event.data, 'running');
        this._runtimeStatus.next(
          this.subagentDisplayLineFromEventData(event.data) ||
            this.subagentLockStatusText(updated)
        );
        return;
      }
      case 'subagent_completed': {
        const updated = this.upsertLiveSubagentEvent(event.data, 'completed');
        if (this.hasActiveSubagentEvents(updated)) {
          this._runtimeStatus.next(this.subagentLockStatusText(updated));
        } else {
          this._runtimeStatus.next('Merging subagent result...');
        }
        return;
      }
      case 'created_files': {
        const createdFiles = this.normalizeCreatedFiles(event.data['files']);
        if (!createdFiles.length) {
          return;
        }
        this.updateMessage(botMessageId, {
          createdFiles: this.mergeCreatedFiles(
            this.findMessage(botMessageId)?.createdFiles,
            createdFiles,
          ),
        });
        return;
      }
      case 'orchestrator_agent_dispatch':
      case 'orchestrator_agent_dispatch_update': {
        this.upsertAgentDispatch(botMessageId, event.data);
        this.upsertLiveAgentDispatch(event.data);
        this.updateActiveTurnId(event.data);
        return;
      }
      case 'error': {
        if (telemetry) {
          const now = performance.now();
          console.info('[chat.telemetry] send.end', {
            ok: false,
            conversationId: telemetry.conversationId,
            totalMs: Math.round(now - telemetry.startedAtMs),
            firstEventMs:
              telemetry.firstEventAtMs !== undefined
                ? Math.round(telemetry.firstEventAtMs - telemetry.startedAtMs)
                : null,
            firstReplyMs:
              telemetry.firstReplyAtMs !== undefined
                ? Math.round(telemetry.firstReplyAtMs - telemetry.startedAtMs)
                : null,
          });
          this.streamTelemetryByBotId.delete(botMessageId);
        }
        this.streamTerminationSeen = true;
        this.stopUnexpectedStreamRecovery();
        const detail = this.readString(event.data['detail']) || 'Chat request failed.';
        const chatError = classifyGatewayError(detail);
        const reply = this.readTextContent(event.data['reply']);
        if (reply) {
          this.updateMessage(botMessageId, {
            text: reply,
            isThinking: false,
            isFinal: true,
          });
        }
        if (this.messageHasText(botMessageId)) {
          this.updateMessage(botMessageId, {
            isThinking: false,
            isFinal: true,
          });
        } else {
          this.updateMessage(botMessageId, {
            text: '',
            isThinking: false,
            isFinal: true,
            isError: true,
            errorData: chatError,
          });
        }
        this._isLoading.next(false);
        this._activeTurnId.next(null);
        this._subagentEvents.next([]);
        this._liveAgentDispatches.next([]);
        this._runtimeStatus.next(this.runtimeStatusFromError(chatError, 'Error'));
        return;
      }
      case 'done': {
        if (telemetry) {
          const now = performance.now();
          console.info('[chat.telemetry] send.end', {
            ok: !!this.readBoolean(event.data['ok']),
            conversationId: telemetry.conversationId,
            totalMs: Math.round(now - telemetry.startedAtMs),
            firstEventMs:
              telemetry.firstEventAtMs !== undefined
                ? Math.round(telemetry.firstEventAtMs - telemetry.startedAtMs)
                : null,
            firstReplyMs:
              telemetry.firstReplyAtMs !== undefined
                ? Math.round(telemetry.firstReplyAtMs - telemetry.startedAtMs)
                : null,
          });
          this.streamTelemetryByBotId.delete(botMessageId);
        }
        this.streamTerminationSeen = true;
        this.stopUnexpectedStreamRecovery();
        this._isLoading.next(false);
        this._activeTurnId.next(null);
        this.updateMessage(botMessageId, { isThinking: false, isFinal: true });
        this._subagentEvents.next([]);
        this._liveAgentDispatches.next([]);
        if (this.readBoolean(event.data['ok'])) {
          this._runtimeStatus.next('Ready');
        } else {
          this._runtimeStatus.next('Error');
        }
        if (!this.messageHasText(botMessageId)) {
          window.setTimeout(() => {
            if (
              this._currentConversationId.value === activeConversationId &&
              !this._isLoading.value
            ) {
              this.loadHistory(activeConversationId, false);
            }
          }, 250);
        }
        return;
      }
    }
  }

  private resolveConversationIdForEvent(
    fallbackConversationId: string,
    data: Record<string, unknown>,
  ): string {
    const sessionKey = this.readString(data['session_key']);
    if (sessionKey) {
      return this.reconcileConversationSessionKey(
        fallbackConversationId,
        sessionKey,
      );
    }

    return this._currentConversationId.value || fallbackConversationId;
  }

  private handleStreamFailure(error: unknown, botMessageId: string): void {
    this.streamTerminationSeen = true;
    this.stopUnexpectedStreamRecovery();
    this.currentQuerySubscription = null;
    const chatError = classifyGatewayError(error);
    this._isLoading.next(false);
    this._activeTurnId.next(null);
    this._subagentEvents.next([]);
    this._liveAgentDispatches.next([]);
    this._runtimeStatus.next(this.runtimeStatusFromError(chatError, 'Error'));
    if (this.messageHasText(botMessageId)) {
      this.updateMessage(botMessageId, {
        isThinking: false,
        isFinal: true,
      });
      return;
    }
    this.updateMessage(botMessageId, {
      text: '',
      isThinking: false,
      isFinal: true,
      isError: true,
      errorData: chatError,
    });
  }

  private ensureConversationForSend(prompt: string): Conversation {
    const currentId = this._currentConversationId.value;
    const existing = currentId
      ? this._conversations.value.find((conversation) => conversation.id === currentId) || null
      : null;

    if (existing) {
      const title =
        !existing.title || existing.title === this.defaultConversationTitle
          ? this.buildConversationTitle(prompt)
          : existing.title;
      const updated = {
        ...existing,
        title,
        updated_at: new Date().toISOString(),
        has_messages: true,
      };
      this._conversations.next(this.upsertConversation(updated));
      return updated;
    }

    const now = new Date().toISOString();
    const conversation: Conversation = {
      id: `chat-${uuidv4().replace(/-/g, '').slice(0, 12)}`,
      title: this.buildConversationTitle(prompt),
      created_at: now,
      updated_at: now,
      has_messages: true,
    };

    this._conversations.next(this.upsertConversation(conversation));
    this._currentConversationId.next(conversation.id);
    this.persistCurrentConversationId(conversation.id);
    return conversation;
  }

  private reconcileConversationSessionKey(
    previousConversationId: string,
    nextConversationId: string,
  ): string {
    const previousId = previousConversationId.trim();
    const nextId = nextConversationId.trim();
    if (!nextId) {
      return this._currentConversationId.value || previousId;
    }
    if (!this.isChatConversationSessionKey(nextId)) {
      return previousId || this._currentConversationId.value || nextId;
    }

    const conversations = this._conversations.value;
    const previous = conversations.find((conversation) => conversation.id === previousId) || null;
    const existing = conversations.find((conversation) => conversation.id === nextId) || null;
    const now = new Date().toISOString();

    let merged: Conversation;
    if (previous && existing) {
      merged = {
        ...existing,
        title: this.preferredConversationTitle(previous, existing),
        created_at: previous.created_at || existing.created_at || now,
        updated_at: this.latestConversationTimestamp(previous, existing, now),
      };
    } else if (previous) {
      merged = {
        ...previous,
        id: nextId,
        updated_at: this.latestConversationTimestamp(previous, null, now),
      };
    } else if (existing) {
      merged = existing;
    } else {
      merged = {
        id: nextId,
        title: this.defaultConversationTitle,
        created_at: now,
        updated_at: now,
      };
    }

    const nextConversations = this.sortConversations([
      merged,
      ...conversations.filter(
        (conversation) =>
          conversation.id !== previousId && conversation.id !== nextId
      ),
    ]);
    this.migrateStoredMessages(previousId, nextId);
    this._conversations.next(nextConversations);
    this._currentConversationId.next(nextId);
    this.persistCurrentConversationId(nextId);
    return nextId;
  }

  private isChatConversationSessionKey(sessionKey: string): boolean {
    const value = sessionKey.trim();
    if (!value) {
      return false;
    }
    if (!value.startsWith('agent:')) {
      return true;
    }

    const parts = value.split(':', 3);
    if (parts.length < 3) {
      return false;
    }

    const agentId = (parts[1] || '').trim();
    if (!agentId) {
      return false;
    }

    return (
      agentId === 'chat-agent' ||
      agentId === 'chat-orchestrator' ||
      agentId === 'main'
    );
  }

  private upsertConversation(conversation: Conversation): Conversation[] {
    const current = this._conversations.value.filter(
      (item) => item.id !== conversation.id
    );
    return this.sortConversations([conversation, ...current]);
  }

  private touchConversation(conversationId: string, updatedAt: string): void {
    const conversations = this._conversations.value;
    const target = conversations.find((conversation) => conversation.id === conversationId);
    if (!target) {
      return;
    }

    this._conversations.next(this.upsertConversation({
      ...target,
      updated_at: updatedAt,
    }));
  }

  private preferredConversationTitle(
    left: Conversation | null,
    right: Conversation | null,
  ): string {
    const leftTitle = left?.title?.trim();
    const rightTitle = right?.title?.trim();

    if (rightTitle && rightTitle !== this.defaultConversationTitle) {
      return rightTitle;
    }
    if (leftTitle && leftTitle !== this.defaultConversationTitle) {
      return leftTitle;
    }
    return rightTitle || leftTitle || this.defaultConversationTitle;
  }

  private latestConversationTimestamp(
    left: Conversation | null,
    right: Conversation | null,
    fallback: string,
  ): string {
    const candidates = [
      left?.updated_at,
      right?.updated_at,
      left?.created_at,
      right?.created_at,
      fallback,
    ]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map((value) => ({ raw: value, time: new Date(value).getTime() }))
      .filter((entry) => Number.isFinite(entry.time))
      .sort((a, b) => b.time - a.time);

    return candidates[0]?.raw || fallback;
  }

  private restartHistoryPolling(): void {
    if (this._isLoading.value) {
      this.stopHistoryPolling();
      return;
    }

    const conversationId = this._currentConversationId.value;
    const botMessageId = this.getRecoverableBotMessageId();
    if (!conversationId || !botMessageId) {
      this.stopHistoryPolling();
      return;
    }

    if (
      this.currentSessionSubscription &&
      this.currentSessionStreamConversationId === conversationId &&
      this.currentSessionStreamBotMessageId === botMessageId
    ) {
      return;
    }

    this.stopHistoryPolling();
    this._runtimeStatus.next('Synchronizing...');
    this.currentSessionStreamConversationId = conversationId;
    this.currentSessionStreamBotMessageId = botMessageId;
    this.currentSessionSubscription = this.browserTransport
      .streamSse<ChatStreamEvent>(`${this.basePath}/stream`, {
        query: { session_key: conversationId },
        mapEvent: (event) => this.mapStreamEvent(event),
      })
      .subscribe({
        next: (event) => this.handleStreamEvent(event, botMessageId, conversationId),
        error: (error: unknown) => {
          console.error('Failed to resume chat stream', error);
          this.stopHistoryPolling();
        },
        complete: () => {
          this.stopHistoryPolling();
        },
      });
  }

  private resumeActiveRunStream(conversationId: string): void {
    const botMessageId = this.ensureRecoverableBotMessage(conversationId);
    if (
      this.currentSessionSubscription &&
      this.currentSessionStreamConversationId === conversationId &&
      this.currentSessionStreamBotMessageId === botMessageId
    ) {
      return;
    }

    this.stopHistoryPolling();
    this._isLoading.next(true);
    this._runtimeStatus.next('Synchronizing...');
    this.currentSessionStreamConversationId = conversationId;
    this.currentSessionStreamBotMessageId = botMessageId;
    this.currentSessionSubscription = this.browserTransport
      .streamSse<ChatStreamEvent>(`${this.basePath}/stream`, {
        query: { session_key: conversationId },
        mapEvent: (event) => this.mapStreamEvent(event),
      })
      .subscribe({
        next: (event) => this.handleStreamEvent(event, botMessageId, conversationId),
        error: (error: unknown) => {
          console.error('Failed to resume active chat stream', error);
          this.stopHistoryPolling();
          if (this._currentConversationId.value === conversationId) {
            this.loadHistory(conversationId, false);
          }
        },
        complete: () => {
          this.stopHistoryPolling();
        },
      });
  }

  private ensureRecoverableBotMessage(conversationId: string): string {
    const existing = this.getRecoverableBotMessageId();
    if (existing) {
      return existing;
    }

    const botMessage: Message = {
      id: uuidv4(),
      text: '',
      sender: 'bot',
      timestamp: new Date(),
      isThinking: true,
      isFinal: false,
    };
    this.setMessages([...this._messages.value, botMessage], conversationId);
    return botMessage.id;
  }

  private stopHistoryPolling(): void {
    if (this.currentSessionSubscription) {
      this.currentSessionSubscription.unsubscribe();
      this.currentSessionSubscription = null;
    }
    this.currentSessionStreamConversationId = null;
    this.currentSessionStreamBotMessageId = null;
  }

  private getRecoverableBotMessageId(): string | null {
    for (const message of [...this._messages.value].reverse()) {
      if (message.sender !== 'bot') {
        continue;
      }
      if (message.isFinal) {
        continue;
      }
      if (!message.isThinking && message.isFinal !== false) {
        continue;
      }
      return message.id;
    }
    return null;
  }

  private stopCurrentQuery(): void {
    this.stopUnexpectedStreamRecovery();
    if (!this.currentQuerySubscription) {
      return;
    }

    this.currentQuerySubscription.unsubscribe();
    this.currentQuerySubscription = null;
  }

  private startUnexpectedStreamRecovery(
    conversationId: string,
    botMessageId: string,
    turnStartedAt: Date,
  ): void {
    this.stopUnexpectedStreamRecovery();
    const turnStartedAtMs = turnStartedAt.getTime();
    const recoveryStartedAtMs = Date.now();

    const poll = () => {
      if (!this._isLoading.value) {
        this.stopUnexpectedStreamRecovery();
        return;
      }

      if (this._currentConversationId.value !== conversationId) {
        this._isLoading.next(false);
        this._activeTurnId.next(null);
        this.stopUnexpectedStreamRecovery();
        return;
      }

      this.loadHistory(conversationId, false);

      if (this.hasRecoveredTurnReply(botMessageId, turnStartedAtMs)) {
        this._isLoading.next(false);
        this._activeTurnId.next(null);
        this._runtimeStatus.next('Ready');
        this.updateMessage(botMessageId, { isThinking: false });
        this.stopUnexpectedStreamRecovery();
        return;
      }

      if (Date.now() - recoveryStartedAtMs < this.streamRecoveryMaxMs) {
        return;
      }

      this._isLoading.next(false);
      this._activeTurnId.next(null);
      this._runtimeStatus.next('Timeout');
      if (this.messageHasText(botMessageId)) {
        this.updateMessage(botMessageId, { isThinking: false });
      } else {
        this.updateMessage(botMessageId, {
          text: '',
          isThinking: false,
          isError: true,
          errorData: classifyGatewayError('timeout'),
        });
      }
      this.stopUnexpectedStreamRecovery();
    };

    poll();
    if (!this._isLoading.value) {
      return;
    }
    this.streamRecoveryHandle = window.setInterval(
      poll,
      this.streamRecoveryPollMs,
    );
  }

  private hasRecoveredTurnReply(
    botMessageId: string,
    turnStartedAtMs: number,
  ): boolean {
    return this._messages.value.some((message) => {
      if (message.sender !== 'bot') {
        return false;
      }

      const timestampMs = message.timestamp.getTime();
      if (!Number.isFinite(timestampMs) || timestampMs < turnStartedAtMs) {
        return false;
      }

      if (message.id === botMessageId) {
        if (message.isThinking) {
          return false;
        }
        return message.isError || message.text.trim().length > 0;
      }

      if (message.isError) {
        return true;
      }

      return message.text.trim().length > 0;
    });
  }

  private stopUnexpectedStreamRecovery(): void {
    if (this.streamRecoveryHandle === null) {
      return;
    }

    window.clearInterval(this.streamRecoveryHandle);
    this.streamRecoveryHandle = null;
  }

  private mapStreamEvent(event: BrowserSseEvent<string>): ChatStreamEvent | null {
    if (
      event.event !== 'session' &&
      event.event !== 'thinking' &&
      event.event !== 'reply_delta' &&
      event.event !== 'reply_replace' &&
      event.event !== 'reply' &&
      event.event !== 'tool_call' &&
      event.event !== 'tool_call_update' &&
      event.event !== 'subagent_spawned' &&
      event.event !== 'subagent_completed' &&
      event.event !== 'created_files' &&
      event.event !== 'orchestrator_agent_dispatch' &&
      event.event !== 'orchestrator_agent_dispatch_update' &&
      event.event !== 'error' &&
      event.event !== 'done'
    ) {
      return null;
    }

    try {
      const data = event.data ? JSON.parse(event.data) : {};
      return {
        event: event.event,
        data: this.isPlainRecord(data) ? data : {},
      };
    } catch {
      return {
        event: event.event,
        data: {},
      };
    }
  }

  private normalizeHistoryMessages(messages: ChatHistoryMessage[]): Message[] {
    const normalized: Message[] = [];
    let pendingBotMessage: Message | null = null;

    for (const message of messages) {
      const candidate = this.normalizeHistoryMessage(message);
      if (!candidate) {
        continue;
      }

      if (candidate.sender === 'bot') {
        if (pendingBotMessage) {
          const intermediateMessages = [
            ...(pendingBotMessage.intermediateMessages || []),
          ];
          if (pendingBotMessage.text.trim().length > 0) {
            intermediateMessages.push(pendingBotMessage.text);
          }
          if (pendingBotMessage.toolCalls?.length) {
            const toolSummary = pendingBotMessage.toolCalls
              .map((toolCall) => `[Tool] ${toolCall.name}`)
              .join('\n');
            if (toolSummary.trim().length > 0) {
              intermediateMessages.push(toolSummary);
            }
          }
          candidate.intermediateMessages = [
            ...intermediateMessages,
            ...(candidate.intermediateMessages || []),
          ];
          candidate.toolCalls = this.mergeToolCalls(
            pendingBotMessage.toolCalls,
            candidate.toolCalls,
          );
          candidate.isTaskResponse =
            candidate.isTaskResponse || pendingBotMessage.isTaskResponse;
        }

        pendingBotMessage = candidate;
        continue;
      }

      if (pendingBotMessage) {
        normalized.push(pendingBotMessage);
        pendingBotMessage = null;
      }

      normalized.push(candidate);
    }

    if (pendingBotMessage) {
      normalized.push(pendingBotMessage);
    }

    return normalized;
  }

  private normalizeHistoryMessage(message: ChatHistoryMessage): Message | null {
    const role = (message.role || '').trim().toLowerCase();
    if (role !== 'user' && role !== 'assistant' && role !== 'agent' && role !== 'model') {
      return null;
    }

    const rawText = this.readTextContent(message.content) || '';
    const text =
      role === 'user'
        ? this.sanitizeGatewayPrefixedUserText(rawText)
          : this.stripCreatedFilesBlock(this.sanitizeGatewayTextArtifacts(rawText.trim()));

    if (!text || this.isGatewayArtifactText(text)) {
      return null;
    }

    if (text.includes(this.gatewayInternalContextBeginMarker)) {
      return null;
    }

    if (this.isGatewayInternalRuntimeText(text)) {
      return null;
    }

    if (role !== 'user' && this.isGatewaySystemEventText(text)) {
      return null;
    }

    const sender = role === 'user' ? 'user' : 'bot';
    const isFinal = sender === 'bot' ? message.is_final !== false : this.readBoolean(message.is_final);
    const createdFiles =
      sender === 'bot' ? this.extractCreatedFilesFromText(text) : undefined;

    return {
      id: message.id || uuidv4(),
      text,
      sender,
      timestamp: this.parseTimestamp(message.timestamp),
      turnId: this.readString(message.turn_id) || this.readString(message.turnId) || undefined,
      isFinal,
      hidden: sender === 'bot' && !isFinal && this.normalizeAssistantNoise(text).length === 0,
      createdFiles,
    };
  }

  private normalizeSubagentEvents(events: ChatHistorySubagentEvent[]): SubagentEvent[] {
    if (!Array.isArray(events)) {
      return [];
    }

    return events
      .filter((event): event is ChatHistorySubagentEvent => this.isPlainRecord(event))
      .map((event, index) => {
        const childSessionKey = this.readString(event.child_session_key) || '';
        const agentId = this.readString(event.agent_id) || this.agentIdFromSessionKey(childSessionKey);
        const agentName = this.readString(event.agent_name) || this.humanizeAgentId(agentId);
        const id = this.readString(event.id) || `${childSessionKey || 'subagent'}:${index}`;
        return {
          id,
          source: this.readString(event.source) || 'unknown',
          agentId: agentId || undefined,
          agentName: agentName || undefined,
          childSessionKey,
          childSessionId: this.readString(event.child_session_id) || undefined,
          announceType: this.readString(event.announce_type) || undefined,
          uiEvent: this.readString(event.ui_event) || undefined,
          phase: this.readString(event.phase) || undefined,
          displayLine: this.readString(event.display_line) || undefined,
          task: this.readString(event.task) || 'Subagent task',
          status: this.readString(event.status) || 'unknown',
          result: this.readString(event.result) || '',
          stats: this.readString(event.stats) || undefined,
          action: this.readString(event.action) || undefined,
          timestamp: this.parseTimestamp(this.readString(event.timestamp)),
        };
      })
      .sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
  }

  private normalizeHistoryAgentDispatchEvents(
    events: ChatHistoryAgentDispatchEvent[],
  ): AgentDispatchEvent[] {
    if (!Array.isArray(events)) {
      return [];
    }

    return events
      .filter((event): event is ChatHistoryAgentDispatchEvent => this.isPlainRecord(event))
      .map((event, index) => {
        const childSessionKey = this.readString(event.child_session_key) || undefined;
        const agentId =
          this.readString(event.agent_id) ||
          this.agentIdFromSessionKey(childSessionKey || '');
        const agentName =
          this.readString(event.agent_name) || this.humanizeAgentId(agentId || '');
        const phase = this.readString(event.phase) || 'started';
        const id =
          this.readString(event.id) ||
          `${agentId || childSessionKey || 'agent'}:${phase}:${index}`;
        return {
          id,
          source: this.readString(event.source) || 'orchestrator',
          agentId: agentId || undefined,
          agentName: agentName || undefined,
          phase,
          status: this.normalizeDispatchStatus(
            this.readString(event.status) || phase || 'unknown'
          ),
          displayLine: this.readString(event.display_line) || undefined,
          childSessionKey,
          turnId: this.readString(event.turn_id) || undefined,
          messageId: this.readString(event.message_id) || undefined,
          timestamp: this.parseTimestamp(this.readString(event.timestamp)),
        };
      })
      .sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
  }

  private upsertAgentDispatch(
    messageId: string,
    data: Record<string, unknown>,
  ): void {
    const event = this.buildAgentDispatchEvent(data, messageId);

    this.setMessages(
      this._messages.value.map((message) => {
        if (message.id !== messageId) {
          return message;
        }
        const merged = this.mergeMessageDispatches(message.agentDispatches, [event]);
        return {
          ...message,
          agentDispatches: merged,
        };
      })
    );
  }

  private upsertLiveAgentDispatch(data: Record<string, unknown>): void {
    const event = this.buildAgentDispatchEvent(data);
    const previous = this._liveAgentDispatches.value;
    const merged = new Map<string, AgentDispatchEvent>();

    for (const item of [...previous, event]) {
      const current = merged.get(item.id);
      if (!current) {
        merged.set(item.id, item);
        continue;
      }
      merged.set(item.id, {
        ...current,
        ...item,
        timestamp:
          item.timestamp.getTime() >= current.timestamp.getTime()
            ? item.timestamp
            : current.timestamp,
      });
    }

    this._liveAgentDispatches.next(
      Array.from(merged.values()).sort(
        (left, right) => left.timestamp.getTime() - right.timestamp.getTime(),
      )
    );
  }

  private updateActiveTurnId(data: Record<string, unknown>): void {
    const turnId = this.readString(data['turn_id']) || this.readString(data['turnId']) || undefined;
    if (turnId) {
      this._activeTurnId.next(turnId);
    }
  }

  private buildAgentDispatchEvent(
    data: Record<string, unknown>,
    messageId?: string,
  ): AgentDispatchEvent {
    const childSessionKey =
      this.readString(data['child_session_key']) ||
      this.readString(data['childSessionKey']) ||
      undefined;
    const agentId =
      this.readString(data['agent_id']) ||
      this.readString(data['agentId']) ||
      this.agentIdFromSessionKey(childSessionKey || '') ||
      undefined;
    const agentName =
      this.readString(data['agent_name']) ||
      this.readString(data['agentName']) ||
      this.humanizeAgentId(agentId || '') ||
      undefined;
    const phase = this.readString(data['phase']) || 'started';
    const status = this.normalizeDispatchStatus(
      this.readString(data['status']) || phase || 'unknown'
    );
    const id =
      this.readString(data['id']) ||
      `${agentId || childSessionKey || 'agent'}:${phase}`;

    return {
      id,
      source: this.readString(data['source']) || 'orchestrator',
      agentId,
      agentName,
      phase,
      status,
      displayLine:
        this.readString(data['display_line']) ||
        this.readString(data['displayLine']) ||
        undefined,
      childSessionKey,
      turnId: this.readString(data['turn_id']) || this.readString(data['turnId']) || undefined,
      messageId:
        this.readString(data['message_id']) ||
        this.readString(data['messageId']) ||
        messageId,
      timestamp: this.parseTimestamp(this.readString(data['timestamp'])),
    };
  }

  private attachDispatchEventsToMessages(
    messages: Message[],
    events: AgentDispatchEvent[],
  ): Message[] {
    if (messages.length === 0 || events.length === 0) {
      return messages;
    }

    const byId = new Map<string, AgentDispatchEvent[]>();
    const botMessages = messages.filter((message) => message.sender === 'bot');
    if (botMessages.length === 0) {
      return messages;
    }

    const assign = (message: Message, event: AgentDispatchEvent): void => {
      const current = byId.get(message.id) || [];
      current.push(event);
      byId.set(message.id, current);
    };

    const attachmentWindowMs = 15 * 60 * 1000;

    for (const event of events) {
      const turnId = event.turnId;
      if (turnId) {
        const turnMatch = messages.find(
          (message) => message.sender === 'bot' && message.turnId === turnId,
        );
        if (turnMatch) {
          assign(turnMatch, event);
          continue;
        }
      }

      const directMessageId = event.messageId;
      if (directMessageId) {
        const direct = messages.find(
          (message) => message.id === directMessageId && message.sender === 'bot',
        );
        if (direct) {
          assign(direct, event);
          continue;
        }
      }

      // Fallback: attach to the closest bot message within a narrow window.
      // This avoids gluing old runs onto the latest assistant reply when the
      // gateway history omits a reliable turnId.
      const eventTime = event.timestamp instanceof Date ? event.timestamp.getTime() : 0;
      if (eventTime > 0) {
        const nearest = botMessages
          .map((msg) => {
            const msgTime = msg.timestamp instanceof Date ? msg.timestamp.getTime() : 0;
            return {
              message: msg,
              distance: Number.isFinite(msgTime)
                ? Math.abs(msgTime - eventTime)
                : Number.POSITIVE_INFINITY,
            };
          })
          .filter((entry) => entry.distance <= attachmentWindowMs)
          .sort((left, right) => left.distance - right.distance)[0]?.message;
        if (nearest) {
          assign(nearest, event);
          continue;
        }
      }

      // Last resort: attach to the last bot message only if it still looks
      // like the same turn.
      const lastBot = botMessages[botMessages.length - 1];
      if (lastBot) {
        const lastBotTime = lastBot.timestamp instanceof Date ? lastBot.timestamp.getTime() : 0;
        if (
          eventTime > 0 &&
          Number.isFinite(lastBotTime) &&
          Math.abs(lastBotTime - eventTime) <= attachmentWindowMs
        ) {
          assign(lastBot, event);
        }
      }
    }

    return messages.map((message) => {
      const attached = byId.get(message.id);
      if (!attached || attached.length === 0) {
        return message;
      }
      return {
        ...message,
        agentDispatches: this.mergeMessageDispatches(
          message.agentDispatches,
          attached,
        ),
      };
    });
  }

  private mergeMessageDispatches(
    previous: AgentDispatchEvent[] | undefined,
    incoming: AgentDispatchEvent[],
  ): AgentDispatchEvent[] {
    const merged = [...(previous || []), ...incoming];
    const byId = new Map<string, AgentDispatchEvent>();

    for (const event of merged) {
      const current = byId.get(event.id);
      if (!current) {
        byId.set(event.id, event);
        continue;
      }
      byId.set(event.id, {
        ...current,
        ...event,
        timestamp:
          event.timestamp.getTime() >= current.timestamp.getTime()
            ? event.timestamp
            : current.timestamp,
      });
    }

    return Array.from(byId.values()).sort(
      (left, right) => left.timestamp.getTime() - right.timestamp.getTime(),
    );
  }

  private upsertLiveSubagentEvent(
    data: Record<string, unknown>,
    fallbackStatus: string,
  ): SubagentEvent[] {
    const childSessionKey =
      this.readString(data['child_session_key']) ||
      this.readString(data['childSessionKey']) ||
      '';
    const agentId =
      this.readString(data['agent_id']) ||
      this.readString(data['agentId']) ||
      this.agentIdFromSessionKey(childSessionKey) ||
      '';
    const agentName =
      this.readString(data['agent_name']) ||
      this.readString(data['agentName']) ||
      this.humanizeAgentId(agentId) ||
      '';
    const task = this.readString(data['task']) || 'Subagent task';
    const id =
      this.readString(data['id']) ||
      `${childSessionKey || 'subagent'}:${task}`.toLowerCase();
    const incomingStatus =
      this.readString(data['status']) ||
      this.readString(data['state']) ||
      fallbackStatus ||
      'unknown';
    const normalizedStatus = this.normalizeLiveSubagentStatus(incomingStatus, fallbackStatus);

    const nextEvent: SubagentEvent = {
      id,
      source: this.readString(data['source']) || 'subagent',
      agentId: agentId || undefined,
      agentName: agentName || undefined,
      childSessionKey,
      childSessionId:
        this.readString(data['child_session_id']) ||
        this.readString(data['childSessionId']) ||
        undefined,
      announceType:
        this.readString(data['announce_type']) ||
        this.readString(data['announceType']) ||
        undefined,
      uiEvent:
        this.readString(data['ui_event']) ||
        this.readString(data['uiEvent']) ||
        undefined,
      phase:
        this.readString(data['phase']) ||
        undefined,
      displayLine:
        this.readString(data['display_line']) ||
        this.readString(data['displayLine']) ||
        undefined,
      task,
      status: normalizedStatus,
      result: this.readString(data['result']) || '',
      stats: this.readString(data['stats']) || undefined,
      action: this.readString(data['action']) || undefined,
      timestamp: this.parseTimestamp(this.readString(data['timestamp'])),
    };

    const previous = this._subagentEvents.value;
    const targetIndex = previous.findIndex(
      (event) =>
        event.id === nextEvent.id ||
        (!!childSessionKey && event.childSessionKey === childSessionKey),
    );

    let merged: SubagentEvent[];
    if (targetIndex >= 0) {
      const current = previous[targetIndex];
      const updated: SubagentEvent = {
        ...current,
        ...nextEvent,
        result: nextEvent.result || current.result,
        task: nextEvent.task || current.task,
        timestamp:
          nextEvent.timestamp.getTime() >= current.timestamp.getTime()
            ? nextEvent.timestamp
            : current.timestamp,
      };
      merged = [
        ...previous.slice(0, targetIndex),
        updated,
        ...previous.slice(targetIndex + 1),
      ];
    } else {
      merged = [...previous, nextEvent];
    }

    merged.sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
    this._subagentEvents.next(merged);
    return merged;
  }

  private hasActiveSubagentEvents(events?: SubagentEvent[]): boolean {
    const source = events || this._subagentEvents.value;
    return source.some((event) => this.isSubagentEventActive(event));
  }

  private isSubagentEventActive(event: SubagentEvent): boolean {
    const status = (event.status || '').trim().toLowerCase();
    if (!status) {
      return true;
    }
    if (
      status.includes('error') ||
      status.includes('fail') ||
      status.includes('forbidden') ||
      status.includes('denied')
    ) {
      return false;
    }
    if (
      status.includes('complete') ||
      status.includes('done') ||
      status.includes('success') ||
      status.includes('finished')
    ) {
      return false;
    }
    return true;
  }

  private subagentLockStatusText(events?: SubagentEvent[]): string {
    const source = events || this._subagentEvents.value;
    const active = source.filter((event) => this.isSubagentEventActive(event));
    if (active.length === 0) {
      return 'Ready';
    }
    const current = active[active.length - 1];
    const label = this.subagentDisplayLineFromEvent(current);
    return label || 'Sous-agent en cours...';
  }

  private subagentDisplayLineFromEventData(data: Record<string, unknown>): string {
    const direct =
      this.readString(data['display_line']) ||
      this.readString(data['displayLine']);
    if (direct) {
      return this.cleanSubagentDisplayLine(direct);
    }
    const childSessionKey =
      this.readString(data['child_session_key']) ||
      this.readString(data['childSessionKey']) ||
      '';
    const agentId =
      this.readString(data['agent_id']) ||
      this.readString(data['agentId']) ||
      this.agentIdFromSessionKey(childSessionKey);
    const phase = this.readString(data['phase']) || 'started';
    return this.formatSubagentDisplayLine(agentId, phase);
  }

  private subagentDisplayLineFromEvent(event: SubagentEvent): string {
    if (event.displayLine) {
      return this.cleanSubagentDisplayLine(event.displayLine);
    }
    return this.formatSubagentDisplayLine(
      event.agentId || this.agentIdFromSessionKey(event.childSessionKey),
      event.phase || event.status || 'started'
    );
  }

  private formatSubagentDisplayLine(agentId: string, phase: string): string {
    const label = this.humanizeAgentId(agentId) || 'Subagent';
    const normalized = (phase || '').trim().toLowerCase();
    if (normalized.includes('fail') || normalized.includes('error')) {
      return `${label} en échec`;
    }
    if (normalized.includes('complete') || normalized.includes('done') || normalized.includes('success')) {
      return `${label} terminé`;
    }
    return `${label} en cours`;
  }

  private cleanSubagentDisplayLine(value: string): string {
    const text = (value || '').trim();
    if (!text) {
      return '';
    }
    const compact = text.replace(/^-+\s*/g, '').replace(/\s*-+$/g, '').trim();
    if (!compact) {
      return '';
    }
    const agentMatch = compact.match(/^agent\s+(.+?)\s+en\s+cours$/i);
    if (agentMatch?.[1]) {
      return `${agentMatch[1].trim()} en cours`;
    }
    return compact;
  }

  private humanizeAgentId(agentId: string): string {
    const value = (agentId || '').trim();
    if (!value) {
      return '';
    }
    return value
      .replace(/[_-]+/g, ' ')
      .split(' ')
      .filter((part) => part.length > 0)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  private agentIdFromSessionKey(sessionKey: string): string {
    const value = (sessionKey || '').trim();
    if (!value) {
      return '';
    }
    const match = value.match(/^agent:([^:]+):/);
    return match?.[1] || '';
  }

  private normalizeLiveSubagentStatus(status: string, fallback: string): string {
    const value = (status || fallback || 'unknown').trim().toLowerCase();
    if (!value) {
      return 'unknown';
    }
    if (
      value.includes('error') ||
      value.includes('fail') ||
      value.includes('forbidden') ||
      value.includes('denied')
    ) {
      return 'failed';
    }
    if (
      value.includes('complete') ||
      value.includes('done') ||
      value.includes('success') ||
      value.includes('finished')
    ) {
      return 'completed';
    }
    if (
      value.includes('running') ||
      value.includes('pending') ||
      value.includes('accepted') ||
      value.includes('queued') ||
      value.includes('in_progress')
    ) {
      return 'running';
    }
    return value;
  }

  private buildErrorMessage(error: unknown): Message {
    const chatError = typeof error === 'object' && error !== null && 'code' in (error as object)
      ? (error as ChatError)
      : classifyGatewayError(error);
    return {
      id: uuidv4(),
      text: '',
      sender: 'bot',
      timestamp: new Date(),
      isError: true,
      errorData: chatError,
    };
  }

  private runtimeStatusFromError(error: ChatError, fallback: string): string {
    switch (error.code) {
      case 'gateway_starting':
        return 'Gateway starting...';
      case 'connection':
        return 'Offline';
      case 'timeout':
        return 'Timeout';
      default:
        return fallback;
    }
  }

  private updateMessage(messageId: string, patch: Partial<Message>): void {
    this.setMessages(
      this._messages.value.map((message) =>
        message.id === messageId ? { ...message, ...patch } : message
      )
    );
  }

  private patchStreamingReply(
    messageId: string,
    fullReply: string | null,
    delta: string,
  ): void {
    this.setMessages(
      this._messages.value.map((message) => {
        if (message.id !== messageId) {
          return message;
        }

        const currentText = message.text || '';
        const shouldReplaceWithFullReply =
          fullReply !== null &&
          (
            currentText.length === 0 ||
            (fullReply.length >= currentText.length && fullReply.startsWith(currentText))
          );
        const nextText =
          shouldReplaceWithFullReply
            ? fullReply
            : `${currentText}${delta}`;

        return {
          ...message,
          text: nextText,
          isThinking: false,
          isError: false,
          errorData: undefined,
        };
      })
    );
  }

  private upsertToolCall(messageId: string, patch: ToolCall): ToolCall {
    let resolvedToolCall: ToolCall = patch;
    this.setMessages(
      this._messages.value.map((message) => {
        if (message.id !== messageId) {
          return message;
        }

        const current = message.toolCalls || [];
        const existing = current.find((tool) => tool.id === patch.id);
        const nextToolCalls = existing
          ? current.map((tool) =>
              tool.id === patch.id ? { ...tool, ...patch } : tool
            )
          : [...current, patch];
        resolvedToolCall =
          nextToolCalls.find((tool) => tool.id === patch.id) || patch;

        return {
          ...message,
          toolCalls: nextToolCalls,
        };
      })
    );
    return resolvedToolCall;
  }

  private setMessages(
    messages: Message[],
    conversationId: string | null = this._currentConversationId.value,
  ): void {
    this._messages.next(messages);
    if (conversationId) {
      this.writeStoredMessages(conversationId, messages);
    }
  }

  private messageHasText(messageId: string): boolean {
    return this._messages.value.some(
      (message) => message.id === messageId && message.text.trim().length > 0
    );
  }

  private readStoredMessages(conversationId: string): Message[] {
    const key = this.storageKey(`messages:${conversationId}`);
    if (!key) {
      return [];
    }

    const raw = localStorage.getItem(key);
    if (!raw) {
      return [];
    }

    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return [];
      }
      return parsed
        .filter((item): item is Record<string, unknown> => this.isPlainRecord(item))
        .map((item) => {
          const sender = (item['sender'] === 'user' ? 'user' : 'bot') as 'user' | 'bot';
          const rawText = this.readTextContent(item['text']) || '';
          const text =
            sender === 'user'
              ? this.sanitizeGatewayPrefixedUserText(rawText)
              : rawText.trim();

          return {
            id: this.readString(item['id']) || uuidv4(),
            text:
              this.isGatewayInternalRuntimeText(text) ||
              (sender === 'bot' && this.isGatewaySystemEventText(text))
                ? ''
                : text,
            sender,
            timestamp: this.parseTimestamp(this.readString(item['timestamp'])),
            turnId: this.readString(item['turnId']) || this.readString(item['turn_id']) || undefined,
            isThinking: item['isThinking'] === true,
            isFinal:
              item['isFinal'] === true ? true : item['isFinal'] === false ? false : undefined,
            toolCalls: this.normalizeStoredToolCalls(item['toolCalls']),
            isTaskResponse: item['isTaskResponse'] === true,
            intermediateMessages: Array.isArray(item['intermediateMessages'])
              ? item['intermediateMessages']
                  .map((entry) => this.readString(entry))
                  .filter((entry): entry is string => !!entry)
              : undefined,
            hidden: item['hidden'] === true,
            isError: item['isError'] === true,
            errorData: this.normalizeStoredChatError(item['errorData']),
            agentDispatches: this.normalizeStoredAgentDispatches(item['agentDispatches']),
            createdFiles: this.normalizeStoredCreatedFiles(item['createdFiles']),
          };
        })
        .filter(
          (message) =>
            message.text.trim().length > 0 ||
            message.isError ||
            (message.toolCalls || []).length > 0 ||
            (message.agentDispatches || []).length > 0 ||
            (message.createdFiles || []).length > 0
        );
    } catch {
      return [];
    }
  }

  private isGatewaySystemEventText(text: string): boolean {
    const value = text.trim();
    if (!value) {
      return false;
    }
    return this.gatewaySystemPrefixLineRe.test(value);
  }

  private isGatewayArtifactText(text: string): boolean {
    const value = this.normalizeAssistantNoise(text);
    if (!value) {
      return true;
    }
    return value === 'NO_REPLY' || value === '<<>>';
  }

  private isGatewayInternalRuntimeText(text: string): boolean {
    const value = text.trim();
    if (!value) {
      return false;
    }
    if (!value.includes(this.gatewayInternalContextMarker)) {
      return false;
    }
    return (
      value.includes(this.gatewayInternalTaskEventMarker) ||
      value.includes(this.gatewayInternalResultBeginMarker)
    );
  }

  private sanitizeGatewayPrefixedUserText(text: string): string {
    let value = text.trim();
    if (!value) {
      return '';
    }

    if (value.includes(this.gatewayInternalContextBeginMarker)) {
      return '';
    }

    const internalMarkerIndex = value.indexOf(this.gatewayInternalContextMarker);
    if (internalMarkerIndex >= 0) {
      value = value.slice(0, internalMarkerIndex).trim();
      if (!value) {
        return '';
      }
    }

    const lines = value.split(/\r?\n/);
    let index = 0;
    let strippedAny = false;

    while (index < lines.length) {
      const line = lines[index] || '';
      if (this.gatewaySystemPrefixLineRe.test(line)) {
        strippedAny = true;
        index += 1;
        continue;
      }
      if (strippedAny && line.trim().length === 0) {
        index += 1;
        continue;
      }
      break;
    }

    if (!strippedAny) {
      return value;
    }

    const remainder = lines.slice(index).join('\n').trim();
    if (!remainder) {
      return '';
    }

    return remainder.replace(this.gatewaySystemTimestampPrefixRe, '').trim();
  }

  private writeStoredMessages(conversationId: string, messages: Message[]): void {
    const key = this.storageKey(`messages:${conversationId}`);
    if (!key) {
      return;
    }

    localStorage.setItem(
      key,
        JSON.stringify(
          messages.map((message) => ({
          id: message.id,
          text: message.text,
          sender: message.sender,
          timestamp: message.timestamp.toISOString(),
          turnId: message.turnId || null,
          isThinking: message.isThinking || false,
          isFinal:
            message.isFinal === true ? true : message.isFinal === false ? false : null,
          toolCalls: message.toolCalls || [],
          isTaskResponse: message.isTaskResponse || false,
          intermediateMessages: message.intermediateMessages || [],
          hidden: message.hidden || false,
          isError: message.isError || false,
          errorData: message.errorData || null,
          agentDispatches: message.agentDispatches || [],
          createdFiles: message.createdFiles || [],
        }))
      )
    );
  }

  private deleteStoredMessages(conversationId: string): void {
    const key = this.storageKey(`messages:${conversationId}`);
    if (!key) {
      return;
    }

    localStorage.removeItem(key);
  }

  private migrateStoredMessages(previousConversationId: string, nextConversationId: string): void {
    const previousId = previousConversationId.trim();
    const nextId = nextConversationId.trim();
    if (!previousId || !nextId || previousId === nextId) {
      return;
    }

    const previousMessages = this.readStoredMessages(previousId);
    const nextMessages = this.readStoredMessages(nextId);
    const mergedMessages = previousMessages.length > 0 ? previousMessages : nextMessages;
    if (mergedMessages.length > 0) {
      this.writeStoredMessages(nextId, mergedMessages);
    }
    this.deleteStoredMessages(previousId);
  }

  private readStoredCurrentConversationId(): string | null {
    const key = this.storageKey('current');
    return key ? localStorage.getItem(key) : null;
  }

  private persistCurrentConversationId(conversationId: string): void {
    const key = this.storageKey('current');
    if (!key) {
      return;
    }
    localStorage.setItem(key, conversationId);
  }

  private storageKey(suffix: string): string | null {
    const user = this.authService.currentUserValue;
    if (!user) {
      return null;
    }

    return `${this.conversationStoragePrefix}:${user.id}:${suffix}`;
  }

  private sortConversations(conversations: Conversation[]): Conversation[] {
    return [...conversations].sort((left, right) => {
      const leftTime = new Date(left.updated_at || left.created_at || 0).getTime();
      const rightTime = new Date(right.updated_at || right.created_at || 0).getTime();
      return rightTime - leftTime;
    });
  }

  private buildConversationTitle(prompt: string): string {
    const normalized = prompt.replace(/\s+/g, ' ').trim();
    if (!normalized) {
      return this.defaultConversationTitle;
    }

    if (normalized.length <= 48) {
      return normalized;
    }

    return `${normalized.slice(0, 48).trimEnd()}...`;
  }

  private parseTimestamp(value: string | null | undefined): Date {
    if (!value) {
      return new Date();
    }

    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }

  private lastMessageTimestamp(messages: Message[]): string | null {
    const lastMessage = messages[messages.length - 1];
    return lastMessage ? lastMessage.timestamp.toISOString() : null;
  }

  private messagesSignature(messages: Message[]): string {
    return JSON.stringify(
      messages.map((message) => ({
        id: message.id,
        text: message.text,
        sender: message.sender,
        timestamp: message.timestamp.toISOString(),
        turnId: message.turnId || null,
        toolCalls: (message.toolCalls || []).map((tool) => ({
          id: tool.id,
          name: tool.name,
          status: tool.status,
          input: tool.input ?? null,
          result: tool.result ?? null,
        })),
        intermediateMessages: message.intermediateMessages || [],
        isThinking: message.isThinking || false,
        isError: message.isError || false,
        agentDispatches: (message.agentDispatches || []).map((dispatch) => ({
          id: dispatch.id,
          agentId: dispatch.agentId || null,
          phase: dispatch.phase,
          status: dispatch.status,
          timestamp: dispatch.timestamp.toISOString(),
        })),
        createdFiles: (message.createdFiles || []).map((file) => ({
          name: file.name,
          path: file.path,
        })),
      }))
  );
  }

  private messageSignature(message: Message): string {
    return this.messagesSignature([message]);
  }

  private mergeHistoryWithCurrentMessages(current: Message[], incoming: Message[]): Message[] {
    if (current.length === 0 || incoming.length === 0) {
      return incoming;
    }

    const usedCurrentIndexes = new Set<number>();
    return incoming.map((incomingMessage, incomingIndex) => {
      const currentIndex = this.findStableCurrentMessageIndex(
        current,
        incomingMessage,
        incomingIndex,
        usedCurrentIndexes,
      );

      if (currentIndex < 0) {
        return incomingMessage;
      }

      usedCurrentIndexes.add(currentIndex);
      return this.mergeMessagePreservingIdentity(current[currentIndex], incomingMessage);
    });
  }

  private findStableCurrentMessageIndex(
    current: Message[],
    incomingMessage: Message,
    incomingIndex: number,
    usedCurrentIndexes: Set<number>,
  ): number {
    const exactIdIndex = current.findIndex(
      (message, index) => !usedCurrentIndexes.has(index) && message.id === incomingMessage.id,
    );
    if (exactIdIndex >= 0) {
      return exactIdIndex;
    }

    if (incomingMessage.turnId) {
      const turnIndex = current.findIndex(
        (message, index) =>
          !usedCurrentIndexes.has(index) &&
          message.sender === incomingMessage.sender &&
          message.turnId === incomingMessage.turnId,
      );
      if (turnIndex >= 0) {
        return turnIndex;
      }
    }

    const incomingTextKey = this.messageTextIdentityKey(incomingMessage);
    if (!incomingTextKey) {
      return -1;
    }

    const candidates = current
      .map((message, index) => ({ message, index }))
      .filter(({ message, index }) => {
        if (usedCurrentIndexes.has(index) || message.sender !== incomingMessage.sender) {
          return false;
        }
        return this.messageTextIdentityKey(message) === incomingTextKey;
      })
      .sort((left, right) =>
        Math.abs(left.index - incomingIndex) - Math.abs(right.index - incomingIndex)
      );

    return candidates[0]?.index ?? -1;
  }

  private mergeMessagePreservingIdentity(current: Message, incoming: Message): Message {
    const merged: Message = {
      ...current,
      ...incoming,
      id: current.id,
      timestamp: incoming.timestamp || current.timestamp,
      toolCalls: this.mergeToolCalls(current.toolCalls, incoming.toolCalls),
      intermediateMessages:
        incoming.intermediateMessages !== undefined
          ? incoming.intermediateMessages
          : current.intermediateMessages,
      agentDispatches: this.mergeMessageDispatches(
        current.agentDispatches,
        incoming.agentDispatches || [],
      ),
      createdFiles:
        incoming.createdFiles !== undefined ? incoming.createdFiles : current.createdFiles,
    };

    return this.messageSignature(merged) === this.messageSignature(current) ? current : merged;
  }

  private messageTextIdentityKey(message: Message): string {
    const text = (message.text || '').replace(/\s+/g, ' ').trim();
    return text ? `${message.sender}:${text}` : '';
  }

  private findMessage(messageId: string): Message | null {
    return this._messages.value.find((message) => message.id === messageId) || null;
  }

  private normalizeCreatedFiles(value: unknown): CreatedFile[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .filter((item): item is Record<string, unknown> => this.isPlainRecord(item))
      .map((item) => {
        const path = this.readString(item['path']) || '';
        const name = this.readString(item['name']) || path.split('/').pop() || '';
        if (!path) {
          return null;
        }
        return {
          name,
          path,
        };
      })
      .filter((item): item is CreatedFile => item !== null);
  }

  private normalizeStoredCreatedFiles(value: unknown): CreatedFile[] | undefined {
    const files = this.normalizeCreatedFiles(value);
    return files.length ? files : undefined;
  }

  private stripCreatedFilesBlock(text: string): string {
    const value = text || '';
    const begin = value.indexOf(this.createdFilesBeginMarker);
    const end = value.indexOf(this.createdFilesEndMarker);
    if (begin < 0 || end <= begin) {
      return value;
    }
    const after = end + this.createdFilesEndMarker.length;
    const stripped = `${value.slice(0, begin)}${value.slice(after)}`.trim();
    return stripped;
  }

  private extractCreatedFilesFromText(text: string): CreatedFile[] | undefined {
    const value = (text || '').trim();
    if (!value) {
      return undefined;
    }

    const begin = value.indexOf(this.createdFilesBeginMarker);
    const end = value.indexOf(this.createdFilesEndMarker);
    if (begin < 0 || end <= begin) {
      return undefined;
    }

    const block = value.slice(begin + this.createdFilesBeginMarker.length, end);
    const files: CreatedFile[] = [];
    const seen = new Set<string>();
    for (const line of block.split(/\r?\n/)) {
      const candidate = line.trim().replace(/^-+\s*/, '');
      if (!candidate) {
        continue;
      }
      const path = candidate;
      if (!path.startsWith('/')) {
        continue;
      }
      if (seen.has(path)) {
        continue;
      }
      seen.add(path);
      files.push({
        name: path.split('/').pop() || path,
        path,
      });
    }
    return files.length ? files : undefined;
  }

  private mergeCreatedFiles(
    previous: CreatedFile[] | undefined,
    incoming: CreatedFile[],
  ): CreatedFile[] {
    const merged = new Map<string, CreatedFile>();
    for (const file of [...(previous || []), ...incoming]) {
      const key = (file.path || '').trim();
      if (!key) {
        continue;
      }
      merged.set(key, {
        name: file.name || key.split('/').pop() || key,
        path: key,
      });
    }
    return Array.from(merged.values());
  }

  private isLatestHistoryLoad(loadToken: number, conversationId: string): boolean {
    return (
      loadToken === this.historyLoadToken &&
      this._currentConversationId.value === conversationId
    );
  }

  private isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
  }

  private readTextContent(value: unknown): string | null {
    const text = this.extractTextContent(value);
    return text && text.trim().length > 0 ? text : null;
  }

  private sanitizeGatewayTextArtifacts(value: string): string {
    let text = value || '';
    if (text.includes(this.gatewayObjectSentinel)) {
      text = text.split(this.gatewayObjectSentinel).join('');
    }
    for (const pattern of this.gatewayReplyNoisePatterns) {
      text = text.replace(pattern, '');
    }
    // Preserve markdown structure: collapse repeated spaces, but keep line breaks intact.
    return text
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private normalizeAssistantNoise(text: string): string {
    return this.sanitizeGatewayTextArtifacts(text).trim();
  }

  private extractTextContent(value: unknown): string {
    if (typeof value === 'string') {
      return this.sanitizeGatewayTextArtifacts(value);
    }

    if (Array.isArray(value)) {
      return value
        .map((item) => this.extractTextContent(item))
        .filter((item) => item.trim().length > 0)
        .join('');
    }

    if (!this.isPlainRecord(value)) {
      return '';
    }

    const directText = value['text'];
    if (typeof directText === 'string') {
      return this.sanitizeGatewayTextArtifacts(directText);
    }
    if (this.isPlainRecord(directText)) {
      const nestedText =
        this.readString(directText['value']) ||
        this.readString(directText['text']) ||
        this.readString(directText['content']);
      if (nestedText) {
        return nestedText;
      }
    }

    const content = value['content'];
    if (content !== undefined) {
      const nestedContent = this.extractTextContent(content);
      if (nestedContent.trim().length > 0) {
        return nestedContent;
      }
    }

    const parts = value['parts'];
    if (parts !== undefined) {
      const nestedParts = this.extractTextContent(parts);
      if (nestedParts.trim().length > 0) {
        return nestedParts;
      }
    }

    const output = value['output'];
    if (output !== undefined) {
      const nestedOutput = this.extractTextContent(output);
      if (nestedOutput.trim().length > 0) {
        return nestedOutput;
      }
    }

    const valueField =
      this.readString(value['value']) ||
      this.readString(value['message']) ||
      this.readString(value['delta']) ||
      this.readString(value['reply']);
    if (valueField) {
      return this.sanitizeGatewayTextArtifacts(valueField);
    }

    return '';
  }

  private normalizeStoredToolCalls(value: unknown): ToolCall[] | undefined {
    if (!Array.isArray(value)) {
      return undefined;
    }

    const calls = value
      .filter((item): item is Record<string, unknown> => this.isPlainRecord(item))
      .map((item) => ({
        id: this.readString(item['id']) || uuidv4(),
        name: this.readString(item['name']) || 'Tool',
        input: item['input'],
        result: item['result'],
        status: this.readToolStatus(item['status'], 'completed'),
      }));

    return calls.length > 0 ? calls : undefined;
  }

  private normalizeStoredChatError(value: unknown): ChatError | undefined {
    if (!this.isPlainRecord(value)) {
      return undefined;
    }

    const code = this.readString(value['code']);
    const title = this.readString(value['title']);
    const message = this.readString(value['message']);
    if (!code || !title || !message) {
      return undefined;
    }

    return {
      code: code as ChatError['code'],
      title,
      message,
      technical: this.readString(value['technical']) || undefined,
    };
  }

  private normalizeStoredAgentDispatches(
    value: unknown,
  ): AgentDispatchEvent[] | undefined {
    if (!Array.isArray(value)) {
      return undefined;
    }

    const events = value
      .filter((item): item is Record<string, unknown> => this.isPlainRecord(item))
      .map((item, index) => {
        const childSessionKey = this.readString(item['childSessionKey']) || undefined;
        const agentId =
          this.readString(item['agentId']) ||
          this.agentIdFromSessionKey(childSessionKey || '') ||
          undefined;
        const phase = this.readString(item['phase']) || 'started';
        return {
          id:
            this.readString(item['id']) ||
            `${agentId || childSessionKey || 'agent'}:${phase}:${index}`,
          source: this.readString(item['source']) || 'orchestrator',
          agentId,
          agentName:
            this.readString(item['agentName']) ||
            this.humanizeAgentId(agentId || '') ||
            undefined,
          phase,
          status: this.normalizeDispatchStatus(
            this.readString(item['status']) || phase || 'unknown'
          ),
          displayLine: this.readString(item['displayLine']) || undefined,
          childSessionKey,
          turnId: this.readString(item['turnId']) || undefined,
          messageId: this.readString(item['messageId']) || undefined,
          timestamp: this.parseTimestamp(this.readString(item['timestamp'])),
        };
      });

    return events.length > 0 ? events : undefined;
  }

  private mergeToolCalls(
    previous?: ToolCall[],
    current?: ToolCall[],
  ): ToolCall[] | undefined {
    const merged = [...(previous || []), ...(current || [])];
    if (merged.length === 0) {
      return undefined;
    }

    const byId = new Map<string, ToolCall>();
    for (const toolCall of merged) {
      byId.set(toolCall.id, toolCall);
    }

    return Array.from(byId.values());
  }

  private readBoolean(value: unknown): boolean {
    return value === true;
  }

  private readToolStatus(
    value: unknown,
    fallback: ToolCall['status'],
  ): ToolCall['status'] {
    const status = this.readString(value);
    if (
      status === 'pending' ||
      status === 'running' ||
      status === 'completed' ||
      status === 'error'
    ) {
      return status;
    }
    return fallback;
  }

  private runtimeStatusForTool(toolCall: ToolCall): string {
    const name = (toolCall.name || '').trim().toLowerCase();
    if (name === 'web_search') {
      const query = this.webSearchQueryFromTool(toolCall);
      switch (toolCall.status) {
        case 'pending':
        case 'running':
          return query ? `Recherche web : ${query}` : 'Recherche web en cours...';
        case 'completed':
          return 'Recherche web terminée';
        case 'error':
          return 'Recherche web échouée';
      }
    }

    if (name === 'web_extract') {
      const count = this.webExtractUrlCountFromTool(toolCall);
      switch (toolCall.status) {
        case 'pending':
        case 'running':
          return count > 0
            ? `Lecture de ${count} source${count > 1 ? 's' : ''}...`
            : 'Lecture des sources...';
        case 'completed':
          return 'Sources lues';
        case 'error':
          return 'Lecture des sources échouée';
      }
    }

    switch (toolCall.status) {
      case 'pending':
      case 'running':
        return `Running ${toolCall.name}...`;
      case 'completed':
        return `${toolCall.name} completed`;
      case 'error':
        return `${toolCall.name} failed`;
      default:
        return 'Working...';
    }
  }

  private webSearchQueryFromTool(toolCall: ToolCall): string | null {
    const input = this.parseToolPayload(toolCall.input);
    if (!this.isPlainRecord(input)) {
      return null;
    }
    return this.readString(input['query']);
  }

  private webExtractUrlCountFromTool(toolCall: ToolCall): number {
    const urls = new Set<string>();
    this.collectToolUrls(this.parseToolPayload(toolCall.input), urls);
    this.collectToolUrls(this.parseToolPayload(toolCall.result), urls);
    return urls.size;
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

  private collectToolUrls(value: unknown, urls: Set<string>): void {
    const parsed = this.parseToolPayload(value);
    if (typeof parsed === 'string') {
      if (/^https?:\/\//i.test(parsed.trim())) {
        urls.add(parsed.trim());
      }
      return;
    }
    if (Array.isArray(parsed)) {
      parsed.forEach((item) => this.collectToolUrls(item, urls));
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
        this.collectToolUrls(parsed[key], urls);
      }
    }
  }

  private normalizeDispatchStatus(
    value: string,
  ): AgentDispatchEvent['status'] {
    const status = (value || '').trim().toLowerCase();
    if (!status) {
      return 'unknown';
    }
    if (status.includes('queue')) {
      return 'queued';
    }
    if (
      status.includes('run') ||
      status.includes('start') ||
      status.includes('dispatch') ||
      status.includes('spawn')
    ) {
      return 'running';
    }
    if (
      status.includes('complete') ||
      status.includes('done') ||
      status.includes('success') ||
      status.includes('merge')
    ) {
      return 'completed';
    }
    if (
      status.includes('fail') ||
      status.includes('error') ||
      status.includes('timeout') ||
      status.includes('deny')
    ) {
      return 'failed';
    }
    return 'unknown';
  }
}
