import type { DomainEvent, EventBus } from '@urbanti/shared-domain';

type Listener = (event: DomainEvent) => void;

/** In-process domain event bus; sync outbox hooks subscribe here in Phase 2. */
export class SimpleEventBus implements EventBus {
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(event: DomainEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A faulty listener must not break the committed operation.
      }
    }
  }
}
