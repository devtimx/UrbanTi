import { beforeEach, describe, expect, it } from 'vitest';
import {
  DomainError,
  SYNC_CONFLICT_AUDIT_ACTIONS,
  verifyTicketQrToken,
  type ReconcileSyncedPosTicketInput,
  type Ticket,
} from '../src';
import {
  DISPATCHER_ID,
  DRIVER_ID,
  INACTIVE_USER_ID,
  OTHER_TENANT_ID,
  OWNER_ID,
  STOP_S0,
  STOP_S3,
  TENANT_ID,
  TERMINAL_ID,
  TRIP_FIXED_ID,
  makeHarness,
  newIdempotencyKey,
  saleInput,
  sellTickets,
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

function makePosTicket(h: TestHarness, overrides: Partial<Ticket> = {}): Ticket {
  const now = h.now().toISOString();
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

function uploadInput(ticket: Ticket, overrides: Record<string, unknown> = {}): ReconcileSyncedPosTicketInput {
  // Invalid variants are intentionally passed to assert runtime Zod validation.
  return {
    tenantId: TENANT_ID,
    actorUserId: DISPATCHER_ID,
    terminalId: TERMINAL_ID,
    ticket,
    ...overrides,
  } as unknown as ReconcileSyncedPosTicketInput;
}

describe('ReconcileSyncedPosTicketUseCase (offline POS priority)', () => {
  let h: TestHarness;

  beforeEach(() => {
    h = makeHarness();
  });

  async function sellOnline(seatNumber: number, overrides: Parameters<typeof saleInput>[0] = {}) {
    const tickets = await sellTickets(h, {
      ...saleInput({
        saleChannel: 'WEB_PWA',
        paymentMethod: 'MERCADOPAGO',
        seatNumbers: [seatNumber],
        originStopId: STOP_S0,
        destinationStopId: STOP_S3,
        passengerName: 'Pasajera Web Uno',
      }),
      ...overrides,
    });
    return tickets[0]!;
  }

  it('accepts the physical ticket, reassigns the online passenger in the same transaction and reissues the QR', async () => {
    const online = await sellOnline(1);
    const physical = makePosTicket(h);

    const result = await h.reconcileSyncedTicket.execute(uploadInput(physical));

    expect(result.replayed).toBe(false);
    expect(result.ticket).toEqual(physical);
    expect(result.resolutions).toEqual([
      {
        ticketId: online.id,
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);

    const storedPhysical = h.store.tickets.find((ticket) => ticket.id === physical.id);
    expect(storedPhysical).toMatchObject({ seatNumber: 1, status: 'ACTIVE', saleChannel: 'POS_OFFLINE', terminalId: TERMINAL_ID });

    const updatedOnline = h.store.tickets.find((ticket) => ticket.id === online.id)!;
    expect(updatedOnline.seatNumber).toBe(2);
    expect(updatedOnline.status).toBe('ACTIVE');
    expect(updatedOnline.qrToken).not.toBe(online.qrToken);
    const payload = await verifyTicketQrToken(updatedOnline.qrToken, h.qr);
    expect(payload).toMatchObject({
      v: 1,
      tid: TENANT_ID,
      tk: online.id,
      tr: TRIP_FIXED_ID,
      sn: 2,
      os: STOP_S0,
      ds: STOP_S3,
      folio: online.folio,
    });

    const audit = h.store.auditLogs.find((entry) => entry.action === SYNC_CONFLICT_AUDIT_ACTIONS.reassigned);
    expect(audit).toMatchObject({
      tenantId: TENANT_ID,
      actorUserId: DISPATCHER_ID,
      entityType: 'ticket',
      entityId: online.id,
    });
    expect(JSON.parse(audit!.metadataJson)).toMatchObject({
      physicalTicketId: physical.id,
      physicalFolio: physical.folio,
      tripId: TRIP_FIXED_ID,
      terminalId: TERMINAL_ID,
      previousSeatNumber: 1,
      newSeatNumber: 2,
    });

    const conflictEvents = h.events.filter((event) => event.type === 'ticket.conflict_resolved');
    expect(conflictEvents).toEqual([
      {
        type: 'ticket.conflict_resolved',
        occurredAt: h.now().toISOString(),
        tenantId: TENANT_ID,
        tripId: TRIP_FIXED_ID,
        physicalTicketId: physical.id,
        affectedTicketId: online.id,
        resolution: 'REASSIGNED',
        previousSeatNumber: 1,
        newSeatNumber: 2,
        creditCents: 0,
      },
    ]);
  });

  it('replaying the same ticket id is idempotent: no duplicate rows, audits or events', async () => {
    const online = await sellOnline(1);
    const physical = makePosTicket(h);

    const first = await h.reconcileSyncedTicket.execute(uploadInput(physical));
    expect(first.replayed).toBe(false);
    const ticketCount = h.store.tickets.length;
    const auditCount = h.store.auditLogs.length;
    const eventCount = h.events.length;

    const replay = await h.reconcileSyncedTicket.execute(uploadInput(physical));

    expect(replay.replayed).toBe(true);
    expect(replay.ticket.id).toBe(physical.id);
    expect(replay.resolutions).toEqual([]);
    expect(h.store.tickets).toHaveLength(ticketCount);
    expect(h.store.auditLogs).toHaveLength(auditCount);
    expect(h.events).toHaveLength(eventCount);
    expect(h.store.tickets.find((ticket) => ticket.id === online.id)?.seatNumber).toBe(2);
  });

  it('flags the online ticket REQUIRES_REASSIGNMENT with a credit recommendation when the vehicle is full', async () => {
    const now = h.now().toISOString();
    for (let seat = 1; seat <= 15; seat += 1) {
      h.store.tickets.push(
        makePosTicket(h, {
          id: `web-seat-${seat}`,
          saleChannel: 'WEB_PWA',
          paymentMethod: 'MERCADOPAGO',
          saleIdempotencyKey: newIdempotencyKey('web'),
          saleGroupId: `web-group-${seat}`,
          folio: `URB-WEB-2030-${String(seat).padStart(6, '0')}`,
          seatNumber: seat,
          passengerName: `Pasajera Web ${seat}`,
          terminalId: null,
          createdByUserId: null,
          createdAt: now,
        }),
      );
    }
    const physical = makePosTicket(h);

    const result = await h.reconcileSyncedTicket.execute(uploadInput(physical));

    expect(result.resolutions).toEqual([
      {
        ticketId: 'web-seat-1',
        resolution: 'REQUIRES_REASSIGNMENT',
        previousSeatNumber: 1,
        newSeatNumber: null,
        creditCents: 6000,
      },
    ]);
    const affected = h.store.tickets.find((ticket) => ticket.id === 'web-seat-1')!;
    expect(affected.status).toBe('REQUIRES_REASSIGNMENT');
    expect(affected.seatNumber).toBe(1);

    const audit = h.store.auditLogs.find(
      (entry) => entry.action === SYNC_CONFLICT_AUDIT_ACTIONS.requiresReassignment,
    );
    expect(audit).toBeDefined();
    expect(JSON.parse(audit!.metadataJson)).toMatchObject({
      physicalTicketId: physical.id,
      tripId: TRIP_FIXED_ID,
      terminalId: TERMINAL_ID,
      previousSeatNumber: 1,
      creditCents: 6000,
    });

    const evt = h.events.find((event) => event.type === 'ticket.conflict_resolved');
    expect(evt).toMatchObject({
      type: 'ticket.conflict_resolved',
      affectedTicketId: 'web-seat-1',
      resolution: 'REQUIRES_REASSIGNMENT',
      newSeatNumber: null,
      creditCents: 6000,
    });
  });

  it('enforces authorization, tenant isolation and input validation without mutating the store', async () => {
    const physical = makePosTicket(h, { seatNumber: 5 });

    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(physical, { actorUserId: DRIVER_ID })),
      'FORBIDDEN_ROLE',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(physical, { actorUserId: INACTIVE_USER_ID })),
      'USER_INACTIVE',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(
        uploadInput(makePosTicket(h, { tenantId: OTHER_TENANT_ID }), { tenantId: OTHER_TENANT_ID }),
      ),
      'USER_NOT_FOUND',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(makePosTicket(h, { tenantId: OTHER_TENANT_ID }))),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(makePosTicket(h, { terminalId: 'CAJA-99' }))),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(makePosTicket(h, { saleChannel: 'WEB_PWA' }))),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(makePosTicket(h, { paymentMethod: 'MERCADOPAGO' }))),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(makePosTicket(h, { tripId: 'missing-trip' }))),
      'TRIP_NOT_FOUND',
    );

    expect(h.store.tickets).toHaveLength(0);
    expect(h.store.auditLogs.some((entry) => entry.action.startsWith('sync.'))).toBe(false);
  });

  it('does not silently double-book two physical POS tickets on the same seat and segment', async () => {
    const existingPhysical = makePosTicket(h, { id: 'pos-existing', folio: 'URB-CAJA-02-2030-000001' });
    h.store.tickets.push(existingPhysical);

    const error = await expectDomainError(
      h.reconcileSyncedTicket.execute(uploadInput(makePosTicket(h))),
      'PHYSICAL_TICKET_CONFLICT',
    );
    expect(error.details).toMatchObject({
      incomingTicketId: 'pos-ticket-1',
      existingTicketId: 'pos-existing',
    });
    expect(h.store.tickets).toHaveLength(1);
    expect(h.store.auditLogs.some((entry) => entry.action.startsWith('sync.'))).toBe(false);
  });

  it('allows an owner to upload and skips conflict checks for adjacent non-overlapping POS legs', async () => {
    const adjacentOnline = await sellTickets(h, {
      ...saleInput({
        saleChannel: 'WEB_PWA',
        paymentMethod: 'MERCADOPAGO',
        seatNumbers: [1],
        originStopId: 'stop-s0',
        destinationStopId: 'stop-s1',
        passengerName: 'Pasajera Web Corta',
      }),
    });
    expect(adjacentOnline[0]?.folio).toBeTruthy();

    const physical = makePosTicket(h, { originStopId: 'stop-s1', destinationStopId: STOP_S3 });
    const result = await h.reconcileSyncedTicket.execute(
      uploadInput(physical, { actorUserId: OWNER_ID }),
    );

    expect(result.replayed).toBe(false);
    expect(result.resolutions).toEqual([]);
    expect(h.store.tickets.find((ticket) => ticket.id === physical.id)?.seatNumber).toBe(1);
    expect(h.store.auditLogs.some((entry) => entry.action.startsWith('sync.'))).toBe(false);
  });
});
