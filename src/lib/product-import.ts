/**
 * Importación masiva de productos desde CSV o Excel.
 *
 * Si el encabezado trae nombres de columna conocidos (en español, inglés o los
 * antiguos en indonesio), las columnas se buscan por nombre y pueden venir en
 * cualquier orden: así sirve también el CSV de inventario que exporta la app.
 * Si no, se leen por posición, en el orden de la plantilla:
 *   1 Nombre · 2 SKU · 3 Categoría · 4 Precio · 5 Costo · 6 Controlar stock
 *   7 Stock inicial · 8 Unidad · 9 Código de barras · 10 Descripción · 11 Por encargo
 *   12 En tránsito · 13 Proveedor
 *
 * "En tránsito" es la cantidad que ya se pagó y viene en camino: no suma al
 * inventario; se guarda como compra en tránsito y entra al stock cuando se
 * marca como recibida (ver src/lib/imports.ts).
 */

import { db, type Product, type StockIn } from '@/lib/db';
import { newOrderId } from '@/lib/imports';

/** Máximo de filas que se procesan por archivo. */
export const PRODUCT_IMPORT_LIMIT = 500;

/** Separador de la plantilla CSV: Excel en español (coma decimal) usa punto y coma. */
export const CSV_SEPARATOR = ';';

export interface ProductImportRow {
  rowNum: number;
  name: string;
  sku: string;
  categoryName: string;
  price: number;
  hpp: number;
  trackStock: boolean;
  stock: number;
  unit: string;
  barcode?: string;
  description?: string;
  preorder: boolean;
  /** Unidades pagadas que vienen en camino (0 si no hay). */
  inTransit: number;
  /** Proveedor de la compra en tránsito (opcional). */
  supplierName?: string;
  /** La categoría no existe y se creará al guardar. */
  newCategory: boolean;
  /** La unidad no existe y se creará al guardar. */
  newUnit: boolean;
  isValid: boolean;
  errors: string[];
}

export interface ProductImportContext {
  categories: { name: string }[];
  units: { name: string }[];
  /** SKU en minúsculas → nombre del producto que ya lo usa (activo o eliminado). */
  existingSkus: Map<string, string>;
  t: (key: string) => string;
}

const norm = (s: string) => s.toLowerCase().trim();

export type ProductField =
  | 'name' | 'sku' | 'category' | 'price' | 'hpp' | 'trackStock' | 'stock'
  | 'unit' | 'barcode' | 'description' | 'preorder' | 'inTransit' | 'supplier';

/** Columna (desde 0) de cada campo; undefined si el archivo no la trae. */
export type ProductColumns = Partial<Record<ProductField, number>>;

/** Orden de la plantilla, para archivos sin encabezado reconocible. */
export const TEMPLATE_COLUMNS: ProductColumns = {
  name: 0, sku: 1, category: 2, price: 3, hpp: 4, trackStock: 5, stock: 6,
  unit: 7, barcode: 8, description: 9, preorder: 10, inTransit: 11, supplier: 12,
};

/** Columnas que lee el lector de Excel (las primeras N). */
export const MAX_IMPORT_COLUMNS = 30;

/** Nombres de encabezado aceptados para cada campo (ya normalizados con `headerKey`). */
const HEADER_ALIASES: Record<ProductField, string[]> = {
  name: ['nombre del producto', 'nombre', 'producto', 'product name', 'name', 'product', 'nama produk'],
  sku: ['sku', 'codigo', 'referencia'],
  category: ['categoria', 'category', 'kategori'],
  price: ['precio de venta', 'precio venta', 'precio', 'price', 'selling price', 'sale price', 'harga jual'],
  hpp: ['costo', 'costo unitario', 'cost', 'unit cost', 'hpp', 'harga modal', 'harga beli'],
  trackStock: ['controlar stock', 'track stock', 'lacak stok'],
  stock: ['stock inicial', 'stock', 'existencias', 'initial stock', 'cantidad', 'cantidad que llego', 'stok awal', 'stok'],
  unit: ['unidad', 'unit', 'satuan'],
  barcode: ['codigo de barras', 'barcode'],
  description: ['descripcion', 'description', 'deskripsi'],
  preorder: ['por encargo', 'preorder', 'pre-order', 'pre order'],
  inTransit: ['en transito', 'cantidad en transito', 'transito', 'in transit', 'quantity in transit'],
  supplier: ['proveedor', 'supplier', 'pemasok'],
};

/** "Precio de venta *" o "Controlar stock (Sí/No)" → "precio de venta" / "controlar stock". */
export function headerKey(h: string): string {
  return h
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)/g, ' ')
    .replace(/[*:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Busca las columnas por el nombre del encabezado. Si reconoce al menos el
 * nombre y el SKU, usa ese mapa; si no, devuelve el orden de la plantilla.
 */
export function resolveColumns(header: string[]): ProductColumns {
  const keys = header.map((h) => headerKey(h ?? ''));
  const found: ProductColumns = {};
  (Object.keys(HEADER_ALIASES) as ProductField[]).forEach((field) => {
    const idx = keys.findIndex((k) => k !== '' && HEADER_ALIASES[field].includes(k));
    if (idx >= 0) found[field] = idx;
  });
  return found.name !== undefined && found.sku !== undefined ? found : TEMPLATE_COLUMNS;
}

/** Convierte "$ 15.000", "15,000", "15.000,50" o "15000" en número; -1 si no es un número. */
export function cleanNumber(val: string): number {
  if (!val) return 0;
  let clean = val.replace(/COP|US\$|\$/gi, '').replace(/\s+/g, '');
  const lastDot = clean.lastIndexOf('.');
  const lastComma = clean.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    clean = lastDot > lastComma ? clean.replace(/,/g, '') : clean.replace(/\./g, '').replace(/,/g, '.');
  } else {
    const sep = lastDot >= 0 ? '.' : lastComma >= 0 ? ',' : '';
    if (sep) {
      const parts = clean.split(sep);
      // "15.000" o "1.500.000" son miles; "2,5" o "2.75" son decimales.
      const thousands = parts.length > 2 || parts[parts.length - 1].length === 3;
      clean = thousands ? parts.join('') : parts.join('.');
    }
  }
  const parsed = Number(clean);
  return clean === '' || isNaN(parsed) ? -1 : parsed;
}

/** "Sí", "si", "yes", "1", "true" → true; "No", "false", "0" (y los antiguos "tidak") → false. */
export function parseYesNo(val: string, fallback: boolean): boolean {
  const v = norm(val).normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (!v) return fallback;
  if (['si', 's', 'yes', 'y', 'true', 'verdadero', '1', 'ya', 'benar'].includes(v)) return true;
  if (['no', 'n', 'false', 'falso', '0', 'tidak', 'salah'].includes(v)) return false;
  return fallback;
}

/** Valida las filas de datos (sin el encabezado). `rows[i]` son los valores de la fila `rowNums[i]`. */
export function validateProductRows(
  rows: string[][],
  rowNums: number[],
  ctx: ProductImportContext,
  columns: ProductColumns = TEMPLATE_COLUMNS,
): ProductImportRow[] {
  const { t } = ctx;
  const skuInFile = new Set<string>();
  return rows.map((values, i) => {
    const get = (field: ProductField) => {
      const col = columns[field];
      return col === undefined ? '' : String(values[col] ?? '').trim();
    };
    const name = get('name');
    const sku = get('sku');
    const categoryName = get('category');
    const unit = get('unit') || 'pcs';
    const errors: string[] = [];

    if (!name) errors.push(t('excel.errorNameRequired'));
    if (!sku) {
      errors.push(t('excel.errorSkuRequired'));
    } else {
      const key = norm(sku);
      if (skuInFile.has(key)) errors.push(t('excel.errorSkuDupExcel'));
      skuInFile.add(key);
      if (ctx.existingSkus.has(key)) errors.push(`${t('excel.errorSkuDupDb')} ("${ctx.existingSkus.get(key)}")`);
    }
    if (!categoryName) errors.push(t('excel.errorCatRequired'));

    const price = cleanNumber(get('price'));
    const hpp = cleanNumber(get('hpp'));
    const stock = cleanNumber(get('stock'));
    const inTransit = cleanNumber(get('inTransit'));
    const trackStock = parseYesNo(get('trackStock'), true);
    if (!get('price') || price < 0) errors.push(t('excel.errorPriceInvalid'));
    if (hpp < 0) errors.push(t('excel.errorHppInvalid'));
    // El stock inicial es opcional: vacío cuenta como 0 (producto nuevo o aún en camino).
    if (trackStock && stock < 0) errors.push(t('excel.errorStockInvalid'));
    if (inTransit < 0) errors.push(t('excel.errorInTransitInvalid'));
    else if (inTransit > 0 && !trackStock) errors.push(t('excel.errorInTransitNoStock'));

    return {
      rowNum: rowNums[i],
      name,
      sku,
      categoryName,
      price: Math.max(0, price),
      hpp: Math.max(0, hpp),
      trackStock,
      stock: trackStock ? Math.max(0, stock) : 0,
      unit,
      barcode: get('barcode') || undefined,
      description: get('description') || undefined,
      preorder: trackStock && parseYesNo(get('preorder'), false),
      inTransit: trackStock ? Math.max(0, inTransit) : 0,
      supplierName: get('supplier') || undefined,
      newCategory: !!categoryName && !ctx.categories.some((c) => norm(c.name) === norm(categoryName)),
      newUnit: !ctx.units.some((u) => norm(u.name) === norm(unit)),
      isValid: errors.length === 0,
      errors,
    };
  });
}

/** Detecta el separador mirando el encabezado: punto y coma, tabulador o coma. */
export function detectDelimiter(headerLine: string): string {
  const count = (ch: string) => headerLine.split(ch).length - 1;
  const candidates = [';', '\t', ','];
  return candidates.reduce((best, ch) => (count(ch) > count(best) ? ch : best), ';');
}

/**
 * Lee un CSV (RFC 4180: comillas dobles, saltos de línea dentro de comillas).
 * Acepta BOM, la línea "sep=;" que agrega Excel y separador ; , o tabulador.
 */
export function parseCsv(text: string): string[][] {
  let src = text.replace(/^\uFEFF/, '');
  let delimiter: string | undefined;
  const sepLine = src.match(/^sep=(.)\r?\n/i);
  if (sepLine) {
    delimiter = sepLine[1];
    src = src.slice(sepLine[0].length);
  }
  delimiter ??= detectDelimiter(src.split(/\r?\n/, 1)[0] ?? '');

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

/** Arma un CSV que Excel abre bien en español: BOM UTF-8, "sep=;" y campos entre comillas si hace falta. */
export function buildCsv(rows: (string | number)[][], delimiter = CSV_SEPARATOR): string {
  const cell = (v: string | number) => {
    const s = String(v ?? '');
    return /["\r\n]/.test(s) || s.includes(delimiter) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\uFEFF' + `sep=${delimiter}\r\n` + rows.map((r) => r.map(cell).join(delimiter)).join('\r\n') + '\r\n';
}

/** Quita las filas totalmente vacías y devuelve los datos (sin encabezado) con su número de fila. */
export function dataRows(table: string[][]): { rows: string[][]; rowNums: number[]; truncated: boolean } {
  const rows: string[][] = [];
  const rowNums: number[] = [];
  let truncated = false;
  table.forEach((r, i) => {
    if (i === 0 || r.every((v) => !v || !v.trim())) return;
    if (rows.length >= PRODUCT_IMPORT_LIMIT) { truncated = true; return; }
    rows.push(r);
    rowNums.push(i + 1);
  });
  return { rows, rowNums, truncated };
}

export interface SaveImportOptions {
  userId?: number;
  /** Nota que queda en las compras en tránsito, p. ej. "Importado desde productos.xlsx". */
  note?: string;
  now?: Date;
}

export interface SaveImportResult {
  products: number;
  /** Compras en tránsito creadas (una por producto con cantidad en camino). */
  inTransit: number;
}

/**
 * Guarda las filas válidas: crea las categorías, unidades y proveedores que
 * falten, los productos (con su stock inicial, que puede ser 0) y, para los que
 * traen cantidad "en tránsito", una compra en tránsito que no suma al
 * inventario hasta marcarla como recibida. Las compras en tránsito del mismo
 * proveedor quedan en un mismo pedido.
 */
export async function saveImportedProducts(rows: ProductImportRow[], { userId, note = '', now = new Date() }: SaveImportOptions = {}): Promise<SaveImportResult> {
  const valid = rows.filter((r) => r.isValid);
  if (valid.length === 0) return { products: 0, inTransit: 0 };
  const key = (s: string) => s.toLowerCase().trim();
  let inTransitCount = 0;

  await db.transaction('rw', [db.products, db.categories, db.units, db.suppliers, db.stockIns], async () => {
    const catIds = new Map((await db.categories.where('isDeleted').equals(0).toArray()).map((c) => [key(c.name), c.id!]));
    const unitNames = new Set((await db.units.where('isDeleted').equals(0).toArray()).map((u) => key(u.name)));
    const supplierIds = new Map((await db.suppliers.where('isDeleted').equals(0).toArray()).map((s) => [key(s.name), s.id!]));

    for (const r of valid) {
      if (!catIds.has(key(r.categoryName))) {
        const id = await db.categories.add({ name: r.categoryName.trim(), color: '#95A5A6', icon: '📦', createdAt: now, isDeleted: 0, deletedAt: null });
        catIds.set(key(r.categoryName), id as number);
      }
      if (!unitNames.has(key(r.unit))) {
        await db.units.add({ name: r.unit.trim(), isDefault: 0, createdAt: now, isDeleted: 0, deletedAt: null });
        unitNames.add(key(r.unit));
      }
      if (r.inTransit > 0 && r.supplierName && !supplierIds.has(key(r.supplierName))) {
        const id = await db.suppliers.add({ name: r.supplierName.trim(), phone: '', address: '', notes: '', createdAt: now, isDeleted: 0, deletedAt: null });
        supplierIds.set(key(r.supplierName), id as number);
      }
    }

    const products: Product[] = valid.map((r) => ({
      name: r.name,
      sku: r.sku,
      categoryId: catIds.get(key(r.categoryName))!,
      price: r.price,
      hpp: r.hpp,
      stock: r.trackStock ? r.stock : 0,
      trackStock: r.trackStock,
      preorder: r.preorder || undefined,
      unit: r.unit,
      barcode: r.barcode,
      description: r.description,
      photo: undefined,
      createdAt: now,
      updatedAt: now,
      isDeleted: 0,
      deletedAt: null,
      createdBy: userId,
      updatedBy: userId,
    }));
    const ids = (await db.products.bulkAdd(products, { allKeys: true })) as number[];

    // Un pedido por proveedor para lo que viene en camino.
    const orderIds = new Map<string, string>();
    const stockIns: StockIn[] = [];
    valid.forEach((r, i) => {
      if (r.inTransit <= 0) return;
      const supplierKey = r.supplierName ? key(r.supplierName) : '';
      if (!orderIds.has(supplierKey)) orderIds.set(supplierKey, `${newOrderId()}-${orderIds.size + 1}`);
      stockIns.push({
        productId: ids[i],
        supplierId: supplierKey ? supplierIds.get(supplierKey) ?? 0 : 0,
        quantity: r.inTransit,
        buyPrice: r.hpp,
        totalPrice: Math.round(r.inTransit * r.hpp),
        date: now,
        notes: note,
        status: 'in_transit',
        orderId: orderIds.get(supplierKey),
        receivedAt: null,
        createdBy: userId,
        updatedAt: now,
      });
    });
    if (stockIns.length) await db.stockIns.bulkAdd(stockIns);
    inTransitCount = stockIns.length;
  });

  return { products: valid.length, inTransit: inTransitCount };
}
