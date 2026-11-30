# coding: utf-8
CSS=r''':root{color-scheme:dark;--bg:#101316;--card:#171b20;--line:#343c46;--text:#eef2f4;--muted:#9da8b3;--accent:#438b5c;--warn:#e3b55a;--danger:#e47f7f}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}.shell{max-width:1500px;margin:auto;padding:18px}.head,.section-title,.footer{display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap}.head h1{margin:0}.sub,.hint{color:var(--muted);font-size:12px}.back,.pdf{color:inherit;font-weight:800}.metrics{display:grid;grid-template-columns:repeat(5,1fr);gap:10px;margin:16px 0}.metric,.card,.note{border:1px solid var(--line);border-radius:13px;background:var(--card);padding:12px}.metric span{display:block;color:var(--muted);font-size:12px}.metric strong{font-size:20px}.card{margin-bottom:14px}.row{display:grid;grid-template-columns:34px 105px minmax(180px,1.4fr) minmax(120px,.8fr) 125px 155px 100px;gap:9px;align-items:center;padding:10px 6px;border-top:1px solid var(--line);font-size:13px}.row:first-child{border-top:0}.submitted-row{grid-template-columns:105px minmax(180px,1.4fr) minmax(120px,.8fr) 125px 165px 100px}.archive-row{grid-template-columns:145px minmax(220px,1.5fr) minmax(260px,2fr) 125px 145px}.amount{font-weight:850;text-align:right}.gross{color:var(--muted);font-size:11px;text-decoration:line-through}.status{font-size:11px;font-weight:850}.status.sepa_submitted{color:#9cc7ff}.status.paid,.status.approved{color:#82d49d}.status.pending{color:var(--warn)}.status.blocked{color:var(--danger)}.status.reduced{color:#9cc7ff}select,button{background:#252c34;color:inherit;border:1px solid #485461;border-radius:9px;padding:8px 10px}.sepa-download{padding:6px 8px;font-size:11px;cursor:pointer}.footer{position:sticky;bottom:0;background:#17231c;border:1px solid #496451;border-radius:13px;padding:12px}.footer button{background:var(--accent);font-weight:850}.empty{padding:20px;text-align:center;color:var(--muted)}.unknown .row{grid-template-columns:105px minmax(180px,1.4fr) minmax(120px,.8fr) 115px 190px}.note{margin-bottom:14px;color:var(--muted)}.approval-note{background:#171f18;border-color:#425747}.approval-note.warn{background:#241d12;border-color:#66512e}.approval-note strong{color:var(--text)}details.card>summary{cursor:pointer;font-size:18px;font-weight:800;padding:4px 0}details.card[open]>summary{margin-bottom:10px}@media(max-width:1050px){.metrics{grid-template-columns:repeat(3,1fr)}}@media(max-width:900px){.metrics{grid-template-columns:1fr 1fr}.row,.unknown .row,.submitted-row,.archive-row{grid-template-columns:1fr 1fr}.amount{text-align:left}.footer{position:static}}@media(max-width:520px){.metrics,.row,.unknown .row,.submitted-row,.archive-row{grid-template-columns:1fr}}'''

CSS += r'''.row{grid-template-columns:34px 105px minmax(180px,1.4fr) minmax(120px,.8fr) 125px 190px 100px}.sepa-download{background:var(--accent)!important;border-color:#67a17a!important;color:#fff!important;font-weight:900!important}'''
CSS += r'''.pay-amount{display:grid;gap:4px;color:var(--muted);font-size:10px}.pay-amount>input{width:118px;background:#101316;color:var(--text);border:1px solid #485461;border-radius:8px;padding:7px;text-align:right;font:inherit}.pay-amount>input[readonly]{border-color:#343c46;background:#171b20;color:#d7dde1;cursor:default}.pay-amount>input:invalid{border-color:var(--danger)}.partial-choice{display:flex;align-items:center;gap:5px;color:var(--text);font-size:11px;cursor:pointer}.partial-choice input{width:auto;margin:0}.partial-pending{color:#9cc7ff;font-size:10px;line-height:1.25}'''
CSS += r'''
.submitted-row{grid-template-columns:112px minmax(250px,1.6fr) minmax(145px,.8fr) 125px minmax(170px,.9fr) 160px 70px;column-gap:14px;align-items:center}
.submitted-row>*{min-width:0}
.submitted-date{white-space:nowrap}
.submitted-supplier{overflow-wrap:anywhere;line-height:1.25}
.submitted-supplier strong{display:block}
.submitted-action{justify-self:start;width:auto;white-space:nowrap}
@media(max-width:1100px){.submitted-row{grid-template-columns:105px minmax(220px,1.5fr) minmax(130px,.8fr) 115px minmax(155px,.9fr) 145px 55px;column-gap:10px}}
@media(max-width:900px){.submitted-row{grid-template-columns:110px minmax(0,1fr) auto}.submitted-row>div:nth-child(3),.submitted-row>div:nth-child(4),.submitted-row>div:nth-child(5),.submitted-row>.submitted-action{grid-column:2}.submitted-row>div:last-child{grid-column:3;grid-row:1}}
@media(max-width:520px){.submitted-row{grid-template-columns:1fr}.submitted-row>*,.submitted-row>div:nth-child(3),.submitted-row>div:nth-child(4),.submitted-row>div:nth-child(5),.submitted-row>.submitted-action,.submitted-row>div:last-child{grid-column:1;grid-row:auto}.submitted-action{width:100%}}
'''
CSS += r'''
#sepaArchive .archive-row{grid-template-columns:110px minmax(0,1.3fr) minmax(0,2fr) max-content max-content;gap:18px;align-items:center;padding:16px 6px}
#sepaArchive .archive-row>*{min-width:0}
#sepaArchive .archive-row>div:first-child{white-space:nowrap}
#sepaArchive .archive-row>div:nth-child(2),#sepaArchive .archive-row>div:nth-child(3){overflow-wrap:anywhere;line-height:1.4}
#sepaArchive .archive-row .amount,#sepaArchive .sepa-download{white-space:nowrap}
#sepaArchive .sepa-download{justify-self:start}
@media(max-width:900px){#sepaArchive .archive-row{grid-template-columns:110px minmax(0,1fr);gap:10px 16px}#sepaArchive .archive-row>div:nth-child(3),#sepaArchive .archive-row>.amount,#sepaArchive .sepa-download{grid-column:2}#sepaArchive .archive-row>.amount{text-align:left}}
@media(max-width:520px){#sepaArchive .archive-row{grid-template-columns:minmax(0,1fr)}#sepaArchive .archive-row>*{grid-column:1!important}}
'''

def payments_page():
 return r'''<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KRISTINE · Bezahlung</title><style>__CSS__</style></head><body><main class="shell">
<div class="head"><div><h1>Bezahlung</h1><div class="sub">Bezahl-OP · nur freigegebene Überweisungen dürfen zur Bank.</div></div><div><a class="back" href="/incoming/invoice-book">Rechnungsbuch</a> · <a class="back" href="/">← The Brain</a></div></div>
<div class="metrics"><div class="metric"><span>Bezahl-OP</span><strong id="cnt">–</strong></div><div class="metric"><span>OP zahlbar</span><strong id="tot">–</strong></div><div class="metric"><span>Freigaben</span><strong id="approvals">–</strong></div><div class="metric"><span>Ausgewählt</span><strong id="sel">0</strong></div><div class="metric"><span>Zahlungssumme</span><strong id="sum">0,00 €</strong></div></div>
<div id="approvalInfo" class="note approval-note">Freigaben aus KRISTINE werden geprüft …</div>
<section class="card"><div class="section-title"><h2>Offene Überweisungen</h2><span class="hint">Nur freigegebene Rechnungen sind auswählbar. Kürzungen werden als tatsächlicher Überweisungsbetrag verwendet.</span></div><div id="rows"><div class="empty">Wird geladen …</div></div></section>
<section class="card" id="sepaSubmittedCard"><div class="section-title"><h2>An SEPA übergeben</h2><span class="hint">Bleibt sichtbar, bis der CAMT-Abgleich die Zahlung bestätigt.</span></div><div id="submitted"><div class="empty">Wird geladen …</div></div></section>
<details class="card" id="sepaArchiveCard"><summary>SEPA-Archiv</summary><div class="hint">Hier erscheinen nur Zahlungen, die im Bankumsatz bereits zugeordnet wurden. Die ursprüngliche XML-Datei bleibt unverändert erhalten.</div><div id="sepaArchive"><div class="empty">Wird geladen …</div></div></details>
<section class="card unknown"><div class="section-title"><h2>Zahlungsart noch klären</h2><span class="hint">Einzug/Revolut/Bar verschwinden danach aus dem Bezahl-OP.</span></div><div id="unknown"><div class="empty">Wird geladen …</div></div></section>
<dialog id="directPayDialog" style="width:min(900px,92vw);max-height:88vh;overflow:auto;background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:16px;padding:24px"><h2>Zahlung bestätigen</h2><p id="directPayTotal"></p><p id="directPayAccount" class="hint"></p><div style="overflow:auto"><table style="width:100%;text-align:left;border-spacing:12px"><thead><tr><th>Empfänger / Rechnung</th><th>IBAN / Verwendungszweck</th><th>Betrag</th></tr></thead><tbody id="directPayRows"></tbody></table></div><div class="card"><div class="section-title"><span>Erwarteter Kontostand vorher</span><strong id="directPayBefore">–</strong></div><div class="section-title"><span>Diese Überweisung</span><strong id="directPayDeduction">–</strong></div><hr><div class="section-title"><strong>Erwarteter Kontostand danach</strong><strong id="directPayAfter">–</strong></div><p id="directPayBalanceNote" class="hint"></p></div><p id="directPayMessage" role="status" style="white-space:pre-line"></p><p class="hint">Mit der Bestätigung werden genau diese Rechnungen als Sammler an konfipay übergeben. Eine gegebenenfalls erforderliche Bankunterschrift bleibt bestehen.</p><div class="section-title"><button id="directPayCancel" type="button">Abbrechen</button><button id="directPaySend" type="button" disabled style="font-weight:800;background:var(--accent)">An konfipay schicken</button></div></dialog>
<dialog id="foreignPayDialog" style="width:min(730px,92vw);max-height:85vh;overflow:auto;background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:16px;padding:24px">
  <h2>Schweizer / Auslandszahlung</h2>
  <p class="note">Dies sind geprüfte Zahlungsdaten, keine ausgelöste Zahlung. CHF nicht als EUR-SEPA übergeben oder automatisch umrechnen.</p>
  <section class="card" style="margin:10px 0">
    <h3>CHF-Auslandsdatei für konfipay (ISO 20022)</h3>
    <p class="note">Zuerst Zahlungsdaten prüfen. Eine eigene Freigabe speichert die Datei nur als Entwurf in konfipay (submit=false) – keine Bankeinreichung.</p>
    <label>Ausgangskonto<select id="foreignSourceAccount" style="width:100%"><option value="">Konten werden geladen …</option></select></label>
    <label>BIC/SWIFT des Ausgangskontos<input id="foreignSourceBic" autocomplete="off" maxlength="11" placeholder="BIC der eigenen Bank" style="width:100%"></label>
    <label>Schweizer QR-Referenz (nur falls QR-IBAN)<input id="foreignQrReference" autocomplete="off" maxlength="27" placeholder="27 Ziffern laut QR-Rechnung" style="width:100%"></label>
    <div class="section-title"><button id="foreignMakeXml" type="button">ISO-20022-Datei prüfen</button><button id="foreignDownloadXml" type="button" disabled>CHF-Datei herunterladen</button><button id="foreignStageKonfipay" type="button" disabled>Als Entwurf in konfipay speichern</button></div>
    <p id="foreignXmlMessage" class="note" role="status"></p>
  </section>
  <pre id="foreignPayData" style="white-space:pre-wrap;overflow-wrap:anywhere;padding:16px;border:1px solid var(--line);border-radius:12px;background:#101a20;font:14px/1.65 system-ui"></pre>
  <p id="foreignPayMessage" class="note" role="status">IBAN, Bankangaben, Referenz und Originalbeleg im Bankportal prüfen. Erst nach tatsächlicher Bankausführung gilt eine Zahlung als angewiesen.</p>
  <div class="section-title"><button id="foreignPayClose" type="button">Schließen</button><button id="foreignPayCopy" type="button">Zahlungsdaten kopieren</button></div>
</dialog>
<div class="footer"><div><span id="fc">0</span> Rechnung(en) · <strong id="fs">0,00 €</strong></div><button id="go" disabled>Bezahlen</button></div></main><script>
(()=>{
 const box=document.getElementById('rows'),ub=document.getElementById('unknown'),sb=document.getElementById('submitted'),ab=document.getElementById('sepaArchive'),go=document.getElementById('go'),approvalInfo=document.getElementById('approvalInfo');let rows=[];
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=(n,c='EUR')=>new Intl.NumberFormat('de-AT',{style:'currency',currency:c||'EUR'}).format(Number(n||0));
 const date=s=>{const m=String(s||'').match(/^(\d{4})-(\d{2})-(\d{2})/);return m?m[3]+'.'+m[2]+'.'+m[1]:(s||'–')};
 const dateTime=s=>{if(!s)return '–';const d=new Date(s);return Number.isNaN(d.getTime())?date(s):new Intl.DateTimeFormat('de-AT',{dateStyle:'short',timeStyle:'short'}).format(d)};
 const opts=v=>[['alex_private','Alex privat bezahlt'],['unknown','– auswählen –'],['transfer','Überweisung / SEPA'],['direct_debit','Einzug / Lastschrift'],['revolut_business','Revolut Business'],['revolut','Revolut privat / Kreditkarte'],['cash','Bar / Kassa']].map(([k,t])=>`<option value="${k}" ${k===v?'selected':''}>${t}</option>`).join('');
 const pdf=r=>r.path?`<a class="pdf" href="/pdf?path=${encodeURIComponent(r.path)}" target="_blank">PDF</a>`:'–';
 const batchSummary=x=>(x.items||[]).map(i=>`${i.supplier||'Empfänger'} ${money(i.amount,i.currency)}`).join(' · ')||x.summary||'–';
 const approvalLabel=r=>{if(r.approvalStatus==='approved')return '<span class="status approved">✓ freigegeben</span>';if(r.approvalStatus==='reduced')return `<span class="status reduced">✂ gekürzt · ${esc(money(r.approvalDeduction,r.currency))}</span>${r.approvalReason?`<div class="sub">${esc(r.approvalReason)}</div>`:''}`;if(r.approvalStatus==='blocked')return `<span class="status blocked">⛔ gesperrt</span>${r.approvalReason?`<div class="sub">${esc(r.approvalReason)}</div>`:''}`;if(r.approvalStatus==='pending')return '<span class="status pending">⏳ Freigabe offen</span>';return '<span class="status">Altbestand</span>'};
 const payable=r=>['approved','reduced','not_required'].includes(r.approvalStatus)&&Number(r.paymentAmount??r.amount)>0;
 function download(d){const blob=new Blob([d.xml],{type:'application/xml;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=d.filename||'SEPA.xml';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000)}
 async function xml(url,items){const q=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items})}),d=await q.json();if(!q.ok||!d.ok)throw Error(d.error||'SEPA-Datei konnte nicht erstellt werden');download(d);return d}
 async function archivedXml(id){const q=await fetch('/incoming/payment-batches/xml?id='+encodeURIComponent(id),{cache:'no-store'}),d=await q.json();if(!q.ok||!d.ok)throw Error(d.error||'Archivdatei konnte nicht geladen werden');download(d)}
 function selected(){let invalid=false;const a=[...box.querySelectorAll('[data-s]:checked')].map(e=>{const [s,id]=e.dataset.s.split('|'),r=rows.find(r=>r.source===s&&r.id===id),input=[...box.querySelectorAll('[data-a]')].find(n=>n.dataset.a===e.dataset.s),partial=[...box.querySelectorAll('[data-p]')].find(n=>n.dataset.p===e.dataset.s);if(!r||!input)return null;const max=Number(r.paymentAmount??r.amount??0),amount=partial?.checked?Number(String(input.value).replace(',','.')):max;if(!Number.isFinite(amount)||amount<=0||amount>max+.004||(partial?.checked&&amount>=max-.004)){invalid=true;input.setCustomValidity(partial?.checked?'Teilzahlung muss zwischen 0,01 und weniger als '+max.toFixed(2)+' liegen.':'Zahlbetrag ist ungültig.')}else input.setCustomValidity('');return {...r,paymentAmount:amount}}).filter(Boolean),t=a.reduce((x,r)=>x+Number(r.paymentAmount||0),0);
 const currencies=[...new Set(a.map(r=>String(r.currency||'EUR').toUpperCase()))];
 const foreign=currencies.length===1&&currencies[0]!=='EUR';
 const mixed=currencies.length>1;
 sel.textContent=fc.textContent=a.length;
 sum.textContent=fs.textContent=mixed?'Währungen getrennt auswählen':money(t,currencies[0]||'EUR');
 go.textContent=foreign?(currencies[0]==='CHF'?'Schweizer Zahlung vorbereiten':'Auslandszahlung vorbereiten'):'Bezahlen';
 go.disabled=!a.length||invalid||mixed||(foreign&&a.length!==1);
 go.title=mixed?'CHF/EUR können nicht in einem Zahlungslauf kombiniert werden.':foreign?'Manuelle Fremdwährungs-Zahlungsdaten, ohne Bankübergabe.':'Nur EUR-SEPA an konfipay.';
 return invalid||mixed?[]:a}
 function partialChanged(toggle){const input=[...box.querySelectorAll('[data-a]')].find(n=>n.dataset.a===toggle.dataset.p),r=rows.find(x=>(x.source+'|'+x.id)===toggle.dataset.p),max=Number(r?.paymentAmount??r?.amount??0);if(!input)return;input.readOnly=!toggle.checked;if(!toggle.checked)input.value=max.toFixed(2);else{input.focus();input.select()}selected()}
 async function linkCredit(id){
  const response=await fetch('/incoming/supplier-credit-link?'+new URLSearchParams({id}),{cache:'no-store'});
  const data=await response.json();if(!response.ok||!data.ok)throw Error(data.error||'Gutschriften nicht erreichbar.');
  if(!data.credits.length)throw Error('Keine offene Gegenverrechnung desselben Lieferanten in dieser Währung.');
  const dlg=document.createElement('dialog'),select=document.createElement('select'),label=document.createElement('label');
  label.textContent='Gutschrift auswählen ';
  for(const c of data.credits)select.add(new Option(c.number+' · '+money(c.amount,c.currency),c.id));
  label.append(select);
  const save=document.createElement('button'),close=document.createElement('button'),status=document.createElement('p');
  save.textContent='Gutschrift verrechnen';close.textContent='Abbrechen';
  close.onclick=()=>dlg.close();dlg.addEventListener('close',()=>dlg.remove(),{once:true});
  save.onclick=async()=>{save.disabled=true;close.disabled=true;try{
    const response=await fetch('/incoming/supplier-credit-link',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,creditId:select.value,confirmed:true})});
    const result=await response.json();if(!response.ok||!result.ok)throw Error(result.error||'Verrechnung fehlgeschlagen.');
    dlg.close();location.reload();
  }catch(e){status.textContent=e.message;save.disabled=false;close.disabled=false;}};
  dlg.append(label,save,close,status);document.body.append(dlg);dlg.showModal();
 }
 function render(r,u,s,d,batches){
  rows=r;cnt.textContent=d.count;tot.textContent=Object.entries(d.totalsByCurrency||{EUR:d.total}).map(([cur,amount])=>money(amount,cur)).join(' · ')||'–';approvals.textContent=`${Number(d.approvalPendingCount||0)} offen · ${Number(d.approvalApprovedCount||0)} frei`;
  approvalInfo.classList.toggle('warn',Boolean(d.approvalSyncError||d.approvalPendingCount||d.approvalBlockedCount));approvalInfo.innerHTML=d.approvalSyncError?`<strong>Freigabe-Sync nicht erreichbar.</strong> KRISTINE-Rechnungen bleiben aus Sicherheitsgründen für SEPA gesperrt. · ${esc(d.approvalSyncError)}`:`<strong>Freigaben aus Brain:</strong> ${Number(d.approvalPendingCount||0)} warten auf Entscheidung · ${Number(d.approvalApprovedCount||0)} freigegeben/gekürzt · ${Number(d.approvalBlockedCount||0)} gesperrt.`;
  box.innerHTML=r.length?r.map(x=>{const pay=Number(x.paymentAmount??x.amount??0),displayAmount=payable(x)?pay:Number(x.amount||0),reduced=x.approvalStatus==='reduced'&&Math.abs(Number(x.openBeforePending??pay)-Number(x.amount||0))>.004,disabled=!payable(x),pending=Number(x.pendingPaymentAmount||0);return `<div class="row"><input type="checkbox" data-s="${esc(x.source)}|${esc(x.id)}" ${disabled?'disabled':''}><div>${esc(date(x.dueDate))}</div><div><strong>${esc(x.supplier)}</strong><div class="sub">${esc(x.paymentId||'')}</div></div><div>${esc(x.invoiceNumber||'–')}</div><div class="pay-amount"><span>Offener Zahlbetrag · ${esc(x.currency||'EUR')}</span><input data-a="${esc(x.source)}|${esc(x.id)}" type="number" min="0.01" max="${pay.toFixed(2)}" step="0.01" value="${displayAmount.toFixed(2)}" readonly ${disabled?'disabled':''}><label class="partial-choice"><input data-p="${esc(x.source)}|${esc(x.id)}" type="checkbox" ${disabled||pay<=.01?'disabled':''}> Teilzahlung</label>${pending>0?`<span class="partial-pending">Bereits übergeben: ${esc(money(pending,x.currency))}</span>`:''}${reduced?`<span class="gross">Rechnung ${esc(money(x.amount,x.currency))}</span>`:''}</div><div>${approvalLabel(x)}${x.creditOffset?`<div class="sub">GS ${esc(x.creditNumber)} · −${esc(money(x.creditOffset,x.currency))}</div>`:x.source==='KRISTINE'&&x.approvalStatus==='approved'?`<div><button data-link-credit="${esc(x.id)}">Gutschrift zuordnen</button></div>`:''}</div><div>${pdf(x)}</div></div>`}).join(''):'<div class="empty">Keine offenen Überweisungen.</div>';
  sb.innerHTML=s.length?s.map(x=>`<div class="row submitted-row"><div class="submitted-date">${esc(date(x.dueDate))}</div><div class="submitted-supplier"><strong>${esc(x.supplier)}</strong><div class="sub">${esc(x.paymentId||'')}</div></div><div>${esc(x.invoiceNumber||'–')}</div><div class="amount">${esc(money(Number(x.pendingPaymentAmount||0)>0?x.pendingPaymentAmount:(x.paymentAmount??x.amount),x.currency))}</div><div><span class="status sepa_submitted">SEPA übergeben · wartet auf CAMT</span></div><button class="sepa-download submitted-action" data-regen="${esc(x.source)}|${esc(x.id)}">XML neu erstellen</button><div>${pdf(x)}</div></div>`).join(''):'<div class="empty">Derzeit nichts an SEPA übergeben.</div>';
  ab.innerHTML=batches.length?batches.map(x=>`<div class="row archive-row"><div>${esc(dateTime(x.createdAt))}</div><div><strong>${esc(x.filename)}</strong><div class="sub">${Number(x.count||0)} Überweisung(en)</div></div><div>${esc(batchSummary(x))}</div><div class="amount">${esc(money(x.total,x.currency))}</div><button class="sepa-download" data-archive="${esc(x.id)}">XML erneut laden</button></div>`).join(''):'<div class="empty">Noch keine SEPA-Datei archiviert.</div>';
  ub.innerHTML=u.length?u.map(x=>`<div class="row"><div>${esc(date(x.dueDate))}</div><div><strong>${esc(x.supplier)}</strong><div class="sub">${x.source==='KRISTINE'?approvalLabel(x):''}</div></div><div>${esc(x.invoiceNumber||'–')}</div><div class="amount">${esc(money(x.amount,x.currency))}</div><select data-m="${esc(x.source)}|${esc(x.id)}">${opts(x.paymentMethod)}</select></div>`).join(''):'<div class="empty">Keine ungeklärten Zahlungsarten.</div>';
  box.querySelectorAll('[data-link-credit]').forEach(e=>e.onclick=()=>linkCredit(e.dataset.linkCredit).catch(error=>alert(error.message)));
  box.querySelectorAll('[data-s]').forEach(e=>e.onchange=selected);box.querySelectorAll('[data-a]').forEach(e=>e.oninput=selected);box.querySelectorAll('[data-p]').forEach(e=>e.onchange=()=>partialChanged(e));sb.querySelectorAll('[data-regen]').forEach(e=>e.onclick=async()=>{if(!confirm('Für diese ältere Übergabe eine neue SEPA-XML erzeugen?\n\nNeue Übergaben werden zusätzlich als exakte Originaldatei archiviert.'))return;const [source,id]=e.dataset.regen.split('|');try{await xml('/incoming/payment-batch/xml',[{source,id}])}catch(error){alert(error.message)}});ab.querySelectorAll('[data-archive]').forEach(e=>e.onclick=()=>archivedXml(e.dataset.archive).catch(error=>alert(error.message)));ub.querySelectorAll('[data-m]').forEach(e=>e.onchange=async()=>{const [source,id]=e.dataset.m.split('|'),q=await fetch('/incoming/payment-meta',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source,id,paymentMethod:e.value})}),j=await q.json();if(!q.ok||!j.ok)alert(j.error||'Fehler');else load()});selected()
 }
 async function load(){const [oq,aq]=await Promise.all([fetch('/incoming/payment-open-items',{cache:'no-store'}),fetch('/incoming/payment-batches',{cache:'no-store'})]),[d,a]=await Promise.all([oq.json(),aq.json()]);if(!oq.ok||!d.ok)throw Error(d.error||'Bezahl-OP konnte nicht geladen werden');if(!aq.ok||!a.ok)throw Error(a.error||'SEPA-Archiv konnte nicht geladen werden');render(d.items||[],d.unclassified||[],d.submitted||[],d,a.batches||[])}
 const dp=id=>document.getElementById(id),dialog=dp('directPayDialog');let directToken=null,directCsrf='',directBusy=false,directSent=false;
 const foreignDialog=dp('foreignPayDialog');
 let foreignTransferText='';
 let foreignSelected=null,foreignXml=null,foreignFilename=null,foreignDraftToken=null;
 const sourceSelect=dp('foreignSourceAccount'),makeXml=dp('foreignMakeXml'),downloadXml=dp('foreignDownloadXml'),stageXml=dp('foreignStageKonfipay'),xmlMessage=dp('foreignXmlMessage');
 async function loadForeignSources(){
   sourceSelect.replaceChildren(new Option('Konten werden geprüft …',''));
   try {
     const response=await fetch('/incoming/payment-foreign/konfipay-context',{cache:'no-store'});
     const data=await response.json();
     if(!response.ok||!data.ok)throw Error(data.error||'Konfipay-Konten nicht erreichbar');
     sourceSelect.replaceChildren(new Option('Ausgangskonto auswählen',''));
     for(const account of data.accounts||[])
       sourceSelect.appendChild(new Option(account.name+' · EUR · IBAN …'+account.ibanTail,account.id));
     if((data.accounts||[]).length===1)sourceSelect.value=data.accounts[0].id;
     xmlMessage.textContent=data.message||'';
   }catch(error) {
     sourceSelect.replaceChildren(new Option('Konfipay nicht erreichbar',''));
     xmlMessage.textContent=error.message||String(error);
   }
 }
 function resetForeignXml(){foreignXml=null;foreignFilename=null;foreignDraftToken=null;downloadXml.disabled=true;stageXml.disabled=true;}
 [sourceSelect,dp('foreignSourceBic'),dp('foreignQrReference')].forEach(x=>x.addEventListener('input',resetForeignXml));
 makeXml.onclick=async()=>{
   resetForeignXml();
   if(!foreignSelected||!sourceSelect.value){xmlMessage.textContent='Bitte Rechnung und Ausgangskonto auswählen.';return;}
   makeXml.disabled=true;
   try{
     const response=await fetch('/incoming/payment-foreign/konfipay-preview',{
       method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',
       body:JSON.stringify({item:{source:foreignSelected.source,id:foreignSelected.id,paymentAmount:foreignSelected.amount},
         sourceAccountId:sourceSelect.value,sourceBic:dp('foreignSourceBic').value,
         qrReference:dp('foreignQrReference').value})
     });
     const data=await response.json();
     if(!response.ok||!data.ok)throw Error(data.error||'CHF-Datei konnte nicht erstellt werden');
     foreignXml=data.xml;foreignFilename=data.filename;foreignDraftToken=data.draft;
     downloadXml.disabled=false;stageXml.disabled=!foreignDraftToken;
     xmlMessage.textContent='Geprüft: '+data.details.amount+' CHF an '+data.details.recipient+'. Nur Datei, keine Bankübertragung.';
   }catch(error){xmlMessage.textContent=error.message||String(error);}
   finally{makeXml.disabled=false;}
 };
 stageXml.onclick=async()=>{
   if(!foreignDraftToken)return;
   if(!confirm('Die geprüfte CHF-Datei ausschließlich als Entwurf bei konfipay speichern?\n\nKEINE Übertragung an die Bank. Die Freigabe im konfipay-Portal ist anschließend getrennt erforderlich.'))return;
   stageXml.disabled=true;
   const draft=foreignDraftToken;foreignDraftToken=null;
   try {
     const c=await fetch('/konfipay/api/context',{cache:'no-store'});
     const context=await c.json();
     if(!c.ok||!context.ok||!context.csrf)throw Error('Konfipay-Sicherheitsfreigabe nicht verfügbar.');
     const response=await fetch('/incoming/payment-foreign/konfipay-stage',{
       method:'POST',headers:{'Content-Type':'application/json','X-Brain-Konfipay':context.csrf},
       body:JSON.stringify({draft,confirmed:true}),cache:'no-store'
     });
     const data=await response.json();
     if(!response.ok||!data.ok)throw Error(data.error||'Entwurf konnte nicht sicher gespeichert werden.');
     xmlMessage.textContent='Konfipay-Entwurf gespeichert. Referenz '+data.providerRid+'. KEINE Bankeinreichung. Bitte im konfipay-Portal prüfen und getrennt freigeben.';
     downloadXml.disabled=true;
   }catch(error){
     xmlMessage.textContent='Keine bestätigte Übergabe: '+(error.message||String(error))+' Bitte Konfipay-Portal prüfen, nicht erneut senden.';
   }
 };
 downloadXml.onclick=()=>{
   if(!foreignXml)return;
   const blob=new Blob([foreignXml],{type:'application/xml;charset=utf-8'});
   const url=URL.createObjectURL(blob),a=document.createElement('a');
   a.href=url;a.download=foreignFilename||'CHF-Auslandszahlung.xml';document.body.appendChild(a);a.click();a.remove();
   setTimeout(()=>URL.revokeObjectURL(url),2000);
 };

 dp('foreignPayClose').onclick=()=>foreignDialog.close();
 dp('foreignPayCopy').onclick=async()=>{
  const content=foreignTransferText;
  try{
   if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(content);
   else throw Error('Clipboard unavailable');
   dp('foreignPayMessage').textContent='Zahlungsdaten kopiert. Im Bankportal kontrollieren und manuell in CHF erfassen.';
  }catch(e){
   const box=dp('foreignPayData');const range=document.createRange();range.selectNodeContents(box);
   const sel=window.getSelection();sel.removeAllRanges();sel.addRange(range);
   dp('foreignPayMessage').textContent='Kopieren nicht automatisch möglich. Die Zahlungsdaten sind markiert: Strg+C drücken.';
  }
 };
 function showForeignPayment(item){
   foreignSelected=item;resetForeignXml();loadForeignSources();
   dp('foreignSourceBic').value='';
   dp('foreignQrReference').value='';

   foreignTransferText=[
      'Art: Schweizer / Auslandsüberweisung (KEIN EUR-SEPA)',
      'Empfänger: '+item.recipient,
      'IBAN: '+item.iban,
      'BIC/SWIFT: '+(item.bic||'nicht hinterlegt'),
      'Betrag: '+money(item.amount,item.currency),
      'Rechnung: '+item.invoiceNumber,
      'Verwendungszweck: '+item.purpose,
      'Status: Nur vorbereitet – nicht an die Bank übergeben',
      item.bankReferenceNotice||'Zahlungsreferenz mit dem Originalbeleg abgleichen.'
   ].join(String.fromCharCode(10));
   dp('foreignPayData').textContent=foreignTransferText;
   dp('foreignPayMessage').textContent=(item.bic?'':'Bank-BIC/SWIFT fehlt. Bitte je nach Bankanforderung im Originalbeleg prüfen. ')+'Die Zahlung ist noch offen und wurde nicht ausgelöst.';
   foreignDialog.showModal();
 }

 async function directRequest(path,body){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-Brain-Konfipay':directCsrf},body:JSON.stringify(body),cache:'no-store'});const data=await r.json();if(!r.ok||!data.ok)throw Error(data.error||'Bankverbindung fehlgeschlagen.');return data;}
 go.onclick=async()=>{
  if(directBusy)return;const chosen=selected();if(!chosen.length)return;
  const hasForeign=chosen.some(x=>String(x.currency||'EUR').toUpperCase()!=='EUR');
  if(hasForeign){
   if(chosen.length!==1){alert('Bitte jeweils nur eine CHF-/Fremdwährungsrechnung auswählen.');return;}
   try{
     const req=await fetch('/incoming/payment-foreign/preview',{
       method:'POST',headers:{'Content-Type':'application/json'},
       body:JSON.stringify({items:chosen.map(x=>({source:x.source,id:x.id,paymentAmount:x.paymentAmount}))}),
       cache:'no-store'
     });
     const data=await req.json();
     if(!req.ok||!data.ok)throw Error(data.error||'Auslandszahlungsdaten nicht verfügbar.');
     showForeignPayment(data.item);
   }catch(error){alert(error.message);}
   return;
  }
  directBusy=true;directSent=false;directToken=null;dp('directPaySend').disabled=true;dp('directPayCancel').disabled=true;dp('directPayCancel').textContent='Abbrechen';dp('directPayRows').replaceChildren();dp('directPayTotal').textContent='Auswahl wird geprüft …';dp('directPayMessage').textContent='';dp('directPayAccount').textContent='';dp('directPayBalanceNote').textContent='';for(const id of ['directPayBefore','directPayAfter','directPayDeduction'])dp(id).textContent='–';dialog.showModal();
  try{const response=await fetch('/konfipay/api/context',{cache:'no-store'}),context=await response.json();if(!response.ok||!context.ok||!context.configured)throw Error('Bitte zuerst die Bankverbindung einrichten.');directCsrf=context.csrf;
   const d=await directRequest('/incoming/pay-direct/preview',{items:chosen.map(x=>({source:x.source,id:x.id,paymentAmount:x.paymentAmount}))});directToken=d.draft;
   dp('directPayTotal').textContent=d.count+' Rechnung(en) · Gesamt '+money(d.total);
   dp('directPayAccount').textContent='Auftraggeberkonto: '+d.account+' · Ausführung: '+date(d.items[0]?.date);
   for(const x of d.items){const tr=document.createElement('tr');for(const text of [x.name+'\n'+x.invoiceNumber,x.iban+'\n'+x.purpose,money(x.amount)]){const td=document.createElement('td');td.textContent=text;td.style.whiteSpace='pre-line';tr.append(td);}dp('directPayRows').append(tr);}
   dp('directPayBefore').textContent=d.before===null?'Nicht sicher verfügbar':money(d.before);dp('directPayDeduction').textContent='− '+money(d.total);dp('directPayAfter').textContent=d.after===null?'Nicht sicher verfügbar':money(d.after);
   dp('directPayBalanceNote').textContent=d.balanceNote||('Bankdaten abgerufen: '+dateTime(d.bankFetchedAt)+(Number(d.after)<0?' · Der erwartete Kontostand wäre negativ.':''));
   dp('directPayMessage').textContent='Empfänger, IBAN, Beträge und Termin prüfen. Erst danach an konfipay schicken.';dp('directPaySend').disabled=false;
  }catch(e){dp('directPayTotal').textContent='Zahlung noch nicht bereit';dp('directPayMessage').textContent=e.message;}finally{directBusy=false;dp('directPayCancel').disabled=false;}
 };
 function discardDirect(){const token=directToken;directToken=null;if(token)directRequest('/incoming/pay-direct/cancel',{draft:token}).catch(()=>{});}
 dp('directPayCancel').onclick=()=>{if(directBusy)return;discardDirect();dialog.close();if(directSent)load().catch(e=>alert(e.message));};
 dialog.addEventListener('cancel',e=>{if(directBusy)e.preventDefault();else{discardDirect();if(directSent)load().catch(e=>alert(e.message));}});
 dp('directPaySend').onclick=async()=>{
  if(directBusy||!directToken)return;directBusy=true;const token=directToken;directToken=null;dp('directPaySend').disabled=true;dp('directPayCancel').disabled=true;dp('directPayMessage').textContent='Zahlung wird an konfipay übergeben …';
  try{const d=await directRequest('/incoming/pay-direct/submit',{draft:token,confirmed:true});directSent=true;const r=d.results[0];
   dp('directPayMessage').textContent=(r.state==='submitted'?'An konfipay übergeben. Die Ausführung ist noch nicht bestätigt.':r.state==='rejected'?'Zahlung abgelehnt.':'Ergebnis unklar – bitte prüfen und nicht erneut überweisen.')+(r.status?'\nStatus: '+r.status:'')+(r.error?'\n'+r.error:'')+(d.warning?'\n'+d.warning:'');
  }catch(e){directSent=true;dp('directPayMessage').textContent=e.message+'\nBei unklarem Ergebnis nicht erneut überweisen. Bitte den Status im Bank-Zahlungsarchiv prüfen.';}
  finally{directBusy=false;dp('directPayCancel').disabled=false;dp('directPayCancel').textContent='Schließen';}
 };
 load().catch(e=>box.innerHTML=`<div class="empty">${esc(e.message)}</div>`)
})();
</script></body></html>'''.replace("__CSS__", CSS)

def revolut_page():
 return fr'''<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KRISTINE · Revolut</title><style>{CSS}</style></head><body><main class="shell"><div class="head"><div><h1>Revolut</h1><div class="sub">Eigener Abgleich für Karten-/Onlinebelege.</div></div><a class="back" href="/">← Erfassung</a></div><div class="note">Jede Revolut-Bewegung wird gegen Rechnung/Beleg abgeglichen. Offene Fälle bleiben sichtbar: Beleg fehlt, Zuordnung offen oder privat. Bank → Revolut ist nur Umbuchung.</div><div class="metrics"><div class="metric"><span>Belege</span><strong id="cnt">–</strong></div><div class="metric"><span>Offen</span><strong id="open">–</strong></div><div class="metric"><span>Offener Betrag</span><strong id="tot">–</strong></div><div class="metric"><span>Privat</span><strong>folgt</strong></div></div><section class="card"><div class="section-title"><h2>Belege / Rechnungen</h2><span class="hint">Transaktionsimport + Mail-Belegsuche folgt als nächster Schritt.</span></div><div id="rows"><div class="empty">Wird geladen …</div></div></section></main><script>
(()=>{{const b=document.getElementById('rows'),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}}[c])),money=n=>new Intl.NumberFormat('de-AT',{{style:'currency',currency:'EUR'}}).format(Number(n||0));fetch('/incoming/revolut/items',{{cache:'no-store'}}).then(r=>r.json().then(d=>[r,d])).then(([r,d])=>{{if(!r.ok||!d.ok)throw Error(d.error||'Fehler');cnt.textContent=d.count;open.textContent=d.openCount;tot.textContent=money(d.openTotal);b.innerHTML=(d.items||[]).length?(d.items||[]).map(x=>`<div class="row" style="grid-template-columns:105px minmax(180px,1.5fr) minmax(120px,.8fr) 115px 135px 100px"><div>${{esc(x.invoiceDate||'–')}}</div><div><strong>${{esc(x.supplier)}}</strong></div><div>${{esc(x.invoiceNumber||'–')}}</div><div class="amount">${{money(x.amount)}}</div><div class="status ${{esc(x.paymentStatus)}}">${{x.paymentStatus==='paid'?'bezahlt':'Abgleich offen'}}</div><div>${{x.path?`<a class="pdf" href="/pdf?path=${{encodeURIComponent(x.path)}}" target="_blank">PDF</a>`:'Beleg fehlt'}}</div></div>`).join(''):'<div class="empty">Noch keine Revolut-Belege markiert.</div>'}}).catch(e=>b.innerHTML=`<div class="empty">${{esc(e.message)}}</div>`)}})();
</script></body></html>'''
