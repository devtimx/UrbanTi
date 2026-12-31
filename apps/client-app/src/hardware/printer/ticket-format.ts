import { buildTicketPrintLines, type TicketPrintData } from '@urbanti/shared-domain';
import { EscPosBuilder, wrapText, type PaperWidth } from './escpos-encoder';

export interface TicketEscPosOptions {
  paperWidth?: PaperWidth;
  qrModuleSize?: number;
}

/**
 * Builds the full ESC/POS byte stream for one ticket: branded header, body
 * lines, native QR code and automatic cut. Uses the shared receipt view model
 * so the printed ticket always carries the LFPDPPP notice and insurance legend.
 */
export function buildTicketEscPos(data: TicketPrintData, options: TicketEscPosOptions = {}): Uint8Array {
  const builder = new EscPosBuilder(options.paperWidth ?? 58);
  const lines = buildTicketPrintLines(data);
  const width = builder.columns;
  const rule = '-'.repeat(width);
  const qrModuleSize = options.qrModuleSize ?? (builder.paperWidth === 80 ? 8 : 6);

  builder.init();
  builder.align('center').bold(true).size(1, 1);
  for (const line of wrapText(lines[0] ?? '', Math.floor(width / 2))) builder.line(line);
  builder.size(0, 0).bold(false);
  for (const line of wrapText(lines[1] ?? '', width)) builder.line(line);
  builder.line(lines[2] ?? '');
  builder.align('left').line(rule);

  const bodyStart = 4; // skip the top rule line produced by buildTicketPrintLines
  const footerMarker = 'Conserve este boleto';
  let footerLines: string[] = [];
  for (let index = bodyStart; index < lines.length; index += 1) {
    const raw = lines[index] ?? '';
    if (raw === '--------------------------------') {
      builder.line(rule);
      continue;
    }
    if (raw.startsWith(footerMarker)) {
      footerLines = wrapText(raw, width);
      continue;
    }
    const isTotal = raw.startsWith('Total:');
    if (isTotal) {
      builder.bold(true).size(0, 1);
      for (const line of wrapText(raw, width)) builder.line(line);
      builder.size(0, 0).bold(false);
      continue;
    }
    for (const line of wrapText(raw, width)) builder.line(line);
  }

  builder.feed(1).align('center').qr(data.qrToken, qrModuleSize, 'M').feed(1).align('center').bold(true);
  for (const line of footerLines) builder.line(line);
  builder.bold(false).feed(2).cut();
  return builder.build();
}

/** Builds a plain ESC/POS cut sheet for cash shift X/Z reports. */
export function buildReportEscPos(title: string, lines: readonly string[], paperWidth: PaperWidth = 58): Uint8Array {
  const builder = new EscPosBuilder(paperWidth);
  const width = builder.columns;
  builder.init().align('center').bold(true).text(title).raw(0x0a).bold(false).line('-'.repeat(width));
  builder.align('left');
  for (const line of lines) {
    for (const wrapped of wrapText(line, width)) builder.line(wrapped);
  }
  builder.feed(2).cut();
  return builder.build();
}
