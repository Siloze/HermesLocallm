import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ChatComponent } from './chat.component';
import { AgentDispatchEvent, Message } from '../services/chat-service.service';

describe('ChatComponent', () => {
  let component: ChatComponent;
  let fixture: ComponentFixture<ChatComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ChatComponent]
    })
    .compileComponents();

    fixture = TestBed.createComponent(ChatComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('builds the live agent flow from dispatch events before reply text is present', () => {
    const messages: Message[] = [
      {
        id: 'user-1',
        text: 'Lister les agents',
        sender: 'user',
        timestamp: new Date('2026-04-22T09:00:00.000Z'),
      },
      {
        id: 'bot-1',
        text: '',
        sender: 'bot',
        timestamp: new Date('2026-04-22T09:00:01.000Z'),
        isThinking: true,
      },
    ];
    const liveDispatches: AgentDispatchEvent[] = [
      {
        id: 'dispatch-1',
        source: 'orchestrator',
        agentId: 'email-agent',
        agentName: 'Email Agent',
        phase: 'started',
        status: 'running',
        turnId: 'turn-live',
        timestamp: new Date('2026-04-22T09:00:02.000Z'),
      },
      {
        id: 'dispatch-2',
        source: 'orchestrator',
        agentId: 'calendar-agent',
        agentName: 'Calendar Agent',
        phase: 'started',
        status: 'queued',
        turnId: 'turn-live',
        timestamp: new Date('2026-04-22T09:00:03.000Z'),
      },
    ];

    const nodes = (component as any).extractPendingAgentDispatches(
      messages,
      'turn-live',
      liveDispatches,
    );

    expect(nodes).toEqual([
      jasmine.objectContaining({
        id: 'email-agent',
        label: 'Email Agent',
        status: 'running',
      }),
      jasmine.objectContaining({
        id: 'calendar-agent',
        label: 'Calendar Agent',
        status: 'queued',
      }),
    ]);
  });

  it('keeps the live agent flow scoped to the active turn', () => {
    const messages: Message[] = [
      {
        id: 'bot-old',
        text: 'Ancien tour',
        sender: 'bot',
        timestamp: new Date('2026-04-22T08:59:00.000Z'),
        turnId: 'turn-old',
        agentDispatches: [
          {
            id: 'dispatch-old',
            source: 'orchestrator',
            agentId: 'calendar-agent',
            agentName: 'Calendar Agent',
            phase: 'started',
            status: 'running',
            turnId: 'turn-old',
            timestamp: new Date('2026-04-22T08:59:01.000Z'),
          },
        ],
      },
      {
        id: 'bot-live',
        text: '',
        sender: 'bot',
        timestamp: new Date('2026-04-22T09:00:01.000Z'),
        turnId: 'turn-live',
        isThinking: true,
      },
    ];
    const liveDispatches: AgentDispatchEvent[] = [
      {
        id: 'dispatch-live',
        source: 'orchestrator',
        agentId: 'email-agent',
        agentName: 'Email Agent',
        phase: 'started',
        status: 'running',
        turnId: 'turn-live',
        timestamp: new Date('2026-04-22T09:00:02.000Z'),
      },
    ];

    const nodes = (component as any).extractPendingAgentDispatches(
      messages,
      'turn-live',
      liveDispatches,
    );

    expect(nodes).toEqual([
      jasmine.objectContaining({
        id: 'email-agent',
        label: 'Email Agent',
        status: 'running',
      }),
    ]);
  });
});
