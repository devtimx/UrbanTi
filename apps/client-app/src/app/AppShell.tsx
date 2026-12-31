import { useQueryClient } from '@tanstack/react-query';
import { Link, Outlet } from '@tanstack/react-router';
import { LogOut, Printer, Settings2, Wifi, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useOnlineStatus } from '@/app/use-connectivity';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { PinLogin } from '@/features/auth/PinLogin';
import { PrinterProvider, usePrinter } from '@/hardware/printer/printer-context';
import type { PaperWidth } from '@/hardware/printer/escpos-encoder';
import { useSessionStore } from '@/store/session-store';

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
  const online = useOnlineStatus();
  const queryClient = useQueryClient();
  const { session, terminalId, signOut, refreshValidity } = useSessionStore();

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
    signOut();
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
          </nav>

          <div className="ml-auto flex items-center gap-2 sm:gap-3">
            <Badge variant={online ? 'outline' : 'success'} className="hidden md:inline-flex">
              {online ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
              {online ? 'En línea' : 'Sin internet · Local'}
            </Badge>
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
