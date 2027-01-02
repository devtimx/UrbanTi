import { beforeEach, describe, expect, it } from 'vitest';
import {
  DomainError,
  SYNC_MUTATION_AUDIT_ACTIONS,
  type DeleteSyncedTicketInput,
  type ListTicketChangesInput,
  type PatchSyncedTicketInput,
  type Ticket,
} from '../src';
import {
  DISPATCHER_ID,
  DRIVER_ID,
  INACTIVE_USER_ID,
  OTHER_TENANT_ID,
  STOP_S0,
  STOP_S3,
  TENANT_ID,
  TERMINAL_ID,
  TRIP_FIXED_ID,
  makeHarness,
  newIdempotencyKey,
  type TestHarness,
} from './helpers';

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code} but the operation resolved`);
}

function makeTicket(_h: TestHarness, overrides: Partial<Ticket> = {}): Ticket {
  const now = '2030-01-15T10:00:00.000Z';
  return {
    id: 'pos-ticket-1',
    tenantId: TENANT_ID,
    tripId: TRIP_FIXED_ID,
    branchId: null,
    saleGroupId: 'pos-group-1',
    saleIdempotencyKey: newIdempotencyKey('pos'),
    cashShiftId: null,
    folio: 'URB-TERM-01-2030-000001',
    seatNumber: 1,
    originStopId: STOP_S0,
    destinationStopId: STOP_S3,
    passengerName: 'Pasajero Taquilla',
    passengerPhone: null,
    passengerType: 'ADULT',
    priceCents: 6000,
    taxRateBps: 1600,
    taxCents: 828,
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    saleChannel: 'POS_OFFLINE',
    status: 'ACTIVE',
    conflictFlag: false,
    qrToken: 'URBT1.local.token',
    boardedAt: null,
    terminalId: TERMINAL_ID,
    createdByUserId: DISPATCHER_ID,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

type PatchOverrides = Partial<Omit<PatchSyncedTicketInput, 'mutation'>> & {
  mutation?: Partial<PatchSyncedTicketInput['mutation']>;
};

function patchInput(overrides: PatchOverrides = {}): PatchSyncedTicketInput {
  const { mutation, ...rest } = overrides;
  return {
    tenantId: TENANT_ID,
    actorUserId: DISPATCHER_ID,
    terminalId: TERMINAL_ID,
    ...rest,
    mutation: {
      ticketId: 'pos-ticket-1',
      baseUpdatedAt: '2030-01-15T10:00:00.000Z',
      boardedAt: '2030-01-15T10:05:00.000Z',
      ...mutation,
    },
  };
}

type DeleteOverrides = Partial<Omit<DeleteSyncedTicketInput, 'mutation'>> & {
  mutation?: Partial<DeleteSyncedTicketInput['mutation']>;
};

function deleteInput(overrides: DeleteOverrides = {}): DeleteSyncedTicketInput {
  const { mutation, ...rest } = overrides;
  return {
    tenantId: TENANT_ID,
    actorUserId: DISPATCHER_ID,
    terminalId: TERMINAL_ID,
    ...rest,
    mutation: {
      ticketId: 'pos-ticket-1',
      baseUpdatedAt: '2030-01-15T10:00:00.000Z',
      ...mutation,
    },
  };
}

describe('PatchSyncedTicketUseCase', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = makeHarness();
    h.store.tickets.push(makeTicket(h));
  });

  it('boards an own POS ticket, advances updatedAt and writes a sanitized audit entry', async () => {
    const result = await h.patchSyncedTicket.execute(patchInput());

    expect(result.replayed).toBe(false);
    expect(result.ticket).toMatchObject({
      id: 'pos-ticket-1',
      status: 'BOARDED',
      boardedAt: '2030-01-15T10:05:00.000Z',
      updatedAt: h.now().toISOString(),
    });
    expect(h.store.tickets[0]).toMatchObject({ status: 'BOARDED', boardedAt: '2030-01-15T10:05:00.000Z' });

    const audit = h.store.auditLogs.find((entry) => entry.action === SYNC_MUTATION_AUDIT_ACTIONS.ticketBoarded);
    expect(audit).toMatchObject({
      tenantId: TENANT_ID,
      actorUserId: DISPATCHER_ID,
      entityType: 'ticket',
      entityId: 'pos-ticket-1',
    });
    expect(JSON.parse(audit!.metadataJson)).toEqual({
      ticketId: 'pos-ticket-1',
      tripId: TRIP_FIXED_ID,
      terminalId: TERMINAL_ID,
      boardedAt: '2030-01-15T10:05:00.000Z',
    });
  });

  it('replays the same boardedAt idempotently without extra audit entries', async () => {
    const first = await h.patchSyncedTicket.execute(patchInput());
    const auditCount = h.store.auditLogs.length;

    const replay = await h.patchSyncedTicket.execute(patchInput());

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.ticket.updatedAt).toBe(first.ticket.updatedAt);
    expect(h.store.auditLogs).toHaveLength(auditCount);
  });

  it('rejects a different boardedAt on an already boarded ticket', async () => {
    await h.patchSyncedTicket.execute(patchInput());
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ mutation: { boardedAt: '2030-01-15T10:06:00.000Z' } })),
      'TICKET_ALREADY_BOARDED',
    );
  });

  it('rejects stale versions and foreign terminals with deterministic codes', async () => {
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ mutation: { baseUpdatedAt: '2030-01-15T09:59:59.000Z' } })),
      'SYNC_VERSION_CONFLICT',
    );
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ terminalId: 'CAJA-02' })),
      'SYNC_TERMINAL_MISMATCH',
    );
    expect(h.store.tickets[0]?.status).toBe('ACTIVE');
    expect(h.store.auditLogs).toHaveLength(0);
  });

  it('enforces role, active user, tenant and schema validation', async () => {
    await expectDomainError(h.patchSyncedTicket.execute(patchInput({ actorUserId: DRIVER_ID })), 'FORBIDDEN_ROLE');
    await expectDomainError(h.patchSyncedTicket.execute(patchInput({ actorUserId: INACTIVE_USER_ID })), 'USER_INACTIVE');
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ tenantId: OTHER_TENANT_ID, actorUserId: DISPATCHER_ID })),
      'USER_NOT_FOUND',
    );
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ mutation: { ticketId: 'missing-ticket' } })),
      'NOT_FOUND',
    );
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ mutation: { boardedAt: 'not-a-date' } })),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.patchSyncedTicket.execute(patchInput({ terminalId: 'bad terminal' })),
      'VALIDATION_ERROR',
    );
    expect(h.store.tickets[0]?.status).toBe('ACTIVE');
  });

  it('advances updatedAt at least 1ms when wall clock does not move', async () => {
    const sameNow = h.now().toISOString();
    h.store.tickets[0] = makeTicket(h, { createdAt: sameNow, updatedAt: sameNow });
    const result = await h.patchSyncedTicket.execute(
      patchInput({ mutation: { baseUpdatedAt: sameNow } }),
    );
    expect(Date.parse(result.ticket.updatedAt)).toBe(Date.parse(sameNow) + 1);
  });

  it('rejects modifying a cancelled ticket', async () => {
    h.store.tickets[0] = makeTicket(h, { status: 'CANCELLED', deletedAt: h.now().toISOString() });
    await expectDomainError(h.patchSyncedTicket.execute(patchInput()), 'TICKET_CANCELLED');
  });
});

describe('DeleteSyncedTicketUseCase', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = makeHarness();
    h.store.tickets.push(makeTicket(h));
  });

  it('soft-deletes an own active ticket with a tombstone and audit trail', async () => {
    const result = await h.deleteSyncedTicket.execute(deleteInput());

    expect(result.replayed).toBe(false);
    expect(result.ticket).toMatchObject({
      status: 'CANCELLED',
      deletedAt: result.ticket.updatedAt,
    });
    expect(h.store.tickets[0]).toMatchObject({ status: 'CANCELLED', deletedAt: result.ticket.updatedAt });
    const audit = h.store.auditLogs.find((entry) => entry.action === SYNC_MUTATION_AUDIT_ACTIONS.ticketCancelled);
    expect(JSON.parse(audit!.metadataJson)).toEqual({
      ticketId: 'pos-ticket-1',
      tripId: TRIP_FIXED_ID,
      terminalId: TERMINAL_ID,
      folio: 'URB-TERM-01-2030-000001',
      seatNumber: 1,
    });
  });

  it('replays an already deleted ticket even with a stale baseUpdatedAt', async () => {
    const first = await h.deleteSyncedTicket.execute(deleteInput());
    const replay = await h.deleteSyncedTicket.execute(
      deleteInput({ mutation: { baseUpdatedAt: '2030-01-15T09:00:00.000Z' } }),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.ticket).toEqual(first.ticket);
    expect(h.store.auditLogs).toHaveLength(1);
  });

  it('rejects cancelling boarded tickets, foreign terminals and stale versions', async () => {
    h.store.tickets.push(makeTicket(h, { id: 'boarded-ticket', status: 'BOARDED', boardedAt: h.now().toISOString() }));

    await expectDomainError(
      h.deleteSyncedTicket.execute(deleteInput({ mutation: { ticketId: 'boarded-ticket' } })),
      'TICKET_ALREADY_BOARDED',
    );
    await expectDomainError(
      h.deleteSyncedTicket.execute(deleteInput({ terminalId: 'CAJA-02' })),
      'SYNC_TERMINAL_MISMATCH',
    );
    await expectDomainError(
      h.deleteSyncedTicket.execute(deleteInput({ mutation: { baseUpdatedAt: '2030-01-15T09:00:00.000Z' } })),
      'SYNC_VERSION_CONFLICT',
    );
    expect(h.store.tickets.find((ticket) => ticket.id === 'pos-ticket-1')?.deletedAt).toBeNull();
  });

  it('requires an authorized active actor', async () => {
    await expectDomainError(h.deleteSyncedTicket.execute(deleteInput({ actorUserId: DRIVER_ID })), 'FORBIDDEN_ROLE');
    await expectDomainError(
      h.deleteSyncedTicket.execute(deleteInput({ actorUserId: INACTIVE_USER_ID })),
      'USER_INACTIVE',
    );
  });
});

describe('ListTicketChangesUseCase', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = makeHarness();
    h.store.tickets.push(makeTicket(h, { id: 'ticket-a', updatedAt: '2030-01-15T10:00:00.000Z' }));
    h.store.tickets.push(makeTicket(h, { id: 'ticket-b', updatedAt: '2030-01-15T10:00:00.000Z' }));
    h.store.tickets.push(makeTicket(h, { id: 'ticket-c', updatedAt: '2030-01-15T10:01:00.000Z' }));
    h.store.tickets.push(
      makeTicket(h, {
        id: 'ticket-deleted',
        status: 'CANCELLED',
        deletedAt: '2030-01-15T10:02:00.000Z',
        updatedAt: '2030-01-15T10:02:00.000Z',
      }),
    );
    h.store.tickets.push(
      makeTicket(h, {
        id: 'ticket-other-tenant',
        tenantId: OTHER_TENANT_ID,
        updatedAt: '2030-01-15T10:03:00.000Z',
      }),
    );
  });

  it('returns tenant-scoped rows including tombstones in (updatedAt, id) order', async () => {
    const page = await h.listTicketChanges.execute({ tenantId: TENANT_ID, actorUserId: DISPATCHER_ID, since: null, limit: 100 });
    expect(page.tickets.map((ticket) => ticket.id)).toEqual([
      'ticket-a',
      'ticket-b',
      'ticket-c',
      'ticket-deleted',
    ]);
    expect(page.tickets.find((ticket) => ticket.id === 'ticket-deleted')?.deletedAt).toBe('2030-01-15T10:02:00.000Z');
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toEqual({ updatedAt: '2030-01-15T10:02:00.000Z', id: 'ticket-deleted' });
  });

  it('paginates deterministically with keyset cursor across equal timestamps', async () => {
    const first = await h.listTicketChanges.execute({ tenantId: TENANT_ID, actorUserId: DISPATCHER_ID, since: null, limit: 1 });
    expect(first.tickets.map((ticket) => ticket.id)).toEqual(['ticket-a']);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual({ updatedAt: '2030-01-15T10:00:00.000Z', id: 'ticket-a' });

    const second = await h.listTicketChanges.execute({
      tenantId: TENANT_ID,
      actorUserId: DISPATCHER_ID,
      since: first.nextCursor,
      limit: 1,
    });
    expect(second.tickets.map((ticket) => ticket.id)).toEqual(['ticket-b']);

    const third = await h.listTicketChanges.execute({
      tenantId: TENANT_ID,
      actorUserId: DISPATCHER_ID,
      since: second.nextCursor,
      limit: 2,
    });
    expect(third.tickets.map((ticket) => ticket.id)).toEqual(['ticket-c', 'ticket-deleted']);
    expect(third.hasMore).toBe(false);
  });

  it('returns the previous cursor and no rows when nothing changed', async () => {
    const cursor = { updatedAt: '2030-01-15T10:02:00.000Z', id: 'ticket-deleted' };
    const page = await h.listTicketChanges.execute({
      tenantId: TENANT_ID,
      actorUserId: DISPATCHER_ID,
      since: cursor,
      limit: 10,
    });
    expect(page.tickets).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toEqual(cursor);
  });

  it('refuses unauthorized, inactive or cross-tenant actors and invalid limits', async () => {
    await expectDomainError(
      h.listTicketChanges.execute({ tenantId: TENANT_ID, actorUserId: DRIVER_ID, since: null, limit: 10 }),
      'FORBIDDEN_ROLE',
    );
    await expectDomainError(
      h.listTicketChanges.execute({ tenantId: TENANT_ID, actorUserId: INACTIVE_USER_ID, since: null, limit: 10 }),
      'USER_INACTIVE',
    );
    await expectDomainError(
      h.listTicketChanges.execute({
        tenantId: OTHER_TENANT_ID,
        actorUserId: DISPATCHER_ID,
        since: null,
        limit: 10,
      }),
      'USER_NOT_FOUND',
    );
    await expectDomainError(
      h.listTicketChanges.execute({
        tenantId: TENANT_ID,
        actorUserId: DISPATCHER_ID,
        since: null,
        limit: 0,
      } as unknown as ListTicketChangesInput),
      'VALIDATION_ERROR',
    );
  });
});
