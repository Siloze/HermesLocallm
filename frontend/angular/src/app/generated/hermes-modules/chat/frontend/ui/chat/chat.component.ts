import { CommonModule } from '@angular/common';
import { Component, HostListener, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { MatMenuModule } from '@angular/material/menu';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Observable, Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import { HelpSection } from '@platform-components/shared/page-help/page-help.component';
import { AuthService } from '@platform-services/auth-service/auth.service';
import { ChatInputComponent, ChatSendPayload } from '../chat-input/chat-input.component';
import { ChatMessagesComponent } from '../chat-messages/chat-messages.component';
import {
  ChatService,
  Conversation,
  Message,
} from '../services/chat-service.service';
import { ActivityFeedService } from '@platform-services/activity-feed-service/activity-feed.service';
import { ResearchService } from '@hermes-modules/research';

@Component({
  selector: 'app-chat',
  standalone: true,
  imports: [
    CommonModule,
    MatMenuModule,
    FontAwesomeModule,
    ChatMessagesComponent,
    ChatInputComponent,
  ],
  templateUrl: './chat.component.html',
  styleUrls: ['./chat.component.scss'],
})
export class ChatComponent implements OnInit, OnDestroy {
  @ViewChild(ChatInputComponent) private chatInput?: ChatInputComponent;

  readonly helpSections: HelpSection[] = [
    {
      title: 'A quoi sert cette page ?',
      items: [
        'Discuter avec OpenClaw via le contrat browser HTTP + SSE.',
        'Retrouver des conversations persistantes sans dependance aux projects legacy.',
      ],
    },
    {
      title: 'Comment l utiliser ?',
      items: [
        '1. Creez ou choisissez une conversation dans le menu du haut.',
        '2. Envoyez un message; la reponse stream via SSE puis l historique se resynchronise.',
      ],
    },
  ];

  private static readonly NEW_CHAT_LABEL = 'Nouveau chat';
  private readonly placeholderConversation: Conversation = {
    id: '__new__',
    title: ChatComponent.NEW_CHAT_LABEL,
  };
  private readonly placeholderConversationList: Conversation[] = [this.placeholderConversation];
  private readonly destroy$ = new Subject<void>();

  readonly messages$: Observable<Message[]>;
  readonly runtimeStatus$: Observable<string | null>;
  readonly isLoading$: Observable<boolean>;
  readonly conversations$: Observable<Conversation[]>;
  readonly currentConversationId$: Observable<string | null>;

  isLoading = false;
  isSessionsPanelOpen = false;
  isHistoryLoaded = false;
  showWelcomeScreen = true;
  mouseX = 0;
  mouseY = 0;
  private currentConversationId: string | null = null;
  private runtimeStatusLabel: string | null = null;
  private chatActivityId: string | null = null;
  private lastLoadingState = false;
  private researchRunning = false;
  private researchStatusLabel = 'Recherche en cours...';

  constructor(
    public readonly chatService: ChatService,
    private readonly authService: AuthService,
    private readonly activityFeedService: ActivityFeedService,
    private readonly researchService: ResearchService,
    private readonly route: ActivatedRoute,
  ) {
    this.messages$ = this.chatService.messages$;
    this.runtimeStatus$ = this.chatService.runtimeStatus$;
    this.isLoading$ = this.chatService.isLoading$;
    this.conversations$ = this.chatService.conversations$;
    this.currentConversationId$ = this.chatService.currentConversationId$;
  }

  ngOnInit(): void {
    this.isLoading$
      .pipe(takeUntil(this.destroy$))
      .subscribe((value) => {
        this.isLoading = value;
        this.handleChatLoadingTransition(value);
      });

    this.runtimeStatus$
      .pipe(takeUntil(this.destroy$))
      .subscribe((value) => (this.runtimeStatusLabel = value));

    this.currentConversationId$
      .pipe(takeUntil(this.destroy$))
      .subscribe((value) => (this.currentConversationId = value));

    this.researchService.isRunning$
      .pipe(takeUntil(this.destroy$))
      .subscribe((value) => {
        this.researchRunning = value;
        if (!value && !this.researchStatusLabel.trim()) {
          this.researchStatusLabel = 'Recherche en cours...';
        }
      });

    this.researchService.statusLabel$
      .pipe(takeUntil(this.destroy$))
      .subscribe((value) => {
        this.researchStatusLabel = String(value || 'Recherche en cours...').trim() || 'Recherche en cours...';
      });

    this.route.queryParamMap
      .pipe(takeUntil(this.destroy$))
      .subscribe((params) => {
        const conversationId = String(params.get('conversation') || '').trim();
        if (!conversationId) {
          return;
        }
        this.dismissWelcomeScreen();
        this.isHistoryLoaded = true;
        this.chatService.selectConversation(conversationId, true);
      });

    this.chatService.ensureConversationsLoaded();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  toggleSessionsPanel(): void {
    this.isSessionsPanelOpen = !this.isSessionsPanelOpen;
  }

  closeSessionsPanel(): void {
    this.isSessionsPanelOpen = false;
  }

  get welcomeName(): string {
    const username = (this.authService.currentUserValue?.username || '').trim();
    if (!username) {
      return 'vous';
    }
    return username.charAt(0).toUpperCase() + username.slice(1);
  }

  isLandingMode(messages: Message[]): boolean {
    return this.showWelcomeScreen && !this.isLoading && messages.length === 0;
  }

  hasConversationHistory(
    conversations: Conversation[],
    currentId: string | null,
  ): boolean {
    if (!currentId) {
      return false;
    }

    const current = conversations.find((conversation) => conversation.id === currentId);
    return Boolean(current?.has_messages);
  }

  loadConversationHistory(currentId: string | null): void {
    if (!currentId) {
      return;
    }

    this.showWelcomeScreen = false;
    this.isHistoryLoaded = true;
    this.chatService.loadConversationHistory(currentId);
  }

  private dismissWelcomeScreen(): void {
    this.showWelcomeScreen = false;
  }

  private enterLandingMode(): void {
    this.showWelcomeScreen = true;
    this.isHistoryLoaded = false;
  }

  onFileAttach(file: { path: string; name: string }): void {
    this.chatInput?.appendText(`[File: ${file.name}](${file.path})`);
  }

  sendMessage(payload: string | ChatSendPayload): void {
    const prompt = typeof payload === 'string' ? payload.trim() : payload.text.trim();
    const files = typeof payload === 'string' ? [] : payload.files;
    if ((!prompt && !files.length) || this.isLoading || this.researchRunning) {
      return;
    }
    this.dismissWelcomeScreen();
    this.isHistoryLoaded = true;
    this.chatActivityId = `chat:${this.currentConversationId || 'active'}`;
    this.activityFeedService.upsert({
      id: this.chatActivityId,
      module: 'chat',
      kind: 'chat_reply',
      sourceRef: this.currentConversationId || 'active',
      icon: 'comments',
      title: 'Réponse en cours',
      detail: this.snippet(prompt || `${files.length} fichier(s) joint(s)`),
      status: 'running',
      route: '/chat',
    });
    this.chatService.sendMessage(prompt, files);
  }

  cancelQuery(): void {
    this.chatService.cancelCurrentQuery();
    if (this.chatActivityId) {
      this.activityFeedService.fail(this.chatActivityId, 'Requête annulée');
      this.chatActivityId = null;
    }
  }

  createNewConversationFromMenu(): void {
    this.enterLandingMode();
    this.closeSessionsPanel();
    this.chatService.createNewConversation();
  }

  selectConversationFromMenu(conversation: Conversation): void {
    if (this.isPlaceholderConversation(conversation)) {
      this.createNewConversationFromMenu();
      return;
    }
    this.closeSessionsPanel();

    if (conversation.has_messages) {
      this.dismissWelcomeScreen();
      this.isHistoryLoaded = true;
      this.chatService.selectConversation(conversation.id, true);
      return;
    }

    this.enterLandingMode();
    this.chatService.selectConversation(conversation.id, false);
  }

  handleConversationItemKeydown(event: Event, conversation: Conversation): void {
    event.preventDefault();
    this.selectConversationFromMenu(conversation);
  }

  renameConversationFromMenu(event: Event, conversation: Conversation): void {
    event.stopPropagation();
    if (this.isPlaceholderConversation(conversation)) {
      return;
    }

    const newTitle = prompt('Rename conversation:', conversation.title || conversation.id);
    if (!newTitle || !newTitle.trim()) {
      return;
    }

    this.chatService.renameConversation(conversation.id, newTitle.trim());
  }

  deleteConversationFromMenu(event: Event, conversation: Conversation): void {
    event.stopPropagation();
    if (this.isPlaceholderConversation(conversation)) {
      return;
    }

    if (confirm(`Delete "${conversation.title || conversation.id}"?`)) {
      this.chatService.deleteConversation(conversation.id);
    }
  }

  getConversationLabel(
    conversations: Conversation[],
    currentId: string | null,
  ): string {
    if (!conversations.length || !currentId) {
      return ChatComponent.NEW_CHAT_LABEL;
    }

    const current = conversations.find((conversation) => conversation.id === currentId);
    return current ? this.formatConversationTitle(current) : ChatComponent.NEW_CHAT_LABEL;
  }

  getConversationMenuItems(conversations: Conversation[]): Conversation[] {
    const visibleConversations = conversations.filter(
      (conversation) => !this.isTaskConversation(conversation)
    );
    return visibleConversations.length > 0 ? visibleConversations : this.placeholderConversationList;
  }

  isPlaceholderConversation(conversation: Conversation): boolean {
    return conversation.id === this.placeholderConversation.id;
  }

  formatConversationTitle(conversation: Conversation): string {
    return (conversation.title || conversation.id).trim();
  }

  formatConversationDate(dateStr: string): string {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'À l\'instant';
    if (diffMin < 60) return `Il y a ${diffMin}min`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `Il y a ${diffH}h`;
    const diffD = Math.floor(diffH / 24);
    if (diffD < 7) return `Il y a ${diffD}j`;
    return date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  }

  isComposerLocked(): boolean {
    return this.isLoading || this.researchRunning;
  }

  subagentLockMessage(): string {
    if (this.researchRunning) {
      return this.researchStatusLabel || 'Recherche en cours...';
    }
    return 'Agent en cours...';
  }

  @HostListener('window:mousemove', ['$event'])
  onWindowMouseMove(event: MouseEvent): void {
    const width = window.innerWidth || 1;
    const height = window.innerHeight || 1;
    this.mouseX = event.clientX / width - 0.5;
    this.mouseY = event.clientY / height - 0.5;
  }

  @HostListener('window:mouseleave')
  onWindowMouseLeave(): void {
    this.mouseX = 0;
    this.mouseY = 0;
  }

  private isTaskConversation(conversation: Conversation): boolean {
    const title = (conversation.title || '').trim();
    const id = (conversation.id || '').trim();
    return title.startsWith('[Task]') || id.startsWith('scheduler-');
  }

  private handleChatLoadingTransition(isLoading: boolean): void {
    if (isLoading) {
      this.lastLoadingState = true;
      if (!this.chatActivityId) {
        this.chatActivityId = `chat:${this.currentConversationId || 'active'}`;
        this.activityFeedService.upsert({
          id: this.chatActivityId,
          module: 'chat',
          title: 'Réponse en cours',
          detail: this.runtimeStatusLabel || 'Génération en cours...',
          status: 'running',
          route: '/chat',
        });
      } else {
        this.activityFeedService.update(this.chatActivityId, {
          status: 'running',
          detail: this.runtimeStatusLabel || 'Génération en cours...',
        });
      }
      return;
    }

    if (!this.lastLoadingState || !this.chatActivityId) {
      return;
    }

    const status = (this.runtimeStatusLabel || '').toLowerCase();
    if (status.includes('error') || status.includes('failed')) {
      this.activityFeedService.fail(this.chatActivityId, this.runtimeStatusLabel || 'Erreur');
    } else {
      this.activityFeedService.complete(this.chatActivityId, this.runtimeStatusLabel || 'Réponse reçue');
    }
    this.lastLoadingState = false;
    this.chatActivityId = null;
  }

  private snippet(value: string): string {
    const compact = value.replace(/\s+/g, ' ').trim();
    if (compact.length <= 80) {
      return compact;
    }
    return `${compact.slice(0, 77)}...`;
  }
}
