import { describe, it, expect, beforeEach, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { db } from '@/lib/db';
import type { HppHistory, Product, StockIn, Transaction, TransactionItemRecord } from '@/lib/db';
import {
  buildInventory,
  buildPurchases,
  buildSaleLines,
  costAt,
  inTransitAt,
  monthlySummary,
  receivablesAt,
  salesByCategory,
  salesByProduct,
} from '@/lib/tax-report';
import { exportReportToExcel } from '@/lib/export-report';

const year2025 = { start: new Date('2025-01-01T00:00:00'), end: new Date('2025-12-31T23:59:59.999') };

const tx = (id: number, date: string, extra: Partial<Transaction> = {}): Transaction => ({
  id, date: new Date(date), subtotal: 0, total: 0, profit: 0, status: 'completed', discountType: null,
  discountValue: 0, discountAmount: 0, paymentMethodId: 1, paymentAmount: 0, change: 0, receiptNumber: `R${id}`, ...extra,
});
const item = (transactionId: number, productId: number, quantity: number, price: number, hpp: number, discountAmount = 0): TransactionItemRecord => ({
  transactionId, productId, productName: `P${productId}`, quantity, price, hpp, discountType: null, discountValue: 0,
  discountAmount, subtotal: quantity * price - discountAmount,
});
const product = (id: number, stock: number, hpp: number, extra: Partial<Product> = {}): Product => ({
  id, name: `P${id}`, sku: `S${id}`, categoryId: id === 1 ? 1 : 2, price: hpp * 2, hpp, stock, unit: 'pcs',
  createdAt: new Date('2024-01-01'), updatedAt: new Date('2024-01-01'), isDeleted: 0, deletedAt: null, ...extra,
});
const stockIn = (id: number, productId: number, quantity: number, buyPrice: number, date: string, extra: Partial<StockIn> = {}): StockIn => ({
  id, productId, supplierId: 1, quantity, buyPrice, totalPrice: quantity * buyPrice, date: new Date(date), notes: '', ...extra,
});
const categories = [{ id: 1, name: 'Tecnología' }, { id: 2, name: 'Accesorios' }];

describe('sales lines', () => {
  const txs = [
    tx(1, '2025-03-10T10:00:00', { subtotal: 30000, discountAmount: 3000, total: 27000 }),
    tx(2, '2025-04-02T10:00:00', { subtotal: 10000, total: 15000, shippingFee: 5000 }),
    tx(3, '2025-04-05T10:00:00', { status: 'open', subtotal: 99999 }),
    tx(4, '2026-01-02T10:00:00', { subtotal: 5000 }),
  ];
  const items = [
    item(1, 1, 2, 10000, 6000), // 20000
    item(1, 2, 1, 12000, 5000, 2000), // 10000 tras descuento del ítem
    item(2, 2, 1, 10000, 5000),
    item(3, 1, 9, 10000, 6000),
    item(4, 1, 1, 5000, 3000),
  ];
  const lines = buildSaleLines(txs, items, year2025);

  it('keeps only completed sales inside the period', () => {
    expect(lines.map((l) => l.transactionId)).toEqual([1, 1, 2]);
  });

  it('spreads the order discount so products add up to net sales', () => {
    expect(lines[0].orderDiscount).toBeCloseTo(2000);
    expect(lines[1].orderDiscount).toBeCloseTo(1000);
    expect(lines[1].itemDiscount).toBe(2000);
    const net = lines.reduce((s, l) => s + l.net, 0);
    expect(net).toBeCloseTo(30000 - 3000 + 10000);
  });

  it('groups by product and category with margins and shares', () => {
    const products = [product(1, 0, 6000), product(2, 0, 5000)];
    const byProduct = salesByProduct(lines, products, categories, '-');
    expect(byProduct.map((g) => g.key)).toEqual(['2', '1']);
    expect(byProduct[1].quantity).toBe(2);
    expect(byProduct[1].cost).toBe(12000);
    expect(byProduct[1].profit).toBeCloseTo(18000 - 12000);
    expect(byProduct.reduce((s, g) => s + g.share, 0)).toBeCloseTo(1);
    const byCategory = salesByCategory(lines, products, categories, '-');
    expect(byCategory.find((g) => g.name === 'Tecnología')?.net).toBeCloseTo(18000);
  });

  it('builds one row per month, shipping apart from sales', () => {
    const months = monthlySummary(year2025, txs, lines, [], []);
    expect(months).toHaveLength(12);
    const april = months.find((m) => m.month === '2025-04')!;
    expect(april.txCount).toBe(1);
    expect(april.net).toBe(10000);
    expect(april.shipping).toBe(5000);
    expect(april.grossProfit).toBe(5000);
  });
});

describe('purchases', () => {
  const lookups = { products: [product(1, 0, 0)], categories, suppliers: [{ id: 1, name: 'Amazon' }], noSupplier: '-', noCategory: '-' };

  it('lists purchases by payment date and leaves out stock count adjustments', () => {
    const countDate = '2025-06-30T18:00:00';
    const rows = buildPurchases(
      [
        stockIn(1, 1, 2, 150000, '2025-02-01T10:00:00', { usdUnitPrice: 30, exchangeRate: 4000, shippingCost: 60000, status: 'received', receivedAt: new Date('2025-02-20') }),
        stockIn(2, 1, 1, 100000, countDate, { supplierId: 0 }),
        stockIn(3, 1, 1, 100000, '2024-12-30T10:00:00'),
      ],
      [{ date: new Date(countDate) }],
      year2025,
      lookups,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].supplier).toBe('Amazon');
    expect(rows[0].usdTotal).toBe(60);
    expect(rows[0].productCost).toBe(300000 - 60000);
  });

  it('counts paid goods that had not arrived by the cutoff as in transit', () => {
    const list = [
      stockIn(1, 1, 1, 1, '2025-12-20T10:00:00', { status: 'in_transit', receivedAt: null }),
      stockIn(2, 1, 1, 1, '2025-12-21T10:00:00', { status: 'received', receivedAt: new Date('2026-01-05') }),
      stockIn(3, 1, 1, 1, '2025-12-22T10:00:00', { status: 'received', receivedAt: new Date('2025-12-28') }),
      stockIn(4, 1, 1, 1, '2026-01-02T10:00:00', { status: 'in_transit' }),
    ];
    expect(inTransitAt(list, year2025.end).map((s) => s.id)).toEqual([1, 2]);
  });
});

describe('inventory on past dates', () => {
  const history: HppHistory[] = [
    { productId: 1, oldHpp: 5000, newHpp: 6000, source: 'stock_in', date: new Date('2025-06-01') },
    { productId: 1, oldHpp: 6000, newHpp: 7000, source: 'stock_in', date: new Date('2026-02-01') },
  ];

  it('looks up the average cost in effect on a date', () => {
    expect(costAt(1, new Date('2025-01-01'), history, 7000)).toBe(5000);
    expect(costAt(1, new Date('2025-12-31'), history, 7000)).toBe(6000);
    expect(costAt(1, new Date('2026-03-01'), history, 7000)).toBe(7000);
    expect(costAt(2, new Date('2025-01-01'), history, 1234)).toBe(1234);
  });

  it('undoes later movements from current stock', () => {
    // Hoy hay 8. En 2025: entraron 10 (junio), se vendieron 4, se dañó 1.
    // En 2026: entraron 5, se vendieron 2 → al cierre de 2025 había 5; al inicio, 0.
    const products = [product(1, 8, 7000), product(2, 0, 100, { trackStock: false })];
    const movements = {
      stockIns: [
        stockIn(1, 1, 10, 6200, '2025-05-20T10:00:00', { status: 'received', receivedAt: new Date('2025-06-01') }),
        stockIn(2, 1, 5, 8000, '2026-01-25T10:00:00', { status: 'received', receivedAt: new Date('2026-02-01') }),
        stockIn(3, 1, 3, 8000, '2026-03-01T10:00:00', { status: 'in_transit' }),
      ],
      stockOuts: [{ id: 1, productId: 1, quantity: 1, reason: 'Rusak', date: new Date('2025-08-01'), notes: '' }],
      transactions: [
        { id: 1, date: new Date('2025-07-01') },
        { id: 2, date: new Date('2026-02-10') },
      ],
      items: [
        { transactionId: 1, productId: 1, quantity: 4 },
        { transactionId: 2, productId: 1, quantity: 2 },
      ],
    };
    const [row, ...rest] = buildInventory(products, categories, history, movements, year2025, '-');
    expect(rest).toHaveLength(0); // sin control de stock no es inventario
    expect(row.openingQty).toBe(0);
    expect(row.inQty).toBe(10);
    expect(row.soldQty).toBe(4);
    expect(row.otherOutQty).toBe(1);
    expect(row.closingQty).toBe(5);
    expect(row.closingCost).toBe(6000);
    expect(row.closingValue).toBe(30000);
  });
});

describe('receivables at the cutoff', () => {
  it('subtracts only payments received by the cutoff date', () => {
    const debts = [
      { id: 1, transactionId: 10, customerId: 1, customerName: 'Ana', originalAmount: 50000, remainingAmount: 0, status: 'paid' as const, createdAt: new Date('2025-11-01'), settledAt: new Date('2026-01-10') },
      { id: 2, transactionId: 11, customerId: 2, customerName: 'Luis', originalAmount: 20000, remainingAmount: 20000, status: 'unpaid' as const, createdAt: new Date('2026-01-03'), settledAt: null },
    ];
    const payments = [
      { id: 1, debtId: 1, amount: 10000, paymentMethodId: 1, date: new Date('2025-12-01') },
      { id: 2, debtId: 1, amount: 40000, paymentMethodId: 1, date: new Date('2026-01-10') },
    ];
    const rows = receivablesAt(debts, payments, [{ id: 10, receiptNumber: 'R10', date: new Date('2025-11-01') }], year2025.end);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ customer: 'Ana', receiptNumber: 'R10', paidToDate: 10000, balance: 40000 });
  });
});

describe('Excel export end to end', () => {
  let saved: Blob | undefined;

  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    saved = undefined;
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: (b: Blob) => { saved = b; return 'blob:x'; },
      revokeObjectURL: () => {},
    }));
    await db.storeSettings.add({ storeName: 'Tienda', address: '', phone: '', receiptFooter: '', onboardingDone: true, lastBackupAt: null, deviceId: 'x' });
    await db.categories.add({ id: 1, name: 'Tecnología', color: '', icon: '', createdAt: new Date(), isDeleted: 0, deletedAt: null });
    await db.suppliers.add({ id: 1, name: 'Amazon', phone: '', address: '', notes: '', createdAt: new Date(), isDeleted: 0, deletedAt: null });
    await db.paymentMethods.add({ id: 1, name: 'Efectivo', category: 'cash', isDefault: true, createdAt: new Date() });
    await db.products.add(product(1, 3, 6000));
    await db.stockIns.add(stockIn(1, 1, 5, 6000, '2025-03-01T10:00:00', { usdUnitPrice: 1.5, exchangeRate: 4000, status: 'received', receivedAt: new Date('2025-03-10') }));
    await db.transactions.add(tx(1, '2025-05-01T10:00:00', { subtotal: 24000, total: 24000, paymentAmount: 24000, profit: 12000 }));
    await db.transactionItems.add(item(1, 1, 2, 12000, 6000));
    await db.expenses.add({ title: 'Arriendo', categoryId: 1, amount: 5000, paymentMethodId: 1, date: new Date('2025-05-05'), createdAt: new Date(), isDeleted: 0, deletedAt: null });
  });

  it('writes the tax sheets with figures that tie out', async () => {
    const result = await exportReportToExcel(new Date('2025-01-01T00:00:00'), new Date('2025-12-31T00:00:00'));
    expect(result).toMatchObject({ txCount: 1, purchaseCount: 1, expenseCount: 1 });
    expect(saved).toBeDefined();

    const wb = new ExcelJS.Workbook();
    const buffer = await new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.readAsArrayBuffer(saved!);
    });
    await wb.xlsx.load(buffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Resumen para renta', 'Resumen', 'Ventas por mes', 'Ventas por categoría', 'Ventas por producto',
      'Transacciones', 'Detalle de ítems', 'Compras', 'Compras por proveedor', 'Inventario',
      'Bajas de inventario', 'Gastos', 'Cartera', 'Abonos de clientes', 'Notas',
    ]);

    const fiscal = wb.getWorksheet('Resumen para renta')!;
    const value = (label: string) => {
      let found: unknown;
      fiscal.eachRow((row) => { if (String(row.getCell(1).value).startsWith(label)) found ??= row.getCell(2).value; });
      return found;
    };
    expect(value('Ingresos netos por ventas')).toBe(24000);
    expect(value('(−) Costo de la mercancía vendida')).toBe(-12000);
    expect(value('Utilidad estimada antes de impuestos')).toBe(24000 - 12000 - 5000);
    expect(value('Inventario inicial al 01/01/2025')).toBe(0);
    expect(value('Inventario final al 31/12/2025')).toBe(-18000); // 3 unidades × 6.000, restando
    expect(value('   Diferencia sin explicar')).toBe(0);

    const inventory = wb.getWorksheet('Inventario')!;
    expect(inventory.getRow(2).getCell(11).value).toBe(3);
  });
});
