"use strict";
(() => {
  const el=id=>document.getElementById(id),mins=v=>{const m=String(v||"").match(/^(\d{1,2}):(\d{2})$/);return m?+m[1]*60 + +m[2]:0},hm=v=>{const n=Math.max(0,Math.round(+v||0));return `${String(Math.floor(n/60)).padStart(2,"0")}:${String(n%60).padStart(2,"0")}`},signed=v=>`${+v>0?"+":""}${((+v||0)/60).toLocaleString("de-AT",{minimumFractionDigits:2,maximumFractionDigits:2})}`,iso=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`,reportUrl=path=>state.token?`${path}${path.includes("?")?"&":"?"}token=${encodeURIComponent(state.token)}`:path;
  let zaLedger={entries:[],balances:{}},monthClosures=[],reportCache=null,lastPdfUrl="";
  const yesterday=()=>{const d=new Date();d.setDate(d.getDate()-1);return iso(d)},reportTo=to=>String(to||"")<yesterday()?String(to||""):yesterday(),dayList=(from,to)=>{const out=[],last=reportTo(to);if(!from||from>last)return out;for(let d=new Date(`${from}T12:00:00`),end=new Date(`${last}T12:00:00`);d<=end;d.setDate(d.getDate()+1))out.push(iso(d));return out},wd=date=>["So","Mo","Di","Mi","Do","Fr","Sa"][new Date(`${date}T12:00:00`).getDay()],week=date=>{const d=new Date(`${date}T12:00:00`);d.setDate(d.getDate()+4-(d.getDay()||7));const y=new Date(d.getFullYear(),0,1);return Math.ceil((((d-y)/86400000)+1)/7)},eid=e=>String(e.id||e.employeeId||""),pn=e=>String(e.finkzeitPersonnelNumber||e.finkzeitPersonalNumber||e.personalnummerFinkzeit||e.personnelNumber||e.personalNumber||"");
  const modelFor=e=>{const rows=state.bootstrap?.worktimeModels||state.bootstrap?.scheduleModels||[];return rows.find(x=>String(x.id||"")===String(e.worktimeModelId||""))||rows[0]||null};
  const zaBalancesThrough=(cutoff=yesterday())=>{const balances={};for(const row of zaLedger.entries||[]){if(String(row.date||"").slice(0,10)>cutoff)continue;const id=String(row.employeeId||"");balances[id]=(balances[id]||0)+Number(row.minutes||0)}return balances};
  function target(e,date){const model=modelFor(e),d=new Date(`${date}T12:00:00`),w=d.getDay(),factor=model?.configured===true||model?.officeModel||String(model?.id)!=="krista-standard"?1:Math.max(0,+(e.employmentPercent??e.employmentPercentage??e.workPercent??100)||0)/100;if(!model||Number.isNaN(d.getTime()))return 0;if(Array.isArray(model.days)&&model.days.length){const r=model.days[(w+6)%7]||{};return Math.round(+(r.payrollTargetHours??r.shouldHours??r.targetHours??0)*60*factor)}const season=(model.seasons||[]).find(x=>(x.months||[]).includes(d.getMonth()+1)),r=season?.weekdays?.[String(w)]||{};return Math.round(+(r.payrollTargetHours??r.targetHours??0)*60*factor)}
  function absence(id,date){const rows=(state.bootstrap?.assignments||[]).filter(x=>String(x.employeeId)===String(id)&&String(x.date||x.day||"").slice(0,10)===date),types=[["feiertag","Feiertag","holiday"],["zeitausgleich","ZA","za"],["urlaub","Urlaub","vacation"],["krank","Krank","sick"],["arzt","Arzt","doctor"],["sonderurlaub","Sonderurlaub","specialLeave"]];for(const a of rows){const raw=[a.absenceType,a.assignmentType,a.type,a.category,a.status,a.reason,a.jobName,a.name].filter(Boolean).join(" ").toLowerCase(),hit=types.find(([key])=>raw.includes(key));if(hit)return {label:hit[1],field:hit[2]}}return null}
  function segmentAbsence(segments){const types={"900":["Urlaub","vacation"],"901":["Krank","sick"],"902":["Arzt","doctor"],"903":["Schule","school"],"904":["Feiertag","holiday"],"911":["Sonderurlaub","specialLeave"],"930":["ZA","za"]};const hit=segments.map(s=>types[String(s.unproductiveCode||"")]).find(Boolean);return hit?{label:hit[0],field:hit[1]}:null}
  function monthlyWeekRange(from,to){const start=new Date(from+"T12:00:00Z"),end=new Date(reportTo(to)+"T12:00:00Z");start.setUTCDate(start.getUTCDate()-(start.getUTCDay()+6)%7);end.setUTCDate(end.getUTCDate()+6-(end.getUTCDay()+6)%7);return {from:start.toISOString().slice(0,10),to:reportTo(end.toISOString().slice(0,10))}}
  function trim(blocks,cut){const out=blocks.map(x=>({...x}));let rest=cut;for(let i=out.length-1;i>=0&&rest>0;i--){const take=Math.min(rest,out[i].durationMinutes),end=mins(out[i].to)-take;out[i].durationMinutes-=take;out[i].to=`${String(Math.floor(end/60)).padStart(2,"0")}:${String(end%60).padStart(2,"0")}`;rest-=take}return out.filter(x=>x.durationMinutes>0)}
  function allocateZa(days,wanted,isBuak,seed){let rest=Math.max(0,Math.round(wanted));const sundays=days.filter(d=>new Date(`${d.date}T12:00:00`).getDay()===0&&d.actualMinutes>0),saturdays=days.filter(d=>new Date(`${d.date}T12:00:00`).getDay()===6&&d.actualMinutes>60);for(const day of [...sundays,...saturdays]){const isSaturday=new Date(`${day.date}T12:00:00`).getDay()===6,available=Math.max(0,day.actualMinutes-(isSaturday?60:0)),take=Math.min(rest,available);day.zaOldMinutes=take;rest-=take;if(!rest)break}const weekdays=days.filter(day=>{const w=new Date(`${day.date}T12:00:00`).getDay();if(w<1||w>5||day.label)return false;day.zaFloorMinutes=isBuak?(w===5?182:542):362;day.zaAvailableMinutes=Math.max(0,day.actualMinutes-day.zaFloorMinutes);return day.zaAvailableMinutes>0});const hash=[...String(seed)].reduce((s,c)=>(s*31+c.charCodeAt(0))>>>0,0),chunks=[47,23,61,35,52,29,43,67],ordered=weekdays.slice().sort((a,b)=>((hash+ +a.date.slice(-2)*17)%97)-((hash+ +b.date.slice(-2)*17)%97));let round=0;while(rest>0&&ordered.some(d=>d.zaAvailableMinutes>(d.zaOldMinutes||0))){const d=ordered[round%ordered.length],available=d.zaAvailableMinutes-(d.zaOldMinutes||0),take=Math.min(rest,available,chunks[(round+hash)%chunks.length]);if(take)d.zaOldMinutes=(d.zaOldMinutes||0)+take;rest-=take;if(++round>10000)break}for(const d of days){d.payrollMinutes=d.actualMinutes-(d.zaOldMinutes||0);d.balanceMinutes=d.payrollMinutes-d.targetMinutes;if(d.zaOldMinutes){const pauses=d.printBlocks.filter(block=>block.type==="pause"||block.type==="lunch");d.printBlocks=[...trim(d.blocks,d.zaOldMinutes),...pauses].sort((a,b)=>a.from.localeCompare(b.from))}}return rest}
  function compactBlocks(segments){
    const blocks=[];
    let work=null;
    const flush=()=>{
      if(work)blocks.push(work);
      work=null;
    };
    for(const segment of segments){
      const {type,from,to}=segment;
      const durationMinutes=from&&to?Math.max(0,mins(to)-mins(from)):0;
      const block={type,from:segment.durationOnly?"":from,to:segment.durationOnly?"":to,durationMinutes,label:type==="work"?"Arbeit":type==="pause"?"Pause (Abzug)":type==="lunch"?"Mittag":String(segment.reason||"Unproduktiv")};
      if(work&&work.to!==from)flush();
      if(type==="work"){
        if(work){work.to=to;work.durationMinutes+=durationMinutes;}
        else work=block;
        continue;
      }
      flush();
      blocks.push(block);
    }
    flush();
    return blocks;
  }
  async function buildPerson(e,from,to,zaHours){const fixed=monthClosures.find(row=>row.employeeId===eid(e)&&row.from===from&&row.to===to);if(fixed?.report){const data=await request(`/kristine/api/monthly-days/${encodeURIComponent(eid(e))}?from=${from}&to=${reportTo(to)}`);return {...fixed.report,plannedVacation:data.plannedVacation,balances:fixed.report.balances||data.balances,monthClosed:true}};const id=eid(e),days=[],range={from,to:reportTo(to)},monthlyData=await request(`/kristine/api/monthly-days/${encodeURIComponent(id)}?from=${range.from}&to=${range.to}`,{cache:"no-store"}),dayMap=new Map(monthlyData.days.map(d=>[d.date,d]));for(const date of dayList(from,to)){const dayData=dayMap.get(date);if(!dayData)throw new Error("Tagesdaten fehlen: "+date);const released=dayData?.released===true,segments=released?(dayData.segments||[]):[],duration=s=>s.from&&s.to?Math.max(0,mins(s.to)-mins(s.from)):0,blocks=segments.filter(s=>["work","up"].includes(s.type)&&String(s.unproductiveCode||"")!=="930"&&duration(s)).map(s=>({from:s.from,to:s.to,durationMinutes:duration(s),label:s.type==="up"?String(s.reason||"Unproduktiv"):"Arbeit"})),productiveMinutes=segments.filter(s=>s.type==="work").reduce((sum,s)=>sum+duration(s),0),upRows=segments.filter(s=>s.type==="up"),upMinutes=upRows.reduce((sum,s)=>sum+duration(s),0),upZa=upRows.filter(s=>String(s.unproductiveCode||"")==="930"||/zeitausgleich/i.test(s.reason||"")).reduce((sum,s)=>sum+duration(s),0),upCategory=s=>s.unproductiveCategory||(/urlaub/i.test(s.reason||"")&&!/sonderurlaub/i.test(s.reason||"")?"vacation":/krank|quarant/i.test(s.reason||"")?"sick":"other"),upVacation=upRows.filter(s=>upCategory(s)==="vacation").reduce((sum,s)=>sum+duration(s),0),upSick=upRows.filter(s=>upCategory(s)==="sick").reduce((sum,s)=>sum+duration(s),0),upOther=upRows.filter(s=>upCategory(s)==="other").reduce((sum,s)=>sum+duration(s),0),actual=productiveMinutes+upMinutes-upZa,goal=dayData.targetMinutes,off=released?(segmentAbsence(segments)||(!productiveMinutes&&absence(id,date)?.field!=="vacation"?absence(id,date):null)):null,row={date,segments,source:dayData.source,workingMinutes:dayData.workingMinutes,modelName:dayData.modelName,fullWeekMinutes:monthlyData.days.filter(d=>monthlyWeekRange(d.date,d.date).from===monthlyWeekRange(date,date).from).reduce((n,d)=>n+Number(d.workingMinutes||0),0),weekday:wd(date),week:week(date),tp:wd(date)==="Sa"?"90":wd(date)==="So"?"91":"33",released,blocks,printBlocks:compactBlocks(segments).filter(block=>block.durationMinutes),productiveMinutes,actualMinutes:actual,payrollMinutes:actual,targetMinutes:goal,balanceMinutes:actual-goal,label:off?.field==="holiday"?(segments.find(s=>String(s.unproductiveCode||"")==="904")?.reason||off.label):off?.label||"",yearLeave:off?.field==="vacation"?-1:0,holiday:0,vacation:0,vacationMinutes:upVacation,doctor:0,sick:0,sickMinutes:upSick,school:0,specialLeave:0,otherAbsenceMinutes:upOther,upMinutes,zaUsedMinutes:upZa,zaOldMinutes:0};if(off){row[off.field]=1;if(off.field==="za")row.zaUsedMinutes=upZa||goal;if(!actual&&off.field!=="za")row.actualMinutes=goal;row.payrollMinutes=row.actualMinutes;row.balanceMinutes=row.payrollMinutes-goal;if(off.field==="vacation"&&!row.vacationMinutes)row.vacationMinutes=goal;else if(off.field==="sick"&&!row.sickMinutes)row.sickMinutes=goal;else if(!["vacation","sick"].includes(off.field)&&!row.otherAbsenceMinutes)row.otherAbsenceMinutes=goal}
      if(dayData.vacationConflict&&!dayData.vacationConflict.decision){row.label="Arbeit / Urlaub – klären";row.vacationMinutes=0;}
      if(dayData.vacationDays!=null){
        row.vacation=dayData.vacationDays;
        row.yearLeave=-row.vacation;
      }
      if(dayData.trainingTargetMinutes){
        row.trainingTargetMinutes=dayData.trainingTargetMinutes;
        row.label="Schulung";
        row.actualMinutes=row.payrollMinutes=row.trainingTargetMinutes;
        row.balanceMinutes=row.payrollMinutes-goal;
        row.printBlocks=[{durationMinutes:row.trainingTargetMinutes,label:row.label}];
      }
      days.push(row)}const isBuak=(state.bootstrap?.employeeWorkRules||{})[id]?.buak===true,requested=Math.round((+zaHours||0)*60),unallocated=allocateZa(days,requested,isBuak,`${id}:${from}`),totals=days.reduce((a,d)=>{a.actualMinutes+=d.actualMinutes;a.productiveMinutes+=d.productiveMinutes;a.payrollMinutes+=d.payrollMinutes;a.zaOldMinutes+=d.zaOldMinutes;a.targetMinutes+=d.targetMinutes;a.balanceMinutes+=d.balanceMinutes;a.zaUsedMinutes+=d.zaUsedMinutes||0;a.vacation+=d.vacation;a.vacationMinutes+=d.vacationMinutes;a.sick+=d.sick;a.sickMinutes+=d.sickMinutes;a.otherAbsenceMinutes+=d.otherAbsenceMinutes;a.upMinutes+=d.upMinutes;return a},{actualMinutes:0,productiveMinutes:0,payrollMinutes:0,zaOldMinutes:0,targetMinutes:0,balanceMinutes:0,zaUsedMinutes:0,vacation:0,vacationMinutes:0,sick:0,sickMinutes:0,otherAbsenceMinutes:0,upMinutes:0});return {employeeId:id,name:e.name||e.employeeName||e.nickname||id,personnelNumber:pn(e),modelLabel:monthlyData.days[0]?.modelName||modelFor(e)?.name||"Arbeitszeitmodell",isBuak,zaOldRequestedMinutes:requested,zaOldUnallocatedMinutes:unallocated,days,totals,plannedVacation:monthlyData.plannedVacation,balances:monthlyData.balances}}
  function selected(){const wanted=new Set([...document.querySelectorAll("[data-monthly-person]:checked")].map(x=>x.value));return (state.bootstrap?.employees||[]).filter(e=>wanted.has(eid(e))).map(e=>({employee:e,za:+document.querySelector(`[data-za-old="${CSS.escape(eid(e))}"]`)?.value||0}))}
  function personItem(id){const employee=(state.bootstrap?.employees||[]).find(e=>eid(e)===String(id));return employee?{employee,za:+document.querySelector(`[data-za-old="${CSS.escape(eid(employee))}"]`)?.value||0}:null}
  function renderPeople(){
    const saved=new Map([...el("monthlyPeople").querySelectorAll("[data-monthly-person]")].map(x=>[x.value,x.checked]));
    el("monthlyPeople").innerHTML=(state.bootstrap?.employees||[]).filter(e=>e.active!==false).map(e=>`<input type="checkbox" data-monthly-person value="${eid(e)}" ${saved.get(eid(e))===false?"":"checked"}>`).join("");
  }
  function renderZaLedger(){const employees=(state.bootstrap?.employees||[]).filter(e=>e.active!==false),names=Object.fromEntries(employees.map(e=>[eid(e),e.name||e.employeeName||e.nickname||eid(e)])),balances=zaBalancesThrough(),balanceRows=employees.map(e=>`<tr><td><strong>${names[eid(e)]}</strong></td><td>${hm(balances[eid(e)]||0)}<br><small>Stand gestern</small></td><td><input type="number" min="0" step="0.25" placeholder="Std." data-za-payout="${eid(e)}"></td><td><button class="btn secondary" type="button" data-za-pay="${eid(e)}">Auszahlung abziehen</button></td></tr>`).join(""),history=(zaLedger.entries||[]).filter(r=>String(r.date||"").slice(0,10)<=yesterday()).slice(0,60).map(r=>`<tr><td>${r.date||""}</td><td>${names[r.employeeId]||r.employeeName||r.employeeId}</td><td>${r.type==="payout"?"Auszahlung":"Zugang Monatskarte"}</td><td class="${r.minutes<0?"za-ledger-debit":"za-ledger-credit"}">${r.minutes>0?"+":"−"}${hm(Math.abs(r.minutes))}</td><td>${r.note||""}</td></tr>`).join("");el("zaOldLedger").innerHTML=`<div class="monthly-table-wrap"><table class="monthly-table za-ledger-table"><thead><tr><th>Mitarbeiter</th><th>Stand bis gestern</th><th>Auszahlung Std.</th><th></th></tr></thead><tbody>${balanceRows}</tbody></table></div><div class="monthly-table-wrap za-ledger-history"><table class="monthly-table"><thead><tr><th>Datum</th><th>Mitarbeiter</th><th>Buchung</th><th>Stunden</th><th>Info</th></tr></thead><tbody>${history||'<tr><td colspan="5">Bis gestern noch keine ZA-alt-Buchung.</td></tr>'}</tbody></table></div>`}
  async function loadZaLedger(){zaLedger=await request("/kristine/api/za-old-ledger");renderZaLedger()}
  async function saveMonthlyTransfers(from,to,people){const transfers=people.filter(p=>p.totals.zaOldMinutes>0).map(p=>({employeeId:p.employeeId,employeeName:p.name,minutes:p.totals.zaOldMinutes}));if(!transfers.length)return;const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);try{zaLedger=await request("/kristine/api/za-old-ledger/monthly-transfer",{method:"POST",signal:controller.signal,body:JSON.stringify({from,to,people:transfers})});renderZaLedger();renderPeople()}finally{clearTimeout(timer)}}
  const fmt=value=>value==null?"?":Number(value).toLocaleString("de-AT",{minimumFractionDigits:2,maximumFractionDigits:2});
  const selectedIds=()=>new Set(selected().map(item=>eid(item.employee)));
  function summary(people){
    const chosen=selectedIds();
    const rows=people.map(p=>{
      const b=p.balances||{}, t=p.totals;
      return `<tr><td><input type="checkbox" aria-label="Mitarbeiter f?r PDF ausw?hlen" data-report-selection="${p.employeeId}" ${chosen.has(p.employeeId)?"checked":""}> <button type="button" class="btn secondary" data-person-review="${p.employeeId}">${p.name}</button> <button class="btn secondary" type="button" data-person-pdf="${p.employeeId}">PDF</button></td><td>${hm(t.actualMinutes)}</td><td>${hm(t.targetMinutes)}</td><td>${fmt(b.monthTime??t.balanceMinutes/60)}${b.approved?'<br><small>Obelisk</small>':""}</td><td>${fmt(b.openingTime)}</td><td>${fmt(b.newTime)}</td><td>${fmt(b.vacationUsed??t.vacation)} T / ${hm(t.vacationMinutes)}</td><td>${fmt(b.newVacation)}${b.vacationUnit==="eightHourDay"?"<br><small>8-Stunden-Tage</small>":""}${b.approved?'<br><small>freigegeben</small>':""}</td><td>${t.sick} T / ${hm(t.sickMinutes)}</td><td>${fmt(b.z10)}</td><td>${fmt(b.z50)}</td><td>${fmt(b.premiumHours??(b.approved?b.transferTime:null))}</td></tr>`;
    }).join("");
    el("monthlySummary").innerHTML=`<div class="monthly-table-wrap"><table class="monthly-table"><thead><tr><th>Mitarbeiter</th><th>Ist</th><th>Soll</th><th>Monatssaldo</th><th>ZA-Vortrag</th><th>ZA-Neustand</th><th>Urlaub genommen</th><th>Urlaub Rest (T)</th><th>Krank T / Std.</th><th>Stunden mit 10 %</th><th>Stunden mit 50 %</th><th>Überstundenzuschläge (Std.)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  function renderPlannedVacation(people){const rows=people.map(person=>{const plan=person.plannedVacation||{days:0,dates:[]};return `<tr><td><strong>${person.name}</strong></td><td>${Number(plan.days).toLocaleString("de-AT",{maximumFractionDigits:3})} Tag${plan.days===1?"":"e"}</td><td>${plan.dates.length?plan.dates.map(date=>new Date(`${date}T12:00:00`).toLocaleDateString("de-AT")).join(", "):"–"}</td></tr>`}).join("");el("monthlySummary").insertAdjacentHTML("beforeend",`<div class="monthly-people-head" style="margin-top:16px"><strong>Geplanter Urlaub · nächste 6 Monate</strong><span>Vorschau – nicht vom Stand abgezogen</span></div><div class="monthly-table-wrap"><table class="monthly-table"><thead><tr><th>Mitarbeiter</th><th>Tage</th><th>Geplante Termine</th></tr></thead><tbody>${rows}</tbody></table></div>`)}
  function reportSelectionKey(){return JSON.stringify({from:el("monthlyFrom").value,to:el("monthlyTo").value,through:yesterday(),people:(state.bootstrap?.employees||[]).filter(e=>e.active!==false).map(e=>eid(e))})}
  async function fetchMonthlyPdf(from,to,people){
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),40000);
    try{const response=await fetch(reportUrl("/kristine/api/monthly-report.pdf"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({from,to,people}),signal:controller.signal});
      if(!response.ok)throw new Error(await response.text()||response.statusText);
      return await response.blob();
    }catch(error){if(error.name==="AbortError")throw new Error("PDF-Erstellung dauert zu lange. Bitte nochmals versuchen.");throw error}
    finally{clearTimeout(timer)}
  }
  function showMonthlyPdf(blob,preview,message){
    if(lastPdfUrl)URL.revokeObjectURL(lastPdfUrl);
    lastPdfUrl=URL.createObjectURL(blob);
    if(preview&&!preview.closed)preview.location.href=lastPdfUrl;
    else{const a=document.createElement("a");a.href=lastPdfUrl;a.download="Kriszeit_Monatsuebersicht.pdf";document.body.appendChild(a);a.click();a.remove()}
    el("monthlyReportStatus").textContent=message+" ";
    const link=document.createElement("a");link.href=lastPdfUrl;link.target="_blank";link.rel="noopener";link.textContent="PDF öffnen / herunterladen";el("monthlyReportStatus").appendChild(link);
  }
  async function rebuild(options={}){const cacheKey=reportSelectionKey();if(options.reuse===true&&reportCache?.key===cacheKey)return reportCache.people;const from=el("monthlyFrom").value,to=el("monthlyTo").value,items=(state.bootstrap?.employees||[]).filter(e=>e.active!==false).map(employee=>({employee,za:0}));if(!from||!to||from>reportTo(to)||!items.length){reportCache=null;el("monthlySummary").textContent="Keine Auswertung f?r diesen Zeitraum.";return [];}monthClosures=(await request(`/kristine/api/month-closures?month=${encodeURIComponent(from.slice(0,7))}`)).closures||[];const through=reportTo(to);el("monthlyReportStatus").textContent=`Monatskarte bis ${through} wird aufgebaut …`;const people=[];for(const item of items)people.push(await buildPerson(item.employee,from,to,item.za));if(cacheKey!==reportSelectionKey())return [];reportCache={key:cacheKey,at:Date.now(),people};summary(people);renderPlannedVacation(people);el("monthlyReportStatus").textContent=`Stand bis ${through} · freigegebene Stunden + fixe Modell-Lohnzeiten · keine Live-Zeiten`;return people}
  el("openKriszeitPdf")?.addEventListener("click",async()=>{const active=new Date(`${state.activeDate||new Date().toISOString().slice(0,10)}T12:00:00`),first=new Date(active.getFullYear(),active.getMonth(),1),last=new Date(active.getFullYear(),active.getMonth()+1,0);el("monthlyFrom").value=iso(first);el("monthlyTo").value=iso(last);if(el("monthlyMonth"))el("monthlyMonth").value=iso(first).slice(0,7);const [modelData,ledgerData]=await Promise.all([request("/admin/api/worktime-models"),request("/kristine/api/za-old-ledger")]);state.bootstrap.worktimeModels=modelData.models||[];zaLedger=ledgerData;renderPeople();renderZaLedger();el("monthlyReportModal").hidden=false;await rebuild()});
  el("closeMonthlyReport")?.addEventListener("click",()=>el("monthlyReportModal").hidden=true);el("monthlyReportModal")?.addEventListener("click",e=>{if(e.target===e.currentTarget)e.currentTarget.hidden=true});el("monthlySelectAll")?.addEventListener("click",()=>{document.querySelectorAll("[data-monthly-person]").forEach(x=>x.checked=true);rebuild()});el("monthlySelectNone")?.addEventListener("click",()=>{document.querySelectorAll("[data-monthly-person],[data-report-selection]").forEach(x=>x.checked=false);});el("monthlyPeople")?.addEventListener("change",rebuild);el("monthlyFrom")?.addEventListener("change",()=>{if(el("monthlyMonth"))el("monthlyMonth").value="";rebuild()});el("monthlyTo")?.addEventListener("change",()=>{if(el("monthlyMonth"))el("monthlyMonth").value="";rebuild()});
  el("monthlyMonth")?.addEventListener("change",()=>{const month=el("monthlyMonth").value;if(!month)return;el("monthlyFrom").value=month+"-01";const end=new Date(month+"-01T12:00:00");end.setMonth(end.getMonth()+1,0);el("monthlyTo").value=iso(end);rebuild()});
  el("monthlySummary")?.addEventListener("change",e=>{const id=e.target.dataset.reportSelection;if(id){const input=el("monthlyPeople").querySelector(`[data-monthly-person][value="${CSS.escape(id)}"]`);if(input)input.checked=e.target.checked}});

  el("monthlySummary")?.addEventListener("click",async e=>{
    const button=e.target.closest("[data-person-pdf]");if(!button)return;e.preventDefault();e.stopPropagation();
    const item=personItem(button.dataset.personPdf);if(!item)return;
    const preview=window.open("","_blank");button.disabled=true;button.textContent="PDF wird erstellt …";
    try{
      const from=el("monthlyFrom").value,to=reportTo(el("monthlyTo").value),cache=reportCache?.key===reportSelectionKey()?reportCache.people:null;
      const person=cache?.find(p=>p.employeeId===eid(item.employee))||await buildPerson(item.employee,from,to,item.za);
      showMonthlyPdf(await fetchMonthlyPdf(from,to,[person]),preview,"Einzelausdruck für "+person.name+" bereit.");
      button.disabled=false;button.textContent="PDF";
      try{await saveMonthlyTransfers(from,to,[person])}catch(error){toast("PDF ist bereit. ZA-Übertrag noch nicht bestätigt; Kontostand prüfen.",true)}
    }catch(error){preview?.close();toast(error.message,true);el("monthlyReportStatus").textContent=error.message}
    finally{button.disabled=false;button.textContent="PDF"}
  });
  el("zaOldLedger")?.addEventListener("click",async e=>{const button=e.target.closest("[data-za-pay]");if(!button)return;const id=button.dataset.zaPay,input=el("zaOldLedger").querySelector(`[data-za-payout="${CSS.escape(id)}"]`),hours=+String(input?.value||"").replace(",",".");if(!(hours>0))return toast("Auszahlungsstunden eingeben.",true);const employee=(state.bootstrap?.employees||[]).find(x=>eid(x)===id);button.disabled=true;try{zaLedger=await request("/kristine/api/za-old-ledger/payout",{method:"POST",body:JSON.stringify({employeeId:id,employeeName:employee?.name||id,date:new Date().toISOString().slice(0,10),minutes:Math.round(hours*60),note:"Auszahlung"})});renderZaLedger();renderPeople();toast("Auszahlung vom ZA-alt-Stand abgezogen.")}catch(error){toast(error.message,true)}finally{button.disabled=false}});
  el("closeKriszeitMonth")?.addEventListener("click",async()=>{
    const from=el("monthlyFrom").value,to=el("monthlyTo").value,month=from.slice(0,7),last=new Date(`${month}-01T12:00:00`);last.setMonth(last.getMonth()+1,0);
    if(from!==`${month}-01`||to!==iso(last)||to>=iso(new Date()))return toast("Einen vollständigen vergangenen Monat auswählen.",true);
    const people=(await rebuild()||[]).filter(p=>selectedIds().has(p.employeeId));if(!people?.length)return toast("Mindestens einen Mitarbeiter auswählen.",true);
    if(!confirm(`Monat ${month} für ${people.length} Mitarbeiter endgültig abschließen? Kriszeit bleibt danach fix. Baustellenbuchungen bleiben sichtbar und können getrennt geändert werden.`))return;
    const button=el("closeKriszeitMonth");button.disabled=true;
    try{const result=await request("/kristine/api/month-close",{method:"POST",body:JSON.stringify({month,people})});monthClosures=result.closures||[];await rebuild();el("monthlyReportStatus").textContent=`Monat ${month} abgeschlossen · Kriszeit fix · Baustellen bleiben bearbeitbar`;toast("Monatsabschluss gespeichert.")}catch(error){toast(error.message,true)}finally{button.disabled=false}
  });
  el("createMonthlyReport")?.addEventListener("click",async()=>{
    const from=el("monthlyFrom").value,selectedTo=el("monthlyTo").value,to=reportTo(selectedTo),btn=el("createMonthlyReport");
    if(!from||!selectedTo||from>selectedTo||from>to)return toast("Für diesen Zeitraum gibt es bis gestern noch keine Auswertung.",true);
    const preview=window.open("","_blank");btn.disabled=true;btn.textContent="PDF wird erstellt …";el("monthlyReportStatus").textContent="PDF aus der Monatsübersicht wird erstellt …";
    try{
      const people=(await rebuild({reuse:true})||[]).filter(p=>selectedIds().has(p.employeeId));if(!people?.length)throw new Error("Mindestens einen Mitarbeiter auswählen.");
      showMonthlyPdf(await fetchMonthlyPdf(from,to,people),preview,"PDF mit "+people.length+" Mitarbeiter-Auswertungen bereit.");
      btn.disabled=false;btn.textContent="PDF öffnen";
      try{await saveMonthlyTransfers(from,to,people)}catch(error){toast("PDF ist bereit. ZA-Übertrag noch nicht bestätigt; Kontostand prüfen.",true)}
    }catch(error){preview?.close();toast(error.message,true);el("monthlyReportStatus").textContent=error.message}
    finally{btn.disabled=false;btn.textContent="PDF öffnen"}
  });
  window.KrisMonthly={
    compactBlocks,
    personItem,buildPerson,reportTo,hm,monthClosures:()=>monthClosures,
    invalidate:()=>{reportCache=null},
    refreshClosures:async month=>{monthClosures=(await request(`/kristine/api/month-closures?month=${encodeURIComponent(month)}`)).closures||[]},
    refresh:rebuild,
    showPdf:async person=>{const preview=window.open("","_blank");try{showMonthlyPdf(await fetchMonthlyPdf(person.days[0]?.date,person.days.at(-1)?.date,[person]),preview,"Einzel-PDF bereit.")}catch(error){preview?.close();throw error}}
  };
})();
