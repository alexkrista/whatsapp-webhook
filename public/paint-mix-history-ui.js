"use strict";
(function () {
  const qs = new URLSearchParams(location.search);
  const token = qs.get("token") || "";
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
  const fmtDate = value => {
    if (!value) return "";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat("de-AT", { dateStyle:"short", timeStyle:"short" }).format(d);
  };
  const fmtNum = value => new Intl.NumberFormat("de-AT", { maximumFractionDigits: 2 }).format(Number(value || 0));
  const money = value => new Intl.NumberFormat("de-AT", { style:"currency", currency:"EUR" }).format(Number(value || 0));

  async function api(url, opt = {}) {
    const join = url.includes("?") ? "&" : "?";
    const response = await fetch(url + (token ? join + "token=" + encodeURIComponent(token) : ""), {
      ...opt,
      headers: { "Content-Type":"application/json", ...(opt.headers || {}) },
    });
    const data = await response.json().catch(() => ({ ok:false, error:"Keine JSON-Antwort" }));
    if (!response.ok || data.ok === false) { const error=new Error(data.error || ("HTTP " + response.status)); error.data=data; throw error; }
    return data;
  }

  function installStyle() {
    if (document.getElementById("paintMixHistoryStyle")) return;
    const style = document.createElement("style");
    style.id = "paintMixHistoryStyle";
    style.textContent = `
      [data-tab="mixes"]{position:relative}.mixhist-open-badge{position:absolute;top:-10px;right:-10px;display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:26px;padding:0 5px;border-radius:50%;background:#c52d36;color:#fff;font-size:14px;font-weight:900;line-height:1;border:2px solid #fff;box-shadow:0 2px 5px #0002}.mixhist-open-badge[hidden]{display:none!important}
.mixhist-sync-warning{border:2px solid #b65d24;background:#fff5e8;color:#78370b;border-radius:12px;padding:12px 14px;margin:12px 0;font-size:14px;line-height:1.45}.mixhist-sync-warning strong{display:block;font-size:15px;margin-bottom:4px}.mixhist-sync-warning[hidden]{display:none!important}
            .mixhist-card{border:1px solid #d9dfd9;background:#fbfcfa;margin-top:14px}.mixhist-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}.mixhist-head h2{margin:0}.mixhist-status{font-size:12px;color:#667068;margin-top:4px}.mixhist-list{display:grid;gap:10px;margin-top:12px}.mixhist-row{border:1px solid #e0e4df;border-radius:12px;background:white;padding:11px}.mixhist-title{font-weight:950;font-size:15px}.mixhist-meta{font-size:12px;color:#667068;margin-top:3px}.mixhist-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:9px}.mixhist-project{display:grid;grid-template-columns:minmax(220px,1fr) auto;gap:7px;margin-top:8px}.mixhist-project[hidden]{display:none!important}.mixhist-empty{padding:12px;border-radius:10px;background:#f1f5f1;color:#536056}.mixhist-stats{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.mixhist-kpi{border:1px solid #dde2dd;border-radius:10px;padding:8px 10px;background:white;font-size:12px}.mixhist-kpi b{display:block;font-size:18px}.mixhist-note{font-size:11px;color:#788078;margin-top:8px}
      @media(max-width:750px){.mixhist-actions .btn{flex:1 1 45%;min-height:48px}.mixhist-project{grid-template-columns:1fr}.mixhist-project .btn{min-height:48px}}
    `;
    document.head.appendChild(style);
  }

  function installCard() {
    let tab = document.getElementById("tab-mixes");
    if (!tab && document.querySelector(".tabs") && document.querySelector(".wrap")) {
      tab = document.createElement("section"); tab.id = "tab-mixes"; tab.className = "hidden"; document.querySelector(".wrap").appendChild(tab);
      const button = document.createElement("button"); button.className = "btn"; button.dataset.tab = "mixes"; button.textContent = "Mischungen";
      button.onclick = () => { if (typeof showTab === "function") showTab("mixes"); loadAll(); }; document.querySelector(".tabs").appendChild(button);
      const notice = document.createElement("button"); notice.id = "mixHistoryNotice"; notice.className = "btn primary"; notice.hidden = true; notice.style.margin = "12px 0";
      notice.onclick = button.onclick; document.querySelector(".wrap").prepend(notice);
    }
    if (!tab || document.getElementById("mixHistoryCard")) return false;
    const card = document.createElement("div");
    card.id = "mixHistoryCard";
    card.className = "card mixhist-card";
    card.innerHTML = `
      <div class="mixhist-head">
        <div><h2>Mischungen · Verkauf oder Baustelle?</h2><div id="mixHistoryStatus" class="mixhist-status">Wird geladen …</div></div>
        <select id="mixHistoryView" class="field" aria-label="Mischungen anzeigen"><option value="open">Offen</option><option value="resolved">Zugeordnet</option><option value="all">Alle</option></select><button id="mixHistoryReload" class="btn" type="button">Neu laden</button>
      </div>
      <div id="mixHistorySyncWarning" class="mixhist-sync-warning" role="alert" hidden></div>
      <div id="mixHistoryStats" class="mixhist-stats"></div>
      <div id="mixHistoryList" class="mixhist-list"></div>
      <div class="mixhist-note">Neue Mischungen erzeugen eine KRISTINE-Aufgabe. Erst mit Verkauf/Baustelle/Lager/Fehlmischung wird der Lagerabgang gebucht.</div>`;
    const grid = tab.querySelector(".grid2");
    if (grid) grid.insertAdjacentElement("afterend", card); else tab.prepend(card);
    document.getElementById("mixHistoryReload")?.addEventListener("click", loadAll);
    document.getElementById("mixHistoryView").onchange = loadAll;
    return true;
  }

  let jobs = null;
  async function loadJobs() {

    const data = await api("/admin/api/paint/jobs");
    jobs = Array.isArray(data.jobs) ? data.jobs : [];
    return jobs;
  }

  function projectPicker(row) {
    const wrap = document.createElement("div");
    wrap.className = "mixhist-project"; wrap.hidden = true;
    const select = document.createElement("select"); select.className = "field"; select.size = 6; select.setAttribute("aria-label", "Baustelle auswählen");
    const search = document.createElement("input"); search.className = "field"; search.type = "search"; search.placeholder = "Baustelle suchen: Name, Nummer oder Ort"; search.setAttribute("aria-label", "Baustellen filtern");
    const count = document.createElement("div"); count.className = "mixhist-meta"; count.setAttribute("aria-live", "polite");
    let allJobs = [];
    const normalize = value => String(value || "").toLocaleLowerCase("de").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g,"ss");
    function filter() {
      const previous = select.value;
      const terms = normalize(search.value).trim().split(/\s+/).filter(Boolean);
      const filtered = allJobs.filter(job => terms.every(term => normalize([job.id,job.name,job.city].join(" ")).includes(term)));
      select.replaceChildren();
      for (const job of filtered) { const option = document.createElement("option"); option.value=job.id; option.dataset.name=job.name || ""; option.textContent=[job.id,job.name,job.city].filter(Boolean).join(" · "); select.appendChild(option); }
      select.value = previous; if (!previous || !filtered.some(job=>String(job.id)===previous)) select.selectedIndex=-1;
      save.disabled = !select.value;
      count.textContent = filtered.length ? filtered.length + " von " + allJobs.length + " Baustellen" : "Keine passende Baustelle";
    }
    search.addEventListener("input", filter);
    select.addEventListener("change", () => { save.disabled = !select.value; });
    function setJobs(rows) { allJobs=rows; filter(); }
    const save = document.createElement("button"); save.className = "btn primary"; save.type = "button"; save.textContent = "Baustelle buchen";
    const component = document.createElement("input"); component.className = "field"; component.placeholder = "Raum / Bauteil, z. B. Fassade oder Türen"; component.setAttribute("aria-label", "Raum / Bauteil"); component.maxLength = 180;
    wrap.append(search, count, select, component, save); row.appendChild(wrap);
    return { wrap, select, component, save, search, setJobs };
  }

  async function resolve(id, resolution, extra = {}, button = null) {
    const old = button?.textContent || "";
    if (button) { button.disabled = true; button.textContent = "…"; }
    try {
      await api(`/admin/api/paint/mix-history/${encodeURIComponent(id)}/resolve`, {
        method: "POST", body: JSON.stringify({ resolution, user:"Farben / Lager", ...extra }),
      });
      document.dispatchEvent(new CustomEvent("kristine:paint-stock-changed", { detail:{ source:"mix-history" } }));
      await loadAll();
    } catch (error) {
      if (error?.data?.needsArticle && button?.closest(".mixhist-row")) showArticlePicker(id,resolution,extra,button,error.data);
      else alert(String(error?.message || error));
      if (button) button.textContent = old;
    } finally { if (button) button.disabled = false; }
  }

  function showArticlePicker(id,resolution,extra,button,data) {
    const row=button.closest(".mixhist-row"); if(!row)return;
    row.querySelector(".mixhist-article-picker")?.remove();
    const box=document.createElement("div");box.className="mixhist-article-picker";box.style.cssText="margin-top:12px;padding:12px;border:2px solid #c99a37;border-radius:10px;background:#fff9e8";
    const title=document.createElement("strong");title.textContent="Lagerartikel ausw?hlen: "+[data.mix?.product,data.mix?.base,data.mix?.size].filter(Boolean).join(" ? ");
    const note=document.createElement("p");note.textContent="Nur Artikel derselben Gebindegr??e. Bitte Produkt und Basis kontrollieren; erst nach Best?tigung wird Bestand abgezogen.";
    const search=document.createElement("input");search.type="search";search.className="field";search.placeholder="Produkt, Basis oder Artikelnummer suchen";
    const select=document.createElement("select");select.className="field";select.size=6;select.setAttribute("aria-label","Lagerartikel ausw?hlen");
    const label=document.createElement("label"),remember=document.createElement("input");remember.type="checkbox";remember.checked=Boolean(data.canRemember);remember.disabled=!data.canRemember;label.append(remember,document.createTextNode(" Diese Kombination f?r zuk?nftige Mischungen merken"));
    const save=document.createElement("button");save.className="btn primary";save.type="button";save.textContent="Artikel best?tigen und buchen";save.disabled=true;
    const cancel=document.createElement("button");cancel.className="btn";cancel.type="button";cancel.textContent="Abbrechen";cancel.onclick=()=>box.remove();
    const candidates=Array.isArray(data.matches)?data.matches:[];
    function filter(){const previous=select.value,q=search.value.toLowerCase().trim();select.replaceChildren();for(const a of candidates){const text=[a.product,a.base,a.size,a.stockCode,"Bestand: "+a.stock].filter(Boolean).join(" ? ");if(!text.toLowerCase().includes(q))continue;const option=document.createElement("option");option.value=a.id;option.textContent=(a.exact?"Passend ? ":"")+text;select.appendChild(option)}select.value=previous;if(!select.value)select.selectedIndex=-1;save.disabled=!select.value}
    search.oninput=filter;select.onchange=()=>{save.disabled=!select.value};filter();
    if(!candidates.length)note.textContent="Kein aktiver Artikel derselben Gebindegr??e vorhanden. Bitte Lagerstamm pr?fen; kein Abzug gebucht.";
    save.onclick=async()=>{if(!select.value)return;if(!confirm("Diesen Lagerartikel f?r die Mischung abbuchen?"))return;await resolve(id,resolution,{...extra,articleId:select.value,confirmArticle:true,rememberArticle:remember.checked},save)};
    box.append(title,note,search,select,label,document.createElement("br"),save,cancel);row.appendChild(box);search.focus();
  }

  async function correct(id, resolution, extra={}, button=null) {
    const confirmText="Zuordnung auf "+({sale:"Verkauf",project:"Baustelle",stock:"Lager",waste:"Fehlmischung"}[resolution]||resolution)
      +" ändern? Die ursprüngliche Lagerbewegung bleibt erhalten; es wird kein zweiter Abgang gebucht.";
    if(!confirm(confirmText))return;
    const old=button?.textContent||"";
    if(button){button.disabled=true;button.textContent="…";}
    try {
      await api("/admin/api/paint/mix-history/"+encodeURIComponent(id)+"/correct",{
        method:"POST",body:JSON.stringify({resolution,...extra})
      });
      await loadAll();
    }catch(error){
      alert(String(error?.message||error));
      if(button)button.textContent=old;
    }finally{if(button)button.disabled=false;}
  }

  function sampleEditor(item,row) {
    const sample=item.sample||{};
    const wrapper=document.createElement("div");
    wrapper.className="mixhist-sample-editor";
    wrapper.hidden=true;
    wrapper.style.cssText="margin-top:10px;padding:12px;border:1px solid #d9dfd9;border-radius:10px;background:#f5f8f4";
    wrapper.innerHTML=`
      <div style="font-weight:800;margin-bottom:8px">Freie Dosierung als Muster erfassen · kein Lagerabzug</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:9px">
        <label>Farbname<input class="field" data-sample="colourName" maxlength="180" value="${esc(sample.colourName||item.colourCode||item.colourName||"")}"></label>
        <label>Material<input class="field" data-sample="productName" maxlength="180" value="${esc(sample.productName||"Kalkkind")}"></label>
        <label>Projekt / Mustername<input class="field" data-sample="project" maxlength="180" value="${esc(sample.project||"")}"></label>
        <label>Materialmenge<input class="field" data-sample="materialAmount" type="number" min="0.001" step="0.001" value="${esc(sample.materialAmount||"")}"></label>
        <label>Einheit<select class="field" data-sample="unit"><option value="g">g</option><option value="kg">kg</option><option value="ml">ml</option><option value="l">l</option></select></label>
      </div>
      <label style="display:block;margin-top:8px">Notiz / Korrektur<textarea class="field" data-sample="notes" maxlength="500" rows="2">${esc(sample.notes||"")}</textarea></label>
      <div style="display:flex;gap:8px;margin-top:8px"><button type="button" class="btn primary" data-sample-save>Als Muster speichern</button><button type="button" class="btn" data-sample-cancel>Abbrechen</button></div>
      <p class="mixhist-meta" data-sample-status>Die Originaldaten von InnovaTint bleiben unverändert.</p>`;
    wrapper.querySelector('[data-sample="unit"]').value=sample.unit||"g";
    const save=wrapper.querySelector("[data-sample-save]");
    wrapper.querySelector("[data-sample-cancel]").onclick=()=>{wrapper.hidden=true};
    save.onclick=async()=>{
      const get=key=>wrapper.querySelector('[data-sample="'+key+'"]').value.trim();
      const payload={colourName:get("colourName"),productName:get("productName"),project:get("project"),materialAmount:Number(get("materialAmount")),unit:get("unit"),notes:get("notes")};
      if(!payload.colourName||!payload.productName||!payload.project||!(payload.materialAmount>0))return alert("Bitte Farbton, Material, Projekt und Menge vollständig eingeben.");
      save.disabled=true;
      try {
        await api("/admin/api/paint/mix-history/"+encodeURIComponent(item.id)+"/sample",{method:"POST",body:JSON.stringify(payload)});
        await loadAll();
      }catch(err){wrapper.querySelector("[data-sample-status]").textContent=String(err.message||err)}
      finally{save.disabled=false;}
    };
    row.appendChild(wrapper);
    return wrapper;
  }

  function renderRows(items) {
    const list = document.getElementById("mixHistoryList");
    if (!list) return;
    list.innerHTML = "";
    if (!items.length) {
      list.innerHTML = '<div class="mixhist-empty">Keine der bereits empfangenen Mischungen ist offen. Ob neue Mischungen vorliegen, hängt vom Synchronisierungsstatus ab.</div>';
      return;
    }
    for (const item of items) {
      const row = document.createElement("div"); row.className = "mixhist-row";
      const tone = item.sample?.colourName || item.colourCode || item.colourName || "Farbton unbekannt";
      row.innerHTML = `
        <div class="mixhist-title">${esc(tone)} · ${esc(item.sample?.productName || item.productName || "Produkt unbekannt")}</div>
        <div class="mixhist-meta">${esc(item.baseName || item.baseCode || "Basis ?")} · ${esc(item.size || "Gebinde ?")} · ${fmtDate(item.mixedAt)}${item.machine ? ` · ${esc(item.machine)}` : ""}</div>
        <div class="mixhist-actions">
          <button class="btn primary" data-resolution="sale" type="button">Verkauf</button>
          <button class="btn" data-resolution="project" type="button">Baustelle</button>
          <button class="btn" data-resolution="stock" type="button">Lager</button>
          <button class="btn" data-resolution="waste" type="button">Fehlmischung</button>
        </div>`;
      if (item.requiresReview && (item.status === "open" || item.resolution === "sample")) {
        const actions=row.querySelector(".mixhist-actions");
        actions.replaceChildren();
        const btn=document.createElement("button");btn.className="btn primary";btn.type="button";
        btn.textContent=item.resolution==="sample"?"Muster bearbeiten":"Als Muster erfassen";
        actions.appendChild(btn);
        if(item.sample){const label=document.createElement("span");label.className="mixhist-meta";label.textContent="Gespeichertes Muster · "+item.sample.project+" · "+item.sample.materialAmount+" "+item.sample.unit;actions.appendChild(label);}
        const editor=sampleEditor(item,row);btn.onclick=()=>{editor.hidden=!editor.hidden};
        list.appendChild(row);continue;
      }
      if (item.status === "baseline" && !item.jobId && (item.colourCode || item.colourName)) {
        row.querySelector(".mixhist-actions").innerHTML = '<button class="btn" data-resolution="project" type="button">Baustelle zuordnen – nur Farbwissen</button>';
      }
      if (item.status !== "open" && !(item.status === "baseline" && !item.jobId && (item.colourCode || item.colourName))) {
        row.querySelector(".mixhist-actions").textContent = item.status === "baseline" ? "Altbestand – kein Lagerabzug" + (item.jobId ? " · Farbwissen: " + item.jobId + " · " + item.jobName : "") : ({sale:"Verkauf",project:"Baustelle",stock:"Lager",waste:"Fehlmischung"}[item.resolution] || item.resolution) + (item.jobId ? " · " + item.jobId + " · " + item.jobName : "");
        if (item.component) row.querySelector(".mixhist-actions").appendChild(document.createTextNode(" · " + item.component));
        if(item.status==="resolved" && ["sale","stock","waste"].includes(item.resolution)) {
          const actions=row.querySelector(".mixhist-actions");
          const toggle=document.createElement("button");toggle.type="button";toggle.className="btn";toggle.textContent="Zuordnung ändern";
          actions.appendChild(toggle);
          const edit=document.createElement("div");edit.hidden=true;edit.className="mixhist-actions";
          edit.style.cssText="margin-top:10px;padding:10px;border:1px solid #d9dfd9;border-radius:10px;background:#f5f8f4";
          const note=document.createElement("p");note.className="mixhist-meta";
          note.textContent="Fehlzuordnung korrigieren · Originalbuchung bleibt im Prüfprotokoll, kein zweiter Lagerabgang.";
          edit.appendChild(note);
          for(const choice of [["sale","Verkauf"],["project","Baustelle"],["stock","Lager"],["waste","Fehlmischung"]]) {
            const button=document.createElement("button");button.type="button";button.className="btn";
            button.textContent=choice[1];button.disabled=item.resolution===choice[0];
            edit.appendChild(button);
            if(choice[0]==="project") {
              button.onclick=async()=>{
                try {
                  picker.wrap.hidden=false;
                  picker.setJobs(await loadJobs());picker.search.focus();
                }catch(error){alert(String(error?.message||error));}
              };
            } else {
              button.onclick=()=>correct(item.id,choice[0],{},button);
            }
          }
          row.appendChild(edit);
          const picker=projectPicker(row);
          picker.save.textContent="Zuordnung auf Baustelle korrigieren";
          picker.save.onclick=()=>{
            const option=picker.select.selectedOptions[0];if(!option)return;
            correct(item.id,"project",{
              jobId:picker.select.value,jobName:option.dataset.name||option.textContent||"",
              component:picker.component.value.trim()
            },picker.save);
          };
          toggle.onclick=()=>{edit.hidden=!edit.hidden; if(edit.hidden)picker.wrap.hidden=true;};
        }
        list.appendChild(row); continue;
      }
      const picker = projectPicker(row);
      if (item.status === "baseline") picker.save.textContent = "Farbwissen speichern – ohne Lagerabzug";
      row.querySelector('[data-resolution="sale"]')?.addEventListener("click", event => resolve(item.id, "sale", {}, event.currentTarget));
      row.querySelector('[data-resolution="stock"]')?.addEventListener("click", event => resolve(item.id, "stock", {}, event.currentTarget));
      row.querySelector('[data-resolution="waste"]')?.addEventListener("click", event => resolve(item.id, "waste", {}, event.currentTarget));
      row.querySelector('[data-resolution="project"]')?.addEventListener("click", async event => {
        const button = event.currentTarget; button.disabled = true;
        try {
          const rows = await loadJobs();
          picker.setJobs(rows);
          picker.wrap.hidden = !picker.wrap.hidden;
          if (!picker.wrap.hidden) picker.search.focus();
        } catch (error) { alert(String(error?.message || error)); }
        finally { button.disabled = false; }
      });
      picker.save.addEventListener("click", () => {
        const option = picker.select.selectedOptions[0]; if (!option) return;
        resolve(item.id, "project", { component:picker.component.value.trim(), jobId:picker.select.value, jobName:option.dataset.name || option.textContent || "" }, picker.save);
      });
      list.appendChild(row);
    }
  }

  function renderStats(data) {
    const box = document.getElementById("mixHistoryStats"); if (!box) return;
    const sale = data.sale || {}, project = data.project || {}, waste = data.waste || {};
    box.innerHTML = `
      <div class="mixhist-kpi"><span>Verkauf ${esc(data.year || "")}</span><b>${fmtNum(sale.pieces)} Dosen</b>${fmtNum(sale.liters)} L · ${money(sale.value)}</div>
      <div class="mixhist-kpi"><span>Baustellen</span><b>${fmtNum(project.pieces)} Dosen</b>${fmtNum(project.liters)} L</div>
      <div class="mixhist-kpi"><span>Fehlmischung</span><b>${fmtNum(waste.pieces)} Dosen</b>${fmtNum(waste.liters)} L</div>`;
  }

  async function loadAll() {
    const status = document.getElementById("mixHistoryStatus");
    try {
      if (status) status.textContent = "Misch-History wird geladen …";
      await api("/admin/api/paint/mix-history/tasks/repair", { method:"POST", body:"{}" });
      const [history, sync, stats] = await Promise.all([
        api("/admin/api/paint/mix-history?status=" + (document.getElementById("mixHistoryView")?.value || "open")), api("/admin/api/paint/mix-history/status"), api("/admin/api/paint/sales-stats"),
      ]);
      renderRows(history.items || []); renderStats(stats);
      const warning = document.getElementById("mixHistorySyncWarning");
      if (warning) {
        warning.hidden = sync.stale !== true;
        if (sync.stale) {
          const lastUpdate = sync.lastSyncAt ? fmtDate(sync.lastSyncAt) : "noch nie";
          warning.textContent = "Mischhistorie NICHT aktuell! Letzte erfolgreiche Übertragung: " +
            lastUpdate + ". Neue Mischungen fehlen möglicherweise. Bitte auf dem Misch-PC den " +
            "KRISTINE Innovatint HistorySync reparieren und danach hier „Neu laden“ klicken. " +
            "Keine manuellen Lagerabgänge als Ersatz buchen.";
        } else warning.textContent = "";
      }
      const notice = document.getElementById("mixHistoryNotice"); if (notice) { notice.hidden = !sync.open; notice.textContent = sync.open + " neue/offene Mischung(en): Verkauf oder Baustelle?"; }
      const mixButton = document.querySelector('[data-tab="mixes"]');
      if (mixButton) {
        let badge = mixButton.querySelector('.mixhist-open-badge');
        if (!badge) { badge=document.createElement('span');badge.className='mixhist-open-badge';badge.setAttribute('aria-live','polite');mixButton.appendChild(badge); }
        const open = Math.max(0, Number(sync.open) || 0);
        badge.textContent=String(open);badge.hidden=open===0;
        mixButton.setAttribute('aria-label',open ? 'Mischungen · '+open+' offen' : 'Mischungen · keine offenen');
      }
      const last = sync.state?.lastSyncAt ? fmtDate(sync.state.lastSyncAt) : "Noch keine Verbindung zur Mischmaschine";
      if (status) status.textContent = sync.stale
        ? "Synchronisierung unterbrochen · " + (sync.open || 0) + " bekannte offene · letzte Prüfung " + last
        : (sync.open || 0) + " offen · letzte History-Prüfung " + last + " · " + (sync.schedule || "");
    } catch (error) { if (status) status.textContent = String(error?.message || error); }
  }

  setInterval(() => { if (!document.hidden && !document.querySelector(".mixhist-project:not([hidden])")) loadAll(); }, 60000);
  installStyle();
  if (!installCard()) {
    const observer = new MutationObserver(() => { if (installCard()) { observer.disconnect(); loadAll(); } });
    observer.observe(document.body, { childList:true, subtree:true });
  } else loadAll();
})();
