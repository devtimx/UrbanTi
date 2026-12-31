import { buildTicketPrintLines, type TicketPrintData } from '@urbanti/shared-domain';
import type { PaperWidth } from './escpos-encoder';
import { buildReportEscPos, buildTicketEscPos } from './ticket-format';

export type PrintOutcome =
  | { printed: true; transport: 'tauri-escpos' | 'browser' }
  | { printed: false; transport: 'tauri-escpos' | 'browser'; reason: string };

export interface TicketPrinter {
  readonly transport: 'tauri-escpos' | 'browser';
  printTicket(data: TicketPrintData): Promise<PrintOutcome>;
  printReport(title: string, lines: readonly string[]): Promise<PrintOutcome>;
}

const PRINTER_NAME_KEY = 'urbanti.printer.name';
const PAPER_WIDTH_KEY = 'urbanti.printer.width';

export interface PrinterSettings {
  printerName: string;
  paperWidth: PaperWidth;
}

export function loadPrinterSettings(storage?: Pick<Storage, 'getItem'>): PrinterSettings {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    const name = target?.getItem(PRINTER_NAME_KEY) ?? '';
    const width = target?.getItem(PAPER_WIDTH_KEY) === '80' ? 80 : 58;
    return { printerName: name, paperWidth: width };
  } catch {
    return { printerName: '', paperWidth: 58 };
  }
}

export function savePrinterSettings(settings: PrinterSettings, storage?: Pick<Storage, 'setItem'>): void {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    target?.setItem(PRINTER_NAME_KEY, settings.printerName.trim());
    target?.setItem(PAPER_WIDTH_KEY, String(settings.paperWidth));
  } catch {
    // Preferences stay in memory when storage is unavailable.
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** Sends RAW ESC/POS bytes to the Tauri Rust command that writes to the spooler/device. */
export function createTauriEscPosPrinter(settings: PrinterSettings): TicketPrinter {
  const sendRaw = async (bytes: Uint8Array): Promise<PrintOutcome> => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('print_escpos', {
        printerName: settings.printerName.trim() || null,
        data: Array.from(bytes),
      });
      return { printed: true, transport: 'tauri-escpos' };
    } catch (error) {
      return {
        printed: false,
        transport: 'tauri-escpos',
        reason: error instanceof Error ? error.message : 'No se pudo imprimir en la impresora térmica',
      };
    }
  };

  return {
    transport: 'tauri-escpos',
    printTicket(data) {
      return sendRaw(buildTicketEscPos(data, { paperWidth: settings.paperWidth }));
    },
    printReport(title, lines) {
      return sendRaw(buildReportEscPos(title, lines, settings.paperWidth));
    },
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function printViaBrowser(html: string): Promise<PrintOutcome> {
  try {
    if (typeof document === 'undefined') {
      return { printed: false, transport: 'browser', reason: 'La impresión del navegador no está disponible' };
    }
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);
    const frameWindow = iframe.contentWindow;
    const frameDocument = iframe.contentDocument;
    if (!frameWindow || !frameDocument) {
      iframe.remove();
      return { printed: false, transport: 'browser', reason: 'No se pudo preparar la ventana de impresión' };
    }
    frameDocument.open();
    frameDocument.write(html);
    frameDocument.close();

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      frameWindow.addEventListener('afterprint', finish, { once: true });
      window.setTimeout(finish, 1500);
    });
    frameWindow.focus();
    frameWindow.print();
    window.setTimeout(() => iframe.remove(), 2000);
    return { printed: true, transport: 'browser' };
  } catch (error) {
    return {
      printed: false,
      transport: 'browser',
      reason: error instanceof Error ? error.message : 'No se pudo abrir el diálogo de impresión',
    };
  }
}

/**
 * Browser fallback: opens a 58mm-formatted receipt in a hidden iframe and
 * triggers the system print dialog. Works in Web PWA and as Tauri fallback
 * when no ESC/POS printer is configured.
 */
export function createBrowserPrinter(paperWidth: PaperWidth = 58): TicketPrinter {
  const widthMm = paperWidth === 80 ? '76mm' : '56mm';
  return {
    transport: 'browser',
    async printTicket(data) {
      let qrDataUrl = '';
      try {
        const QRCode = await import('qrcode');
        qrDataUrl = await QRCode.toDataURL(data.qrToken, { margin: 1, width: 220, errorCorrectionLevel: 'M' });
      } catch {
        qrDataUrl = '';
      }
      const lines = buildTicketPrintLines(data);
      const body = lines
        .slice(3)
        .map((line) => {
          if (line === '--------------------------------') return '<hr />';
          if (line.startsWith('FOLIO:')) return `<div class="folio">${escapeHtml(line)}</div>`;
          if (line.startsWith('Total:')) return `<div class="total">${escapeHtml(line)}</div>`;
          if (line.startsWith('Aviso de Privacidad') || line.startsWith('Seguro de viajero')) {
            return `<div class="fine">${escapeHtml(line)}</div>`;
          }
          return `<div>${escapeHtml(line)}</div>`;
        })
        .join('');
      const header = `<div class="center bold">${escapeHtml(lines[0] ?? '')}</div><div class="center">${escapeHtml(lines[1] ?? '')}</div><div class="center">${escapeHtml(lines[2] ?? '')}</div>`;
      const html = `<!doctype html><html lang="es-MX"><head><meta charset="utf-8" /><title>${escapeHtml(data.folio)}</title>
<style>
  @page { size: ${widthMm} auto; margin: 2mm; }
  * { box-sizing: border-box; }
  body { font-family: "Courier New", ui-monospace, monospace; font-size: 11px; line-height: 1.35; width: ${widthMm}; margin: 0 auto; color: #111; }
  .center { text-align: center; } .bold { font-weight: 700; font-size: 13px; } .folio { font-weight: 700; font-size: 13px; }
  .total { font-weight: 700; font-size: 14px; } .fine { font-size: 9.5px; margin-top: 4px; }
  hr { border: 0; border-top: 1px dashed #111; margin: 5px 0; }
  .qr { display: block; margin: 8px auto 4px; width: 150px; height: 150px; image-rendering: pixelated; }
</style></head><body>${header}<hr />${body}${qrDataUrl ? `<img class="qr" src="${qrDataUrl}" alt="QR ${escapeHtml(data.folio)}" />` : ''}</body></html>`;
      return printViaBrowser(html);
    },
    async printReport(title, lines) {
      const html = `<!doctype html><html lang="es-MX"><head><meta charset="utf-8" /><title>${escapeHtml(title)}</title>
<style>
  @page { size: ${widthMm} auto; margin: 2mm; }
  body { font-family: "Courier New", ui-monospace, monospace; font-size: 11px; line-height: 1.4; width: ${widthMm}; margin: 0 auto; color: #111; white-space: pre-wrap; }
  h1 { font-size: 13px; text-align: center; margin: 0 0 6px; }
</style></head><body><h1>${escapeHtml(title)}</h1>${escapeHtml(lines.join('\n'))}</body></html>`;
      return printViaBrowser(html);
    },
  };
}

/** Chooses native ESC/POS on Tauri when a printer is configured, else browser printing. */
export function createTicketPrinter(settings: PrinterSettings, tauri: boolean = isTauriRuntime()): TicketPrinter {
  if (tauri && settings.printerName.trim().length > 0) {
    return createTauriEscPosPrinter(settings);
  }
  return createBrowserPrinter(settings.paperWidth);
}
