"use strict";

(function(){
  const VERSION="2026-09-13-offer-positions-1";
  const LOCAL_BRAIN="http://127.0.0.1:5051";
  const token=new URLSearchParams(location.search).get("token")||"";
  const KINDS={
    auftrag:"Auftrag",
    regie:"Regie",
    nachtrag_auftrag:"Nachtrag Auftrag",
    nachtrag_regie:"Nachtrag Regie",
    fremdleistung:"Fremdleistung",
    sonstiges:"Fahrt / Sonstiges"
  };
  let currentJobId="";
  let currentJob=null;
  let calculation=null;
  let pendingFile=null;
  let loadSerial=0;
  let economyObserver=null;
  let wwOffers=[];
  let wwOfferIndex=0;
  let wwOfferError="";
  let wwPdfObjectUrl="";

  const esc=v=>String(v??"").replace(/[&<>\"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'\"':"&quot;","'":"&#39;"}[c]));
  const num=v=>{const n=Number(v);return Number.isFinite(n)?Math.max(0,n):0};
  const money=v=>new Intl.NumberFormat("de-AT",{style:"currency",currency:"EUR",minimumFractionDigits:2,maximumFractionDigits:2}).format(num(v));
  const hours=v=>new Intl.NumberFormat("de-AT",{maximumFractionDigits:1}).format(num(v))+" h";
  const tokenUrl=p=>{const u=new URL(p,location.origin);if(token&&u.origin===location.origin)u.searchParams.set("token",token);return u.origin===location.origin?u.pathname+u.search+u.hash:u.href};
  async function api(p,o={}){const r=await fetch(tokenUrl(p),o);const t=await r.text();let d;try{d=JSON.parse(t)}catch{}if(!r.ok||d?.ok===false)throw new Error(d?.error||t||r.statusText);return d||{}}
  async function brainResponse(path,options={}){
    let lastError;
    for(const host of [LOCAL_BRAIN,"https://pc-alex02.tail610122.ts.net"]){
      try{
        const headers={...(options.headers||{})};
        if(host===LOCAL_BRAIN){if(token)headers["X-Krista-Token"]=token}
        else{const auth=await api('/admin/api/brain-permit?path='+encodeURIComponent(new URL(path,location.origin).pathname));headers["X-Krista-Brain-Permit"]=auth.permit}
        const response=await fetch(host+path,{...options,headers,cache:"no-store",signal:AbortSignal.timeout(host===LOCAL_BRAIN?3500:15000)});
        if(!response.ok)throw new Error(`Büro-Verbindung antwortet mit HTTP ${response.status}`);
        return response;
      }catch(error){lastError=error}
    }
    throw new Error("Büro-Verbindung für WW-Angebote nicht erreichbar. "+(lastError?.message||"Bitte erneut versuchen."));
  }
  async function brainJson(path,options={}){const r=await brainResponse(path,{...options,headers:{Accept:"application/json",...(options.headers||{})}});const t=await r.text();let d;try{d=JSON.parse(t)}catch{}if(!d||d.ok===false)throw new Error(d?.error||"WinWorker liefert keine gültigen Angebotsdaten.");return d}

  function installCss(){
    if(document.getElementById("kcv2Css"))return;
    const s=document.createElement("style");s.id="kcv2Css";s.textContent=`
      .kcv2-shell{display:grid;gap:11px}.kcv2-top{display:grid;grid-template-columns:1.1fr .9fr;gap:11px}.kcv2-card{background:#fff;border:1px solid #ddd9cf;border-radius:15px;padding:15px;box-shadow:0 5px 18px rgba(23,33,27,.045)}.kcv2-card h3{margin:0 0 10px;font-size:15px}.kcv2-muted{color:#707670;font-size:11px;line-height:1.45}.kcv2-source{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.kcv2-source a{color:#2f7d4a;font-weight:850;text-decoration:none}.kcv2-source strong{font-size:12px}
      .kcv2-drop{min-height:154px;border:2px dashed #bfc8bd;border-radius:14px;background:#f8faf7;display:grid;place-items:center;text-align:center;padding:18px;cursor:pointer;transition:.15s}.kcv2-drop:hover,.kcv2-drop.drag{border-color:#2f7d4a;background:#eef6ef}.kcv2-drop strong{display:block;font-size:17px}.kcv2-drop span{display:block;margin-top:5px;color:#687068;font-size:11px}.kcv2-drop input{display:none}.kcv2-status{margin-top:9px;font-size:11px;font-weight:800;color:#2f7d4a}.kcv2-status.error{color:#a84540}
      .kcv2-ww{margin-top:12px;padding:11px;border:1px solid #cfe0d1;border-radius:12px;background:#eef6ef}.kcv2-ww-head{display:flex;gap:7px;align-items:center;flex-wrap:wrap}.kcv2-ww-head strong{margin-right:auto}.kcv2-ww select,.kcv2-ww button{min-height:35px;border:1px solid #bfcabe;border-radius:8px;background:#fff;padding:7px 9px;font:800 10.5px system-ui}.kcv2-ww button.primary{background:#2f7d4a;border-color:#2f7d4a;color:#fff}.kcv2-ww iframe{display:block;width:100%;height:560px;border:0;border-radius:9px;background:#fff;margin-top:10px}
      .kcv2-settings{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:12px}.kcv2-field label{display:block;color:#707670;font-size:10px;font-weight:800;margin-bottom:4px}.kcv2-field input{width:100%;min-height:39px;border:1px solid #cbc8bf;border-radius:9px;padding:8px 9px;font:inherit}.kcv2-summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}.kcv2-kpi{border:1px solid #e2ded5;border-radius:12px;padding:11px;background:#faf9f5}.kcv2-kpi span{display:block;font-size:9.5px;color:#707670;font-weight:800;text-transform:uppercase}.kcv2-kpi strong{display:block;font-size:17px;margin-top:4px}.kcv2-kpi.emph{background:#eef6ef;border-color:#cee0d2}.kcv2-kpi.warn{background:#fff7e6;border-color:#ead4a9}
      .kcv2-section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px}.kcv2-section-head h3{margin:0}.kcv2-actions{display:flex;gap:7px;flex-wrap:wrap}.kcv2-actions button{min-height:36px;border:1px solid #cfcac0;border-radius:9px;background:#fff;padding:7px 10px;font:800 11px/1 system-ui;cursor:pointer}.kcv2-actions button.primary{background:#2f7d4a;border-color:#2f7d4a;color:#fff}.kcv2-actions button.regie{background:#fff2dd;border-color:#e4c899;color:#744d1d}
      .kcv2-table-wrap{overflow:auto}.kcv2-table{width:100%;border-collapse:collapse;font-size:11px;min-width:900px}.kcv2-table th,.kcv2-table td{padding:8px 6px;border-bottom:1px solid #ece9e2;vertical-align:middle}.kcv2-table th{text-align:left;color:#707670;font-size:9px;text-transform:uppercase;letter-spacing:.03em}.kcv2-table input,.kcv2-table select{width:100%;border:1px solid #d4d0c7;border-radius:8px;background:#fff;padding:7px 8px;font:inherit;font-size:11px}.kcv2-table input[type=number]{text-align:right}.kcv2-table input[type=checkbox]{width:auto}.kcv2-table .num{text-align:right}.kcv2-table tfoot th{padding-top:12px;border-top:2px solid #cfcac0;border-bottom:0;background:#f7f5ef;color:#252925;font-size:11px}.kcv2-table tfoot .sum-value{font-size:14px;font-variant-numeric:tabular-nums}.kcv2-pos{font-weight:900;white-space:nowrap}.kcv2-review{display:inline-flex;margin-top:3px;padding:3px 6px;border-radius:999px;background:#fff0cf;color:#80591e;font-size:8px;font-weight:900}.kcv2-delete{border:0;background:transparent;color:#a84540;font-size:17px;cursor:pointer}.kcv2-empty{padding:19px;border:1px dashed #d5d0c6;background:#faf9f5;border-radius:12px;text-align:center;color:#707670;font-size:11px}
      .kcv2-team{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}.kcv2-team-group{border:1px solid #e0dcd3;border-radius:12px;padding:10px;background:#fbfaf6}.kcv2-team-group h4{margin:0 0 7px;font-size:11px}.kcv2-team-group ul{margin:0;padding-left:16px}.kcv2-team-group li{font-size:10.5px;line-height:1.4;margin:4px 0}.kcv2-team-group.regie{background:#fff7e8}.kcv2-team-group.nachtrag{background:#eef3f8}.kcv2-team-group.nachtrag-regie{background:#f6eef7}.kcv2-team-empty{font-size:10px;color:#8a8e8a}
      .kcv2-savebar{position:sticky;bottom:8px;display:flex;align-items:center;gap:9px;justify-content:flex-end;padding:10px 12px;border:1px solid #d8d3c9;border-radius:13px;background:rgba(255,255,255,.95);box-shadow:0 10px 28px rgba(23,33,27,.12);backdrop-filter:blur(8px)}.kcv2-savebar .msg{margin-right:auto;font-size:11px;color:#2f7d4a}.kcv2-savebar button{min-height:40px;border:1px solid #2f7d4a;border-radius:10px;background:#2f7d4a;color:#fff;padding:9px 13px;font-weight:900;cursor:pointer}.kcv2-savebar button:disabled{opacity:.55;cursor:wait}
      .kcv2-economy-flow{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:7px}.kcv2-e-step{background:#f8f6f0;border:1px solid #e2ded5;border-radius:11px;padding:10px}.kcv2-e-step small{display:block;color:#707670;font-size:9px}.kcv2-e-step strong{display:block;font-size:14px;margin-top:3px}.kcv2-e-step.main{background:#eef6ef;border-color:#cde0d1}
      @media(max-width:1000px){.kcv2-top{grid-template-columns:1fr}.kcv2-summary{grid-template-columns:1fr 1fr}.kcv2-team{grid-template-columns:1fr 1fr}.kcv2-economy-flow{grid-template-columns:1fr 1fr 1fr}}
      @media(max-width:650px){.kcv2-settings{grid-template-columns:1fr}.kcv2-summary{grid-template-columns:1fr 1fr}.kcv2-team{grid-template-columns:1fr}.kcv2-economy-flow{grid-template-columns:1fr 1fr}.kcv2-savebar{bottom:4px}.kcv2-savebar .msg{display:none}}
    `;document.head.appendChild(s);
  }

  function blankCalculation(job){
    const c=job?.calculation||{};
    return {version:1,parseVersion:1,sourceType:"pdf",sourceDocument:null,orderNo:"",projectNo:"",documentDate:"",customer:"",subject:job?.name||"",netTotal:num(job?.contractAmount??c.contractAmount),vatAmount:0,grossTotal:0,materialPercent:num(job?.materialPercent??c.materialPercent),billingRate:num(job?.billingRate??c.billingRate),rawText:"",positions:[],updatedAt:null};
  }
  function derive(calc){
    const allRows=Array.isArray(calc?.positions)?calc.positions:[],rows=allRows.filter(row=>row.calcIncluded!==false);
    const sum=fn=>rows.reduce((s,r)=>s+(fn(r)?num(r.amount):0),0);
    const original=allRows.filter(row=>!row.addToContract),baseNet=original.some(row=>row.alternative||row.calcIncluded===false)?rows.filter(row=>!row.addToContract).reduce((sum,row)=>sum+num(row.amount),0):num(calc?.netTotal),added=sum(r=>r.addToContract),legacyNachtragRegie=num(calc?.legacyNachtragRegieAmount),contract=baseNet+added+legacyNachtragRegie;
    const regie=sum(r=>r.kind==="regie"||r.kind==="nachtrag_regie")+legacyNachtragRegie;
    const external=sum(r=>r.kind==="fremdleistung");
    const other=sum(r=>r.kind==="sonstiges");
    const fixed=Math.max(0,contract-regie-external-other);
    const pct=Math.min(100,num(calc?.materialPercent));
    const material=fixed*pct/100,labor=Math.max(0,fixed-material),rate=num(calc?.billingRate),fixedTarget=rate?labor/rate:0;
    const plannedRegie=rows.reduce((s,r)=>s+((["regie","nachtrag_regie"].includes(r.kind))?num(r.plannedHours):0),0);
    const target=fixedTarget+plannedRegie;
    return {baseNet,added,legacyNachtragRegie,contract,regie,external,other,fixed,pct,material,labor,rate,fixedTarget,target,plannedRegie};
  }

  function installTab(){
    const tabs=document.querySelector(".bk-tabs"),hub=document.getElementById("bkHub");if(!tabs||!hub)return false;
    if(!tabs.querySelector('[data-bk-tab="calculation"]')){
      const btn=document.createElement("button");btn.type="button";btn.dataset.bkTab="calculation";btn.textContent="Kalkulation";
      const economy=tabs.querySelector('[data-bk-tab="economy"]');economy?tabs.insertBefore(btn,economy):tabs.appendChild(btn);
      btn.addEventListener("click",()=>selectTab());
    }
    if(!hub.querySelector('[data-bk-panel="calculation"]')){
      const panel=document.createElement("section");panel.className="bk-panel";panel.dataset.bkPanel="calculation";panel.innerHTML='<div id="kcv2Host" class="bk-loading">Kalkulation wird geladen …</div>';
      const economyPanel=hub.querySelector('[data-bk-panel="economy"]');economyPanel?hub.insertBefore(panel,economyPanel):hub.appendChild(panel);
    }
    return true;
  }
  function selectTab(){
    document.querySelectorAll("[data-bk-tab]").forEach(b=>b.classList.toggle("active",b.dataset.bkTab==="calculation"));
    document.querySelectorAll("[data-bk-panel]").forEach(p=>p.classList.toggle("active",p.dataset.bkPanel==="calculation"));
  }

  async function loadJob(id){
    const serial=++loadSerial;currentJobId=String(id||"");if(!currentJobId)return;
    if(!installTab()){setTimeout(()=>loadJob(id),180);return}
    const host=document.getElementById("kcv2Host");if(host){host.className="bk-loading";host.textContent="Kalkulation wird geladen …"}
    try{
      const [jobsData,calcData]=await Promise.all([api("/admin/api/jobs"),api(`/admin/api/job/${encodeURIComponent(currentJobId)}/order-calculation`)]);
      if(serial!==loadSerial)return;
      currentJob=(jobsData.jobs||[]).find(j=>String(j.jobId)===currentJobId)||null;
      calculation=calcData.calculation||blankCalculation(currentJob);
      if(!calculation.billingRate)calculation.billingRate=num(currentJob?.calculation?.billingRate||currentJob?.billingRate);
      if(!calculation.materialPercent)calculation.materialPercent=num(currentJob?.materialPercent||currentJob?.calculation?.materialPercent);
      calculation.legacyNachtragRegieAmount=num(currentJob?.calculation?.legacyNachtragRegieAmount);
      pendingFile=null;wwOffers=[];wwOfferIndex=0;wwOfferError="";render();loadWwOffers(serial);installEconomyObserver();setTimeout(patchEconomy,80);
    }catch(error){if(host){host.className="bk-placeholder";host.textContent="Kalkulation konnte nicht geladen werden: "+error.message}}
  }

  function sourceHtml(){
    const src=calculation?.sourceDocument;
    if(!src)return '<div class="kcv2-muted">Noch kein Auftrags-PDF gespeichert. Das PDF wird beim Speichern zur Baustelle gelegt.</div>';
    return `<div class="kcv2-source"><strong>📄 ${esc(src.name||'Auftrag.pdf')}</strong><a href="${esc(tokenUrl(`/admin/api/job/${encodeURIComponent(currentJobId)}/order-document`))}" target="_blank" rel="noopener">PDF öffnen</a><span class="kcv2-muted">${src.importedAt?new Date(src.importedAt).toLocaleString('de-AT'):''}</span></div>`;
  }
  function wwOfferHtml(){
    if(wwOfferError)return `<div class="kcv2-ww"><div class="kcv2-muted">WW-Angebot derzeit nicht erreichbar: ${esc(wwOfferError)}</div></div>`;
    if(!wwOffers.length)return '<div class="kcv2-ww"><div class="kcv2-muted">Suche Angebot direkt in WinWorker …</div></div>';
    const selected=wwOffers[wwOfferIndex]||wwOffers[0];
    const offerLabel=x=>(/Nachtragsangebot/i.test(String(x.path||''))?'Nachtragsangebot':'Angebot')+' · '+String(x.filename||x.bookNumber||'PDF');
    return `<div class="kcv2-ww"><div class="kcv2-ww-head"><strong>✓ Angebot in WinWorker gefunden</strong>${wwOffers.length>1?`<select id="kcv2WwSelect">${wwOffers.map((x,i)=>`<option value="${i}" ${i===wwOfferIndex?'selected':''}>${esc(offerLabel(x))}</option>`).join('')}</select>`:''}<button id="kcv2WwShow" type="button">PDF anzeigen</button><button id="kcv2WwImport" class="primary" type="button">Positionen übernehmen</button></div><div class="kcv2-muted" style="margin-top:6px">${esc(offerLabel(selected))}</div><div id="kcv2WwPreview"></div></div>`;
  }
  async function loadWwOffers(serial){
    if(!/^\d+$/.test(currentJobId)){wwOfferError="Dieser Akte ist keine numerische WinWorker-Nummer zugeordnet";render();return}
    try{
      const bill=await brainJson('/api/outgoing/project-billing',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({projectNumber:currentJobId})});
      const projectIndex=Number(bill?.billing?.projectIndex||0);if(!projectIndex)throw new Error('Projekt in WinWorker nicht eindeutig gefunden');
      const docs=await brainJson('/project/documents?projectIndex='+encodeURIComponent(projectIndex));
      if(serial!==loadSerial)return;
      const found=(docs.documents||[]).filter(x=>x.pdfFound&&x.path&&String(x.documentType||x.dokumenttyp)==='Angebot').sort((a,b)=>String(a.filename||'').localeCompare(String(b.filename||'')));
      const latestByDocument=new Map();for(const item of found)latestByDocument.set(String(item.filename||'').replace(/\s*\([^)]*\)\.pdf$/i,''),item);wwOffers=[...latestByDocument.values()].sort((a,b)=>String(a.documentDate||a.printDate||'').localeCompare(String(b.documentDate||b.printDate||''))||String(a.filename||'').localeCompare(String(b.filename||'')));
      if(!wwOffers.length)wwOfferError='Kein Angebots-PDF im WinWorker-Archiv gefunden';
    }catch(error){if(serial!==loadSerial)return;wwOfferError=error.message}
    render();
  }
  async function fetchWwOfferFile(item){const r=await brainResponse('/pdf?path='+encodeURIComponent(item?.path||''));const blob=await r.blob();return new File([blob],item?.filename||'WinWorker-Angebot.pdf',{type:'application/pdf',lastModified:Date.now()})}
  function options(kind){return Object.entries(KINDS).map(([key,label])=>`<option value="${key}" ${key===kind?'selected':''}>${esc(label)}</option>`).join('')}
  function positionRows(){
    const rows=calculation?.positions||[];if(!rows.length)return '<div class="kcv2-empty">Noch keine Positionen. Auftrag oben hineinziehen oder einen Nachtrag anlegen.</div>';
    const includedRows=rows.filter(row=>row.calcIncluded!==false),amountTotal=includedRows.reduce((sum,row)=>sum+num(row.amount),0),regieHoursTotal=includedRows.reduce((sum,row)=>sum+(["regie","nachtrag_regie"].includes(row.kind)?num(row.plannedHours):0),0),sumLabel=rows.length===includedRows.length?'Summe Positionen':'Summe Positionen · ohne Alternativen';
    return `<div class="kcv2-table-wrap"><table class="kcv2-table"><thead><tr><th>Pos.</th><th style="width:160px">Art</th><th>Kurztext für Team</th><th style="width:120px" class="num">Betrag</th><th style="width:90px" class="num">Regie h</th><th style="width:70px">MA</th><th style="width:35px"></th></tr></thead><tbody>${rows.map((r,i)=>`<tr data-index="${i}"><td><div class="kcv2-pos">${esc(r.number||r.titleNo||('P'+(i+1)))}</div>${r.needsReview?'<span class="kcv2-review">prüfen</span>':''}${r.alternative?'<span class="kcv2-review">Alternative</span>':''}</td><td><select data-field="kind">${options(r.kind)}</select></td><td><input data-field="shortText" value="${esc(r.shortText||r.title||'')}" title="${esc(r.description||'')}"></td><td><input data-field="amount" type="number" step="0.01" min="0" value="${num(r.amount)}"></td><td><input data-field="plannedHours" type="number" step="0.25" min="0" value="${num(r.plannedHours)}"></td><td style="text-align:center"><input data-field="employeeVisible" type="checkbox" ${r.employeeVisible!==false?'checked':''}></td><td><button class="kcv2-delete" data-delete type="button" title="Position entfernen">×</button></td></tr>`).join('')}</tbody><tfoot><tr><th id="kcv2PositionSumLabel" colspan="3">${sumLabel}</th><th id="kcv2PositionAmountTotal" class="num sum-value">${money(amountTotal)}</th><th id="kcv2PositionHoursTotal" class="num sum-value">${hours(regieHoursTotal)}</th><th colspan="2"></th></tr></tfoot></table></div>`;
  }
  function teamGroup(title,klass,kind){
    const rows=(calculation?.positions||[]).filter(r=>r.employeeVisible!==false&&r.calcIncluded!==false&&r.kind===kind);
    return `<div class="kcv2-team-group ${klass}"><h4>${esc(title)}</h4>${rows.length?`<ul>${rows.map(r=>`<li>${esc(r.shortText||r.title||r.description||'Position')}${num(r.plannedHours)&&["regie","nachtrag_regie"].includes(kind)?` · <strong>${esc(hours(r.plannedHours))}</strong>`:''}</li>`).join('')}</ul>`:'<div class="kcv2-team-empty">–</div>'}</div>`;
  }
  function teamHtml(){return `${teamGroup('Auftrag','', 'auftrag')}${teamGroup('Regie','regie','regie')}${teamGroup('Nachtrag Auftrag','nachtrag','nachtrag_auftrag')}${teamGroup('Nachtrag Regie','nachtrag-regie','nachtrag_regie')}`}

  function render(){
    const host=document.getElementById("kcv2Host");if(!host||!calculation)return;host.className="";
    host.innerHTML=`<div class="kcv2-shell">
      <div class="kcv2-top">
        <div class="kcv2-card"><h3>Auftrag / Angebot</h3><label id="kcv2Drop" class="kcv2-drop"><input id="kcv2File" type="file" accept="application/pdf,.pdf"><div><strong>PDF hier hineinziehen</strong><span>KRISTINE liest Positionen, Regie, Beträge und macht einen ersten Vorschlag.</span></div></label><div id="kcv2ParseStatus" class="kcv2-status"></div><div style="margin-top:10px">${sourceHtml()}</div>${wwOfferHtml()}</div>
        <div class="kcv2-card"><h3>Grundlage</h3><div class="kcv2-muted">Wir starten bewusst einfach. Materialanteil und Satz bleiben korrigierbar; Positionen kommen aus dem echten Auftrag.</div><div class="kcv2-settings"><div class="kcv2-field"><label>Auftrag netto lt. PDF</label><input id="kcv2Net" type="number" step="0.01" min="0" value="${num(calculation.netTotal)}"></div><div class="kcv2-field"><label>Materialanteil % fixer Auftrag</label><input id="kcv2Material" type="number" step="0.1" min="0" max="100" value="${num(calculation.materialPercent)}"></div><div class="kcv2-field"><label>Kalkulationssatz €/h</label><input id="kcv2Rate" type="number" step="0.01" min="0" value="${num(calculation.billingRate)}"></div></div><div class="kcv2-muted" style="margin-top:9px">${calculation.orderNo?`Auftrag ${esc(calculation.orderNo)} · `:''}${calculation.projectNo?`Projekt ${esc(calculation.projectNo)} · `:''}${esc(calculation.subject||currentJob?.name||'')}</div></div>
      </div>
      <div class="kcv2-card"><div class="kcv2-section-head"><h3>Kalkulationsweg · Einzelakte ${esc(currentJobId)}</h3><span class="kcv2-muted">Regie und Nachtrag Regie laufen getrennt von den fixen Auftragsstunden.</span></div><div class="kcv2-summary"><div class="kcv2-kpi"><span>Auftrag inkl. Nachträge</span><strong id="kcv2SumContract">–</strong></div><div class="kcv2-kpi warn"><span>Regie separat</span><strong id="kcv2SumRegie">–</strong></div><div class="kcv2-kpi"><span>Fremdleistung</span><strong id="kcv2SumExternal">–</strong></div><div class="kcv2-kpi"><span>Fahrt / Sonstiges</span><strong id="kcv2SumOther">–</strong></div><div class="kcv2-kpi emph"><span>KRISTA fixer Auftrag</span><strong id="kcv2SumFixed">–</strong></div><div class="kcv2-kpi"><span>Material</span><strong id="kcv2SumMaterial">–</strong></div><div class="kcv2-kpi"><span>Lohnanteil</span><strong id="kcv2SumLabor">–</strong></div><div class="kcv2-kpi emph"><span>Sollstunden</span><strong id="kcv2SumHours">–</strong></div></div></div>
      <div class="kcv2-card"><div class="kcv2-section-head"><div><h3>Positionen</h3><div class="kcv2-muted">Die Kurztexte werden gleichzeitig zur Mitarbeiteransicht. Preise sieht die Mannschaft nicht.</div></div><div class="kcv2-actions"><button id="kcv2AddOrder" type="button">+ Nachtrag Auftrag</button><button id="kcv2AddRegie" class="regie" type="button">+ Nachtrag Regie</button></div></div><div id="kcv2Rows">${positionRows()}</div></div>
      <div class="kcv2-card"><div class="kcv2-section-head"><div><h3>Vorschau für die Mannschaft</h3><div class="kcv2-muted">Genau diese vier Blöcke können die Mitarbeiter in KRISTINE GO sehen – ohne Preise.</div></div></div><div id="kcv2Team" class="kcv2-team">${teamHtml()}</div></div>
      <div class="kcv2-savebar"><span id="kcv2SaveMsg" class="msg"></span><button id="kcv2Plan" type="button">Auftrag einplanen</button><button id="kcv2Save" type="button">Kalkulation übernehmen</button></div>
    </div>`;
    bind();refreshNumbers();
  }

  function bind(){
    const drop=document.getElementById("kcv2Drop"),file=document.getElementById("kcv2File");
    file.onchange=()=>file.files?.[0]&&handlePdf(file.files[0]);
    ["dragenter","dragover"].forEach(type=>drop.addEventListener(type,e=>{e.preventDefault();drop.classList.add("drag")}));
    ["dragleave","drop"].forEach(type=>drop.addEventListener(type,e=>{e.preventDefault();drop.classList.remove("drag")}));
    drop.addEventListener("drop",e=>{const f=e.dataTransfer?.files?.[0];if(f)handlePdf(f)});
    document.getElementById("kcv2Net").oninput=e=>{calculation.netTotal=num(e.target.value);refreshNumbers()};
    document.getElementById("kcv2Material").oninput=e=>{calculation.materialPercent=Math.min(100,num(e.target.value));refreshNumbers()};
    document.getElementById("kcv2Rate").oninput=e=>{calculation.billingRate=num(e.target.value);refreshNumbers()};
    document.getElementById("kcv2AddOrder").onclick=()=>addNachtrag("nachtrag_auftrag");
    document.getElementById("kcv2AddRegie").onclick=()=>addNachtrag("nachtrag_regie");
    document.getElementById("kcv2Save").onclick=save;
    document.getElementById("kcv2Plan").onclick=openContractPlanning;
    document.getElementById("kcv2WwSelect")?.addEventListener('change',e=>{wwOfferIndex=Number(e.target.value)||0;if(wwPdfObjectUrl){URL.revokeObjectURL(wwPdfObjectUrl);wwPdfObjectUrl=''}render()});
    document.getElementById("kcv2WwShow")?.addEventListener('click',async e=>{const button=e.currentTarget,preview=document.getElementById('kcv2WwPreview');if(preview?.querySelector('iframe')){preview.innerHTML='';return}button.disabled=true;try{const file=await fetchWwOfferFile(wwOffers[wwOfferIndex]);if(wwPdfObjectUrl)URL.revokeObjectURL(wwPdfObjectUrl);wwPdfObjectUrl=URL.createObjectURL(file);preview.innerHTML=`<iframe src="${esc(wwPdfObjectUrl)}" title="WinWorker-Angebot"></iframe>`}catch(error){preview.innerHTML=`<div class="kcv2-status error">${esc(error.message)}</div>`}finally{button.disabled=false}});
    document.getElementById("kcv2WwImport")?.addEventListener('click',async e=>{const button=e.currentTarget;button.disabled=true;try{await handlePdf(await fetchWwOfferFile(wwOffers[wwOfferIndex]))}catch(error){const status=document.getElementById('kcv2ParseStatus');if(status){status.textContent=error.message;status.className='kcv2-status error'}}finally{button.disabled=false}});
    bindRows();
  }
  function bindRows(){
    document.querySelectorAll("#kcv2Rows tr[data-index]").forEach(tr=>{
      const i=Number(tr.dataset.index),row=calculation.positions[i];if(!row)return;
      tr.querySelectorAll("[data-field]").forEach(input=>input.addEventListener(input.tagName==="SELECT"?"change":"input",()=>{
        const field=input.dataset.field;
        if(field==="kind"){row.kind=input.value;row.needsReview=false;const badge=tr.querySelector('.kcv2-review');if(badge)badge.remove()}
        else if(field==="amount"||field==="plannedHours")row[field]=num(input.value);
        else if(field==="employeeVisible")row[field]=!!input.checked;
        else row[field]=input.value;
        refreshNumbers();
      }));
      tr.querySelector("[data-delete]").onclick=()=>{calculation.positions.splice(i,1);render()};
    });
  }
  function addNachtrag(kind){
    const n=(calculation.positions||[]).filter(r=>r.addToContract).length+1;
    calculation.positions.push({id:`nachtrag_${Date.now()}`,number:`N${n}`,titleNo:"N",title:KINDS[kind],shortText:"",description:"",amount:0,plannedHours:0,kind,suggestedKind:"",needsReview:false,employeeVisible:true,addToContract:true,source:"manual"});
    render();const rows=document.querySelectorAll('#kcv2Rows tr[data-index]');const last=rows[rows.length-1];last?.querySelector('[data-field="shortText"]')?.focus();
  }
  function refreshNumbers(){
    const d=derive(calculation);const set=(id,v)=>{const e=document.getElementById(id);if(e)e.textContent=v};
    set("kcv2SumContract",money(d.contract));set("kcv2SumRegie",`${money(d.regie)} · ${hours(d.plannedRegie)}`);set("kcv2SumExternal",money(d.external));set("kcv2SumOther",money(d.other));set("kcv2SumFixed",money(d.fixed));set("kcv2SumMaterial",`${money(d.material)} · ${d.pct.toLocaleString('de-AT',{maximumFractionDigits:1})} %`);set("kcv2SumLabor",money(d.labor));set("kcv2SumHours",hours(d.target));
    const includedRows=(calculation.positions||[]).filter(row=>row.calcIncluded!==false);set("kcv2PositionSumLabel",includedRows.length===(calculation.positions||[]).length?'Summe Positionen':'Summe Positionen · ohne Alternativen');set("kcv2PositionAmountTotal",money(includedRows.reduce((sum,row)=>sum+num(row.amount),0)));set("kcv2PositionHoursTotal",hours(includedRows.reduce((sum,row)=>sum+(["regie","nachtrag_regie"].includes(row.kind)?num(row.plannedHours):0),0)));
    const team=document.getElementById("kcv2Team");if(team)team.innerHTML=teamHtml();
  }

  function euroValue(value){const n=Number(String(value||"").replace(/\./g,"").replace(",","."));return Number.isFinite(n)?n:0}
  function classify(title,description){
    const hay=`${title||''} ${description||''}`.toLowerCase();
    if(/regiearbeiten|nach tatsächlichem aufwand|nach tatsaechlichem aufwand/.test(hay))return {kind:"regie",suggestedKind:"regie",needsReview:false};
    if(/fahrtkosten|fahrtkostenpauschale/.test(hay))return {kind:"sonstiges",suggestedKind:"sonstiges",needsReview:false};
    if(/gerüst|geruest|stahlrohrgerüst|stahlrohrgeruest/.test(hay))return {kind:"fremdleistung",suggestedKind:"fremdleistung",needsReview:true};
    return {kind:"auftrag",suggestedKind:"",needsReview:false};
  }
  function cleanLead(value){return String(value||"").replace(/\s+/g," ").replace(/\s+\d[\d.]*,\d{2}(?:\s+\d[\d.]*,\d{2})*\s*$/," ").trim().slice(0,220)}
  function parseText(text,file){
    const lines=String(text||"").split(/\r?\n/).map(x=>x.replace(/\s+/g," ").trim()).filter(Boolean),whole=lines.join("\n");
    const lastAmount=line=>{const m=String(line||"").match(/(\d[\d.]*,\d{2})\s*$/);return m?euroValue(m[1]):0};
    const totalLine=re=>lastAmount(lines.find(line=>re.test(line)));
    const orderNo=(whole.match(/^Nr\.?\s*:\s*([A-Za-z0-9_-]+)/m)||whole.match(/Auftragssteuerung[\s\S]{0,90}?(?:Nr\.?\s*:?)?\s*(\d{6,})/i)||[])[1]||"";
    const projectNo=(whole.match(/Projekt\s*:\s*([A-Za-z0-9_-]+)/i)||[])[1]||"";
    const netTotal=totalLine(/^Nettosumme\b/i),vatAmount=totalLine(/^(?:\d+(?:[.,]\d+)?\s*%\s*)?(?:USt|MwSt|Umsatzsteuer)\b/i),grossTotal=totalLine(/^Bruttosumme\b/i);
    const pricePair=line=>String(line||"").match(/\s(\d[\d.]*,\d{2})\s+(\(?\s*\d[\d.]*,\d{2}\s*\)?)\s*$/);
    const flatStart=/^(\d{1,4}(?:\.\d{1,4}){0,3}\.?)\s+(\d[\d.]*(?:,\d+)?)\s+(m²|m2|m³|m3|m|lfm|Std\.?|h|VE|Stk\.?|Stück|Stueck|PA|Psch\.?|Pausch\.?|pauschal|Monat(?:e)?|Tag(?:e)?|Woche(?:n)?|kg|l)\s+(.+)$/i;
    const isAwardLv=lines.some(line=>/AUFTRAGS-LEISTUNGSVERZEICHNIS/i.test(line.replace(/\s/g,""))) && /^Zwischensumme netto\b/im.test(whole);
    const lvPosition=/^(\d+(?:\.\d+){2}[A-Z])\s+(?:Z\s+)?(.+?)\s+([\d.]+,\d{2})\s+(M1|M2|M3|ST|HR)$/i;
    const lvPrice=/\bEP:\s*([\d. ]+,\d{2})\s+PP:\s*([\d. ]+,\d{2})\s*$/i;
    const lvRows=[];
    if(isAwardLv){
      for(const [index,line] of lines.entries()){
        const position=line.match(lvPosition);
        if(!position)continue;
        const price=lines[index+1]?.match(lvPrice);
        if(!price)throw new Error("Einzelpreis oder Positionspreis fehlt bei "+position[1]+".");
        const [,number,shortText,qty,unitCode]=position;
        const unit=({M1:"m",M2:"m²",M3:"m³",ST:"Stk",HR:"h"})[unitCode.toUpperCase()];
        const quantity=euroValue(qty),unitPrice=euroValue(price[1].replace(/ /g,"")),amount=euroValue(price[2].replace(/ /g,""));
        const kind=/^Regiestunde/i.test(shortText)?"regie":classify("",shortText).kind;
        lvRows.push({id:"pdf_"+number.replace(/\./g,"_"),number,shortText,description:shortText,quantity,unit,unitPrice,amount,plannedHours:kind==="regie"&&unit==="h"?quantity:0,kind,calcIncluded:true,employeeVisible:true,addToContract:false,source:"pdf"});
      }
      const subtotal=totalLine(/^Zwischensumme netto\b/i),total=lvRows.reduce((sum,row)=>sum+row.amount,0);
      if(!lvRows.length||Math.abs(total-subtotal)>0.005)throw new Error("Die erkannten Positionen ergeben nicht die Netto-Zwischensumme des Werkvertrags.");
    }
    let currentTitleNo="",currentTitle="",current=null;const positions=[];
    const finalize=()=>{
      if(!current)return;
      const description=current.parts.join(" ").replace(/\s+/g," ").trim(),priced=current.parts.map(pricePair).find(Boolean);
      const values=description.match(/\d[\d.]*,\d{2}/g)||[],amount=priced?euroValue(priced[2].replace(/[()\s]/g,"")):values.length?euroValue(values[values.length-1]):0;
      const quantity=current.quantity??0,unit=current.unit||"",unitPrice=priced?euroValue(priced[1]):quantity>0?amount/quantity:0;
      const alternative=/\bAlternativ(?:position|e)?\b|\bEventualposition\b/i.test(description)||!!priced?.[2].includes("(");
      const hm=description.match(/(\d+(?:[.,]\d+)?)\s*Std\b/i),plannedHours=/^(Std\.?|h)$/i.test(unit)?quantity:hm?Number(hm[1].replace(",","."))||0:0,cls=classify(currentTitle,description);
      const cleanPart=part=>cleanLead(String(part||"").replace(pricePair(part)?.[0]||/$^/,""));
      let shortText=cleanPart(current.lead||current.parts[0]||currentTitle);
      if(/^Alternativ(?:e)?\b.*:\s*$/i.test(shortText))shortText=cleanPart(current.parts.slice(1).find(part=>!/^\d/.test(part))||shortText);
      positions.push({id:`pdf_${orderNo?orderNo+"_":""}${current.number.replace(/[^A-Za-z0-9]/g,"_")}_${positions.length+1}`,number:current.number,titleNo:currentTitleNo,title:currentTitle,shortText,description,quantity,unit,unitPrice,amount,plannedHours,kind:cls.kind,suggestedKind:cls.suggestedKind,needsReview:cls.needsReview,alternative,calcIncluded:!alternative,employeeVisible:true,addToContract:false,source:"pdf"});
      current=null;
    };
    for(const line of isAwardLv?[]:lines){
      if(/^(Titelzusammenstellung\s*:?|Nettosumme\b|Bruttosumme\b)/i.test(line)){finalize();break}
      const title=line.match(/^Titel\s+(\d+)\s+(.+)$/i);if(title){finalize();currentTitleNo=title[1];currentTitle=title[2].replace(/\s+\d[\d.]*,\d{2}\s*$/," ").trim();continue}
      const flat=line.match(flatStart),nested=line.match(/^(\d{1,4}(?:\.\d{1,4}){1,3})\s+(.+)$/);
      if(flat){finalize();current={number:flat[1],quantity:euroValue(flat[2]),unit:flat[3].replace(/\.$/,""),lead:flat[4],parts:[`${flat[2]} ${flat[3]} ${flat[4]}`]};continue}
      if(nested){finalize();current={number:nested[1],parts:[nested[2]]};continue}
      if(current&&/^Summe\b/i.test(line)){finalize();continue}
      if(current&&!/^(Pos\s+Menge\b|Sparkasse\b|Farben Krista\b|Feldkircherstraße\b|\[?(?:Auftragssteuerung|Angebot|Auftragsbestätigung)\b|[-–]\s*\d+\s*[-–]$)/i.test(line))current.parts.push(line);
    }
    finalize();
    if(!positions.length){
      const start=lines.findIndex(x=>/^Titelzusammenstellung/i.test(x));if(start>=0){for(const line of lines.slice(start+1)){if(/^Nettosumme/i.test(line))break;const m=line.match(/^(\d{1,2})\s+(.+?)\s+(\d[\d.]*,\d{2})$/);if(!m)continue;const cls=classify(m[2],m[2]);positions.push({id:`title_${m[1]}`,number:m[1],titleNo:m[1],title:m[2],shortText:cleanLead(m[2]),description:m[2],amount:euroValue(m[3]),plannedHours:0,kind:cls.kind,suggestedKind:cls.suggestedKind,needsReview:cls.needsReview||/gerüst|geruest/i.test(m[2]),employeeVisible:true,addToContract:false,source:"pdf-title"})}}
    }
    if(isAwardLv)positions.push(...lvRows);
    const basename=String(file?.name||"").replace(/\.pdf$/i,"").replace(/^Auftragssteuerung\s*/i,"").trim();
    return {...blankCalculation(currentJob),orderNo,projectNo,subject:currentJob?.name||basename,netTotal:(isAwardLv&&(totalLine(/^Auftragssumme ermäßigt\b/i)||totalLine(/^Zwischensumme netto\b/i)))||netTotal||positions.filter(row=>row.calcIncluded!==false).reduce((sum,row)=>sum+num(row.amount),0),vatAmount,grossTotal,rawText:whole.slice(0,60000),positions,sourceDocument:calculation?.sourceDocument||null,billingRate:num(calculation?.billingRate||currentJob?.calculation?.billingRate),materialPercent:num(calculation?.materialPercent||currentJob?.materialPercent),legacyNachtragRegieAmount:num(calculation?.legacyNachtragRegieAmount||currentJob?.calculation?.legacyNachtragRegieAmount),parseVersion:2};
  }

  function loadPdfJs(){
    if(window.pdfjsLib)return Promise.resolve(window.pdfjsLib);
    if(window.__kcv2PdfPromise)return window.__kcv2PdfPromise;
    window.__kcv2PdfPromise=new Promise((resolve,reject)=>{
      const script=document.createElement("script");script.src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";script.onload=()=>{if(!window.pdfjsLib)return reject(new Error("PDF-Leser konnte nicht gestartet werden."));window.pdfjsLib.GlobalWorkerOptions.workerSrc="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";resolve(window.pdfjsLib)};script.onerror=()=>reject(new Error("PDF-Leser konnte nicht geladen werden."));document.head.appendChild(script);
    });return window.__kcv2PdfPromise;
  }
  async function extractPdf(file){
    const pdfjs=await loadPdfJs(),data=new Uint8Array(await file.arrayBuffer()),doc=await pdfjs.getDocument({data}).promise,pages=[];
    for(let p=1;p<=doc.numPages;p++){
      const page=await doc.getPage(p),content=await page.getTextContent();
      const items=(content.items||[]).filter(x=>String(x.str||"").trim()).map(x=>({str:String(x.str||"").trim(),x:Number(x.transform?.[4]||0),y:Number(x.transform?.[5]||0)})).sort((a,b)=>Math.abs(a.y-b.y)>2?b.y-a.y:a.x-b.x);
      const lines=[];let row=[],lastY=null;for(const item of items){if(lastY!==null&&Math.abs(item.y-lastY)>2){lines.push(row.sort((a,b)=>a.x-b.x).map(x=>x.str).join(" "));row=[]}row.push(item);lastY=item.y}if(row.length)lines.push(row.sort((a,b)=>a.x-b.x).map(x=>x.str).join(" "));pages.push(lines.join("\n"));
    }
    return pages.join("\n");
  }
  function openContractPlanning(){
    window.KristaContractPlanning?.open({jobId:currentJobId,label:currentJob?.name||calculation?.subject,calc:derive(calculation),source:calculation?.rawText,api});
  }
  async function handlePdf(file){
    const status=document.getElementById("kcv2ParseStatus");if(!/\.pdf$/i.test(file.name)){status.textContent="Bitte ein PDF verwenden.";status.className="kcv2-status error";return}
    const jobId=currentJobId,generation=loadSerial;
    status.textContent="PDF wird gelesen …";status.className="kcv2-status";
    try{
      const text=await extractPdf(file),parsed=parseText(text,file);
      if(jobId!==currentJobId||generation!==loadSerial)return;
      if(!parsed.positions.length)throw new Error("Keine Positionen erkannt. Die bisherige Kalkulation bleibt erhalten.");
      calculation=parsed;pendingFile=file;
      document.dispatchEvent(new CustomEvent("krista:order-pdf-parsed",{detail:{jobId:currentJobId,positions:calculation.positions}}));
      render();
      const alternatives=parsed.positions.filter(row=>row.alternative).length,nextStatus=document.getElementById("kcv2ParseStatus");
      if(window.KristaContractPlanning?.windowsIn(text).length)openContractPlanning();
      if(nextStatus)nextStatus.textContent=`✓ ${parsed.positions.length} Positionen erkannt aus ${file.name}${alternatives?` · ${alternatives} Alternativen zunächst nicht eingerechnet`:""} · Mit „Kalkulation übernehmen“ speichern`;
    }catch(error){if(jobId!==currentJobId||generation!==loadSerial)return;status.textContent="PDF konnte nicht übernommen werden: "+error.message;status.className="kcv2-status error"}
  }

  function fileBase64(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result||"").split(",")[1]||"");reader.onerror=()=>reject(reader.error||new Error("Datei konnte nicht gelesen werden."));reader.readAsDataURL(file)})}

  async function save(){
    const button=document.getElementById("kcv2Save"),msg=document.getElementById("kcv2SaveMsg"),id=currentJobId,generation=loadSerial,grid=window.KristaCalculationGridV2,snapshot=grid?.snapshotForSave?.(id),next=JSON.parse(JSON.stringify(calculation)),file=pendingFile;button.disabled=true;msg.textContent="Speichert …";
    if(snapshot)next.positions=next.positions.map((row,index)=>{const meta=snapshot[index];return meta&&(!meta.positionId||meta.positionId===row.id)?{...row,quantity:num(meta.quantity),unit:String(meta.unit||""),unitPrice:num(meta.unitPrice),calcIncluded:meta.calcIncluded!==false}:row});
    try{
      if(file){const dataBase64=await fileBase64(file);const upload=await api(`/admin/api/job/${encodeURIComponent(id)}/order-document`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fileName:file.name,dataBase64})});next.sourceDocument=upload.sourceDocument||next.sourceDocument}
      const result=await api(`/admin/api/job/${encodeURIComponent(id)}/order-calculation`,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({calculation:next})});
      const saved=result.calculation||next;
      await grid?.persistForJob?.(id,saved.positions||[],snapshot);
      if(id!==currentJobId||generation!==loadSerial)return;
      calculation=saved;calculation.legacyNachtragRegieAmount=num(next.legacyNachtragRegieAmount);pendingFile=null;render();
      const savedMsg=document.getElementById("kcv2SaveMsg");if(savedMsg)savedMsg.textContent="✓ Gespeichert · Positionen, Mengen und Auswahl übernommen · Mitarbeiteransicht aktualisiert";
      setTimeout(()=>{if(id!==currentJobId)return;window.BaustellenKnowledgeHub?.load?.(id);loadJob(id)},450);
    }catch(error){if(id!==currentJobId)return;msg.textContent="Speichern nicht vollständig: "+error.message;msg.style.color="#a84540"}finally{button.disabled=false}
  }

  function patchEconomy(){
    if(!calculation?.updatedAt||window.BaustellenData.memberIds(currentJob).length>1)return;const host=document.getElementById("bkEconomy");if(!host)return;const d=derive(calculation);const sourceBadge=host.querySelector(".bk-source.missing");if(sourceBadge&&calculation.sourceDocument){sourceBadge.classList.remove("missing");sourceBadge.textContent="PDF / Auftrag zugeordnet"}
    const cards=[...host.querySelectorAll(".bk-card.bk-wide")],card=cards.find(x=>/Vom Auftrag zu den Stunden/i.test(x.textContent||"")),live=window.BaustellenLiveHours?.summary?.(currentJobId),actual=num(live?.total??window.BaustellenData.actualHours(currentJob)),billedNet=num(host.dataset.billedNet),billedGross=num(host.dataset.billedGross),draftNet=num(host.dataset.draftNet),draftGross=num(host.dataset.draftGross),invoiceCount=num(host.dataset.invoiceCount),draftCount=num(host.dataset.draftCount),regieMaterialVk=num(host.dataset.regieMaterialVk),regieMaterialEk=num(host.dataset.regieMaterialEk),regieMaterialProfit=regieMaterialVk-regieMaterialEk,fixedMaterialProfit=d.material*.4,totalMaterialProfit=fixedMaterialProfit+regieMaterialProfit,documentNet=billedNet+draftNet,documentGross=billedGross+draftGross,documentCount=invoiceCount+draftCount,signature=`${calculation.updatedAt}|${actual}|${documentNet}|${documentGross}|${documentCount}|${totalMaterialProfit}`;if(!card||card.dataset.kcv2Patch===signature)return;card.dataset.kcv2Patch=signature;
    const progress=d.target?actual/d.target*100:0,invoiceLabel=documentCount===1?"1 Beleg":`${documentCount} Belege`,draftLabel=draftCount?` · ${draftCount} gespeichert, nicht ausgestellt`:"";
    card.innerHTML=`<div class="bk-section-title"><h3>Vom Auftrag zu den Stunden</h3><span class="bk-source">live aus neuer Kalkulation</span></div><div class="kcv2-economy-flow"><div class="kcv2-e-step"><small>Auftrag inkl. Nachträge</small><strong>${money(d.contract)}</strong></div><div class="kcv2-e-step"><small>Regie / Nachtrag</small><strong>${money(d.regie)}</strong></div><div class="kcv2-e-step"><small>Fremdleistung</small><strong>${money(d.external)}</strong></div><div class="kcv2-e-step"><small>Fahrt / Sonstiges</small><strong>${money(d.other)}</strong></div><div class="kcv2-e-step main"><small>KRISTA fixer Auftrag</small><strong>${money(d.fixed)}</strong></div><div class="kcv2-e-step"><small>Materialertrag gesamt</small><strong>${money(totalMaterialProfit)}</strong><small>fix 40 % ${money(fixedMaterialProfit)} + Regie VK−EK ${money(regieMaterialProfit)}</small></div><div class="kcv2-e-step main"><small>Sollstunden gesamt</small><strong>${hours(d.fixedTarget)} + ${hours(d.plannedRegie)} = ${hours(d.target)}</strong><small>Grundkalkulation + Regie / Nachtrag</small></div><div class="kcv2-e-step main"><small>Gespeicherte / ausgestellte Rechnungen</small><strong>${money(documentNet)} netto</strong><small>${invoiceLabel} · ${money(documentGross)} brutto${draftLabel}</small></div></div><div class="bk-progress"><span style="width:${Math.min(100,Math.max(0,progress))}%;background:${progress>100?'#a84540':'#2f7d4a'}"></span></div><div class="bk-note">${progress.toLocaleString('de-AT',{maximumFractionDigits:1})} % der gesamten kalkulierten Sollstunden verbraucht.</div>`;
  }
  function installEconomyObserver(){
    const host=document.getElementById("bkEconomy");if(!host||economyObserver)return;economyObserver=new MutationObserver(()=>queueMicrotask(patchEconomy));economyObserver.observe(host,{childList:true,subtree:true});
  }

  function hookRows(){document.addEventListener("click",e=>{const row=e.target.closest?.(".job-row[data-job]");if(row)setTimeout(()=>loadJob(row.dataset.job),20)},true);window.addEventListener("hashchange",()=>{const id=decodeURIComponent(location.hash.slice(1));if(id)loadJob(id)})}
  function init(){installCss();const wait=()=>{if(!installTab())return setTimeout(wait,150);hookRows();const id=decodeURIComponent(location.hash.slice(1));if(id)setTimeout(()=>loadJob(id),180)};wait()}
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",init,{once:true});else init();
  window.KristaOrderCalculation={version:VERSION,load:loadJob,tab:selectTab,setPositionIncluded(id,included){const row=calculation?.positions?.find(row=>row.id===id);if(row){row.calcIncluded=!!included;refreshNumbers()}}};
})();
