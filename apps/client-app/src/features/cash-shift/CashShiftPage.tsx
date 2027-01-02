import {
  buildCashShiftCsv,
  formatCentsMxn,
  PAYMENT_METHOD_LABELS,
  PAYMENT_METHODS,
  type CashShift,
  type ShiftOutcome,
} from '@urbanti/shared-domain';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  History,
  Printer,
  Receipt,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { DEFAULT_TENANT_ID } from '@/app/container';
import { useServices } from '@/app/services-context';
import { runAutoBackupAfterShiftClose } from '@/backup/auto-backup';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Label, Textarea } from '@/components/ui/input';
import { findOpenShift, listOperators, listShifts, loadTenant } from '@/db/queries';
import { usePrinter } from '@/hardware/printer/printer-context';
import { parseMxnToCents, parseMxnToCentsStrict } from '@/infra/money-input';
import { cn } from '@/lib/cn';
import { describeError } from '@/lib/error-messages';
import { useSessionStore } from '@/store/session-store';
import { OpenShiftPanel } from './OpenShiftPanel';
import { formatShiftReportLines, type ShiftReportView } from './report-format';

function centsToInput(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('es-MX', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function outcomeLabel(outcome: ShiftOutcome): string {
  return outcome === 'BALANCED' ? 'Cuadrado' : outcome === 'OVER' ? 'Sobrante' : 'Faltante';
}

function outcomeVariant(outcome: ShiftOutcome): BadgeProps['variant'] {
  return outcome === 'BALANCED' ? 'success' : outcome === 'OVER' ? 'warning' : 'destructive';
}

function shiftStatusBadge(shift: CashShift) {
  return shift.closedAt ? (
    <Badge variant="neutral">Cerrado · Z</Badge>
  ) : (
    <Badge variant="success">Abierto · X</Badge>
  );
}

export function CashShiftPage() {
  const services = useServices();
  const queryClient = useQueryClient();
  const { printer } = usePrinter();
  const { session, terminalId } = useSessionStore();
  const tenantId = session?.tenantId ?? DEFAULT_TENANT_ID;
  const operatorUserId = session?.userId ?? '';

  const [selectedShiftId, setSelectedShiftId] = useState<string | null>(null);
  const [declaredInput, setDeclaredInput] = useState('');
  const [declaredTouched, setDeclaredTouched] = useState(false);
  const [notes, setNotes] = useState('');
  const [closeError, setCloseError] = useState<string | null>(null);
  const [printMessage, setPrintMessage] = useState<string | null>(null);
  const [backupMessage, setBackupMessage] = useState<string | null>(null);
  const [lastClosedId, setLastClosedId] = useState<string | null>(null);

  const openShiftQuery = useQuery({
    queryKey: ['openShift', tenantId, terminalId],
    queryFn: () => findOpenShift(services.db, tenantId, terminalId),
    refetchInterval: 15_000,
  });
  const shiftsQuery = useQuery({
    queryKey: ['shifts', tenantId, terminalId],
    queryFn: () => listShifts(services.db, tenantId, 50),
    refetchInterval: 30_000,
  });
  const operatorsQuery = useQuery({
    queryKey: ['operators', tenantId],
    queryFn: () => listOperators(services.db, tenantId),
    staleTime: 60_000,
  });
  const tenantQuery = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => loadTenant(services.db, tenantId),
    staleTime: 5 * 60_000,
  });

  const openShift = openShiftQuery.data ?? null;
  const shifts = useMemo(() => shiftsQuery.data ?? [], [shiftsQuery.data]);
  const operators = operatorsQuery.data ?? [];

  useEffect(() => {
    if (shiftsQuery.isLoading || openShiftQuery.isLoading) return;
    if (selectedShiftId && shifts.some((shift) => shift.id === selectedShiftId)) return;
    const next = openShift?.id ?? shifts[0]?.id ?? null;
    setSelectedShiftId(next);
    setDeclaredTouched(false);
    setCloseError(null);
    setNotes('');
  }, [shifts, openShift, shiftsQuery.isLoading, openShiftQuery.isLoading, selectedShiftId]);

  const selectedShiftSummary = shifts.find((shift) => shift.id === selectedShiftId) ?? null;
  const selectedIsOpen = selectedShiftSummary ? selectedShiftSummary.closedAt === null : false;

  const reportQuery = useQuery({
    queryKey: ['shiftReport', tenantId, selectedShiftId],
    enabled: Boolean(selectedShiftId),
    queryFn: () => services.getCashShiftReport.execute({ tenantId, shiftId: selectedShiftId ?? '' }),
    refetchInterval: selectedIsOpen ? 15_000 : false,
  });
  const report: ShiftReportView | null = reportQuery.data ?? null;

  useEffect(() => {
    if (!report || report.shift.closedAt !== null) return;
    if (declaredTouched) return;
    setDeclaredInput(centsToInput(report.expectedCashCents));
  }, [report, declaredTouched]);

  const declaredCents = parseMxnToCents(declaredInput);
  const previewDifference =
    report && report.shift.closedAt === null && declaredCents !== null ? declaredCents - report.expectedCashCents : null;
  const previewOutcome: ShiftOutcome | null =
    previewDifference === null ? null : previewDifference === 0 ? 'BALANCED' : previewDifference > 0 ? 'OVER' : 'SHORT';

  const closeMutation = useMutation({
    mutationFn: async () => {
      if (!report) throw new Error('No hay un corte seleccionado');
      const declaredCashCents = parseMxnToCentsStrict(declaredInput, 'Efectivo declarado');
      return services.closeCashShift.execute({
        tenantId,
        shiftId: report.shift.id,
        userId: operatorUserId,
        declaredCashCents,
        notes: notes.trim().length > 0 ? notes.trim() : null,
      });
    },
    onSuccess: async (closedReport) => {
      setCloseError(null);
      setDeclaredTouched(false);
      setNotes('');
      setBackupMessage(null);
      setLastClosedId(closedReport.shift.id);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['openShift'] }),
        queryClient.invalidateQueries({ queryKey: ['shifts'] }),
        queryClient.invalidateQueries({ queryKey: ['shiftReport'] }),
        queryClient.invalidateQueries({ queryKey: ['tripBoard'] }),
      ]);
      // Deterministic Z-close backup: saved to local/USB/external storage; never blocks the close.
      const outcome = await runAutoBackupAfterShiftClose({
        backupService: services.backup,
        platform: services.backupPlatform,
        markCashShiftBackup: services.markCashShiftBackup,
        tenantId,
        shiftId: closedReport.shift.id,
        userId: operatorUserId,
      });
      if (outcome.saved) {
        setBackupMessage(`Respaldo automático del corte Z guardado como ${outcome.fileName}.`);
      } else if (outcome.cancelled) {
        setBackupMessage('Respaldo automático del corte Z cancelado. Puedes exportarlo desde la sección Respaldos.');
      } else {
        setBackupMessage(`Aviso de respaldo: ${outcome.error ?? 'no se pudo generar el respaldo automático del corte Z.'}`);
      }
      await queryClient.invalidateQueries({ queryKey: ['shifts'] });
    },
    onError: (cause) => setCloseError(describeError(cause)),
  });

  const operatorNameFor = (userId: string) => operators.find((operator) => operator.id === userId)?.fullName ?? 'Operador';

  const reportLines = useMemo(() => {
    if (!report) return [];
    return formatShiftReportLines(report, {
      tenantName: tenantQuery.data?.commercialName ?? 'UrbanTi',
      operatorName: operatorNameFor(report.shift.userId),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, tenantQuery.data?.commercialName, operators]);

  const handlePrintReport = async () => {
    if (!report) return;
    const kind = report.shift.closedAt ? 'Z' : 'X';
    const outcome = await printer.printReport(`CORTE ${kind} · ${report.shift.terminalId}`, reportLines);
    setPrintMessage(
      outcome.printed
        ? 'Corte enviado a impresión.'
        : `No se pudo imprimir el corte: ${outcome.reason}`,
    );
  };

  const handleDownloadCsv = () => {
    if (!report) return;
    const csv = buildCashShiftCsv(report);
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const stamp = report.shift.openedAt.slice(0, 10);
    const safeTerminal = report.shift.terminalId.replace(/[^a-zA-Z0-9_-]/g, '_');
    anchor.href = url;
    anchor.download = `corte-${safeTerminal}-${stamp}-${report.shift.id.slice(-6)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleSelectShift = (shiftId: string) => {
    setSelectedShiftId(shiftId);
    setDeclaredTouched(false);
    setDeclaredInput('');
    setNotes('');
    setCloseError(null);
    setPrintMessage(null);
  };

  const isClosedView = report ? report.shift.closedAt !== null : false;
  const reconciliation = report?.reconciliation ?? null;
  const showJustClosedBanner = Boolean(lastClosedId && report && report.shift.id === lastClosedId && report.shift.closedAt);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Corte de caja</h1>
          <p className="text-sm text-muted-foreground">
            Reporte X del turno abierto, arqueo de efectivo y reporte Z al cerrar. Todo se calcula en el terminal, sin internet.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="neutral">Terminal {terminalId}</Badge>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: ['openShift'] });
              void queryClient.invalidateQueries({ queryKey: ['shifts'] });
              void queryClient.invalidateQueries({ queryKey: ['shiftReport'] });
            }}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', (reportQuery.isFetching || shiftsQuery.isFetching) && 'animate-spin')} />
            Actualizar
          </Button>
        </div>
      </div>

      <div className="grid items-start gap-5 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="space-y-4">
          {!openShift && !openShiftQuery.isLoading ? <OpenShiftPanel compact /> : null}

          <Card>
            <CardHeader>
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-muted-foreground" />
                <CardTitle>Historial de turnos</CardTitle>
              </div>
              <CardDescription>Selecciona un corte para consultar su reporte X o Z.</CardDescription>
            </CardHeader>
            <CardContent className="max-h-[520px] space-y-2 overflow-y-auto scrollbar-thin">
              {shiftsQuery.isLoading ? (
                <div className="space-y-2">
                  {[0, 1, 2].map((index) => (
                    <div key={index} className="h-16 animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
              ) : shifts.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-sm text-muted-foreground">
                  Aún no hay turnos registrados en esta terminal.
                </p>
              ) : (
                shifts.map((shift) => {
                  const selected = shift.id === selectedShiftId;
                  const diff =
                    shift.expectedCashCents !== null && shift.declaredCashCents !== null
                      ? shift.declaredCashCents - shift.expectedCashCents
                      : null;
                  return (
                    <button
                      key={shift.id}
                      type="button"
                      onClick={() => handleSelectShift(shift.id)}
                      aria-pressed={selected}
                      className={cn(
                        'w-full rounded-lg border px-3 py-2.5 text-left transition-colors',
                        selected
                          ? 'border-primary bg-primary-soft/60 ring-1 ring-primary'
                          : 'border-border bg-card hover:border-primary/40 hover:bg-muted/50',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold">{formatDateTime(shift.openedAt)}</span>
                        {shiftStatusBadge(shift)}
                      </div>
                      <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
                        <span>Fondo {formatCentsMxn(shift.openingCashCents)}</span>
                        {diff !== null ? (
                          <span
                            className={cn(
                              'tabular font-semibold',
                              diff === 0 ? 'text-success' : diff > 0 ? 'text-amber-700' : 'text-destructive',
                            )}
                          >
                            {diff > 0 ? '+' : ''}
                            {formatCentsMxn(diff)}
                          </span>
                        ) : (
                          <span className="font-medium text-green-700">En curso</span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </CardContent>
          </Card>
        </div>

        <div className="min-w-0 space-y-4">
          {!report && reportQuery.isLoading ? (
            <Card>
              <CardContent className="space-y-3 py-6">
                <div className="h-6 w-48 animate-pulse rounded bg-muted" />
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {[0, 1, 2, 3].map((index) => (
                    <div key={index} className="h-20 animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
                <div className="h-40 animate-pulse rounded-lg bg-muted" />
              </CardContent>
            </Card>
          ) : reportQuery.isError ? (
            <Card className="border-red-200">
              <CardContent className="flex items-start gap-3 py-5 text-sm text-red-800">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
                <div>
                  <div className="font-semibold">No se pudo cargar el corte</div>
                  <p>{describeError(reportQuery.error)}</p>
                </div>
              </CardContent>
            </Card>
          ) : !report ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 px-6 py-14 text-center">
                <span className="grid h-12 w-12 place-items-center rounded-xl bg-muted text-muted-foreground">
                  <Receipt className="h-6 w-6" />
                </span>
                <div>
                  <div className="text-base font-semibold">Sin turno seleccionado</div>
                  <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                    Abre un turno de caja para comenzar a vender boletos; aquí verás el corte X en vivo y podrás cerrar el turno
                    con arqueo para generar el corte Z.
                  </p>
                </div>
              </CardContent>
            </Card>
          ) : (
            <>
              {showJustClosedBanner ? (
                <div className="flex items-start gap-3 rounded-xl border border-green-200 bg-success-soft px-4 py-3 text-sm text-green-900">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" />
                  <div>
                    <div className="font-semibold">Turno cerrado y reporte Z generado</div>
                    <p>
                      El arqueo quedó registrado. Ya puedes abrir un nuevo turno para continuar vendiendo.
                    </p>
                  </div>
                </div>
              ) : null}

              <Card>
                <CardHeader className="gap-2">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle>
                          {isClosedView ? 'Reporte Z · Turno cerrado' : 'Reporte X · Turno abierto'}
                        </CardTitle>
                        {shiftStatusBadge(report.shift)}
                      </div>
                      <CardDescription className="mt-1">
                        {report.shift.terminalId} · Operador {operatorNameFor(report.shift.userId)} · Apertura{' '}
                        {formatDateTime(report.shift.openedAt)}
                        {report.shift.closedAt ? ` · Cierre ${formatDateTime(report.shift.closedAt)}` : ''}
                      </CardDescription>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" size="sm" onClick={handleDownloadCsv}>
                        <Download className="h-4 w-4" />
                        CSV
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => void handlePrintReport()}>
                        <Printer className="h-4 w-4" />
                        Imprimir corte
                      </Button>
                    </div>
                  </div>
                  {printMessage ? (
                    <p role="status" className="rounded-lg bg-muted px-3 py-2 text-xs font-medium text-muted-foreground">
                      {printMessage}
                    </p>
                  ) : null}
                  {backupMessage ? (
                    <p role="status" className="rounded-lg bg-muted px-3 py-2 text-xs font-medium text-muted-foreground">
                      {backupMessage}
                    </p>
                  ) : null}
                </CardHeader>
                <CardContent className="space-y-5">
                  <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                    <div className="rounded-xl border border-border bg-muted/40 p-4">
                      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Total vendido</div>
                      <div className="tabular mt-1 text-2xl font-bold">{formatCentsMxn(report.summary.totalSalesCents)}</div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {report.summary.ticketCount} {report.summary.ticketCount === 1 ? 'boleto pagado' : 'boletos pagados'}
                      </div>
                    </div>
                    <div className="rounded-xl border border-border bg-muted/40 p-4">
                      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Ventas en efectivo</div>
                      <div className="tabular mt-1 text-2xl font-bold">{formatCentsMxn(report.summary.cashSalesCents)}</div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {report.summary.byPaymentMethod.CASH.count} operaciones
                      </div>
                    </div>
                    <div className="rounded-xl border border-border bg-muted/40 p-4">
                      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Fondo inicial</div>
                      <div className="tabular mt-1 text-2xl font-bold">{formatCentsMxn(report.shift.openingCashCents)}</div>
                      <div className="mt-1 text-xs text-muted-foreground">Efectivo en caja al abrir</div>
                    </div>
                    <div className="rounded-xl border border-primary/30 bg-primary-soft/50 p-4">
                      <div className="text-xs font-semibold uppercase tracking-wide text-blue-900/70">
                        Efectivo esperado en caja
                      </div>
                      <div className="tabular mt-1 text-2xl font-extrabold text-blue-950">
                        {formatCentsMxn(report.expectedCashCents)}
                      </div>
                      <div className="mt-1 text-xs text-blue-900/70">Fondo + ventas en efectivo</div>
                    </div>
                  </div>

                  {reconciliation ? (
                    <div
                      className={cn(
                        'grid gap-3 rounded-xl border p-4 sm:grid-cols-3',
                        reconciliation.outcome === 'BALANCED'
                          ? 'border-green-200 bg-success-soft/60'
                          : reconciliation.outcome === 'OVER'
                            ? 'border-amber-200 bg-warning-soft/60'
                            : 'border-red-200 bg-destructive-soft/60',
                      )}
                    >
                      <div>
                        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          Efectivo declarado (arqueo)
                        </div>
                        <div className="tabular mt-1 text-xl font-bold">
                          {formatCentsMxn(reconciliation.declaredCashCents)}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Diferencia</div>
                        <div className="tabular mt-1 text-xl font-bold">
                          {reconciliation.differenceCents > 0 ? '+' : ''}
                          {formatCentsMxn(reconciliation.differenceCents)}
                        </div>
                      </div>
                      <div className="flex items-center sm:justify-end">
                        <Badge variant={outcomeVariant(reconciliation.outcome)} className="px-3 py-1 text-sm">
                          {reconciliation.outcome === 'BALANCED' ? (
                            <CheckCircle2 className="h-4 w-4" />
                          ) : reconciliation.outcome === 'OVER' ? (
                            <AlertTriangle className="h-4 w-4" />
                          ) : (
                            <XCircle className="h-4 w-4" />
                          )}
                          {outcomeLabel(reconciliation.outcome)}
                        </Badge>
                      </div>
                      {report.shift.notes ? (
                        <div className="sm:col-span-3 text-sm text-muted-foreground">
                          <span className="font-semibold text-foreground">Notas: </span>
                          {report.shift.notes}
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="rounded-xl border border-border">
                      <div className="border-b border-border px-4 py-3 text-sm font-semibold">Desglose por método de pago</div>
                      <div className="divide-y divide-border">
                        {PAYMENT_METHODS.map((method) => {
                          const bucket = report.summary.byPaymentMethod[method];
                          return (
                            <div key={method} className="flex items-center justify-between px-4 py-2.5 text-sm">
                              <span className="flex items-center gap-2">
                                <span
                                  className={cn(
                                    'inline-block h-2 w-2 rounded-full',
                                    bucket.count > 0 ? 'bg-primary' : 'bg-slate-300',
                                  )}
                                />
                                {PAYMENT_METHOD_LABELS[method]}
                                <span className="text-xs text-muted-foreground">({bucket.count})</span>
                              </span>
                              <span className="tabular font-semibold">{formatCentsMxn(bucket.totalCents)}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {!isClosedView ? (
                      <div className="rounded-xl border border-primary/30 bg-card p-4">
                        <div className="text-sm font-semibold">Cerrar turno y generar reporte Z</div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          Cuenta el efectivo físico en caja y captura el total. La diferencia queda registrada en el corte y en la
                          bitácora de auditoría.
                        </p>
                        <div className="mt-3 space-y-3">
                          <div className="space-y-1.5">
                            <Label htmlFor="declared-cash">Efectivo declarado en caja (MXN)</Label>
                            <Input
                              id="declared-cash"
                              inputMode="decimal"
                              value={declaredInput}
                              onChange={(event) => {
                                setDeclaredTouched(true);
                                setDeclaredInput(event.target.value);
                                setCloseError(null);
                              }}
                              aria-invalid={declaredInput.length > 0 && declaredCents === null}
                              className="text-lg font-semibold tabular"
                            />
                            {declaredInput.length === 0 ? (
                              <p className="text-xs text-muted-foreground">
                                Esperado: {formatCentsMxn(report.expectedCashCents)}
                              </p>
                            ) : declaredCents === null ? (
                              <p className="text-xs font-medium text-destructive">Captura un monto válido con hasta 2 decimales.</p>
                            ) : previewOutcome && previewDifference !== null ? (
                              <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="text-muted-foreground">Diferencia:</span>
                                <span
                                  className={cn(
                                    'tabular font-semibold',
                                    previewOutcome === 'BALANCED'
                                      ? 'text-success'
                                      : previewOutcome === 'OVER'
                                        ? 'text-amber-700'
                                        : 'text-destructive',
                                  )}
                                >
                                  {previewDifference > 0 ? '+' : ''}
                                  {formatCentsMxn(previewDifference)}
                                </span>
                                <Badge variant={outcomeVariant(previewOutcome)}>{outcomeLabel(previewOutcome)}</Badge>
                              </div>
                            ) : null}
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor="shift-notes">Notas del corte (opcional)</Label>
                            <Textarea
                              id="shift-notes"
                              maxLength={500}
                              placeholder="Ej. faltante por cambio no registrado, billete dañado…"
                              value={notes}
                              onChange={(event) => setNotes(event.target.value)}
                            />
                          </div>
                          {closeError ? (
                            <div role="alert" className="rounded-lg border border-red-200 bg-destructive-soft px-3 py-2 text-sm font-medium text-red-800">
                              {closeError}
                            </div>
                          ) : null}
                          <Button
                            variant="destructive"
                            className="w-full"
                            disabled={closeMutation.isPending || declaredCents === null}
                            onClick={() => closeMutation.mutate()}
                          >
                            {closeMutation.isPending ? 'Cerrando turno…' : 'Cerrar turno y generar Z'}
                          </Button>
                          {openShift && report.shift.id === openShift.id ? (
                            <p className="text-center text-[11px] text-muted-foreground">
                              Al cerrar, la terminal {terminalId} dejará de aceptar ventas hasta abrir un nuevo turno.
                            </p>
                          ) : (
                            <p className="text-center text-[11px] text-muted-foreground">
                              Este turno ya no es el turno abierto de la terminal.
                            </p>
                          )}
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-xl border border-border bg-muted/30 p-4">
                        <div className="text-sm font-semibold">Resumen del arqueo</div>
                        <dl className="mt-3 space-y-2 text-sm">
                          <div className="flex justify-between">
                            <dt className="text-muted-foreground">Fondo inicial</dt>
                            <dd className="tabular font-medium">{formatCentsMxn(report.shift.openingCashCents)}</dd>
                          </div>
                          <div className="flex justify-between">
                            <dt className="text-muted-foreground">+ Ventas en efectivo</dt>
                            <dd className="tabular font-medium">{formatCentsMxn(report.summary.cashSalesCents)}</dd>
                          </div>
                          <div className="flex justify-between border-t border-border pt-2">
                            <dt className="font-semibold">= Efectivo esperado</dt>
                            <dd className="tabular font-bold">{formatCentsMxn(report.expectedCashCents)}</dd>
                          </div>
                          <div className="flex justify-between">
                            <dt className="text-muted-foreground">Efectivo declarado</dt>
                            <dd className="tabular font-medium">
                              {report.shift.declaredCashCents !== null ? formatCentsMxn(report.shift.declaredCashCents) : '—'}
                            </dd>
                          </div>
                        </dl>
                      </div>
                    )}
                  </div>

                  <div className="rounded-xl border border-border">
                    <div className="flex items-center justify-between border-b border-border px-4 py-3">
                      <span className="text-sm font-semibold">Boletos del turno</span>
                      <span className="text-xs text-muted-foreground">
                        {report.tickets.length} {report.tickets.length === 1 ? 'registro' : 'registros'}
                      </span>
                    </div>
                    {report.tickets.length === 0 ? (
                      <p className="px-4 py-8 text-center text-sm text-muted-foreground">
                        Aún no hay boletos vendidos en este turno.
                      </p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[640px] text-left text-sm">
                          <thead className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                            <tr>
                              <th className="px-4 py-2 font-semibold">Folio</th>
                              <th className="px-4 py-2 font-semibold">Hora</th>
                              <th className="px-4 py-2 font-semibold">Asiento</th>
                              <th className="px-4 py-2 font-semibold">Pasajero</th>
                              <th className="px-4 py-2 font-semibold">Método</th>
                              <th className="px-4 py-2 text-right font-semibold">Importe</th>
                              <th className="px-4 py-2 font-semibold">Estado</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-border">
                            {report.tickets.map((ticket) => {
                              const cancelled = ticket.status === 'CANCELLED' || ticket.paymentStatus === 'REFUNDED';
                              return (
                                <tr key={ticket.id} className={cn(cancelled && 'text-muted-foreground line-through')}>
                                  <td className="px-4 py-2 font-mono text-xs font-semibold">{ticket.folio}</td>
                                  <td className="px-4 py-2 text-xs text-muted-foreground">
                                    {new Date(ticket.createdAt).toLocaleTimeString('es-MX', {
                                      hour: '2-digit',
                                      minute: '2-digit',
                                    })}
                                  </td>
                                  <td className="px-4 py-2 font-semibold">A{ticket.seatNumber}</td>
                                  <td className="px-4 py-2">{ticket.passengerName}</td>
                                  <td className="px-4 py-2 text-xs">{PAYMENT_METHOD_LABELS[ticket.paymentMethod]}</td>
                                  <td className="tabular px-4 py-2 text-right font-semibold">{formatCentsMxn(ticket.priceCents)}</td>
                                  <td className="px-4 py-2">
                                    <Badge variant={ticket.paymentStatus === 'PAID' && !cancelled ? 'success' : 'neutral'}>
                                      {cancelled ? 'Cancelado' : ticket.paymentStatus === 'PAID' ? 'Pagado' : ticket.paymentStatus}
                                    </Badge>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
