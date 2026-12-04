"use strict";

(function(){
  const escape=value=>String(value??"").replace(/[&<>"']/g,ch=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[ch]));
  const number=value=>Number(value).toLocaleString("de-AT",{maximumFractionDigits:2});
  const money=value=>Number(value).toLocaleString("de-AT",{minimumFractionDigits:2,maximumFractionDigits:2})+" €";
  const iso=date=>date.toISOString().slice(0,10);
  function weekBounds(year,week){
    const january=new Date(Date.UTC(year,0,4)),weekday=(january.getUTCDay()+6)%7;
    const monday=new Date(Date.UTC(year,0,4-weekday+(week-1)*7));
    return {from:iso(monday),to:iso(new Date(monday.getTime()+6*86400000))};
  }
  function windowsIn(text){
    const words=String(text||"").replace(/\s+/g," ");
    const start=words.match(/Beginn\s*[:.]?\s*KW\s*(\d{1,2})\s*[/.-]\s*(20\d\d)/i);
    const end=words.match(/Fertigstellung\s*[:.]?\s*KW\s*(\d{1,2})\s*[/.-]\s*(20\d\d)/i);
    if(!start||!end)return [];
    const ranges=[{label:"Ausführung laut Werkvertrag",from:weekBounds(+start[2],+start[1]).from,to:weekBounds(+end[2],+end[1]).to}];
    // This annex contains a raster diagram. Its two manually verified rows
    // are tied to the document reference, title, and exact contract weeks.
    if(/78025 Alte Landstra(?:ß|ss)e 16\s*A\s*\+\s*B/i.test(words)&&/Bauablaufplan.*03\.12\.2026/i.test(words)&&
       +start[1]===14&&+end[1]===19&&+start[2]===2027&&+end[2]===2027){
      return [
        {label:"Betonsanierung 16a · KW 14–16",from:weekBounds(2027,14).from,to:weekBounds(2027,16).to},
        {label:"Betonsanierung 16b · KW 16–19",from:weekBounds(2027,16).from,to:weekBounds(2027,19).to}
      ];
    }
    return ranges;
  }
  function netIn(text){
    const match=String(text||"").match(/Auftragssumme ermäßigt[^\r\n]*?([\d.]+,\d{2})\s*$/im);
    return match?Number(match[1].replace(/\./g,"").replace(",",".")):null;
  }
  async function open({jobId,label,calc,source,api}){
    if(document.getElementById("contractPlanning"))return;
    const dialog=document.createElement("dialog");dialog.id="contractPlanning";
    dialog.style.cssText="width:min(790px,calc(100% - 2rem));max-height:88vh;overflow:auto;padding:1.4rem;border:1px solid #d5dfd8;border-radius:12px";
    const windows=windowsIn(source),contractNet=netIn(source);
    dialog.innerHTML=`<form style="display:grid;gap:12px">
      <header style="display:flex;justify-content:space-between;align-items:start;gap:12px"><div><h2 style="margin:0">Auftrag einplanen</h2><p>${escape(label)}</p></div><button type="button" data-close>Schließen</button></header>
      <div style="display:flex;gap:10px;flex-wrap:wrap">
       <label>Planungsbetrag netto (€)<input name="net" type="number" min="0.01" step="0.01" value="${escape(contractNet||calc.fixed||"")}" required></label>
       <label>Stundensatz netto (€)<input name="rate" type="number" min="0.01" step="0.01" value="${escape(calc.rate||"")}" required></label>
       <label>Materialanteil (%)<input name="material" type="number" min="0" max="99.99" step="0.01" value="${escape(calc.pct||0)}" required></label>
       <label>Stunden je Person und Tag<input name="dailyHours" type="number" min="0.1" max="12" step="0.1" value="8" required></label>
      </div>
      <fieldset><legend>Ausführungsfenster</legend><div data-windows></div><div data-bars aria-label="Zeitfenster als Balken"></div><button type="button" data-add>+ Abschnitt</button></fieldset>
      <fieldset><legend>Mannschaft auswählen</legend><div data-team style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:5px">Mitarbeiter werden geladen …</div></fieldset>
      <p data-result role="status" style="white-space:pre-line"></p>
      <details data-preview-list hidden><summary>Einsatztage ansehen</summary><div data-rows></div></details>
      <div style="display:flex;gap:10px;flex-wrap:wrap"><button type="submit">Berechnen und Vorschau</button><button type="button" data-save disabled>Mannschaft in KRISPLAN einteilen</button></div>
    </form>`;
    document.body.append(dialog);
    dialog.addEventListener("close",()=>dialog.remove(),{once:true});
    const form=dialog.querySelector("form"),result=dialog.querySelector("[data-result]"),save=dialog.querySelector("[data-save]");
    let preview=null,busy=false;
    function drawBars(){
      const ranges=[...dialog.querySelectorAll("[data-window]")].map(row=>({
        label:row.querySelector("[data-label]").value,
        start:Date.parse(row.querySelector("[data-from]").value),
        end:Date.parse(row.querySelector("[data-to]").value)+86400000
      })).filter(row=>Number.isFinite(row.start)&&row.end>row.start);
      const min=Math.min(...ranges.map(row=>row.start)),max=Math.max(...ranges.map(row=>row.end));
      dialog.querySelector("[data-bars]").innerHTML=ranges.map(row=>`<div style="background:#edf1eb;border-radius:4px;margin:.3rem 0"><div title="${escape(row.label)}" style="margin-left:${100*(row.start-min)/(max-min)}%;width:${100*(row.end-row.start)/(max-min)}%;height:.65rem;background:#3c8059;border-radius:4px"></div></div>`).join("");
    }
    const clear=()=>{preview=null;save.disabled=true;dialog.querySelector("[data-preview-list]").hidden=true;result.textContent="";drawBars();};
    function addWindow(window={}){
      const row=document.createElement("div");row.dataset.window="";row.style.cssText="display:flex;flex-wrap:wrap;gap:6px;margin:.45rem 0";
      row.innerHTML=`<input data-label aria-label="Abschnitt" value="${escape(window.label||"Ausführung")}"><label>Von <input data-from type="date" value="${escape(window.from||"")}" required></label><label>Bis <input data-to type="date" value="${escape(window.to||"")}" required></label><button type="button" aria-label="Abschnitt entfernen">×</button>`;
      row.querySelector("button").onclick=()=>{row.remove();clear()};
      dialog.querySelector("[data-windows]").append(row);
    }
    (windows.length?windows:[{}]).forEach(addWindow);
    drawBars();
    dialog.querySelector("[data-add]").onclick=()=>{addWindow();clear()};
    dialog.querySelector("[data-close]").onclick=()=>dialog.close();
    form.oninput=clear;
    const payload=()=>({
      jobId,net:+form.elements.net.value,rate:+form.elements.rate.value,material:+form.elements.material.value,dailyHours:+form.elements.dailyHours.value,
      employeeIds:[...form.querySelectorAll("input[name=employee]:checked")].map(input=>input.value),
      windows:[...form.querySelectorAll("[data-window]")].map(row=>Object.fromEntries(["label","from","to"].map(key=>[key,row.querySelector(`[data-${key}]`).value])))
    });
    async function run(commit){
      if(busy||!form.reportValidity()||(commit&&!preview))return;
      busy=true;save.disabled=true;result.textContent="Planung wird geprüft …";
      try{
        const inputs=payload();
        const data=await api("/kristine/api/contract-staffing",{method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({...inputs,commit,preview})});
        if(data.saved){
          preview=null;result.textContent=`${data.planned.length} Einsätze in KRISPLAN eingeteilt.`;return;
        }
        preview=data.preview;
        const plannedHours=data.targetMinutes/60;
        const calculatedHours=data.labor/inputs.rate;
        const rounding=Math.abs(plannedHours-calculatedHours)>1e-8
          ? `\nFür den Einsatzplan auf volle Minuten aufgerundet: ${number(plannedHours)} Std.` : "";
        result.textContent=`Planungsbetrag netto: ${money(inputs.net)}\nMaterialanteil (${number(inputs.material)} %): −${money(inputs.net-data.labor)}\nArbeitsanteil: ${money(data.labor)}\nSollstunden: ${money(data.labor)} ÷ ${money(inputs.rate)}/h = ${number(calculatedHours)} Std.${rounding}\n${number(data.personDays)} Personentage · ${data.weekDays} Werktage im Zeitfenster\nRechnerischer Bedarf: ${data.neededPeople??"–"} Personen. ${data.planned.length?number((data.targetMinutes-data.remaining)/60)+" h mit der Auswahl einplanbar.": "Bitte die Mannschaft wählen."}${data.blocked.length?" "+data.blocked.length+" belegte Personentage übersprungen.":""}${data.remaining&&data.planned.length?" Offen: "+number(data.remaining/60)+" h.":""}`;
        const details=dialog.querySelector("[data-preview-list]");
        details.hidden=!data.planned.length;
        dialog.querySelector("[data-rows]").innerHTML=data.planned.map(row=>`<div>${escape(row.date)} · ${escape(row.employeeName)} · ${escape(row.from)}–${escape(row.to)} · ${escape(row.note)}</div>`).join("");
        save.disabled=!data.planned.length||data.remaining>0;
      }catch(error){preview=null;result.textContent=error.message}
      finally{busy=false}
    }
    form.onsubmit=event=>{event.preventDefault();run(false)};
    save.onclick=()=>run(true);
    dialog.showModal();
    try{
      const data=await api("/kristine/api/bootstrap");
      if(!dialog.isConnected)return;
      dialog.querySelector("[data-team]").innerHTML=(data.employees||[]).filter(employee=>employee.active!==false&&!employee.archived)
        .map(employee=>`<label><input name="employee" type="checkbox" value="${escape(employee.id||employee.employeeId)}"> ${escape(employee.name||employee.employeeName)}</label>`).join("");
    }catch(error){dialog.querySelector("[data-team]").textContent=error.message}
  }
  window.KristaContractPlanning={open,windowsIn,netIn};
})();
