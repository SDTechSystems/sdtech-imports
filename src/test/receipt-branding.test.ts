import { describe, it, expect } from 'vitest';
import type { StoreSettings, Transaction } from '@/lib/db';
import { excelAccent, hexToHsl, hslToHex, needsDarkText, normalizeHex, resolveThemeColor } from '@/lib/brand-color';
import { charsPerLine, getReceiptOptions, printedLogoWidth, textLines } from '@/lib/receipt-options';
import { getESCPOSData, logoToMonochrome, printedLogoSize } from '@/lib/printer';
import { fitWithin } from '@/lib/image-utils';

describe('brand color', () => {
  it('reads preset hues and custom hex colors', () => {
    expect(resolveThemeColor('205')).toEqual({ h: 205, s: 100, l: 35 });
    expect(normalizeHex('0a7')).toBe('#00AA77');
    expect(hslToHex(hexToHsl('#0A7CC1'))).toBe('#0A7CC1');
    expect(Math.round(resolveThemeColor('#0A7CC1').h)).toBe(203);
    expect(resolveThemeColor(undefined)).toEqual(resolveThemeColor('205'));
    expect(resolveThemeColor('142')).toEqual({ h: 142, s: 71, l: 45 });
  });

  it('uses dark text on light colors', () => {
    expect(needsDarkText('#FFE14D')).toBe(true);
    expect(needsDarkText('#0A3D91')).toBe(false);
    expect(excelAccent('#FFE14D')).toEqual({ fill: 'FFFFE14D', font: 'FF111827' });
    expect(excelAccent('#0A3D91').font).toBe('FFFFFFFF');
  });
});

describe('receipt options', () => {
  it('defaults to the previous receipt layout', () => {
    const o = getReceiptOptions(undefined);
    expect(o).toMatchObject({ showLogo: true, printLogo: false, paperWidth: 58, showCashier: true, logoSize: 'medium' });
    expect(charsPerLine(80)).toBe(48);
    expect(printedLogoWidth('large', 58) % 8).toBe(0);
  });

  it('keeps inner blank lines but drops trailing ones', () => {
    expect(textLines('NIT 123\n\nIG @x\n\n\n')).toEqual(['NIT 123', '', 'IG @x']);
  });

  it('keeps the logo shape when fitting it', () => {
    expect(fitWithin(2000, 500, 600)).toEqual({ width: 600, height: 150 });
    expect(fitWithin(300, 100, 600)).toEqual({ width: 300, height: 100 });
    // Logo alto: no pasa del ancho máximo en ninguna dirección.
    expect(printedLogoSize(100, 400, 224)).toEqual({ width: 56, height: 224 });
    expect(printedLogoSize(800, 200, 224)).toEqual({ width: 224, height: 56 });
  });

  it('turns transparent pixels white and dark pixels black', () => {
    // 8 × 1: 4 negros opacos, 4 transparentes.
    const rgba = new Uint8ClampedArray(8 * 4);
    for (let x = 0; x < 4; x++) rgba.set([0, 0, 0, 255], x * 4);
    const bytes = logoToMonochrome(rgba, 8, 1);
    expect([...bytes.slice(0, 8)]).toEqual([29, 118, 48, 0, 1, 0, 1, 0]);
    expect(bytes[8]).toBe(0b11110000);
  });
});

describe('printed receipt with options', () => {
  const tx: Transaction = {
    id: 1, subtotal: 15000, discountType: null, discountValue: 0, discountAmount: 0, total: 15000,
    paymentMethodId: 1, paymentAmount: 20000, change: 5000, profit: 0, date: new Date('2026-11-28T10:00:00'),
    receiptNumber: 'R-1', status: 'completed', customerName: 'Luis',
  };
  const items = [{ transactionId: 1, productId: 1, productName: 'Café', quantity: 1, price: 15000, hpp: 0, discountType: null, discountValue: 0, discountAmount: 0, subtotal: 15000 }];
  const settings = (extra: Partial<StoreSettings>): StoreSettings => ({
    storeName: 'Tienda Ñandú', address: 'Calle 1', phone: '300', receiptFooter: '', onboardingDone: true, lastBackupAt: null, deviceId: 'x', ...extra,
  });

  it('prints header lines, hides chosen fields and widens to 80 mm', () => {
    const out = getESCPOSData({
      transaction: tx, items, paymentMethodName: 'Efectivo', cashierName: 'Ana',
      storeSettings: settings({ receiptHeader: 'NIT 900.123\nRégimen simple', receiptShowCashier: false, receiptShowPhone: false, receiptFooter: 'Gracias\nVuelva pronto', receiptPaperWidth: 80 }),
    });
    expect(out).toContain('NIT 900.123\nRegimen simple\n');
    expect(out).toContain('Tienda Nandu');
    expect(out).not.toContain('Ana');
    expect(out).not.toContain('300\n');
    expect(out).toContain('Luis');
    expect(out).toContain('Gracias\nVuelva pronto\n');
    expect(out).toContain(`${'-'.repeat(48)}\n`);
  });
});
