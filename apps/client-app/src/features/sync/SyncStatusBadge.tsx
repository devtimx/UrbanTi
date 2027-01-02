import { AlertTriangle, Cloud, CloudOff, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useSyncStore } from '@/store/sync-store';
import type { SyncPhase } from '@/sync/sync-engine';

const PHASE_LABELS: Record<SyncPhase, string> = {
  LOCAL_ONLY: 'Solo local',
  IDLE: 'Sync en espera',
  SYNCING: 'Sincronizando…',
  ONLINE: 'Nube al día',
  OFFLINE: 'Sin conexión',
  AUTH_REQUIRED: 'Sesión nube expirada',
  ERROR: 'Error de sync',
};

function phaseTone(phase: SyncPhase): string {
  if (phase === 'ONLINE') return 'border-green-200 bg-success-soft text-green-800';
  if (phase === 'OFFLINE' || phase === 'IDLE') return 'border-amber-200 bg-warning-soft text-amber-800';
  if (phase === 'AUTH_REQUIRED' || phase === 'ERROR') return 'border-red-200 bg-destructive-soft text-red-800';
  if (phase === 'SYNCING') return 'border-primary/30 bg-primary-soft text-blue-800';
  return 'border-border bg-card text-muted-foreground';
}

export function SyncStatusBadge({
  onClick,
  expanded,
  className,
}: {
  onClick?: () => void;
  expanded?: boolean;
  className?: string;
}) {
  const snapshot = useSyncStore((state) => state.snapshot);
  const phase = snapshot?.phase ?? 'LOCAL_ONLY';
  const pending = (snapshot?.pendingUploads ?? 0) + (snapshot?.pendingMutations ?? 0);
  const issues = (snapshot?.blockedUploads ?? 0) + (snapshot?.conflictNotices ?? 0);
  const Icon =
    phase === 'ONLINE'
      ? Cloud
      : phase === 'SYNCING'
        ? RefreshCw
        : phase === 'AUTH_REQUIRED' || phase === 'ERROR'
          ? AlertTriangle
          : CloudOff;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={expanded}
      aria-haspopup="dialog"
      className={cn(
        'inline-flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold transition-colors hover:brightness-95',
        phaseTone(phase),
        className,
      )}
      title="Monitor de sincronización"
    >
      <Icon className={cn('h-3.5 w-3.5', phase === 'SYNCING' && 'animate-spin')} />
      <span className="hidden sm:inline">{PHASE_LABELS[phase]}</span>
      {pending > 0 ? <span className="tabular rounded-full bg-card/70 px-1.5 py-0.5">{pending} pend.</span> : null}
      {issues > 0 ? <span className="tabular rounded-full bg-card/70 px-1.5 py-0.5">!{issues}</span> : null}
    </button>
  );
}
