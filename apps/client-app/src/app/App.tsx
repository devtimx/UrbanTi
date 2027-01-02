import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, Navigate, RouterProvider } from '@tanstack/react-router';
import { AppShell } from './AppShell';
import type { CoreServices } from './container';
import { ServicesProvider } from './services-context';
import { BackupPage } from '@/features/backup/BackupPage';
import { CashShiftPage } from '@/features/cash-shift/CashShiftPage';
import { PosPage } from '@/features/pos/PosPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

const rootRoute = createRootRoute({ component: AppShell });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => <Navigate to="/pos" replace />,
});

const posRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pos',
  component: PosPage,
});

const cashShiftRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/corte',
  component: CashShiftPage,
});

const backupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/backup',
  component: BackupPage,
});

const routeTree = rootRoute.addChildren([indexRoute, posRoute, cashShiftRoute, backupRoute]);

const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  scrollRestoration: true,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

export function App({ services }: { services: CoreServices }) {
  return (
    <ServicesProvider services={services}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ServicesProvider>
  );
}
