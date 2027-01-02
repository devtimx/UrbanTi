import {
  PASSENGER_TYPES,
  PASSENGER_TYPE_LABELS,
  PAYMENT_METHOD_LABELS,
  evaluateTripSaleWindow,
  formatCentsMxn,
  getUnavailableSeatNumbers,
  quoteFare,
  type PassengerType,
  type SegmentTicketLike,
  type Tenant,
  type TicketSaleResult,
} from '@urbanti/shared-domain';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowRightLeft,
  Banknote,
  CheckCircle2,
  CreditCard,
  Info,
  Printer,
  RefreshCw,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_TENANT_ID } from '@/app/container';
import { useServices } from '@/app/services-context';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Label } from '@/components/ui/input';
import { findOpenShift, loadTenant, loadTripBoard, type TripBoardItem } from '@/db/queries';
import { OpenShiftPanel } from '@/features/cash-shift/OpenShiftPanel';
import type { PrintOutcome } from '@/hardware/printer/printer';
import { usePrinter } from '@/hardware/printer/printer-context';
import { buildTicketPrintData } from '@/hardware/printer/ticket-data';
import { addDays, formatDateLabel, formatTimeLabel, toLocalDateString } from '@/infra/date';
import { parseMxnToCents } from '@/infra/money-input';
import { cn } from '@/lib/cn';
import { describeError } from '@/lib/error-messages';
import { useSessionStore } from '@/store/session-store';
import { MAX_SEATS_PER_SALE, usePosCart, type PosPaymentMethod } from './pos-store';
import { SeatMap } from './SeatMap';
import { TripSelector } from './TripSelector';

const EMPTY_ITEMS: TripBoardItem[] = [];
const POS_PAYMENT_METHODS: readonly PosPaymentMethod[] = ['CASH', 'CARD_TERMINAL', 'TRANSFER'];
const CASH_QUICK_BILLS_CENTS = [5000, 10000, 20000, 50000] as const;

interface LastSale {
  result: TicketSaleResult;
  prints: PrintOutcome[];
  item: TripBoardItem;
  tenant: Tenant | null;
  label: string;
}

function defaultSegment(item: TripBoardItem): { originStopId: string | null; destinationStopId: string | null } {
  const stops = item.stops;
  return {
    originStopId: stops[0]?.id ?? null,
    destinationStopId: stops[stops.length - 1]?.id ?? null,
  };
}

/** Integer-safe formatting of centavos for a decimal text input ("45.50"). */
function centsToInput(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function passengerTypeOptions(): readonly PassengerType[] {
  return PASSENGER_TYPES;
}

export function PosPage() {
  const services = useServices();
  const queryClient = useQueryClient();
  const { printer } = usePrinter();
  const { session, terminalId } = useSessionStore();
  const tenantId = session?.tenantId ?? DEFAULT_TENANT_ID;
  const operatorUserId = session?.userId ?? '';

  const cart = usePosCart();
  const {
    tripId: cartTripId,
    originStopId: cartOriginStopId,
    destinationStopId: cartDestinationStopId,
    passengerType: cartPassengerType,
    passengerName: cartPassengerName,
    passengerPhone: cartPassengerPhone,
    seatNumbers: cartSeatNumbers,
    paymentMethod: cartPaymentMethod,
    cashReceivedInput: cartCashReceivedInput,
    idempotencyKey: cartIdempotencyKey,
  } = cart;

  const today = toLocalDateString(new Date());
  const tomorrow = toLocalDateString(addDays(new Date(), 1));
  const [dateOverride, setDateOverride] = useState<string | null>(null);
  const [lastSale, setLastSale] = useState<LastSale | null>(null);
  const [saleError, setSaleError] = useState<string | null>(null);
  const [seatNotice, setSeatNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const todayQuery = useQuery({
    queryKey: ['tripBoard', tenantId, today],
    queryFn: () => loadTripBoard(services.db, tenantId, today),
    refetchInterval: 15_000,
  });
  const tomorrowQuery = useQuery({
    queryKey: ['tripBoard', tenantId, tomorrow],
    queryFn: () => loadTripBoard(services.db, tenantId, tomorrow),
    refetchInterval: 30_000,
  });
  const openShiftQuery = useQuery({
    queryKey: ['openShift', tenantId, terminalId],
    queryFn: () => findOpenShift(services.db, tenantId, terminalId),
    refetchInterval: 15_000,
  });
  const tenantQuery = useQuery({
    queryKey: ['tenant', tenantId],
    queryFn: () => loadTenant(services.db, tenantId),
    staleTime: 5 * 60_000,
  });

  const todayItems = todayQuery.data ?? EMPTY_ITEMS;
  const tomorrowItems = tomorrowQuery.data ?? EMPTY_ITEMS;
  const todayHasBookable = useMemo(
    () => todayItems.some((item) => evaluateTripSaleWindow({ trip: item.trip, route: item.route, now: new Date() }).allowed),
    [todayItems],
  );
  const effectiveDate = dateOverride ?? (todayHasBookable || !tomorrowQuery.data ? today : tomorrow);
  const items = effectiveDate === today ? todayItems : tomorrowItems;
  const itemsLoading = effectiveDate === today ? todayQuery.isLoading : tomorrowQuery.isLoading;

  // Auto-select the first bookable trip whenever the board changes or the current trip closes.
  useEffect(() => {
    const loaded = effectiveDate === today ? todayQuery.isSuccess : tomorrowQuery.isSuccess;
    if (!loaded) return;
    const now = new Date();
    const current = items.find((item) => item.trip.id === cartTripId);
    if (current && evaluateTripSaleWindow({ trip: current.trip, route: current.route, now }).allowed) return;
    const next = items.find((item) => evaluateTripSaleWindow({ trip: item.trip, route: item.route, now }).allowed);
    if (next) {
      const segment = defaultSegment(next);
      cart.selectTrip(next.trip.id, segment.originStopId, segment.destinationStopId);
    }
  }, [effectiveDate, today, todayQuery.isSuccess, tomorrowQuery.isSuccess, items, cartTripId, cart]);

  const currentItem = items.find((item) => item.trip.id === cartTripId) ?? null;

  // Keep origin/destination coherent with the selected route's stop list.
  useEffect(() => {
    if (!currentItem) return;
    const stops = currentItem.stops;
    if (stops.length < 2) return;
    const originIdx = stops.findIndex((stop) => stop.id === cartOriginStopId);
    const destIdx = stops.findIndex((stop) => stop.id === cartDestinationStopId);
    const fullRoute = originIdx === 0 && destIdx === stops.length - 1;
    const valid =
      originIdx >= 0 && destIdx > originIdx && (currentItem.route.allowsIntermediateStops || fullRoute);
    if (!valid) {
      const segment = defaultSegment(currentItem);
      cart.setSegment(segment.originStopId, segment.destinationStopId);
    }
  }, [currentItem, cartOriginStopId, cartDestinationStopId, cart]);

  const stops = currentItem?.stops ?? [];
  const originIndex = stops.findIndex((stop) => stop.id === cartOriginStopId);
  const destinationIndex = stops.findIndex((stop) => stop.id === cartDestinationStopId);
  const permitsIntermediate = currentItem?.route.allowsIntermediateStops ?? false;

  const originOptions = useMemo(() => {
    if (!permitsIntermediate) return stops.slice(0, 1);
    return stops.slice(0, -1);
  }, [stops, permitsIntermediate]);

  const destinationOptions = useMemo(() => {
    if (!permitsIntermediate) return stops.slice(-1);
    return stops.filter((_, index) => index > originIndex);
  }, [stops, permitsIntermediate, originIndex]);

  const unavailableSeats = useMemo<ReadonlySet<number>>(() => {
    if (!currentItem || originIndex < 0 || destinationIndex <= originIndex) return new Set<number>();
    const stopIndexById = new Map(currentItem.stops.map((stop, index) => [stop.id, index]));
    const indexed: SegmentTicketLike[] = currentItem.tickets
      .map((ticket) => ({
        id: ticket.id,
        seatNumber: ticket.seatNumber,
        originStopIndex: stopIndexById.get(ticket.originStopId) ?? -1,
        destinationStopIndex: stopIndexById.get(ticket.destinationStopId) ?? -1,
        status: ticket.status,
        paymentStatus: ticket.paymentStatus,
        deletedAt: ticket.deletedAt,
      }))
      .filter((ticket) => ticket.originStopIndex >= 0 && ticket.destinationStopIndex > ticket.originStopIndex);
    return getUnavailableSeatNumbers(indexed, originIndex, destinationIndex);
  }, [currentItem, originIndex, destinationIndex]);

  const quote = useMemo(() => {
    if (!currentItem || !cartOriginStopId || !cartDestinationStopId || originIndex < 0 || destinationIndex <= originIndex) {
      return null;
    }
    try {
      return quoteFare({
        stops: currentItem.stops,
        fares: currentItem.fares,
        originStopId: cartOriginStopId,
        destinationStopId: cartDestinationStopId,
        passengerType: cartPassengerType,
      });
    } catch {
      return null;
    }
  }, [currentItem, cartOriginStopId, cartDestinationStopId, originIndex, destinationIndex, cartPassengerType]);

  const windowInfo = currentItem
    ? evaluateTripSaleWindow({ trip: currentItem.trip, route: currentItem.route, now: new Date() })
    : null;

  const seatCount = cartSeatNumbers.length;
  const totalCents = quote ? quote.totalCents * seatCount : 0;
  const taxCents = quote ? quote.taxCents * seatCount : 0;
  const subtotalCents = totalCents - taxCents;
  const cashReceivedCents = parseMxnToCents(cartCashReceivedInput);
  const changeCents = cashReceivedCents !== null && totalCents > 0 ? cashReceivedCents - totalCents : null;

  const phone = cartPassengerPhone.trim();
  const phoneValid = phone.length === 0 || /^[0-9+\-\s()]{7,20}$/.test(phone);
  const openShift = openShiftQuery.data ?? null;

  let blockReason: string | null = null;
  if (!openShift) blockReason = 'Abre un turno de caja para poder cobrar.';
  else if (!currentItem) blockReason = 'Selecciona una corrida disponible.';
  else if (windowInfo && !windowInfo.allowed) blockReason = 'La venta de esta corrida está cerrada.';
  else if (!quote) blockReason = 'No hay tarifa para el tramo seleccionado.';
  else if (seatCount === 0) blockReason = 'Selecciona al menos un asiento en el mapa.';
  else if (cartPassengerName.trim().length < 5) blockReason = 'Captura el nombre completo del pasajero (mínimo 5 caracteres).';
  else if (!phoneValid) blockReason = 'El teléfono capturado no tiene un formato válido.';
  else if (cartPaymentMethod === 'CASH' && cashReceivedCents === null) blockReason = 'Captura el efectivo recibido.';
  else if (cartPaymentMethod === 'CASH' && changeCents !== null && changeCents < 0) {
    blockReason = 'El efectivo recibido no alcanza para cubrir el total.';
  }

  const canSubmit = !submitting && blockReason === null;

  const invalidateAfterSale = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['tripBoard'] }),
      queryClient.invalidateQueries({ queryKey: ['openShift'] }),
      queryClient.invalidateQueries({ queryKey: ['shifts'] }),
      queryClient.invalidateQueries({ queryKey: ['shiftReport'] }),
    ]);
  };

  const handleSubmit = async () => {
    if (!canSubmit || !currentItem || !quote || !cartOriginStopId || !cartDestinationStopId) return;
    setSubmitting(true);
    setSaleError(null);
    try {
      const tenant =
        tenantQuery.data ??
        (await queryClient.fetchQuery({
          queryKey: ['tenant', tenantId],
          queryFn: () => loadTenant(services.db, tenantId),
        })) ??
        null;
      const result = await services.sellTicket.execute({
        tenantId,
        tripId: currentItem.trip.id,
        seatNumbers: cartSeatNumbers,
        originStopId: cartOriginStopId,
        destinationStopId: cartDestinationStopId,
        passengerName: cartPassengerName.trim(),
        passengerPhone: phone.length > 0 ? phone : null,
        passengerType: cartPassengerType,
        paymentMethod: cartPaymentMethod,
        saleChannel: 'POS_OFFLINE',
        cashReceivedCents: cartPaymentMethod === 'CASH' ? (cashReceivedCents ?? undefined) : undefined,
        terminalId,
        operatorUserId,
        idempotencyKey: cartIdempotencyKey,
      });

      const prints: PrintOutcome[] = [];
      if (tenant) {
        for (const ticket of result.tickets) {
          const printData = buildTicketPrintData(ticket, {
            tenant,
            trip: currentItem.trip,
            vehicle: currentItem.vehicle,
            stops: currentItem.stops,
          });
          prints.push(await printer.printTicket(printData));
        }
      } else {
        prints.push({ printed: false, transport: printer.transport, reason: 'No se encontró la configuración de la empresa emisora' });
      }

      setLastSale({
        result,
        prints,
        item: currentItem,
        tenant,
        label: `${currentItem.route.name} · ${formatDateLabel(currentItem.trip.departureDate, today)} ${formatTimeLabel(currentItem.trip.scheduledTime)}`,
      });
      cart.clearSale();
      setSeatNotice(null);
      await invalidateAfterSale();
      // Uploads the new POS_OFFLINE ticket in the background when cloud sync is available.
      void services.syncEngine.notifyLocalChange().catch(() => undefined);
    } catch (cause) {
      setSaleError(describeError(cause));
      await invalidateAfterSale();
    } finally {
      setSubmitting(false);
    }
  };

  const handleReprint = async (sale: LastSale) => {
    if (!sale.tenant) return;
    const prints: PrintOutcome[] = [];
    for (const ticket of sale.result.tickets) {
      const printData = buildTicketPrintData(ticket, {
        tenant: sale.tenant,
        trip: sale.item.trip,
        vehicle: sale.item.vehicle,
        stops: sale.item.stops,
      });
      prints.push(await printer.printTicket(printData));
    }
    setLastSale({ ...sale, prints });
  };

  const submitRef = useRef(handleSubmit);
  submitRef.current = handleSubmit;
  const totalRef = useRef(totalCents);
  totalRef.current = totalCents;

  // Booth keyboard shortcuts: F1 nombre, F2 tarifa, F3 pago, F4 exacto, F9 cobrar, ESC limpiar.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F1') {
        event.preventDefault();
        document.getElementById('passenger-name')?.focus();
      } else if (event.key === 'F2') {
        event.preventDefault();
        const state = usePosCart.getState();
        const index = PASSENGER_TYPES.indexOf(state.passengerType);
        state.setPassengerType(PASSENGER_TYPES[(index + 1) % PASSENGER_TYPES.length] ?? 'ADULT');
      } else if (event.key === 'F3') {
        event.preventDefault();
        const state = usePosCart.getState();
        const index = POS_PAYMENT_METHODS.indexOf(state.paymentMethod);
        state.setPaymentMethod(POS_PAYMENT_METHODS[(index + 1) % POS_PAYMENT_METHODS.length] ?? 'CASH');
      } else if (event.key === 'F4') {
        event.preventDefault();
        if (totalRef.current > 0) usePosCart.getState().setCashReceivedInput(centsToInput(totalRef.current));
      } else if (event.key === 'F9') {
        event.preventDefault();
        void submitRef.current();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        usePosCart.getState().clearSale();
        setSeatNotice(null);
        setSaleError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleSelectTrip = (item: TripBoardItem) => {
    const segment = defaultSegment(item);
    cart.selectTrip(item.trip.id, segment.originStopId, segment.destinationStopId);
    setSeatNotice(null);
    setSaleError(null);
  };

  const handleOriginChange = (value: string) => {
    const nextOriginIdx = stops.findIndex((stop) => stop.id === value);
    if (nextOriginIdx < 0) return;
    let nextDestination = cartDestinationStopId;
    if (destinationIndex <= nextOriginIdx || nextDestination === null) {
      nextDestination = stops[nextOriginIdx + 1]?.id ?? null;
    }
    cart.setSegment(value, nextDestination);
    setSeatNotice(null);
  };

  const handleToggleSeat = (seatNumber: number) => {
    if (unavailableSeats.has(seatNumber)) return;
    if (!cartSeatNumbers.includes(seatNumber) && cartSeatNumbers.length >= MAX_SEATS_PER_SALE) {
      setSeatNotice(`Máximo ${MAX_SEATS_PER_SALE} asientos por venta.`);
      return;
    }
    setSeatNotice(null);
    cart.toggleSeat(seatNumber);
  };

  const failedPrints = lastSale ? lastSale.prints.filter((item): item is Extract<PrintOutcome, { printed: false }> => !item.printed) : [];
  const successfulPrints = lastSale ? lastSale.prints.filter((item) => item.printed).length : 0;
  const seatsSet = useMemo(() => new Set(cartSeatNumbers), [cartSeatNumbers]);

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_400px] xl:grid-cols-[minmax(0,1fr)_430px]">
      <div className="min-w-0 space-y-5">
        <Card>
          <CardContent className="space-y-4 pt-5">
            <TripSelector
              items={items}
              loading={itemsLoading}
              selectedTripId={cartTripId}
              today={today}
              tomorrow={tomorrow}
              activeDate={effectiveDate}
              onSelectDate={(date) => {
                setDateOverride(date);
                setSeatNotice(null);
              }}
              onSelectTrip={handleSelectTrip}
              now={new Date()}
            />
            <div className="flex items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
              <span>
                {todayQuery.isFetching ? 'Sincronizando tablero local…' : 'Datos locales · funciona sin conexión'}
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  void queryClient.invalidateQueries({ queryKey: ['tripBoard'] });
                  void queryClient.invalidateQueries({ queryKey: ['openShift'] });
                }}
              >
                <RefreshCw className={cn('h-3.5 w-3.5', todayQuery.isFetching && 'animate-spin')} />
                Actualizar
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Tramo, tarifa y asientos</CardTitle>
            <CardDescription>
              {currentItem
                ? `${currentItem.route.name} · Unidad ${currentItem.vehicle.economicNumber} (${currentItem.vehicle.totalSeats} pasajeros)`
                : 'Selecciona una corrida para comenzar la venta.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {!currentItem ? (
              <div className="rounded-xl border border-dashed border-border bg-muted/40 px-4 py-10 text-center text-sm text-muted-foreground">
                No hay una corrida vendible seleccionada. Elige una salida disponible en el tablero.
              </div>
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="origin-stop">Origen</Label>
                    <select
                      id="origin-stop"
                      className="h-10 w-full rounded-lg border border-input bg-card px-3 text-sm disabled:bg-muted disabled:text-muted-foreground"
                      value={cartOriginStopId ?? ''}
                      disabled={!permitsIntermediate}
                      onChange={(event) => handleOriginChange(event.target.value)}
                    >
                      {originOptions.map((stop) => (
                        <option key={stop.id} value={stop.id}>
                          {stop.stopName}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="destination-stop">Destino</Label>
                    <select
                      id="destination-stop"
                      className="h-10 w-full rounded-lg border border-input bg-card px-3 text-sm disabled:bg-muted disabled:text-muted-foreground"
                      value={cartDestinationStopId ?? ''}
                      disabled={!permitsIntermediate}
                      onChange={(event) => {
                        cart.setSegment(cartOriginStopId, event.target.value || null);
                        setSeatNotice(null);
                      }}
                    >
                      {destinationOptions.map((stop) => (
                        <option key={stop.id} value={stop.id}>
                          {stop.stopName}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {!permitsIntermediate ? (
                  <p className="flex items-start gap-2 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    Esta ruta solo vende el viaje completo; los tramos intermedios están deshabilitados.
                  </p>
                ) : null}

                <div className="space-y-2">
                  <Label>Tarifa del pasajero</Label>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Tipo de pasajero">
                    {passengerTypeOptions().map((type) => {
                      const active = cartPassengerType === type;
                      return (
                        <button
                          key={type}
                          type="button"
                          aria-pressed={active}
                          onClick={() => cart.setPassengerType(type)}
                          className={cn(
                            'flex h-11 items-center justify-center rounded-lg border text-sm font-semibold transition-colors',
                            active
                              ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                              : 'border-border bg-card text-foreground hover:border-primary/50 hover:bg-primary-soft/50',
                          )}
                        >
                          {PASSENGER_TYPE_LABELS[type]}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid gap-4 rounded-xl border border-border bg-muted/40 p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                      {stops[originIndex]?.stopName ?? 'Origen'} → {stops[destinationIndex]?.stopName ?? 'Destino'}
                      <span className="font-normal normal-case tracking-normal">
                        · {PASSENGER_TYPE_LABELS[cartPassengerType]}
                      </span>
                    </div>
                    <div className="text-2xl font-bold tracking-tight">
                      {quote ? formatCentsMxn(quote.totalCents) : 'Sin tarifa'}
                      <span className="ml-2 text-xs font-medium text-muted-foreground">por asiento · IVA incluido</span>
                    </div>
                  </div>
                  {quote ? (
                    <div className="text-left text-xs text-muted-foreground sm:text-right">
                      <div>Subtotal {formatCentsMxn(quote.subtotalCents)}</div>
                      <div>
                        IVA ({(quote.taxRateBps / 100).toFixed(2)}%) {formatCentsMxn(quote.taxCents)}
                      </div>
                    </div>
                  ) : null}
                </div>

                <SeatMap
                  layout={currentItem.vehicle.seatLayout}
                  totalSeats={currentItem.vehicle.totalSeats}
                  unavailable={unavailableSeats}
                  selected={seatsSet}
                  onToggle={handleToggleSeat}
                  disabled={!windowInfo?.allowed}
                />

                {seatNotice ? (
                  <p role="status" className="rounded-lg bg-warning-soft px-3 py-2 text-sm font-medium text-amber-900">
                    {seatNotice}
                  </p>
                ) : null}
                {windowInfo && !windowInfo.allowed ? (
                  <p className="flex items-start gap-2 rounded-lg bg-destructive-soft px-3 py-2 text-sm font-medium text-red-800">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    La venta de esta corrida está cerrada. Elige otra salida disponible.
                  </p>
                ) : null}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="min-w-0 space-y-4 lg:sticky lg:top-20">
        {lastSale ? (
          <Card className="border-success/40">
            <CardHeader className="bg-success-soft/60">
              <div className="flex items-center gap-2">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-success text-white">
                  <CheckCircle2 className="h-4 w-4" />
                </span>
                <div>
                  <CardTitle>Venta registrada</CardTitle>
                  <CardDescription className="text-green-900/80">{lastSale.label}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Folios</div>
                  <div className="font-mono text-sm font-semibold">
                    {lastSale.result.tickets.map((ticket) => `${ticket.folio} (A${ticket.seatNumber})`).join(', ')}
                  </div>
                </div>
                <Badge variant={lastSale.result.replayed ? 'warning' : 'success'}>
                  {lastSale.result.replayed ? 'Idempotente' : 'Cobrado'}
                </Badge>
              </div>
              <div className="grid grid-cols-3 gap-2 rounded-lg bg-muted/60 p-3 text-sm">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Total</div>
                  <div className="tabular font-bold">{formatCentsMxn(lastSale.result.totalCents)}</div>
                </div>
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Recibido</div>
                  <div className="tabular font-bold">
                    {lastSale.result.cashReceivedCents !== null ? formatCentsMxn(lastSale.result.cashReceivedCents) : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Cambio</div>
                  <div className="tabular font-bold text-success">{formatCentsMxn(lastSale.result.changeCents)}</div>
                </div>
              </div>
              {successfulPrints > 0 ? (
                <p className="flex items-start gap-2 text-xs text-green-800">
                  <Printer className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  {successfulPrints === 1 ? 'Boleto enviado a impresión.' : `${successfulPrints} boletos enviados a impresión.`}
                </p>
              ) : null}
              {failedPrints.length > 0 ? (
                <div className="space-y-1 rounded-lg bg-warning-soft px-3 py-2 text-xs text-amber-900">
                  {failedPrints.map((failure, index) => (
                    <p key={index} className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      {failure.reason}
                    </p>
                  ))}
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => void handleReprint(lastSale)}>
                  <Printer className="h-3.5 w-3.5" />
                  Reimprimir
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setLastSale(null)}>
                  Nueva venta
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : null}

        {openShiftQuery.isLoading ? (
          <Card>
            <CardContent className="space-y-3 py-5">
              <div className="h-5 w-40 animate-pulse rounded bg-muted" />
              <div className="h-10 animate-pulse rounded-lg bg-muted" />
              <div className="h-24 animate-pulse rounded-lg bg-muted" />
            </CardContent>
          </Card>
        ) : !openShift ? (
          <OpenShiftPanel compact />
        ) : (
          <>
            <Card>
              <CardContent className="flex items-center justify-between gap-3 py-3">
                <div className="flex items-center gap-2 text-sm">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-60" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-success" />
                  </span>
                  <div>
                    <div className="font-semibold">Turno abierto</div>
                    <div className="text-xs text-muted-foreground">
                      Terminal {openShift.terminalId} · desde{' '}
                      {new Date(openShift.openedAt).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}
                    </div>
                  </div>
                </div>
                <Link to="/corte" className="text-sm font-semibold text-primary hover:underline">
                  Ver corte
                </Link>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Cobro</CardTitle>
                <CardDescription>
                  {seatCount > 0
                    ? `${seatCount} ${seatCount === 1 ? 'asiento' : 'asientos'}: ${cartSeatNumbers.map((seat) => `A${seat}`).join(', ')}`
                    : 'Selecciona asientos en el mapa.'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {seatCount > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {cartSeatNumbers.map((seat) => (
                      <button
                        key={seat}
                        type="button"
                        onClick={() => cart.removeSeat(seat)}
                        className="inline-flex items-center gap-1 rounded-full bg-primary-soft px-2.5 py-1 text-xs font-semibold text-blue-800 transition-colors hover:bg-blue-200"
                        aria-label={`Quitar asiento ${seat}`}
                      >
                        Asiento {seat}
                        <X className="h-3 w-3" />
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <Label htmlFor="passenger-name">
                    Nombre completo del pasajero <span className="text-destructive">*</span>
                  </Label>
                  <Input
                    id="passenger-name"
                    autoComplete="off"
                    placeholder="Ej. María López Hernández"
                    value={cartPassengerName}
                    onChange={(event) => cart.setPassengerName(event.target.value)}
                    aria-invalid={cartPassengerName.length > 0 && cartPassengerName.trim().length < 5}
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Obligatorio para la póliza de seguro de viajero. Se imprime en el boleto.
                  </p>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="passenger-phone">Teléfono (opcional)</Label>
                  <Input
                    id="passenger-phone"
                    type="tel"
                    inputMode="tel"
                    autoComplete="off"
                    placeholder="443 123 4567"
                    value={cartPassengerPhone}
                    onChange={(event) => cart.setPassengerPhone(event.target.value)}
                  />
                </div>

                <div className="space-y-2">
                  <Label>Forma de pago</Label>
                  <div className="grid grid-cols-3 gap-2" role="group" aria-label="Forma de pago">
                    {POS_PAYMENT_METHODS.map((method) => {
                      const active = cartPaymentMethod === method;
                      return (
                        <button
                          key={method}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            cart.setPaymentMethod(method);
                            setSaleError(null);
                          }}
                          className={cn(
                            'flex h-11 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-semibold transition-colors',
                            active
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-card text-foreground hover:border-primary/50',
                          )}
                        >
                          {method === 'CASH' ? (
                            <Banknote className="h-4 w-4" />
                          ) : method === 'CARD_TERMINAL' ? (
                            <CreditCard className="h-4 w-4" />
                          ) : (
                            <ArrowRightLeft className="h-4 w-4" />
                          )}
                          {method === 'CASH' ? 'Efectivo' : method === 'CARD_TERMINAL' ? 'Tarjeta' : 'Transfer.'}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {cartPaymentMethod === 'CASH' ? (
                  <div className="space-y-2">
                    <Label htmlFor="cash-received">Efectivo recibido (MXN)</Label>
                    <Input
                      id="cash-received"
                      inputMode="decimal"
                      placeholder="0.00"
                      value={cartCashReceivedInput}
                      onChange={(event) => cart.setCashReceivedInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void submitRef.current();
                      }}
                      aria-invalid={cartCashReceivedInput.length > 0 && cashReceivedCents === null}
                      className="text-lg font-semibold tabular"
                    />
                    <div className="grid grid-cols-5 gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        className="px-2 text-xs"
                        disabled={totalCents <= 0}
                        onClick={() => cart.setCashReceivedInput(centsToInput(totalCents))}
                      >
                        Exacto
                      </Button>
                      {CASH_QUICK_BILLS_CENTS.map((bill) => (
                        <Button
                          key={bill}
                          variant="outline"
                          size="sm"
                          className="px-2 text-xs"
                          onClick={() => cart.setCashReceivedInput(centsToInput(bill))}
                        >
                          {formatCentsMxn(bill).replace('.00', '')}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}

                <div className="space-y-1.5 rounded-xl border border-border bg-muted/50 p-4">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>Precio por asiento</span>
                    <span className="tabular">{quote ? formatCentsMxn(quote.totalCents) : '—'}</span>
                  </div>
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      Asientos × {seatCount || 0} <span className="text-[11px]">(IVA incluido {formatCentsMxn(taxCents)})</span>
                    </span>
                    <span className="tabular">{seatCount > 0 ? formatCentsMxn(subtotalCents) : '—'}</span>
                  </div>
                  <div className="flex items-baseline justify-between border-t border-border pt-2">
                    <span className="text-sm font-semibold">Total a cobrar</span>
                    <span className="tabular text-3xl font-extrabold tracking-tight">
                      {totalCents > 0 ? formatCentsMxn(totalCents) : '$0.00'}
                    </span>
                  </div>
                  {cartPaymentMethod === 'CASH' && changeCents !== null && changeCents >= 0 && seatCount > 0 ? (
                    <div className="flex items-center justify-between rounded-lg bg-success-soft px-3 py-2 text-sm font-semibold text-green-900">
                      <span>Cambio</span>
                      <span className="tabular text-lg">{formatCentsMxn(changeCents)}</span>
                    </div>
                  ) : null}
                </div>

                {saleError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-red-200 bg-destructive-soft px-3 py-2.5 text-sm font-medium text-red-800"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{saleError}</span>
                  </div>
                ) : null}

                <Button
                  variant="accent"
                  size="xl"
                  className="w-full justify-between"
                  disabled={!canSubmit}
                  onClick={() => void handleSubmit()}
                >
                  <span className="inline-flex items-center gap-2">
                    <Banknote className="h-5 w-5" />
                    {submitting ? 'Cobrando…' : 'Cobrar e imprimir'}
                  </span>
                  <span className="inline-flex items-center gap-2 text-sm font-semibold">
                    {totalCents > 0 ? formatCentsMxn(totalCents) : ''}
                    <kbd className="border-white/30 bg-white/15 text-white shadow-none">F9</kbd>
                  </span>
                </Button>

                {blockReason ? (
                  <p className="text-center text-xs font-medium text-muted-foreground" role="status">
                    {blockReason}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-border pt-3 text-[11px] text-muted-foreground">
                  <span><kbd>F1</kbd> Nombre</span>
                  <span><kbd>F2</kbd> Tarifa</span>
                  <span><kbd>F3</kbd> Pago</span>
                  <span><kbd>F4</kbd> Exacto</span>
                  <span><kbd>F9</kbd> Cobrar</span>
                  <span><kbd>Esc</kbd> Limpiar</span>
                </div>
                <p className="flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
                  <CreditCard className="h-3 w-3" />
                  {PAYMENT_METHOD_LABELS[cartPaymentMethod]} · canal POS_OFFLINE
                </p>
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </div>
  );
}
