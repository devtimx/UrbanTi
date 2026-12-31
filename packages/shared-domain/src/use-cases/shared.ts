import { DomainError } from '../errors';
import type { DomainEvent, EventBus } from '../ports';
import type { User, UserRole } from '../types';

/** Authorization is enforced inside use cases, never only by hiding UI. */
export function assertActiveUserWithRole(user: User | null, allowedRoles: readonly UserRole[]): User {
  if (!user || user.deletedAt) {
    throw new DomainError('USER_NOT_FOUND', 'User was not found');
  }
  if (!user.isActive) {
    throw new DomainError('USER_INACTIVE', 'User is inactive and cannot perform this action');
  }
  if (!allowedRoles.includes(user.role)) {
    throw new DomainError('FORBIDDEN_ROLE', 'User role is not authorized for this action', {
      role: user.role,
      allowedRoles,
    });
  }
  return user;
}

/** Post-commit domain events must never roll back an already committed transaction. */
export async function publishAfterCommit(events: EventBus | undefined, pending: readonly DomainEvent[]): Promise<void> {
  if (!events) return;
  for (const event of pending) {
    try {
      await events.publish(event);
    } catch {
      // Event delivery is best-effort; durable outbox handling belongs to the sync layer.
    }
  }
}

export function isSafeNonNegativeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
