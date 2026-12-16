'use strict';

// Legacy single-receipt rows allocate the whole debit to fileId.
function paymentInvoiceParts(row) {
  if(row.invoiceAllocations?.length)return row.invoiceAllocations;
  return row.fileId ? [{fileId:row.fileId,amountMinor:Math.round(Math.abs(Number(row.amount))*100)}] : [];
}

function balancedInvoiceSplit(row) {
  if(!row.invoiceAllocations?.length)return true;
  return row.currency==='EUR' && Number(row.amount)<0 &&
    row.invoiceAllocations.reduce((sum,part)=>sum+part.amountMinor,0)===Math.round(Math.abs(Number(row.amount))*100);
}

function validateInvoiceSplit(parts, debit, currency, files) {
  if(!Array.isArray(parts))throw Error('Ungültige Rechnungsaufteilung.');
  if(!parts.length)return [];
  if(!(debit>0)||currency!=='EUR')throw Error('Eine Rechnungsaufteilung ist für Ausgänge in Euro möglich.');
  if(parts.length<2)throw Error('Bitte zwei Rechnungen auswählen oder zur Einzelrechnung wechseln.');
  const available=new Set(files.filter(f=>f.category==='rechnung').map(f=>f.id)),used=new Set();
  const result=parts.map(part=>{
    if(!part||!available.has(part.fileId))throw Error('Bitte jede Rechnung aus der Sammlung auswählen.');
    if(used.has(part.fileId))throw Error('Die gleiche Rechnung ist zweimal ausgewählt.');
    if(!Number.isSafeInteger(part.amountMinor)||part.amountMinor<=0)throw Error('Bitte pro Rechnung einen positiven Teilbetrag eingeben.');
    used.add(part.fileId);
    return {fileId:part.fileId,amountMinor:part.amountMinor};
  });
  if(result.reduce((sum,p)=>sum+p.amountMinor,0)!==Math.round(debit*100))throw Error('Die Teilbeträge müssen in Summe genau den Zahlungsbetrag ergeben.');
  return result;
}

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
  const allRows = [...(bank?.rows || []), ...manual];
  const ledger = allRows.filter(row => row.currency === 'EUR');
  const reviewInvoices = new Set();
  for(const row of allRows){
    if(!balancedInvoiceSplit(row))for(const part of paymentInvoiceParts(row))reviewInvoices.add(part.fileId);
  }

  // A linked payment may join a standalone invoice to the order on its advance receipt.
  const linkedOrders = new Map();
  for (const row of ledger) {
    if (Number(row.amount) >= 0) continue;
    const proof=files.get(row.prepaymentId);
    if(!purchases.has(proof?.purchaseId)||!balancedInvoiceSplit(row))continue;
    const invoices=paymentInvoiceParts(row).map(part=>files.get(part.fileId));
    if(invoices.some(f=>f?.purchaseId && f.purchaseId!==proof.purchaseId))continue;
    for(const invoice of invoices){
      if(invoice?.category!=='rechnung'||invoice.purchaseId)continue;
      if(!linkedOrders.has(invoice.id))linkedOrders.set(invoice.id,new Set());
      linkedOrders.get(invoice.id).add(proof.purchaseId);
    }
  }
  function groupKey(file) {
    if (!file) return '';
    const links = linkedOrders.get(file.id);
    const order = file.purchaseId || (links?.size === 1 && [...links][0]);
    return purchases.has(order) ? 'p:' + order : 'f:' + file.id;
  }
  const groups = new Map(), advancePaid = new Map();
  function group(id) {
    if (!groups.has(id)) groups.set(id, {cash: 0, invoices: [], advance: 0, direct: new Map()});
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
    const proof=files.get(row.prepaymentId);
    const parts=paymentInvoiceParts(row);
    const hasInvoice=parts.some(part=>files.get(part.fileId)?.category==='rechnung');
    const validSplit = balancedInvoiceSplit(row);
    const advance = !hasInvoice && Boolean(row.prepaymentId);
    const advanceAccount = validSplit && advance && proof && proof.category !== 'rechnung'
      ? group(groupKey(proof)) : null;
    const invoice = advanceAccount?.invoices.length === 1 ? advanceAccount.invoices[0] : null;
    const credited = invoice && (linkedOrders.get(invoice.id)?.size || 0) <= 1 && !reviewInvoices.has(invoice.id);
    add(advance && !credited ? 'advance' : 'paid', label, value, Math.round(value * (row.egonPercent ?? 50) / 100));
    if (!validSplit) continue;
    if (credited) advanceAccount.advance += value;
    if(proof?.category==='vorkasse')advancePaid.set(proof.id,(advancePaid.get(proof.id)||0)+value);
    // Credit the cash to each order only for its own part of the payment.
    for(const part of parts.length?parts:[{fileId:'',amountMinor:value}]){
      const receipt=files.get(part.fileId);
      const invoice=receipt?.category==='rechnung'?receipt:null;
      const key=groupKey(invoice||proof);
      if(!key)continue;
      const account=group(key);
      account.cash+=part.amountMinor;
      const billed=invoice||(proof?.category==='rechnung'?proof:null);
      if(billed)account.direct.set(billed.id,(account.direct.get(billed.id)||0)+part.amountMinor);
    }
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
      const ambiguous = (!single && settled > directTotal) || linkedOrders.get(invoice.id)?.size > 1 || reviewInvoices.has(invoice.id);
      invoiceDue.set(invoice.id, {
        due: Math.min(invoice.paymentTerms.payableMinor ?? total, Math.max(0, total - paid)),
        ambiguous,
        ...(single && account.advance >= total ? {paidByAdvance: true} : {})
      });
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

if (typeof module !== 'undefined' && module.exports) module.exports = {camperFinance, possibleAccountName, paymentInvoiceParts, balancedInvoiceSplit, validateInvoiceSplit};
