import { format, endOfDay, startOfDay } from 'date-fns';
import type * as ExcelJSTypes from 'exceljs';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { db } from '@/lib/db';
import type { Transaction, Expense, Debt, DebtPayment } from '@/lib/db';
import i18n, { resolveLanguage } from '@/i18n';
import { excelAccent } from '@/lib/brand-color';
import {
  adjustmentChecker,
  buildInventory,
  buildPurchases,
  buildSaleLines,
  buildWriteOffs,
  customerCreditsAt,
  inTransitAt,
  monthlySummary,
  purchasesBySupplier,
  receivablesAt,
  receivedDate,
  salesByCategory,
  salesByProduct,
  type CustomerCreditRow,
  type InventoryRow,
  type MonthRow,
  type PurchaseRow,
  type ReceivableRow,
  type SaleLine,
  type SalesGroup,
  type SupplierRow,
  type WriteOffRow,
} from '@/lib/tax-report';

/**
 * Client-side Excel export for the Reports page.
 *
 * All data is read directly from IndexedDB (Dexie) and the workbook is built in
 * the browser — there is no backend. ExcelJS is imported dynamically so its
 * bundle is code-split and does not weigh on the app's initial load.
 *
 * Rules kept consistent with the Reports view:
 *  - only transactions with `status === 'completed'` (open bills are excluded),
 *  - only expenses with `isDeleted === 0`.
 */

const CURRENCY_FMT = '#,##0';

/** Translator for export labels (reports:excelExport.*), using the current UI language. */
const exportLabels = () => i18n.getFixedT(resolveLanguage(i18n.language), 'reports', 'excelExport');
type ExportT = ReturnType<typeof exportLabels>;

export interface ExportResult {
  fileName: string;
  txCount: number;
  itemCount: number;
  expenseCount: number;
  purchaseCount: number;
}

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000; // avoid "Maximum call stack" on large files
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Save / share the file. On web: download via an anchor. On native (Capacitor):
 * write to the cache, then open the Android Share dialog — following the backup pattern.
 */
async function saveFile(buffer: ArrayBuffer, fileName: string, t: ExportT): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    const result = await Filesystem.writeFile({
      path: fileName,
      data: arrayBufferToBase64(buffer),
      directory: Directory.Cache,
    });
    await Share.share({
      title: t('shareTitle'),
      text: fileName,
      url: result.uri,
      dialogTitle: t('shareDialogTitle'),
    });
    return;
  }

  const blob = new Blob([buffer], { type: XLSX_MIME });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function sanitizeForFileName(name: string, fallback: string): string {
  return name.trim().replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '_') || fallback;
}

export async function exportReportToExcel(rangeStart: Date, rangeEnd: Date): Promise<ExportResult> {
  const t = exportLabels();
  const lang = resolveLanguage(i18n.language);
  const settingsT = i18n.getFixedT(lang, 'settings');
  const generatedAt = new Date();

  // Normalize day boundaries so the range is inclusive (00:00:00 to 23:59:59.999).
  const start = startOfDay(rangeStart);
  const end = endOfDay(rangeEnd);
  const period = { start, end };

  // --- Load data ---
  // Las transacciones desde el inicio del período hasta hoy sirven para reconstruir
  // el inventario a cada fecha; las del período son las que se reportan.
  const [
    txSinceStart, expensesRaw, debtPayments, paymentMethods, expenseCategories, users, storeSettings,
    products, categories, suppliers, stockIns, stockOuts, stockOpnames, hppHistory, customers, debts, allDebtPayments,
  ] = await Promise.all([
    db.transactions.where('date').aboveOrEqual(start).toArray(),
    db.expenses.where('date').between(start, end, true, true).toArray(),
    db.debtPayments.where('date').between(start, end, true, true).toArray(),
    db.paymentMethods.toArray(),
    db.expenseCategories.toArray(),
    db.users.toArray(),
    db.storeSettings.toCollection().first(),
    db.products.toArray(),
    db.categories.toArray(),
    db.suppliers.toArray(),
    db.stockIns.toArray(),
    db.stockOuts.toArray(),
    db.stockOpnames.toArray(),
    db.hppHistory.toArray(),
    db.customers.toArray(),
    db.debts.toArray(),
    db.debtPayments.toArray(),
  ]);

  const allTx = txSinceStart.filter((tx) => +new Date(tx.date) <= +end);
  const transactions = allTx
    .filter((t) => t.status === 'completed')
    .sort((a, b) => +new Date(a.date) - +new Date(b.date));
  const expenses = expensesRaw
    .filter((e) => e.isDeleted === 0)
    .sort((a, b) => +new Date(a.date) - +new Date(b.date));

  const sinceIds = txSinceStart.map((t) => t.id!).filter(Boolean);
  const itemsSinceStart =
    sinceIds.length > 0
      ? await db.transactionItems.where('transactionId').anyOf(sinceIds).toArray()
      : [];
  const txIdSet = new Set(transactions.map((t) => t.id));
  const items = itemsSinceStart.filter((i) => txIdSet.has(i.transactionId));

  // Ventas a crédito anteriores al período: se necesitan sus recibos para la cartera.
  const knownTx = new Map(txSinceStart.map((tx) => [tx.id, tx] as const));
  const missingDebtTx = [...new Set(debts.map((d) => d.transactionId))].filter((id) => !knownTx.has(id));
  const olderDebtTx = missingDebtTx.length > 0 ? await db.transactions.bulkGet(missingDebtTx) : [];
  const txForDebts = [...txSinceStart, ...olderDebtTx.filter((x): x is Transaction => !!x)];

  // --- Lookup helpers ---
  const paymentName = (id?: number) =>
    paymentMethods.find((p) => p.id === id)?.name ?? t('noPaymentMethod');
  const categoryName = (id: number) =>
    expenseCategories.find((c) => c.id === id)?.name ?? t('noCategory');
  const cashierName = (id?: number) =>
    id != null ? users.find((u) => u.id === id)?.name ?? '-' : '-';
  const txById = new Map(transactions.map((t) => [t.id, t] as const));

  const storeName = storeSettings?.storeName?.trim() || t('defaultStoreName');
  accent = excelAccent(storeSettings?.themeColor);

  // --- Aggregates for the Summary sheet ---
  const totalSales = transactions.reduce((s, t) => s + t.total, 0);
  const totalProfit = transactions.reduce((s, t) => s + t.profit, 0);
  const totalRevenue = transactions.reduce((s, t) => s + t.subtotal, 0);
  const totalDiscount = transactions.reduce((s, t) => s + t.discountAmount, 0);
  const totalHpp = items.reduce((s, i) => s + i.hpp * i.quantity, 0);
  const netSales = totalRevenue - totalDiscount;
  const grossProfit = netSales - totalHpp;
  const grossMargin = netSales > 0 ? (grossProfit / netSales) * 100 : 0;
  const totalExpenses = expenses.reduce((s, e) => s + e.amount, 0);
  const totalCashIn =
    transactions.reduce((sum, transaction) => sum + Math.min(transaction.paymentAmount, transaction.total), 0) +
    debtPayments.reduce((sum, payment) => sum + payment.amount, 0);
  const netProfit = grossProfit - totalExpenses;
  const netMargin = netSales > 0 ? (netProfit / netSales) * 100 : 0;

  // Payment method breakdown (sales).
  const paymentSummary = new Map<string, { amount: number; count: number }>();
  for (const t of transactions) {
    if (t.paymentAmount <= 0) continue;
    const key = paymentName(t.paymentMethodId);
    const cur = paymentSummary.get(key) ?? { amount: 0, count: 0 };
    cur.amount += Math.min(t.paymentAmount, t.total);
    cur.count += 1;
    paymentSummary.set(key, cur);
  }
  for (const payment of debtPayments) {
    const key = paymentName(payment.paymentMethodId);
    const cur = paymentSummary.get(key) ?? { amount: 0, count: 0 };
    cur.amount += payment.amount;
    cur.count += 1;
    paymentSummary.set(key, cur);
  }

  // Expenses per category.
  const expenseSummary = new Map<string, number>();
  for (const e of expenses) {
    const key = categoryName(e.categoryId);
    expenseSummary.set(key, (expenseSummary.get(key) ?? 0) + e.amount);
  }

  // --- Datos de apoyo para la declaración de renta ---
  const noCategory = t('noCategory');
  const saleLines = buildSaleLines(transactions, items, period);
  const byProduct = salesByProduct(saleLines, products, categories, noCategory);
  const byCategory = salesByCategory(saleLines, products, categories, noCategory);
  const purchases = buildPurchases(stockIns, stockOpnames, period, {
    products, categories, suppliers, noSupplier: t('noSupplier'), noCategory,
  });
  const bySupplier = purchasesBySupplier(purchases);
  const months = monthlySummary(period, transactions, saleLines, expenses, purchases);
  const movements = { stockIns, stockOuts, transactions: txSinceStart, items: itemsSinceStart };
  const inventory = buildInventory(products, categories, hppHistory, movements, period, noCategory);
  const writeOffs = buildWriteOffs(stockOuts, products, hppHistory, period);
  const receivables = receivablesAt(debts, allDebtPayments, txForDebts, end);
  const credits = customerCreditsAt(customers.filter((c) => c.isDeleted === 0), end);
  const transit = inTransitAt(stockIns, end);

  const isAdjustment = adjustmentChecker(stockOpnames);
  const receivedInPeriod = stockIns.filter((si) => {
    const r = receivedDate(si);
    return r && +r >= +start && +r <= +end;
  });
  const fiscal: FiscalData = {
    storeName,
    start,
    end,
    generatedAt,
    gross: saleLines.reduce((s, l) => s + l.gross, 0),
    discounts: saleLines.reduce((s, l) => s + l.itemDiscount + l.orderDiscount, 0),
    netSales: saleLines.reduce((s, l) => s + l.net, 0),
    shipping: transactions.reduce((s, tx) => s + (tx.shippingFee ?? 0), 0),
    cogs: saleLines.reduce((s, l) => s + l.cost, 0),
    expenses: totalExpenses,
    losses: writeOffs.filter((w) => LOSS_REASONS.has(w.reason)).reduce((s, w) => s + w.value, 0),
    supplierReturns: writeOffs.filter((w) => w.reason === RETURN_REASON).reduce((s, w) => s + w.value, 0),
    countShortages: writeOffs.filter((w) => w.reason === 'opname').reduce((s, w) => s + w.value, 0),
    openingInventory: inventory.reduce((s, r) => s + r.openingValue, 0),
    closingInventory: inventory.reduce((s, r) => s + r.closingValue, 0),
    purchasesReceived: receivedInPeriod.filter((si) => !isAdjustment(si)).reduce((s, si) => s + si.totalPrice, 0),
    countSurplus: receivedInPeriod.filter((si) => isAdjustment(si)).reduce((s, si) => s + si.totalPrice, 0),
    purchasesPaid: purchases.reduce((s, p) => s + p.total, 0),
    purchasesUsd: purchases.reduce((s, p) => s + (p.usdTotal ?? 0), 0),
    importShipping: purchases.reduce((s, p) => s + (p.shippingCost ?? 0), 0),
    inTransit: transit.reduce((s, si) => s + si.totalPrice, 0),
    receivables: receivables.reduce((s, r) => s + r.balance, 0),
    customerCredits: credits.reduce((s, r) => s + r.balance, 0),
    cashIn: totalCashIn,
    debtCollections: debtPayments.reduce((s, p) => s + p.amount, 0),
    txCount: transactions.length,
  };

  const reasonLabel = (reason: string) => {
    const key = REASON_KEYS[reason];
    return key ? settingsT(`stockOut.reasons.${key}`) : reason;
  };
  const originLabel = (origin?: string) => (origin ? settingsT(`stockIn.import.origin.${origin}`) : '-');

  // --- Build workbook ---
  const ExcelJSModule = await import('exceljs');
  const ExcelJS = (ExcelJSModule as unknown as { default?: typeof ExcelJSModule }).default ?? ExcelJSModule;

  const wb = new ExcelJS.Workbook();
  wb.creator = storeName;
  wb.created = generatedAt;

  buildFiscalSheet(wb, t, fiscal);
  buildSummarySheet(wb, t, {
    storeName,
    start,
    end,
    generatedAt,
    txCount: transactions.length,
    totalSales,
    totalCashIn,
    totalProfit,
    totalRevenue,
    totalDiscount,
    netSales,
    totalHpp,
    grossProfit,
    grossMargin,
    totalExpenses,
    netProfit,
    netMargin,
    paymentSummary,
    expenseSummary,
  });
  buildMonthlySheet(wb, t, months);
  buildGroupSheet(wb, t, t('sheets.byCategory'), t('columns.category'), byCategory, false);
  buildGroupSheet(wb, t, t('sheets.byProduct'), t('columns.product'), byProduct, true);
  buildTransactionsSheet(wb, t, transactions, { paymentName, cashierName });
  buildItemsSheet(wb, t, saleLines, txById);
  buildPurchasesSheet(wb, t, purchases, originLabel);
  buildSuppliersSheet(wb, t, bySupplier);
  buildInventorySheet(wb, t, inventory, start, end);
  buildWriteOffsSheet(wb, t, writeOffs, reasonLabel);
  buildExpensesSheet(wb, t, expenses, { paymentName, categoryName });
  buildReceivablesSheet(wb, t, receivables, credits, end);
  buildCollectionsSheet(wb, t, debtPayments, debts, txForDebts, paymentName);
  buildNotesSheet(wb, t);

  const buffer = await wb.xlsx.writeBuffer();
  const fileName = `${t('fileNamePrefix')}${sanitizeForFileName(storeName, t('fileNameFallback'))}_${format(start, 'yyyy-MM-dd')}_${format(
    end,
    'yyyy-MM-dd',
  )}.xlsx`;
  await saveFile(buffer as ArrayBuffer, fileName, t);

  return {
    fileName,
    txCount: transactions.length,
    itemCount: items.length,
    expenseCount: expenses.length,
    purchaseCount: purchases.length,
  };
}

type Workbook = ExcelJSTypes.Workbook;
type Worksheet = ExcelJSTypes.Worksheet;

interface SummaryData {
  storeName: string;
  start: Date;
  end: Date;
  generatedAt: Date;
  txCount: number;
  totalSales: number;
  totalCashIn: number;
  totalProfit: number;
  totalRevenue: number;
  totalDiscount: number;
  netSales: number;
  totalHpp: number;
  grossProfit: number;
  grossMargin: number;
  totalExpenses: number;
  netProfit: number;
  netMargin: number;
  paymentSummary: Map<string, { amount: number; count: number }>;
  expenseSummary: Map<string, number>;
}

/** Color de los encabezados: el color de énfasis de la tienda (se fija al exportar). */
let accent = excelAccent(undefined);

function styleHeaderRow(row: ExcelJSTypes.Row) {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: accent.font } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: accent.fill } };
    cell.alignment = { vertical: 'middle' };
  });
}

function buildSummarySheet(wb: Workbook, t: ExportT, d: SummaryData) {
  const ws = wb.addWorksheet(t('sheets.summary'));
  ws.columns = [{ width: 30 }, { width: 22 }];

  const titleRow = ws.addRow([t('summary.title', { store: d.storeName })]);
  titleRow.font = { bold: true, size: 14 };
  ws.addRow([
    t('summary.period'),
    `${format(d.start, 'dd/MM/yyyy')} – ${format(d.end, 'dd/MM/yyyy')}`,
  ]);
  ws.addRow([t('summary.generated'), format(d.generatedAt, 'dd/MM/yyyy HH:mm')]);
  ws.addRow([]);

  const moneyRow = (label: string, value: number, bold = false) => {
    const row = ws.addRow([label, value]);
    row.getCell(2).numFmt = CURRENCY_FMT;
    if (bold) row.font = { bold: true };
    return row;
  };
  const pctRow = (label: string, value: number) => {
    const row = ws.addRow([label, value / 100]);
    row.getCell(2).numFmt = '0.0%';
  };

  ws.addRow([t('summary.txCount'), d.txCount]);
  moneyRow(t('summary.totalSales'), d.totalSales);
  moneyRow(t('summary.cashIn'), d.totalCashIn);
  ws.addRow([]);
  moneyRow(t('summary.grossRevenue'), d.totalRevenue);
  moneyRow(t('summary.discount'), -d.totalDiscount);
  moneyRow(t('summary.netSales'), d.netSales, true);
  moneyRow(t('summary.cogs'), -d.totalHpp);
  moneyRow(t('summary.grossProfit'), d.grossProfit, true);
  pctRow(t('summary.grossMargin'), d.grossMargin);
  moneyRow(t('summary.totalExpenses'), -d.totalExpenses);
  moneyRow(t('summary.netProfit'), d.netProfit, true);
  pctRow(t('summary.netMargin'), d.netMargin);

  // Payment method breakdown
  ws.addRow([]);
  const payHeader = ws.addRow([t('summary.paymentMethod'), t('summary.amount'), t('summary.transactions')]);
  styleHeaderRow(payHeader);
  if (d.paymentSummary.size === 0) {
    ws.addRow(['—', 0, 0]);
  } else {
    for (const [name, v] of [...d.paymentSummary.entries()].sort((a, b) => b[1].amount - a[1].amount)) {
      const row = ws.addRow([name, v.amount, v.count]);
      row.getCell(2).numFmt = CURRENCY_FMT;
    }
  }

  // Expenses per category
  ws.addRow([]);
  const expHeader = ws.addRow([t('summary.expensesByCategory'), t('summary.amount')]);
  styleHeaderRow(expHeader);
  if (d.expenseSummary.size === 0) {
    ws.addRow(['—', 0]);
  } else {
    for (const [name, amount] of [...d.expenseSummary.entries()].sort((a, b) => b[1] - a[1])) {
      const row = ws.addRow([name, amount]);
      row.getCell(2).numFmt = CURRENCY_FMT;
    }
  }
}

function setupTable(
  ws: Worksheet,
  columns: { header: string; key: string; width: number; money?: boolean }[],
) {
  ws.columns = columns.map((c) => ({ key: c.key, width: c.width }));
  const headerRow = ws.addRow(columns.map((c) => c.header));
  styleHeaderRow(headerRow);
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return columns;
}

function buildTransactionsSheet(
  wb: Workbook,
  t: ExportT,
  transactions: Transaction[],
  helpers: { paymentName: (id?: number) => string; cashierName: (id?: number) => string },
) {
  const ws = wb.addWorksheet(t('sheets.transactions'));
  const columns = [
    { header: t('columns.no'), key: 'no', width: 6 },
    { header: t('columns.receiptNo'), key: 'receipt', width: 16 },
    { header: t('columns.date'), key: 'date', width: 12 },
    { header: t('columns.time'), key: 'time', width: 8 },
    { header: t('columns.customer'), key: 'customer', width: 20 },
    { header: t('columns.table'), key: 'table', width: 8 },
    { header: t('columns.paymentMethod'), key: 'payment', width: 16 },
    { header: t('columns.paid'), key: 'paid', width: 14, money: true },
    { header: t('columns.initialDebt'), key: 'debt', width: 14, money: true },
    { header: t('columns.cashier'), key: 'cashier', width: 16 },
    { header: t('columns.subtotal'), key: 'subtotal', width: 14, money: true },
    { header: t('columns.discount'), key: 'discount', width: 12, money: true },
    { header: t('columns.total'), key: 'total', width: 14, money: true },
    { header: t('columns.profit'), key: 'profit', width: 14, money: true },
  ];
  setupTable(ws, columns);
  const debtLabel = t('debt');

  transactions.forEach((t, i) => {
    ws.addRow({
      no: i + 1,
      receipt: t.receiptNumber,
      date: format(new Date(t.date), 'dd/MM/yyyy'),
      time: format(new Date(t.date), 'HH:mm'),
      customer: t.customerName ?? '-',
      table: t.tableNumber ?? '-',
      payment: t.debtAmount
        ? `${t.paymentAmount > 0 ? `${helpers.paymentName(t.paymentMethodId)} + ` : ''}${debtLabel}`
        : helpers.paymentName(t.paymentMethodId),
      paid: Math.min(t.paymentAmount, t.total),
      debt: t.debtAmount ?? 0,
      cashier: helpers.cashierName(t.createdBy),
      subtotal: t.subtotal,
      discount: t.discountAmount,
      total: t.total,
      profit: t.profit,
    });
  });

  addTotalsRow(ws, columns, transactions.length, t('totalRow'), {
    subtotal: transactions.reduce((s, t) => s + t.subtotal, 0),
    discount: transactions.reduce((s, t) => s + t.discountAmount, 0),
    total: transactions.reduce((s, t) => s + t.total, 0),
    paid: transactions.reduce((s, t) => s + Math.min(t.paymentAmount, t.total), 0),
    debt: transactions.reduce((s, t) => s + (t.debtAmount ?? 0), 0),
    profit: transactions.reduce((s, t) => s + t.profit, 0),
  });
  applyMoneyFormat(ws, columns);
}

function buildItemsSheet(
  wb: Workbook,
  t: ExportT,
  lines: SaleLine[],
  txById: Map<number | undefined, Transaction>,
) {
  const ws = wb.addWorksheet(t('sheets.items'));
  const columns = [
    { header: t('columns.receiptNo'), key: 'receipt', width: 16 },
    { header: t('columns.date'), key: 'date', width: 12 },
    { header: t('columns.product'), key: 'product', width: 28 },
    { header: t('columns.qty'), key: 'qty', width: 8 },
    { header: t('columns.price'), key: 'price', width: 14, money: true },
    { header: t('columns.cost'), key: 'hpp', width: 14, money: true },
    { header: t('columns.gross'), key: 'gross', width: 14, money: true },
    { header: t('columns.itemDiscount'), key: 'itemDiscount', width: 12, money: true },
    { header: t('columns.orderDiscount'), key: 'orderDiscount', width: 14, money: true },
    { header: t('columns.netSales'), key: 'net', width: 14, money: true },
    { header: t('columns.cogs'), key: 'cost', width: 14, money: true },
    { header: t('columns.profit'), key: 'profit', width: 14, money: true },
  ];
  setupTable(ws, columns);

  for (const l of lines) {
    const tx = txById.get(l.transactionId);
    ws.addRow({
      receipt: tx?.receiptNumber ?? l.receiptNumber,
      date: format(l.date, 'dd/MM/yyyy'),
      product: l.productName,
      qty: l.quantity,
      price: l.unitPrice,
      hpp: l.unitCost,
      gross: l.gross,
      itemDiscount: l.itemDiscount,
      orderDiscount: l.orderDiscount,
      net: l.net,
      cost: l.cost,
      profit: l.profit,
    });
  }

  const sum = (k: keyof SaleLine) => lines.reduce((s, l) => s + (l[k] as number), 0);
  addTotalsRow(ws, columns, lines.length, t('totalRow'), {
    qty: sum('quantity'),
    gross: sum('gross'),
    itemDiscount: sum('itemDiscount'),
    orderDiscount: sum('orderDiscount'),
    net: sum('net'),
    cost: sum('cost'),
    profit: sum('profit'),
  });
  applyMoneyFormat(ws, columns);
  ws.getColumn('qty').numFmt = QTY_FMT;
}

function buildExpensesSheet(
  wb: Workbook,
  t: ExportT,
  expenses: Expense[],
  helpers: { paymentName: (id?: number) => string; categoryName: (id: number) => string },
) {
  const ws = wb.addWorksheet(t('sheets.expenses'));
  const columns = [
    { header: t('columns.no'), key: 'no', width: 6 },
    { header: t('columns.date'), key: 'date', width: 12 },
    { header: t('columns.title'), key: 'title', width: 30 },
    { header: t('columns.category'), key: 'category', width: 18 },
    { header: t('columns.paymentMethod'), key: 'payment', width: 16 },
    { header: t('columns.amount'), key: 'amount', width: 14, money: true },
    { header: t('columns.notes'), key: 'notes', width: 30 },
  ];
  setupTable(ws, columns);

  expenses.forEach((e, i) => {
    ws.addRow({
      no: i + 1,
      date: format(new Date(e.date), 'dd/MM/yyyy'),
      title: e.title,
      category: helpers.categoryName(e.categoryId),
      payment: helpers.paymentName(e.paymentMethodId),
      amount: e.amount,
      notes: e.notes ?? '',
    });
  });

  addTotalsRow(ws, columns, expenses.length, t('totalRow'), {
    amount: expenses.reduce((s, e) => s + e.amount, 0),
  });
  applyMoneyFormat(ws, columns);
}

function addTotalsRow(
  ws: Worksheet,
  columns: { key: string; money?: boolean }[],
  count: number,
  label: string,
  totals: Record<string, number>,
) {
  if (count === 0) return;
  const firstKey = columns[0].key;
  const data: Record<string, string | number> = { [firstKey]: label, ...totals };
  const row = ws.addRow(data);
  row.font = { bold: true };
  row.eachCell((cell) => {
    cell.border = { top: { style: 'thin' } };
  });
}

function applyMoneyFormat(ws: Worksheet, columns: { key: string; money?: boolean }[]) {
  for (const col of columns) {
    if (col.money) ws.getColumn(col.key).numFmt = CURRENCY_FMT;
  }
}

// === Hojas de apoyo para la declaración de renta ===

const USD_FMT = '#,##0.00';
const QTY_FMT = '#,##0.##';
const PCT_FMT = '0.0%';

/** Valores guardados en `StockOut.reason` → clave de traducción (settings:stockOut.reasons). */
const REASON_KEYS: Record<string, string> = {
  Rusak: 'damaged',
  Hilang: 'lost',
  Kadaluarsa: 'expired',
  'Retur ke Supplier': 'returnSupplier',
  'Pemakaian Sendiri': 'ownUse',
  Lainnya: 'other',
  opname: 'opname',
};
/** Salidas que son pérdida para el negocio (no devoluciones ni ajustes de conteo). */
const LOSS_REASONS = new Set(['Rusak', 'Hilang', 'Kadaluarsa', 'Pemakaian Sendiri', 'Lainnya']);
const RETURN_REASON = 'Retur ke Supplier';

interface FiscalData {
  storeName: string;
  start: Date;
  end: Date;
  generatedAt: Date;
  gross: number;
  discounts: number;
  netSales: number;
  shipping: number;
  cogs: number;
  expenses: number;
  losses: number;
  supplierReturns: number;
  countShortages: number;
  openingInventory: number;
  closingInventory: number;
  purchasesReceived: number;
  countSurplus: number;
  purchasesPaid: number;
  purchasesUsd: number;
  importShipping: number;
  inTransit: number;
  receivables: number;
  customerCredits: number;
  cashIn: number;
  debtCollections: number;
  txCount: number;
}

function sectionRow(ws: Worksheet, label: string) {
  ws.addRow([]);
  const row = ws.addRow([label, '']);
  styleHeaderRow(row);
}

function buildFiscalSheet(wb: Workbook, t: ExportT, d: FiscalData) {
  const ws = wb.addWorksheet(t('sheets.fiscal'));
  ws.columns = [{ width: 58 }, { width: 20 }, { width: 60 }];
  const f = (k: string, opts?: Record<string, unknown>) => t(`fiscal.${k}`, opts);
  const day = (x: Date) => format(x, 'dd/MM/yyyy');

  ws.addRow([f('title', { store: d.storeName })]).font = { bold: true, size: 14 };
  ws.addRow([t('summary.period'), `${day(d.start)} – ${day(d.end)}`]);
  ws.addRow([t('summary.generated'), format(d.generatedAt, 'dd/MM/yyyy HH:mm')]);
  const warn = ws.addRow([f('disclaimer')]);
  warn.font = { italic: true, color: { argb: 'FF4B5563' } };
  ws.mergeCells(warn.number, 1, warn.number, 3);
  warn.getCell(1).alignment = { wrapText: true, vertical: 'top' };
  warn.height = 48;

  const money = (label: string, value: number, note = '', bold = false) => {
    const row = ws.addRow([label, value, note]);
    row.getCell(2).numFmt = CURRENCY_FMT;
    row.getCell(3).font = { color: { argb: 'FF6B7280' } };
    if (bold) {
      row.getCell(1).font = { bold: true };
      row.getCell(2).font = { bold: true };
    }
  };
  const pct = (label: string, value: number) => {
    const row = ws.addRow([label, value]);
    row.getCell(2).numFmt = PCT_FMT;
  };

  const grossProfit = d.netSales - d.cogs;
  const operatingResult = grossProfit - d.expenses - d.losses;

  sectionRow(ws, f('income'));
  ws.addRow([t('summary.txCount'), d.txCount]);
  money(f('gross'), d.gross, f('grossNote'));
  money(f('discounts'), -d.discounts);
  money(f('netSales'), d.netSales, f('netSalesNote'), true);
  if (d.shipping) {
    money(f('shipping'), d.shipping, f('shippingNote'));
    money(f('billed'), d.netSales + d.shipping, '', true);
  }

  sectionRow(ws, f('costs'));
  money(f('cogs'), -d.cogs, f('cogsNote'));
  money(f('grossProfit'), grossProfit, '', true);
  pct(t('summary.grossMargin'), d.netSales > 0 ? grossProfit / d.netSales : 0);
  money(f('expenses'), -d.expenses, f('expensesNote'));
  money(f('losses'), -d.losses, f('lossesNote'));
  money(f('operatingResult'), operatingResult, f('operatingResultNote'), true);
  pct(t('summary.netMargin'), d.netSales > 0 ? operatingResult / d.netSales : 0);

  sectionRow(ws, f('inventoryGame'));
  const outflow = d.openingInventory + d.purchasesReceived + d.countSurplus - d.closingInventory;
  money(f('openingInventory', { date: day(d.start) }), d.openingInventory);
  money(f('purchasesReceived'), d.purchasesReceived, f('purchasesReceivedNote'));
  money(f('countSurplus'), d.countSurplus);
  money(f('closingInventory', { date: day(d.end) }), -d.closingInventory);
  money(f('outflow'), outflow, f('outflowNote'), true);
  money(f('outflowSales'), d.cogs);
  money(f('outflowLosses'), d.losses);
  money(f('outflowReturns'), d.supplierReturns);
  money(f('outflowShortages'), d.countShortages);
  money(
    f('difference'),
    outflow - d.cogs - d.losses - d.supplierReturns - d.countShortages,
    f('differenceNote'),
  );

  sectionRow(ws, f('purchases'));
  money(f('purchasesPaid'), d.purchasesPaid, f('purchasesPaidNote'));
  if (d.purchasesUsd) {
    const row = ws.addRow([f('purchasesUsd'), d.purchasesUsd]);
    row.getCell(2).numFmt = USD_FMT;
  }
  if (d.importShipping) money(f('importShipping'), d.importShipping, f('importShippingNote'));

  sectionRow(ws, f('balance', { date: day(d.end) }));
  money(f('closingInventory', { date: day(d.end) }), d.closingInventory, f('closingInventoryNote'));
  if (d.inTransit) money(f('inTransit'), d.inTransit, f('inTransitNote'));
  money(f('receivables'), d.receivables, f('receivablesNote'));
  money(f('customerCredits'), d.customerCredits, f('customerCreditsNote'));

  sectionRow(ws, f('cash'));
  money(t('summary.cashIn'), d.cashIn, f('cashInNote'));
  money(f('debtCollections'), d.debtCollections);
}

function buildMonthlySheet(wb: Workbook, t: ExportT, months: MonthRow[]) {
  const ws = wb.addWorksheet(t('sheets.monthly'));
  const hasShipping = months.some((m) => m.shipping);
  const columns = [
    { header: t('columns.month'), key: 'month', width: 12 },
    { header: t('columns.transactions'), key: 'txCount', width: 12 },
    { header: t('columns.gross'), key: 'gross', width: 16, money: true },
    { header: t('columns.discount'), key: 'discount', width: 14, money: true },
    { header: t('columns.netSales'), key: 'net', width: 16, money: true },
    ...(hasShipping ? [{ header: t('columns.shipping'), key: 'shipping', width: 14, money: true }] : []),
    { header: t('columns.cogs'), key: 'cost', width: 16, money: true },
    { header: t('columns.grossProfit'), key: 'grossProfit', width: 16, money: true },
    { header: t('columns.expenses'), key: 'expenses', width: 14, money: true },
    { header: t('columns.netProfit'), key: 'netProfit', width: 16, money: true },
    { header: t('columns.purchases'), key: 'purchases', width: 16, money: true },
  ];
  setupTable(ws, columns);
  for (const m of months) ws.addRow({ ...m });
  const sum = (k: keyof MonthRow) => months.reduce((s, m) => s + (m[k] as number), 0);
  addTotalsRow(ws, columns, months.length, t('totalRow'), {
    txCount: sum('txCount'), gross: sum('gross'), discount: sum('discount'), net: sum('net'),
    ...(hasShipping ? { shipping: sum('shipping') } : {}),
    cost: sum('cost'), grossProfit: sum('grossProfit'), expenses: sum('expenses'),
    netProfit: sum('netProfit'), purchases: sum('purchases'),
  });
  applyMoneyFormat(ws, columns);
}

function buildGroupSheet(
  wb: Workbook,
  t: ExportT,
  sheetName: string,
  nameHeader: string,
  groups: SalesGroup[],
  withCategory: boolean,
) {
  const ws = wb.addWorksheet(sheetName);
  const columns = [
    { header: nameHeader, key: 'name', width: 32 },
    ...(withCategory ? [{ header: t('columns.category'), key: 'category', width: 18 }] : []),
    { header: t('columns.qty'), key: 'quantity', width: 10 },
    { header: t('columns.gross'), key: 'gross', width: 16, money: true },
    { header: t('columns.discount'), key: 'discount', width: 14, money: true },
    { header: t('columns.netSales'), key: 'net', width: 16, money: true },
    { header: t('columns.cogs'), key: 'cost', width: 16, money: true },
    { header: t('columns.profit'), key: 'profit', width: 16, money: true },
    { header: t('columns.margin'), key: 'margin', width: 10 },
    { header: t('columns.share'), key: 'share', width: 12 },
  ];
  setupTable(ws, columns);
  for (const g of groups) ws.addRow({ ...g });
  const sum = (k: keyof SalesGroup) => groups.reduce((s, g) => s + (g[k] as number), 0);
  const net = sum('net');
  addTotalsRow(ws, columns, groups.length, t('totalRow'), {
    quantity: sum('quantity'), gross: sum('gross'), discount: sum('discount'), net,
    cost: sum('cost'), profit: sum('profit'), margin: net > 0 ? sum('profit') / net : 0, share: groups.length ? 1 : 0,
  });
  applyMoneyFormat(ws, columns);
  ws.getColumn('quantity').numFmt = QTY_FMT;
  ws.getColumn('margin').numFmt = PCT_FMT;
  ws.getColumn('share').numFmt = PCT_FMT;
}

function buildPurchasesSheet(
  wb: Workbook,
  t: ExportT,
  rows: PurchaseRow[],
  originLabel: (o?: string) => string,
) {
  const ws = wb.addWorksheet(t('sheets.purchases'));
  const hasImports = rows.some((r) => r.usdUnitPrice != null || r.shippingCost || r.origin);
  const columns = [
    { header: t('columns.no'), key: 'no', width: 6 },
    { header: t('columns.paymentDate'), key: 'date', width: 12 },
    { header: t('columns.status'), key: 'status', width: 12 },
    { header: t('columns.receivedDate'), key: 'received', width: 12 },
    { header: t('columns.supplier'), key: 'supplier', width: 20 },
    { header: t('columns.product'), key: 'product', width: 28 },
    { header: t('columns.category'), key: 'category', width: 16 },
    { header: t('columns.qty'), key: 'quantity', width: 8 },
    ...(hasImports
      ? [
          { header: t('columns.origin'), key: 'origin', width: 10 },
          { header: t('columns.usdUnit'), key: 'usdUnit', width: 12 },
          { header: t('columns.usdTotal'), key: 'usdTotal', width: 12 },
          { header: t('columns.exchangeRate'), key: 'rate', width: 12, money: true },
          { header: t('columns.rateSource'), key: 'rateSource', width: 12 },
          { header: t('columns.productCost'), key: 'productCost', width: 16, money: true },
          { header: t('columns.shippingCost'), key: 'shipping', width: 14, money: true },
        ]
      : []),
    { header: t('columns.unitCost'), key: 'unitCost', width: 14, money: true },
    { header: t('columns.totalCost'), key: 'total', width: 16, money: true },
    ...(hasImports
      ? [
          { header: t('columns.tracking'), key: 'tracking', width: 18 },
          { header: t('columns.order'), key: 'order', width: 16 },
        ]
      : []),
    { header: t('columns.notes'), key: 'notes', width: 30 },
  ];
  setupTable(ws, columns);
  rows.forEach((r, i) => {
    ws.addRow({
      no: i + 1,
      date: format(r.date, 'dd/MM/yyyy'),
      status: r.inTransit ? t('inTransit') : t('received'),
      received: r.receivedAt ? format(r.receivedAt, 'dd/MM/yyyy') : '-',
      supplier: r.supplier,
      product: r.product,
      category: r.category,
      quantity: r.quantity,
      origin: originLabel(r.origin),
      usdUnit: r.usdUnitPrice ?? '',
      usdTotal: r.usdTotal ?? '',
      rate: r.exchangeRate ?? '',
      rateSource: r.exchangeRateSource ? t(`rateSource.${r.exchangeRateSource}`) : '',
      productCost: r.productCost,
      shipping: r.shippingCost ?? 0,
      unitCost: r.unitCost,
      total: r.total,
      tracking: r.tracking ?? '',
      order: r.orderId ?? '',
      notes: r.notes,
    });
  });
  addTotalsRow(ws, columns, rows.length, t('totalRow'), {
    quantity: rows.reduce((s, r) => s + r.quantity, 0),
    total: rows.reduce((s, r) => s + r.total, 0),
    ...(hasImports
      ? {
          usdTotal: rows.reduce((s, r) => s + (r.usdTotal ?? 0), 0),
          productCost: rows.reduce((s, r) => s + (r.productCost ?? 0), 0),
          shipping: rows.reduce((s, r) => s + (r.shippingCost ?? 0), 0),
        }
      : {}),
  });
  applyMoneyFormat(ws, columns);
  ws.getColumn('quantity').numFmt = QTY_FMT;
  if (hasImports) {
    ws.getColumn('usdUnit').numFmt = USD_FMT;
    ws.getColumn('usdTotal').numFmt = USD_FMT;
  }
}

function buildSuppliersSheet(wb: Workbook, t: ExportT, rows: SupplierRow[]) {
  const ws = wb.addWorksheet(t('sheets.suppliers'));
  const hasUsd = rows.some((r) => r.usdTotal || r.shipping);
  const columns = [
    { header: t('columns.supplier'), key: 'supplier', width: 28 },
    { header: t('columns.purchaseCount'), key: 'count', width: 12 },
    ...(hasUsd
      ? [
          { header: t('columns.usdTotal'), key: 'usdTotal', width: 14 },
          { header: t('columns.shippingCost'), key: 'shipping', width: 14, money: true },
        ]
      : []),
    { header: t('columns.totalCost'), key: 'total', width: 18, money: true },
  ];
  setupTable(ws, columns);
  for (const r of rows) ws.addRow({ ...r });
  addTotalsRow(ws, columns, rows.length, t('totalRow'), {
    count: rows.reduce((s, r) => s + r.count, 0),
    total: rows.reduce((s, r) => s + r.total, 0),
    ...(hasUsd
      ? { usdTotal: rows.reduce((s, r) => s + r.usdTotal, 0), shipping: rows.reduce((s, r) => s + r.shipping, 0) }
      : {}),
  });
  applyMoneyFormat(ws, columns);
  if (hasUsd) ws.getColumn('usdTotal').numFmt = USD_FMT;
}

function buildInventorySheet(wb: Workbook, t: ExportT, rows: InventoryRow[], start: Date, end: Date) {
  const ws = wb.addWorksheet(t('sheets.inventory'));
  const s = format(start, 'dd/MM/yyyy');
  const e = format(end, 'dd/MM/yyyy');
  const columns = [
    { header: t('columns.product'), key: 'name', width: 28 },
    { header: t('columns.sku'), key: 'sku', width: 12 },
    { header: t('columns.category'), key: 'category', width: 16 },
    { header: t('columns.unit'), key: 'unit', width: 8 },
    { header: t('columns.openingQty', { date: s }), key: 'openingQty', width: 14 },
    { header: t('columns.openingCost'), key: 'openingCost', width: 14, money: true },
    { header: t('columns.openingValue', { date: s }), key: 'openingValue', width: 16, money: true },
    { header: t('columns.inQty'), key: 'inQty', width: 10 },
    { header: t('columns.soldQty'), key: 'soldQty', width: 10 },
    { header: t('columns.otherOutQty'), key: 'otherOutQty', width: 10 },
    { header: t('columns.closingQty', { date: e }), key: 'closingQty', width: 14 },
    { header: t('columns.closingCost'), key: 'closingCost', width: 14, money: true },
    { header: t('columns.closingValue', { date: e }), key: 'closingValue', width: 16, money: true },
    { header: t('columns.currentQty'), key: 'currentQty', width: 12 },
  ];
  setupTable(ws, columns);
  for (const r of rows) ws.addRow({ ...r });
  addTotalsRow(ws, columns, rows.length, t('totalRow'), {
    openingValue: rows.reduce((sum, r) => sum + r.openingValue, 0),
    closingValue: rows.reduce((sum, r) => sum + r.closingValue, 0),
  });
  applyMoneyFormat(ws, columns);
  for (const k of ['openingQty', 'inQty', 'soldQty', 'otherOutQty', 'closingQty', 'currentQty']) {
    ws.getColumn(k).numFmt = QTY_FMT;
  }
  ws.getRow(1).alignment = { wrapText: true, vertical: 'middle' };
  ws.getRow(1).height = 32;
}

function buildWriteOffsSheet(
  wb: Workbook,
  t: ExportT,
  rows: WriteOffRow[],
  reasonLabel: (r: string) => string,
) {
  const ws = wb.addWorksheet(t('sheets.writeOffs'));
  const columns = [
    { header: t('columns.date'), key: 'date', width: 12 },
    { header: t('columns.product'), key: 'product', width: 28 },
    { header: t('columns.reason'), key: 'reason', width: 22 },
    { header: t('columns.qty'), key: 'quantity', width: 8 },
    { header: t('columns.unitCost'), key: 'unitCost', width: 14, money: true },
    { header: t('columns.valueAtCost'), key: 'value', width: 16, money: true },
    { header: t('columns.notes'), key: 'notes', width: 30 },
  ];
  setupTable(ws, columns);
  for (const r of rows) {
    ws.addRow({ ...r, date: format(r.date, 'dd/MM/yyyy'), reason: reasonLabel(r.reason) });
  }
  addTotalsRow(ws, columns, rows.length, t('totalRow'), {
    quantity: rows.reduce((s, r) => s + r.quantity, 0),
    value: rows.reduce((s, r) => s + r.value, 0),
  });
  applyMoneyFormat(ws, columns);
  ws.getColumn('quantity').numFmt = QTY_FMT;
}

function buildReceivablesSheet(
  wb: Workbook,
  t: ExportT,
  rows: ReceivableRow[],
  credits: CustomerCreditRow[],
  cutoff: Date,
) {
  const ws = wb.addWorksheet(t('sheets.receivables'));
  const columns = [
    { header: t('columns.customer'), key: 'customer', width: 24 },
    { header: t('columns.receiptNo'), key: 'receipt', width: 16 },
    { header: t('columns.date'), key: 'date', width: 12 },
    { header: t('columns.original'), key: 'original', width: 14, money: true },
    { header: t('columns.paidToDate', { date: format(cutoff, 'dd/MM/yyyy') }), key: 'paid', width: 16, money: true },
    { header: t('columns.balanceAt', { date: format(cutoff, 'dd/MM/yyyy') }), key: 'balance', width: 16, money: true },
    { header: t('columns.days'), key: 'days', width: 10 },
  ];
  setupTable(ws, columns);
  for (const r of rows) {
    ws.addRow({
      customer: r.customer, receipt: r.receiptNumber, date: format(r.date, 'dd/MM/yyyy'),
      original: r.original, paid: r.paidToDate, balance: r.balance, days: r.daysOutstanding,
    });
  }
  addTotalsRow(ws, columns, rows.length, t('totalRow'), {
    original: rows.reduce((s, r) => s + r.original, 0),
    paid: rows.reduce((s, r) => s + r.paidToDate, 0),
    balance: rows.reduce((s, r) => s + r.balance, 0),
  });
  applyMoneyFormat(ws, columns);
  ws.getRow(1).alignment = { wrapText: true, vertical: 'middle' };

  ws.addRow([]);
  const header = ws.addRow([t('creditsTitle', { date: format(cutoff, 'dd/MM/yyyy') }), t('columns.balance')]);
  styleHeaderRow(header);
  if (credits.length === 0) ws.addRow(['—', 0]);
  for (const c of credits) {
    const row = ws.addRow([c.customer, c.balance]);
    row.getCell(2).numFmt = CURRENCY_FMT;
  }
}

function buildCollectionsSheet(
  wb: Workbook,
  t: ExportT,
  payments: DebtPayment[],
  debts: Debt[],
  txs: Transaction[],
  paymentName: (id?: number) => string,
) {
  const ws = wb.addWorksheet(t('sheets.collections'));
  const debtById = new Map(debts.map((d) => [d.id, d] as const));
  const txById = new Map(txs.map((x) => [x.id, x] as const));
  const columns = [
    { header: t('columns.date'), key: 'date', width: 12 },
    { header: t('columns.customer'), key: 'customer', width: 24 },
    { header: t('columns.receiptNo'), key: 'receipt', width: 16 },
    { header: t('columns.paymentMethod'), key: 'payment', width: 16 },
    { header: t('columns.amount'), key: 'amount', width: 14, money: true },
    { header: t('columns.notes'), key: 'notes', width: 30 },
  ];
  setupTable(ws, columns);
  const sorted = [...payments].sort((a, b) => +new Date(a.date) - +new Date(b.date));
  for (const p of sorted) {
    const debt = debtById.get(p.debtId);
    ws.addRow({
      date: format(new Date(p.date), 'dd/MM/yyyy'),
      customer: debt?.customerName ?? '-',
      receipt: (debt && txById.get(debt.transactionId)?.receiptNumber) ?? '-',
      payment: paymentName(p.paymentMethodId),
      amount: p.amount,
      notes: p.notes ?? '',
    });
  }
  addTotalsRow(ws, columns, sorted.length, t('totalRow'), {
    amount: sorted.reduce((s, p) => s + p.amount, 0),
  });
  applyMoneyFormat(ws, columns);
}

function buildNotesSheet(wb: Workbook, t: ExportT) {
  const ws = wb.addWorksheet(t('sheets.notes'));
  ws.columns = [{ width: 110 }];
  ws.addRow([t('notes.title')]).font = { bold: true, size: 13 };
  const lines = t('notes.lines', { returnObjects: true }) as unknown;
  for (const line of Array.isArray(lines) ? lines : []) {
    const row = ws.addRow([String(line)]);
    row.getCell(1).alignment = { wrapText: true, vertical: 'top' };
  }
}
