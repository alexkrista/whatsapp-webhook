'use strict';

// Used by the budget views and by the server when it issues an invoice QR.
function camperFinance(state, bank, vehicle = 'all') {
  const files = new Map(state.files.map(file => [file.id, file]));
  const purchases = new Map(state.purchases.map(purchase => [purchase.id, purchase]));
  const lines = {budget: [], advance: [], paid: [], open: [], deposits: []};
  const invoiceDue = new Map();
  const cents = amount => Math.round(Number(amount || 0) * 100);
  const percent = who => who === 'egon' ? 100 : who === 'elio' ? 0 : 50;

  function add(key, label, total, egonShare) {
    const value = vehicle === 'all' ? total : vehicle === 'egon' ? egonShare : total - egonShare;
    if (value) lines[key].push({label, value});
  }

  for (const who of ['egon', 'elio']) {
    const amount = cents(state.budget[who]);
    add('budget', who === 'egon' ? 'Budget Egon' : 'Budget Elio', amount, who === 'egon' ? amount : 0);
  }
  const manual = state.costs.filter(row => ['bezahlt', 'einzahlung'].includes(row.status)).map(row => ({
    ...row, label: row.title, currency: 'EUR', egonPercent: percent(row.vehicle),
    amount: row.status === 'einzahlung' ? row.amount : -row.amount
  }));
  const ledger = [...(bank?.rows || []), ...manual].filter(row => row.currency === 'EUR');

  // A linked payment may join a standalone invoice to the order on its advance receipt.
  const linkedOrders = new Map();
  for (const row of ledger) {
    if (Number(row.amount) >= 0) continue;
    const invoice = files.get(row.fileId), proof = files.get(row.prepaymentId);
    if (invoice?.category !== 'rechnung' || invoice.purchaseId || !purchases.has(proof?.purchaseId)) continue;
    if (!linkedOrders.has(invoice.id)) linkedOrders.set(invoice.id, new Set());
    linkedOrders.get(invoice.id).add(proof.purchaseId);
  }
  function groupKey(file) {
    if (!file) return '';
    const links = linkedOrders.get(file.id);
    const order = file.purchaseId || (links?.size === 1 && [...links][0]);
    return purchases.has(order) ? 'p:' + order : 'f:' + file.id;
  }
  const groups = new Map(), advancePaid = new Map();
  function group(id) {
    if (!groups.has(id)) groups.set(id, {cash: 0, invoices: [], direct: new Map()});
    return groups.get(id);
  }
  for (const purchase of purchases.values()) group('p:' + purchase.id);
  for (const file of files.values()) {
    if (file.category === 'rechnung') group(groupKey(file)).invoices.push(file);
  }

  for (const row of ledger) {
    const amount = cents(row.amount), label = row.displayLabel || row.label;
    if (amount > 0) {
      if (vehicle === 'all' || ['egon', 'elio', 'split'].includes(row.payer)) {
        const egon = row.payer === 'egon' ? amount : row.payer === 'split' ? row.incomeEgonMinor : 0;
        add('deposits', label, amount, egon);
      }
      continue;
    }
    if (!amount) continue;
    const value = -amount;
    const receipt = files.get(row.fileId), proof = files.get(row.prepaymentId);
    const invoice = receipt?.category === 'rechnung' ? receipt : null;
    add(!invoice && row.prepaymentId ? 'advance' : 'paid', label, value, Math.round(value * (row.egonPercent ?? 50) / 100));

    if (proof?.category === 'vorkasse') advancePaid.set(proof.id, (advancePaid.get(proof.id) || 0) + value);
    const key = groupKey(invoice || proof);
    if (!key) continue;
    const account = group(key);
    account.cash += value;
    const billed = invoice || (proof?.category === 'rechnung' ? proof : null);
    if (billed) account.direct.set(billed.id, (account.direct.get(billed.id) || 0) + value);
  }

  for (const [key, account] of groups) {
    const purchase = key.startsWith('p:') ? purchases.get(key.slice(2)) : null;
    const settled = Math.max(cents(purchase?.paidAmount), account.cash);
    const extra = settled - account.cash;
    if (extra) {
      const isAdvance = purchase.stage !== 'rechnung' && !account.invoices.length;
      add(isAdvance ? 'advance' : 'paid', purchase.title, extra, Math.round(extra * percent(purchase.vehicle) / 100));
    }
    const directTotal = [...account.direct.values()].reduce((sum, value) => sum + value, 0);
    for (const invoice of account.invoices) {
      const total = invoice.paymentTerms?.totalMinor;
      if (!total) continue;
      const single = account.invoices.length === 1;
      const paid = single ? settled : account.direct.get(invoice.id) || 0;
      const ambiguous = (!single && settled > directTotal) || linkedOrders.get(invoice.id)?.size > 1;
      invoiceDue.set(invoice.id, {due: Math.min(invoice.paymentTerms.payableMinor ?? total, Math.max(0, total - paid)), ambiguous});
    }
  }

  for (const file of files.values()) {
    if (file.category !== 'vorkasse' || !file.paymentTerms?.totalMinor) continue;
    const total = file.paymentTerms.totalMinor, paid = advancePaid.get(file.id) || 0;
    const purchase = purchases.get(file.purchaseId);
    const unsettledAssignment = purchase && Math.max(cents(purchase.paidAmount), groups.get('p:' + purchase.id)?.cash || 0) > paid;
    invoiceDue.set(file.id, {due: Math.min(file.paymentTerms.payableMinor ?? total, Math.max(0, total - paid)), ambiguous: Boolean(unsettledAssignment && total > paid)});
  }

  function sum(items) { return items.reduce((total, item) => total + item.value, 0); }
  const budget = sum(lines.budget), advance = sum(lines.advance), paid = sum(lines.paid);
  lines.open = [
    {label: 'Budget', value: budget},
    {label: 'Abzüglich Vorauskassa', value: -advance},
    {label: 'Abzüglich Bezahlt', value: -paid}
  ];
  return {lines, totals: {budget, advance, paid, open: budget - advance - paid, deposits: sum(lines.deposits)}, invoiceDue};
}
function possibleAccountName(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 70 && /\p{L}/u.test(value)
    && !/^(?:USt[ .-]?Id|UID|IBAN|BIC|SWIFT|Web|Internet|Telefon|Fax|Bankverbindung|E-?Mail|Steuer[ -]?Nr)\s*[:.]/i.test(value)
    && !/^(?:https?:\/\/|www\.|[A-Z]{2}\s*\d{2}[\d\s-]+$)/i.test(value)
    && !value.endsWith(':');
}

if (typeof module !== 'undefined' && module.exports) module.exports = {camperFinance, possibleAccountName};
