import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './app/App';
import { bootstrapApp, type CoreServices } from './app/container';

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root was not found');

const root = createRoot(container);

function BootScreen({ error }: { error?: string }) {
  return (
    <div className="grid min-h-screen place-items-center bg-background px-4">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-8 text-center shadow-[var(--shadow-card)]">
        <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-xl bg-primary text-base font-bold text-primary-foreground">
          UT
        </div>
        <h1 className="text-lg font-bold tracking-tight">UrbanTi Control</h1>
        {error ? (
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              No se pudo abrir la base local del terminal. Tus datos no se modificaron.
            </p>
            <p className="mt-3 rounded-lg bg-destructive-soft px-3 py-2 text-left text-xs text-red-800">{error}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 h-10 w-full rounded-lg bg-primary text-sm font-semibold text-primary-foreground hover:bg-blue-700"
            >
              Reintentar
            </button>
          </>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground" role="status">
            Preparando base local y catálogo sin conexión…
          </p>
        )}
      </div>
    </div>
  );
}

async function start() {
  root.render(
    <StrictMode>
      <BootScreen />
    </StrictMode>,
  );
  try {
    const services: CoreServices = await bootstrapApp();
    root.render(
      <StrictMode>
        <App services={services} />
      </StrictMode>,
    );
  } catch (error) {
    // Never leak stack traces or database paths to the end-user screen.
    const message = error instanceof Error ? error.message : 'Error desconocido al inicializar';
    root.render(
      <StrictMode>
        <BootScreen error={message} />
      </StrictMode>,
    );
  }
}

void start();
