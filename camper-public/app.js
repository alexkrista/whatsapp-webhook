'use strict';
(()=>{
 const $=s=>document.querySelector(s),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),money=n=>new Intl.NumberFormat('de-AT',{style:'currency',currency:'EUR',maximumFractionDigits:2}).format(n),labels={all:'Beide Camper',both:'Beide Camper',egon:'Camper Egon',elio:'Camper Elio',offen:'Offen','in-arbeit':'In Arbeit',freigabe:'Zur Freigabe',erledigt:'Erledigt',einzahlung:'Einzahlung',geplant:'Geplant',bestellt:'Bestellt',bezahlt:'Bezahlt'};
 let decisionFilter='offen';let driveStatus=null,cloudUploads=new Map();const LOCAL_LIMIT=10*1024*1024;
 let bank=null,bankError='',bankLoading=false;let fileCategory='all';let pendingFiles=[],uploadPurchase='';
 let actor,state,page='Start',vehicle='all',editing=null,users=[];let busy=false,mailboxMessages=[],mailboxError='',mailboxLoading=false,mailboxTime='',mailFolder='inbox',cloudDetail=null,loginTimer=null;

 const localDate=()=>{const d=new Date();return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');};
 const typeLabels={task:'Aufgabe',appointment:'Termin',decision:'Entscheidung',note:'Notiz / Idee'};
 const entryTypes=(r,kind='tasks')=>r.types||[kind==='decisions'?'decision':'task'];
 const entries=()=>[...state.tasks.map(r=>({...r,_kind:'tasks'})),...state.decisions.map(r=>({...r,_kind:'decisions'}))];
 const safeLink=value=>{try{const u=new URL(value);return ['https:','http:'].includes(u.protocol)?u.href:'';}catch{return '';}};
 const deepLink=(kind,id)=>location.origin+'/camper/#'+kind+'/'+encodeURIComponent(id);
 const wa=(r,kind)=>'<a class="share-link" target="_blank" rel="noopener noreferrer" href="https://wa.me/?text='+encodeURIComponent(labels[r.vehicle]+' · Bitte um Rückmeldung: '+r.title+(r.date?' · bis '+r.date:'')+'\n'+deepLink(kind,r.id))+'">Über WhatsApp teilen ↗</a>';
 const receiptVehicles=['egon','elio','both'];
 const sharedReceiptLabel='Egon und Elio · 50/50';
 const payableFile=f=>['rechnung','vorkasse'].includes(f.category);
 const linkedFiles=id=>state.files.filter(f=>f.purchaseId===id).map(file).join('');
 function ideaCard(r){const f=state.files.find(f=>f.id===r.fileId),url=safeLink(r.url),img=f?.type.startsWith('image/')?'/camper/api/files/'+f.id:safeLink(r.imageUrl);return '<article class="panel idea-card">'+(f?.storage==='onedrive'||f?.previewDisk?cloudPreview(f):f?.type.startsWith('video/')?'<video class="idea-image" controls preload="metadata" src="/camper/api/files/'+f.id+'"></video>':img?'<img class="idea-image" loading="lazy" referrerpolicy="no-referrer" src="'+esc(img)+'" alt="">':'<div class="idea-placeholder">💡 Inspiration</div>')+'<h3>'+esc(r.title)+'</h3>'+tags(r)+'<p>'+esc(r.topic)+'</p><p>'+esc(r.notes)+'</p><div class="actions">'+(url?'<a target="_blank" rel="noopener noreferrer" href="'+esc(url)+'">Original-Link öffnen ↗</a>':'')+(f?'<a href="/camper/api/files/'+f.id+'?download=1">Original herunterladen</a><button data-preview-add="'+f.id+'">Vorschaubild hinzufügen</button>':'')+'<button data-edit="ideas" data-id="'+r.id+'">Bearbeiten</button><button data-from-idea="'+r.id+'" data-target="tasks">Aufgabe / Entscheidung</button><button data-from-idea="'+r.id+'" data-target="purchases">Anfrage erstellen</button>'+wa(r,'ideas')+'</div></article>';}
 const supplierKey=value=>value.trim().replace(/\s+/g,' ').normalize('NFC').toLocaleLowerCase('de');
 const closedSuppliers=new Set();
 const supplierNames=()=>[...(state.suppliers||[])].sort((a,b)=>a.localeCompare(b,'de'));
 function assignedSupplier(file){
  const inherited=file.supplierDetached?'':state.purchases.find(p=>p.id===file.purchaseId)?.supplier;
  const name=file.supplier||inherited||'';
  return (state.suppliers||[]).find(entry=>supplierKey(entry)===supplierKey(name))||'';
 }
 function supplierSuggestions(){
  return '<datalist id="receipt-suppliers">'+supplierNames().map(s=>'<option value="'+esc(s)+'"></option>').join('')+'</datalist>';
 }
 function receiptSupplierField(name){
  return `<div data-receipt-supplier-field><label>Lieferant (optional)<input name="${name}" maxlength="160" list="receipt-suppliers" placeholder="Auswählen oder neuen Namen eingeben"></label><button type="button" data-create-receipt-supplier>Lieferant anlegen</button></div>`;
 }
 async function createReceiptSupplier(button){
  if(busy)return;
  const field=button.closest('[data-receipt-supplier-field]').querySelector('input');
  const name=field.value.trim();
  if(!name){field.focus();message('Bitte zuerst den Namen des Lieferanten eingeben.',true);return;}
  const existing=supplierNames().find(s=>supplierKey(s)===supplierKey(name));
  if(existing){field.value=existing;message('Lieferant bereits vorhanden und ausgewählt.');return;}
  const form=button.form,submit=form.querySelector('button[type="submit"]');
  busy=true;
  button.disabled=submit.disabled=true;
  try{
   state=await api('suppliers',{method:'POST',body:{name}});
   const list=form.querySelector('#receipt-suppliers');
   if(list)list.replaceWith(document.createRange().createContextualFragment(supplierSuggestions()));
   if(field.value.trim()===name)field.value=supplierNames().find(s=>supplierKey(s)===supplierKey(name))||name;
   if(button.isConnected&&$('#editor').open)message('Lieferant angelegt. Den Beleg kannst du jetzt speichern.');
  }finally{busy=false;button.disabled=submit.disabled=false;}
 }
 function showSupplierForm(kind,html,extra={}){
  editing={kind,...extra};
  $('#edit-form').innerHTML=html;
  if(!$('#editor').open)$('#editor').showModal();
  message('');
 }
 function supplierManager(){
  const files=state.files.filter(payableFile);
  const suppliers=supplierNames().map(name=>{
   const count=files.filter(f=>assignedSupplier(f)===name).length;
   return `<li><div><strong>${esc(name)}</strong><small>${count} ${count===1?'Beleg':'Belege'}</small></div><div class="actions"><button type="button" data-assign-supplier="${esc(name)}">Belege zuordnen</button><button type="button" data-remove-supplier="${esc(name)}">Löschen</button></div></li>`;
  }).join('');
  showSupplierForm('supplier-create',`<h2>Lieferanten verwalten</h2><label>Neuer Lieferant<input name="supplier" maxlength="160" required></label>
   <div class="actions"><button type="submit" class="primary">Lieferant anlegen</button><button type="button" data-close>Schließen</button></div>
   <ul class="supplier-directory">${suppliers}</ul>`);
 }
 function supplierBatch(files,name='',preselect=false){
  const candidates=files.filter(f=>!name||assignedSupplier(f)!==name);
  const boxes=candidates.map(f=>`<label class="check"><input type="checkbox" name="receiptId" value="${esc(f.id)}" ${preselect?'checked':''}><span>${esc(f.name)}<small>${esc(assignedSupplier(f)||'Lieferant noch offen')}</small></span></label>`).join('');
  const nameField=name?`<p><strong>${esc(name)}</strong></p>`:`<label>Lieferant auswählen oder neu eingeben<input name="supplier" maxlength="160" list="receipt-suppliers" required></label>${supplierSuggestions()}`;
  showSupplierForm('supplier-batch',`<h2>Belege gemeinsam zuordnen</h2>${nameField}
   ${boxes?'<fieldset class="supplier-picks"><legend>Belege</legend>'+boxes+'</fieldset>':'<p>Alle Belege sind bereits zugeordnet.</p>'}
   <div class="actions"><button type="submit" class="primary" ${boxes?'':'disabled'}>Zuordnung speichern</button><button type="button" data-close>Schließen</button></div>`,
   {name,files:candidates,known:supplierNames()});
 }
 function removeSupplierDialog(name){
  const count=state.files.filter(f=>payableFile(f)&&assignedSupplier(f)===name).length;
  const alternatives=supplierNames().filter(s=>s!==name);
  showSupplierForm('supplier-remove',`<h2>Lieferant löschen</h2><p><strong>${esc(name)}</strong> · ${count} ${count===1?'zugeordneter Beleg':'zugeordnete Belege'}</p>
   ${count?`<label>Belege nach dem Löschen zuordnen<select name="replacement"><option value="">Lieferant noch offen</option>${alternatives.map(s=>'<option value="'+esc(s)+'">'+esc(s)+'</option>').join('')}</select></label>`:''}
   <p>Alle Belege und ihre Zahlungszuordnungen bleiben erhalten.</p>
   <div class="actions"><button type="submit" class="primary">Lieferant löschen</button><button type="button" data-supplier-manager>Abbrechen</button></div>`,
   {name,revision:state.revision});
 }
 function editSupplier(file){
  editing={kind:'receipt-supplier',row:file};
  $('#edit-form').innerHTML=`<h2>Lieferant zuordnen</h2><p>${esc(file.name)}</p>
   <label>Lieferant<input name="supplier" list="receipt-suppliers" maxlength="160" value="${esc(assignedSupplier(file))}" autocomplete="off"></label>
   ${supplierSuggestions()}<div class="actions"><button type="submit" class="primary">Speichern</button><button type="button" data-close>Abbrechen</button></div>`;
  $('#editor').showModal();message('');
 }
 function invoiceCollection(){
  const purchases=new Map(state.purchases.map(p=>[p.id,p]));
  const files=rows('files').filter(payableFile).slice().reverse();
  const {invoiceDue,linkedInvoices}=camperFinance(state,bank,vehicle);
  const groups=new Map();
  for(const f of files){
   const name=assignedSupplier(f),key=supplierKey(name);
   if(!groups.has(key))groups.set(key,{key,name,files:[]});
   groups.get(key).files.push(f);
  }
  function card(f){
   const p=purchases.get(f.purchaseId),due=invoiceDue.get(f.id),t=f.paymentTerms;
   let stamp='';
   if(f.category==='rechnung'){
    const linked=linkedInvoices.has(f.id);
    const paid=!due?.ambiguous&&(due?due.due===0:linked);
    const label=paid?'Bezahlt':bank?(linked&&due?.due>0&&!due.ambiguous?'Teilweise bezahlt':'Offen'):'Status nicht verfügbar';
    stamp=`<span class="invoice-stamp${paid?' invoice-stamp-paid':''}">${label}</span>`;
   }
   const endpoint=f.storage==='onedrive'&&!f.previewDisk?'cloud-thumbnail':'preview';
   const src='/camper/api/files/'+encodeURIComponent(f.id)+'/'+endpoint+'?v='+encodeURIComponent(f.version||1);
   return `<article class="panel invoice-card"><button type="button" class="invoice-open" data-view="${esc(f.id)}" aria-label="${esc(f.name)} öffnen">
    <span class="invoice-preview"><img loading="lazy" decoding="async" src="${esc(src)}" alt=""><span hidden>Beleg öffnen</span>${stamp}</span>
    <strong>${esc(f.name)}</strong></button><select class="receipt-vehicle" data-receipt-vehicle="${esc(f.id)}" aria-label="Camper für ${esc(f.name)}"><option value="" disabled ${receiptVehicles.includes(f.vehicle)?'':'selected'}>Camper wählen</option>${receiptVehicleOptions(f.vehicle)}</select> <button type="button" class="pill receipt-category" data-organize-file="${esc(f.id)}" title="Ablage ändern" aria-label="Ablage ändern: ${f.category==='vorkasse'?'Vorkasse':'Rechnung'}">${f.category==='vorkasse'?'Vorkasse':'Rechnung'}</button>
    ${p?'<p class="muted">'+esc([p.supplier,p.title].filter(Boolean).join(' · '))+'</p>':''}
    ${due&&bank&&(due.ambiguous||due.due||f.category==='vorkasse')?`<p>${due.ambiguous?'Zahlung noch zuzuordnen':due.due?'Zu zahlen '+money(due.due/100):f.category==='vorkasse'?'Bezahlt':''}</p>`:''}
    <div class="actions"><button type="button" data-invoice-terms="${esc(f.id)}">Zahlungsdaten</button>
     ${!t?'<button type="button" data-read-payment="'+esc(f.id)+'">QR aus Beleg lesen</button>':''}
     ${t?.iban&&possibleAccountName(t.payee)&&t.reference&&bank&&due?.due>0&&!due.ambiguous?`<button type="button" data-payment-qr="${esc(f.id)}">Zahlungs-QR</button>`:''}</div><div class="actions receipt-management">
     <button type="button" data-receipt-supplier="${esc(f.id)}">${assignedSupplier(f)?'Lieferant ändern':'Lieferant zuordnen'}</button>
     <button type="button" data-receipt-replace="${esc(f.id)}">Datei ersetzen</button>
     <button type="button" data-receipt-trash="${esc(f.id)}">Löschen</button></div></article>`;
  }
  const list=[...groups.values()].sort((a,b)=>a.key&&b.key?a.name.localeCompare(b.name,'de'):Number(!a.key)-Number(!b.key)).map(g=>
   `<details class="supplier-group" data-supplier-group="${esc(g.key)}" ${closedSuppliers.has(g.key)?'':'open'}><summary>${esc(g.name||'Lieferant noch offen')} <small>· ${g.files.length} ${g.files.length===1?'Beleg':'Belege'}</small></summary>${!g.key&&g.files.length>1?'<button type="button" data-assign-open>Belege gemeinsam zuordnen</button>':''}<div class="file-grid">${g.files.map(card).join('')}</div></details>`).join('');
  const trash=state.receiptTrash||[];
  const recovery=trash.length?`<details class="supplier-group"><summary>Papierkorb · ${trash.length}</summary>${trash.map(f=>`<div class="row">${esc(f.name)} · ${esc(categoryLabels[f.category])} <button data-receipt-restore="${esc(f.id)}">Wiederherstellen</button></div>`).join('')}</details>`:'';

  return `<section class="panel"><div class="heading"><h2>Rechnungssammlung</h2><button type="button" data-supplier-manager>Lieferanten verwalten</button></div>
   <div class="receipt-drops">
    <button type="button" id="invoice-drop" class="drop-zone" data-action="upload-invoice"><strong>Rechnung / Schlussrechnung</strong><span>Datei hineinziehen oder auswählen</span></button>
    <button type="button" id="advance-drop" class="drop-zone" data-action="upload-advance"><strong>Auftrag / Vorkasse</strong><span>Datei hineinziehen oder auswählen</span></button>
   </div>`+
   (list||'<p class="muted">Keine Rechnungsbelege für diese Fahrzeugauswahl.</p>')+recovery+'</section>';
 }
 function purchaseCard(r){return '<article class="panel"><h3>'+esc(r.title)+'</h3>'+tags(r)+'<p><strong>'+({anfrage:'Anfrage',angebot:'Angebot',bestellung:'Auftrag / Bestellung',rechnung:'Rechnung'}[r.stage]||'Anfrage')+'</strong> · '+esc(r.supplier)+' · '+money(r.amount)+'</p><p>Rechnung: '+({offen:'Offen',teilbezahlt:'Teilweise bezahlt',bezahlt:'Bezahlt'}[r.payment]||'Offen')+' · bezahlt '+money(r.paidAmount||0)+(r.dueDate?' · fällig '+esc(r.dueDate):'')+'</p><p>'+esc(r.notes)+'</p><div class="actions"><button data-edit="purchases" data-id="'+r.id+'">Vorgang öffnen</button><button data-purchase-upload="'+r.id+'">Beleg hinzufügen</button>'+wa(r,'purchases')+'</div><div class="file-grid">'+linkedFiles(r.id)+'</div></article>';}
 function resolveLink(){const match=location.hash.match(/^#(tasks|decisions|ideas|purchases)\/([^/]+)$/);if(!match)return;const kind=match[1],row=state[kind].find(r=>r.id===decodeURIComponent(match[2]));if(!row){message('Der verlinkte Eintrag ist nicht mehr vorhanden.',true);return;}page={tasks:'Aufgaben',decisions:'Entscheidungen',ideas:'Ideen & Inspiration',purchases:'Budget & Einkauf'}[kind];vehicle='all';$('#vehicle').value='all';render();openEditor(kind,row);}


 function optionsForCategories(){return [['all','Alle Anlagen'],...Object.entries(categoryLabels).filter(([k])=>!['mail','idee'].includes(k))].map(([k,v])=>'<option value="'+k+'" '+(fileCategory===k?'selected':'')+'>'+v+'</option>').join('');}
 const categoryLabels={idee:'Ideen',plan:'Pläne',angebot:'Angebote',vorkasse:'Vorkasserechnungen',rechnung:'Rechnungen',sonstiges:'Sonstiges',mail:'Mail'};
 const attachmentUrl=(mid,aid)=>'/camper/api/mailbox/messages/'+encodeURIComponent(mid)+'/attachments/'+encodeURIComponent(aid);
 function restrictReceiptVehicle(form){
  const select=form.elements.vehicle;
  const current=select.querySelector('option[value="both"]');
  if(!current)return;
  const receipt=['rechnung','vorkasse'].includes(form.elements.category?.value);
  let prompt=select.querySelector('option[value=""]');
  if(!prompt){
   prompt=new Option('Camper wählen','');
   select.prepend(prompt);
  }
  current.textContent=receipt?sharedReceiptLabel:labels.both;
  prompt.disabled=prompt.hidden=!receipt;
  select.required=receipt;
  if(!receipt&&!select.value)select.value='both';
 }
 function organizeFile(row,attachment){editing={kind:attachment?'import-attachment':'file',row,attachment};$('#edit-form').innerHTML='<h2>'+ (attachment?'Mail-Anhang ablegen':'Datei verschieben')+'</h2><p>'+esc(row.name)+'</p><label>Ablage<select name="category">'+Object.entries(categoryLabels).filter(([k])=>!['mail','idee'].includes(k)).map(([k,v])=>'<option value="'+k+'" '+(row.category===k?'selected':'')+'>'+v+'</option>').join('')+'</select></label><label>Camper<select name="vehicle">'+options(['both','egon','elio'],row.vehicle||(vehicle==='all'?'both':vehicle))+'</select></label><label>Zu Einkaufsvorgang (optional)<select name="purchaseId"><option value="">Kein Vorgang</option>'+state.purchases.map(p=>'<option value="'+p.id+'" '+(row.purchaseId===p.id?'selected':'')+'>'+esc(p.title)+' · '+esc(labels[p.vehicle])+'</option>').join('')+'</select></label><p class="muted">'+(attachment?'Der Anhang wird in der Camperwerkstatt gespeichert. Das Original bleibt in der Mail.':'Die Datei erhält die gewählte Ablage; der Inhalt bleibt erhalten.')+'</p><div class="actions"><button type="submit" class="primary">Ablegen</button><button type="button" data-close>Abbrechen</button></div>';restrictReceiptVehicle($('#edit-form'));if(!$('#editor').open)$('#editor').showModal();}

 function message(text,error=false){$('#message').textContent=text;$('#message').className=error?'error':'';const dialog=$('#editor');if(dialog?.open){let status=$('#editor-status');if(!status){status=document.createElement('p');status.id='editor-status';status.setAttribute('aria-live','polite');const form=$('#edit-form');form.insertBefore(status,form.querySelector(':scope > .actions'));}status.textContent=text;status.className='editor-status'+(error?' error':'');status.setAttribute('role',error?'alert':'status');}}

 async function api(url,opts={}){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),opts.timeout||(opts.raw?120000:45000));try{const res=await fetch('/camper/api/'+url,{...opts,signal:opts.signal||controller.signal,headers:{...(opts.body&&!opts.raw?{'Content-Type':'application/json'}:{}),...opts.headers},body:opts.body&&!opts.raw?JSON.stringify(opts.body):opts.body});const data=await res.json().catch(()=>({error:'Serverantwort konnte nicht gelesen werden.'}));if(!res.ok)throw Error(data.error||'Zugriff nicht möglich.');return data;}catch(e){if(e.name==='AbortError')throw Error('Der Server antwortet gerade nicht. Bitte zuerst prüfen, ob der Eintrag bereits gespeichert wurde, bevor du nochmals speicherst.');if(e.message==='Failed to fetch'||e.message==='fetch failed')throw Error('Verbindung unterbrochen. Bitte prüfen, ob der Eintrag bereits gespeichert wurde. Deine Eingaben bleiben hier erhalten.');throw e;}finally{clearTimeout(timer);}}

 const filtered=rows=>rows.filter(r=>vehicle==='all'||r.vehicle===vehicle||r.vehicle==='both');
 const share=r=>vehicle==='all'?r.amount:r.vehicle==='both'?r.amount/2:r.amount;
 const tags=r=>`<span class="pill vehicle-badge vehicle-${r.vehicle}">${labels[r.vehicle]}</span>${r.status?`<span class="pill">${labels[r.status]}</span>`:''}${r.person?`<span class="pill">${esc(r.person)}</span>`:''}${r.date?`<span class="pill">${esc(r.date)}${r.time?' · '+esc(r.time):''}</span>`:''}`;
 function rows(kind){return filtered(state[kind]||[]);}
 const budgetLabels={budget:'Budget',advance:'Vorauskassa',paid:'Bezahlt',open:'Offen'};
 function metrics(){
  const {totals}=camperFinance(state,bank,vehicle);
  return '<div class="metrics">'+Object.entries(budgetLabels).map(([key,title])=>
   `<button type="button" class="metric budget-detail" data-budget-detail="${key}" ${key!=='budget'&&!bank?'disabled':''}><span class="muted">${title}</span><strong>${key!=='budget'&&!bank?'–':money(totals[key]/100)}</strong></button>`).join('')+'</div>';
 }
 function budgetInfo(key){
  const {lines,totals}=camperFinance(state,bank,vehicle);
  $('#preview').innerHTML=`<h2>${esc(budgetLabels[key])}</h2><p>${esc(labels[vehicle])}</p>
   ${lines[key].length?`<table class="budget-lines"><tbody>${lines[key].map(r=>`<tr><td>${esc(r.label)}</td><td>${money(r.value/100)}</td></tr>`).join('')}</tbody>
   <tfoot><tr><th>Gesamt</th><td>${money(totals[key]/100)}</td></tr></tfoot></table>`:'<p>Keine Beträge erfasst.</p>'}`;
  $('#viewer').showModal();
 }
 function originalPanel(file){
  const url='/camper/api/files/'+encodeURIComponent(file.id),pdf=file.type==='application/pdf';
  return `<section class="payment-original" data-original="${esc(file.id)}" aria-label="Originalbeleg">
   <div class="original-header"><h3>Originalbeleg</h3><a href="${url}" target="_blank" rel="noopener">Separat öffnen ↗</a></div>
   <p class="original-name">${esc(file.name)}</p>
   <div class="original-controls"><span data-page-nav hidden><button type="button" data-page-step="-1" aria-label="Vorherige Belegseite">‹</button>
    <span data-page-count></span><button type="button" data-page-step="1" aria-label="Nächste Belegseite">›</button></span>
    <button type="button" data-original-zoom aria-pressed="false">Vergrößern</button></div>
   <div class="original-sheet"><img ${pdf?'hidden':'src="'+url+'"'} alt="Original · ${esc(file.name)}"></div>
   <p class="muted" data-original-status role="status">${pdf?'Beleg wird geladen …':''}</p></section>`;
 }
 async function loadOriginal(panel,file,page=1){
  if(!panel||file.type!=='application/pdf')return;
  const status=panel.querySelector('[data-original-status]'),nav=panel.querySelector('[data-page-nav]'),img=panel.querySelector('img');
  const buttons=[...nav.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);
  status.textContent='Beleg wird geladen …';
  try{
    const data=await api('files/'+encodeURIComponent(file.id)+'/payment-page/'+page);
    if(!panel.isConnected)return;
    img.src=data.image;img.hidden=false;
    panel.dataset.page=String(data.page);panel.dataset.pages=String(data.pages);
    nav.hidden=data.pages<=1;panel.querySelector('[data-page-count]').textContent=data.page+' / '+data.pages;
    panel.querySelector('.original-sheet').scrollTop=0;status.textContent='';
  }catch(error){status.textContent='Vorschau konnte nicht geladen werden. Über „Separat öffnen“ kannst du den Originalbeleg ansehen.';}
  finally{const current=Number(panel.dataset.page)||1;buttons[0].disabled=current<=1;buttons[1].disabled=current>=Number(panel.dataset.pages||1);}
 }
 document.addEventListener('click',e=>{
  const b=e.target.closest('[data-original-zoom],[data-page-step]');if(!b)return;
  const panel=b.closest('[data-original]');
  if(b.hasAttribute('data-original-zoom')){
    const large=panel.classList.toggle('original-enlarged');b.setAttribute('aria-pressed',String(large));b.textContent=large?'Einpassen':'Vergrößern';
  }else{
    const file=state.files.find(f=>f.id===panel.dataset.original);
    if(file)loadOriginal(panel,file,Number(panel.dataset.page)+Number(b.dataset.pageStep));
  }
 });
 function paymentEditor(file,suggestion,notice=''){
  const t={...suggestion,...Object.fromEntries(Object.entries(file.paymentTerms||{}).filter(([,value])=>value!==''&&value!=null))};
  if(!possibleAccountName(t.payee))t.payee=suggestion?.payee||'';
  editing={kind:'invoice-terms',row:file};
  $('#edit-form').innerHTML=`<div class="payment-review">${originalPanel(file)}<section class="payment-fields"><h2>Zahlungsdaten</h2>
   <label>Rechnungsbetrag laut Beleg (EUR)<input name="invoiceTotal" type="number" min="0.01" step="0.01" required value="${t.totalMinor?(t.totalMinor/100).toFixed(2):''}"></label>
   <label>Abweichender Zahlbetrag laut Beleg (EUR, optional)<input name="invoicePayable" type="number" min="0.01" step="0.01" value="${t.payableMinor?(t.payableMinor/100).toFixed(2):''}"></label>
   <label>Empfänger laut Rechnung<input name="payee" maxlength="70" value="${esc(t.payee||'')}"></label>
   <label>IBAN des Empfängers<input name="iban" autocomplete="off" value="${esc(t.iban||'')}"></label>
   <label>BIC der Empfängerbank<input name="bic" maxlength="11" value="${esc(t.bic||'')}"></label>
   <label>Zahlungsreferenz oder Rechnungsnummer<input name="reference" maxlength="140" value="${esc(t.reference||'')}"></label>
   <p id="editor-status" aria-live="polite"></p>
   <div class="actions"><button class="primary" type="submit">Speichern</button><button type="button" data-close>Schließen</button></div></section></div>`;
  if(!$('#editor').open)$('#editor').showModal();message(notice,!!notice);loadOriginal($('#edit-form [data-original]'),file);
 }
 async function openPaymentDetails(file){
  paymentEditor(file);
  const fields=$('#edit-form .payment-fields'),t=file.paymentTerms;
  if(t?.totalMinor&&possibleAccountName(t.payee)&&t.iban&&t.reference)return;
  const active=()=>fields.isConnected&&$('#editor').open&&!busy;
  message('Zahlungsdaten werden aus dem Original gelesen …');
  try{
    const result=await api('files/'+encodeURIComponent(file.id)+'/read-payment',{method:'POST',body:{previewOnly:true},timeout:115000});
    if(!active())return;
    const values=result.terms||{};
    for(const [name,value] of Object.entries({invoiceTotal:values.totalMinor&&values.totalMinor/100,invoicePayable:values.payableMinor&&values.payableMinor/100,payee:values.payee,iban:values.iban,bic:values.bic,reference:values.reference})){
      const input=fields.querySelector('[name="'+name+'"]');if(input&&!input.value&&value)input.value=value;
    }
    message((result.issues||[]).join(' '),!!result.issues?.length);
  }catch(error){if(active())message(error.message,true);}
 }
 async function scanInvoice(file){
  message('Zahlungsdaten werden aus dem Beleg gelesen …');
  let result;
  try{result=await api('files/'+encodeURIComponent(file.id)+'/read-payment',{method:'POST',body:{},timeout:115000});}
  catch(error){paymentEditor(file,null,error.message);return;}
  if(!result.ready){paymentEditor(file,result.terms,(result.issues||[]).join(' '));return;}
  state=result.state;render();
  const due=camperFinance(state,bank).invoiceDue.get(file.id);
  if(due?.ambiguous){message('Beleg gelesen. Bitte zuerst die zugehörige Zahlung im Kassenbuch klären.');return;}
  if(due?.due===0){message('Beleg gelesen. Bereits vollständig bezahlt.');return;}
  await showPaymentQr(file.id);message('');
 }
 async function showPaymentQr(id){
  const q=await api('files/'+encodeURIComponent(id)+'/payment-qr');
  const file=state.files.find(f=>f.id===id);
  $('#preview').innerHTML=`<div class="payment-review">${originalPanel(file)}<section class="payment-fields"><h2>SEPA-Zahlungs-QR</h2>
   <div class="camper-payment"><img width="280" height="280" alt="SEPA-Zahlungs-QR für den offenen Betrag" src="${esc(q.image)}">
   <dl><dt>Empfänger</dt><dd>${esc(q.payee)}</dd><dt>IBAN</dt><dd>${esc(q.iban)}</dd>
   <dt>Zu zahlen</dt><dd><strong>${money(q.due/100)}</strong></dd><dt>Zahlungsreferenz</dt><dd>${esc(q.reference)}</dd></dl></div>
   <p>Mit einer Banking-App scannen, die SEPA-Zahlungs-QRs unterstützt.</p>
   ${['application/pdf','image/jpeg'].includes(file.type)?`<p><a href="/camper/api/files/${encodeURIComponent(file.id)}?download=1">Original für Revolut herunterladen</a><br><small>In Revolut Business unter „Überweisungen“ → „Rechnungen bezahlen“ hochladen.</small></p>`:''}</section></div>`;
  $('#viewer').showModal();loadOriginal($('#preview [data-original]'),file);
 }
 function heading(title,action,button){return `<div class="heading"><h2>${title}</h2>${button?`<button class="primary" data-action="${action}">${button}</button>`:''}</div>`;}
 const item=(r,kind)=>`<div class="row"><div class="row-top"><strong>${esc(r.title)}</strong><div class="row-buttons"><button data-edit="${kind}" data-id="${r.id}">Bearbeiten</button>${kind==='tasks'?`<button data-copy="${r.id}">Kopieren & ändern</button>`:''}</div></div>${tags(r)}${['tasks','decisions'].includes(kind)?entryTypes(r,kind).map(t=>`<span class="pill">${typeLabels[t]}</span>`).join('')+wa(r,kind):''}${r.amount?`<p>${kind==='hours'?esc(r.amount)+' h':money(r.amount)}</p>`:''}${r.notes?`<p>${esc(r.notes)}</p>`:''}<small class="muted">${esc(r.by)}</small></div>`;
 const file=r=>`<article class="panel plan-card">${r.previewDisk||r.storage==='onedrive'?cloudPreview(r):['image/jpeg','image/png','image/webp'].includes(r.type)?`<button class="plan-thumb" data-view="${r.id}" aria-label="${esc(r.name)} ansehen"><img loading="lazy" src="/camper/api/files/${r.id}" alt="${esc(r.name)}"></button>`:r.type==='application/pdf'?`<div class="pdf-thumb"><iframe loading="lazy" tabindex="-1" title="Vorschau ${esc(r.name)}" src="/camper/api/files/${r.id}#toolbar=0&navpanes=0"></iframe><button data-view="${r.id}" aria-label="${esc(r.name)} ansehen">PDF öffnen</button></div>`:`<div class="file-placeholder">${r.name.toLowerCase().endsWith('.skp')?'◇ SketchUp · 3D':'📎 Anlage'}</div>`}<h3>${esc(r.name)}</h3>${tags(r)}${r.storage==='onedrive'?'<span class="pill">☁ OneDrive · '+(r.size/1024/1024).toFixed(1)+' MB</span>':''}<span class="pill">${categoryLabels[r.category]||'Pläne'}</span><p class="muted">${esc(r.versionLabel||'Planstand nicht bezeichnet')} · ${new Date(r.created).toLocaleDateString('de-AT')} · ${esc(r.by)}</p><div class="actions">${['image/jpeg','image/png','application/pdf'].includes(r.type)?`<button data-view="${r.id}">Ansehen</button>`:''}${r.modelUrl?`<a href="${esc(r.modelUrl)}" target="_blank" rel="noopener noreferrer">3D ansehen ↗</a>`:''}<a href="/camper/api/files/${r.id}?download=1">Original herunterladen</a><button data-organize-file="${r.id}">Verschieben / zuordnen</button><button data-preview-add="${r.id}">Vorschaubild hinzufügen</button></div>${r.name.toLowerCase().endsWith('.skp')&&!r.modelUrl?'<p class="muted">Für die 3D-Ansicht einen SketchUp-/Trimble-Link beim Upload hinterlegen.</p>':''}</article>`;



 async function embeddedPng(file){
 const signature=[137,80,78,71,13,10,26,10],block=4*1024*1024,cap=Math.min(file.size,64*1024*1024);
 for(let offset=0;offset<cap;offset+=block){const bytes=new Uint8Array(await file.slice(offset,Math.min(offset+block+8,file.size)).arrayBuffer());for(let i=0;i<bytes.length-8;i++){if(bytes[i]!==137||!signature.every((v,j)=>bytes[i+j]===v))continue;const start=offset+i,scan=new Uint8Array(await file.slice(start,Math.min(start+8*1024*1024,file.size)).arrayBuffer()),view=new DataView(scan.buffer);let p=8,valid=false;while(p+12<=scan.length){const len=view.getUint32(p),type=String.fromCharCode(...scan.subarray(p+4,p+8));if(len>8*1024*1024||p+12+len>scan.length)break;if(p===8){if(type!=='IHDR'||len!==13)break;const width=view.getUint32(p+8),height=view.getUint32(p+12);if(!width||!height||width*height>4000000)break;}if(type==='IDAT')valid=true;p+=12+len;if(type==='IEND'&&len===0&&valid)return new Blob([scan.subarray(0,p)],{type:'image/png'});}}}return null;
 }
 async function autoPreviewBlob(file){
 if(/\.skp$/i.test(file.name))return embeddedPng(file);
 if(!/\.(jpg|jpeg|png|webp|mp4|webm|mov)$/i.test(file.name))return null;
 const url=URL.createObjectURL(file);let image;
 try{if(/\.(mp4|webm|mov)$/i.test(file.name)){image=document.createElement('video');image.muted=true;image.preload='metadata';await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('Video-Vorschau dauert zu lange.')),12000);image.onloadeddata=()=>{clearTimeout(timer);resolve();};image.onerror=()=>{clearTimeout(timer);reject(Error('Video-Vorschau nicht verfügbar.'));};image.src=url;});}else{image=new Image();image.src=url;await image.decode();}
 const width=image.videoWidth||image.naturalWidth,height=image.videoHeight||image.naturalHeight;if(!width||!height)return null;const scale=Math.min(480/width,320/height,1),canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);return await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.8));
 }finally{if(image?.tagName==='VIDEO'){image.removeAttribute('src');image.load();}URL.revokeObjectURL(url);}
 }
 async function attachAutoPreview(file,record){try{if(!record)return;const preview=await autoPreviewBlob(file);if(preview)state=await api('files/'+record.id+'/preview',{method:'POST',raw:true,headers:{'Content-Type':'application/octet-stream'},body:preview});}catch{/* The original is already safely stored; OneDrive thumbnail remains the fallback. */}}

 function driveNotice(){return '<section class="panel drive-notice"><strong>Automatische Dateiablage</strong><p>Bis 10 MB in der Camperwerkstatt · über 10 MB in OneDrive unter Camperwerkstatt / Camper / Ablage. Link und Vorschau bleiben hier als Kachel.</p><p>'+esc(driveStatus?.connected?'OneDrive verbunden':driveStatus?.error||'OneDrive-Verbindung wird geprüft …')+'</p>'+(actor.admin?(driveStatus?.connected?'<button data-drive-prepare>'+(driveStatus.folderReady?'Projektordner prüfen':'Projektordner vorbereiten')+'</button><button data-drive-refresh>Verbindung prüfen</button>':'<button data-drive-connect>OneDrive verbinden / freigeben</button><div id="ms-login"></div>'):'')+'</section>';}
 async function loadDrive(){try{driveStatus=await api('onedrive/status');}catch(e){driveStatus={connected:false,error:e.message};}}
 function cloudPreview(r){return '<a class="plan-thumb cloud-thumb" target="_blank" rel="noopener noreferrer" href="/camper/api/files/'+r.id+'"><span>☁ OneDrive · '+esc(r.name.split('.').pop().toUpperCase())+'</span><img class="cloud-preview-image" loading="lazy" src="/camper/api/files/'+r.id+(r.previewDisk?'/preview':'/cloud-thumbnail')+'?v='+(r.version||1)+'" alt="Vorschau '+esc(r.name)+'"></a>';}
 async function uploadCloud(file,b){
 let pending=cloudUploads.get(file);
 if(!pending){const data=await api('onedrive/uploads',{method:'POST',body:{name:file.name,size:file.size,vehicle:b.vehicle,category:b.category,supplier:b.supplier||'',version:b.version,modelUrl:b.modelUrl,purchaseId:b.purchaseId||uploadPurchase}});pending={...data,offset:0};cloudUploads.set(file,pending);}
 if(pending.failed){try{state=await api('onedrive/uploads/'+pending.id+'/complete',{method:'POST',body:{itemId:pending.itemId}});await attachAutoPreview(file,state.files.find(f=>f.id===pending.id));cloudUploads.delete(file);return state;}catch{}const status=await fetch(pending.uploadUrl,{credentials:'omit'});if(status.status===404||status.status===410){cloudUploads.delete(file);throw Error('OneDrive-Upload abgelaufen. Bitte Speichern erneut wählen, um neu zu beginnen.');}if(!status.ok)throw Error('Uploadstatus nicht erreichbar. Bitte Speichern erneut wählen.');const data=await status.json();pending.offset=Number(data.nextExpectedRanges?.[0]?.split('-')[0]||0);pending.failed=false;}
 try{
 while(pending.offset<file.size){const start=pending.offset,end=Math.min(start+10*1024*1024,file.size);message('OneDrive: '+file.name+' · '+Math.floor(start/file.size*100)+' % – bitte dieses Fenster offen lassen.');
 const response=await fetch(pending.uploadUrl,{method:'PUT',credentials:'omit',headers:{'Content-Range':'bytes '+start+'-'+(end-1)+'/'+file.size,'Content-Type':'application/octet-stream'},body:file.slice(start,end)});
 if(!response.ok)throw Error(response.status===507?'OneDrive hat nicht genügend Speicher.':'OneDrive-Upload unterbrochen (HTTP '+response.status+'). Bitte Speichern erneut wählen.');
 const result=await response.json();if(response.status===200||response.status===201){pending.itemId=result.id;pending.offset=file.size;break;}const next=Number(result.nextExpectedRanges?.[0]?.split('-')[0]);if(!Number.isSafeInteger(next)||next<end||next>file.size)throw Error('OneDrive hat keinen gültigen Uploadfortschritt bestätigt.');pending.offset=next;
 }
 let uploadedState=await api('onedrive/uploads/'+pending.id+'/complete',{method:'POST',body:{itemId:pending.itemId}});state=uploadedState;await attachAutoPreview(file,state.files.find(f=>f.id===pending.id));cloudUploads.delete(file);return state;
 }catch(e){pending.failed=true;throw Error(e.message==='Failed to fetch'?'OneDrive-Verbindung unterbrochen. Bitte Speichern erneut wählen; der Upload kann fortgesetzt werden.':e.message);}
 }
 document.addEventListener('error',e=>{
  const image=e.target;
  if(image.classList?.contains('cloud-preview-image'))image.hidden=true;
  if(image.parentElement?.classList.contains('invoice-preview')){
   image.hidden=true;
   image.nextElementSibling.hidden=false;
  }
 },true);
 document.addEventListener('change',async e=>{if(e.target.id!=='preview-upload'||!e.target.files.length)return;const input=e.target,file=input.files[0];try{if(file.size>LOCAL_LIMIT)throw Error('Vorschaubild bitte kleiner als 10 MB wählen.');message('Vorschaubild wird gespeichert …');state=await api('files/'+input.dataset.fileId+'/preview',{method:'POST',raw:true,headers:{'Content-Type':'application/octet-stream'},body:file});render();message('Vorschaubild gespeichert.');}catch(err){message(err.message,true);}finally{input.value='';}});


 const bankMoney=(amount,currency)=>new Intl.NumberFormat('de-AT',{style:'currency',currency}).format(Number(amount));
 const payerNames={egon:'Egon',elio:'Elio',other:'Sonstiger Eingang',split:'Egon und Elio (aufteilen)'};
 const currencyDigits=currency=>new Intl.NumberFormat('de-AT',{style:'currency',currency}).resolvedOptions().maximumFractionDigits;

 function depositFields(row={}){
  const currency=row.currency||'EUR', step=1/10**currencyDigits(currency);
  const options=Object.entries({'':'Noch offen',...payerNames}).map(([id,label])=>
   `<option value="${id}" ${id===(row.payer||'')?'selected':''}>${label}</option>`).join('');
  return `<div data-deposit><label>Einzahler<select name="payer">${options}</select></label>
   <div class="deposit-shares" data-shares hidden>
    <label>Anteil Egon (${esc(currency)})<input name="egonShare" type="number" step="${step}" min="${step}" required disabled></label>
    <label>Anteil Elio (${esc(currency)})<output data-elio-amount></output></label>
   </div></div>`;
 }
 function bindDeposit(form,row={}){
  const block=form.querySelector('[data-deposit]');
  if(!block)return;
  const {payer,egonShare,amount,status}=form.elements;
  const currency=row.currency||'EUR',digits=currencyDigits(currency),unit=10**digits;
  let custom=row.payer==='split';
  if(custom)egonShare.value=(row.incomeEgonMinor/unit).toFixed(digits);
  function update(){
   block.hidden=!!status&&status.value!=='einzahlung';
   payer.disabled=block.hidden;
   const split=!block.hidden&&payer.value==='split';
   block.querySelector('[data-shares]').hidden=!split;
   egonShare.disabled=!split;
   if(!split)return;
   const total=Math.round((amount?amount.valueAsNumber:Number(row.amount))*unit);
   if(!custom)egonShare.value=total>0?(Math.round(total/2)/unit).toFixed(digits):'';
   egonShare.max=(Math.max(0,total-1)/unit||0).toFixed(digits);
   const rest=total-Math.round(egonShare.valueAsNumber*unit);
   block.querySelector('[data-elio-amount]').textContent=Number.isSafeInteger(rest)&&rest>=0?bankMoney(rest/unit,currency):'–';
  }
  egonShare.addEventListener('input',()=>{custom=true;update();});
  payer.addEventListener('change',update);
  status?.addEventListener('change',update);
  amount?.addEventListener('input',update);
  update();
 }
 function incomeLabel(row){
  if(row.payer!=='split')return payerNames[row.payer]||'Noch offen';
  const unit=10**currencyDigits(row.currency), total=Math.round(Number(row.amount)*unit);
  return 'Egon '+bankMoney(row.incomeEgonMinor/unit,row.currency)+' · Elio '+bankMoney((total-row.incomeEgonMinor)/unit,row.currency);
 }
 function incomePayload(data,currency){
  const incomeEgonMinor=data.payer==='split'?Math.round(Number(data.egonShare)*10**currencyDigits(currency)):null;
  return {payer:data.payer,incomeEgonMinor};
 }
 let bankMissingOnly=false;

 function contributionTable(transfers, currency){
  const totals=new Map();
  for(const row of transfers){
   const unit=10**currencyDigits(row.currency);
   const amount=Math.round(Number(row.amount)*unit);
   if(!Number.isSafeInteger(amount))continue;
   const pair=totals.get(row.currency)||{egon:0,elio:0,spentEgon:0,spentElio:0,unit};
   if(amount>0 && ['egon','elio'].includes(row.payer))pair[row.payer]+=amount;
   if(amount>0&&row.payer==='split'){
    pair.egon+=row.incomeEgonMinor;
    pair.elio+=amount-row.incomeEgonMinor;
   }
   if(amount<0){
    const egon=Math.round(-amount*(row.egonPercent??50)/100);
    pair.spentEgon+=egon;
    pair.spentElio+=-amount-egon;
   }
   totals.set(row.currency,pair);
  }
  if(!totals.size)return '';
  return [...totals].map(([code,pair])=>{
   const money=n=>esc(bankMoney(n/pair.unit,code));
   const line=(name,paid,spent)=>`<tr><th scope="row">${name}</th><td>${money(paid)}</td><td>${money(spent)}</td><td>${money(paid-spent)}</td></tr>`;
   const suffix=totals.size>1||code!==currency?' · '+esc(code):'';
   return `<section class="ledger-comparison"><h4>Egon und Elio${suffix}</h4>
    <table aria-label="Einzahlungen und Ausgabenanteile ${esc(code)}"><thead><tr><th>Camper</th><th>Eingezahlt</th><th>Ausgabenanteil</th><th>Rechnerischer Rest</th></tr></thead><tbody>
    ${line('Egon',pair.egon,pair.spentEgon)}${line('Elio',pair.elio,pair.spentElio)}</tbody></table>
    <p class="ledger-note">Differenz der Einzahlungen <strong>${money(Math.abs(pair.egon-pair.elio))}</strong></p></section>`;
  }).join('');
 }

 function ledgerTotals(movements,account){
  const totals=new Map();
  if(account)totals.set(account.currency,{incoming:0,outgoing:0,bankNet:0,manual:false});
  for(const row of movements){
   const unit=10**currencyDigits(row.currency),amount=Math.round(Number(row.amount)*unit);
   if(!Number.isSafeInteger(amount))continue;
   const sum=totals.get(row.currency)||{incoming:0,outgoing:0,bankNet:0,manual:false};
   if(amount>=0)sum.incoming+=amount;
   else sum.outgoing-=amount;
   if(row.manual)sum.manual=true;
   else sum.bankNet+=amount;
   totals.set(row.currency,sum);
  }
  return [...totals].map(([currency,sum])=>{
   const unit=10**currencyDigits(currency), money=n=>esc(bankMoney(n/unit,currency));
   let check='';
   if(account?.currency===currency){
    const gap=Math.round(Number(account.balance)*unit)-sum.bankNet;
    check=`<p class="ledger-balance-check">Revolut-Abgleich · ${sum.manual?'Banksaldo aus Buchungen '+money(sum.bankNet)+' · ':''}<strong>${gap===0?'Stimmt mit dem Kontostand überein':'Abweichung zum Kontostand '+money(gap)}</strong></p>`;
   }
   return `<section class="ledger-sums" aria-label="Kassenbuch gesamt"><h3>Kassenbuch gesamt${totals.size>1?' · '+esc(currency):''}</h3>
    <dl><div><dt>Summe Ein</dt><dd>${money(sum.incoming)}</dd></div><div><dt>Summe Aus</dt><dd>${money(sum.outgoing)}</dd></div>
    <div><dt>Differenz (Ein − Aus)</dt><dd>${money(sum.incoming-sum.outgoing)}</dd></div></dl>${check}</section>`;
  }).join('');
 }

 function bankCard(){
  const account=bank?.account, transfers=bank?.rows||[];
  const manual=state.costs.filter(row=>['einzahlung','bezahlt'].includes(row.status)).map(row=>({
   ...row,manual:true,egonPercent:row.vehicle==='egon'?100:row.vehicle==='elio'?0:50,date:row.date||String(row.created||'').slice(0,10),label:row.title,currency:'EUR',amount:row.status==='einzahlung'?row.amount:-row.amount
  }));
  const movements=[...transfers,...manual];
  const open=movements.filter(row=>Number(row.amount)>0&&!row.payer).length;
  const rows=movements.filter(row=>!row.manual||vehicle==='all'||row.vehicle==='both'||row.vehicle===vehicle).sort((a,b)=>b.date.localeCompare(a.date)||a.id.localeCompare(b.id));
  const docs=new Map(state.files.map(file=>[file.id,file]));
  function docLink(id,label){
   const file=docs.get(id);
   return file?`<a href="/camper/api/files/${encodeURIComponent(id)}" target="_blank" rel="noopener" title="${esc(file.name)}">${label}</a>`:'';
  }
  function missingInvoice(row){
   const parts=paymentInvoiceParts(row);
   return !parts.length||!balancedInvoiceSplit(row)||parts.some(part=>docs.get(part.fileId)?.category!=='rechnung');
  }
  const body=rows.map(row=>{
   const amount=Number(row.amount), percent=row.egonPercent??50;
   const assignment=amount>0?incomeLabel(row):row.manual?(labels[row.vehicle]||'Manuell'):`Egon ${percent} % · Elio ${100-percent} %`;
   const invoices=paymentInvoiceParts(row).map(part=>docLink(part.fileId,row.invoiceAllocations?.length?
    esc(docs.get(part.fileId)?.name||'Rechnung')+' ('+esc(bankMoney(part.amountMinor/100,'EUR'))+')':'Rechnung'));
   const files=[docLink(row.prepaymentId,'Vorkasse'),...invoices].filter(Boolean);
   if(!balancedInvoiceSplit(row))files.push('<strong>Aufteilung prüfen</strong>');
   const missing=missingInvoice(row);
   const origin=row.manual?'manual':'bank', id=esc(row.id);
   return `<tr data-ledger-row ${missing?'data-missing-invoice':''} ${bankMissingOnly&&!missing?'hidden':''}>
    <td class="ledger-date">${esc(row.date.split('-').reverse().join('.'))}</td>
    <td class="ledger-label">${esc(row.displayLabel||row.label)}${row.manual?'<span class="ledger-origin">Manuell</span>':''}</td>
    <td class="ledger-money ledger-in">${amount>0?esc(bankMoney(amount,row.currency)):''}</td>
    <td class="ledger-money">${amount<0?esc(bankMoney(-amount,row.currency)):''}</td>
    <td class="ledger-assignment${amount>0&&!row.payer?' ledger-pending':''}">${esc(assignment)}</td>
    <td class="ledger-docs">${files.join('<span aria-hidden="true"> · </span>')||'<span class="ledger-dash" aria-label="Kein Beleg">–</span>'}</td>
    <td><div class="ledger-row-actions"><button type="button" data-ledger-edit="${id}" data-origin="${origin}">Bearbeiten</button>
    <button type="button" data-ledger-delete="${id}" data-origin="${origin}">Löschen</button></div></td></tr>`;
  }).join('');
  const count=rows.length===1?'1 Buchung':rows.length+' Buchungen';
  return `<article class="panel bank-card ledger"><div class="heading ledger-heading"><h2>Kassenbuch</h2>
   <div class="ledger-tools"><button data-bank-refresh>Aktualisieren</button><button class="primary" data-action="cash-entry">+ Buchung</button></div></div>
   <div class="ledger-overview"><section class="ledger-account"><h3>Revolut Business · MAN TGE</h3>
   ${account?`<strong class="ledger-balance">${esc(bankMoney(account.balance,account.currency))}</strong><p>Kontostand vom ${esc(new Date(bank.fetchedAt).toLocaleString('de-AT',{dateStyle:'short',timeStyle:'short'}))}</p>`:'<p>In Brain auf „MAN-TGE-Konto an Camper senden“ klicken.</p>'}
   ${open?`<p class="ledger-notice">${open===1?'1 Eingang ohne Zuordnung':open+' Eingänge ohne Zuordnung'}</p>`:''}</section>
   ${contributionTable(movements,account?.currency||'EUR')}</div>
   ${ledgerTotals(movements,account)}
   ${bankError?`<p role="alert">${esc(bankError)}</p>`:''}
   <div class="ledger-toolbar"><h3>${count}</h3><label class="ledger-filter"><input id="man-beleg-filter" type="checkbox" ${bankMissingOnly?'checked':''}>Nur Buchungen ohne Rechnung</label></div>
   ${rows.length?`<div class="ledger-scroll" role="region" aria-label="Buchungsliste" tabindex="0"><table class="ledger-table"><thead><tr>
    <th>Datum</th><th>Bezeichnung</th><th class="ledger-money">Ein</th><th class="ledger-money">Aus</th><th>Zuordnung</th><th>Belege</th><th>Aktionen</th>
    </tr></thead><tbody>${body}</tbody></table></div>`:''}
   <p class="ledger-empty" ${rows.length&&(!bankMissingOnly||rows.some(missingInvoice))?'hidden':''}>${rows.length?'Alle Buchungen haben eine Rechnung.':'Keine Buchungen erfasst.'}</p></article>`;
 }
 document.addEventListener('change',event=>{
  if(event.target.id!=='man-beleg-filter')return;
  bankMissingOnly=event.target.checked;
  const ledger=event.target.closest('.ledger'), rows=ledger.querySelectorAll('[data-ledger-row]');
  for(const row of rows)row.hidden=bankMissingOnly&&!row.hasAttribute('data-missing-invoice');
  ledger.querySelector('.ledger-empty').hidden=[...rows].some(row=>!row.hidden);
 });
 function bindInvoiceSplit(form,row,isBank=false){
  const select=form.elements.fileId, single=select.closest('label');
  const status=form.elements.status, amount=form.elements.amount, currency=isBank?row.currency:'EUR';
  const eligible=()=>currency==='EUR'&&(isBank?Number(row.amount)<0:status.value==='bezahlt');
  const debit=()=>isBank?-Number(row.amount):amount.valueAsNumber;
  if(isBank&&!eligible()&&!row.invoiceAllocations?.length)return;
  const block=document.createElement('div');
  single.after(block);
  const original=row.invoiceAllocations||[];
  let parts=original.map(part=>({...part})),split=parts.length>0;
  const invoices=state.files.filter(f=>f.category==='rechnung');
  const totals=camperFinance(isBank?state:{...state,costs:state.costs.filter(c=>c.id!==row.id)},
   isBank?{rows:(bank?.rows||[]).filter(r=>r.id!==row.id)}:bank).invoiceDue;
  const money=cents=>bankMoney(cents/100,'EUR');
  function fillAmount(index){
   const part=parts[index],due=totals.get(part.fileId);
   if(part.amountMinor||!part.fileId)return;
   const remainder=Math.round(debit()*100)-parts.reduce((sum,p)=>sum+(p.amountMinor||0),0);
   if(remainder>0&&due&&!due.ambiguous&&due.due>0)part.amountMinor=Math.min(remainder,due.due);
   else if(remainder>0&&parts.every((p,i)=>i===index||p.amountMinor>0))part.amountMinor=remainder;
  }
  function balance(){
   if(!split)return;
   const total=Math.round(debit()*100),assigned=parts.reduce((sum,p)=>sum+(p.amountMinor||0),0),rest=total-assigned;
   block.querySelector('output').textContent=eligible()&&Number.isSafeInteger(total)?
    'Zugeordnet '+money(assigned)+' von '+money(total)+' · '+(rest>=0?'Noch aufzuteilen '+money(rest):'Zu viel zugeordnet '+money(-rest)):
    'Für diese Aufteilung ist ein Ausgang in Euro erforderlich.';
  }
  function renderSplit(){
   single.hidden=split;select.disabled=split;
   block.hidden=!eligible()&&!split;
   if(!split){
    block.innerHTML='<button type="button" data-add-invoice>Weitere Rechnung hinzufügen</button>';
    return;
   }
   block.innerHTML='<fieldset class="payment-invoices"><legend>Rechnungen dieser Zahlung</legend>'+
    parts.map((part,index)=>`<div class="payment-invoice" data-part="${index}">
     <label>Rechnung ${index+1}<select data-invoice required><option value="">Rechnung wählen</option>${invoices.map(f=>`<option value="${esc(f.id)}" ${f.id===part.fileId?'selected':''}>${esc(f.name)}</option>`).join('')}</select></label>
     <label>Teilbetrag (€)<input data-part-amount type="number" min="0.01" step="0.01" required value="${part.amountMinor>0?(part.amountMinor/100).toFixed(2):''}"></label>
     ${parts.length>2?'<button type="button" data-remove-part aria-label="Rechnung '+(index+1)+' entfernen">Entfernen</button>':''}</div>`).join('')+
    '<output aria-live="polite"></output><div class="actions"><button type="button" data-add-invoice>Weitere Rechnung hinzufügen</button><button type="button" data-single-invoice>Zur Einzelrechnung</button></div></fieldset>';
   balance();
  }
  block.addEventListener('click',event=>{
   const button=event.target.closest('button');if(!button)return;
   if(button.hasAttribute('data-add-invoice')){
    if(!split){split=true;parts=[{fileId:select.value,amountMinor:0}];}
    parts.push({fileId:'',amountMinor:0});if(parts.length===2)fillAmount(0);
   }else if(button.hasAttribute('data-single-invoice')){
    select.value=parts.find(p=>p.fileId)?.fileId||'';split=false;parts=[];
   }else if(button.hasAttribute('data-remove-part'))parts.splice(Number(button.closest('[data-part]').dataset.part),1);
   else return;
   renderSplit();
  });
  block.addEventListener('change',event=>{
   if(!event.target.matches('[data-invoice]'))return;
   const line=event.target.closest('[data-part]'),idx=Number(line.dataset.part);
   parts[idx].fileId=event.target.value;fillAmount(idx);
   if(parts[idx].amountMinor)line.querySelector('input').value=(parts[idx].amountMinor/100).toFixed(2);
   balance();
  });
  block.addEventListener('input',event=>{
   if(!event.target.matches('[data-part-amount]'))return;
   parts[Number(event.target.closest('[data-part]').dataset.part)].amountMinor=Math.round(event.target.valueAsNumber*100)||0;balance();
  });
  status?.addEventListener('change',renderSplit);amount?.addEventListener('input',balance);
  editing.invoiceSplit=()=>split?{fileId:'',invoiceAllocations:validateInvoiceSplit(parts,eligible()?debit():0,currency,invoices)}:
   original.length?{invoiceAllocations:[]}: {};
  renderSplit();
 }
 function openBankEditor(row){
  editing={kind:'bank-row',row};
  const inbound=Number(row.amount)>0;
  const opt=(id,name,current)=>`<option value="${esc(id)}" ${id===current?'selected':''}>${esc(name)}</option>`;
  const fileField=(key,label,files)=>{
   const current=row[key]||'';
   const options=files.map(f=>opt(f.id,f.name,current));
   if(current&&!files.some(f=>f.id===current))options.push(opt(current,'Bisheriger Beleg (nicht verfügbar)',current));
   return `<label>${label}<select name="${key}">${opt('','Kein Beleg',current)}${options.join('')}</select></label>`;
  };
  $('#edit-form').innerHTML=`<h2>Buchung bearbeiten</h2><label>Bezeichnung<input name="displayLabel" maxlength="400" value="${esc(row.displayLabel||row.label)}"></label>
   <p class="muted">Original von Revolut · ${esc(row.label)}</p>
   <p class="muted">${esc(row.date.split('-').reverse().join('.'))} · ${inbound?'Eingang':'Ausgang'} ${esc(bankMoney(Math.abs(row.amount),row.currency))}</p>
   ${inbound?depositFields(row):
   `<label>Ausgabenanteil Egon (%)<input name="egonPercent" type="number" min="0" max="100" step="1" required value="${esc(row.egonPercent??50)}"></label>
    <p class="muted" data-elio-share>Elio: ${100-(row.egonPercent??50)} %</p>`}
   ${fileField('prepaymentId','Vorkasse / Zahlungsnachweis',state.files)}
   ${fileField('fileId','Rechnung',state.files.filter(f=>f.category==='rechnung'))}
   <div class="actions"><button class="primary" type="submit">Speichern</button><button type="button" data-close>Abbrechen</button></div>`;
  if(inbound)bindDeposit($('#edit-form'),row);
  bindInvoiceSplit($('#edit-form'),row,true);
  $('#editor').showModal();message('');
 }
 document.addEventListener('input',event=>{
  if(event.target.name==='egonPercent' && editing?.kind==='bank-row'){
   $('[data-elio-share]').textContent=event.target.validity.valid?'Elio: '+(100-event.target.valueAsNumber)+' %':'';
  }
 });
 async function deleteLedgerRow(row,manual){
  const text='„'+(manual?row.title:row.displayLabel||row.label)+'“ vom '+(row.date||String(row.created||'').slice(0,10)).split('-').reverse().join('.')+' aus dem Kassenbuch löschen?';
  if(!confirm(text+(manual?'':'\n\nDie Bewegung bleibt bei Revolut. Beim erneuten Übertragen bleibt diese Zeile in Camper gelöscht.')))return;
  if(manual)state=await api('items/costs/'+encodeURIComponent(row.id),{method:'DELETE',body:{version:row.version}});
  else bank=await api('man-tge/rows/'+encodeURIComponent(row.id),{method:'DELETE',body:{previous:row}});
  render();message('Buchung aus dem Kassenbuch gelöscht.');
 }
 async function loadBank(){if(bankLoading)return;bankLoading=true;bankError='';try{bank=await api('bank-balance');}catch(e){bankError=e.message;if(bank)bank.stale=true;}finally{bankLoading=false;}}
 function decisionCell(r,who,key,type='text'){const field=key+who,value=r[field]??(key==='person'?r.person:key==='due'?r.date:key==='decisionStatus'?(r['answer'+who]?'entschieden':'offen'):'')??'';const attrs=' data-decision="'+r.id+'" data-kind="'+r._kind+'" data-field="'+field+'" aria-label="'+esc(key+' '+who)+'"';return type==='select'?'<select'+attrs+'>'+['offen','entschieden','vertagt'].map(v=>'<option value="'+v+'" '+(v===value?'selected':'')+'>'+v+'</option>').join('')+'</select>':type==='textarea'?'<textarea'+attrs+'>'+esc(value)+'</textarea>':'<input type="'+type+'"'+attrs+' value="'+esc(value)+'">';}

 function decisionRecord(r,who){let at=r['answeredAt'+who]||'',by=r['answeredBy'+who]||'';if(!at&&r['answer'+who]){const history=r.history||[];for(let i=history.length-1;i>=0;i--){const after=history[i+1]?.before||r;if(String(history[i].before['answer'+who]||'')!==String(after['answer'+who]||'')){at=history[i].at;by=history[i].by;break;}}}return at?'Erfasst von '+esc(by||'Unbekannt')+' · '+esc(new Date(at).toLocaleString('de-AT')):r['answer'+who]?'Erfassungszeit bisher nicht gespeichert':'Noch keine Entscheidung';}


 function decisionChoice(r,w){const value=r['choice'+w]||'',old=!!r['answer'+w]&&!value;return '<select data-decision="'+r.id+'" data-kind="'+r._kind+'" data-field="choice'+w+'" aria-label="Entscheidung '+w+'"><option value="">'+(old?'Bisherige Antwort':'Offen')+'</option><option value="ja" '+(value==='ja'?'selected':'')+'>Ja</option><option value="nein" '+(value==='nein'?'selected':'')+'>Nein</option></select>';}
 function decisionTable(){const list=filtered(entries()).filter(r=>entryTypes(r,r._kind).includes('decision'));let count=0;const body=list.flatMap(r=>(r.vehicle==='both'?['Egon','Elio']:[r.vehicle==='egon'?'Egon':'Elio']).filter(w=>vehicle==='all'||w.toLowerCase()===vehicle).filter(w=>decisionFilter==='alle'||(!r['choice'+w]&&!String(r['answer'+w]||'').trim())).map(w=>{count++;return '<tr><td><input type="date" data-decision="'+r.id+'" data-kind="'+r._kind+'" data-field="askedDate" value="'+esc(r.askedDate||r.created?.slice(0,10)||'')+'"></td><td><span class="pill vehicle-badge vehicle-'+w.toLowerCase()+'">'+w+'</span></td><td><textarea data-decision="'+r.id+'" data-kind="'+r._kind+'" data-field="title">'+esc(r.title)+'</textarea></td><td>'+decisionCell(r,w,'person')+'</td><td>'+decisionCell(r,w,'due','date')+'</td><td>'+decisionChoice(r,w)+'</td><td>'+decisionCell(r,w,'answer','textarea')+'<small class="decision-record">'+decisionRecord(r,w)+'</small></td><td>'+decisionCell(r,w,'decided','date')+(!r['decided'+w]&&r['answer'+w]?'<small>Entscheidungsdatum fehlt</small>':'')+'</td><td><button data-edit="'+r._kind+'" data-id="'+r.id+'">Öffnen</button>'+wa(r,r._kind)+'<button data-history="'+r.id+'" data-kind="'+r._kind+'">Verlauf</button></td></tr>';})).join('');return '<label>Ansicht<select id="decision-filter"><option value="offen" '+(decisionFilter==='offen'?'selected':'')+'>Offene Entscheidungen</option><option value="alle" '+(decisionFilter==='alle'?'selected':'')+'>Alle Entscheidungen</option></select></label><p class="hint">Eine Zeile pro Entscheidung und Camper · Offen / Ja / Nein direkt auswählen. Datum und Bearbeiter werden beim Antworten erfasst.</p><div class="decision-scroll"><table class="decision-table"><thead><tr>'+['Frage vom','Camper','Frage / Entscheidung','Wer entscheidet?','Frist','Offen / Ja / Nein','Details / Ergebnis','Entschieden am','Verknüpfung'].map(t=>'<th scope="col">'+t+'</th>').join('')+'</tr></thead><tbody>'+body+'</tbody></table></div>'+(!count?'<p>Keine offenen Entscheidungen in dieser Ansicht.</p>':'');}

 function showHistory(id,kind){const r=state[kind].find(r=>r.id===id);$('#preview').innerHTML='<h2>Änderungsverlauf · '+esc(r.title)+'</h2>'+((r.history||[]).slice().reverse().map(h=>'<article class="row"><strong>'+esc(h.by)+' · '+esc(new Date(h.at).toLocaleString('de-AT'))+'</strong><p>Frage vom '+esc(h.before.askedDate||h.before.created?.slice(0,10)||'')+' · Vorher: '+esc(h.before.title)+'</p>'+['Egon','Elio'].map(w=>'<p>'+w+': '+esc(h.before['answer'+w]||'Noch keine Antwort')+' · '+esc(h.before['person'+w]||h.before.person||'')+' · Frist '+esc(h.before['due'+w]||h.before.date||'')+' · '+esc(h.before['decisionStatus'+w]||'offen')+' · entschieden '+esc(h.before['decided'+w]||'')+'</p>').join('')+'</article>').join('')||'<p>Noch keine Änderungen.</p>');$('#viewer').showModal();}
 let decisionQueue=Promise.resolve();
 document.addEventListener('change',e=>{const el=e.target;if(!el.dataset.decision)return;const value=el.value,id=el.dataset.decision,kind=el.dataset.kind,key=el.dataset.field;el.disabled=true;decisionQueue=decisionQueue.catch(()=>{}).then(async()=>{const row=state[kind].find(r=>r.id===id);const {history,...current}=row;const body={...current,[key]:value};if(key.startsWith('choice')){const who=key.slice(6);if(!value){body['answer'+who]='';body['decided'+who]='';body['decisionStatus'+who]='offen';}}if(key.startsWith('answer')&&value.trim()){const who=key.slice(6);body['decisionStatus'+who]='entschieden';body['decided'+who]=body['decided'+who]||localDate();}try{state=await api('items/'+kind+'/'+id,{method:'PATCH',body});const saved=state[kind].find(r=>r.id===id);document.querySelectorAll('[data-decision]').forEach(input=>{if(input.dataset.decision===id&&input!==document.activeElement){const f=input.dataset.field;if(saved[f]!==undefined)input.value=saved[f];}});message('Entscheidung gespeichert.');el.classList.add('saved');if(key.startsWith('choice'))render();}catch(err){message(err.message,true);el.value=row[key]||'';if(err.message.includes('inzwischen'))await load();}finally{el.disabled=false;}});});

 function render(){const main=$('#main');$('#nav').innerHTML=['Start','Aufgaben','Pläne & Dateien','Budget & Einkauf','Stunden','Mails','Entscheidungen','Termine','Ideen & Inspiration',...(actor.admin?['Zugänge']:[])].map(n=>`<button aria-current="${page===n}" data-page="${n}">${n}</button>`).join('');
 if(page==='Start'){main.innerHTML=heading('Euer gemeinsamer Ausbau') +`<div class="grid">${['egon','elio'].filter(v=>vehicle==='all'||vehicle===v).map(v=>`<article class="panel"><h3>${labels[v]}</h3><p>${state.tasks.filter(r=>r.vehicle===v||r.vehicle==='both').filter(r=>r.status!=='erledigt').length} offene Aufgaben</p><button data-vehicle="${v}">Fahrzeug öffnen</button></article>`).join('')}<article class="panel full"><h3>${labels[vehicle]} · Budget</h3>${metrics()}</article><article class="panel"><h3>Als Nächstes</h3>${rows('tasks').filter(r=>r.status!=='erledigt').sort((a,b)=>(a.date||'z').localeCompare(b.date||'z')).slice(0,4).map(r=>item(r,'tasks')).join('')||'<p class="muted">Noch keine Aufgaben. Beginnt mit eurer Arbeitsliste.</p>'}</article><article class="panel"><h3>Neue Pläne & Unterlagen</h3>${rows('files').slice(-4).reverse().map(r=>`<div class="row">${esc(r.name)}<br><span class="muted">${esc(r.by)} · ${esc(r.versionLabel)}</span></div>`).join('')||'<p class="muted">Noch keine Dateien hochgeladen.</p>'}</article></div>`;}
 else if(page==='Aufgaben'){main.innerHTML=heading('Aufgaben','tasks','+ Aufgabe')+`<div class="board">${['offen','in-arbeit','freigabe','erledigt'].map(status=>`<section class="lane"><h3>${labels[status]}</h3>${filtered(entries()).filter(r=>r.status===status).map(r=>`<article class="task"><strong>${esc(r.title)}</strong><div>${tags(r)}</div><div class="row-buttons"><button data-edit="${r._kind||'tasks'}" data-id="${r.id}">Öffnen</button><button data-copy="${r.id}" data-kind="${r._kind||'tasks'}">Kopieren & ändern</button>${wa(r,r._kind||'tasks')}</div></article>`).join('')||'<p class="muted">Keine Aufgaben</p>'}</section>`).join('')}</div>`;}
 else if(page==='Pläne & Dateien'){main.innerHTML=heading('Pläne & Dateien','upload','+ Datei / Planstand')+driveNotice()+'<div id="plan-drop" class="drop-zone" tabindex="0" role="button" aria-label="Pläne hochladen">Anlagen hier hineinziehen – Pläne, Angebote oder Rechnungen<br><button data-action="upload">Dateien auswählen</button></div><p class="hint">JPEG, PNG und PDF direkt ansehen. SketchUp: Originaldatei plus Link zur 3D-Ansicht. Neue Planstände separat hochladen, damit ältere erhalten bleiben.</p><div class="file-grid">'+'<label>Ablage<select id="file-category">'+optionsForCategories()+'</select></label>'+rows('files').filter(r=>r.category!=='mail'&&r.category!=='idee'&&(fileCategory==='all'||(r.category||'plan')===fileCategory)).slice().reverse().map(file).join('')+'</div>';}
 else if(page==='Budget & Einkauf'){const s=camperFinance(state,bank,vehicle);main.innerHTML=heading('Budget & Einkauf','purchases','+ Anfrage / Einkauf')+bankCard()+`<article class="panel">${metrics()}<p class="muted">Offen = Budget − Vorauskassa − Bezahlt &nbsp;·&nbsp; Eingezahlt: ${!bank?'–':money(s.totals.deposits/100)}</p><button data-action="budget">Budgets festlegen</button></article><div class="actions"><button data-action="costs">+ Sonstiger Betrag / Einzahlung</button></div><p class="hint">Anfrage → Angebot → Auftrag / Bestellung → Rechnung · Ein Vorgang zählt einmal im Budget.</p>${invoiceCollection()}<div class="file-grid">${rows('purchases').slice().reverse().map(purchaseCard).join('')}</div><article class="panel" style="margin-top:18px">${rows('costs').filter(r=>!['einzahlung','bezahlt'].includes(r.status)).slice().reverse().map(r=>item(r,'costs')).join('')||'<p>Keine geplanten oder bestellten Kosten.</p>'}</article><p class="muted">Kontostand und Einkaufsbudget werden getrennt angezeigt. Der TGE-Saldo bleibt im Firmen-Gesamtsaldo enthalten.</p>`;}
 else if(page==='Stunden'){const total=rows('hours').reduce((n,r)=>n+share(r),0);main.innerHTML=heading('Stunden & Aufwand','hours','+ Stunden')+`<p>Gesamt: <strong>${total.toLocaleString('de-AT')} h</strong> · Gemeinsame Stunden werden je Fahrzeug hälftig gerechnet.</p><article class="panel">${rows('hours').slice().reverse().map(r=>item(r,'hours')).join('')||'<p>Noch keine Stunden erfasst.</p>'}</article>`;}
 else if(page==='Mails'){main.innerHTML=heading('Projektmails · man@krista.at')+`<div id="plan-drop" class="drop-zone" tabindex="0" role="button" aria-label="Anlagen hochladen">Anlagen vom PC hier hineinziehen<br><button data-action="upload">Dateien auswählen / ablegen</button></div><section class="panel"><div class="heading"><h3>Gemeinsames Postfach</h3><div class="actions"><button data-compose>Neue Mail</button><button data-mail-refresh>Neu laden</button></div></div><p class="muted">Microsoft 365 · 50 neueste Mails je Ordner · gemeinsames Postfach für beide Camper</p><div class="actions"><button data-mail-folder="inbox">Posteingang</button><button data-mail-folder="sentitems">Gesendet</button>${actor.admin?'<button data-ms-connect>Verbinden / Senderecht</button>':''}</div><div id="ms-login"></div><div id="mailbox-panel"></div></section><details style="margin-top:20px"><summary>Eigene Mailnotizen & hochgeladene EML</summary><div class="actions"><button data-action="mails">+ Mailnotiz</button><button data-action="upload-mail">+ EML hochladen</button></div><article class="panel" style="margin-top:18px">${rows('mails').slice().reverse().map(r=>item(r,'mails')).join('')||'<p>Noch keine Mailnotizen.</p>'}</article><div class="file-grid" style="margin-top:18px">${rows('files').filter(r=>r.category==='mail').map(file).join('')}</div></details>`;renderMailbox();}

 else if(page==='Entscheidungen'){main.innerHTML=heading('Entscheidungsprotokoll','decisions','+ Frage / Entscheidung')+decisionTable();}
 else if(page==='Termine'){const type=page==='Termine'?'appointment':'decision';main.innerHTML=heading(page,type==='decision'?'decisions':'appointment','+ '+(type==='decision'?'Entscheidung':'Termin'))+'<article class="panel">'+filtered(entries()).filter(r=>entryTypes(r,r._kind).includes(type)).sort((a,b)=>(a.date||'z').localeCompare(b.date||'z')).map(r=>item(r,r._kind)).join('')+'</article>';}
 else if(page==='Ideen & Inspiration')main.innerHTML=heading('Ideen & Inspiration','ideas','+ Idee / Link')+driveNotice()+'<div id="idea-drop" class="drop-zone" tabindex="0" role="button" aria-label="Ideen hinzufügen">Bilder und Videos hier hineinziehen – auch Instagram- und Webseiten-Links<br><button data-action="upload-idea">Dateien auswählen</button></div><p>Ein Upload wird als eigene Ideen-Kachel gespeichert. Links öffnen das Original.</p><div class="file-grid">'+rows('ideas').slice().reverse().map(ideaCard).join('')+'</div>';
 else if(page==='Zugänge')main.innerHTML=heading('Camper-Zugänge','user','+ Benutzer anlegen')+`<article class="panel"><p>Diese Benutzer erhalten ausschließlich Zugang zur Camperwerkstatt.</p>${users.map(u=>`<div class="row row-top"><span><strong>${esc(u.name)}</strong><br>${esc(u.login)} · ${u.disabled?'Gesperrt':'Aktiv'}</span><button data-user="${u.id}" data-disabled="${u.disabled?'false':'true'}">${u.disabled?'Aktivieren':'Sperren'}</button></div>`).join('')||'<p class="muted">Noch keine Camper-Benutzer angelegt.</p>'}</article>`;
 }
 function renderMailbox(){const panel=$('#mailbox-panel');if(!panel)return;panel.innerHTML=mailboxLoading?'<p>Postfach wird abgerufen …</p>':mailboxError?`<p class="hint">${esc(mailboxError)}</p>${actor.admin?'<p><a href="/kristine#planning">Microsoft-Verbindung in KRISTINE öffnen</a></p>':''}`:`${mailboxTime?`<p class="muted">Abgerufen: ${esc(mailboxTime)}</p>`:''}${mailboxMessages.map(m=>`<div class="row"><div class="row-top"><div><strong>${esc(m.subject)}</strong><p>${esc(m.from.name||m.from.email)} · ${m.receivedAt?esc(new Date(m.receivedAt).toLocaleString('de-AT')):''}</p><p class="muted">${esc(m.preview.slice(0,180))}</p>${m.hasAttachments?'<span class="pill">Mit Anhängen</span>':''}</div><button data-cloudmail="${esc(m.id)}">Öffnen</button></div></div>`).join('')||'<p>Keine Mails im Posteingang.</p>'}`;}
 async function loadMailbox(){if(mailboxLoading)return;mailboxLoading=true;mailboxError='';renderMailbox();try{const result=await api('mailbox/messages?folder='+mailFolder);mailboxMessages=result.messages;mailboxTime=new Date().toLocaleString('de-AT');}catch(e){mailboxError=e.message;}finally{mailboxLoading=false;renderMailbox();}}
 async function openCloudMail(id){message('Mail wird geöffnet …');const m=await api('mailbox/messages/'+encodeURIComponent(id));cloudDetail=m;$('#preview').innerHTML=`<h2>${esc(m.subject)}</h2><div class="actions"><button data-reply>Antworten</button><button type="button" data-mail-receipt>Als Beleg ablegen</button><a target="_blank" rel="noopener" href="/camper/api/mailbox/messages/${encodeURIComponent(m.id)}/receipt.pdf">Mail als PDF öffnen</a></div><p><strong>Von:</strong> ${esc(m.from.name)} &lt;${esc(m.from.email)}&gt;</p><p><strong>An:</strong> ${esc(m.to.map(p=>p.email).join(', '))}</p>${m.cc.length?`<p><strong>CC:</strong> ${esc(m.cc.map(p=>p.email).join(', '))}</p>`:''}<p class="mail-body">${esc(m.body)}</p>${m.attachments.length?'<h3>Anhänge</h3>':''}${m.attachments.map((a,index)=>`<article class="row"><strong>${esc(a.name)}</strong> · ${Math.ceil(a.size/1024)} KB<div class="actions"><a target="_blank" rel="noopener noreferrer" href="${attachmentUrl(m.id,a.id)}">Öffnen / herunterladen ↗</a><button data-preview-attachment="${index}">Vorschau</button><button data-import-attachment="${index}">Ablegen in …</button></div></article>`).join('')}`;$('#viewer').showModal();message('');}
 async function connectMicrosoft(forDrive=false){const r=await fetch('/kristine/api/outlook/login/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({camperMailSend:true,camperDrive:forDrive})});const d=await r.json();if(!r.ok)throw Error(d.error||'Microsoft-Verbindung konnte nicht gestartet werden.');const panel=$('#ms-login');if(!panel)return;panel.innerHTML=`<div class="hint"><p>Mit <strong>alexander.krista@krista.at</strong> anmelden und die Microsoft-Freigabe bestätigen.</p><p>Code: <strong>${esc(d.userCode)}</strong></p><a href="https://microsoft.com/devicelogin" target="_blank" rel="noopener noreferrer">Microsoft-Anmeldung öffnen ↗</a><p>${forDrive?'Für die Dateiablage die Microsoft-Freigabe für OneDrive bestätigen. Dateien über 10 MB werden im Ordner Camperwerkstatt gespeichert.':'Für man@krista.at benötigt Alexander zusätzlich Lesezugriff und „Senden als“.'}</p><p id="ms-login-state">Warte auf die Anmeldung …</p></div>`;if(loginTimer)clearInterval(loginTimer);const end=Date.now()+Math.min(Number(d.expiresIn||900),900)*1000;let checking=false;loginTimer=setInterval(async()=>{if(checking)return;if(Date.now()>end){clearInterval(loginTimer);if($('#ms-login-state'))$('#ms-login-state').textContent='Code abgelaufen. Bitte erneut verbinden.';return;}checking=true;try{const r=await fetch('/kristine/api/outlook/login/poll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:d.sessionId})});const p=await r.json();if(p.status==='connected'){clearInterval(loginTimer);if($('#ms-login-state'))$('#ms-login-state').textContent='Microsoft verbunden. Postfach wird geprüft …';if(forDrive){await loadDrive();render();message(driveStatus?.connected?'OneDrive ist verbunden.':driveStatus?.error||'Bitte Verbindung prüfen.',!driveStatus?.connected);}else await loadMailbox();}else if(!r.ok){clearInterval(loginTimer);if($('#ms-login-state'))$('#ms-login-state').textContent=p.error||'Anmeldung fehlgeschlagen.';}}catch(e){message(e.message,true);}finally{checking=false;}},Math.max(5,Number(d.interval||5))*1000);}
 function openCompose(reply){if($('#viewer').open)$('#viewer').close();editing={kind:'send',replyId:reply?.id||'',requestId:crypto.randomUUID()};const to=reply?(reply.replyTo.length?reply.replyTo:[reply.from]).map(p=>p.email).join(', '):'';$('#edit-form').innerHTML=`<h2>${reply?'Antworten':'Neue Mail'}</h2><p>Absender: <strong>man@krista.at</strong></p><label>An (mehrere mit Komma)<input name="to" type="text" value="${esc(to)}" ${reply?'readonly':'required'}></label>${reply?'':'<label>CC<input name="cc" type="text"></label>'}<label>Betreff<input name="subject" required maxlength="300" value="${reply?esc(/^re:/i.test(reply.subject)?reply.subject:'Re: '+reply.subject):''}" ${reply?'readonly':''}></label><label>Nachricht<textarea name="text" required style="min-height:180px"></textarea></label><label>Anhänge vom Gerät (zusammen max. 2 MB)<input type="file" name="sendFiles" multiple></label><label>Projektdateien anhängen<select name="projectFiles" multiple>${state.files.filter(f=>f.storage!=='onedrive').map(f=>`<option value="${f.id}">${esc(f.name)}</option>`).join('')}</select></label><div class="actions"><button class="primary" type="submit">Von man@krista.at senden</button><button type="button" data-close>Abbrechen</button></div>`;$('#editor').showModal();}
 async function sendComposer(form,b){const files=Array.from(form.elements.sendFiles.files);if(files.reduce((n,f)=>n+f.size,0)>2*1024*1024)throw Error('Anhänge zusammen maximal 2 MB.');const attachments=await Promise.all(files.map(file=>new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(Error('Anhang konnte nicht gelesen werden.'));reader.onload=()=>resolve({name:file.name,contentBytes:String(reader.result).split(',')[1]});reader.readAsDataURL(file);})));await api('mailbox/send',{method:'POST',body:{to:b.to,cc:b.cc,subject:b.subject,text:b.text,replyId:editing.replyId,requestId:editing.requestId,attachments,projectFiles:Array.from(form.elements.projectFiles.selectedOptions).map(o=>o.value)}});$('#editor').close();mailFolder='sentitems';message('An Microsoft zum Versand übergeben.');await loadMailbox();}
 function options(vals,selected){return vals.map(v=>`<option value="${v}" ${v===selected?'selected':''}>${labels[v]||v}</option>`).join('');}
 function receiptVehicleOptions(selected){
  return receiptVehicles.map(value=>`<option value="${value}" ${value===selected?'selected':''}>${value==='both'?sharedReceiptLabel:labels[value]}</option>`).join('');
 }
 function field(name,label,value='',type='text',required=false){return `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${required?'required':''} ${type==='number'?'min="0.01" step="0.01"':''}></label>`;}
 function mailboxReceiptForm(mail){
  editing={kind:'mail-receipt',row:mail};
  $('#viewer').close();
  $('#edit-form').innerHTML=`<h2>Mail als PDF-Beleg ablegen</h2><p>${esc(mail.subject)}</p>
    <label>Belegart<select name="category" required><option value="">Bitte auswählen</option><option value="vorkasse">Auftrag / Vorkasse</option><option value="rechnung">Rechnung / Schlussrechnung</option></select></label>
    <label>Camper<select name="vehicle" required><option value="">Camper wählen</option>${receiptVehicleOptions(vehicle)}</select></label>
    ${receiptSupplierField("supplier")}${supplierSuggestions()}
    <div class="actions"><button type="submit" class="primary">Beleg speichern</button><button type="button" data-close>Abbrechen</button></div>`;
  $('#editor').showModal();message('');
 }
 function replaceReceiptForm(file){
  editing={kind:'replace-receipt',row:file};
  $('#edit-form').innerHTML=`<h2>Belegdatei ersetzen</h2><p>${esc(file.name)}</p>
    <label>Neue PDF-Datei oder Outlook-Mail (.msg)<input type="file" name="file" accept=".pdf,.msg" required></label>
    <p>Die neue Datei übernimmt die Zuordnungen im Kassenbuch. Zahlungsdaten werden aus dem neuen Beleg gelesen.</p>
    <div class="actions"><button type="submit" class="primary">Datei ersetzen</button><button type="button" data-close>Abbrechen</button></div>`;
  $('#editor').showModal();message('');
 }
 function openReceiptUpload(kind){
  const form=$('#edit-form'), assignments=new Map();
  editing={kind,row:null,assignments};
  form.innerHTML=`<h2>Belege ablegen</h2><label>PDF, Bild oder Outlook-Mail (.msg) auswählen<input name="file" type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp,.msg"></label>
   <div data-receipt-choices></div>${supplierSuggestions()}
   <label>Einkaufsvorgang (optional)<select name="purchaseId"><option value="">Kein Vorgang</option>${state.purchases.map(p=>'<option value="'+esc(p.id)+'">'+esc(p.title)+'</option>').join('')}</select></label>
   <div class="actions"><button class="primary" type="submit">Speichern</button><button type="button" data-close>Abbrechen</button></div>`;
  function list(files){
   pendingFiles=Array.from(files);
   const area=form.querySelector('[data-receipt-choices]');
   area.replaceChildren();
   assignments.clear();
   for(const file of pendingFiles){
    const group=document.createElement('fieldset');
    group.className='receipt-assignment';
    const hint=receiptCategoryHint(file.name);
    const expected=kind==='upload-invoice'?'rechnung':'vorkasse';
    group.innerHTML=`<legend>${esc(file.name)}</legend>
     <label>Rechnung oder Vorkasse?<select name="receiptCategory" required>
      <option value="">Bitte auswählen</option><option value="rechnung">Rechnung / Schlussrechnung</option><option value="vorkasse">Auftrag / Vorkasse</option></select></label>
     <label>Camper<select name="receiptVehicle" required><option value="">Camper wählen</option>${receiptVehicleOptions(vehicle)}</select></label>
     ${receiptSupplierField("receiptSupplier")}`;
    const category=group.querySelector('[name="receiptCategory"]'),assignedVehicle=group.querySelector('[name="receiptVehicle"]');
    category.value=hint===expected?hint:'';
    assignments.set(file,{category,vehicle:assignedVehicle,supplier:group.querySelector('[name="receiptSupplier"]')});
    area.append(group);
   }
   form.elements.file.required=!pendingFiles.length;
  }
  form.elements.file.onchange=()=>list(form.elements.file.files);
  list(pendingFiles);
  if(!$('#editor').open)$('#editor').showModal();
  message('');
 }
 function openEditor(kind,row,copy=false){
  if(kind==='upload-advance'||kind==='upload-invoice')return openReceiptUpload(kind);
  const appointment=kind==='appointment',cash=kind==='cash-entry';if(appointment)kind='tasks';if(cash)kind='costs';editing={kind,row:copy?null:row};let html='';if(kind==='user')html='<h2>Camper-Zugang anlegen</h2>'+field('name','Name','','text',true)+field('login','Benutzername','','text',true)+field('password','Passwort (mindestens 12 Zeichen)','','password',true);else if(kind==='budget')html='<h2>Budget festlegen</h2>'+field('egon','Budget Egon (€)',state.budget.egon,'number',true)+field('elio','Budget Elio (€)',state.budget.elio,'number',true);else {const upload=kind.startsWith('upload');html=`<h2>${cash?'Kassenbuch · Buchung':upload?'Datei hochladen':copy===true?'Aufgabe kopieren & ändern':row?'Eintrag bearbeiten':'Neuer Eintrag'}</h2><label>Fahrzeug<select name="vehicle">${options(['both','egon','elio'],(copy===true&&row?.vehicle==='egon'?'elio':copy&&row?.vehicle==='elio'?'egon':row?.vehicle)||(vehicle==='all'?'both':vehicle))}</select></label>`;if(upload)html+=`<label>Datei · über 10 MB automatisch nach OneDrive<input name="file" type="file" multiple accept="${kind==='upload-mail'?'.eml':kind==='upload-idea'?'.jpg,.jpeg,.png,.webp,.pdf,.mp4,.webm,.mov,.zip':'.jpg,.jpeg,.png,.webp,.pdf,.skp,.zip'}" ${pendingFiles.length?'':'required'}></label>${pendingFiles.length?`<p>${pendingFiles.map(f=>esc(f.name)).join('<br>')}</p>`:''}`+'<label>Ablage<select name="category">'+Object.entries(categoryLabels).filter(([k])=>kind==='upload-mail'?k==='mail':kind==='upload-idea'?k==='idee':!['mail','idee'].includes(k)).map(([k,v])=>'<option value="'+k+'" '+((kind==='upload-idea'&&k==='idee')||(kind==='upload-mail'&&k==='mail')?'selected':'')+'>'+v+'</option>').join('')+'</select></label><label>Einkaufsvorgang (optional)<select name="purchaseId"><option value="">Kein Vorgang</option>'+state.purchases.map(p=>'<option value="'+p.id+'" '+(uploadPurchase===p.id?'selected':'')+'>'+esc(p.title)+'</option>').join('')+'</select></label>'+field('version','Planstand / Version')+field('modelUrl','SketchUp-/Trimble-Link zur 3D-Ansicht','','url');else{html+=field('title',kind==='mails'?'Betreff':'Bezeichnung',row?.title,'text',true);if(cash)html+='<label>Ein oder Aus<select name="status">'+
 ['einzahlung','bezahlt'].map(v=>'<option value="'+v+'" '+(row?.status===v?'selected':'')+'>'+(v==='einzahlung'?'Ein':'Aus')+'</option>').join('')+'</select></label>';else if(['tasks','decisions','costs'].includes(kind))html+=`<label>Status<select name="status">${options(kind==='costs'?['geplant','bestellt','bezahlt','einzahlung']:['offen','in-arbeit','freigabe','erledigt'],copy?'offen':row?.status)}</select></label>`;if(['costs','hours'].includes(kind))html+=field('amount',kind==='hours'?'Stunden':'Betrag (€)',row?.amount,'number',true);
if(kind==='costs')html+=depositFields(row);
if(kind==='costs')html+='<label>Vorkasse / Zahlungsnachweis<select name="prepaymentId"><option value="">Ohne Beleg</option>'+state.files.map(f=>'<option value="'+esc(f.id)+'" '+(row?.prepaymentId===f.id?'selected':'')+'>'+esc(f.name)+'</option>').join('')+'</select></label>';
if(kind==='costs')html+='<label>Rechnung aus der Sammlung<select name="fileId"><option value="">Ohne Beleg</option>'+state.files.filter(f=>f.category==='rechnung').map(f=>'<option value="'+esc(f.id)+'" '+(row?.fileId===f.id?'selected':'')+'>'+esc(f.name)+'</option>').join('')+'</select></label>';
if(['tasks','decisions'].includes(kind)){
const types=appointment?['appointment']:entryTypes(row||{},kind);
html+=field('askedDate','Frage gestellt am',row?.askedDate||row?.created?.slice(0,10)||localDate(),'date');
for(const who of ['Egon','Elio']){html+='<label>Entscheidung '+who+'<select name="choice'+who+'"><option value="">Offen / bisherige Antwort</option><option value="ja" '+(row?.['choice'+who]==='ja'?'selected':'')+'>Ja</option><option value="nein" '+(row?.['choice'+who]==='nein'?'selected':'')+'>Nein</option></select></label>';html+=field('person'+who,'Entscheidet für '+who,row?.['person'+who]||row?.person)+field('due'+who,'Frist '+who,row?.['due'+who]||row?.date,'date')+field('decided'+who,'Entschieden am · '+who,row?.['decided'+who],'date')+'<label>Status '+who+'<select name="decisionStatus'+who+'">'+['offen','entschieden','vertagt'].map(v=>'<option value="'+v+'" '+((row?.['decisionStatus'+who]||(row?.['answer'+who]?'entschieden':'offen'))===v?'selected':'')+'>'+v+'</option>').join('')+'</select></label>';}
html+='<fieldset><legend>Art des Eintrags · Mehrfachauswahl</legend>'+Object.entries(typeLabels).map(([t,label])=>'<label class="check"><input type="checkbox" name="types" value="'+t+'" '+(types.includes(t)?'checked':'')+'>'+label+'</label>').join('')+'</fieldset>'+field('time','Uhrzeit (bei Termin erforderlich)',row?.time,'time')+
'<p class="muted">Bei einer neuen oder geänderten Antwort werden Erfassungszeit, Bearbeiter und Entscheidungsdatum automatisch gespeichert.</p><label>Antwort / Ergebnis Egon<textarea name="answerEgon">'+esc(copy?'':row?.answerEgon||'')+'</textarea></label><label>Antwort / Ergebnis Elio<textarea name="answerElio">'+esc(copy?'':row?.answerElio||'')+'</textarea></label>';
}
if(kind==='ideas')html+='<input type="hidden" name="fileId" value="'+esc(row?.fileId||'')+'">'+field('url','Video / Instagram / Webseite',row?.url,'url')+field('imageUrl','Vorschaubild (Bild-Link, optional)',row?.imageUrl,'url')+field('topic','Thema, z. B. Küche, Bad, Elektrik',row?.topic);
if(kind==='purchases')html+='<label>Stand<select name="stage">'+Object.entries({anfrage:'Anfrage',angebot:'Angebot',bestellung:'Auftrag / Bestellung',rechnung:'Rechnung'}).map(([v,t])=>'<option value="'+v+'" '+(row?.stage===v?'selected':'')+'>'+t+'</option>').join('')+'</select></label>'+field('supplier','Lieferant',row?.supplier)+field('amount','Gesamtbetrag (€)',row?.amount||0,'number',true)+field('paidAmount','Bereits bezahlt (€)',row?.paidAmount||0,'number',true)+field('invoiceDate','Rechnungsdatum',row?.invoiceDate,'date')+field('dueDate','Fälligkeit',row?.dueDate,'date')+field('paidDate','Zahlungsdatum',row?.paidDate,'date')+'<p class="muted">Offen / teilweise bezahlt / bezahlt ergibt sich aus Gesamtbetrag und Zahlung.</p>';
if(['tasks','decisions','purchases'].includes(kind)&&row?.sourceIdea)html+='<input type="hidden" name="sourceIdea" value="'+esc(row.sourceIdea)+'"><p><a href="#ideas/'+encodeURIComponent(row.sourceIdea)+'">Ursprüngliche Idee öffnen</a></p>';
html+=field('person',kind==='mails'?'Absender':'Person / Zuständigkeit',row?.person)+field('date',kind==='tasks'||kind==='decisions'?'Termin':'Datum',row?.date||(cash&&!row?localDate():''),'date',cash)+`<label>${kind==='mails'?'Mailtext':'Notizen / Details'}<textarea name="notes">${esc(row?.notes||'')}</textarea></label>`;}}
 if(row&&!copy)html+=wa(row,kind);html+='<div class="actions"><button class="primary" type="submit">Speichern</button><button type="button" data-close>Abbrechen</button>'+ (row&&!copy?'<button type="button" data-delete>Eintrag löschen</button>':'')+'</div>';$('#edit-form').innerHTML=html;if(kind==='upload')restrictReceiptVehicle($('#edit-form'));if(kind==='costs'){bindDeposit($('#edit-form'),row||{});bindInvoiceSplit($('#edit-form'),row||{});}if(['budget','purchases'].includes(kind))$('#edit-form').querySelectorAll('input[type=number]').forEach(el=>el.min=0);if(!$('#editor').open)$('#editor').showModal();message('');}
 async function load(){state=await api('state');if(actor.admin)users=await api('users');render();if(page==='Mails')await loadMailbox();}
 $('#login-form').onsubmit=async e=>{e.preventDefault();try{await api('login',{method:'POST',body:Object.fromEntries(new FormData(e.target))});await boot();message('');}catch(err){message(err.message,true);}};
 $('#vehicle').onchange=e=>{vehicle=e.target.value;render();};
 document.addEventListener('click',async e=>{const b=e.target.closest('button');if(!b)return;try{if(b.hasAttribute('data-create-receipt-supplier')){
  await createReceiptSupplier(b);
 }else if(b.hasAttribute('data-supplier-manager')){
  if(!busy)supplierManager();
 }else if(b.hasAttribute('data-assign-open')){
  supplierBatch(rows('files').filter(f=>payableFile(f)&&!assignedSupplier(f)), '', true);
 }else if(b.dataset.assignSupplier){
  if(!busy)supplierBatch(state.files.filter(payableFile),b.dataset.assignSupplier);
 }else if(b.dataset.removeSupplier){
  if(!busy)removeSupplierDialog(b.dataset.removeSupplier);
 }else if(b.dataset.receiptSupplier){
  editSupplier(state.files.find(f=>f.id===b.dataset.receiptSupplier));
 }else if(b.hasAttribute('data-mail-receipt')){mailboxReceiptForm(cloudDetail);
 }else if(b.dataset.receiptReplace){replaceReceiptForm(state.files.find(f=>f.id===b.dataset.receiptReplace));
 }else if(b.dataset.receiptTrash||b.dataset.receiptRestore){
  const restore=!!b.dataset.receiptRestore;
  const f=(restore?state.receiptTrash:state.files).find(f=>f.id===(b.dataset.receiptRestore||b.dataset.receiptTrash));
  if(!restore&&!confirm(f.name+' ('+categoryLabels[f.category]+') in den Papierkorb verschieben?'))return;
  b.disabled=true;
  try{
   state=await api('files/'+encodeURIComponent(f.id)+'/trash',{method:'POST',body:{restore,version:f.version||1}});
   render();message(restore?'Beleg wiederhergestellt.':'Beleg im Papierkorb.');
  }catch(err){
   // The server may have saved the change even if the response was lost.
   let fresh=null;
   try{fresh=await api('state');}catch{}
   if(fresh){
    state=fresh;render();
    if((restore?state.files:state.receiptTrash||[]).some(file=>file.id===f.id)){
     message(restore?'Beleg wiederhergestellt.':'Beleg im Papierkorb.');return;
    }
   }
   const text='„'+f.name+'“: '+err.message;
   const action=[...document.querySelectorAll(restore?'[data-receipt-restore]':'[data-receipt-trash]')]
    .find(button=>(button.dataset.receiptRestore||button.dataset.receiptTrash)===f.id);
   if(action){
    const parent=action.parentElement;let note=parent.querySelector('[data-receipt-error]');
    if(!note){note=document.createElement('p');note.dataset.receiptError='';note.className='error';note.setAttribute('role','alert');parent.append(note);}
    note.textContent=err.message;note.scrollIntoView({block:'nearest'});
   }
   message(text,true);
  }finally{b.disabled=false;}
 }else if(b.dataset.readPayment){b.disabled=true;try{await scanInvoice(state.files.find(f=>f.id===b.dataset.readPayment));}finally{b.disabled=false;}}else if(b.dataset.budgetDetail){budgetInfo(b.dataset.budgetDetail);}else if(b.dataset.invoiceTerms){await openPaymentDetails(state.files.find(f=>f.id===b.dataset.invoiceTerms));}else if(b.dataset.paymentQr){await showPaymentQr(b.dataset.paymentQr);}else if(b.hasAttribute('data-drive-prepare')){b.disabled=true;try{message('OneDrive-Projektordner wird vorbereitet …');await api('onedrive/prepare',{method:'POST',body:{}});await loadDrive();render();message('Projektordner Camperwerkstatt mit Egon, Elio und Beide Camper ist vorbereitet.');}finally{b.disabled=false;}}else if(b.hasAttribute('data-drive-refresh')){await loadDrive();render();}else if(b.hasAttribute('data-drive-connect')){await connectMicrosoft(true);}else if(b.dataset.previewAdd){const input=$('#preview-upload');input.dataset.fileId=b.dataset.previewAdd;input.click();}else if(b.hasAttribute('data-preview-attachment')){const att=cloudDetail.attachments[Number(b.dataset.previewAttachment)],url=attachmentUrl(cloudDetail.id,att.id);if(!/\.(pdf|png|jpe?g)$/i.test(att.name)){message('Diesen Dateityp bitte über Öffnen / herunterladen öffnen.');return;}$('#preview').innerHTML='<button data-back-mail>Zurück zur Mail</button><h2>'+esc(att.name)+'</h2>'+(/\.pdf$/i.test(att.name)?'<iframe title="Anhang" src="'+url+'"></iframe>':'<img alt="'+esc(att.name)+'" src="'+url+'">');}else if(b.hasAttribute('data-back-mail')){$('#viewer').close();await openCloudMail(cloudDetail.id);}else if(b.hasAttribute('data-import-attachment')){const att=cloudDetail.attachments[Number(b.dataset.importAttachment)];organizeFile(att,{messageId:cloudDetail.id,attachmentId:att.id});}else if(b.dataset.organizeFile){organizeFile(state.files.find(f=>f.id===b.dataset.organizeFile));}else if(b.hasAttribute('data-compose')){openCompose();}else if(b.hasAttribute('data-reply')){openCompose(cloudDetail);}else if(b.hasAttribute('data-ms-connect')){await connectMicrosoft();}else if(b.dataset.mailFolder){mailFolder=b.dataset.mailFolder;await loadMailbox();}else if(b.hasAttribute('data-mail-refresh')){await loadMailbox();}else if(b.dataset.cloudmail){await openCloudMail(b.dataset.cloudmail);}else if(b.dataset.page){page=b.dataset.page;render();if(page==='Mails')await loadMailbox();}else if(b.dataset.fromIdea){const idea=state.ideas.find(r=>r.id===b.dataset.fromIdea);if(!idea)throw Error('Idee fehlt.');openEditor(b.dataset.target,{title:idea.title,vehicle:idea.vehicle,notes:idea.notes+'\n'+(idea.url||''),sourceIdea:idea.id},'idea');}else if(b.dataset.purchaseUpload){pendingFiles=[];uploadPurchase=b.dataset.purchaseUpload;openEditor('upload');}else if(b.hasAttribute('data-history')){showHistory(b.dataset.history,b.dataset.kind);}else if(b.hasAttribute('data-bank-refresh')){await loadBank();render();}else if(b.dataset.ledgerEdit||b.dataset.ledgerDelete){
 const manual=b.dataset.origin==='manual', id=b.dataset.ledgerEdit||b.dataset.ledgerDelete;
 const row=(manual?state.costs:bank.rows).find(r=>r.id===id);
 if(!row)throw Error('Buchung wurde inzwischen geändert. Bitte aktualisieren.');
 if(b.dataset.ledgerDelete){b.disabled=true;try{await deleteLedgerRow(row,manual);}finally{b.disabled=false;}}
 else if(manual)openEditor('cash-entry',row);
 else openBankEditor(row);
 }else if(b.dataset.action){pendingFiles=[];uploadPurchase='';openEditor(b.dataset.action);}else if(b.dataset.copy){const source=state[b.dataset.kind||'tasks'].find(r=>r.id===b.dataset.copy);if(!source)throw Error('Aufgabe nicht mehr vorhanden. Bitte neu laden.');openEditor(b.dataset.kind||'tasks',source,true);}else if(b.dataset.edit)openEditor(b.dataset.edit,state[b.dataset.edit==='cash-entry'?'costs':b.dataset.edit].find(r=>r.id===b.dataset.id));else if(b.dataset.vehicle){vehicle=b.dataset.vehicle;$('#vehicle').value=vehicle;page='Aufgaben';render();}else if(b.hasAttribute('data-close'))$('#editor').close();else if(b.hasAttribute('data-delete')){if(!confirm('Diesen Eintrag löschen?'))return;state=await api(`items/${editing.kind}/${editing.row.id}`,{method:'DELETE',body:{version:editing.row.version}});$('#editor').close();render();}else if(b.dataset.view){const r=state.files.find(r=>r.id===b.dataset.view);$('#preview').innerHTML=r.type==='application/pdf'?`<iframe title="${esc(r.name)}" src="/camper/api/files/${r.id}"></iframe><a target="_blank" rel="noopener" href="/camper/api/files/${r.id}">PDF separat öffnen</a>`:`<img alt="${esc(r.name)}" src="/camper/api/files/${r.id}">`;$('#viewer').showModal();}else if(b.id==='close-viewer'){$('#viewer').close();$('#preview').innerHTML='';}else if(b.dataset.user){await api('users/'+b.dataset.user,{method:'PATCH',body:{disabled:b.dataset.disabled==='true'}});await load();}else if(b.id==='logout'){await api('logout',{method:'POST'});location.reload();}}catch(err){message(err.message,true);}});
 $('#edit-form').onsubmit=async e=>{e.preventDefault();if(busy)return;busy=true;const submit=e.target.querySelector('[type=submit]');const submitLabel=submit.textContent;submit.disabled=true;submit.textContent='Wird gespeichert …';e.target.querySelectorAll('[data-close]').forEach(b=>b.disabled=true);message('Wird gespeichert … bitte warten.');const b=Object.fromEntries(new FormData(e.target)),{kind,row}=editing;try{if(kind==='supplier-create'){
  state=await api('suppliers',{method:'POST',body:{name:b.supplier}});
  render();supplierManager();message('Lieferant gespeichert.');return;
 }if(kind==='supplier-batch'){
  const selected=new Set(new FormData(e.target).getAll('receiptId'));
  if(!selected.size)throw Error('Bitte mindestens einen Beleg anhaken.');
  const name=editing.name||b.supplier;
  const receipts=editing.files.filter(f=>selected.has(f.id)).map(f=>({id:f.id,version:f.version||1}));
  state=await api('suppliers/receipts',{method:'PUT',body:{name,receipts,create:!editing.known.some(s=>supplierKey(s)===supplierKey(name))}});
  $('#editor').close();render();message(receipts.length+' '+(receipts.length===1?'Beleg zugeordnet.':'Belege zugeordnet.'));return;
 }if(kind==='supplier-remove'){
  state=await api('suppliers',{method:'DELETE',body:{name:editing.name,revision:editing.revision,replacement:b.replacement||''}});
  render();supplierManager();message('Lieferant gelöscht.');return;
 }if(kind==='receipt-supplier'){
  state=await api('files/'+encodeURIComponent(row.id)+'/supplier',{method:'PUT',body:{version:row.version||1,supplier:b.supplier.trim()}});
  $('#editor').close();render();message('Lieferant gespeichert.');return;
 }if(kind==='mail-receipt'||kind==='replace-receipt'){
  let saved;
  if(kind==='mail-receipt'){
   state=await api('mailbox/messages/'+encodeURIComponent(row.id)+'/receipt',{method:'POST',body:b,timeout:120000});
   saved=state.files.find(f=>f.sourceMessage===row.id&&!f.sourceAttachment);
  }else{
   const file=e.target.elements.file.files[0];
   if(!file||file.size>LOCAL_LIMIT)throw Error('Bitte eine PDF-Datei oder Outlook-Mail bis 10 MB auswählen.');
   state=await api('files/'+encodeURIComponent(row.id)+'/replace?'+new URLSearchParams({name:file.name,version:row.version||1}),{method:'PUT',raw:true,headers:{'Content-Type':'application/octet-stream'},body:file});
   saved=state.files.find(f=>f.id===row.id);
  }
  $('#editor').close();render();message('Beleg gespeichert.');
  if(saved)await scanInvoice(saved);
  return;
 }if(kind==='invoice-terms'){
 const file=state.files.find(f=>f.id===row.id);
 state=await api('files/'+encodeURIComponent(file.id)+'/payment-terms',{method:'PUT',body:{version:row.version||1,totalMinor:Math.round(Number(b.invoiceTotal)*100),payableMinor:b.invoicePayable?Math.round(Number(b.invoicePayable)*100):null,payee:b.payee,iban:b.iban,bic:b.bic,reference:b.reference}});
 $('#editor').close();render();message('Zahlungsdaten gespeichert.');
 const terms=state.files.find(f=>f.id===file.id)?.paymentTerms;
 const due=camperFinance(state,bank).invoiceDue.get(file.id);
 if(bank&&terms?.payee&&terms.iban&&terms.reference&&due?.due>0&&!due.ambiguous)await showPaymentQr(file.id);
 return;
 }if(kind==='file'||kind==='import-attachment'){if(kind==='file')state=await api('files/'+row.id,{method:'PATCH',body:{...b,version:row.version||1}});else{const at=editing.attachment;state=await api('mailbox/messages/'+encodeURIComponent(at.messageId)+'/attachments/'+encodeURIComponent(at.attachmentId)+'/import',{method:'POST',body:b});}$('#editor').close();render();message('Anlage abgelegt unter '+categoryLabels[b.category]+'.');return;}if(kind==='send'){await sendComposer(e.target,b);return;}if(kind==='bank-row'){
 const body={previous:row,fileId:b.fileId,prepaymentId:b.prepaymentId,displayLabel:b.displayLabel,...editing.invoiceSplit?.()};
 if(Number(row.amount)>0)Object.assign(body,incomePayload(b,row.currency));else body.egonPercent=Number(b.egonPercent);
 bank=await api('man-tge/rows/'+encodeURIComponent(row.id),{method:'PATCH',body});
 }else if(kind==='user'){await api('users',{method:'POST',body:b});users=await api('users');}else if(kind==='budget')state=await api('budget',{method:'PUT',body:{egon:Number(b.egon),elio:Number(b.elio),revision:state.revision}});else if(kind.startsWith('upload')){
const files=pendingFiles.length?pendingFiles.slice():Array.from(e.target.elements.file.files);
const beforeFiles=new Set(state.files.map(f=>f.id));
if(!files.length)throw Error('Bitte Dateien auswählen.');
const receiptUpload=kind==='upload-invoice'||kind==='upload-advance';
const invalid=files.find(f=>f.size>250*1024**3||!(receiptUpload?/\.(msg|jpg|jpeg|png|webp|pdf)$/i:kind==='upload-mail'?/\.eml$/i:kind==='upload-idea'?/\.(jpg|jpeg|png|webp|pdf|mp4|webm|mov|zip)$/i:/\.(jpg|jpeg|png|webp|pdf|skp|zip)$/i).test(f.name));
if(invalid)throw Error('Unzulässige Datei oder größer als 250 GB: '+invalid.name);
pendingFiles=files.slice();
let count=0,mailReceiptId='';
while(pendingFiles.length){const file=pendingFiles[0],selection=editing.assignments?.get(file);
const assignment=selection?{...b,category:selection.category.value,vehicle:selection.vehicle.value,supplier:selection.supplier.value.trim()}:b;
if(['rechnung','vorkasse'].includes(assignment.category)&&!receiptVehicles.includes(assignment.vehicle))throw Error('Für diesen Beleg bitte eine Camper-Zuordnung auswählen.');
message('Upload '+file.name+' …');
const outlook=receiptUpload&&/\.msg$/i.test(file.name);
if(outlook&&file.size>LOCAL_LIMIT)throw Error('Outlook-Mail für die PDF-Konvertierung bitte bis 10 MB wählen.');
if(file.size>LOCAL_LIMIT){state=await uploadCloud(file,assignment);pendingFiles.shift();count++;continue;}
const q=new URLSearchParams({name:file.name,vehicle:assignment.vehicle,version:b.version||'',modelUrl:b.modelUrl||'',purchaseId:b.purchaseId||uploadPurchase,category:assignment.category||'plan',supplier:assignment.supplier||''});
state=await api((outlook?'receipts/from-msg?':'files?')+q,{method:'POST',raw:true,headers:{'Content-Type':'application/octet-stream'},body:file});
if(outlook)mailReceiptId=state.files.at(-1).id;else await attachAutoPreview(file,state.files.at(-1));
pendingFiles.shift();count++;}
uploadPurchase='';
if(files.length===1){
 const added=state.files.filter(f=>!beforeFiles.has(f.id)&&payableFile(f)&&(f.id===mailReceiptId||f.name===files[0].name));
 if(added.length===1){$('#editor').close();render();await scanInvoice(added[0]);return;}
}
}else{if(['tasks','decisions'].includes(kind)){b.types=new FormData(e.target).getAll('types');if(!b.types.length)throw Error('Mindestens eine Eintragsart auswählen.');}if(kind==='costs')Object.assign(b,editing.invoiceSplit?.());if(kind==='costs'&&b.status==='einzahlung'){Object.assign(b,incomePayload(b,'EUR'));delete b.egonShare;}if(b.amount)b.amount=Number(b.amount);if(row)b.version=row.version;state=await api('items/'+kind+(row?'/'+row.id:''),{method:row?'PATCH':'POST',body:b});}$('#editor').close();render();message('Gespeichert.');}catch(err){message(err.message,true);if(err.message.includes('inzwischen')){if(kind==='bank-row')await loadBank();await load();}}finally{busy=false;submit.disabled=false;submit.textContent=submitLabel;e.target.querySelectorAll('[data-close]').forEach(b=>b.disabled=false);}};
 $('#editor').addEventListener('cancel',e=>{if(busy)e.preventDefault();});
 async function boot(){try{actor=await api('me');$('#login').hidden=true;$('#app').hidden=false;$('#account').innerHTML=esc(actor.name)+(actor.admin?'':' <button id="logout">Abmelden</button>');await load();resolveLink();loadDrive().then(()=>{if(['Pläne & Dateien','Ideen & Inspiration'].includes(page)&&!$('#editor').open&&!document.activeElement?.matches('input,textarea,select'))render();});loadBank().then(()=>{if(['Start','Budget & Einkauf'].includes(page)&&!$('#editor').open&&!document.activeElement?.matches('input,textarea,select'))render();});}catch(err){$('#login').hidden=false;$('#app').hidden=true;message('Bitte mit deinem Camper-Zugang anmelden.');}}

 document.addEventListener('change',e=>{if(e.target.matches('#edit-form [name=category]'))restrictReceiptVehicle($('#edit-form'));if(e.target.id==='decision-filter'){decisionFilter=e.target.value;render();}if(e.target.id==='file-category'){fileCategory=e.target.value;render();}});
 window.addEventListener('hashchange',()=>{if(actor&&state){if($('#editor').open)$('#editor').close();resolveLink();}});
 document.addEventListener('toggle',e=>{
  if(!e.target.matches('details[data-supplier-group]'))return;
  const key=e.target.dataset.supplierGroup;
  if(e.target.open)closedSuppliers.delete(key);else closedSuppliers.add(key);
 },true);
 document.addEventListener('change',async e=>{
  const select=e.target;
  if(!select.dataset.receiptVehicle)return;
  const f=state.files.find(f=>f.id===select.dataset.receiptVehicle);
  select.disabled=true;
  try{
   state=await api('files/'+encodeURIComponent(f.id),{method:'PATCH',body:{version:f.version||1,vehicle:select.value,category:f.category,purchaseId:f.purchaseId||''}});
   render();message('Camper gespeichert.');
  }catch(err){select.value=receiptVehicles.includes(f.vehicle)?f.vehicle:'';message(err.message,true);}
  finally{select.disabled=false;}
 });
 const fileDropSelector='#plan-drop, #idea-drop, #invoice-drop, #advance-drop';
 function receiptCategoryHint(name){
  const stem=name.normalize('NFKC').replace(/\.[^.]+$/,'');
  if(/(?:schluss|end)rechnung/i.test(stem))return 'rechnung';
  if(/vorkass[ae]|vorauszahlung|anzahlung|pro[ -]?forma|auftrag/i.test(stem))return 'vorkasse';
  if(/rechnung|(?:^|[^a-z0-9])RE[\s._-]*\d/i.test(stem))return 'rechnung';
  return '';
 }
 document.addEventListener('dragover',e=>{if(e.target.closest(fileDropSelector)){e.preventDefault();e.dataTransfer.dropEffect='copy';e.target.closest(fileDropSelector).classList.add('dragging');}});
 document.addEventListener('dragleave',e=>{e.target.closest(fileDropSelector)?.classList.remove('dragging');});
 document.addEventListener('drop',e=>{const zone=e.target.closest(fileDropSelector);if(!zone)return;e.preventDefault();zone.classList.remove('dragging');pendingFiles=Array.from(e.dataTransfer.files);uploadPurchase='';if(zone.id==='advance-drop'||zone.id==='invoice-drop'){
   if(!pendingFiles.length)return;
   openEditor(zone.dataset.action);
   return;
  }if(pendingFiles.length)openEditor(zone.id==='idea-drop'?'upload-idea':'upload');else if(zone.id==='idea-drop'){const link=(e.dataTransfer.getData('text/uri-list')||e.dataTransfer.getData('text/plain')).trim().split(/\r?\n/).find(x=>safeLink(x));if(link)openEditor('ideas',{title:'Neue Idee',url:link,vehicle:vehicle==='all'?'both':vehicle},'idea');}});
 document.addEventListener('keydown',e=>{if(['plan-drop','idea-drop'].includes(e.target.id)&&['Enter',' '].includes(e.key)){e.preventDefault();pendingFiles=[];uploadPurchase='';openEditor(e.target.id==='idea-drop'?'upload-idea':'upload');}});

 document.addEventListener('visibilitychange',()=>{if(!document.hidden&&actor&&!$('#editor').open)load().catch(e=>message(e.message,true));});setInterval(()=>{if(page==='Mails'&&!document.hidden&&!$('#editor').open&&!$('#viewer').open)loadMailbox();},60000);boot();
})();
