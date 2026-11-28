import type { StoreSettings } from '@/lib/db';

/**
 * Opciones del recibo que la tienda edita en Ajustes → Recibo. Se aplican igual
 * al recibo en imagen (descargar / compartir) y al impreso en impresora térmica.
 */

export type LogoSize = 'small' | 'medium' | 'large';
export type PaperWidth = 58 | 80;

export interface ReceiptOptions {
  showLogo: boolean; // recibo en imagen
  printLogo: boolean; // impresora térmica
  logoSize: LogoSize;
  header: string; // líneas bajo el nombre: NIT, régimen, redes, horario…
  footer: string;
  showAddress: boolean;
  showPhone: boolean;
  showCashier: boolean;
  showCustomer: boolean;
  showPaymentMethod: boolean;
  hideWatermark: boolean;
  paperWidth: PaperWidth;
}

export const RECEIPT_HEADER_MAX = 160;
export const RECEIPT_FOOTER_MAX = 200;

export function getReceiptOptions(s: StoreSettings | undefined): ReceiptOptions {
  return {
    showLogo: s?.receiptShowLogo ?? true,
    printLogo: s?.printLogo ?? false,
    logoSize: s?.receiptLogoSize ?? 'medium',
    header: s?.receiptHeader ?? '',
    footer: s?.receiptFooter ?? '',
    showAddress: s?.receiptShowAddress ?? true,
    showPhone: s?.receiptShowPhone ?? true,
    showCashier: s?.receiptShowCashier ?? true,
    showCustomer: s?.receiptShowCustomer ?? true,
    showPaymentMethod: s?.receiptShowPaymentMethod ?? true,
    hideWatermark: s?.hideWatermark ?? false,
    paperWidth: s?.receiptPaperWidth === 80 ? 80 : 58,
  };
}

/** Caracteres por línea con la fuente normal de la impresora. */
export function charsPerLine(width: PaperWidth): number {
  return width === 80 ? 48 : 32;
}

/** Ancho del logo impreso, en puntos (múltiplo de 8). 58 mm ≈ 384 puntos; 80 mm ≈ 576. */
export function printedLogoWidth(size: LogoSize, width: PaperWidth): number {
  const table: Record<PaperWidth, Record<LogoSize, number>> = {
    58: { small: 144, medium: 224, large: 320 },
    80: { small: 192, medium: 320, large: 448 },
  };
  return table[width][size];
}

/** Tamaño máximo del logo en el recibo en imagen (el recibo mide 280 px de ancho). */
export function screenLogoBox(size: LogoSize): { maxWidth: number; maxHeight: number } {
  return {
    small: { maxWidth: 120, maxHeight: 48 },
    medium: { maxWidth: 180, maxHeight: 72 },
    large: { maxWidth: 240, maxHeight: 110 },
  }[size];
}

/** Líneas de texto libres, sin vacías al final y con el máximo de líneas indicado. */
export function textLines(text: string, maxLines = 6): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l, i, all) => l || all.slice(i + 1).some(Boolean))
    .slice(0, maxLines);
}
