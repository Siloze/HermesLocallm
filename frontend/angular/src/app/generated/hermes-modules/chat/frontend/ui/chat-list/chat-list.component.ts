import { Component, EventEmitter, Output, OnInit, OnDestroy, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Observable, Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { ChatService, Conversation } from '../services/chat-service.service';

@Component({
  selector: 'app-chat-list',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './chat-list.component.html',
  styleUrls: ['./chat-list.component.scss']
})
export class ChatListComponent implements OnInit, OnDestroy {
  private static readonly NEW_CHAT_LABEL = 'Nouveau chat';
  private readonly placeholderConversation: Conversation = {
    id: '__new__',
    title: ChatListComponent.NEW_CHAT_LABEL,
  };
  private readonly placeholderConversationList: Conversation[] = [this.placeholderConversation];

  @Input() layout: 'sidebar' | 'topbar' = 'sidebar';
  currentConversationId$: Observable<string | null>;
  searchQuery = '';
  isRefreshing = false;

  taskConversations: Conversation[] = [];
  normalConversations: Conversation[] = [];

  // Inline rename state
  editingId: string | null = null;
  editTitle = '';
  hoveredConversationId: string | null = null;

  @Output() newConversation = new EventEmitter<void>();

  private destroy$ = new Subject<void>();

  constructor(private chatService: ChatService) {
    this.currentConversationId$ = this.chatService.currentConversationId$;
  }

  ngOnInit(): void {
    this.refreshConversations();

    this.chatService.conversations$.pipe(takeUntil(this.destroy$)).subscribe(conversations => {
      this.taskConversations = conversations.filter(c => this.isTaskConversation(c));
      this.normalConversations = conversations.filter(c => !this.isTaskConversation(c));
    });
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  selectConversation(conv: Conversation): void {
    if (this.editingId) return;
    this.hoveredConversationId = null;
    if (this.isPlaceholderConversation(conv)) {
      this.createNewConversation();
      return;
    }
    this.chatService.selectConversation(conv.id, true);
  }

  createNewConversation(): void {
    this.newConversation.emit();
  }

  refreshConversations(): void {
    this.isRefreshing = true;
    this.chatService.ensureConversationsLoaded();
    setTimeout(() => this.isRefreshing = false, 500);
  }

  deleteConversation(event: Event, conv: Conversation): void {
    event.stopPropagation();
    if (this.isPlaceholderConversation(conv)) {
      return;
    }
    if (confirm(`Delete "${conv.title || conv.id}"?`)) {
      this.chatService.deleteConversation(conv.id);
    }
  }

  // Rename
  startRename(event: Event, conv: Conversation): void {
    event.stopPropagation();
    if (this.isPlaceholderConversation(conv)) {
      return;
    }
    this.editingId = conv.id;
    this.editTitle = conv.title || conv.id;
    setTimeout(() => {
      const input = document.getElementById('rename-input-' + conv.id) as HTMLInputElement;
      if (input) {
        input.focus();
        input.select();
      }
    }, 0);
  }

  saveRename(conv: Conversation): void {
    const newTitle = this.editTitle.trim();
    if (newTitle && newTitle !== conv.title) {
      this.chatService.renameConversation(conv.id, newTitle);
    }
    this.editingId = null;
    this.editTitle = '';
  }

  cancelRename(): void {
    this.editingId = null;
    this.editTitle = '';
    this.hoveredConversationId = null;
  }

  onRenameKeydown(event: KeyboardEvent, conv: Conversation): void {
    if (event.key === 'Enter') {
      this.saveRename(conv);
    } else if (event.key === 'Escape') {
      this.cancelRename();
    }
  }

  formatDate(dateStr: string | undefined): string {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    if (diffDays < 7) return `${diffDays} days ago`;
    return date.toLocaleDateString();
  }

  /** Strip the [Task] prefix for display */
  displayTitle(conv: Conversation): string {
    const title = conv.title || conv.id;
    if (title.startsWith('[Task] ')) return title.substring(7);
    return title;
  }

  getDisplayConversations(): Conversation[] {
    if (this.normalConversations.length > 0) {
      return this.normalConversations;
    }
    return this.placeholderConversationList;
  }

  isPlaceholderConversation(conv: Conversation): boolean {
    return conv.id === this.placeholderConversation.id;
  }

  private isTaskConversation(conv: Conversation): boolean {
    const title = (conv.title || '').trim();
    const id = (conv.id || '').trim();
    return title.startsWith('[Task]') || id.startsWith('scheduler-');
  }
}
