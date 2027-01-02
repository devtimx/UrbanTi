import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet } from '@tanstack/react-router';
import { LogOut, Printer, RefreshCw, Settings2, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useOnlineStatus } from '@/app/use-connectivity';
import { useServices } from '@/app/services-context';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { PinLogin } from '@/features/auth/PinLogin';
import { CloudSessionBanner } from '@/features/sync/CloudSessionBanner';
import { SyncStatusBadge } from '@/features/sync/SyncStatusBadge';
import { PrinterProvider, usePrinter } from '@/hardware/printer/printer-context';
import type { PaperWidth } from '@/hardware/printer/escpos-encoder';
import { listBranches } from '@/db/queries';
import { useSessionStore } from '@/store/session-store';
import { useSyncStore } from '@/store/sync-store';

function BrandMark() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary text-sm font-bold text-primary-foreground">
        UT
      </div>
      <div className="leading-tight">
        <div className="text-sm font-bold tracking-tight">UrbanTi</div>
        <div className="text-[11px] font-medium uppercase tracking-widest text-muted-foreground">Control</div>
      </div>
    </div>
  );
}

function formatTimestamp(iso: string | null): string {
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

function PrinterPopover() {
  const { settings, printer, updateSettings } = usePrinter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(settings.printerName);
  const [width, setWidth] = useState<PaperWidth>(settings.paperWidth);

  return (
    <div className="relative">
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setName(settings.printerName);
          setWidth(settings.paperWidth);
          setOpen((value) => !value);
        }}
        aria-expanded={open}
        aria-label="Configurar impresora"
      >
        <Printer className="h-4 w-4" />
        <span className="hidden sm:inline">
          {printer.transport === 'tauri-escpos' ? `Térmica ${settings.paperWidth}mm` : 'Impresión navegador'}
        </span>
      </Button>
      {open ? (
        <div className="absolute right-0 z-30 mt-2 w-80 rounded-xl border border-border bg-card p-4 shadow-lg">
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Settings2 className="h-4 w-4" /> Impresora de tickets
          </div>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="printer-name">Nombre en el sistema (ESC/POS)</Label>
              <Input
                id="printer-name"
                placeholder="Ej. POS-58"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="printer-width">Ancho de papel</Label>
              <select
                id="printer-width"
                value={width}
                onChange={(event) => setWidth(Number(event.target.value) === 80 ? 80 : 58)}
                className="h-10 w-full rounded-lg border border-input bg-card px-3 text-sm"
              >
                <option value={58}>58 mm (32 columnas)</option>
                <option value={80}>80 mm (48 columnas)</option>
              </select>
            </div>
            <p className="text-xs text-muted-foreground">
              En escritorio/móvil Tauri con nombre configurado se imprime por ESC/POS nativo. Sin nombre o en navegador se
              usa el diálogo de impresión (58 mm).
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
                Cancelar
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  updateSettings({ printerName: name.trim(), paperWidth: width });
                  setOpen(false);
                }}
              >
                Guardar
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Shell() {
  const services = useServices();
  const online = useOnlineStatus();
  const queryClient = useQueryClient();
  const { session, terminalId, signOut, refreshValidity } = useSessionStore();
  const snapshot = useSyncStore((state) => state.snapshot);
  const setSyncSnapshot = useSyncStore((state) => state.setSnapshot);
  const [syncOpen, setSyncOpen] = useState(false);
  const tenantId = session?.tenantId ?? services.tenantId;

  const branchesQuery = useQuery({
    queryKey: ['branches', tenantId],
    enabled: Boolean(session) && syncOpen,
    queryFn: () => listBranches(services.db, tenantId),
    staleTime: 5_000,
    refetchInterval: syncOpen ? 15_000 : false,
  });
  const branches = branchesQuery.data ?? [];

  useEffect(() => {
    if (!session) return;
    const unsubscribe = services.syncEngine.subscribe((next) => setSyncSnapshot(next));
    void services.resumeSync();
    return () => {
      unsubscribe();
    };
  }, [session, services, setSyncSnapshot]);

  useEffect(() => {
    if (!session) return;
    const interval = window.setInterval(() => {
      refreshValidity();
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [session, refreshValidity]);

  if (!session) return <PinLogin />;

  const handleSignOut = () => {
    queryClient.clear();
    void services.disconnectCloudSession();
    signOut();
  };

  const handleSyncNow = () => {
    void services.syncEngine
      .syncNow()
      .then(() => queryClient.invalidateQueries({ queryKey: ['branches', tenantId] }))
      .catch(() => undefined);
  };

  const handleRetryBlocked = () => {
    void services.syncEngine
      .retryBlocked()
      .then(() => queryClient.invalidateQueries({ queryKey: ['branches', tenantId] }))
      .catch(() => undefined);
  };

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-20 border-b border-border bg-card/95 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-[1500px] items-center gap-4 px-4 sm:px-6">
          <BrandMark />
          <nav className="ml-2 flex items-center gap-1 rounded-lg bg-muted p-1" aria-label="Navegación principal">
            <Link
              to="/pos"
              className="rounded-md px-3 py-1.5 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
              activeProps={{ className: 'bg-card text-foreground shadow-xs' }}
            >
              Taquilla
            </Link>
            <Link
              to="/corte"
              className="rounded-md px-3 py-1.5 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
              activeProps={{ className: 'bg-card text-foreground shadow-xs' }}
            >
              Corte de caja
            </Link>
            <Link
              to="/backup"
              className="rounded-md px-3 py-1.5 text-sm font-semibold text-muted-foreground transition-colors hover:text-foreground"
              activeProps={{ className: 'bg-card text-foreground shadow-xs' }}
            >
              Respaldos
            </Link>
          </nav>

          <div className="ml-auto flex items-center gap-2 sm:gap-3">
            <Badge variant={online ? 'outline' : 'success'} className="hidden xl:inline-flex">
              {online ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
              {online ? 'En línea' : 'Sin internet · Local'}
            </Badge>
            <div className="relative">
              <SyncStatusBadge onClick={() => setSyncOpen((value) => !value)} expanded={syncOpen} />
              {syncOpen ? (
                <div
                  role="dialog"
                  aria-label="Monitor de sincronización"
                  className="absolute right-0 z-30 mt-2 w-[22rem] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card p-4 shadow-lg"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-sm font-semibold">Monitor de sincronización</div>
                    <Button variant="outline" size="sm" onClick={handleSyncNow} disabled={snapshot?.phase === 'SYNCING'}>
                      <RefreshCw className={snapshot?.phase === 'SYNCING' ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
                      Sincronizar
                    </Button>
                  </div>
                  {snapshot ? (
                    <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
                      <div className="rounded-lg bg-muted/50 px-2.5 py-2">
                        <dt className="text-muted-foreground">Pendientes de subir</dt>
                        <dd className="tabular text-base font-bold">{snapshot.pendingUploads}</dd>
                      </div>
                      <div className="rounded-lg bg-muted/50 px-2.5 py-2">
                        <dt className="text-muted-foreground">Mutaciones locales</dt>
                        <dd className="tabular text-base font-bold">{snapshot.pendingMutations}</dd>
                      </div>
                      <div className="rounded-lg bg-muted/50 px-2.5 py-2">
                        <dt className="text-muted-foreground">Bloqueados</dt>
                        <dd className="tabular text-base font-bold">{snapshot.blockedUploads}</dd>
                      </div>
                      <div className="rounded-lg bg-muted/50 px-2.5 py-2">
                        <dt className="text-muted-foreground">Última sincronización</dt>
                        <dd className="font-semibold">{formatTimestamp(snapshot.lastSyncedAt)}</dd>
                      </div>
                    </dl>
                  ) : (
                    <p className="mt-3 text-xs text-muted-foreground">Sin estado de sincronización.</p>
                  )}
                  {snapshot?.lastError ? (
                    <p className="mt-2 rounded-lg bg-destructive-soft px-2.5 py-2 text-xs text-red-800">
                      {snapshot.lastError}
                    </p>
                  ) : null}
                  {snapshot && snapshot.blockedUploads > 0 ? (
                    <Button variant="outline" size="sm" className="mt-2 w-full" onClick={handleRetryBlocked}>
                      Reintentar boletos bloqueados
                    </Button>
                  ) : null}
                  {snapshot && snapshot.recentConflictNotices.length > 0 ? (
                    <div className="mt-3 space-y-1.5">
                      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Conflictos recientes
                      </div>
                      {snapshot.recentConflictNotices.map((notice) => (
                        <p
                          key={notice.id}
                          className="rounded-lg border border-amber-200 bg-warning-soft/60 px-2.5 py-1.5 text-[11px] text-amber-900"
                        >
                          {notice.message}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  <div className="mt-3 border-t border-border pt-3">
                    <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      Sucursales · último contacto
                    </div>
                    {branchesQuery.isLoading ? (
                      <div className="mt-2 h-16 animate-pulse rounded-lg bg-muted" />
                    ) : branches.length === 0 ? (
                      <p className="mt-2 text-xs text-muted-foreground">No hay sucursales configuradas.</p>
                    ) : (
                      <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto scrollbar-thin">
                        {branches.map((branch) => (
                          <li
                            key={branch.id}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border px-2.5 py-1.5 text-xs"
                          >
                            <span>
                              <span className="font-semibold">{branch.code}</span>{' '}
                              <span className="text-muted-foreground">{branch.name}</span>
                              {branch.isMainHub ? (
                                <Badge variant="default" className="ml-1.5 px-1.5 py-0 text-[10px]">
                                  Matriz
                                </Badge>
                              ) : null}
                            </span>
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {branch.lastSeenAt ? formatTimestamp(branch.lastSeenAt) : 'Sin reportar'}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : null}
            </div>
            <Badge variant="neutral" className="hidden lg:inline-flex">
              Terminal {terminalId}
            </Badge>
            <div className="hidden items-center gap-2 sm:flex">
              <div className="text-right leading-tight">
                <div className="text-sm font-semibold">{session.fullName}</div>
                <div className="text-[11px] text-muted-foreground">
                  {session.role === 'OWNER' ? 'Propietario' : 'Taquilla'}
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={handleSignOut} aria-label="Cerrar sesión">
                <LogOut className="h-4 w-4" />
                <span className="hidden md:inline">Salir</span>
              </Button>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="sm:hidden"
              onClick={handleSignOut}
              aria-label="Cerrar sesión"
            >
              <LogOut className="h-4 w-4" />
            </Button>
            <PrinterPopover />
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[1500px] flex-1 px-4 py-5 sm:px-6 sm:py-6">
        <CloudSessionBanner />
        <Outlet />
      </main>
    </div>
  );
}

export function AppShell() {
  return (
    <PrinterProvider>
      <Shell />
    </PrinterProvider>
  );
}
