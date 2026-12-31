/**
 * Minimal ESC/POS command encoder for 58mm and 80mm thermal ticket printers.
 * Pure byte generation with no platform dependencies so it runs unchanged on
 * Tauri desktop/mobile (forwarded to Rust for RAW spooling) and in tests.
 */
export type PaperWidth = 58 | 80;
export type EscPosAlign = 'left' | 'center' | 'right';

export const ESC = 0x1b;
export const GS = 0x1d;
export const LF = 0x0a;

const ALIGN_CODE: Record<EscPosAlign, number> = { left: 0, center: 1, right: 2 };

/** Column widths for Font A at 58mm (32 cols) and 80mm (48 cols). */
export function columnsForPaper(width: PaperWidth): number {
  return width === 80 ? 48 : 32;
}

/**
 * Thermal printers in Mexican ticket booths frequently run in CP437/CP858
 * without UTF-8 support, so accented characters are transliterated to ASCII
 * to avoid garbled names and addresses. "Ñ" maps to "N" intentionally.
 */
export function toPrinterAscii(text: string): string {
  return text
    .replace(/[×x]/g, 'x')
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e\n]/g, ' ');
}

export function wrapText(text: string, width: number): string[] {
  const paragraphs = toPrinterAscii(text).split('\n');
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      if (word.length > width) {
        if (current) {
          lines.push(current);
          current = '';
        }
        for (let i = 0; i < word.length; i += width) {
          lines.push(word.slice(i, i + width));
        }
        continue;
      }
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= width) {
        current += ` ${word}`;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

export class EscPosBuilder {
  private readonly bytes: number[] = [];
  private readonly encoder = new TextEncoder();

  constructor(readonly paperWidth: PaperWidth = 58) {}

  get columns(): number {
    return columnsForPaper(this.paperWidth);
  }

  raw(...values: number[]): this {
    for (const value of values) this.bytes.push(value & 0xff);
    return this;
  }

  init(): this {
    return this.raw(ESC, 0x40);
  }

  align(align: EscPosAlign): this {
    return this.raw(ESC, 0x61, ALIGN_CODE[align]);
  }

  bold(enabled: boolean): this {
    return this.raw(ESC, 0x45, enabled ? 1 : 0);
  }

  /** Double width and height (0..7 per axis, 0 = normal). */
  size(widthMultiplier = 0, heightMultiplier = 0): this {
    return this.raw(GS, 0x21, ((widthMultiplier & 0x07) << 4) | (heightMultiplier & 0x07));
  }

  text(value: string): this {
    const encoded = this.encoder.encode(toPrinterAscii(value));
    for (const byte of encoded) this.bytes.push(byte);
    return this;
  }

  line(value = ''): this {
    return this.text(value).raw(LF);
  }

  feed(lines = 1): this {
    return this.raw(ESC, 0x64, lines & 0xff);
  }

  /** Full paper cut with feed (GS V 65 n). */
  cut(): this {
    return this.raw(GS, 0x56, 0x41, 0x03);
  }

  /**
   * Prints a QR code using the native GS ( k commands (model 2). The payload
   * stays in printer memory until the next QR command overwrites it.
   */
  qr(data: string, moduleSize = 6, errorCorrection: 'L' | 'M' | 'Q' | 'H' = 'M'): this {
    const payload = this.encoder.encode(data);
    if (payload.length === 0 || payload.length > 2000) {
      throw new Error('QR payload length must be between 1 and 2000 bytes');
    }
    const size = Math.max(1, Math.min(16, Math.trunc(moduleSize)));
    const ec = { L: 48, M: 49, Q: 50, H: 51 }[errorCorrection];

    // Select model 2.
    this.raw(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00);
    // Module size.
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, size);
    // Error correction level.
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, ec);
    // Store data: pL + pH = payload length + 3 (cn, fn, m).
    const length = payload.length + 3;
    this.raw(GS, 0x28, 0x6b, length & 0xff, (length >> 8) & 0xff, 0x31, 0x50, 0x30);
    for (const byte of payload) this.bytes.push(byte);
    // Print stored symbol.
    this.raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);
    return this;
  }

  build(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

export function encodeEscPosText(text: string): Uint8Array {
  return new TextEncoder().encode(toPrinterAscii(text));
}
