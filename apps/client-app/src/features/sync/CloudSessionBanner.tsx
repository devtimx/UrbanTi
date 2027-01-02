import { AlertTriangle } from 'lucide-react';
import { useServices } from '@/app/services-context';
import { Button } from '@/components/ui/button';
import { useSyncStore } from '@/store/sync-store';

/** Visible warning when cloud tokens expired; local POS keeps operating offline. */
export function CloudSessionBanner() {
  const services = useServices();
  const snapshot = useSyncStore((state) => state.snapshot);
  if (!snapshot || (!snapshot.sessionExpired && snapshot.phase !== 'AUTH_REQUIRED')) return null;

  return (
    <div
      role="alert"
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-warning-soft px-4 py-3 text-sm text-amber-900"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          <div className="font-semibold">La sesión en la nube expiró</div>
          <p className="text-xs text-amber-900/80">
            Puedes seguir vendiendo y cerrando caja sin conexión. Cierra sesión y vuelve a entrar con tu PIN para reactivar
            la sincronización.
          </p>
        </div>
      </div>
      <Button variant="outline" size="sm" onClick={() => void services.disconnectCloudSession()}>
        Ocultar aviso
      </Button>
    </div>
  );
}
