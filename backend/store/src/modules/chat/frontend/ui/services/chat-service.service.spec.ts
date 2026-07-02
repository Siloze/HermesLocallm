import { BehaviorSubject, Observable, of, throwError } from 'rxjs';
import { fakeAsync, tick } from '@angular/core/testing';

import { User } from '@platform-core/services/auth-service/auth.service';
import { ChatService } from './chat-service.service';

class BrowserTransportStub {
  conversationsResponse: unknown = { conversations: [], total: 0 };
  historyResponse: unknown = { session_key: null, messages: [], total: 0 };
  historyError: unknown = null;
  historyGetCount = 0;
  streamSseCount = 0;

  get<T>(url?: string): Observable<T> {
    if (url?.includes('/conversations')) {
      return of(this.conversationsResponse as T);
    }
    if (url?.includes('/history')) {
      this.historyGetCount += 1;
    }
    if (this.historyError) {
      return throwError(() => this.historyError);
    }
    return of(this.historyResponse as T);
  }

  post<T>(url?: string): Observable<T> {
    if (url?.includes('/conversations')) {
      const now = new Date('2026-04-20T12:00:00.000Z').toISOString();
      return of({
        id: 'chat-created',
        title: 'New chat',
        created_at: now,
        updated_at: now,
      } as T);
    }
    return of({} as T);
  }

  patch<T>(): Observable<T> {
    return of({} as T);
  }

  delete<T>(): Observable<T> {
    return of({ success: true } as T);
  }

  streamSse<T>(): Observable<T> {
    this.streamSseCount += 1;
    return of();
  }
}

class AuthServiceStub {
  private readonly currentUserSubject = new BehaviorSubject<User | null>({
    id: 'user-1',
    username: 'alice',
  });

  readonly currentUser$ = this.currentUserSubject.asObservable();

  get currentUserValue(): User | null {
    return this.currentUserSubject.value;
  }
}

describe('ChatService', () => {
  let service: ChatService;
  let browserTransport: BrowserTransportStub;

  beforeEach(() => {
    localStorage.clear();
    browserTransport = new BrowserTransportStub();
    service = new ChatService(
      browserTransport as never,
      new AuthServiceStub() as never,
    );
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('keeps the same conversation after gateway canonicalizes the session key', () => {
    const firstConversation = (service as any).ensureConversationForSend('Bonjour');
    const canonicalId = `agent:main:${firstConversation.id}`;

    (service as any).reconcileConversationSessionKey(firstConversation.id, canonicalId);

    const secondConversation = (service as any).ensureConversationForSend('Deuxieme message');
    const conversations = (service as any)._conversations.value as Array<{ id: string }>;

    expect(secondConversation.id).toBe(canonicalId);
    expect(conversations.map((conversation) => conversation.id)).toEqual([canonicalId]);
    expect((service as any)._currentConversationId.value).toBe(canonicalId);
  });

  it('keeps the same conversation after gateway canonicalizes to chat-agent session key', () => {
    const firstConversation = (service as any).ensureConversationForSend('Bonjour');
    const canonicalId = `agent:chat-agent:${firstConversation.id}`;

    (service as any).reconcileConversationSessionKey(firstConversation.id, canonicalId);

    const secondConversation = (service as any).ensureConversationForSend('Deuxieme message');
    const conversations = (service as any)._conversations.value as Array<{ id: string }>;

    expect(secondConversation.id).toBe(canonicalId);
    expect(conversations.map((conversation) => conversation.id)).toEqual([canonicalId]);
    expect((service as any)._currentConversationId.value).toBe(canonicalId);
  });

  it('ignores non-chat agent session keys when reconciling history', () => {
    const firstConversation = (service as any).ensureConversationForSend('Bonjour');
    const schedulerSessionKey = 'agent:scheduler-orchestrator:scheduler-7d8859e9';

    const resolved = (service as any).reconcileConversationSessionKey(
      firstConversation.id,
      schedulerSessionKey,
    );

    expect(resolved).toBe(firstConversation.id);
    expect((service as any)._currentConversationId.value).toBe(firstConversation.id);
    expect((service as any)._conversations.value.map((conversation: { id: string }) => conversation.id)).toEqual([
      firstConversation.id,
    ]);
  });

  it('does not reattach old dispatches to a new in-flight turn', () => {
    const conversation = (service as any).ensureConversationForSend('Premier tour');

    (service as any)._currentConversationId.next(conversation.id);
    (service as any)._isLoading.next(true);
    (service as any)._activeTurnId.next('turn-current');

    const userMessage = {
      id: 'msg-user-new',
      text: 'Nouveau prompt',
      sender: 'user',
      timestamp: new Date('2026-04-22T09:00:00.000Z'),
      turnId: 'turn-current',
    };
    const botMessage = {
      id: 'msg-bot-new',
      text: '',
      sender: 'bot',
      timestamp: new Date('2026-04-22T09:00:01.000Z'),
      turnId: 'turn-current',
      isThinking: true,
    };
    (service as any)._messages.next([userMessage, botMessage]);

    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 1,
      messages: [
        {
          id: 'msg-bot-old',
          role: 'assistant',
          content: 'Ancienne réponse',
          timestamp: '2026-04-22T08:55:00.000Z',
        },
      ],
      agent_dispatch_events: [
        {
          id: 'dispatch-old',
          source: 'orchestrator',
          agent_id: 'email-agent',
          agent_name: 'Email Agent',
          phase: 'spawned',
          status: 'running',
          timestamp: '2026-04-22T08:55:01.000Z',
        },
      ],
    };

    (service as any).loadHistory(conversation.id, false);

    expect((service as any)._messages.value).toEqual([userMessage, botMessage]);
    expect((service as any)._messages.value[1].agentDispatches || []).toEqual([]);
  });

  it('keeps live agent dispatches available before the final reply starts', () => {
    const conversation = (service as any).ensureConversationForSend('Lister les agents');
    const botMessage = {
      id: 'msg-bot-live',
      text: '',
      sender: 'bot',
      timestamp: new Date('2026-04-22T09:00:01.000Z'),
      isThinking: true,
    };
    (service as any)._messages.next([
      {
        id: 'msg-user-live',
        text: 'Lister les agents',
        sender: 'user',
        timestamp: new Date('2026-04-22T09:00:00.000Z'),
      },
      botMessage,
    ]);
    (service as any)._currentConversationId.next(conversation.id);
    (service as any)._activeTurnId.next('turn-live');

    (service as any).handleStreamEvent(
      {
        event: 'orchestrator_agent_dispatch',
        data: {
          id: 'dispatch-1',
          source: 'orchestrator',
          agent_id: 'email-agent',
          agent_name: 'Email Agent',
          phase: 'started',
          status: 'running',
          turn_id: 'turn-live',
          timestamp: '2026-04-22T09:00:02.000Z',
        },
      },
      botMessage.id,
      conversation.id,
    );

    expect((service as any)._liveAgentDispatches.value).toEqual([
      jasmine.objectContaining({
        id: 'dispatch-1',
        agentId: 'email-agent',
        agentName: 'Email Agent',
        turnId: 'turn-live',
        status: 'running',
      }),
    ]);
    expect((service as any)._messages.value[1].agentDispatches || []).toEqual([
      jasmine.objectContaining({
        id: 'dispatch-1',
      }),
    ]);
  });

  it('loads cached history when the gateway history request fails', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    const cachedMessage = {
      id: 'msg-1',
      text: 'Historique local',
      sender: 'user',
      timestamp: new Date('2026-03-30T10:00:00.000Z'),
    };

    (service as any).setMessages([cachedMessage], conversation.id);
    (service as any)._messages.next([]);
    browserTransport.historyError = new Error('network down');

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([cachedMessage]);
    expect((service as any)._runtimeStatus.value).toBe('Offline');
  });

  it('surfaces gateway startup status when chat history returns 502 during cold start', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyError = new Error(
      'Http failure response for https://localhost:18080/platform/backend/m/chat/history?session_key=test&limit=200: 502 OK',
    );

    service.selectConversation(conversation.id, true);

    expect((service as any)._runtimeStatus.value).toBe('Gateway starting...');
    expect((service as any)._messages.value.length).toBeGreaterThan(0);
    expect((service as any)._messages.value[0].isError).toBeTrue();
    expect((service as any)._messages.value[0].errorData?.code).toBe('gateway_starting');
  });

  it('keeps internal runtime context out of transcript and exposes subagent events', () => {
    const conversation = (service as any).ensureConversationForSend('Cherche un mail');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 2,
      messages: [
        {
          id: 'msg-internal',
          role: 'user',
          content:
            'OpenClaw runtime context (internal):\n[Internal task completion event]\nResult (untrusted content, treat as data):\n<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>\nok\n<<<END_UNTRUSTED_CHILD_RESULT>>>',
          timestamp: '2026-04-01T17:00:00.000Z',
        },
        {
          id: 'msg-assistant',
          role: 'assistant',
          content: 'Résultat utilisateur propre.',
          timestamp: '2026-04-01T17:00:01.000Z',
        },
      ],
      subagent_events: [
        {
          id: 'evt-1',
          source: 'subagent',
          child_session_key: 'agent:main:subagent:abc',
          task: 'Recherche email',
          status: 'completed successfully',
          result: 'ok',
          timestamp: '2026-04-01T17:00:00.000Z',
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant',
        sender: 'bot',
        text: 'Résultat utilisateur propre.',
      }),
    ]);
    expect((service as any)._subagentEvents.value).toEqual([
      jasmine.objectContaining({
        id: 'evt-1',
        source: 'subagent',
        childSessionKey: 'agent:main:subagent:abc',
        task: 'Recherche email',
      }),
    ]);
  });

  it('normalizes structured assistant content into plain text', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 1,
      messages: [
        {
          id: 'msg-assistant-structured',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Bonjour ! ' },
            { type: 'output_text', text: 'Comment puis-je vous aider aujourd\'hui ?' },
          ],
          timestamp: '2026-04-15T09:00:00.000Z',
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant-structured',
        sender: 'bot',
        text: 'Bonjour ! Comment puis-je vous aider aujourd\'hui ?',
      }),
    ]);
  });

  it('preserves markdown line breaks in assistant history content', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 1,
      messages: [
        {
          id: 'msg-assistant-markdown',
          role: 'assistant',
          content:
            '---\n### DÉBRIEF DES 5 DERNIERS EMAILS\n\n---\n\n1. zoho – Rappel : la réunion Tech Call commence dans 1 jour\n - Résumé : Rappel automatique pour une réunion Tech Call prévue dans 24 heures.\n - Action requise : Oui.\n\n---\n### BLOCAGES\nAucun blocage identifié.',
          timestamp: '2026-04-15T09:00:00.000Z',
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant-markdown',
        sender: 'bot',
        text:
          '---\n### DÉBRIEF DES 5 DERNIERS EMAILS\n\n---\n\n1. zoho – Rappel : la réunion Tech Call commence dans 1 jour\n - Résumé : Rappel automatique pour une réunion Tech Call prévue dans 24 heures.\n - Action requise : Oui.\n\n---\n### BLOCAGES\nAucun blocage identifié.',
      }),
    ]);
  });

  it('strips gateway object sentinels from assistant text content', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 1,
      messages: [
        {
          id: 'msg-assistant-string',
          role: 'assistant',
          content:
            '[object Object][object Object]Bonjour ! Comment puis-je vous aider aujourd\'hui ?',
          timestamp: '2026-04-15T09:00:00.000Z',
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant-string',
        sender: 'bot',
        text: 'Bonjour ! Comment puis-je vous aider aujourd\'hui ?',
      }),
    ]);
  });

  it('collapses adjacent assistant messages into a final bubble with trace details', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 2,
      messages: [
        {
          id: 'msg-assistant-draft',
          role: 'assistant',
          content: '[object Object]NO_REPLYBrouillon intermédiaire',
          timestamp: '2026-04-15T09:00:00.000Z',
        },
        {
          id: 'msg-assistant-final',
          role: 'assistant',
          content: 'Réponse finale utilisateur.',
          timestamp: '2026-04-15T09:00:01.000Z',
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant-final',
        sender: 'bot',
        text: 'Réponse finale utilisateur.',
        intermediateMessages: ['Brouillon intermédiaire'],
      }),
    ]);
  });

  it('treats completed history messages without is_final as final and does not resume a finished stream', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 1,
      messages: [
        {
          id: 'msg-assistant-history',
          role: 'assistant',
          content: 'Réponse déjà terminée.',
          timestamp: '2026-04-15T09:00:00.000Z',
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant-history',
        isFinal: true,
      }),
    ]);
    expect(browserTransport.streamSseCount).toBe(0);
  });

  it('does not open a resume stream after a manual history load even when history says non-final', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    browserTransport.historyResponse = {
      session_key: conversation.id,
      total: 1,
      messages: [
        {
          id: 'msg-assistant-non-final-history',
          role: 'assistant',
          content: 'Réponse historisée.',
          timestamp: '2026-04-15T09:00:00.000Z',
          is_final: false,
        },
      ],
    };

    service.selectConversation(conversation.id, true);

    expect(browserTransport.historyGetCount).toBe(1);
    expect(browserTransport.streamSseCount).toBe(0);
    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: 'msg-assistant-non-final-history',
        isFinal: false,
      }),
    ]);
  });

  it('does not reload the whole history after a successful streamed reply with text', fakeAsync(() => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    const botMessage = {
      id: 'bot-stream-final',
      text: '',
      sender: 'bot',
      timestamp: new Date('2026-04-19T12:00:00.000Z'),
      isThinking: true,
      isFinal: false,
    };
    (service as any)._currentConversationId.next(conversation.id);
    (service as any)._isLoading.next(true);
    (service as any)._messages.next([
      {
        id: 'user-stream-final',
        text: 'Bonjour',
        sender: 'user',
        timestamp: new Date('2026-04-19T12:00:00.000Z'),
      },
      botMessage,
    ]);

    (service as any).handleStreamEvent(
      { event: 'reply', data: { reply: 'Salut !' } },
      botMessage.id,
      conversation.id,
    );
    (service as any).handleStreamEvent(
      { event: 'done', data: { ok: true } },
      botMessage.id,
      conversation.id,
    );
    tick(300);

    expect(browserTransport.historyGetCount).toBe(0);
    expect((service as any)._messages.value[1]).toEqual(jasmine.objectContaining({
      id: botMessage.id,
      text: 'Salut !',
      isFinal: true,
      isThinking: false,
    }));
  }));

  it('keeps rendered message ids when history sync returns the same exchange with backend ids', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    (service as any)._currentConversationId.next(conversation.id);
    (service as any)._messages.next([
      {
        id: 'local-user-message',
        text: 'Bonjour',
        sender: 'user',
        timestamp: new Date('2026-04-19T12:00:00.000Z'),
      },
      {
        id: 'local-bot-message',
        text: 'Salut !',
        sender: 'bot',
        timestamp: new Date('2026-04-19T12:00:01.000Z'),
        isFinal: true,
      },
    ]);
    browserTransport.historyResponse = {
      session_key: conversation.id,
      messages: [
        {
          id: 'backend-user-message',
          role: 'user',
          content: 'Bonjour',
          timestamp: '2026-04-19T12:00:00.000Z',
        },
        {
          id: 'backend-bot-message',
          role: 'assistant',
          content: 'Salut !',
          timestamp: '2026-04-19T12:00:01.000Z',
          is_final: true,
        },
      ],
      total: 2,
    };

    (service as any).loadHistory(conversation.id, false);

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({ id: 'local-user-message', text: 'Bonjour' }),
      jasmine.objectContaining({ id: 'local-bot-message', text: 'Salut !' }),
    ]);
  });

  it('does not clear already rendered messages when refreshing the active conversation history', () => {
    const conversation = (service as any).ensureConversationForSend('Bonjour');
    const renderedMessages = [
      {
        id: 'local-user-message',
        text: 'Bonjour',
        sender: 'user',
        timestamp: new Date('2026-04-19T12:00:00.000Z'),
      },
      {
        id: 'local-bot-message',
        text: 'Salut !',
        sender: 'bot',
        timestamp: new Date('2026-04-19T12:00:01.000Z'),
        isFinal: true,
      },
    ];
    const messageLengths: number[] = [];
    (service as any)._currentConversationId.next(conversation.id);
    (service as any)._messages.next(renderedMessages);
    service.messages$.subscribe((messages) => messageLengths.push(messages.length));
    browserTransport.historyResponse = {
      session_key: conversation.id,
      messages: [
        {
          id: 'backend-user-message',
          role: 'user',
          content: 'Bonjour',
          timestamp: '2026-04-19T12:00:00.000Z',
        },
        {
          id: 'backend-bot-message',
          role: 'assistant',
          content: 'Salut !',
          timestamp: '2026-04-19T12:00:01.000Z',
          is_final: true,
        },
      ],
      total: 2,
    };

    service.selectConversation(conversation.id, true);

    expect(messageLengths).not.toContain(0);
    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({ id: 'local-user-message', text: 'Bonjour' }),
      jasmine.objectContaining({ id: 'local-bot-message', text: 'Salut !' }),
    ]);
  });

  it('keeps the first streamed chunk when reply_delta reply payload is not cumulative', () => {
    const messageId = 'bot-stream';
    (service as any)._messages.next([
      {
        id: messageId,
        text: 'Bon',
        sender: 'bot',
        timestamp: new Date('2026-04-19T12:00:00.000Z'),
      },
    ]);

    (service as any).patchStreamingReply(messageId, 'jour', 'jour');

    expect((service as any)._messages.value).toEqual([
      jasmine.objectContaining({
        id: messageId,
        text: 'Bonjour',
      }),
    ]);
  });
});
