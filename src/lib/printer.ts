import { Capacitor } from '@capacitor/core';
import { format } from 'date-fns';
import type { Transaction, StoreSettings, TransactionItemRecord } from './db';
import { CURRENCY_SYMBOL, NUMBER_LOCALE } from '@/lib/currency';
import i18n, { resolveLanguage } from '@/i18n';
import { charsPerLine, getReceiptOptions, printedLogoWidth, textLines } from '@/lib/receipt-options';

// Thermal printers use single-byte code pages, so printed labels drop accents and inverted marks.
const toPlain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[¡¿]/g, '');

/** Translator for printed labels (common:printer.*), defaulting to the current UI language. */
const printLabels = (language?: string) => {
  const t = i18n.getFixedT(resolveLanguage(language ?? i18n.language), 'common', 'printer');
  return (key: string, options?: Record<string, unknown>) => toPlain(t(key, options) as string);
};

const toastText = (key: string, options?: Record<string, unknown>) =>
  i18n.t(`printer.toast.${key}`, { ns: 'common', ...options }) as string;

declare global {
  interface Window {
    bluetoothSerial?: {
      isEnabled: (success: () => void, failure: (err: string) => void) => void;
      list: (success: (devices: Array<{ name: string; address: string; id: string }>) => void, failure: (err: string) => void) => void;
      connect: (address: string, success: () => void, failure: (err: string) => void) => void;
      write: (data: string | Uint8Array, success: () => void, failure: (err: string) => void) => void;
      disconnect: (success: () => void, failure: (err: string) => void) => void;
    };
  }
}

export interface BluetoothPrinter {
  name: string;
  address: string;
  id?: string;
}

interface PrintData {
  transaction: Transaction;
  items: TransactionItemRecord[];
  storeSettings: StoreSettings | undefined;
  paymentMethodName: string;
  cashierName?: string;
  language?: string;
  verifyUrl?: string; // si existe, se imprime un QR para verificar el recibo
  tracked?: boolean; // la venta tiene productos por encargo: el QR también lleva al seguimiento
}

/** Comandos ESC/POS (GS ( k) para imprimir un QR. Solo texto ASCII corto. */
export const escposQr = (data: string): string => {
  const ascii = data.replace(/[^\x20-\x7E]/g, '').slice(0, 120);
  const len = ascii.length + 3;
  const pL = String.fromCharCode(len % 256);
  const pH = String.fromCharCode(Math.floor(len / 256));
  return [
    '\x1D\x28\x6B\x04\x00\x31\x41\x32\x00', // modelo 2
    '\x1D\x28\x6B\x03\x00\x31\x43\x06', // tamaño del módulo
    '\x1D\x28\x6B\x03\x00\x31\x45\x31', // corrección de errores M
    `\x1D\x28\x6B${pL}${pH}\x31\x50\x30${ascii}`, // datos
    '\x1D\x28\x6B\x03\x00\x31\x51\x30', // imprimir
  ].join('');
};

const DEFAULT_PRINTER_KEY = 'kg_default_bluetooth_printer';

export const isNativePlatform = (): boolean => {
  return Capacitor.isNativePlatform();
};

export const getDefaultBluetoothPrinter = (): BluetoothPrinter | null => {
  try {
    const value = localStorage.getItem(DEFAULT_PRINTER_KEY);
    return value ? JSON.parse(value) as BluetoothPrinter : null;
  } catch {
    return null;
  }
};

export const setDefaultBluetoothPrinter = (printer: BluetoothPrinter | null): void => {
  try {
    if (printer) {
      localStorage.setItem(DEFAULT_PRINTER_KEY, JSON.stringify(printer));
    } else {
      localStorage.removeItem(DEFAULT_PRINTER_KEY);
    }
  } catch {
    // ignore storage errors
  }
};

export const listPairedBluetoothDevices = async (): Promise<BluetoothPrinter[]> => {
  if (!window.bluetoothSerial) return [];

  return new Promise((resolve, reject) => {
    window.bluetoothSerial?.isEnabled(
      () => {
        window.bluetoothSerial?.list(
          devices => resolve(devices.map(device => ({
            name: device.name,
            address: device.address,
            id: device.id,
          }))),
          err => reject(new Error(err)),
        );
      },
      () => reject(new Error(toastText('bluetoothOff'))),
    );
  });
};

export const getESCPOSData = ({
  transaction,
  items,
  storeSettings,
  paymentMethodName,
  cashierName,
  language,
  verifyUrl,
  tracked,
}: PrintData): string => {
  const lines: string[] = [];
  const t = printLabels(language);
  const opts = getReceiptOptions(storeSettings);
  const width = charsPerLine(opts.paperWidth);
  const rule = `${'-'.repeat(width)}\n`;
  
  lines.push('\x1B\x61\x01'); // Center align
  lines.push('\x1B\x45\x01'); // Bold on
  lines.push(`${storeSettings?.storeName || t('store')}\n`);
  lines.push('\x1B\x45\x00'); // Bold off
  for (const line of textLines(opts.header)) lines.push(`${line}\n`);
  if (opts.showAddress && storeSettings?.address) lines.push(`${storeSettings.address}\n`);
  if (opts.showPhone && storeSettings?.phone) lines.push(`${storeSettings.phone}\n`);
  lines.push(rule);
  lines.push(`${t('receiptNo')}: ${transaction.receiptNumber}\n`);
  lines.push(`${format(new Date(transaction.date), 'dd/MM/yyyy HH:mm')}\n`);
  if (opts.showPaymentMethod && paymentMethodName) lines.push(`${t('paymentMethod')}: ${paymentMethodName}\n`);
  if (opts.showCashier && cashierName) lines.push(`${t('cashier')}: ${cashierName}\n`);
  if (opts.showCustomer && transaction.customerName) lines.push(`${t('customer')}: ${transaction.customerName}\n`);
  if (transaction.tableNumber) lines.push(`${t('table')}: ${transaction.tableNumber}\n`);
  if (transaction.remarks) lines.push(`${t('notes')}: ${transaction.remarks}\n`);
  lines.push(rule);
  
  lines.push('\x1B\x61\x00'); // Left align
  const rp = (n: number) => `${CURRENCY_SYMBOL} ${n.toLocaleString(NUMBER_LOCALE)}`;
  const formatRow = (left: string, right: string) => {
    const spaceCount = width - left.length - right.length;
    return `${left}${' '.repeat(Math.max(1, spaceCount))}${right}\n`;
  };

  for (const item of items) {
    lines.push(`${item.productName}\n`);
    if (item.notes) lines.push(`  ${item.notes}\n`);
    lines.push(formatRow(`  ${item.quantity} x ${rp(item.price)}`, rp(item.subtotal)));
  }
  
  lines.push(rule);
  lines.push(formatRow(`${t('subtotal')}:`, rp(transaction.subtotal)));
  if (transaction.discountAmount > 0) {
    lines.push(formatRow(`${t('discount')}:`, `-${rp(transaction.discountAmount)}`));
  }
  if (transaction.shippingFee && transaction.shippingFee > 0) {
    lines.push(formatRow(`${t('shipping')}:`, rp(transaction.shippingFee)));
  }
  lines.push(formatRow(`${t('total')}:`, rp(transaction.total)));
  lines.push(formatRow(`${t('paid')}:`, rp(transaction.paymentAmount)));
  if (transaction.debtAmount && transaction.debtAmount > 0) {
    lines.push(formatRow(`${t('debt')}:`, rp(transaction.debtAmount)));
  } else {
    lines.push(formatRow(`${t('change')}:`, rp(transaction.change)));
  }
  lines.push(rule);
  lines.push('\x1B\x61\x01'); // Center
  const footer = textLines(opts.footer);
  for (const line of footer.length ? footer : [t('thanks')]) lines.push(`${line}\n`);
  if (verifyUrl && transaction.verifyCode) {
    lines.push(`\n${t(tracked ? 'verifyTracking' : 'verify')}\n`);
    lines.push(escposQr(verifyUrl));
    lines.push(`\n${transaction.verifyCode}\n`);
  }
  
  if (!opts.hideWatermark) {
    lines.push(`\n${t('watermarkLine1')}\n${t('watermarkLine2')}\n`);
  }
  lines.push('\n\n\n');

  // Las impresoras térmicas usan una página de códigos de un byte: sin tildes.
  return toPlain(lines.join(''));
};

/**
 * Bytes listos para enviar a la impresora: el logo de la tienda (si está
 * activado en Ajustes → Recibo) seguido del texto del recibo.
 */
export const buildReceiptBytes = async (printData: PrintData): Promise<Uint8Array> => {
  const textBytes = new TextEncoder().encode(getESCPOSData(printData));
  const opts = getReceiptOptions(printData.storeSettings);
  const logo = printData.storeSettings?.logo;
  if (!opts.printLogo || !logo) return textBytes;
  try {
    const logoBytes = await convertBase64ToEscPosImage(logo, printedLogoWidth(opts.logoSize, opts.paperWidth));
    if (!logoBytes) return textBytes;
    const alignCenter = new Uint8Array([27, 97, 1]); // ESC a 1
    const lineFeed = new Uint8Array([10]);
    const out = new Uint8Array(alignCenter.length + logoBytes.length + lineFeed.length + textBytes.length);
    out.set(alignCenter, 0);
    out.set(logoBytes, alignCenter.length);
    out.set(lineFeed, alignCenter.length + logoBytes.length);
    out.set(textBytes, alignCenter.length + logoBytes.length + lineFeed.length);
    return out;
  } catch (err) {
    console.error('Failed to convert and print logo:', err);
    return textBytes;
  }
};

export interface DailyReportPrintData {
  dateStr: string;
  periodStr: string;
  txCount: number;
  itemCount: number;
  grossSales: number;
  discount: number;
  netSales: number;
  paymentBreakdown: Array<{ name: string; amount: number; count: number }>;
  topProducts: Array<{ name: string; qty: number; revenue: number }>;
  storeSettings: StoreSettings | undefined;
  cashierName?: string;
  includeExpenses?: boolean;
  expensesAmount?: number;
  netProfit?: number;
  language?: string;
}

export const getDailyReportESCPOSData = ({
  dateStr,
  periodStr,
  txCount,
  itemCount,
  grossSales,
  discount,
  netSales,
  paymentBreakdown,
  topProducts,
  storeSettings,
  cashierName,
  includeExpenses,
  expensesAmount = 0,
  netProfit = 0,
  language,
}: DailyReportPrintData): string => {
  const lines: string[] = [];
  const t = printLabels(language);
  const rp = (n: number) => `${CURRENCY_SYMBOL} ${n.toLocaleString(NUMBER_LOCALE)}`;
  const width = charsPerLine(getReceiptOptions(storeSettings).paperWidth);

  const formatRow = (label: string, value: string) => {
    const spaceCount = width - label.length - value.length;
    return `${label}${' '.repeat(Math.max(1, spaceCount))}${value}\n`;
  };

  lines.push('\x1B\x61\x01'); // Center align
  lines.push(`${storeSettings?.storeName || t('store')}\n`);
  if (storeSettings?.address) lines.push(`${storeSettings.address}\n`);
  if (storeSettings?.phone) lines.push(`${storeSettings.phone}\n`);
  lines.push(`${'='.repeat(width)}\n`);
  lines.push(`${t('dailyTitle')}\n`);
  lines.push(`${dateStr}\n`);
  lines.push(`${'='.repeat(width)}\n\n`);

  lines.push('\x1B\x61\x00'); // Left align
  lines.push(`${t('period')}:\n`);
  lines.push(`${periodStr}\n\n`);

  lines.push(formatRow(t('txCount'), String(txCount)));
  lines.push(formatRow(t('itemCount'), String(itemCount)));
  lines.push('\n');

  lines.push(`${'-'.repeat(width)}\n`);
  lines.push(`${t('sales')}\n`);
  lines.push(`${'-'.repeat(width)}\n`);
  lines.push(formatRow(t('grossSales'), rp(grossSales)));
  if (discount > 0) {
    lines.push(formatRow(t('discount'), `-${rp(discount)}`));
  }
  lines.push(formatRow(t('netSales'), rp(netSales)));
  lines.push('\n');

  if (includeExpenses && expensesAmount > 0) {
    lines.push(`${'-'.repeat(width)}\n`);
    lines.push(`${t('expensesSection')}\n`);
    lines.push(`${'-'.repeat(width)}\n`);
    lines.push(formatRow(t('netSales'), rp(netSales)));
    lines.push(formatRow(t('expenses'), `-${rp(expensesAmount)}`));
    lines.push(formatRow(t('netProfit'), rp(netProfit)));
    lines.push('\n');
  }

  lines.push(`${'-'.repeat(width)}\n`);
  lines.push(`${t('payment')}\n`);
  lines.push(`${'-'.repeat(width)}\n`);
  if (paymentBreakdown.length === 0) {
    lines.push(`${t('noPayment')}\n`);
  } else {
    paymentBreakdown.forEach(method => {
      lines.push(formatRow(method.name, rp(method.amount)));
    });
  }
  lines.push('\n');

  lines.push(`${'-'.repeat(width)}\n`);
  lines.push(`${t('topProducts')}\n`);
  lines.push(`${'-'.repeat(width)}\n`);
  if (topProducts.length === 0) {
    lines.push(`${t('noSales')}\n`);
  } else {
    topProducts.forEach((p, idx) => {
      const num = `${idx + 1}. `;
      const qtyStr = `${p.qty}`;
      const maxNameLen = width - num.length - qtyStr.length - 2;
      const truncatedName = p.name.length > maxNameLen ? p.name.substring(0, maxNameLen) + '..' : p.name;
      const label = `${num}${truncatedName}`;
      lines.push(formatRow(label, qtyStr));
    });
  }
  lines.push('\n');

  lines.push(`${'='.repeat(width)}\n`);
  lines.push('\x1B\x61\x01'); // Center
  lines.push(`${t('endOfReport')}\n`);
  if (cashierName) lines.push(`${t('printedBy')}: ${cashierName}\n`);
  
  const hideWatermark = !!storeSettings?.hideWatermark;
  if (!hideWatermark) {
    lines.push(`\n${t('watermarkLine1')}\n${t('watermarkLine2')}\n`);
  }
  
  lines.push(`${'='.repeat(width)}\n\n\n\n`);

  return toPlain(lines.join(''));
};

/**
 * Convierte la imagen del logo en un mapa de bits ESC/POS (GS v 0).
 * Las zonas transparentes quedan en blanco y los grises se reparten con
 * difusión de error (Floyd–Steinberg), así los logos a color se ven bien en papel.
 */
export const logoToMonochrome = (
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array => {
  // Escala de grises sobre fondo blanco.
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const lum = rgba[i * 4] * 0.299 + rgba[i * 4 + 1] * 0.587 + rgba[i * 4 + 2] * 0.114;
    gray[i] = lum * a + 255 * (1 - a);
  }
  const widthBytes = Math.ceil(width / 8);
  const out = new Uint8Array(8 + widthBytes * height);
  out.set([29, 118, 48, 0, widthBytes % 256, Math.floor(widthBytes / 256), height % 256, Math.floor(height / 256)]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const old = gray[i];
      const black = old < 128;
      const err = old - (black ? 0 : 255);
      if (x + 1 < width) gray[i + 1] += (err * 7) / 16;
      if (y + 1 < height) {
        if (x > 0) gray[i + width - 1] += (err * 3) / 16;
        gray[i + width] += (err * 5) / 16;
        if (x + 1 < width) gray[i + width + 1] += err / 16;
      }
      if (black) out[8 + y * widthBytes + (x >> 3)] |= 1 << (7 - (x & 7));
    }
  }
  return out;
};

/** Ancho y alto impresos: como máximo `maxWidth` de ancho y de alto; el ancho, múltiplo de 8. */
export const printedLogoSize = (imgWidth: number, imgHeight: number, maxWidth: number) => {
  const aspect = imgWidth / imgHeight;
  const width = Math.max(8, Math.floor(Math.min(maxWidth, maxWidth * aspect) / 8) * 8);
  const height = Math.max(1, Math.round(width / aspect));
  return { width, height };
};

export const convertBase64ToEscPosImage = (
  base64Str: string,
  targetWidth = 224
): Promise<Uint8Array | null> => {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        const { width, height } = printedLogoSize(img.naturalWidth || img.width, img.naturalHeight || img.height, targetWidth);
        canvas.width = width;
        canvas.height = height;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, width, height);
        resolve(logoToMonochrome(ctx.getImageData(0, 0, width, height).data, width, height));
      } catch (err) {
        console.error('Error converting image to ESC/POS:', err);
        resolve(null);
      }
    };
    img.onerror = () => {
      resolve(null);
    };
    img.src = base64Str;
  });
};

export const printRawNativeBluetooth = async (
  rawText: string | Uint8Array,
  toast: { info: (m: string) => void; success: (m: string) => void; error: (m: string) => void }
): Promise<boolean> => {
  if (!window.bluetoothSerial) {
    toast.error(toastText('pluginUnavailable'));
    return false;
  }

  const defaultPrinter = getDefaultBluetoothPrinter();
  if (!defaultPrinter) {
    toast.error(toastText('noDefaultPrinter'));
    return false;
  }

  return new Promise((resolve) => {
    window.bluetoothSerial?.isEnabled(
      () => {
        toast.info(toastText('searching'));
        window.bluetoothSerial?.list(
          async (devices) => {
            if (devices.length === 0) {
              toast.error(toastText('noPaired'));
              resolve(false);
              return;
            }

            const printer = devices.find(d => d.address === defaultPrinter.address);
            if (!printer) {
              toast.error(toastText('printerNotFound', { name: defaultPrinter.name }));
              resolve(false);
              return;
            }

            toast.info(toastText('connecting', { name: printer.name }));
            window.bluetoothSerial?.connect(
              printer.address,
              () => {
                toast.info(toastText('printing'));
                const data = typeof rawText === 'string'
                  ? new TextEncoder().encode(rawText)
                  : rawText;

                window.bluetoothSerial?.write(
                  data,
                  () => {
                    toast.success(toastText('success'));
                    window.bluetoothSerial?.disconnect(() => {}, () => {});
                    resolve(true);
                  },
                  (err) => {
                    toast.error(toastText('printFailed', { error: err }));
                    window.bluetoothSerial?.disconnect(() => {}, () => {});
                    resolve(false);
                  }
                );
              },
              (err) => {
                toast.error(toastText('connectFailed', { error: err }));
                resolve(false);
              }
            );
          },
          (err) => {
            toast.error(toastText('listFailed', { error: err }));
            resolve(false);
          }
        );
      },
      () => {
        toast.error(toastText('bluetoothOffHint'));
        resolve(false);
      }
    );
  });
};

export const printNativeBluetooth = async (
  printData: PrintData,
  toast: { info: (m: string) => void; success: (m: string) => void; error: (m: string) => void }
): Promise<boolean> => {
  return printRawNativeBluetooth(await buildReceiptBytes(printData), toast);
};

