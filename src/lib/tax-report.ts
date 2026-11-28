import type {
  Category,
  Customer,
  Debt,
  DebtPayment,
  Expense,
  HppHistory,
  Product,
  StockIn,
  StockOpname,
  StockOut,
  Supplier,
  Transaction,
  TransactionItemRecord,
} from '@/lib/db';
import { isStockManaged } from '@/lib/db';

/**
 * Cálculos para el reporte de apoyo a la declaración de renta.
 *
 * Todo sale de los registros locales. No es contabilidad oficial: son cifras de
 * apoyo (ventas, costos, compras, inventario, cartera) para que el contador o el
 * dueño preparen la declaración. Las funciones son puras para poder probarlas.
 *
 * Reglas:
 *  - Ventas: solo transacciones `completed` con fecha dentro del período.
 *  - El descuento general de cada venta se reparte entre sus ítems según su
 *    subtotal, para que la suma por producto cuadre con las ventas netas.
 *  - El envío cobrado al cliente no es venta de mercancía: se muestra aparte.
 *  - El inventario a una fecha se reconstruye desde la existencia actual,
 *    deshaciendo los movimientos registrados después de esa fecha. Si la
 *    existencia se editó a mano en la ficha del producto, la cifra es aproximada.
 */

const EPS = 1e-6;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const ms = (d: Date | string) => new Date(d).getTime();

export interface Period {
  start: Date; // 00:00:00 del primer día
  end: Date; // 23:59:59.999 del último día
}

const inPeriod = (d: Date | string | null | undefined, p: Period) => {
  if (!d) return false;
  const t = ms(d);
  return t >= ms(p.start) && t <= ms(p.end);
};

// === Ventas ===

export interface SaleLine {
  transactionId: number;
  date: Date;
  receiptNumber: string;
  productId: number;
  productName: string;
  quantity: number;
  unitPrice: number;
  unitCost: number;
  gross: number; // precio × cantidad
  itemDiscount: number;
  orderDiscount: number; // parte del descuento general de la venta
  net: number; // gross − descuentos
  cost: number; // costo × cantidad (costo promedio al momento de vender)
  profit: number; // net − cost
}

/** Ventas del período, ítem por ítem, con el descuento general repartido. */
export function buildSaleLines(
  transactions: Transaction[],
  items: TransactionItemRecord[],
  period: Period,
): SaleLine[] {
  const txs = transactions.filter((t) => t.status === 'completed' && inPeriod(t.date, period));
  const byTx = new Map<number, TransactionItemRecord[]>();
  for (const it of items) {
    const list = byTx.get(it.transactionId);
    if (list) list.push(it);
    else byTx.set(it.transactionId, [it]);
  }

  const lines: SaleLine[] = [];
  for (const tx of [...txs].sort((a, b) => ms(a.date) - ms(b.date))) {
    const txItems = byTx.get(tx.id!) ?? [];
    const base = txItems.reduce((s, i) => s + i.subtotal, 0);
    for (const it of txItems) {
      const orderDiscount = base > 0 ? (tx.discountAmount * it.subtotal) / base : 0;
      const gross = it.price * it.quantity;
      const net = it.subtotal - orderDiscount;
      const cost = it.hpp * it.quantity;
      lines.push({
        transactionId: tx.id!,
        date: new Date(tx.date),
        receiptNumber: tx.receiptNumber,
        productId: it.productId,
        productName: it.productName,
        quantity: it.quantity,
        unitPrice: it.price,
        unitCost: it.hpp,
        gross,
        itemDiscount: gross - it.subtotal,
        orderDiscount,
        net,
        cost,
        profit: net - cost,
      });
    }
  }
  return lines;
}

export interface SalesGroup {
  key: string;
  name: string;
  category?: string;
  quantity: number;
  gross: number;
  discount: number;
  net: number;
  cost: number;
  profit: number;
  margin: number; // profit / net (0..1)
  share: number; // net / total net (0..1)
}

function finishGroups(map: Map<string, SalesGroup>): SalesGroup[] {
  const groups = [...map.values()];
  const totalNet = groups.reduce((s, g) => s + g.net, 0);
  for (const g of groups) {
    g.margin = g.net > 0 ? g.profit / g.net : 0;
    g.share = totalNet > 0 ? g.net / totalNet : 0;
  }
  return groups.sort((a, b) => b.net - a.net);
}

function addToGroup(map: Map<string, SalesGroup>, key: string, init: () => SalesGroup, l: SaleLine) {
  let g = map.get(key);
  if (!g) {
    g = init();
    map.set(key, g);
  }
  g.quantity = round6(g.quantity + l.quantity);
  g.gross += l.gross;
  g.discount += l.itemDiscount + l.orderDiscount;
  g.net += l.net;
  g.cost += l.cost;
  g.profit += l.profit;
}

const emptyGroup = (key: string, name: string, category?: string): SalesGroup => ({
  key, name, category, quantity: 0, gross: 0, discount: 0, net: 0, cost: 0, profit: 0, margin: 0, share: 0,
});

export function salesByProduct(
  lines: SaleLine[],
  products: Pick<Product, 'id' | 'categoryId' | 'name'>[],
  categories: Pick<Category, 'id' | 'name'>[],
  noCategory: string,
): SalesGroup[] {
  const productById = new Map(products.map((p) => [p.id, p] as const));
  const categoryById = new Map(categories.map((c) => [c.id, c.name] as const));
  const map = new Map<string, SalesGroup>();
  for (const l of lines) {
    const p = productById.get(l.productId);
    const cat = p ? categoryById.get(p.categoryId) ?? noCategory : noCategory;
    addToGroup(map, String(l.productId), () => emptyGroup(String(l.productId), p?.name ?? l.productName, cat), l);
  }
  return finishGroups(map);
}

export function salesByCategory(
  lines: SaleLine[],
  products: Pick<Product, 'id' | 'categoryId'>[],
  categories: Pick<Category, 'id' | 'name'>[],
  noCategory: string,
): SalesGroup[] {
  const productById = new Map(products.map((p) => [p.id, p] as const));
  const categoryById = new Map(categories.map((c) => [c.id, c.name] as const));
  const map = new Map<string, SalesGroup>();
  for (const l of lines) {
    const p = productById.get(l.productId);
    const name = p ? categoryById.get(p.categoryId) ?? noCategory : noCategory;
    addToGroup(map, name, () => emptyGroup(name, name), l);
  }
  return finishGroups(map);
}

export interface MonthRow {
  month: string; // AAAA-MM
  txCount: number;
  gross: number;
  discount: number;
  net: number;
  shipping: number; // envíos cobrados a clientes
  cost: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
  purchases: number; // compras pagadas en el mes
}

const monthKey = (d: Date | string) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`;
};

/** Una fila por mes del período (aunque el mes no tenga movimientos). */
export function monthlySummary(
  period: Period,
  transactions: Transaction[],
  lines: SaleLine[],
  expenses: Expense[],
  purchases: PurchaseRow[],
): MonthRow[] {
  const rows = new Map<string, MonthRow>();
  const cursor = new Date(period.start.getFullYear(), period.start.getMonth(), 1);
  while (cursor.getTime() <= ms(period.end)) {
    const key = monthKey(cursor);
    rows.set(key, {
      month: key, txCount: 0, gross: 0, discount: 0, net: 0, shipping: 0, cost: 0,
      grossProfit: 0, expenses: 0, netProfit: 0, purchases: 0,
    });
    cursor.setMonth(cursor.getMonth() + 1);
  }
  for (const tx of transactions) {
    if (tx.status !== 'completed' || !inPeriod(tx.date, period)) continue;
    const r = rows.get(monthKey(tx.date));
    if (!r) continue;
    r.txCount += 1;
    r.shipping += tx.shippingFee ?? 0;
  }
  for (const l of lines) {
    const r = rows.get(monthKey(l.date));
    if (!r) continue;
    r.gross += l.gross;
    r.discount += l.itemDiscount + l.orderDiscount;
    r.net += l.net;
    r.cost += l.cost;
  }
  for (const e of expenses) {
    if (e.isDeleted !== 0 || !inPeriod(e.date, period)) continue;
    const r = rows.get(monthKey(e.date));
    if (r) r.expenses += e.amount;
  }
  for (const p of purchases) {
    const r = rows.get(monthKey(p.date));
    if (r) r.purchases += p.total;
  }
  for (const r of rows.values()) {
    r.grossProfit = r.net - r.cost;
    r.netProfit = r.grossProfit - r.expenses;
  }
  return [...rows.values()];
}

// === Compras ===

/** Fecha en que la compra entró al inventario (undefined si sigue en tránsito). */
export function receivedDate(si: StockIn): Date | undefined {
  if (si.status === 'in_transit') return undefined;
  return new Date(si.receivedAt ?? si.date);
}

/**
 * Las entradas con proveedor 0 creadas en la misma fecha exacta de un conteo de
 * inventario son ajustes del conteo, no compras.
 */
export function adjustmentChecker(opnames: Pick<StockOpname, 'date'>[]) {
  const dates = new Set(opnames.map((o) => ms(o.date)));
  return (si: Pick<StockIn, 'supplierId' | 'date'>) => !si.supplierId && dates.has(ms(si.date));
}

export interface PurchaseRow {
  id: number;
  date: Date; // fecha del pago
  receivedAt?: Date;
  inTransit: boolean;
  supplier: string;
  productId: number;
  product: string;
  category: string;
  quantity: number;
  unitCost: number; // pesos por unidad, con conversión y envío
  total: number; // pesos
  origin?: string;
  usdUnitPrice?: number;
  usdTotal?: number;
  exchangeRate?: number;
  exchangeRateSource?: 'market' | 'manual';
  shippingCost?: number;
  productCost?: number; // total − envío
  tracking?: string;
  orderId?: string;
  notes: string;
}

export function buildPurchases(
  stockIns: StockIn[],
  opnames: Pick<StockOpname, 'date'>[],
  period: Period,
  lookups: {
    products: Pick<Product, 'id' | 'name' | 'categoryId'>[];
    categories: Pick<Category, 'id' | 'name'>[];
    suppliers: Pick<Supplier, 'id' | 'name'>[];
    noSupplier: string;
    noCategory: string;
  },
): PurchaseRow[] {
  const isAdjustment = adjustmentChecker(opnames);
  const productById = new Map(lookups.products.map((p) => [p.id, p] as const));
  const categoryById = new Map(lookups.categories.map((c) => [c.id, c.name] as const));
  const supplierById = new Map(lookups.suppliers.map((s) => [s.id, s.name] as const));
  return stockIns
    .filter((si) => inPeriod(si.date, period) && !isAdjustment(si))
    .sort((a, b) => ms(a.date) - ms(b.date))
    .map((si) => {
      const p = productById.get(si.productId);
      const shipping = si.shippingCost ?? 0;
      const usdTotal = si.usdUnitPrice != null ? si.usdUnitPrice * si.quantity : undefined;
      return {
        id: si.id!,
        date: new Date(si.date),
        receivedAt: receivedDate(si),
        inTransit: si.status === 'in_transit',
        supplier: (si.supplierId && supplierById.get(si.supplierId)) || lookups.noSupplier,
        productId: si.productId,
        product: p?.name ?? `#${si.productId}`,
        category: p ? categoryById.get(p.categoryId) ?? lookups.noCategory : lookups.noCategory,
        quantity: si.quantity,
        unitCost: si.buyPrice,
        total: si.totalPrice,
        origin: si.origin,
        usdUnitPrice: si.usdUnitPrice,
        usdTotal,
        exchangeRate: si.exchangeRate,
        exchangeRateSource: si.exchangeRateSource,
        shippingCost: si.shippingCost,
        productCost: si.totalPrice - shipping,
        tracking: si.tracking,
        orderId: si.orderId,
        notes: si.notes ?? '',
      };
    });
}

export interface SupplierRow {
  supplier: string;
  count: number;
  total: number;
  usdTotal: number;
  shipping: number;
}

export function purchasesBySupplier(rows: PurchaseRow[]): SupplierRow[] {
  const map = new Map<string, SupplierRow>();
  for (const r of rows) {
    const s = map.get(r.supplier) ?? { supplier: r.supplier, count: 0, total: 0, usdTotal: 0, shipping: 0 };
    s.count += 1;
    s.total += r.total;
    s.usdTotal += r.usdTotal ?? 0;
    s.shipping += r.shippingCost ?? 0;
    map.set(r.supplier, s);
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

// === Inventario ===

/** Costo promedio del producto vigente en la fecha dada, según el historial de costos. */
export function costAt(
  productId: number,
  date: Date,
  history: Pick<HppHistory, 'productId' | 'oldHpp' | 'newHpp' | 'date'>[],
  currentCost: number,
): number {
  const t = ms(date);
  let before: { date: number; cost: number } | undefined;
  let after: { date: number; cost: number } | undefined;
  for (const h of history) {
    if (h.productId !== productId) continue;
    const ht = ms(h.date);
    if (ht <= t) {
      if (!before || ht >= before.date) before = { date: ht, cost: h.newHpp };
    } else if (!after || ht < after.date) {
      after = { date: ht, cost: h.oldHpp };
    }
  }
  return Math.round(before?.cost ?? after?.cost ?? currentCost);
}

export interface Movements {
  stockIns: StockIn[];
  stockOuts: StockOut[];
  transactions: Pick<Transaction, 'id' | 'date'>[];
  items: Pick<TransactionItemRecord, 'transactionId' | 'productId' | 'quantity'>[];
}

/**
 * Cambio neto de existencias de cada producto por movimientos con fecha > `after`
 * (o >= si `inclusive`). Las ventas descuentan stock al guardarse, también las
 * cuentas abiertas, así que se cuentan todas.
 */
function netChangeSince(m: Movements, after: Date, inclusive: boolean) {
  const t = ms(after);
  const isAfter = (d: Date | string) => (inclusive ? ms(d) >= t : ms(d) > t);
  const change = new Map<number, number>();
  const add = (id: number, q: number) => change.set(id, (change.get(id) ?? 0) + q);
  for (const si of m.stockIns) {
    const r = receivedDate(si);
    if (r && isAfter(r)) add(si.productId, si.quantity);
  }
  for (const so of m.stockOuts) if (isAfter(so.date)) add(so.productId, -so.quantity);
  const txDate = new Map(m.transactions.map((t) => [t.id, t.date] as const));
  for (const it of m.items) {
    const d = txDate.get(it.transactionId);
    if (d && isAfter(d)) add(it.productId, -it.quantity);
  }
  return change;
}

export interface InventoryRow {
  productId: number;
  name: string;
  sku: string;
  category: string;
  unit: string;
  openingQty: number;
  openingCost: number;
  openingValue: number;
  inQty: number;
  soldQty: number;
  otherOutQty: number;
  closingQty: number;
  closingCost: number;
  closingValue: number;
  currentQty: number;
}

export function buildInventory(
  products: Product[],
  categories: Pick<Category, 'id' | 'name'>[],
  history: HppHistory[],
  m: Movements,
  period: Period,
  noCategory: string,
): InventoryRow[] {
  const categoryById = new Map(categories.map((c) => [c.id, c.name] as const));
  const sinceStart = netChangeSince(m, period.start, true);
  const sinceEnd = netChangeSince(m, period.end, false);

  // Movimientos dentro del período, por tipo.
  const inQty = new Map<number, number>();
  const soldQty = new Map<number, number>();
  const otherOut = new Map<number, number>();
  const add = (map: Map<number, number>, id: number, q: number) => map.set(id, (map.get(id) ?? 0) + q);
  for (const si of m.stockIns) {
    const r = receivedDate(si);
    if (r && inPeriod(r, period)) add(inQty, si.productId, si.quantity);
  }
  for (const so of m.stockOuts) if (inPeriod(so.date, period)) add(otherOut, so.productId, so.quantity);
  const txDate = new Map(m.transactions.map((t) => [t.id, t.date] as const));
  for (const it of m.items) {
    const d = txDate.get(it.transactionId);
    if (d && inPeriod(d, period)) add(soldQty, it.productId, it.quantity);
  }

  const rows: InventoryRow[] = [];
  for (const p of products) {
    if (!isStockManaged(p) || p.id == null) continue;
    const openingQty = round6(p.stock - (sinceStart.get(p.id) ?? 0));
    const closingQty = round6(p.stock - (sinceEnd.get(p.id) ?? 0));
    const row: InventoryRow = {
      productId: p.id,
      name: p.name,
      sku: p.sku ?? '',
      category: categoryById.get(p.categoryId) ?? noCategory,
      unit: p.unit,
      openingQty,
      openingCost: costAt(p.id, new Date(ms(period.start) - 1), history, p.hpp),
      openingValue: 0,
      inQty: round6(inQty.get(p.id) ?? 0),
      soldQty: round6(soldQty.get(p.id) ?? 0),
      otherOutQty: round6(otherOut.get(p.id) ?? 0),
      closingQty,
      closingCost: costAt(p.id, period.end, history, p.hpp),
      closingValue: 0,
      currentQty: p.stock,
    };
    // Un saldo negativo (ventas por encargo sin entregar) no es inventario.
    row.openingValue = Math.max(0, row.openingQty) * row.openingCost;
    row.closingValue = Math.max(0, row.closingQty) * row.closingCost;
    const touched = Math.abs(openingQty) > EPS || Math.abs(closingQty) > EPS || row.inQty || row.soldQty || row.otherOutQty;
    if (p.isDeleted && !touched) continue;
    if (!touched && Math.abs(p.stock) < EPS) continue;
    rows.push(row);
  }
  return rows.sort((a, b) => b.closingValue - a.closingValue || a.name.localeCompare(b.name));
}

// === Bajas de inventario ===

export interface WriteOffRow {
  date: Date;
  product: string;
  reason: string; // valor guardado (Rusak, Hilang, opname…)
  quantity: number;
  unitCost: number;
  value: number;
  notes: string;
}

export function buildWriteOffs(
  stockOuts: StockOut[],
  products: Pick<Product, 'id' | 'name' | 'hpp'>[],
  history: HppHistory[],
  period: Period,
): WriteOffRow[] {
  const productById = new Map(products.map((p) => [p.id, p] as const));
  return stockOuts
    .filter((so) => inPeriod(so.date, period))
    .sort((a, b) => ms(a.date) - ms(b.date))
    .map((so) => {
      const p = productById.get(so.productId);
      const unitCost = costAt(so.productId, new Date(so.date), history, p?.hpp ?? 0);
      return {
        date: new Date(so.date),
        product: p?.name ?? `#${so.productId}`,
        reason: so.reason,
        quantity: so.quantity,
        unitCost,
        value: unitCost * so.quantity,
        notes: so.notes ?? '',
      };
    });
}

// === Cartera y saldos de clientes ===

export interface ReceivableRow {
  customer: string;
  receiptNumber: string;
  date: Date;
  original: number;
  paidToDate: number;
  balance: number;
  daysOutstanding: number;
}

/** Cuentas por cobrar al cierre del período (fiado pendiente a esa fecha). */
export function receivablesAt(
  debts: Debt[],
  payments: DebtPayment[],
  transactions: Pick<Transaction, 'id' | 'receiptNumber' | 'date'>[],
  cutoff: Date,
): ReceivableRow[] {
  const txById = new Map(transactions.map((t) => [t.id, t] as const));
  const paid = new Map<number, number>();
  for (const p of payments) {
    if (ms(p.date) <= ms(cutoff)) paid.set(p.debtId, (paid.get(p.debtId) ?? 0) + p.amount);
  }
  const rows: ReceivableRow[] = [];
  for (const d of debts) {
    const tx = txById.get(d.transactionId);
    const date = new Date(tx?.date ?? d.createdAt);
    if (ms(date) > ms(cutoff)) continue;
    const paidToDate = paid.get(d.id!) ?? 0;
    const balance = d.originalAmount - paidToDate;
    if (balance < 0.5) continue;
    rows.push({
      customer: d.customerName,
      receiptNumber: tx?.receiptNumber ?? '-',
      date,
      original: d.originalAmount,
      paidToDate,
      balance,
      daysOutstanding: Math.max(0, Math.floor((ms(cutoff) - ms(date)) / 86_400_000)),
    });
  }
  return rows.sort((a, b) => b.balance - a.balance);
}

export interface CustomerCreditRow {
  customer: string;
  balance: number;
}

/** Saldos a favor de clientes (anticipos que el negocio debe) a la fecha de corte. */
export function customerCreditsAt(customers: Customer[], cutoff: Date): CustomerCreditRow[] {
  const rows: CustomerCreditRow[] = [];
  for (const c of customers) {
    const balance = (c.creditMovements ?? [])
      .filter((m) => ms(m.date) <= ms(cutoff))
      .reduce((s, m) => s + m.amount, 0);
    if (balance >= 0.5) rows.push({ customer: c.name || c.phone || `#${c.id}`, balance });
  }
  return rows.sort((a, b) => b.balance - a.balance);
}

/** Compras pagadas hasta la fecha de corte que aún no habían llegado. */
export function inTransitAt(stockIns: StockIn[], cutoff: Date): StockIn[] {
  return stockIns.filter((si) => {
    if (ms(si.date) > ms(cutoff)) return false;
    const r = receivedDate(si);
    return !r || ms(r) > ms(cutoff);
  });
}
