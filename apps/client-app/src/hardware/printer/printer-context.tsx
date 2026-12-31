import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import {
  createTicketPrinter,
  loadPrinterSettings,
  savePrinterSettings,
  type PrinterSettings,
  type TicketPrinter,
} from './printer';

interface PrinterContextValue {
  settings: PrinterSettings;
  printer: TicketPrinter;
  updateSettings(next: PrinterSettings): void;
}

const PrinterContext = createContext<PrinterContextValue | null>(null);

export function PrinterProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<PrinterSettings>(() => loadPrinterSettings());
  const updateSettings = useCallback((next: PrinterSettings) => {
    savePrinterSettings(next);
    setSettings(next);
  }, []);
  const printer = useMemo(() => createTicketPrinter(settings), [settings]);
  const value = useMemo(() => ({ settings, printer, updateSettings }), [settings, printer, updateSettings]);
  return <PrinterContext.Provider value={value}>{children}</PrinterContext.Provider>;
}

export function usePrinter(): PrinterContextValue {
  const context = useContext(PrinterContext);
  if (!context) throw new Error('PrinterProvider is missing above this component');
  return context;
}
