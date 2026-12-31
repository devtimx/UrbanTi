import { createContext, useContext, type ReactNode } from 'react';
import type { CoreServices } from './container';

const ServicesContext = createContext<CoreServices | null>(null);

export function ServicesProvider({ services, children }: { services: CoreServices; children: ReactNode }) {
  return <ServicesContext.Provider value={services}>{children}</ServicesContext.Provider>;
}

export function useServices(): CoreServices {
  const services = useContext(ServicesContext);
  if (!services) throw new Error('ServicesProvider is missing above this component');
  return services;
}
