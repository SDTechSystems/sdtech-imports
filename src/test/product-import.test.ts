import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildCsv,
  cleanNumber,
  dataRows,
  detectDelimiter,
  parseCsv,
  parseYesNo,
  validateProductRows,
  resolveColumns,
  saveImportedProducts,
  TEMPLATE_COLUMNS,
  PRODUCT_IMPORT_LIMIT,
} from '@/lib/product-import';
import { db } from '@/lib/db';
import { receiveStockIn } from '@/lib/imports';

const ctx = {
  categories: [{ name: 'Etiquetas' }],
  units: [{ name: 'pcs' }, { name: 'rollo' }],
  existingSkus: new Map([['usado-1', 'Producto viejo']]),
  t: (k: string) => k,
};

describe('CSV', () => {
  it('lee lo que escribe, con comillas, separador y saltos de línea dentro de un campo', () => {
    const table = [
      ['Nombre', 'SKU', 'Descripción'],
      ['Rollo "blanco"', 'R-1', 'Línea 1\nLínea 2; con punto y coma'],
    ];
    expect(parseCsv(buildCsv(table))).toEqual(table);
  });

  it('acepta comas o tabuladores y archivos guardados sin "sep="', () => {
    expect(parseCsv('a,b,c\r\n1,"2,5",3')).toEqual([['a', 'b', 'c'], ['1', '2,5', '3']]);
    expect(parseCsv('a\tb\n1\t2\n')).toEqual([['a', 'b'], ['1', '2']]);
    expect(detectDelimiter('Nombre;SKU;Categoría')).toBe(';');
  });

  it('ignora el BOM y la línea sep= que agrega Excel', () => {
    expect(parseCsv('\uFEFFsep=;\r\nNombre;SKU\r\nCable;C-1\r\n')).toEqual([['Nombre', 'SKU'], ['Cable', 'C-1']]);
  });

  it('salta el encabezado y las filas vacías, guardando el número de fila', () => {
    const { rows, rowNums } = dataRows([['h'], ['a'], ['', ' '], ['b']]);
    expect(rows).toEqual([['a'], ['b']]);
    expect(rowNums).toEqual([2, 4]);
  });

  it('corta en el límite de filas', () => {
    const table = [['h'], ...Array.from({ length: PRODUCT_IMPORT_LIMIT + 3 }, (_, i) => [`p${i}`])];
    const { rows, truncated } = dataRows(table);
    expect(rows).toHaveLength(PRODUCT_IMPORT_LIMIT);
    expect(truncated).toBe(true);
  });
});

describe('números y sí/no', () => {
  it('entiende pesos con puntos de miles y decimales con coma', () => {
    expect(cleanNumber('$ 35.000')).toBe(35000);
    expect(cleanNumber('1.500.000')).toBe(1500000);
    expect(cleanNumber('35000')).toBe(35000);
    expect(cleanNumber('15.000,50')).toBe(15000.5);
    expect(cleanNumber('2,5')).toBe(2.5);
    expect(cleanNumber('US$ 20.99')).toBe(20.99);
    expect(cleanNumber('abc')).toBe(-1);
    expect(cleanNumber('')).toBe(0);
  });

  it('entiende Sí/No con o sin tilde', () => {
    expect(parseYesNo('Sí', false)).toBe(true);
    expect(parseYesNo('si', false)).toBe(true);
    expect(parseYesNo('NO', true)).toBe(false);
    expect(parseYesNo('', true)).toBe(true);
  });
});

describe('validación de filas', () => {
  const row = (over: Partial<Record<number, string>> = {}) => {
    const base = ['Rollo 50x30', 'R-50', 'Etiquetas', '33000', '18473', 'Sí', '9', 'rollo', '', 'Para B1', 'No'];
    Object.entries(over).forEach(([k, v]) => { base[Number(k) - 1] = v!; });
    return base;
  };

  it('acepta una fila completa', () => {
    const [r] = validateProductRows([row()], [2], ctx);
    expect(r).toMatchObject({ isValid: true, price: 33000, hpp: 18473, stock: 9, unit: 'rollo', newCategory: false, newUnit: false, preorder: false });
  });

  it('marca categorías y unidades nuevas sin rechazar la fila', () => {
    const [r] = validateProductRows([row({ 3: 'Cargadores', 8: 'caja' })], [2], ctx);
    expect(r.isValid).toBe(true);
    expect(r.newCategory).toBe(true);
    expect(r.newUnit).toBe(true);
  });

  it('usa pcs si no se escribe la unidad', () => {
    const [r] = validateProductRows([row({ 8: '' })], [2], ctx);
    expect(r.unit).toBe('pcs');
    expect(r.newUnit).toBe(false);
  });

  it('lee la columna "por encargo"', () => {
    expect(validateProductRows([row({ 11: 'Sí' })], [2], ctx)[0].preorder).toBe(true);
    expect(validateProductRows([row({ 6: 'No', 11: 'Sí' })], [2], ctx)[0].preorder).toBe(false);
  });

  it('rechaza SKU repetidos en el archivo o ya usados', () => {
    const rows = validateProductRows([row(), row(), row({ 2: 'USADO-1' })], [2, 3, 4], ctx);
    expect(rows.map((r) => r.isValid)).toEqual([true, false, false]);
    expect(rows[1].errors).toContain('excel.errorSkuDupExcel');
    expect(rows[2].errors[0]).toContain('Producto viejo');
  });

  it('exige nombre, SKU, categoría y precio', () => {
    const [r] = validateProductRows([row({ 1: '', 2: '', 3: '', 4: '' })], [2], ctx);
    expect(r.errors).toEqual(['excel.errorNameRequired', 'excel.errorSkuRequired', 'excel.errorCatRequired', 'excel.errorPriceInvalid']);
  });
});

describe('productos nuevos sin inventario y en tránsito', () => {
  const row = (over: Partial<Record<number, string>> = {}) => {
    const base = ['Rollo 50x80', 'B1-50X80-B', 'Etiquetas', '35000', '20982', 'Sí', '', 'rollo', '', '', 'No', '', ''];
    Object.entries(over).forEach(([k, v]) => { base[Number(k) - 1] = v!; });
    return base;
  };

  it('acepta el stock inicial vacío o en 0', () => {
    expect(validateProductRows([row()], [2], ctx)[0]).toMatchObject({ isValid: true, stock: 0, inTransit: 0 });
    expect(validateProductRows([row({ 7: '0' })], [2], ctx)[0]).toMatchObject({ isValid: true, stock: 0 });
  });

  it('lee la cantidad en tránsito y el proveedor', () => {
    const [r] = validateProductRows([row({ 12: '3', 13: 'Amazon' })], [2], ctx);
    expect(r).toMatchObject({ isValid: true, stock: 0, inTransit: 3, supplierName: 'Amazon' });
  });

  it('rechaza cantidades en tránsito inválidas o sin controlar stock', () => {
    expect(validateProductRows([row({ 12: 'abc' })], [2], ctx)[0].errors).toContain('excel.errorInTransitInvalid');
    expect(validateProductRows([row({ 6: 'No', 12: '2' })], [2], ctx)[0].errors).toContain('excel.errorInTransitNoStock');
  });

  it('las plantillas viejas de 11 columnas siguen funcionando', () => {
    const [r] = validateProductRows([row().slice(0, 11)], [2], ctx);
    expect(r).toMatchObject({ isValid: true, inTransit: 0, supplierName: undefined });
  });
});

describe('columnas por nombre del encabezado', () => {
  it('usa el orden de la plantilla si no reconoce el encabezado', () => {
    expect(resolveColumns(['a', 'b', 'c'])).toBe(TEMPLATE_COLUMNS);
    expect(resolveColumns(['Nombre del producto *', 'SKU *', 'Categoría *', 'Precio de venta *'])).toMatchObject({ name: 0, sku: 1, category: 2, price: 3 });
  });

  it('lee el CSV de inventario que exporta la app (SKU primero, precio al final)', () => {
    const table = parseCsv(
      'sep=;\nSKU;Producto;Categoría;Unidad;Existencias;Costo unitario;Precio venta;Valor inventario (costo)\n' +
      'UGREEN-CC100W-1M;Cable UGREEN USB-C a USB-C 100W 1 m negro;Cables;pcs;0;14941;25000;0\n',
    );
    const cols = resolveColumns(table[0]);
    const [r] = validateProductRows([table[1]], [2], ctx, cols);
    expect(r).toMatchObject({ isValid: true, name: 'Cable UGREEN USB-C a USB-C 100W 1 m negro', sku: 'UGREEN-CC100W-1M', price: 25000, hpp: 14941, stock: 0, unit: 'pcs' });
  });

  it('reconoce la columna En tránsito en cualquier posición', () => {
    const header = ['SKU', 'Producto', 'Categoría', 'Precio venta', 'Costo', 'En tránsito', 'Proveedor'];
    const [r] = validateProductRows([['B1-25X78C-B', 'Rollo cable', 'Etiquetas', '33000', '20982', '3', 'Amazon']], [2], ctx, resolveColumns(header));
    expect(r).toMatchObject({ isValid: true, stock: 0, inTransit: 3, supplierName: 'Amazon' });
  });
});

describe('saveImportedProducts', () => {
  beforeEach(async () => {
    await Promise.all([db.products.clear(), db.stockIns.clear(), db.suppliers.clear(), db.categories.clear(), db.units.clear(), db.hppHistory.clear()]);
  });

  it('crea el producto en 0 y deja lo que viene en camino como compra en tránsito', async () => {
    const header = ['SKU', 'Producto', 'Categoría', 'Unidad', 'Precio venta', 'Costo', 'En tránsito', 'Proveedor'];
    const rows = validateProductRows([
      ['B1-50X80-B', 'Rollo 50x80', 'Etiquetas', 'rollo', '35000', '20982', '3', 'Amazon'],
      ['B1-25X78C-B', 'Rollo cable', 'Etiquetas', 'rollo', '33000', '20982', '3', 'amazon'],
      ['UGREEN-30W', 'Cargador', 'Cargadores', 'pcs', '54900', '31395', '', ''],
    ], [2, 3, 4], ctx, resolveColumns(header));
    expect(rows.every((r) => r.isValid)).toBe(true);

    const result = await saveImportedProducts(rows, { note: 'Importado' });
    expect(result).toEqual({ products: 3, inTransit: 2 });

    const products = await db.products.toArray();
    expect(products.map((p) => p.stock)).toEqual([0, 0, 0]);
    const suppliers = await db.suppliers.toArray();
    expect(suppliers.map((s) => s.name)).toEqual(['Amazon']);

    const transit = await db.stockIns.where('status').equals('in_transit').toArray();
    expect(transit).toHaveLength(2);
    expect(new Set(transit.map((s) => s.orderId)).size).toBe(1);
    expect(transit[0]).toMatchObject({ quantity: 3, buyPrice: 20982, totalPrice: 62946, supplierId: suppliers[0].id });

    // Al marcarla como recibida suma al inventario.
    await receiveStockIn(transit[0].id!);
    const received = await db.products.get(transit[0].productId);
    expect(received?.stock).toBe(3);
    expect(received?.hpp).toBe(20982);
  });
});
