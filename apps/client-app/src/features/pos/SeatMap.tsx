import type { SeatLayout } from '@urbanti/shared-domain';
import { User } from 'lucide-react';
import { cn } from '@/lib/cn';

interface SeatMapProps {
  layout: SeatLayout;
  totalSeats: number;
  unavailable: ReadonlySet<number>;
  selected: ReadonlySet<number>;
  onToggle(seatNumber: number): void;
  disabled?: boolean;
}

/**
 * Visual van seat map (Urvan 15 / Sprinter 19) driven by the vehicle's
 * SeatLayout JSON. Occupancy is always resolved per selected segment upstream;
 * this component only renders state and reports seat toggles.
 */
export function SeatMap({ layout, totalSeats, unavailable, selected, onToggle, disabled = false }: SeatMapProps) {
  const hasAisle = layout.aisleAfterColumn > 0 && layout.aisleAfterColumn < layout.columns;
  const displayColumns = layout.columns + (hasAisle ? 1 : 0);
  const template: string[] = [];
  for (let column = 0; column < layout.columns; column += 1) {
    template.push('minmax(0, 1fr)');
    if (hasAisle && column === layout.aisleAfterColumn - 1) template.push('0.42fr');
  }

  const occupiedCount = Array.from(unavailable).filter((seat) => seat >= 1 && seat <= totalSeats).length;
  const availableCount = Math.max(0, totalSeats - occupiedCount);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <span className="inline-block h-2.5 w-2.5 rounded-sm bg-card ring-1 ring-input" /> Disponible
        </span>
        <span className="inline-flex items-center gap-1.5 font-medium">
          <span className="inline-block h-2.5 w-2.5 rounded-sm bg-primary" /> Seleccionado
        </span>
        <span className="inline-flex items-center gap-1.5 font-medium">
          <span className="inline-block h-2.5 w-2.5 rounded-sm bg-slate-300" /> Ocupado en el tramo
        </span>
        <span className="tabular ml-auto font-semibold text-foreground">
          {availableCount} de {totalSeats} disponibles
        </span>
      </div>

      <div className="mx-auto w-full max-w-[380px] rounded-[1.75rem] border border-border bg-muted/60 p-4 shadow-inner">
        <div className="mb-3 flex items-center justify-between px-1 text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
          <span>Frente</span>
          <span>Capacidad {totalSeats}</span>
        </div>
        <div className="grid gap-2" style={{ gridTemplateColumns: template.join(' ') }} role="group" aria-label="Mapa de asientos">
          {layout.seats.map((cell) => {
            const gridColumn = hasAisle && cell.column >= layout.aisleAfterColumn ? cell.column + 2 : cell.column + 1;
            const gridRow = cell.row + 1;
            const style = { gridColumn, gridRow };

            if (cell.kind === 'DRIVER') {
              return (
                <div
                  key={`driver-${cell.row}-${cell.column}`}
                  style={style}
                  className="flex h-14 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-slate-100 text-slate-500"
                  aria-label="Lugar del chofer"
                >
                  <User className="h-4 w-4" aria-hidden="true" />
                  <span className="text-[10px] font-semibold uppercase tracking-wide">Chofer</span>
                </div>
              );
            }
            if (cell.kind === 'EMPTY' || cell.seatNumber === null) {
              return <div key={`empty-${cell.row}-${cell.column}`} style={style} aria-hidden="true" />;
            }

            const seatNumber = cell.seatNumber;
            const isUnavailable = unavailable.has(seatNumber);
            const isSelected = selected.has(seatNumber);
            const isDisabled = disabled || isUnavailable;

            return (
              <button
                key={seatNumber}
                type="button"
                style={style}
                disabled={isDisabled}
                aria-pressed={isSelected}
                aria-label={
                  isUnavailable
                    ? `Asiento ${seatNumber} ocupado en este tramo`
                    : `Asiento ${seatNumber} ${isSelected ? 'seleccionado' : 'disponible'}`
                }
                title={isUnavailable ? 'Ocupado en el tramo seleccionado' : `Asiento ${seatNumber}`}
                onClick={() => onToggle(seatNumber)}
                className={cn(
                  'relative flex h-14 flex-col items-center justify-center rounded-xl border text-lg font-bold transition-all',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1',
                  isUnavailable && 'cursor-not-allowed border-slate-200 bg-slate-200 text-slate-400',
                  !isUnavailable &&
                    !isSelected &&
                    'border-border bg-card text-foreground shadow-xs hover:-translate-y-0.5 hover:border-primary hover:bg-primary-soft active:translate-y-0',
                  isSelected && 'border-primary bg-primary text-primary-foreground shadow-md ring-2 ring-primary/25',
                  disabled && !isUnavailable && 'cursor-not-allowed opacity-60',
                )}
              >
                <span className="tabular leading-none">{seatNumber}</span>
                <span
                  className={cn(
                    'mt-1 text-[9px] font-semibold uppercase tracking-wider',
                    isUnavailable ? 'text-slate-400' : isSelected ? 'text-blue-100' : 'text-muted-foreground',
                  )}
                >
                  {isUnavailable ? 'Ocupado' : isSelected ? 'Elegido' : 'Libre'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
