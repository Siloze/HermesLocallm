import { Component, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';

import { ChatService, Conversation } from '../services/chat-service.service';

@Component({
  selector: 'app-recent-conversations-widget',
  standalone: true,
  imports: [CommonModule, RouterModule, FontAwesomeModule],
  templateUrl: './recent-conversations-widget.component.html',
  styleUrls: ['./recent-conversations-widget.component.scss']
})
export class RecentConversationsWidgetComponent implements OnInit, OnDestroy {
  recentConversations: Conversation[] = [];

  private destroy$ = new Subject<void>();

  constructor(
    private chatService: ChatService,
    private router: Router
  ) {}

  ngOnInit(): void {
    this.chatService.conversations$
      .pipe(takeUntil(this.destroy$))
      .subscribe(convs => (this.recentConversations = convs.slice(0, 5)));
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  openChat(): void {
    this.router.navigate(['/chat']);
  }
}
