import {
  countOccupiedSeats,
  evaluateTripSaleWindow,
  formatCentsMxn,
  type TripStatus,
} from '@urbanti/shared-domain';
import { Clock, Users } from 'lucide-react';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import type { TripBoardItem } from '@/db/queries';
import { formatDateLabel, formatTimeLabel } from '@/infra/date';
import { cn } from '@/lib/cn';

interface TripSelectorProps {
  items: TripBoardItem[];
  loading: boolean;
  selectedTripId: string | null;
  today: string;
  tomorrow: string;
  activeDate: string;
  onSelectDate(date: string): void;
  onSelectTrip(item: TripBoardItem): void;
  now: Date;
}

const STATUS_LABEL: Record<TripStatus, string> = {
  SCHEDULED: 'Programada',
  FORMING: 'En formación',
  BOARDING: 'Abordando',
  IN_TRANSIT: 'En ruta',
  COMPLETED: 'Completada',
  CANCELLED: 'Cancelada',
};

function statusVariant(status: TripStatus): BadgeProps['variant'] {
  switch (status) {
    case 'BOARDING':
      return 'success';
    case 'FORMING':
      return 'warning';
    case 'IN_TRANSIT':
      return 'default';
    case 'CANCELLED':
      return 'destructive';
    case 'COMPLETED':
      return 'neutral';
    default:
      return 'outline';
  }
}

export function TripSelector({
  items,
  loading,
  selectedTripId,
  today,
  tomorrow,
  activeDate,
  onSelectDate,
  onSelectTrip,
  now,
}: TripSelectorProps) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold tracking-tight">Corridas</h2>
          <p className="text-sm text-muted-foreground">
            Elige la salida a vender. La disponibilidad se calcula por tramo en tiempo real.
          </p>
        </div>
        <div className="inline-flex rounded-lg bg-muted p-1" role="tablist" aria-label="Fecha de salida">
          {[
            { date: today, label: 'Hoy' },
            { date: tomorrow, label: 'Mañana' },
          ].map((option) => (
            <button
              key={option.date}
              type="button"
              role="tab"
              aria-selected={activeDate === option.date}
              onClick={() => onSelectDate(option.date)}
              className={cn(
                'rounded-md px-3 py-1.5 text-sm font-semibold transition-colors',
                activeDate === option.date
                  ? 'bg-card text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="h-32 animate-pulse rounded-xl border border-border bg-muted/60" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-muted/40 px-4 py-8 text-center text-sm text-muted-foreground">
          No hay corridas programadas para {formatDateLabel(activeDate, today)}.
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => {
            const { trip, route, vehicle, tickets, stops } = item;
            const windowInfo = evaluateTripSaleWindow({ trip, route, now });
            const selected = trip.id === selectedTripId;
            const occupied = countOccupiedSeats(tickets);
            const progress = Math.min(100, Math.round((occupied / Math.max(1, vehicle.totalSeats)) * 100));
            const fillRoute = trip.mode === 'FILL_CAPACITY';
            const origin = stops[0]?.stopName ?? route.originName;
            const destination = stops[stops.length - 1]?.stopName ?? route.destinationName;

            return (
              <button
                key={trip.id}
                type="button"
                disabled={!windowInfo.allowed}
                aria-pressed={selected}
                title={windowInfo.allowed ? undefined : (windowInfo.message ?? 'Venta cerrada')}
                onClick={() => onSelectTrip(item)}
                className={cn(
                  'group flex flex-col gap-3 rounded-xl border bg-card p-4 text-left transition-all',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1',
                  selected
                    ? 'border-primary bg-primary-soft/60 shadow-md ring-1 ring-primary'
                    : 'border-border shadow-xs hover:border-primary/50 hover:shadow-sm',
                  !windowInfo.allowed && 'cursor-not-allowed border-dashed bg-muted/50 opacity-70 hover:border-border hover:shadow-none',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-xl font-bold tracking-tight">
                        {formatTimeLabel(trip.scheduledTime)}
                      </span>
                      {selected ? <Badge variant="default">Seleccionada</Badge> : null}
                    </div>
                    <div className="mt-0.5 text-sm font-semibold text-foreground">
                      {origin} <span className="text-muted-foreground">→</span> {destination}
                    </div>
                  </div>
                  <Badge variant={windowInfo.allowed ? statusVariant(trip.status) : 'destructive'}>
                    {windowInfo.allowed ? STATUS_LABEL[trip.status] : 'Venta cerrada'}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <Users className="h-3.5 w-3.5" />
                    Unidad {vehicle.economicNumber} · {vehicle.model}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3.5 w-3.5" />
                    {fillRoute ? `Cupo mínimo ${route.minPassengersToDepart}` : 'Horario fijo'}
                  </span>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-muted-foreground">
                      {occupied}/{vehicle.totalSeats} asientos ocupados
                    </span>
                    {fillRoute ? (
                      <span className="font-semibold text-foreground">
                        {occupied >= route.minPassengersToDepart
                          ? 'Listo para salir'
                          : `Faltan ${route.minPassengersToDepart - occupied}`}
                      </span>
                    ) : (
                      <span className="tabular font-semibold text-foreground">{progress}%</span>
                    )}
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn(
                        'h-full rounded-full transition-all',
                        selected ? 'bg-primary' : fillRoute && occupied >= route.minPassengersToDepart ? 'bg-success' : 'bg-slate-400',
                      )}
                      style={{ width: `${fillRoute ? Math.min(100, (occupied / Math.max(1, route.minPassengersToDepart)) * 100) : progress}%` }}
                    />
                  </div>
                </div>

                {!windowInfo.allowed ? (
                  <p className="text-xs font-medium text-red-700">
                    {windowInfo.code === 'SALES_CLOSED_FOR_FIXED_SCHEDULE'
                      ? 'Cerró la venta para esta salida'
                      : windowInfo.code === 'TRIP_ALREADY_DEPARTED'
                        ? 'La corrida ya salió'
                        : 'No disponible para venta'}
                  </p>
                ) : fillRoute ? (
                  <p className="text-xs text-muted-foreground">
                    Tarifa preferente desde {formatCentsMxn(item.fares[0]?.priceCents ?? 0)} · venta hasta cupo lleno
                  </p>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
