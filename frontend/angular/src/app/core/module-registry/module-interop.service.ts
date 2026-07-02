import { Injectable } from '@angular/core';
import { Subject, Observable, filter, map } from 'rxjs';

export interface ModuleInteropEvent<TPayload = unknown> {
  type: string;
  sourceModuleId: string;
  payload: TPayload;
  timestamp: number;
}

export interface ModuleActionRegistration<TPayload = unknown, TResult = unknown> {
  id: string;
  moduleId: string;
  label: string;
  description?: string;
  handler: (payload: TPayload) => Promise<TResult> | TResult;
}

@Injectable({
  providedIn: 'root',
})
export class ModuleInteropService {
  private readonly actionRegistry = new Map<string, ModuleActionRegistration>();
  private readonly eventStream = new Subject<ModuleInteropEvent>();

  registerAction<TPayload = unknown, TResult = unknown>(
    registration: ModuleActionRegistration<TPayload, TResult>,
  ): () => void {
    this.actionRegistry.set(registration.id, registration as ModuleActionRegistration);
    return () => {
      const current = this.actionRegistry.get(registration.id);
      if (current === registration) {
        this.actionRegistry.delete(registration.id);
      }
    };
  }

  hasAction(actionId: string): boolean {
    return this.actionRegistry.has(actionId);
  }

  listActions(): ModuleActionRegistration[] {
    return Array.from(this.actionRegistry.values());
  }

  async invokeAction<TPayload = unknown, TResult = unknown>(actionId: string, payload: TPayload): Promise<TResult> {
    const registration = this.actionRegistry.get(actionId) as ModuleActionRegistration<TPayload, TResult> | undefined;
    if (!registration) {
      throw new Error(`Unknown module action: ${actionId}`);
    }
    return await registration.handler(payload);
  }

  emitEvent<TPayload = unknown>(event: ModuleInteropEvent<TPayload>): void {
    this.eventStream.next(event);
  }

  publish<TPayload = unknown>(type: string, sourceModuleId: string, payload: TPayload): void {
    this.emitEvent({
      type,
      sourceModuleId,
      payload,
      timestamp: Date.now(),
    });
  }

  events$(): Observable<ModuleInteropEvent> {
    return this.eventStream.asObservable();
  }

  on<TPayload = unknown>(type: string): Observable<ModuleInteropEvent<TPayload>> {
    return this.eventStream.asObservable().pipe(
      filter((event): event is ModuleInteropEvent<TPayload> => event.type === type),
    );
  }

  payloads<TPayload = unknown>(type: string): Observable<TPayload> {
    return this.on<TPayload>(type).pipe(map((event) => event.payload));
  }
}
