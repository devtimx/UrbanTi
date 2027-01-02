import {
  buildCashShiftReport,
  reconcileCashShift,
  summarizeShiftSales,
  type CashShiftReport,
  type CashShiftReconciliation,
  type ShiftSalesSummary,
} from '../cash-shift';
import { DomainError } from '../errors';
import type { Clock, DomainEvent, EventBus, IdGenerator, Repositories, UnitOfWork } from '../ports';
import {
  closeCashShiftInputSchema,
  getCashShiftReportInputSchema,
  markCashShiftBackupInputSchema,
  openCashShiftInputSchema,
  parseWithSchema,
  type CloseCashShiftInput,
  type GetCashShiftReportInput,
  type MarkCashShiftBackupInput,
  type OpenCashShiftInput,
} from '../schemas';
import type { CashShift, Ticket } from '../types';
import { assertActiveUserWithRole, publishAfterCommit } from './shared';

export interface CashShiftDeps {
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  events?: EventBus;
}

export interface GetCashShiftReportResult {
  shift: CashShift;
  summary: ShiftSalesSummary;
  expectedCashCents: number;
  reconciliation: CashShiftReconciliation | null;
  tickets: Ticket[];
}

export class OpenCashShiftUseCase {
  constructor(private readonly deps: CashShiftDeps) {}

  async execute(rawInput: OpenCashShiftInput): Promise<CashShift> {
    const input = parseWithSchema(openCashShiftInputSchema, rawInput);
    let event: DomainEvent | null = null;

    const shift = await this.deps.uow.transaction(async (repos) => {
      const nowIso = this.deps.clock.now().toISOString();
      const user = await repos.users.findById(input.tenantId, input.userId);
      const actor = assertActiveUserWithRole(user, ['OWNER', 'DISPATCHER']);

      const open = await repos.cashShifts.findOpenByTerminal(input.tenantId, input.terminalId);
      if (open) {
        throw new DomainError('SHIFT_ALREADY_OPEN', 'There is already an open cash shift for this terminal', {
          shiftId: open.id,
        });
      }

      let branchId: string | null = null;
      if (input.branchId) {
        const branch = await repos.branches.findById(input.tenantId, input.branchId);
        if (!branch || !branch.isActive) {
          throw new DomainError('NOT_FOUND', 'Branch for this cash shift was not found');
        }
        branchId = branch.id;
      } else {
        const branchByCode = await repos.branches.findByCode(input.tenantId, input.terminalId);
        branchId = branchByCode?.id ?? null;
      }

      const shift: CashShift = {
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        branchId,
        terminalId: input.terminalId,
        userId: actor.id,
        openedAt: nowIso,
        closedAt: null,
        openingCashCents: input.openingCashCents,
        expectedCashCents: null,
        declaredCashCents: null,
        backupExported: false,
        notes: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        deletedAt: null,
      };
      await repos.cashShifts.insert(shift);
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: 'cash_shift.opened',
        entityType: 'cash_shift',
        entityId: shift.id,
        metadataJson: JSON.stringify({
          terminalId: input.terminalId,
          branchId,
          openingCashCents: input.openingCashCents,
        }),
        createdAt: nowIso,
      });
      event = {
        type: 'cash_shift.opened',
        occurredAt: nowIso,
        tenantId: input.tenantId,
        shiftId: shift.id,
        terminalId: shift.terminalId,
        openingCashCents: shift.openingCashCents,
      };
      return shift;
    });

    await publishAfterCommit(this.deps.events, event ? [event] : []);
    return shift;
  }
}

export class CloseCashShiftUseCase {
  constructor(private readonly deps: CashShiftDeps) {}

  async execute(rawInput: CloseCashShiftInput): Promise<CashShiftReport> {
    const input = parseWithSchema(closeCashShiftInputSchema, rawInput);
    let event: DomainEvent | null = null;

    const report = await this.deps.uow.transaction(async (repos) => {
      const nowIso = this.deps.clock.now().toISOString();
      const user = await repos.users.findById(input.tenantId, input.userId);
      const actor = assertActiveUserWithRole(user, ['OWNER', 'DISPATCHER']);

      const shift = await repos.cashShifts.findById(input.tenantId, input.shiftId);
      if (!shift) throw new DomainError('NOT_FOUND', 'Cash shift was not found');
      if (shift.closedAt !== null) {
        throw new DomainError('SHIFT_ALREADY_CLOSED', 'Cash shift is already closed');
      }

      const tickets = await repos.tickets.findByShiftId(input.tenantId, shift.id);
      const summary = summarizeShiftSales(tickets);
      const reconciliation = reconcileCashShift({
        openingCashCents: shift.openingCashCents,
        cashSalesCents: summary.cashSalesCents,
        declaredCashCents: input.declaredCashCents,
      });

      const backupExported = input.backupExported ?? shift.backupExported;
      await repos.cashShifts.close(input.tenantId, shift.id, {
        closedAt: nowIso,
        expectedCashCents: reconciliation.expectedCashCents,
        declaredCashCents: reconciliation.declaredCashCents,
        notes: input.notes ?? null,
        backupExported,
        updatedAt: nowIso,
      });

      const closedShift: CashShift = {
        ...shift,
        closedAt: nowIso,
        expectedCashCents: reconciliation.expectedCashCents,
        declaredCashCents: reconciliation.declaredCashCents,
        notes: input.notes ?? null,
        backupExported,
        updatedAt: nowIso,
      };

      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: 'cash_shift.closed',
        entityType: 'cash_shift',
        entityId: shift.id,
        metadataJson: JSON.stringify({
          terminalId: shift.terminalId,
          expectedCashCents: reconciliation.expectedCashCents,
          declaredCashCents: reconciliation.declaredCashCents,
          differenceCents: reconciliation.differenceCents,
          outcome: reconciliation.outcome,
        }),
        createdAt: nowIso,
      });

      event = {
        type: 'cash_shift.closed',
        occurredAt: nowIso,
        tenantId: input.tenantId,
        shiftId: shift.id,
        terminalId: shift.terminalId,
        expectedCashCents: reconciliation.expectedCashCents,
        declaredCashCents: reconciliation.declaredCashCents,
        differenceCents: reconciliation.differenceCents,
        outcome: reconciliation.outcome,
      };

      return buildCashShiftReport(closedShift, tickets);
    });

    await publishAfterCommit(this.deps.events, event ? [event] : []);
    return report;
  }
}

/**
 * Records whether the deterministic local backup associated with a cash shift
 * (normally the Z close) was exported to USB/local storage. Audit-only state;
 * never affects monetary reconciliation.
 */
export class MarkCashShiftBackupUseCase {
  constructor(private readonly deps: Pick<CashShiftDeps, 'uow' | 'clock' | 'ids'>) {}

  async execute(rawInput: MarkCashShiftBackupInput): Promise<CashShift> {
    const input = parseWithSchema(markCashShiftBackupInputSchema, rawInput);
    return this.deps.uow.transaction(async (repos) => {
      const nowIso = this.deps.clock.now().toISOString();
      const actor = assertActiveUserWithRole(
        await repos.users.findById(input.tenantId, input.userId),
        ['OWNER', 'DISPATCHER'],
      );
      const shift = await repos.cashShifts.findById(input.tenantId, input.shiftId);
      if (!shift) throw new DomainError('NOT_FOUND', 'Cash shift was not found');

      await repos.cashShifts.markBackupExported(input.tenantId, shift.id, input.backupExported, nowIso);
      await repos.auditLogs.append({
        id: this.deps.ids.next(),
        tenantId: input.tenantId,
        actorUserId: actor.id,
        action: 'cash_shift.backup_exported',
        entityType: 'cash_shift',
        entityId: shift.id,
        metadataJson: JSON.stringify({ backupExported: input.backupExported, terminalId: shift.terminalId }),
        createdAt: nowIso,
      });
      return { ...shift, backupExported: input.backupExported, updatedAt: nowIso };
    });
  }
}

export class GetCashShiftReportUseCase {
  constructor(private readonly deps: Pick<CashShiftDeps, 'uow'>) {}

  /** Returns an X report preview for open shifts or the persisted Z report. */
  async execute(rawInput: GetCashShiftReportInput): Promise<GetCashShiftReportResult> {
    const input = parseWithSchema(getCashShiftReportInputSchema, rawInput);
    return this.deps.uow.read(async (repos) => {
      return this.buildReport(repos, input.tenantId, input.shiftId);
    });
  }

  private async buildReport(
    repos: Repositories,
    tenantId: string,
    shiftId: string,
  ): Promise<GetCashShiftReportResult> {
    const shift = await repos.cashShifts.findById(tenantId, shiftId);
    if (!shift) throw new DomainError('NOT_FOUND', 'Cash shift was not found');
    const tickets = await repos.tickets.findByShiftId(tenantId, shift.id);
    const summary = summarizeShiftSales(tickets);
    const preview = reconcileCashShift({
      openingCashCents: shift.openingCashCents,
      cashSalesCents: summary.cashSalesCents,
      declaredCashCents: 0,
    });

    if (shift.closedAt !== null) {
      const report = buildCashShiftReport(shift, tickets);
      return {
        shift: report.shift,
        summary: report.summary,
        expectedCashCents: report.reconciliation?.expectedCashCents ?? preview.expectedCashCents,
        reconciliation: report.reconciliation,
        tickets: report.tickets,
      };
    }

    return {
      shift,
      summary,
      expectedCashCents: preview.expectedCashCents,
      reconciliation: null,
      tickets,
    };
  }
}
