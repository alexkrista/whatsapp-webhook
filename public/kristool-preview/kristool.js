"use strict";

const state = {
  token: new URLSearchParams(location.search).get("token") || "",
  bootstrap: null,
  gpsImport: null,
  groups: [],
  dayRows: [],
  passengerRows: [],
  segments: [],
  originalSegments: [],
  correction: null,
  activeDate: "",
  saveTimer: null,
  phase: "times",
  teamCandidates: [],
  teamJobs: [],
  dayQueue: [],
  activeEmployeeId: "",
  dietOverride: null,
  release: null,
  dayControl: null,
  modelFreeConfirmed: false,
  monthClosed: false,
};

const $ = id => document.getElementById(id);
const api = path => `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(state.token)}`;

function toast(message, error=false){
  const el=$("toast");
  el.textContent=message;
  el.style.background=error?"#8e302d":"#17211b";
  el.classList.add("show");
  setTimeout(()=>el.classList.remove("show"),2800);
}
function esc(value){ return String(value ?? "").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch])); }
function initials(name){ return String(name||"?").split(/\s+/).filter(Boolean).slice(0,2).map(x=>x[0]).join("").toUpperCase()||"?"; }
function minutes(hm){ const m=String(hm||"").match(/^(\d{1,2}):(\d{2})$/); return m?Number(m[1])*60+Number(m[2]):null; }
function durationLabel(total){ total=Math.max(0,Math.round(total||0)); return `${Math.floor(total/60)}:${String(total%60).padStart(2,"0")} h`; }
function decimalHoursLabel(total){return `${(Math.max(0,Number(total)||0)/60).toLocaleString("de-AT",{minimumFractionDigits:1,maximumFractionDigits:1})} h`}
function secondsLabel(seconds){ return durationLabel(Math.round(Number(seconds||0)/60)); }
function deDate(iso){
  if(!iso)return "";
  return new Intl.DateTimeFormat("de-AT",{weekday:"long",day:"2-digit",month:"long",year:"numeric"}).format(new Date(`${iso}T12:00:00`));
}
function shortDate(iso){
  if(!iso)return "";
  return new Intl.DateTimeFormat("de-AT",{day:"2-digit",month:"2-digit",year:"numeric"}).format(new Date(`${iso}T12:00:00`));
}
function km(value){ return `${Number(value||0).toLocaleString("de-AT",{minimumFractionDigits:1,maximumFractionDigits:1})} km`; }
function addDays(iso, delta){
  const d=new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate()+delta);
  return d.toISOString().slice(0,10);
}
function uniqueDates(){ return [...new Set(state.groups.map(g=>g.date).filter(Boolean))].sort(); }
function groupsForDate(date){ return state.groups.filter(g=>g.date===date); }

function hmFromMinutes(total){
  total=Math.max(0,Math.round(Number(total)||0));
  return `${String(Math.floor(total/60)).padStart(2,"0")}:${String(total%60).padStart(2,"0")}`;
}

/* Mittag ist im KRISTOOL immer mindestens 60 Minuten.
   Fehlt Zeit, wird der Mittag verlängert und ALLES danach gleich weit nach hinten geschoben. */
function enforceMinimumLunch(rows){
  const list=rows||[];
  const noonStart=11*60, noonEnd=14*60+30;
  const isLunchCandidate=row=>{
    if(!row)return false;
    if(row.type==="lunch")return true;
    if(row.type!=="pause")return false;
    const from=minutes(row.from),to=minutes(row.to);
    if(from===null||to===null||to<=from)return false;
    const reason=String(row.reason||"").toLowerCase();
    return reason.includes("mittag") || (from<noonEnd && to>noonStart);
  };
  const shiftFollowing=(fromIndex,delta)=>{
    for(let j=fromIndex;j<list.length;j++){
      const next=list[j];
      const nf=minutes(next.from),nt=minutes(next.to);
      if(nf!==null)next.from=hmFromMinutes(nf+delta);
      if(nt!==null)next.to=hmFromMinutes(nt+delta);
    }
  };

  // 1) Bestehende Mittag-/Pause im Mittagsfenster auf exakt mindestens 60 Min verlängern.
  const lunchIndex=list.findIndex(isLunchCandidate);
  if(lunchIndex>=0){
    const row=list[lunchIndex];
    const from=minutes(row.from),to=minutes(row.to);
    const duration=to-from;
    if(duration>=60)return {changed:false,totalShift:0,mode:"already_ok"};
    const delta=60-duration;
    row.type="lunch";
    row.to=hmFromMinutes(to+delta);
    shiftFollowing(lunchIndex+1,delta);
    return {changed:true,totalShift:delta,mode:"extended"};
  }

  // 2) Keine Mittagspause vorhanden:
  //    Arbeitsblock, der 12:00 umfasst, teilen, 60 Min Mittag einfügen
  //    und den restlichen Tag um 60 Min nach hinten schieben.
  const noon=12*60;
  const workIndex=list.findIndex(row=>{
    if(row.type!=="work")return false;
    const from=minutes(row.from),to=minutes(row.to);
    return from!==null&&to!==null&&from<noon&&to>noon;
  });
  if(workIndex<0)return {changed:false,totalShift:0,mode:"no_midday_work"};

  const work=list[workIndex];
  const originalTo=minutes(work.to);
  const after={
    ...work,
    id:`${work.id||"seg"}_after_lunch_${Date.now()}`,
    from:hmFromMinutes(noon+60),
    to:hmFromMinutes(originalTo+60)
  };
  work.to=hmFromMinutes(noon);
  const lunch={
    id:`seg_lunch_${Date.now()}`,
    type:"lunch",
    from:hmFromMinutes(noon),
    to:hmFromMinutes(noon+60),
    jobId:"",
    jobName:"",
    reason:"Mittag",
    billingType:""
  };

  // Alle bereits folgenden Segmente ebenfalls +60 verschieben.
  shiftFollowing(workIndex+1,60);
  list.splice(workIndex+1,0,lunch,after);

  // Der alte Arbeitsblock-Nachmittag steckt nun in "after"; falls direkt danach
  // dasselbe alte Segment durch Split-Logik doppelt wäre, gibt es keines – wir
  // haben nur den einen bestehenden Block geteilt.
  return {changed:true,totalShift:60,mode:"inserted"};
}

/* Kleine maschinenlesbare Zusatzinfo im bestehenden Korrektur-Notizfeld.
   Dadurch brauchen wir für die drei Häkchen KEINE neue Backend-Datei/API. */
const DIET_MARKER_RE=/\s*\[\[DIET:taggeld=(auto|0|1);fl=(auto|0|1);ch=(auto|0|1)\]\]\s*$/i;

function buildDietSummaryRows(employees,from,to,dayRows){
  const active=reportEmployeesForPeriod(employees,from,to);
  return active.map(employee=>{
    const employeeId=String(employee.id||employee.employeeId||"");
    const rows=(dayRows||[]).filter(row=>
      String(row.employeeId||row.id||"")===employeeId &&
      String(row.date||"")>=from &&
      String(row.date||"")<=to &&
      dateWithinEmployment(employee,row.date)
    );
    const sumMinutes=key=>rows.reduce((sum,row)=>sum+Math.max(0,Number(row[key]||0)),0);
    const sumFlag=key=>rows.reduce((sum,row)=>sum+(Number(row[key]||0)>0?1:0),0);
    return {
      personnelNumber:employeePersonnelNumber(employee)===999999?"":employeePersonnelNumber(employee),
      employeeId,
      name:employee.name||employee.employeeName||employeeId,
      taggeld:sumFlag("dietDay"),
      flMinutes:sumMinutes("flMinutes"),
      flDays:sumFlag("flDay"),
      chMinutes:sumMinutes("chMinutes"),
      chDays:sumFlag("chDay")
    };
  });
}
function formatReportMinutes(value){
  const n=Math.max(0,Math.round(Number(value||0)));
  return n?`${Math.floor(n/60)}:${String(n%60).padStart(2,"0")}`:"–";
}


function employeePersonnelNumber(employee){
  const raw=employee?.personnelNumber??employee?.personalNumber??employee?.employeeNumber??employee?.persNr??employee?.personnelNo??"";
  const n=Number(String(raw).replace(/[^\d]/g,""));
  return Number.isFinite(n)&&n>0?n:999999;
}
function employeeEntryDate(employee){
  return String(employee?.entryDate||employee?.employmentStart||employee?.startDate||employee?.eintrittsdatum||"").slice(0,10);
}
function employeeExitDate(employee){
  return String(employee?.exitDate||employee?.employmentEnd||employee?.endDate||employee?.austrittsdatum||"").slice(0,10);
}
function dateWithinEmployment(employee,date){
  const d=String(date||"").slice(0,10);
  const from=employeeEntryDate(employee),to=employeeExitDate(employee);
  if(from&&d<from)return false;
  if(to&&d>to)return false; // Austrittstag selbst bleibt enthalten
  return true;
}
function clampPeriodToEmployment(employee,from,to){
  const entry=employeeEntryDate(employee),exit=employeeExitDate(employee);
  const start=entry&&entry>from?entry:from;
  const end=exit&&exit<to?exit:to;
  return start<=end?{from:start,to:end}:null;
}
function reportEmployeesForPeriod(employees,from,to){
  return (employees||[])
    .filter(employee=>clampPeriodToEmployment(employee,from,to))
    .sort((a,b)=>employeePersonnelNumber(a)-employeePersonnelNumber(b)||String(a.name||"").localeCompare(String(b.name||""),"de"));
}

function parseDietOverride(note){
  const match=String(note||"").match(DIET_MARKER_RE);
  if(!match)return {taggeld:"auto",fl:"auto",ch:"auto"};
  return {taggeld:match[1].toLowerCase(),fl:match[2].toLowerCase(),ch:match[3].toLowerCase()};
}
function visibleCorrectionNote(note){ return String(note||"").replace(DIET_MARKER_RE,"").trim(); }
function correctionNoteWithDiet(note){
  const o=state.dietOverride||{taggeld:"auto",fl:"auto",ch:"auto"};
  return `${String(note||"").trim()} [[DIET:taggeld=${o.taggeld||"auto"};fl=${o.fl||"auto"};ch=${o.ch||"auto"}]]`.trim();
}
function checkedFromOverride(value,automatic){
  return value==="1"?true:value==="0"?false:Boolean(automatic);
}
function overrideFromCheckbox(checked,automatic){
  return checked===Boolean(automatic)?"auto":(checked?"1":"0");
}
function jobAssignmentForSegment(row){
  const assignments=state.bootstrap?.assignments||[];
  const id=String(row.jobId||"").trim();
  const name=String(row.jobName||"").trim().toLowerCase();
  const sameDay=assignments.filter(a=>String(a.date||a.day||"").slice(0,10)===String(state.activeDate||""));
  return sameDay.find(a=>id&&String(a.jobId||"")===id)
    ||sameDay.find(a=>name&&String(a.jobName||"").trim().toLowerCase()===name)
    ||assignments.find(a=>id&&String(a.jobId||"")===id)
    ||assignments.find(a=>name&&String(a.jobName||"").trim().toLowerCase()===name)
    ||null;
}
function segmentLocationText(row){
  const a=jobAssignmentForSegment(row)||{};
  return [a.address,a.city,a.country,a.countryCode,a.jobName,row.jobName].filter(Boolean).join(" ");
}
function countryForSegment(row){
  const text=segmentLocationText(row)
    .normalize("NFD").replace(/[\u0300-\u036f]/g,"")
    .toLowerCase();
  if(/liechtenstein|lichtenstein|\bfl[-\s]?\d{4}\b|\b94(?:8[5-9]|9[0-8])\b/.test(text))return "FL";
  if(/schweiz|switzerland|suisse|svizzera|\bch[-\s]?\d{4}\b/.test(text))return "CH";
  return "";
}
function hasForeignSiteWork(rows=state.segments){
  return (rows||[]).some(row=>row.type==="work"&&["FL","CH"].includes(countryForSegment(row)));
}
function isInternalWork(row){
  const text=[row.jobName,row.reason,segmentLocationText(row)].filter(Boolean).join(" ")
    .normalize("NFD").replace(/[\u0300-\u036f]/g,"")
    .toLowerCase();
  return /\b(buro|buero|firma|werkstatt|lager|intern)\b/.test(text);
}

function currentEmployeeMaster(){
  const id=String($("employeeSelect")?.value||"");
  return (state.bootstrap?.employees||[]).find(row=>String(row.id||row.employeeId||"")===id)||null;
}
function currentAllowanceModel(){
  const item=activeQueueItem();
  const employee=currentEmployeeMaster();
  if(employee?.worktimeModelId==="office-alex")return "employee6";
  const direct=String(employee?.dailyAllowanceModel||item?.dailyAllowanceModel||"").trim().toLowerCase();
  if(["maler","buak","site6","none"].includes(direct))return direct;
  if(item?.buak===true)return "buak";
  return /\bmaler\b/i.test(String(employee?.role||""))?"maler":"none";
}

function selectedDateWeekday(){
  const d=new Date(`${state.activeDate}T12:00:00`);
  return Number.isNaN(d.getTime()) ? null : d.getDay(); // 0 So ... 6 Sa
}
function selectedEmployeeScheduledFree(){
  const item=activeQueueItem();

  // true aus der Tagesliste ist eindeutig.
  if(item?.scheduledFree===true)return true;

  // scheduledFree:false darf die Prüfung des Arbeitszeitmodells nicht abbrechen.
  // Sonst verschwindet der Leertag trotz 0 Sollstunden.
  if(Number(item?.scheduledTargetHours)===0)return true;

  const employee=currentEmployeeMaster();
  const modelId=String(employee?.worktimeModelId||"").trim();
  const models=state.bootstrap?.worktimeModels||state.bootstrap?.scheduleModels||[];
  if(!employee||!state.activeDate||!Array.isArray(models)||!models.length)return false;

  const model=models.find(row=>String(row?.id||"")===modelId)||models[0]||null;
  if(!model)return false;

  const d=new Date(`${state.activeDate}T12:00:00`);
  if(Number.isNaN(d.getTime()))return false;
  const weekday=d.getDay();

  // Neue Arbeitsmodelle aus KRISTINE Organisation: days[Montag..Sonntag].
  if(Array.isArray(model.days)&&model.days.length){
    const index=(weekday+6)%7;
    const rule=model.days[index]||{};
    const target=Number(rule.shouldHours??rule.targetHours??0);
    return rule.isWorkDay===false || target<=0;
  }

  // Alte Arbeitsmodelle: seasons[].weekdays[0..6].
  const month=d.getMonth()+1;
  const season=(model.seasons||[]).find(row=>(row.months||[]).includes(month));
  const rule=season?.weekdays?.[String(weekday)]||{};
  const target=Number(rule.targetHours??0);
  return rule.free===true || !rule.from || !rule.to || target<=0;
}
function allowanceForMinutes(model,siteMinutes,workMinutes=0){
  if(model==="employee6")return {eligible:workMinutes>360,type:"employee6",label:"Angestellte",rule:"über 6:00 h Arbeit, einschließlich Büro"};
  const m=Math.max(0,Number(siteMinutes||0));
  if(model==="buak"){
    if(m>=540)return {eligible:true,type:"buak_gross",label:"BUAK groß",rule:"ab 9:00 h Baustelle"};
    if(m>=180)return {eligible:true,type:"buak_klein",label:"BUAK klein",rule:"ab 3:00 h Baustelle"};
    return {eligible:false,type:"buak",label:"BUAK",rule:"klein ab 3:00 h · groß ab 9:00 h"};
  }
  if(model==="site6")return {eligible:m>=360,type:"site6",label:"Baustelle ≥ 6 Std.",rule:"ab 6:00 h Baustelle"};
  if(model==="maler")return {eligible:m>180,type:"maler",label:"Maler · Taggeld",rule:"bestehende Maler-Regel > 3:00 h"};
  return {eligible:false,type:"none",label:"Kein Taggeld",rule:"für diese Mitarbeitergruppe kein Taggeld"};
}
function dietCalculation(){
  let siteMinutes=0,workMinutes=0,flMinutes=0,chMinutes=0;
  for(const row of state.segments||[]){
    if(row.type!=="work")continue;
    const from=minutes(row.from),to=minutes(row.to);
    if(from===null||to===null||to<=from)continue;
    const dur=to-from;
    workMinutes+=dur;
    if(!isInternalWork(row))siteMinutes+=dur;
    const country=countryForSegment(row);
    if(country==="FL")flMinutes+=dur;
    if(country==="CH")chMinutes+=dur;
  }
  const allowanceModel=currentAllowanceModel();
  const allowance=allowanceForMinutes(allowanceModel,siteMinutes,workMinutes);
  return {
    siteMinutes,flMinutes,chMinutes,
    allowanceModel,allowance,
    taggeldAutomatic:allowance.eligible,
    flAutomatic:flMinutes>0,
    chAutomatic:chMinutes>0
  };
}
function renderDietPanel(){
  const panel=$("dietPanel");
  if(!panel)return;
  const employeeId=$("employeeSelect")?.value||"";
  if(!employeeId||!state.segments.length){
    panel.innerHTML='<div class="diet-empty">Tagesfolie öffnen – danach werden Taggeld und FL/CH automatisch berechnet.</div>';
    return;
  }
  const c=dietCalculation();
  const o=state.dietOverride||{taggeld:"auto",fl:"auto",ch:"auto"};
  const taggeld=checkedFromOverride(o.taggeld,c.taggeldAutomatic);
  const fl=checkedFromOverride(o.fl,c.flAutomatic);
  const ch=checkedFromOverride(o.ch,c.chAutomatic);
  panel.innerHTML=`
    <div class="diet-head">
      <div><p class="eyebrow">DIÄTEN & ENTSENDUNG</p><h3>Automatisch aus geprüften Zeitblöcken</h3></div>
      <small>Haken raus = für diesen Mitarbeiter/Tag nicht übernehmen</small>
    </div>
    <div class="diet-grid">
      <label class="diet-item">
        <input type="checkbox" data-diet-key="taggeld" ${taggeld?"checked":""}>
        <span><b>Taggeld · ${esc(c.allowance.label)}</b><strong>${taggeld?"1":"0"}</strong><small>${durationLabel(c.siteMinutes)} Baustelle · ${esc(c.allowance.rule)}</small></span>
      </label>
      <label class="diet-item">
        <input type="checkbox" data-diet-key="fl" ${fl?"checked":""}>
        <span><b>Liechtenstein</b><strong>${fl?"1":"0"} Tag · ${durationLabel(c.flMinutes)}</strong><small>FL-Stunden aus Baustellenadresse</small></span>
      </label>
      <label class="diet-item">
        <input type="checkbox" data-diet-key="ch" ${ch?"checked":""}>
        <span><b>Schweiz</b><strong>${ch?"1":"0"} Tag · ${durationLabel(c.chMinutes)}</strong><small>CH-Stunden aus Baustellenadresse</small></span>
      </label>
    </div>`;
  panel.querySelectorAll("input[data-diet-key]").forEach(input=>{
    input.addEventListener("change",()=>{
      const key=input.dataset.dietKey;
      const automatic=key==="taggeld"?c.taggeldAutomatic:key==="fl"?c.flAutomatic:c.chAutomatic;
      state.dietOverride=state.dietOverride||{taggeld:"auto",fl:"auto",ch:"auto"};
      state.dietOverride[key]=overrideFromCheckbox(input.checked,automatic);
      const truthPill=document.querySelector(".kristine-card .pill, .kristine-card header .pill");
  if(truthPill && absenceLabel){
    truthPill.textContent=absenceLabel.toUpperCase();
    truthPill.classList.remove("gps","open");
  }
  renderDietPanel();
      scheduleCorrectionSave(80);
    });
  });
}

async function request(path, options={}){
  const response=await fetch(api(path),{...options,headers:{"Content-Type":"application/json",...(options.headers||{})}});
  const data=await response.json().catch(()=>({ok:false,error:`HTTP ${response.status}`}));
  if(!response.ok||data.ok===false) throw new Error(data.error||`HTTP ${response.status}`);
  return data;
}


function dietReportDate(){return /^\d{4}-\d{2}-\d{2}$/.test(state.activeDate||"")?new Date(`${state.activeDate}T12:00:00`):new Date();}
function dietDateISO(date){return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`;}
function dietReportPeriod(){
  const date=dietReportDate(),year=date.getFullYear(),month=date.getMonth();
  const offset=date.getDate()>=16?0:-1;
  return {from:dietDateISO(new Date(year,month+offset,16,12)),to:dietDateISO(new Date(year,month+offset+1,15,12))};
}

function selectDietPeriod(preset){
  const date=dietReportDate();
  const month=date.getMonth(),year=date.getFullYear();
  const period=preset==="period"?dietReportPeriod():{
    from:dietDateISO(new Date(year,month,1,12)),to:dietDateISO(new Date(year,month+1,0,12))
  };
  $("dietFrom").value=period.from;
  $("dietTo").value=period.to;
}

function dietMinutesLabel(total){
  total=Math.max(0,Math.round(Number(total)||0));
  return total ? `${Math.floor(total/60)}:${String(total%60).padStart(2,"0")}` : "–";
}

function dietPrintReport(data,{mode="summary",popup=null}={}){
  const escape=value=>String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const dateLabel=iso=>new Intl.DateTimeFormat("de-AT",{weekday:"short",day:"2-digit",month:"2-digit",year:"numeric"}).format(new Date(`${iso}T12:00:00`));
  const periodLabel=`${shortDate(data.from)} – ${shortDate(data.to)}`;
  const totalsFor=employee=>(employee.rows||[]).reduce((sum,row)=>({
    taggeld:sum.taggeld+Number(row.taggeld||0),
    dietPainter:sum.dietPainter+Number(row.dietPainter??(employee.dailyAllowanceModel==="maler"?row.taggeld||0:0)),
    dietEmployee:sum.dietEmployee+Number(row.dietEmployee??(["employee6","site6"].includes(employee.dailyAllowanceModel)?row.taggeld||0:0)),
    dietSmall:sum.dietSmall+Number(row.dietSmall||0),
    dietLarge:sum.dietLarge+Number(row.dietLarge||0),
    flMinutes:sum.flMinutes+Number(row.flMinutes||0),
    flDay:sum.flDay+Number(row.flDay||0),
    chMinutes:sum.chMinutes+Number(row.chMinutes||0),
    chDay:sum.chDay+Number(row.chDay||0),
  }),{taggeld:0,dietPainter:0,dietEmployee:0,dietSmall:0,dietLarge:0,flMinutes:0,flDay:0,chMinutes:0,chDay:0});

  const employees=[...(data.employees||[])].filter(employee=>{
    const total=totalsFor(employee);
    return employee.dailyAllowanceModel==="employee6"||total.taggeld>0||total.flMinutes>0||total.flDay>0||total.chMinutes>0||total.chDay>0;
  }).sort((a,b)=>{
    const na=Number(String(a.personalNumber||"").replace(/\D/g,""))||999999;
    const nb=Number(String(b.personalNumber||"").replace(/\D/g,""))||999999;
    return na-nb||String(a.employeeName||"").localeCompare(String(b.employeeName||""),"de");
  });
  const showFl=employees.some(employee=>{const total=totalsFor(employee);return total.flMinutes>0||total.flDay>0});
  const showCh=employees.some(employee=>{const total=totalsFor(employee);return total.chMinutes>0||total.chDay>0});

  const summaryRows=employees.map(employee=>{
    const total=totalsFor(employee);
    const flCells=showFl?`<td>${total.flMinutes?dietMinutesLabel(total.flMinutes):""}</td><td>${total.flDay||""}</td>`:"";
    const chCells=showCh?`<td>${total.chMinutes?dietMinutesLabel(total.chMinutes):""}</td><td>${total.chDay||""}</td>`:"";
    return `<tr>
      <td>${escape(employee.personalNumber||"–")}</td>
      <td>${escape(employee.employeeName)}<br><small>${escape(({maler:"Maler · Taggeld",buak:"BUAK",site6:"Baustelle ≥ 6 Std.",employee6:"Angestellte · über 6 Std. Arbeit",none:"Kein Taggeld"})[employee.dailyAllowanceModel]||"")}</small></td>
      <td>${total.dietPainter||""}</td><td>${total.dietSmall||""}</td><td>${total.dietLarge||""}</td><td>${total.dietEmployee||""}</td><td><strong>${total.taggeld||"–"}</strong></td>
      ${flCells}${chCells}
    </tr>`;
  }).join("")||'<tr><td colspan="9">Im gewählten Zeitraum gibt es keine Diäten oder FL/CH-Zeiten.</td></tr>';

  const overall=employees.reduce((sum,e)=>{
    const t=totalsFor(e);
    sum.taggeld+=t.taggeld;sum.dietPainter+=t.dietPainter;sum.dietEmployee+=t.dietEmployee;sum.dietSmall+=t.dietSmall;sum.dietLarge+=t.dietLarge;sum.flMinutes+=t.flMinutes;sum.flDay+=t.flDay;sum.chMinutes+=t.chMinutes;sum.chDay+=t.chDay;
    return sum;
  },{taggeld:0,dietPainter:0,dietEmployee:0,dietSmall:0,dietLarge:0,flMinutes:0,flDay:0,chMinutes:0,chDay:0});
  const countryHead=`${showFl?"<th>FL Std.</th><th>FL Tage</th>":""}${showCh?"<th>CH Std.</th><th>CH Tage</th>":""}`;
  const countryFoot=`${showFl?`<th>${dietMinutesLabel(overall.flMinutes)}</th><th>${overall.flDay||"–"}</th>`:""}${showCh?`<th>${dietMinutesLabel(overall.chMinutes)}</th><th>${overall.chDay||"–"}</th>`:""}`;

  const summaryPage=`<section class="diet-page summary-page">
    <header><div><small>FARBEN KRISTA · DIÄTEN & ENTSENDUNG</small><h1>Zusammenfassung</h1></div><strong>${escape(periodLabel)}</strong></header>
    <table class="summary-table">
      <thead><tr><th>Pers.Nr.</th><th>Name</th><th>Maler</th><th>Verputz klein</th><th>Verputz groß</th><th>Angestellte</th><th>Gesamt</th>${countryHead}</tr></thead>
      <tbody>${summaryRows}</tbody>
      <tfoot><tr><th></th><th>GESAMT</th><th>${overall.dietPainter||"–"}</th><th>${overall.dietSmall||"–"}</th><th>${overall.dietLarge||"–"}</th><th>${overall.dietEmployee||"–"}</th><th>${overall.taggeld||"–"}</th>${countryFoot}</tr></tfoot>
    </table>
  </section>`;

  const detailEmployees=(data.employees||[]).filter(employee=>employee.active!==false||employees.includes(employee));
  const detailPages=mode==="detail"?detailEmployees.map(employee=>{
    const total=totalsFor(employee);
    const employeeFl=total.flMinutes>0||total.flDay>0,employeeCh=total.chMinutes>0||total.chDay>0;
    const body=(employee.rows||[]).map(row=>`<tr>
      <td>${escape(dateLabel(row.date))}</td><td class="diet-reason">${escape(row.reason||"")}</td><td>${row.dietSmall||""}</td><td>${row.dietLarge||""}</td>${employeeFl?`<td>${row.flMinutes?dietMinutesLabel(row.flMinutes):""}</td><td>${row.flDay||""}</td>`:""}${employeeCh?`<td>${row.chMinutes?dietMinutesLabel(row.chMinutes):""}</td><td>${row.chDay||""}</td>`:""}<td>${row.taggeld||""}</td>
    </tr>`).join("");
    return `<section class="diet-page">
      <header><div><small>FARBEN KRISTA · DIÄTENNACHWEIS</small><h1>${escape(employee.personalNumber?employee.personalNumber+" · ":"")}${escape(employee.employeeName)}</h1></div><strong>${escape(periodLabel)}</strong></header>
      <table class="diet-detail"><thead><tr><th>Datum</th><th class="diet-reason">Regel / Grund</th><th>Klein</th><th>Groß</th>${employeeFl?"<th>FL Std.</th><th>FL Tag</th>":""}${employeeCh?"<th>CH Std.</th><th>CH Tag</th>":""}<th>Diät</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><th>SUMME</th><th></th><th>${total.dietSmall||"–"}</th><th>${total.dietLarge||"–"}</th>${employeeFl?`<th>${dietMinutesLabel(total.flMinutes)}</th><th>${total.flDay}</th>`:""}${employeeCh?`<th>${dietMinutesLabel(total.chMinutes)}</th><th>${total.chDay}</th>`:""}<th>${total.taggeld||"–"}</th></tr></tfoot>
      </table>
    </section>`;
  }).join(""):"";

  popup=popup||window.open("","_blank");
  if(!popup)return toast("Popup blockiert – bitte Popups für KRISTOOL erlauben.",true);
  popup.document.open();
  popup.document.write(`<!doctype html><html lang="de"><head><meta charset="utf-8">
    <title>Diäten ${escape(data.from)} bis ${escape(data.to)}</title>
    <style>
      @page{size:A4 portrait;margin:10mm}*{box-sizing:border-box}
      body{font-family:Arial,Helvetica,sans-serif;color:#202620;margin:0}
      .diet-page{page-break-after:always;min-height:276mm;padding:0 1mm}.diet-page:last-child{page-break-after:auto}
      header{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;border-bottom:3px solid #1f5134;padding:0 0 7px;margin:0 0 8px}
      header small{font-size:8.5px;letter-spacing:.13em;color:#647168;font-weight:700}h1{font-size:18px;color:#1f5134;margin:3px 0 0}header strong{font-size:11px;white-space:nowrap}
      table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:9.5px}
      th,td{height:6.15mm;padding:2.4px 6px;border-bottom:1px solid #dde2de;text-align:right}
      th:first-child,td:first-child{text-align:left;width:31%}
      thead th{background:#eaf1ec;color:#234b32;font-weight:800}tbody tr:nth-child(even){background:#fafafa}
      tfoot th{font-weight:900;border-top:2px solid #789180;background:#f1f5f2}
      .summary-table th:nth-child(1),.summary-table td:nth-child(1){width:11%;text-align:left}
      .summary-table th:nth-child(2),.summary-table td:nth-child(2){width:31%;text-align:left}
      .diet-detail th:first-child,.diet-detail td:first-child{width:15%}
      .diet-detail .diet-reason{width:44%;text-align:left}
      .summary-page h1{font-size:22px}
      @media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
    </style></head><body>${summaryPage}${detailPages}</body></html>`);
  popup.document.close();
  popup.focus();
  setTimeout(()=>popup.print(),250);
}

let dietRuleSettings=null;

function dietRuleRow(group,rule){
  const row=document.createElement("div");
  row.className="diet-rule-row";
  row.dataset.dietGroup=group;
  row.innerHTML='<select aria-label="Zeitbasis" data-rule="basis"><option value="work">Arbeitszeit</option><option value="site">Baustellenzeit</option></select>'+
    '<select aria-label="Vergleich" data-rule="strict"><option value="true">Mehr als</option><option value="false">Ab</option></select>'+
    '<label>Minuten<input aria-label="Grenze in Minuten" data-rule="minutes" type="number" min="1" max="1440" step="1"></label>'+
    '<select aria-label="Diätenart" data-rule="category"></select><button type="button" class="btn secondary">Entfernen</button>';
  const categories=row.querySelector('[data-rule="category"]');
  for(const [key,name] of Object.entries(dietRuleSettings.categories))categories.add(new Option(name,key));
  for(const key of ["basis","strict","minutes","category"])row.querySelector(`[data-rule="${key}"]`).value=String(rule[key]);
  row.querySelector("button").onclick=()=>row.remove();
  return row;
}

async function loadDietRules(){
  const host=$("dietRules"),status=$("dietRulesStatus"),save=$("saveDietRules");
  host.replaceChildren();
  save.disabled=true;
  status.textContent="Regeln werden geladen …";
  try{
    dietRuleSettings=await request("/kristine/api/diet-rules");
    for(const [group,title] of Object.entries(dietRuleSettings.groups)){
      const section=document.createElement("fieldset"),legend=document.createElement("legend");
      legend.textContent=title;
      section.append(legend);
      for(const rule of dietRuleSettings.rules[group])section.append(dietRuleRow(group,rule));
      const add=document.createElement("button");
      add.className="btn secondary";
      add.type="button";
      add.textContent="Regel hinzufügen";
      add.onclick=()=>add.before(dietRuleRow(group,{basis:"site",strict:false,minutes:360,category:group==="buak"?"buak_klein":group}));
      section.append(add);
      host.append(section);
    }
    const noRule=document.createElement("p");
    noRule.textContent="Ohne Diätenmodell gilt keine automatische Diätenregel.";
    host.append(noRule);
    status.textContent="";
    save.disabled=false;
  }catch(error){status.textContent=error.message;}
}

async function saveDietRules(){
  const status=$("dietRulesStatus"),button=$("saveDietRules");
  const rules=Object.fromEntries(Object.keys(dietRuleSettings.groups).map(group=>[group,[]]));
  for(const row of $("dietRules").querySelectorAll("[data-diet-group]")){
    const value=key=>row.querySelector(`[data-rule="${key}"]`).value;
    if(!row.querySelector("input").checkValidity()||!value("minutes")){
      status.textContent="Bitte eine Zeitgrenze zwischen 1 und 1.440 Minuten eintragen.";
      return;
    }
    rules[row.dataset.dietGroup].push({basis:value("basis"),strict:value("strict")==="true",minutes:Number(value("minutes")),category:value("category")});
  }
  button.disabled=true;
  try{
    await request("/kristine/api/diet-rules",{method:"PUT",body:JSON.stringify({rules})});
    status.textContent="Regeln gespeichert.";
  }catch(error){status.textContent=error.message;}
  finally{button.disabled=false;}
}

async function openPayrollRules(){
  const popup=window.open("","_blank");
  if(!popup)return toast("Popup blockiert – bitte Popups für KRISZEIT erlauben.",true);
  popup.document.body.textContent="Regelblätter werden erstellt …";
  try{
    const response=await fetch(api("/kristine/api/payroll-rule-sheet"));
    if(!response.ok)throw Error((await response.json()).error||`HTTP ${response.status}`);
    const url=URL.createObjectURL(await response.blob());
    popup.location.replace(url);
    const cleanup=setInterval(()=>{if(popup.closed){URL.revokeObjectURL(url);clearInterval(cleanup);}},1000);
  }catch(error){
    popup.close();
    toast(error.message,true);
  }
}

function openDietReport(){
  const period=dietReportPeriod();
  $("dietFrom").value=period.from;
  $("dietTo").value=period.to;
  document.querySelector('input[name="dietMode"][value="summary"]').checked=true;
  $("dietReportStatus").textContent="Standard: nur Zusammenfassung.";
  $("dietReportModal").hidden=false;
  loadDietRules();
}
function closeDietReport(){ $("dietReportModal").hidden=true; }
async function createDietReport(){
  const from=$("dietFrom").value,to=$("dietTo").value;
  if(!from||!to||from>to)return toast("Zeitraum prüfen.",true);
  const mode=document.querySelector('input[name="dietMode"]:checked')?.value||"summary";
  // Wichtig: Popup direkt im echten Klick öffnen. Nach einem await blockiert Chrome es sonst.
  const popup=window.open("","_blank");
  if(!popup)return toast("Popup blockiert – bitte Popups für KRISTOOL erlauben.",true);
  popup.document.write('<!doctype html><html><head><meta charset="utf-8"><title>Diätenbericht</title></head><body style="font-family:Arial;padding:30px">Diätenbericht wird erstellt …</body></html>');
  popup.document.close();

  const btn=$("createDietReport");btn.disabled=true;btn.textContent="Bericht wird erstellt …";
  try{
    const data=await request(`/kristine/api/diet-report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    dietPrintReport(data,{mode,popup});
    closeDietReport();
  }catch(error){
    try{popup.close()}catch{}
    toast(`Diätenbericht: ${error.message}`,true);
  }finally{btn.disabled=false;btn.textContent="PDF öffnen"}
}

function openBuakVacationReport(){
  const today=new Date(`${state.activeDate||new Date().toISOString().slice(0,10)}T12:00:00`);
  const end=new Date(today);end.setMonth(end.getMonth()+3);
  const localIso=value=>`${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,"0")}-${String(value.getDate()).padStart(2,"0")}`;
  $("buakVacationFrom").value=localIso(today);$("buakVacationTo").value=localIso(end);$("buakVacationModal").hidden=false;
}
function closeBuakVacationReport(){$("buakVacationModal").hidden=true}
async function createBuakVacationReport(){
  const from=$("buakVacationFrom").value,to=$("buakVacationTo").value;
  if(!from||!to||from>to)return toast("Zeitraum prüfen.",true);
  const popup=window.open("","_blank");if(!popup)return toast("Popup blockiert – bitte Popups für KRISTOOL erlauben.",true);
  popup.document.write('<!doctype html><html><body style="font-family:Arial;padding:30px">BUAK-Urlaubsplan wird erstellt …</body></html>');popup.document.close();
  const button=$("createBuakVacationReport");button.disabled=true;button.textContent="Liste wird erstellt …";
  try{
    const data=await request(`/kristine/api/buak-vacation-report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    const escape=value=>String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
    const deDate=value=>new Intl.DateTimeFormat("de-AT",{weekday:"short",day:"2-digit",month:"2-digit",year:"numeric"}).format(new Date(`${value}T12:00:00`));
    const grouped=new Map();for(const row of data.rows||[]){if(!grouped.has(row.employeeId))grouped.set(row.employeeId,{...row,dates:[],minutes:0});const group=grouped.get(row.employeeId);group.dates.push(row.date);group.minutes+=Number(row.minutes||0)}
    const rows=[...grouped.values()].map(group=>`<tr><td>${escape(group.personalNumber||"–")}</td><td><strong>${escape(group.employeeName)}</strong></td><td>${group.dates.map(date=>escape(deDate(date))).join("<br>")}</td><td>${group.dates.length}</td><td>${decimalHoursLabel(group.minutes)}</td></tr>`).join("")||'<tr><td colspan="5">Im gewählten Zeitraum ist kein BUAK-Urlaub eingeplant.</td></tr>';
    const totalDays=[...grouped.values()].reduce((sum,row)=>sum+row.dates.length,0),totalMinutes=[...grouped.values()].reduce((sum,row)=>sum+row.minutes,0);
    popup.document.open();popup.document.write(`<!doctype html><html lang="de"><head><meta charset="utf-8"><title>BUAK Urlaub ${escape(from)} bis ${escape(to)}</title><style>@page{size:A4 portrait;margin:12mm}*{box-sizing:border-box}body{font-family:Arial;color:#202620;margin:0}header{display:flex;justify-content:space-between;align-items:end;border-bottom:3px solid #1f5134;padding-bottom:8px;margin-bottom:14px}h1{color:#1f5134;margin:3px 0 0;font-size:22px}header small{letter-spacing:.12em;color:#647168;font-weight:700}table{width:100%;border-collapse:collapse;font-size:11px}th,td{padding:8px;border-bottom:1px solid #dce2dd;text-align:left;vertical-align:top}th{background:#eaf1ec;color:#234b32}th:nth-child(4),th:nth-child(5),td:nth-child(4),td:nth-child(5){text-align:right}tfoot th{border-top:2px solid #789180;background:#f1f5f2}@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}</style></head><body><header><div><small>FARBEN KRISTA · VORAUSSCHAU</small><h1>BUAK-Urlaubsplan</h1></div><strong>${escape(shortDate(from))} – ${escape(shortDate(to))}</strong></header><table><thead><tr><th>Pers.Nr.</th><th>Mitarbeiter</th><th>Geplante Urlaubstage</th><th>Tage</th><th>Modellstunden</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th></th><th>GESAMT</th><th></th><th>${totalDays||"–"}</th><th>${totalMinutes?decimalHoursLabel(totalMinutes):"–"}</th></tr></tfoot></table></body></html>`);popup.document.close();popup.focus();setTimeout(()=>popup.print(),250);closeBuakVacationReport();
  }catch(error){try{popup.close()}catch{}toast(`BUAK-Urlaubsplan: ${error.message}`,true)}finally{button.disabled=false;button.textContent="Liste als PDF öffnen"}
}

// 0023.52 · Mitarbeiter-Arbeitslogik
function employeeLogicDefaults(employee){
  const id=String(employee?.id||employee?.employeeId||"");
  const saved=(state.bootstrap?.employeeWorkRules||{})[id]||{};
  return {
    activityMode:["productive","partial","unproductive"].includes(saved.activityMode)
      ? saved.activityMode
      : "productive",
    buak:saved.buak===true
  };
}

function renderEmployeeLogic(){
  const list=$("employeeLogicList");
  if(!list)return;
  const employees=(state.bootstrap?.employees||[]).filter(e=>e.active!==false);
  list.innerHTML=employees.map(employee=>{
    const id=String(employee.id||employee.employeeId||"");
    const rule=employeeLogicDefaults(employee);
    const fink=employee.finkzeitPersonnelNumber||
      employee.finkzeitPersonalNumber||
      employee.personalnummerFinkzeit||
      employee.personnelNumber||
      employee.personalNumber||"";
    return `<div class="logic-row" data-employee-id="${esc(id)}">
      <div class="logic-person">
        <strong>${esc(employee.name||employee.employeeName||id)}</strong>
        <small>${fink?`Finkzeit ${esc(fink)}`:"keine Finkzeit-Nr."}</small>
      </div>
      <label>TÄTIGKEIT
        <select data-logic-field="activityMode">
          <option value="productive" ${rule.activityMode==="productive"?"selected":""}>Produktiv</option>
          <option value="partial" ${rule.activityMode==="partial"?"selected":""}>Teilproduktiv</option>
          <option value="unproductive" ${rule.activityMode==="unproductive"?"selected":""}>Unproduktiv</option>
        </select>
      </label>
      <label class="logic-buak">
        <input type="checkbox" data-logic-field="buak" ${rule.buak?"checked":""}> BUAK
      </label>
    </div>`;
  }).join("");
}

function openEmployeeLogic(){
  renderEmployeeLogic();
  const status=$("employeeLogicStatus");
  if(status)status.textContent="Produktiv / BUAK Nein ist Standard.";
  const modal=$("employeeLogicModal");
  if(modal)modal.hidden=false;
}

function closeEmployeeLogic(){
  const modal=$("employeeLogicModal");
  if(modal)modal.hidden=true;
}

async function saveEmployeeLogic(){
  const rules={};
  document.querySelectorAll(".logic-row[data-employee-id]").forEach(row=>{
    const id=String(row.dataset.employeeId||"");
    if(!id)return;
    rules[id]={
      activityMode:row.querySelector("[data-logic-field='activityMode']")?.value||"productive",
      buak:row.querySelector("[data-logic-field='buak']")?.checked===true
    };
  });

  const button=$("saveEmployeeLogic");
  if(button){button.disabled=true;button.textContent="Speichert …";}
  try{
    const data=await request("/kristine/api/employee-work-rules",{
      method:"PUT",
      body:JSON.stringify({rules})
    });
    state.bootstrap.employeeWorkRules=data.rules||{};
    const status=$("employeeLogicStatus");
    if(status)status.textContent="Gespeichert.";
    toast("Mitarbeiter-Arbeitslogik gespeichert.");
  }catch(error){
    const status=$("employeeLogicStatus");
    if(status)status.textContent=error.message;
    toast(`Arbeitslogik: ${error.message}`,true);
  }finally{
    if(button){button.disabled=false;button.textContent="Arbeitslogik speichern";}
  }
}

async function init(){
  try{
    const data=await request("/kristine/api/bootstrap");
    state.bootstrap=data;
    state.gpsImport=data.gpsImport||null;
    state.groups=state.gpsImport?.groups||[];
    const queryDate=new URLSearchParams(location.search).get("date");
    state.activeDate=/^\d{4}-\d{2}-\d{2}$/.test(queryDate||"")?queryDate:(data.today||new Date().toISOString().slice(0,10));
    $("dateSelect").value=state.activeDate;
    renderEmployees();
    renderImport();
    renderDateHeading();
    refreshDriversForActiveDate();
    await loadDayQueue();
  }catch(error){ toast(`Startfehler: ${error.message}`,true); }
}

function renderEmployees(){
  const employees=state.bootstrap?.employees||[];
  const select=$("employeeSelect");
  select.innerHTML='<option value="">Mitarbeiter wählen</option>'+employees.map(e=>`<option value="${esc(e.id||e.employeeId)}">${esc(e.nickname?`${e.nickname} ${String(e.name||"").split(/\s+/).slice(1).join(" ")}`:(e.name||e.employeeName))}</option>`).join("");
}


async function loadDayQueue(){
  if(!state.activeDate)return;
  try{
    const data=await request(`/kristine/api/day-queue/${encodeURIComponent(state.activeDate)}`);
    state.dayQueue=data.items||[];
    renderDayQueue();
  }catch(error){
    console.warn("Tagesarbeitsliste konnte nicht geladen werden:",error);
    state.dayQueue=[];
    renderDayQueue();
  }
}

function updateDayControlButton(){
  const button=$("openDayControl");if(!button)return;
  const total=state.dayQueue.length,done=state.dayQueue.filter(item=>item.released).length;
  button.textContent=total?`✓ Tageskontrolle Überblick · ${done}/${total}`:"✓ Tageskontrolle Überblick";
}

function activeQueueItem(){
  const id=String($("employeeSelect")?.value||state.activeEmployeeId||"");
  return (state.dayQueue||[]).find(item=>String(item.employeeId)===id)||null;
}
function absenceSyntheticSegment(item){
  const type=String(item?.absenceType||"").toLowerCase();
  if(!["urlaub","krank","feiertag","arzt","za"].includes(type))return null;
  const label=type==="urlaub"?"Urlaub":type==="krank"?"Krank":type==="feiertag"?"Feiertag":type==="arzt"?"Arzt":"ZA";

  // Arzt ist KEINE automatische Ganztags-Abwesenheit:
  // Es zählt nur die bestätigte Dauer. Von/Bis muss deshalb im Büro eingetragen werden.
  if(type==="arzt"){
    return {
      id:`absence_${item.employeeId}_${state.activeDate}_${type}`,
      type:"up",
      from:"",
      to:"",
      jobId:"",
      jobName:label,
      reason:label,
      billingType:"",
      syntheticAbsence:true,
      lockedAbsence:false,
      absenceType:type,
      paidAbsence:true,
      countsAsWorkTime:true,
      requiresConfirmation:true
    };
  }

  return {
    id:`absence_${item.employeeId}_${state.activeDate}_${type}`,
    type:"up",
    from:"07:00",
    to:"14:48",
    jobId:"",
    jobName:label,
    reason:label,
    billingType:"",
    syntheticAbsence:true,
    lockedAbsence:true,
    absenceType:type,
    paidAbsence:["urlaub","krank","feiertag"].includes(type),
    countsAsWorkTime:["urlaub","krank","feiertag"].includes(type),
    countsAgainstOvertime:type==="za"
  };
}
function applyAbsenceToDaySegments(){
  const synthetic=absenceSyntheticSegment(activeQueueItem());
  if(!synthetic)return false;
  if((state.segments||[]).length)return false;
  state.segments=[synthetic];
  state.originalSegments=[{...synthetic}];
  return true;
}

function queueStatus(item){
  if(item.vacationConflict&&!item.vacationConflict.decision)return {label:"Arbeit / Urlaub klären",cls:"warning"};
  const absence=String(item.absenceType||item.cardType||"").toLowerCase();
  const isAbsent=["urlaub","krank","feiertag","arzt","za"].includes(absence);
  const gpsCount=Number(item.gpsTripCount||item.tripCount||0);
  if(item.returned)return {label:"Zurück zur Prüfung",cls:"warning"};
  if(isAbsent&&gpsCount>0)return {label:`${absence.toUpperCase()} + GPS`,cls:"warning"};
  if(isAbsent)return {
    label:absence==="urlaub"?"Urlaub":
      absence==="krank"?"Krank":
      absence==="feiertag"?"Feiertag":
      absence==="arzt"?"Arzt":"ZA",
    cls:"absence"
  };
  if(item.released)return {label:"Freigegeben",cls:"released"};
  if(item.role==="driver"){
    const plates=(item.vehicles||[]).map(vehicle=>vehicle.licensePlate).filter(Boolean);
    return {
      label:plates.length?plates.join(", "):`${item.ownTripCount||0} Fahrten`,
      cls:"driver"
    };
  }
  if(item.passengerDrivers?.length){
    return {
      label:`Mit ${item.passengerDrivers.join(", ")}`,
      cls:"prepared"
    };
  }
  if(item.copiedCorrection){
    return {label:"Team vorbereitet",cls:"corrected"};
  }
  if(item.segmentCount){
    return {label:"Zeit vorhanden",cls:"prepared"};
  }
  return {label:"noch zuordnen",cls:"waiting"};
}

function setQueueSummaryCard(id,stateValue){
  const strong=$(id); if(!strong)return;
  const card=strong.closest("span");
  if(!card)return;
  card.classList.remove("status-ok","status-open","status-na");
  card.classList.add(stateValue==="ok"?"status-ok":stateValue==="open"?"status-open":"status-na");
}
function applyQueueSummaryStatus(drivers,team){
  const driverState=drivers.length===0?"na":drivers.every(item=>item.released===true)?"ok":"open";
  const teamState=team.length===0?"na":team.every(item=>item.released===true)?"ok":"open";

  setQueueSummaryCard("queueDriverCount",driverState);
  setQueueSummaryCard("queueTeamCount",teamState);

  // Regie wird erst mit dem fertigen Regiemodul wirklich ausgewertet.
  $("queuePreparedCount").textContent="–";
  setQueueSummaryCard("queuePreparedCount","na");

  const required=[driverState,teamState].filter(x=>x!=="na");
  const dayDone=required.length>0 && required.every(x=>x==="ok");
  document.querySelector(".date-workbench")?.classList.toggle("day-complete",dayDone);
}

function renderDayQueue(){
  const drivers=state.dayQueue
    .filter(item=>item.role==="driver")
    .sort((a,b)=>a.employeeName.localeCompare(b.employeeName,"de"));
  const team=state.dayQueue
    .filter(item=>item.role!=="driver")
    .sort((a,b)=>{
      const aPrepared=Boolean(a.passengerDrivers?.length||a.copiedCorrection||a.segmentCount);
      const bPrepared=Boolean(b.passengerDrivers?.length||b.copiedCorrection||b.segmentCount);
      return Number(bPrepared)-Number(aPrepared)||a.employeeName.localeCompare(b.employeeName,"de");
    });

  $("queueDriverCount").textContent=drivers.length;
  $("queueTeamCount").textContent=team.length;
  $("queuePreparedCount").textContent="–";

  const renderItem=item=>{
    const status=queueStatus(item);
    const detail=item.role==="driver"
      ? `${item.ownTripCount||0} Fahrten${item.distanceKm?` · ${km(item.distanceKm)}`:""}`
      : item.passengerDrivers?.length
        ? `Mitfahrer zugeordnet${item.segmentCount?` · ${item.segmentCount} Zeitblöcke`:""}`
        : item.segmentCount
          ? `${item.segmentCount} KRISTINE-Zeitblöcke`
          : "Noch keiner Fahrer-Tagesfolie zugeordnet";
    return `<button class="work-queue-item ${item.released?"released":"unreleased"} ${state.activeEmployeeId===String(item.employeeId)?"active":""}"
      data-employee-id="${esc(item.employeeId)}"
      data-driver-key="${esc(item.driverKey||"")}">
      <span class="queue-avatar">${esc(initials(item.employeeName))}</span>
      <span class="queue-copy">
        <strong>${esc(item.employeeName)}</strong>
        <small>${esc(detail)}</small>
      </span>
      <span class="queue-state ${status.cls}">${esc(status.label)}</span>
    </button>`;
  };

  $("driverWorkQueue").innerHTML=drivers.length
    ? drivers.map(renderItem).join("")
    : `<div class="queue-empty">Für diese Tagesfolie wurden keine Fahrer erkannt.</div>`;

  $("teamWorkQueue").innerHTML=team.length
    ? team.map(renderItem).join("")
    : `<div class="queue-empty">Alle Mitarbeiter fahren heute selbst oder es gibt keine weiteren Teammitglieder.</div>`;

  document.querySelectorAll(".work-queue-item").forEach(button=>{
    button.addEventListener("click",()=>openQueueEmployee(button.dataset.employeeId,button.dataset.driverKey));
  });
  applyQueueSummaryStatus(drivers,team);
  updateDayControlButton();
}
async function openQueueEmployee(employeeId,driverKey=""){
  if(!employeeId)return toast("Dieser Fahrer konnte keinem Mitarbeiter zugeordnet werden.",true);
  state.activeEmployeeId=String(employeeId);
  $("employeeSelect").value=String(employeeId);
  const group=groupsForDate(state.activeDate).find(row=>
    (driverKey&&row.driverKey===driverKey)||String(row.employeeId||"")===String(employeeId)
  );
  $("driverSelect").value=group?.key||"";
  renderDayQueue();
  await loadDay();
}

function dayControlBounds(items){
  const values=(items||[]).flatMap(item=>[...(item.segments||[]),...(item.automatic?[item.automatic]:[])].flatMap(segment=>[minutes(segment.from),minutes(segment.to)])).filter(value=>value!==null);
  return {from:Math.min(6*60,...values),to:Math.max(18*60,...values)};
}
function dayControlTrack(segments,bounds){
  const span=Math.max(60,bounds.to-bounds.from);
  return (segments||[]).map(segment=>{
    const from=minutes(segment.from),to=minutes(segment.to);
    if(from===null||to===null||to<=from)return "";
    const left=Math.max(0,Math.min(100,(from-bounds.from)/span*100));
    const width=Math.max(.25,Math.min(100-left,(to-from)/span*100));
    return `<span class="day-control-segment ${esc(segment.kind)}" style="left:${left}%;width:${width}%" title="${esc(segment.from+"–"+segment.to+" · "+segment.label)}"></span>`;
  }).join("");
}
function renderDayControlOverview(payload){
  state.dayControl=payload;
  const items=payload.items||[],totals=payload.totals||{work:0,absence:0,za:0,break:0};
  const open=items.filter(item=>!item.released).length,returned=items.filter(item=>item.returned).length;
  const control=payload.control||null,confirmed=control?.confirmed===true;
  const bounds=dayControlBounds(items);
  $("dayControlTitle").textContent=`Tageskontrolle · ${deDate(payload.date)}`;
  $("dayControlSubtitle").textContent="Ohne Baustellenaufteilung · Anwesenheit, Abwesenheit und Pausen aus den gespeicherten Mitarbeiterzeiten.";
  $("dayControlSummary").innerHTML=`
    <div class="day-control-metric"><span>Mitarbeiter</span><strong>${items.length}</strong></div>
    <div class="day-control-metric"><span>Arbeit / anwesend · Ist</span><strong>${durationLabel(totals.work)}</strong></div>
    <div class="day-control-metric"><span>Abwesenheit</span><strong>${durationLabel(totals.absence)}</strong></div>
    <div class="day-control-metric za"><span>ZA · Zeitausgleich</span><strong>${decimalHoursLabel(totals.za)}</strong></div>
    <div class="day-control-metric"><span>Noch offen</span><strong>${open}</strong></div>`;
  $("dayControlList").innerHTML=items.length?items.map(item=>{
    const stateClass=item.returned?"returned":item.released?"done":"open";
    const badge=item.returned?"Zurückgegeben":item.released?"MA abgeschlossen":"Noch offen";
    const action=item.released
      ? `<button class="btn secondary day-control-return" data-employee-id="${esc(item.employeeId)}" type="button">↩ Zurück an MA</button>`
      : `<button class="btn secondary day-control-person-open" data-employee-id="${esc(item.employeeId)}" type="button">Mitarbeiter öffnen</button>`;
    const automatic=item.automatic||null;
    const visualSegments=[...(automatic?[{...automatic,kind:"automatic",label:`Zeitmodell · ${automatic.activityLabel||"automatisch"}`}]:[]),...(item.segments||[])];
    const automaticLine=automatic?`<div class="day-control-automatic"><span>Zeitmodell · nur Anzeige</span><strong>${esc(automatic.from)}–${esc(automatic.to)}</strong><small>${esc(automatic.activityLabel||automatic.modelName||"Automatische Zeit")} · Pause ${durationLabel(automatic.pauseMinutes||15)} fix · ${automatic.lunchMinutes>0?`Mittag ${durationLabel(automatic.lunchMinutes)} lt. Stempelung`:"Mittag noch nicht gestempelt"} · noch nicht als Ist gerechnet</small></div>`:"";
    const zaTotal=item.totals.za>0?`<span class="day-control-total-za">ZA <strong>${decimalHoursLabel(item.totals.za)}</strong></span>`:"";
    const scheduleWarning=item.scheduleWarning?`<div class="day-control-schedule-warning">${esc(item.scheduleWarning)}</div>`:"";
    return `<article class="day-control-person ${stateClass} ${item.totals.za>0?"has-za":""}">
      <div class="day-control-person-head"><div><h3>${esc(item.employeeName)}</h3><small>${item.returnedReason?esc(item.returnedReason):"Gespeicherte Tageszeiten ohne Baustellenaufteilung"}</small></div><div class="day-control-person-actions"><span class="day-control-badge ${stateClass}">${esc(badge)}</span>${action}</div></div>
      <div class="day-control-track-wrap"><div class="day-control-axis"><span>${esc(hmFromMinutes(bounds.from))}</span><span>${esc(hmFromMinutes(Math.round((bounds.from+bounds.to)/2)))}</span><span>${esc(hmFromMinutes(bounds.to))}</span></div><div class="day-control-track">${dayControlTrack(visualSegments,bounds)}</div></div>
      <div class="day-control-totals"><span>Ist Arbeit <strong>${durationLabel(item.totals.work)}</strong></span><span>Urlaub/Krank/Sonderurlaub <strong>${durationLabel(item.totals.absence)}</strong></span>${zaTotal}<span>Ist Pause <strong>${durationLabel(item.totals.break)}</strong></span></div>${scheduleWarning}${automaticLine}
    </article>`;
  }).join(""):'<div class="fink-preview">Für diesen Tag wurden keine Mitarbeiter gefunden.</div>';
  const status=$("dayControlStatus"),button=$("confirmDayControl");
  if(confirmed){status.className="day-control-status done";status.textContent=`Gesamter Tag bestätigt von ${control.reviewer||"Bettina / Büro"} · ${releaseDateTime(control.confirmedAt)}`;button.disabled=true;button.textContent="✓ Ganzer Tag bestätigt"}
  else if(payload.allReleased){status.className="day-control-status done";status.textContent="Alle Mitarbeiter sind abgeschlossen. Der gesamte Tag kann bestätigt werden.";button.disabled=false;button.textContent="✓ Gesamten Tag bestätigen"}
  else {status.className="day-control-status warn";status.textContent=returned?`${returned} Mitarbeiter zurückgegeben · nach der Korrektur den Tag erneut bestätigen.`:`${open} Mitarbeiter noch nicht abgeschlossen.`;button.disabled=true;button.textContent="✓ Gesamten Tag bestätigen"}
  $("dayControlList").querySelectorAll(".day-control-return").forEach(btn=>btn.addEventListener("click",()=>returnDayControlEmployee(btn.dataset.employeeId)));
  $("dayControlList").querySelectorAll(".day-control-person-open").forEach(btn=>btn.addEventListener("click",()=>openDayControlEmployee(btn.dataset.employeeId)));
}
async function openDayControlOverview({auto=false}={}){
  const modal=$("dayControlModal");if(!modal)return;
  modal.hidden=false;
  $("dayControlList").innerHTML='<div class="fink-preview">Tagesübersicht wird geladen …</div>';
  try{
    const payload=await request(`/kristine/api/day-control/${encodeURIComponent(state.activeDate)}`);
    renderDayControlOverview(payload);
    if(auto&&payload.control?.confirmed===true)modal.hidden=true;
  }catch(error){$("dayControlList").innerHTML=`<div class="fink-preview">${esc(error.message)}</div>`}
}
function closeDayControlOverview(){if($("dayControlModal"))$("dayControlModal").hidden=true}
async function openDayControlEmployee(employeeId){closeDayControlOverview();await openQueueEmployee(employeeId)}
async function returnDayControlEmployee(employeeId){
  const item=(state.dayControl?.items||[]).find(row=>String(row.employeeId)===String(employeeId));
  const reason=prompt(`Warum soll ${item?.employeeName||"der Mitarbeiter"} den Tag nochmals prüfen?`,"Bitte Tageszeiten nochmals prüfen.");
  if(reason===null)return;
  try{
    await request(`/kristine/api/day-control/${encodeURIComponent(state.activeDate)}/return`,{method:"POST",body:JSON.stringify({employeeId,reason,returnedBy:$("dayControlReviewer").value.trim()||"Bettina / Büro"})});
    await loadDayQueue();closeDayControlOverview();await openQueueEmployee(employeeId);toast(`${item?.employeeName||"Mitarbeiter"} wurde zur Korrektur zurückgegeben.`);
  }catch(error){toast(`Rückgabe nicht möglich: ${error.message}`,true)}
}
async function confirmWholeDay(){
  const reviewer=$("dayControlReviewer").value.trim();if(!reviewer)return toast("Bitte Name der Kontrolle eintragen.",true);
  const button=$("confirmDayControl");button.disabled=true;button.textContent="Wird bestätigt …";
  try{
    await request(`/kristine/api/day-control/${encodeURIComponent(state.activeDate)}`,{method:"PUT",body:JSON.stringify({reviewer})});
    await openDayControlOverview();toast("Der gesamte Arbeitstag ist bestätigt.");
  }catch(error){toast(`Tagesbestätigung nicht gespeichert: ${error.message}`,true);button.disabled=false;button.textContent="✓ Gesamten Tag bestätigen"}
}

function renderImport(){
  const imp=state.gpsImport;
  const banner=$("sourceBanner");
  if(!imp){
    banner.querySelector(".dot").className="dot grey";
    banner.querySelector("strong").textContent="Noch kein GPS-Bericht übernommen";
    banner.querySelector("small").textContent="Wähle zuerst die Tagesfolie und übernimm danach den passenden GPS-Bericht.";
    $("sourceMetrics").innerHTML="";
    return;
  }
  banner.querySelector(".dot").className="dot green";
  banner.querySelector("strong").textContent=`${imp.filename} übernommen`;
  banner.querySelector("small").textContent=`Importiert ${new Date(imp.importedAt).toLocaleString("de-AT")}`;
  $("sourceMetrics").innerHTML=`<span><strong>${imp.rowCount}</strong> Fahrten</span><span><strong>${new Set(imp.groups.map(g=>g.driverKey)).size}</strong> Fahrer</span><span><strong>${uniqueDates().length}</strong> Tage</span>`;
}

function renderDateHeading(){
  const date=state.activeDate;
  $("activeDateLabel").textContent=deDate(date);
  $("activeDateShort").textContent=shortDate(date);
  const hasGps=groupsForDate(date).length>0;
  $("dateGpsState").textContent=hasGps?"GPS vorhanden":"noch kein GPS für diesen Tag";
  $("dateGpsState").className=hasGps?"date-state ok":"date-state open";
  const url=new URL(location.href);
  url.searchParams.set("date",date);
  history.replaceState(null,"",url);
}

function setActiveDate(date,{load=false}={}){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(String(date||"")))return;
  state.activeDate=date;
  $("dateSelect").value=date;
  clearDay();
  renderDateHeading();
  refreshDriversForActiveDate();
  hideDateMismatch();
  loadDayQueue();
  if(load && $("employeeSelect").value) loadDay();
}

function refreshDriversForActiveDate(){
  const select=$("driverSelect");
  const dateGroups=groupsForDate(state.activeDate);
  if(!state.gpsImport){
    select.innerHTML='<option value="">Bitte zuerst GPS übernehmen</option>';
    return;
  }
  if(!dateGroups.length){
    select.innerHTML=`<option value="">Keine GPS-Daten am ${esc(shortDate(state.activeDate))}</option>`;
    return;
  }
  select.innerHTML='<option value="">GPS-Fahrer wählen</option>'+dateGroups.map(g=>{
    const plates=(g.vehicles||[]).map(v=>v.licensePlate).filter(Boolean);
    const vehicleLabel=plates.length?[...new Set(plates)].join(", "):(g.licensePlate||g.vehicleName||"");
    return `<option value="${esc(g.key)}">${esc(g.driverName)} · ${g.trips} Fahrten · ${esc(vehicleLabel)}</option>`;
  }).join("");
  if(dateGroups.length===1){
    select.value=dateGroups[0].key;
    applyGroup(dateGroups[0]);
  }
}

function selectedGroup(){ return state.groups.find(g=>g.key===$("driverSelect").value)||null; }
function applyGroup(group){
  if(!group)return;
  if(group.employeeId) $("employeeSelect").value=group.employeeId;
}
$("driverSelect").addEventListener("change",()=>applyGroup(selectedGroup()));

function showDateMismatch(dates){
  const panel=$("dateMismatch");
  const active=state.activeDate;
  panel.hidden=false;
  panel.innerHTML=`
    <div class="mismatch-icon">📅</div>
    <div class="mismatch-copy">
      <strong>Der GPS-Bericht gehört zu ${dates.length===1?"einem anderen Tag":"anderen Tagen"}.</strong>
      <p>Geöffnete Tagesfolie: <b>${esc(deDate(active))}</b></p>
      <div class="date-choice-list">
        ${dates.map(date=>`<button class="date-choice" data-date="${esc(date)}">Tagesfolie ${esc(shortDate(date))} öffnen</button>`).join("")}
        <button class="date-choice cancel" data-cancel="1">Tagesfolie ${esc(shortDate(active))} behalten</button>
      </div>
    </div>`;
  panel.querySelectorAll("button[data-date]").forEach(button=>button.addEventListener("click",()=>{
    setActiveDate(button.dataset.date);
    toast(`Tagesfolie auf ${shortDate(button.dataset.date)} gewechselt.`);
  }));
  panel.querySelector("button[data-cancel]")?.addEventListener("click",()=>{
    hideDateMismatch();
    toast("GPS-Bericht gespeichert. Die geöffnete Tagesfolie bleibt unverändert.");
  });
}
function hideDateMismatch(){ const panel=$("dateMismatch"); panel.hidden=true; panel.innerHTML=""; }

async function importFile(file){
  if(!file)return;
  if(!file.name.toLowerCase().endsWith(".csv")) return toast("Bitte eine CSV-Datei auswählen.",true);
  try{
    const content=await file.text();
    toast("GPS-Bericht wird übernommen …");
    const data=await request("/kristine/api/gps/import",{method:"POST",body:JSON.stringify({filename:file.name,content})});
    state.gpsImport=data.import;
    state.groups=data.import.groups||[];
    renderImport();
    renderDateHeading();
    refreshDriversForActiveDate();
    await loadDayQueue();
    const dates=uniqueDates();
    if(dates.includes(state.activeDate)){
      hideDateMismatch();
      toast(`${data.import.rowCount} GPS-Fahrten übernommen. Tagesfolie ${shortDate(state.activeDate)} ist bereit.`);
    }else{
      showDateMismatch(dates);
      toast(`${data.import.rowCount} GPS-Fahrten erkannt – Datum bitte prüfen.`);
    }
  }catch(error){ toast(`GPS konnte nicht übernommen werden: ${error.message}`,true); }
}

$("chooseFile").addEventListener("click",()=>$("csvFile").click());
$("csvFile").addEventListener("change",e=>importFile(e.target.files?.[0]));
const drop=$("dropZone");
["dragenter","dragover"].forEach(n=>drop.addEventListener(n,e=>{e.preventDefault();drop.classList.add("drag")}));
["dragleave","drop"].forEach(n=>drop.addEventListener(n,e=>{e.preventDefault();drop.classList.remove("drag")}));
drop.addEventListener("drop",e=>importFile(e.dataTransfer.files?.[0]));

$("dateSelect").addEventListener("change",e=>setActiveDate(e.target.value));
$("previousDay").addEventListener("click",()=>setActiveDate(addDays(state.activeDate,-1)));
$("nextDay").addEventListener("click",()=>setActiveDate(addDays(state.activeDate,1)));
$("todayDay").addEventListener("click",()=>setActiveDate(state.bootstrap?.today||new Date().toISOString().slice(0,10)));


$("saveMapping").addEventListener("click",async()=>{
  const group=selectedGroup(), employeeId=$("employeeSelect").value;
  if(!group||!employeeId)return toast("GPS-Fahrer und Mitarbeiter auswählen.",true);
  const option=$("employeeSelect").selectedOptions[0];
  try{
    const data=await request(`/kristine/api/gps/imports/${encodeURIComponent(state.gpsImport.id)}/mapping`,{method:"PUT",body:JSON.stringify({driverKey:group.driverKey,employeeId,employeeName:option.textContent})});
    state.gpsImport=data.import;
    state.groups=data.import.groups;
    renderImport();
    refreshDriversForActiveDate();
    const refreshed=groupsForDate(state.activeDate).find(g=>g.driverKey===group.driverKey);
    if(refreshed){ $("driverSelect").value=refreshed.key; applyGroup(refreshed); }
    await loadDayQueue();
    toast("Zuordnung wurde gemerkt.");
  }catch(error){toast(error.message,true)}
});

$("loadDay").addEventListener("click",loadDay);
async function loadDay(){
  const group=selectedGroup();
  const employeeId=$("employeeSelect").value;
  state.activeEmployeeId=String(employeeId||"");
  const date=state.activeDate;
  if(!employeeId||!date)return toast("Mitarbeiter und Tagesfolie auswählen.",true);
  if(group && group.date!==date)return toast("Der gewählte GPS-Fahrer gehört nicht zur geöffneten Tagesfolie.",true);
  try{
    const requests=[request(`/kristine/api/segments/${encodeURIComponent(employeeId)}/${encodeURIComponent(date)}`)];
    if(state.gpsImport){
      requests.unshift(request(`/kristine/api/gps/employee-day?importId=${encodeURIComponent(state.gpsImport.id)}&employeeId=${encodeURIComponent(employeeId)}&date=${encodeURIComponent(date)}`));
    }
    const results=await Promise.all(requests);
    const gps=state.gpsImport?results[0]:{ownRows:[],passengerRows:[]};
    const seg=state.gpsImport?results[1]:results[0];
    state.dayRows=gps.ownRows||[];
    state.passengerRows=gps.passengerRows||[];
    state.monthClosed=seg.monthClosed===true;
    state.segments=(seg.segments||[]).map(row=>({...row}));
    state.originalSegments=(seg.originalSegments||seg.segments||[]).map(row=>({...row}));
    state.correction=seg.correction||null;
    $("earlyStartConfirmed").checked=state.correction?.earlyStartConfirmed===true;
    state.dietOverride=parseDietOverride(state.correction?.note||"");
    if(!state.monthClosed)applyAbsenceToDaySegments();
    const lunchFix=!state.monthClosed&&hasForeignSiteWork(state.segments)
      ? enforceMinimumLunch(state.segments)
      : {changed:false,totalShift:0};
    renderDay(group,date);
    await loadRelease();
    if(lunchFix.changed){
      const action=lunchFix.mode==="inserted"?"60 Minuten Mittag automatisch eingefügt":"Mittag auf 60 Minuten verlängert";
      toast(`FL/CH-Tag: ${action} · Tagesende +${lunchFix.totalShift} min.`);
      renderSegments();
      scheduleCorrectionSave(120);
    }
  }catch(error){toast(`Tagesfolie konnte nicht geöffnet werden: ${error.message}`,true)}
}

function clearDay(){
  $("earlyStartRow").hidden=true;
  $("earlyStartConfirmed").checked=false;
  state.monthClosed=false;
  state.dayRows=[];
  state.passengerRows=[];
  state.segments=[];
  state.originalSegments=[];
  state.correction=null;
  state.dietOverride=null;
  state.release=null;
  state.vacationConflict=null;
  renderRelease();
  $("personBadge").textContent="?";
  $("dayTitle").textContent=`Tagesfolie ${deDate(state.activeDate)}`;
  $("daySubtitle").textContent="Mitarbeiter auswählen und Tagesfolie öffnen.";
  $("kristineSegments").className="timeline empty";
  $("kristineSegments").textContent="Noch keine Tagesfolie geöffnet.";
  $("gpsTrips").className="trips empty";
  $("gpsTrips").textContent=groupsForDate(state.activeDate).length?"GPS-Daten vorhanden – Fahrer wählen.":"Für diesen Tag wurden noch keine GPS-Daten übernommen.";
  $("kristineTotal").textContent="–";
  $("gpsTripCount").textContent="–";
  $("gpsDistance").textContent="–";
  $("gpsPrivate").textContent="–";
  $("gpsVehicles").hidden=true;
  $("gpsVehicles").innerHTML="";
  $("correctionToolbar").hidden=true;
  $("segmentActions").hidden=true;
  $("correctionHistory").hidden=true;
  $("correctionHistory").innerHTML="";
  $("checkKristine").textContent="noch nicht geladen";
  $("checkGps").textContent=groupsForDate(state.activeDate).length?"GPS vorhanden":"noch kein GPS für diesen Tag";
  $("teamTransfer").hidden=true;
  $("teamTransferBody").hidden=true;
  state.teamCandidates=[];
}


function absenceLabelForItem(item){
  const type=String(item?.absenceType||"").toLowerCase();
  return type==="urlaub"?"Urlaub":
    type==="krank"?"Krank":
    type==="feiertag"?"Feiertag":
    type==="arzt"?"Arzt":
    type==="za"?"ZA":"";
}
function renderDay(group,date){
  const absenceLabel=absenceLabelForItem(activeQueueItem());
  const employee=$("employeeSelect").selectedOptions[0]?.textContent||group?.driverName||"Mitarbeiter";
  $("personBadge").textContent=initials(employee);
  $("dayTitle").textContent=`${employee} · ${deDate(date)}`;
  if(state.dayRows.length){
    const drivers=[...new Set(state.dayRows.map(row=>row.effectiveDriver?.employeeName||row.assignedEmployeeName||row.driverName).filter(Boolean))];
    const vehicles=[...new Set(state.dayRows.map(row=>row.licensePlate||row.vehicleName).filter(Boolean))];
    $("daySubtitle").textContent=`GPS-Fahrer: ${drivers.join(", ")} · ${vehicles.join(", ")||"Fahrzeug nicht angegeben"}`;
  }else if(state.passengerRows.length){
    const drivers=[...new Set(state.passengerRows.map(row=>row.driver?.employeeName).filter(Boolean))];
    $("daySubtitle").textContent=`Mitgefahren mit ${drivers.join(", ")}`;
  }else $("daySubtitle").textContent="KRISTINE-Zeiten ohne eigene GPS-Fahrt";
  renderSegments();
  renderTrips();
  setPhase("times");
  renderDayQueue();
  loadTeamCandidates();
  renderDietPanel();
}
function normalizeTimeInput(value){
  let raw=String(value||"").trim().replace(/[^0-9:]/g,"");
  if(/^\d{3,4}$/.test(raw)) raw=raw.padStart(4,"0").replace(/^(\d{2})(\d{2})$/,"$1:$2");
  if(/^\d{1,2}:\d{1,2}$/.test(raw)){
    const [h,m]=raw.split(":").map(Number);
    if(h>=0&&h<=23&&m>=0&&m<=59)return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`;
  }
  return null;
}
function cloneSegments(rows){ return (rows||[]).map(row=>({...row})); }
function workMinutes(rows){
  return (rows||[]).reduce((sum,row)=>{
    const a=minutes(row.from),b=minutes(row.to);
    if(a===null||b===null)return sum;
    const duration=Math.max(0,b-a);

    // Produktive Baustellenarbeit zählt als Arbeitszeit.
    if(row.type==="work")return sum+duration;

    // UP = unproduktive, aber grundsätzlich bezahlte Arbeitszeit.
    // Beispiele: Büro, Werkstatt, Schulung, Arzt laut Bestätigung usw.
    // Ausnahme: ZA ist bewusst KEINE Arbeitszeit.
    if(row.type==="up"){
      const reason=String(row.reason||row.jobName||row.absenceType||"").toLowerCase();
      const isZA=row.countsAgainstOvertime===true || /zeitausgleich|(^|[^a-z])za([^a-z]|$)/.test(reason);
      if(isZA)return sum;
      return sum+duration;
    }

    // Pause / Mittag zählen nicht als Arbeitszeit.
    return sum;
  },0);
}
const KRISTOOL_FINK_REASONS=[
  ["022","Büro"],["900","Urlaub"],["901","Krank"],["902","Arzt"],
  ["903","Berufsschule"],["904","Feiertag"],["905","Schulung extern"],
  ["909","Schulung intern"],["911","Sonderurlaub"],["912","Musterung"],
  ["913","Werkstatt"],["917","Firma aufräumen"],["918","Lehrlingswettbewerb"],
  ["927","Betriebsausflug"],["930","Zeitausgleich"],["945","Quarantäne"],
  ["946","Kurzarbeit"],["9999","Sanierung"]
];

function segmentLabel(type){
  return type==="work"?"Arbeitszeit":type==="lunch"?"Mittag":type==="up"?"Unproduktiv":"Pause";
}
function availableJobs(){
  const map=new Map();
  for(const a of state.bootstrap?.assignments||[]){
    const jobId=String(a.jobId||"").trim();
    const jobName=String(a.jobName||"").trim();
    if(!jobId&&!jobName)continue;
    const key=jobId||jobName.toLowerCase();
    if(!map.has(key))map.set(key,{jobId,jobName:jobName||jobId});
  }
  for(const row of [...state.originalSegments,...state.segments]){
    if(row.type!=="work")continue;
    const jobId=String(row.jobId||"").trim();
    const jobName=String(row.jobName||"").trim();
    if(!jobId&&!jobName)continue;
    const key=jobId||jobName.toLowerCase();
    if(!map.has(key))map.set(key,{jobId,jobName:jobName||jobId});
  }
  return [...map.values()].sort((a,b)=>
    String(a.jobName||"").localeCompare(String(b.jobName||""),"de",{numeric:true})
  );
}
function jobOptions(row){
  const selectedId=String(row.jobId||"");
  const selectedName=String(row.jobName||"");
  const jobs=availableJobs();
  const has=jobs.some(j=>(selectedId&&String(j.jobId)===selectedId)||(!selectedId&&selectedName&&j.jobName===selectedName));
  const legacy=!has&&(selectedId||selectedName)
    ? `<option value="${esc(selectedId)}" data-name="${esc(selectedName)}" selected>${esc([selectedId,selectedName].filter(Boolean).join(" · "))}</option>`
    : "";
  return `<option value="">– Baustelle wählen –</option>${legacy}`+
    jobs.map(j=>`<option value="${esc(j.jobId)}" data-name="${esc(j.jobName)}" ${selectedId&&String(j.jobId)===selectedId?"selected":(!selectedId&&selectedName===j.jobName?"selected":"")}>${esc([j.jobId,j.jobName].filter(Boolean).join(" · "))}</option>`).join("");
}
function finkReasonOptions(row){
  const selected=String(row.reason||"");
  const known=KRISTOOL_FINK_REASONS.some(([,label])=>label===selected);
  const legacy=selected&&!known?`<option value="${esc(selected)}" selected>${esc(selected)} · bisheriger Wert</option>`:"";
  return `<option value="">– Finkzeit-Art wählen –</option>${legacy}`+
    KRISTOOL_FINK_REASONS.map(([code,label])=>`<option value="${esc(label)}" ${label===selected?"selected":""}>${esc(code+" · "+label)}</option>`).join("");
}
function segmentContext(row,index){
  if(row.type==="work"){
    const billing=row.billingType==="regie"?"regie":"normal";
    return `<div class="segment-context work-context">
      <label>Baustelle<select class="segment-job" data-index="${index}" ${row.lockedAbsence?"disabled":""}>${jobOptions(row)}</select></label>
      <label>Verrechnung<select class="segment-billing" data-index="${index}" ${row.lockedAbsence?"disabled":""}>
        <option value="normal" ${billing==="normal"?"selected":""}>Normal</option>
        <option value="regie" ${billing==="regie"?"selected":""}>Regie</option>
      </select></label>
    </div>`;
  }
  if(row.type==="pause"||row.type==="lunch"){
    return `<div class="segment-context"><span class="fink-code-badge">003 · Pause / Mittag</span></div>`;
  }
  if(row.type==="up"){
    return `<div class="segment-context up-context">
      <label>Finkzeit / Abwesenheit<select class="segment-fink-reason" data-index="${index}">${finkReasonOptions(row)}</select></label>
    </div>`;
  }
  return "";
}
function originalForSegment(row,index){
  return state.originalSegments.find(item=>item.id===row.id)||state.originalSegments[index]||null;
}
function renderSegments(){
  const box=$("kristineSegments"),rows=state.segments;
  $("earlyStartRow").hidden=state.monthClosed||!rows.some(row=>["work","up"].includes(row.type)&&!row.lockedAbsence);
  if(state.monthClosed){
    box.className="timeline correction-list";
    box.innerHTML=`<p><strong>Monat abgeschlossen · Kriszeit fix</strong></p>${rows.map(row=>`<div class="source-line"><div><strong>${esc(row.from)}–${esc(row.to)}</strong><small>${esc(segmentLabel(row.type))}${row.reason?` · ${esc(row.reason)}`:""}</small></div><span class="source-duration">${durationLabel(Math.max(0,minutes(row.to)-minutes(row.from)))}</span></div>`).join("")}`;
    $("kristineTotal").textContent=durationLabel(workMinutes(rows));
    $("checkKristine").textContent="Monatsabschluss · Änderungen nur noch in der Baustelle";
    $("correctionToolbar").hidden=true;$("segmentActions").hidden=true;$("correctionHistory").hidden=true;
    $("teamTransfer").hidden=true;
    return;
  }
  if(!rows.length){
    box.className="timeline empty";
    box.innerHTML="Für diesen Tag wurden keine KRISTINE-Zeitblöcke gefunden.";
    $("kristineTotal").textContent="0:00 h";
    $("checkKristine").textContent="keine Zeitblöcke gefunden";
    $("correctionToolbar").hidden=true;
    $("segmentActions").hidden=false;
    renderCorrectionHistory();
    renderDietPanel();
    return;
  }
  $("correctionToolbar").hidden=false;
  $("segmentActions").hidden=false;
  $("correctionReason").value=state.correction?.reason||"";
  $("correctionNote").value=visibleCorrectionNote(state.correction?.note||"");
  box.className="timeline correction-list";
  box.innerHTML=rows.map((row,index)=>{
    const original=originalForSegment(row,index);
    const changed=!original||
      original.from!==row.from||original.to!==row.to||original.type!==row.type||
      String(original.jobId||"")!==String(row.jobId||"")||
      String(original.jobName||"")!==String(row.jobName||"")||
      String(original.reason||"")!==String(row.reason||"")||
      String(original.billingType||"normal")!==String(row.billingType||"normal");
    return `<div class="segment-editor ${row.type} ${changed?"changed":""} ${row.requiresConfirmation?"requires-confirmation":""}" data-index="${index}" ${row.lockedAbsence?"":"draggable=\"true\""}>
      <div class="source-line"><span class="segment-dot"></span><div><b>${row.requiresConfirmation?"BESTÄTIGUNG":"Original"}</b><strong>${row.requiresConfirmation&&!row.from?"Von/Bis eintragen":`${esc(original?.from||row.from)}–${esc(original?.to||row.to||"offen")}`}</strong><small>${esc(original?.jobName||row.jobName||segmentLabel(original?.type||row.type))}</small></div><span class="source-duration">${row.requiresConfirmation&&!row.from?"nur bestätigte Dauer":durationLabel(Math.max(0,(minutes(original?.to)-minutes(original?.from))||0))}</span></div>
      <div class="office-line">
        <div class="office-title"><b>${row.lockedAbsence?"Büro":"↕ Büro"}</b><span>${changed?"KORRIGIERT":"UNVERÄNDERT"}</span></div>
        <select class="segment-type" data-index="${index}" aria-label="Art"><option value="work" ${row.type==="work"?"selected":""}>Arbeit</option><option value="pause" ${row.type==="pause"?"selected":""}>Pause</option><option value="lunch" ${row.type==="lunch"?"selected":""}>Mittag</option><option value="up" ${row.type==="up"?"selected":""}>Unproduktiv</option></select>
        <input class="time-input" data-field="from" data-index="${index}" value="${esc(row.from)}" inputmode="numeric" aria-label="Von">
        <span>–</span>
        <input class="time-input" data-field="to" data-index="${index}" value="${esc(row.to||"")}" inputmode="numeric" aria-label="Bis">
        ${row.lockedAbsence?"":`<button class="remove-segment danger-remove" data-index="${index}" title="Zeitblock löschen" aria-label="Zeitblock löschen">×</button>`}
        <strong class="office-duration">${durationLabel(Math.max(0,(minutes(row.to)-minutes(row.from))||0))}</strong>
        ${segmentContext(row,index)}
      </div>
    </div>`;
  }).join("");
  bindSegmentEditors();
  bindSegmentDragDrop();
  updateCorrectionTotals();
  renderCorrectionHistory();
  renderDietPanel();
}

let segmentDragIndex=null;
function moveSegment(fromIndex,toIndex){
  if(fromIndex===toIndex)return;
  const rows=state.segments||[];
  if(fromIndex<0||toIndex<0||fromIndex>=rows.length||toIndex>=rows.length)return;
  if(rows[fromIndex]?.lockedAbsence)return;
  const [row]=rows.splice(fromIndex,1);
  rows.splice(toIndex,0,row);
  renderSegments();
  scheduleCorrectionSave(80);
}
function bindSegmentDragDrop(){
  document.querySelectorAll(".segment-editor[draggable='true']").forEach(editor=>{
    editor.addEventListener("dragstart",event=>{
      segmentDragIndex=Number(editor.dataset.index);
      editor.classList.add("dragging");
      event.dataTransfer.effectAllowed="move";
      try{event.dataTransfer.setData("text/plain",String(segmentDragIndex));}catch{}
    });
    editor.addEventListener("dragend",()=>{
      segmentDragIndex=null;
      document.querySelectorAll(".segment-editor").forEach(x=>x.classList.remove("dragging","drag-over"));
    });
    editor.addEventListener("dragover",event=>{
      event.preventDefault();
      if(segmentDragIndex===null)return;
      editor.classList.add("drag-over");
      event.dataTransfer.dropEffect="move";
    });
    editor.addEventListener("dragleave",()=>editor.classList.remove("drag-over"));
    editor.addEventListener("drop",event=>{
      event.preventDefault();
      editor.classList.remove("drag-over");
      if(segmentDragIndex===null)return;
      moveSegment(segmentDragIndex,Number(editor.dataset.index));
    });
  });
}

function bindSegmentEditors(){
  document.querySelectorAll(".time-input").forEach(input=>{
    input.addEventListener("input",()=>{
      const index=Number(input.dataset.index), field=input.dataset.field;
      state.segments[index][field]=input.value;
      updateCorrectionTotals();
    });
    input.addEventListener("keydown",event=>{
      if(event.key==="Enter"){ event.preventDefault(); input.blur(); }
      if(event.key==="Escape"){ renderSegments(); }
    });
    input.addEventListener("blur",()=>{
      const normalized=normalizeTimeInput(input.value);
      if(!normalized){ toast("Bitte eine gültige Uhrzeit eingeben, z. B. 14:15.",true); return renderSegments(); }
      state.segments[Number(input.dataset.index)][input.dataset.field]=normalized;
      input.value=normalized;
      if(hasForeignSiteWork(state.segments))enforceMinimumLunch(state.segments);
      renderSegments();
      scheduleCorrectionSave(80);
    });
  });
  document.querySelectorAll(".segment-type").forEach(select=>select.addEventListener("change",()=>{
    const row=state.segments[Number(select.dataset.index)];
    row.type=select.value;
    if(row.type==="work"){
      row.reason="";
      row.billingType=row.billingType==="regie"?"regie":"normal";
    }else if(row.type==="up"){
      row.jobId=""; row.jobName=""; row.billingType="";
      if(!row.reason)row.reason="Werkstatt";
    }else{
      row.jobId=""; row.jobName=""; row.reason=""; row.billingType="";
    }
    if(row.type==="lunch"&&hasForeignSiteWork(state.segments))enforceMinimumLunch(state.segments);
    renderSegments();
    scheduleCorrectionSave(80);
  }));
  document.querySelectorAll(".segment-job").forEach(select=>select.addEventListener("change",()=>{
    const row=state.segments[Number(select.dataset.index)];
    row.jobId=select.value;
    row.jobName=select.selectedOptions[0]?.dataset.name||select.selectedOptions[0]?.textContent?.replace(/^\s*[^·]+·\s*/,"")||"";
    if(hasForeignSiteWork(state.segments))enforceMinimumLunch(state.segments);
    renderSegments();
    scheduleCorrectionSave(80);
  }));
  document.querySelectorAll(".segment-billing").forEach(select=>select.addEventListener("change",()=>{
    const row=state.segments[Number(select.dataset.index)];
    row.billingType=select.value==="regie"?"regie":"normal";
    scheduleCorrectionSave(80);
  }));
  document.querySelectorAll(".segment-fink-reason").forEach(select=>select.addEventListener("change",()=>{
    const row=state.segments[Number(select.dataset.index)];
    row.reason=select.value;
    scheduleCorrectionSave(80);
  }));
  document.querySelectorAll(".remove-segment").forEach(button=>button.addEventListener("click",()=>{
    const index=Number(button.dataset.index);
    const row=state.segments[index];
    const label=row?.type==="lunch"?"Mittag":row?.type==="pause"?"Pause":row?.type==="up"?"Unproduktiv":"Arbeitsblock";
    const time=[row?.from,row?.to].filter(Boolean).join("–");
    if(!confirm(`${label}${time?` ${time}`:""} wirklich löschen?`))return;
    state.segments.splice(index,1);
    renderSegments();
    scheduleCorrectionSave(80);
  }));
}
function updateCorrectionTotals(){
  const office=workMinutes(state.segments), original=workMinutes(state.originalSegments);
  $("kristineTotal").textContent=durationLabel(office);
  const diff=office-original;
  $("checkKristine").textContent=`Original ${durationLabel(original)} · Büro ${durationLabel(office)}${diff?` · ${diff>0?"+":""}${diff} min`:" · unverändert"}`;
  document.querySelectorAll(".segment-editor").forEach((editor,index)=>{
    const row=state.segments[index];
    const duration=editor.querySelector(".office-duration");
    if(duration)duration.textContent=durationLabel(Math.max(0,(minutes(row.to)-minutes(row.from))||0));
  });
}
function scheduleCorrectionSave(delay=450){
  if(state.monthClosed)return;
  if((state.segments||[]).length && (state.segments||[]).every(row=>row.lockedAbsence))return;
  clearTimeout(state.saveTimer);
  state.saveTimer=setTimeout(saveCorrection,delay);
}
async function saveCorrection(){
  if(state.monthClosed)return;
  const employeeId=$("employeeSelect").value;
  if(!employeeId)return;
  const invalid=state.segments.some(row=>!normalizeTimeInput(row.from)||!normalizeTimeInput(row.to));
  if(invalid)return;
  const earlyStartConfirmed=$("earlyStartConfirmed").checked;
  const hasEarlyWork=state.segments.some(row=>["work","up"].includes(row.type)&&minutes(row.from)<420);
  if(hasEarlyWork&&!earlyStartConfirmed)return toast("Vor 07:00 begonnen? Bitte mit dem Häkchen „Früher begonnen“ bestätigen.",true);
  const employeeName=$("employeeSelect").selectedOptions[0]?.textContent||employeeId;
  try{
    const data=await request(`/kristine/api/segments/${encodeURIComponent(employeeId)}/${encodeURIComponent(state.activeDate)}`,{
      method:"PUT",
      body:JSON.stringify({employeeName,segments:state.segments,earlyStartConfirmed:earlyStartConfirmed&&hasEarlyWork,reason:$("correctionReason").value,note:correctionNoteWithDiet($("correctionNote").value),correctedBy:"Bettina / Büro"})
    });
    state.segments=cloneSegments(data.segments);
    state.originalSegments=cloneSegments(data.originalSegments||state.originalSegments);
    state.correction=data.correction||state.correction;
    state.dietOverride=parseDietOverride(state.correction?.note||correctionNoteWithDiet($("correctionNote").value));
    renderSegments();
    loadTeamCandidates();
    loadDayQueue();
    toast("Korrektur automatisch gespeichert.");
  }catch(error){ toast(`Korrektur nicht gespeichert: ${error.message}`,true); }
}
function renderCorrectionHistory(){
  const box=$("correctionHistory"),history=state.correction?.history||[];
  if(!history.length){ box.hidden=true; box.innerHTML=""; return; }
  const last=history.at(-1);
  box.hidden=false;
  box.innerHTML=`<strong>Letzte Korrektur</strong><span>${esc(last.by||state.correction.updatedBy||"Büro")} · ${new Date(last.at||state.correction.updatedAt).toLocaleString("de-AT")}${last.reason?` · ${esc(last.reason)}`:""}</span>`;
}
$("earlyStartConfirmed").addEventListener("change",()=>{
  const checkbox=$("earlyStartConfirmed"),first=state.segments.find(row=>["work","up"].includes(row.type)&&!row.lockedAbsence);
  if(!first)return;
  if(checkbox.checked){
    const recorded=minutes(first.actualFrom);
    if(minutes(first.from)>=420&&(recorded!==null&&recorded<420))first.from=first.actualFrom;
    if(minutes(first.from)>=420){
      toast("Bitte den tatsächlichen Arbeitsbeginn vor 07:00 Uhr eintragen.");
      return;
    }
  }else if(minutes(first.from)<420){
    first.from="07:00";
  }
  renderSegments();
  scheduleCorrectionSave(80);
});
$("correctionReason").addEventListener("change",()=>scheduleCorrectionSave(100));
$("correctionNote").addEventListener("change",()=>scheduleCorrectionSave(100));
$("addWorkSegment").addEventListener("click",()=>addSegment("work"));
$("addPauseSegment").addEventListener("click",()=>addSegment("pause"));
$("addUpSegment")?.addEventListener("click",()=>addSegment("up"));
$("resetSegments").addEventListener("click",()=>{
  $("earlyStartConfirmed").checked=false;
  state.segments=cloneSegments(state.originalSegments);
  renderSegments();
  scheduleCorrectionSave(80);
});
function addSegment(type){
  if(state.monthClosed)return;
  const last=state.segments.at(-1);
  const from=last?.to||"07:00";
  const to=minutes(from)!==null?`${String(Math.floor((minutes(from)+30)/60)).padStart(2,"0")}:${String((minutes(from)+30)%60).padStart(2,"0")}`:"07:30";
  state.segments.push({
    id:`seg_${Date.now()}`,type,from,to,
    jobId:type==="work"?(last?.jobId||""):"",
    jobName:type==="work"?(last?.jobName||"Arbeitszeit"):"",
    reason:type==="up"?"Werkstatt":"",
    billingType:type==="work"?(last?.billingType==="regie"?"regie":"normal"):""
  });
  renderSegments();
}
function mapsUrl(row){
  const start=row.startLat&&row.startLng?`${row.startLat},${row.startLng}`:row.startLocation;
  const stop=row.stopLat&&row.stopLng?`${row.stopLat},${row.stopLng}`:row.stopLocation;
  if(!start||!stop)return "";
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(start)}&destination=${encodeURIComponent(stop)}&travelmode=driving`;
}
function employeeOptions(selectedId=""){
  const employees=state.bootstrap?.employees||[];
  return employees.map(employee=>{
    const id=String(employee.id||employee.employeeId||"");
    const name=String(employee.nickname?`${employee.nickname} ${String(employee.name||"").split(/\s+/).slice(1).join(" ")}`:(employee.name||employee.employeeName||id));
    return `<option value="${esc(id)}" ${id===String(selectedId)?"selected":""}>${esc(name)}</option>`;
  }).join("");
}
function openGpsDialog(title,html){
  $("gpsDialogTitle").textContent=title;
  $("gpsDialogBody").innerHTML=html;
  $("gpsDialog").hidden=false;
  document.body.classList.add("dialog-open");
}
function closeGpsDialog(){
  $("gpsDialog").hidden=true;
  $("gpsDialogBody").innerHTML="";
  document.body.classList.remove("dialog-open");
}
document.querySelectorAll("[data-close-dialog]").forEach(el=>el.addEventListener("click",closeGpsDialog));
function rideCard(row,{passenger=false}={}){
  const url=mapsUrl(row);
  const driver=row.effectiveDriver||row.driver||{employeeName:row.assignedEmployeeName||row.driverName};
  if(passenger){
    return `<div class="passenger-relation">
      <div class="passenger-relation-icon">🚐</div>
      <div class="passenger-relation-copy">
        <span>Mitgefahren mit</span>
        <strong>${esc(driver.employeeName||"Kollege")}</strong>
        <small>${esc(row.licensePlate||"ohne Kennzeichen")}${row.vehicleName?` · ${esc(row.vehicleName)}`:""}</small>
      </div>
    </div>`;
  }
  const passengerCount=(row.passengers||[]).length;
  return `<div class="trip"><div class="trip-top"><strong>${esc(row.startTime)}–${esc(row.arrivalTime)}</strong><span class="plate-chip">${esc(row.licensePlate||"ohne Kennzeichen")}</span><label class="private-check"><input type="checkbox" data-row="${esc(row.id)}" ${row.isPrivate?"checked":""}> Privatfahrt</label></div><div class="trip-driver"><span>Fahrer: <strong>${esc(driver.employeeName||row.driverName||"nicht zugeordnet")}</strong></span><button class="trip-tool" data-driver-row="${esc(row.id)}">Fahrer ändern</button><button class="trip-tool" data-passenger-row="${esc(row.id)}">Mitfahrer${passengerCount?` (${passengerCount})`:""}</button></div><div class="trip-route"><div><strong title="${esc(row.startLocation)}">${esc(row.startLocation||"Start unbekannt")}</strong><small>${esc(row.startTime)}</small></div><div class="route-arrow">→</div><div><strong title="${esc(row.stopLocation)}">${esc(row.stopLocation||"Ziel unbekannt")}</strong><small>Ankunft ${esc(row.arrivalTime)}${row.departureTime?` · weiter ${esc(row.departureTime)}`:""}</small></div></div><div class="trip-meta"><span>${km(row.distanceKm)}</span><span>Fahrt ${secondsLabel(row.travelSeconds)}</span><span>Aufenthalt ${secondsLabel(row.staySeconds)}</span>${url?`<a class="map-link" href="${esc(url)}" target="_blank" rel="noopener">🗺 Karte</a>`:""}</div></div>`;
}

function passengerRelations(rows){
  const relations=new Map();
  for(const row of rows||[]){
    const driver=row.effectiveDriver||row.driver||{employeeName:row.assignedEmployeeName||row.driverName};
    const driverName=String(driver.employeeName||"Kollege").trim();
    const driverId=String(driver.employeeId||row.assignedEmployeeId||driverName);
    const plate=String(row.licensePlate||"ohne Kennzeichen").trim();
    const vehicleName=String(row.vehicleName||"").trim();
    const key=`${driverId}::${plate}::${vehicleName}`;
    if(!relations.has(key)){
      relations.set(key,{
        ...row,
        effectiveDriver:{...driver,employeeName:driverName},
        relationCount:0
      });
    }
    relations.get(key).relationCount+=1;
  }
  return [...relations.values()];
}

function renderTrips(){
  const box=$("gpsTrips"),rows=state.dayRows,passengers=state.passengerRows;
  if(!rows.length&&!passengers.length){
    box.className="trips empty";
    box.textContent="Keine GPS-Fahrt und keine Mitfahrt für diese Tagesfolie.";
    $("gpsVehicles").hidden=true;
    $("checkGps").textContent=groupsForDate(state.activeDate).length?"keine Fahrt diesem Mitarbeiter zugeordnet":"noch kein GPS für diesen Tag";
    updateGpsTotals();
    return;
  }
  const vehicles=new Map();
  rows.forEach(row=>{
    const key=`${row.licensePlate||"ohne Kennzeichen"}|${row.vehicleName||""}`;
    if(!vehicles.has(key))vehicles.set(key,{licensePlate:row.licensePlate||"ohne Kennzeichen",vehicleName:row.vehicleName||"",trips:0,km:0});
    const vehicle=vehicles.get(key);
    vehicle.trips+=1;
    vehicle.km+=Number(row.distanceKm||0);
  });
  $("gpsVehicles").hidden=!vehicles.size;
  $("gpsVehicles").innerHTML=vehicles.size
    ? `<strong>Eigene Fahrzeuge an diesem Tag</strong>${[...vehicles.values()].map(vehicle=>`<span><b>${esc(vehicle.licensePlate)}</b>${vehicle.vehicleName?` · ${esc(vehicle.vehicleName)}`:""}<small>${vehicle.trips} Bewegungen${vehicle.km?` · ${km(vehicle.km)}`:""}</small></span>`).join("")}`
    : "";
  box.className="trips";
  const relations=passengerRelations(passengers);
  box.innerHTML=`${rows.length?`<div class="trip-section-title">Eigene Fahrten</div>${rows.map(row=>rideCard(row)).join("")}`:""}${relations.length?`<div class="trip-section-title">Mitgefahren</div><div class="passenger-relations">${relations.map(row=>rideCard(row,{passenger:true})).join("")}</div>`:""}`;
  box.querySelectorAll('input[data-row]').forEach(input=>input.addEventListener("change",()=>markPrivate(input.dataset.row,input.checked)));
  box.querySelectorAll('[data-driver-row]').forEach(button=>button.addEventListener("click",()=>editRideDriver(button.dataset.driverRow)));
  box.querySelectorAll('[data-passenger-row]').forEach(button=>button.addEventListener("click",()=>editRidePassengers(button.dataset.passengerRow)));
  updateGpsTotals();
}
function editRideDriver(rowId){
  const row=state.dayRows.find(item=>item.id===rowId); if(!row)return;
  const current=row.effectiveDriver?.employeeId||row.assignedEmployeeId||"";
  openGpsDialog("Fahrer dieser Fahrt ändern",`<p class="dialog-note"><strong>${esc(row.startTime)}–${esc(row.arrivalTime)}</strong> · ${esc(row.licensePlate||"ohne Kennzeichen")}<br>${esc(row.startLocation)} → ${esc(row.stopLocation)}</p><label class="dialog-field">Tatsächlicher Fahrer<select id="dialogDriver"><option value="">nicht zugeordnet</option>${employeeOptions(current)}</select></label><label class="dialog-check"><input type="checkbox" id="dialogDriverScope"> Alle Fahrten mit diesem Kennzeichen an diesem Tag ebenfalls zuordnen</label><div class="dialog-warning">Privatfahrten werden nach der Änderung dem neuen Fahrer zugerechnet.</div><button class="btn primary dialog-save" id="saveRideDriver">Fahrer übernehmen</button>`);
  $("saveRideDriver").addEventListener("click",()=>saveRideDriver(row));
}
async function saveRideDriver(row){
  const employeeId=$("dialogDriver").value;
  const employeeName=$("dialogDriver").selectedOptions[0]?.textContent||"";
  const scope=$("dialogDriverScope").checked;
  const targets=scope?state.dayRows.filter(item=>item.date===row.date&&String(item.licensePlate||"")===String(row.licensePlate||"")):[row];
  try{
    for(const target of targets){
      await request(`/kristine/api/gps/imports/${encodeURIComponent(state.gpsImport.id)}/rows/${encodeURIComponent(target.id)}`,{method:"PUT",body:JSON.stringify({assignedEmployeeId:employeeId,assignedEmployeeName:employeeName})});
    }
    closeGpsDialog(); toast(scope?`${targets.length} Fahrten wurden neu zugeordnet.`:"Fahrer wurde geändert."); await loadDay();
  }catch(error){toast(error.message,true)}
}
function editRidePassengers(rowId){
  const row=state.dayRows.find(item=>item.id===rowId); if(!row)return;
  const selected=new Set((row.passengers||[]).map(item=>String(item.employeeId)));
  const driverId=String(row.effectiveDriver?.employeeId||row.assignedEmployeeId||"");
  const checks=(state.bootstrap?.employees||[]).map(employee=>{
    const id=String(employee.id||employee.employeeId||""); const name=String(employee.nickname?`${employee.nickname} ${String(employee.name||"").split(/\s+/).slice(1).join(" ")}`:(employee.name||employee.employeeName||id));
    if(!id||id===driverId)return "";
    return `<label class="passenger-option"><input type="checkbox" value="${esc(id)}" data-name="${esc(name)}" ${selected.has(id)?"checked":""}><span>${esc(name)}</span></label>`;
  }).join("");
  openGpsDialog("Mitfahrer festlegen",`<p class="dialog-note"><strong>${esc(row.startTime)}–${esc(row.arrivalTime)}</strong> · ${esc(row.licensePlate||"ohne Kennzeichen")}<br>Fahrer: ${esc(row.effectiveDriver?.employeeName||row.driverName)}</p><div class="passenger-list">${checks||"Keine weiteren Mitarbeiter vorhanden."}</div><button class="btn primary dialog-save" id="saveRidePassengers">Mitfahrer übernehmen</button>`);
  $("saveRidePassengers").addEventListener("click",()=>saveRidePassengers(row));
}
async function saveRidePassengers(row){
  const passengers=[...$("gpsDialogBody").querySelectorAll('.passenger-option input:checked')].map(input=>({employeeId:input.value,employeeName:input.dataset.name}));
  try{
    const data=await request(`/kristine/api/gps/imports/${encodeURIComponent(state.gpsImport.id)}/rows/${encodeURIComponent(row.id)}`,{method:"PUT",body:JSON.stringify({passengers})});
    row.passengers=data.row.passengers||passengers;
    closeGpsDialog(); renderTrips(); toast(passengers.length?`${passengers.length} Mitfahrer gespeichert.`:"Mitfahrer entfernt.");
  }catch(error){toast(error.message,true)}
}
function updateGpsTotals(){
  const rows=state.dayRows;
  const dist=rows.reduce((s,r)=>s+Number(r.distanceKm||0),0);
  const priv=rows.filter(r=>r.isPrivate).reduce((s,r)=>s+Number(r.distanceKm||0),0);
  $("gpsTripCount").textContent=String(rows.length);
  $("gpsDistance").textContent=km(dist);
  $("gpsPrivate").textContent=km(priv);
  const relations=passengerRelations(state.passengerRows);
  const rideText=relations.length
    ? ` · mitgefahren mit ${relations.map(row=>(row.effectiveDriver||row.driver||{}).employeeName||"Kollege").join(", ")}`
    : "";
  $("checkGps").textContent=`${rows.length} eigene Fahrten${rideText} · ${km(dist)} · ${km(priv)} privat`;
}
async function markPrivate(rowId,isPrivate){
  try{
    await request(`/kristine/api/gps/imports/${encodeURIComponent(state.gpsImport.id)}/rows/${encodeURIComponent(rowId)}`,{method:"PUT",body:JSON.stringify({isPrivate})});
    const row=state.dayRows.find(r=>r.id===rowId);
    if(row)row.isPrivate=isPrivate;
    updateGpsTotals();
    toast(isPrivate?"Fahrt als privat markiert.":"Privat-Markierung entfernt.");
  }catch(error){toast(error.message,true)}
}




function ensureCompactReleaseControls(){
  const card=$("releaseCard"); if(!card)return {};

  const legacy=[...document.querySelectorAll("[data-release-check]")];
  legacy.forEach(input=>{
    const row=input.closest("label")||input.parentElement;
    if(row)row.style.setProperty("display","none","important");
    input.disabled=true; input.tabIndex=-1;
  });

  let grid=$("releaseCompactGrid");
  if(!grid){
    grid=document.createElement("div");
    grid.id="releaseCompactGrid";
    grid.style.cssText="display:grid;grid-template-columns:minmax(320px,1fr) minmax(260px,.8fr);gap:18px 22px;align-items:start;margin:10px 0 16px";

    const list=document.createElement("div");
    list.id="releaseCheckSummary";
    list.style.cssText="display:grid;gap:10px;padding:4px 0";
    list.innerHTML=[
      "Zeiten geprüft","Regie geprüft / nicht erforderlich","Tagesabschluss geprüft",
      "Taggeld geprüft","FL-Stunden / FL-Tag geprüft","CH-Stunden / CH-Tag geprüft"
    ].map(text=>`<div style="display:flex;gap:8px;align-items:center;font-weight:700;color:#404840"><span style="color:#2f8c4c;font-size:18px;font-weight:900">•</span><span>${esc(text)}</span></div>`).join("");

    const side=document.createElement("div");
    side.id="releaseMasterSide";
    side.style.cssText="display:flex;align-items:stretch";

    const freeWrap=document.createElement("div");
    freeWrap.id="releaseModelFreeWrap";
    freeWrap.style.cssText="display:none;grid-column:1/-1";

    grid.append(list,side,freeWrap);

    const oldContainer=legacy[0]?.closest("label")?.parentElement;
    if(oldContainer)oldContainer.parentElement?.insertBefore(grid,oldContainer);
    else {
      const reviewer=$("releaseReviewer");
      (reviewer?.closest("label")||reviewer||$("releaseAndNext"))?.before(grid);
    }
  }

  let master=$("releaseMasterCheck");
  if(!master){
    const label=document.createElement("label");
    label.style.cssText="display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:84px;padding:14px 16px;border:1px solid #d9ddd9;border-radius:12px;background:#f6faf6;cursor:pointer;font-weight:900";
    label.innerHTML='<input id="releaseMasterCheck" type="checkbox" style="width:auto;cursor:pointer"> <span>Angaben geprüft<br>und vollständig</span>';
    $("releaseMasterSide")?.appendChild(label);
    master=$("releaseMasterCheck");
    master?.addEventListener("change",renderRelease);
  }

  let freeButton=$("releaseModelFreeButton");
  if(!freeButton){
    freeButton=document.createElement("button");
    freeButton.type="button"; freeButton.id="releaseModelFreeButton";
    freeButton.style.cssText="display:flex;width:100%;align-items:center;gap:10px;text-align:left;color:#202020;background:#f8f8f8;border:1px solid #ddd;border-radius:10px;padding:10px 14px;cursor:pointer";
    freeButton.innerHTML='<span id="releaseModelFreeMark" style="width:22px;font-size:20px">☐</span><span><strong>Heute laut Arbeitszeitmodell kein Arbeitstag</strong><br><small>0:00 h · keine Abwesenheit und kein ZA</small></span>';
    $("releaseModelFreeWrap")?.appendChild(freeButton);
    freeButton.addEventListener("click",()=>{
      if(freeButton.disabled)return;
      state.modelFreeConfirmed=!state.modelFreeConfirmed;
      renderRelease();
    });
  }

  const hasRealTime=(state.segments||[]).some(row=>row.from&&row.to);
  const showFree=selectedEmployeeScheduledFree()&&!hasRealTime;
  const wrap=$("releaseModelFreeWrap");
  if(wrap)wrap.style.display=showFree?"block":"none";
  if(!showFree)state.modelFreeConfirmed=false;
  const mark=$("releaseModelFreeMark");
  if(mark)mark.textContent=state.modelFreeConfirmed?"☑":"☐";

  return {master,freeButton,showFree};
}
function releaseChecks(){
  const {master}=ensureCompactReleaseControls()||{};
  const checked=Boolean(master?.checked);
  // Backend-Kompatibilität: bisherige sechs Kontrollpunkte bleiben gespeichert,
  // die Oberfläche verlangt aber nur noch eine Bestätigung.
  return {
    times:checked,
    regie:checked,
    close:checked,
    diet:checked,
    fl:checked,
    ch:checked
  };
}

function releaseComplete(){
  const {master,showFree}=ensureCompactReleaseControls();
  if(!master?.checked)return false;
  if(showFree&&!state.modelFreeConfirmed)return false;
  return true;
}
function releaseQueueIndex(){
  const id=String($("employeeSelect")?.value||"");
  return state.dayQueue.findIndex(item=>String(item.employeeId)===id);
}
function releaseDateTime(value){
  if(!value)return "–";
  try{return new Intl.DateTimeFormat("de-AT",{dateStyle:"short",timeStyle:"short"}).format(new Date(value));}catch{return value}
}
function renderRelease(){
  const card=$("releaseCard"); if(!card)return;
  const compactControls=ensureCompactReleaseControls()||{};
  const release=state.release;
  const released=Boolean(release?.released&&release?.returned!==true);
  card.classList.toggle("released",released);
  const pill=$("releasePill");
  pill.textContent=release?.returned?"ZURÜCK ZUR PRÜFUNG":released?"FREIGEGEBEN":"NICHT FREIGEGEBEN";
  pill.className=`pill ${released?"released":"open"}`;
  $("releaseBy").textContent=released?(release.reviewer||"–"):"–";
  $("releaseAt").textContent=released?releaseDateTime(release.releasedAt):"wird bei Freigabe gesetzt";
  if(released&&release.reviewer)$("releaseReviewer").value=release.reviewer;
  if(released)$("releaseNote").value=release.note||"";
  const audit=$("releaseAuditCompact");
  if(audit)audit.hidden=!released;
  const saved=release?.checks||{};
  const savedValues=Object.values(saved);
  const savedComplete=savedValues.length? savedValues.every(Boolean) : released;
  if(compactControls.master){
    if(released)compactControls.master.checked=savedComplete;
    compactControls.master.disabled=released;
    compactControls.master.closest("label").style.cursor=released?"default":"pointer";
  }
  if(compactControls.freeButton){
    compactControls.freeButton.disabled=released;
    compactControls.freeButton.style.cursor=released?"default":"pointer";
  }
  document.querySelectorAll("[data-release-check]").forEach(input=>{input.disabled=released;});
  $("releaseReviewer").disabled=released;
  $("releaseNote").disabled=released;
  const btn=$("releaseAndNext");
  btn.disabled=released||!releaseComplete()||!$("employeeSelect")?.value;
  btn.textContent=released?"✓ Bereits freigegeben":"✓ Freigeben & nächster MA";
  // Kein irreführender roter Verbots-Cursor: klickbar = Hand, gesperrt = neutral.
  btn.style.cursor=btn.disabled?"default":"pointer";
  if(compactControls.master){
    compactControls.master.closest("label").style.cursor=released?"default":"pointer";
  }
  if(compactControls.freeButton){
    compactControls.freeButton.style.cursor=released?"default":"pointer";
  }
  const idx=releaseQueueIndex(), total=state.dayQueue.length;
  $("releasePosition").textContent=idx>=0?`Mitarbeiter ${idx+1} von ${total} · ${$("employeeSelect").selectedOptions[0]?.textContent||""}`:"Mitarbeiter auswählen";
  $("previousEmployee").disabled=idx<=0;
  $("nextEmployee").disabled=idx<0||idx>=total-1;
}
async function loadRelease(){
  const employeeId=$("employeeSelect")?.value;
  const requestedEmployeeId=String(employeeId||"");

  // Jeder Mitarbeiter startet mit seiner eigenen, leeren Prüfliste.
  // Die Haken vom zuvor geöffneten Mitarbeiter dürfen nicht im DOM hängen bleiben.
  document.querySelectorAll("[data-release-check]").forEach(input=>{
    input.checked=false;
    input.disabled=false;
  });
  ensureCompactReleaseControls();
  if($("releaseMasterCheck")){$("releaseMasterCheck").checked=false;$("releaseMasterCheck").disabled=false}
  state.modelFreeConfirmed=false;

  state.release=null;
  state.vacationConflict=null;
  renderRelease();
  if(!employeeId||!state.activeDate){state.release=null;renderRelease();return}
  try{
    const data=await request(`/kristine/api/day-release/${encodeURIComponent(employeeId)}/${encodeURIComponent(state.activeDate)}`);
    if(String($("employeeSelect")?.value||"")!==requestedEmployeeId)return;
    state.release=data.release||null;
    state.vacationConflict=data.vacationConflict||null;
    if(state.vacationConflict&&!state.vacationConflict.decision)toast("Arbeit und Urlaub: bei Freigabe bitte Entscheidung treffen.",true);
  }catch(error){state.release=null;console.warn("Freigabestatus konnte nicht geladen werden:",error)}
  renderRelease();
}
async function navigateRelease(direction,{unreleasedOnly=false}={}){
  const idx=releaseQueueIndex(); if(idx<0)return;
  let target=null;
  if(unreleasedOnly){
    for(let step=1;step<=state.dayQueue.length;step++){
      const candidate=state.dayQueue[(idx+step)%state.dayQueue.length];
      if(candidate&&!candidate.released){target=candidate;break}
    }
  }else target=state.dayQueue[idx+direction]||null;
  if(target)await openQueueEmployee(target.employeeId,target.driverKey||"");
  else toast(unreleasedOnly?"Alle Mitarbeiter dieses Tages sind freigegeben.":"Kein weiterer Mitarbeiter.");
}
async function saveReleaseAndNext(){
  const employeeId=$("employeeSelect")?.value;
  const employeeName=$("employeeSelect")?.selectedOptions[0]?.textContent||employeeId;
  const reviewer=$("releaseReviewer").value.trim();
  if(!releaseComplete())return toast("Bitte alle Kontrollpunkte bestätigen.",true);
  if(!reviewer)return toast("Bitte Name der Kontrolle eintragen.",true);
  let vacationDecision=state.vacationConflict?.decision||"";
  if(state.vacationConflict&&!vacationDecision){
    const answer=prompt("Arbeit und Urlaub am selben Tag. 1 = Arbeit, 2 = Urlaub, 3 = beides (getrennte Zeitblöcke).","1");
    if(answer===null)return;
    vacationDecision=({"1":"work","2":"vacation","3":"both"})[answer.trim()]||"";
    if(!vacationDecision)return toast("Bitte 1, 2 oder 3 eingeben.",true);
    if(vacationDecision==="both"&&!state.vacationConflict.canBoth)return toast("Bitte zuerst getrennte Arbeits- und Urlaubszeitblöcke eintragen.",true);
    if(!confirm("Auswahl bestätigen? Die ursprünglichen Buchungen bleiben bis zum Monatsabschluss erhalten."))return;
  }
  try{
    const data=await request(`/kristine/api/day-release/${encodeURIComponent(employeeId)}/${encodeURIComponent(state.activeDate)}`,{
      method:"PUT",
      body:JSON.stringify({employeeName,reviewer,note:$("releaseNote").value.trim(),checks:releaseChecks(),vacationDecision,vacationSignature:state.vacationConflict?.signature||""})
    });
    state.release=data.release;
    const q=state.dayQueue.find(item=>String(item.employeeId)===String(employeeId)); if(q){q.released=true;q.returned=false;q.returnedReason=""}
    renderDayQueue(); renderRelease();
    toast(`${employeeName} kontrolliert und freigegeben.`);
    if(state.dayQueue.length&&state.dayQueue.every(item=>item.released)){
      await openDayControlOverview({auto:true});
      return;
    }
    await navigateRelease(1,{unreleasedOnly:true});
  }catch(error){toast(`Freigabe nicht gespeichert: ${error.message}`,true)}
}
document.addEventListener("change",event=>{
  if(event.target?.matches?.("[data-release-check]"))renderRelease();
});
document.addEventListener("click",event=>{
  if(event.target?.id==="releaseAndNext")saveReleaseAndNext();
  if(event.target?.id==="previousEmployee")navigateRelease(-1);
  if(event.target?.id==="nextEmployee")navigateRelease(1);
  if(event.target?.id==="openDayControl")openDayControlOverview();
  if(event.target?.id==="closeDayControl")closeDayControlOverview();
  if(event.target?.id==="confirmDayControl")confirmWholeDay();
  if(event.target?.id==="dayControlModal")closeDayControlOverview();
});

function setPhase(phase){
  if(!["times","regie","release"].includes(phase)) phase="times";
  state.phase=phase;
  const grid=$("comparisonGrid");
  grid.classList.remove("phase-times","phase-regie","phase-release");
  grid.classList.add(`phase-${phase}`);
  document.querySelectorAll(".phase-button").forEach(button=>{
    button.classList.toggle("active",button.dataset.phase===phase);
  });
  if($("dietPanel"))$("dietPanel").hidden=phase!=="release";
  if(phase==="release"){renderDietPanel();renderRelease();}
}
document.querySelectorAll(".phase-button").forEach(button=>{
  button.addEventListener("click",()=>setPhase(button.dataset.phase));
});

function selectedEmployee(){
  const option=$("employeeSelect").selectedOptions[0];
  return {
    employeeId:String($("employeeSelect").value||""),
    employeeName:String(option?.textContent||"").trim()
  };
}
function currentWorkJobs(){
  const jobs=new Map();
  state.segments.filter(row=>row.type==="work"&&row.jobId).forEach(row=>{
    jobs.set(String(row.jobId),String(row.jobName||row.jobId));
  });
  return [...jobs].map(([jobId,jobName])=>({jobId,jobName}));
}
async function loadTeamCandidates(){
  if(state.monthClosed){$("teamTransfer").hidden=true;return;}
  const source=selectedEmployee();
  const teamBox=$("teamTransfer");
  const candidatesBox=$("teamCandidates");
  if(!source.employeeId||!state.activeDate||!state.segments.length){
    teamBox.hidden=true;
    state.teamCandidates=[];
    return;
  }
  try{
    const data=await request(`/kristine/api/team-candidates/${encodeURIComponent(source.employeeId)}/${encodeURIComponent(state.activeDate)}`);
    state.teamCandidates=data.candidates||[];
    state.teamJobs=data.sourceJobs||currentWorkJobs();
    teamBox.hidden=!state.teamCandidates.length;
    if(teamBox.hidden){
      $("teamTransferBody").hidden=true;
      return;
    }
    candidatesBox.innerHTML=state.teamCandidates.map(candidate=>`
      <label class="team-candidate">
        <input type="checkbox" value="${esc(candidate.employeeId)}" data-name="${esc(candidate.employeeName)}">
        <span>
          <strong>${esc(candidate.employeeName)}</strong>
          <small>${candidate.segmentCount?`${candidate.segmentCount} vorhandene Zeitblöcke`:"noch keine Zeitblöcke"} · persönliche GPS-Daten bleiben unverändert</small>
        </span>
        <span class="shared-job">${esc((candidate.sharedJobs||[]).map(job=>job.jobName||job.jobId).join(", ")||"gleiche Baustelle")}</span>
      </label>`).join("");
  }catch(error){
    teamBox.hidden=true;
    state.teamCandidates=[];
    console.warn("Teamabgleich konnte nicht vorbereitet werden:",error);
  }
}
$("toggleTeamTransfer").addEventListener("click",()=>{
  const body=$("teamTransferBody");
  body.hidden=!body.hidden;
  $("toggleTeamTransfer").textContent=body.hidden?"Für Team übernehmen":"Teamabgleich schließen";
});
$("applyTeamCorrection").addEventListener("click",async()=>{
  const source=selectedEmployee();
  const selected=[...$("teamCandidates").querySelectorAll('input[type="checkbox"]:checked')];
  if(!selected.length)return toast("Bitte mindestens einen Mitarbeiter auswählen.",true);
  if(!state.segments.length)return toast("Es sind keine Zeitblöcke zum Übernehmen vorhanden.",true);
  const button=$("applyTeamCorrection");
  button.disabled=true;
  button.textContent="Tagesfolien werden vorbereitet …";
  const results=[];
  for(const input of selected){
    const employeeId=input.value;
    const employeeName=input.dataset.name;
    const stamp=Date.now();
    const copiedSegments=state.segments.map((segment,index)=>({
      ...segment,
      id:`team_${employeeId}_${state.activeDate}_${stamp}_${index}`
    }));
    try{
      await request(`/kristine/api/segments/${encodeURIComponent(employeeId)}/${encodeURIComponent(state.activeDate)}`,{
        method:"PUT",
        body:JSON.stringify({
          employeeName,
          segments:copiedSegments,
          reason:state.correction?.reason||$("correctionReason").value||"Für Team übernommen",
          note:state.correction?.note||$("correctionNote").value||`Zeitkorrektur von ${source.employeeName} für das Baustellenteam vorbereitet.`,
          correctedBy:"Bettina / Büro",
          copiedFrom:source
        })
      });
      results.push({employeeName,ok:true});
    }catch(error){
      results.push({employeeName,ok:false,error:error.message});
    }
  }
  button.disabled=false;
  button.textContent="Ausgewählte Tagesfolien vorbereiten";
  const ok=results.filter(row=>row.ok);
  const failed=results.filter(row=>!row.ok);
  const old=$("teamTransferBody").querySelector(".team-result");
  if(old)old.remove();
  const note=document.createElement("div");
  note.className="team-result";
  note.textContent=failed.length
    ? `${ok.length} Tagesfolien vorbereitet, ${failed.length} konnten nicht übernommen werden.`
    : `${ok.length} Tagesfolien vorbereitet. Persönliche GPS-Daten blieben unverändert.`;
  $("teamTransferBody").appendChild(note);
  await loadDayQueue();
  toast(failed.length?`${ok.length} übernommen · ${failed.length} prüfen`:`Für ${ok.length} Mitarbeiter übernommen.`,Boolean(failed.length));
});

init();



// 0023.52 · robuste Modals: Öffnen, Schließen, Speichern, PDF.
document.addEventListener("click",event=>{
  const target=event.target;
  const button=target?.closest?.(
    "#openEmployeeLogic,#closeEmployeeLogic,#saveEmployeeLogic,"+
    "#openDietReport,#closeDietReport,#createDietReport,#saveDietRules,#openPayrollRules,[data-diet-preset],"+
    "#openBuakVacationReport,#closeBuakVacationReport,#createBuakVacationReport"
  );

  if(button){
    event.preventDefault();
    if(button.id==="openEmployeeLogic") return openEmployeeLogic();
    if(button.id==="closeEmployeeLogic") return closeEmployeeLogic();
    if(button.id==="saveEmployeeLogic") return saveEmployeeLogic();
    if(button.id==="openDietReport") return openDietReport();
    if(button.id==="closeDietReport") return closeDietReport();
    if(button.id==="createDietReport") return createDietReport();
    if(button.id==="saveDietRules") return saveDietRules();
    if(button.id==="openPayrollRules") return openPayrollRules();
    if(button.dataset.dietPreset) return selectDietPeriod(button.dataset.dietPreset);
    if(button.id==="openBuakVacationReport") return openBuakVacationReport();
    if(button.id==="closeBuakVacationReport") return closeBuakVacationReport();
    if(button.id==="createBuakVacationReport") return createBuakVacationReport();
  }

  if(target?.id==="employeeLogicModal")closeEmployeeLogic();
  if(target?.id==="dietReportModal")closeDietReport();
  if(target?.id==="buakVacationModal")closeBuakVacationReport();
});

document.addEventListener("keydown",event=>{
  if(event.key!=="Escape")return;
  if($("employeeLogicModal")&&!$("employeeLogicModal").hidden)closeEmployeeLogic();
  if($("dietReportModal")&&!$("dietReportModal").hidden)closeDietReport();
  if($("buakVacationModal")&&!$("buakVacationModal").hidden)closeBuakVacationReport();
});
