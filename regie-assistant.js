"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

function registerRegieAssistant(app, options) {
  // Serialize report mutations so concurrent submissions cannot bypass the daily total.
  const originalApp=app; let pending=Promise.resolve(); app=Object.create(originalApp);
  for(const method of ['post','delete']) app[method]=(route,handler)=>originalApp[method](route,(req,res)=>{const run=pending.then(()=>handler(req,res));pending=run.catch(()=>{});return run;});
  const {
    dataDir,
    requireAdmin,
    publicDir,
    readJobMeta,
    writeJobMeta,
    appendJobHistory,
    readDocumentation,
    writeDocumentation,
    sendRegieMail,
  } = options;
  const ROOT = path.join(dataDir, "_kristine");
  const REPORTS = path.join(ROOT, "regie-reports.json");
  const CONFIRMATIONS = path.join(ROOT, "regie-confirmations.json");
  const TIME_EVENTS = path.join(ROOT, "time-events.json");
  const PROJECT_TIME_ARCHIVE = path.join(ROOT, "project-time-archive.json");
  const ASSIGNMENTS = path.join(ROOT, "assignments.json");
  const EMPLOYEES = path.join(ROOT, "employees.json");
  const SYSTEM_EMPLOYEES = path.join(dataDir, "_system", "employees.json");
  const FILES = path.join(ROOT, "regie-files");
  const REVIEWS = path.join(ROOT, "day-review-entries.json");
  const TASKS = path.join(ROOT, "tasks.json");
  const PAINT_JOB_MATERIALS = path.join(ROOT, "paint", "job-materials.jsonl");
  const MATERIALS_FILE = path.join(ROOT, "materials", "materials.json");

  async function readJson(file, fallback) {
    try { return JSON.parse(await fsp.readFile(file, "utf8")); } catch { return fallback; }
  }
  async function writeJson(file, value) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
    await fsp.rename(tmp, file);
  }
  async function readJsonl(file) {
    try {
      return (await fsp.readFile(file, "utf8")).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    } catch { return []; }
  }
  const clean = (value, max = 1000) => String(value ?? "").trim().slice(0, max);
  const safeId = value => clean(value, 140).replace(/[^a-zA-Z0-9_-]/g, "");
  const validDate = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ""));
  const num = value => {
    if (typeof value === "number") return Number.isFinite(value) ? value : 0;
    let text = String(value ?? "").trim().replace(/\s/g, "");
    if (text.includes(",")) text = text.replace(/\./g, "").replace(",", ".");
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const round = value => Math.round((num(value) + Number.EPSILON) * 100) / 100;
  const minutes = value => {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  };
  const hoursBetween = (from, to) => {
    const a = minutes(from), b = minutes(to);
    return a === null || b === null || b <= a ? 0 : round((b - a) / 60);
  };
  const quarterHours = value => Math.ceil(Math.max(0, num(value)) * 4) / 4;
  const validRange = (from, to, min, max) => {
    const a = minutes(from), b = minutes(to), lo = minutes(min), hi = minutes(max);
    return a !== null && b !== null && lo !== null && hi !== null && a >= lo && b <= hi && b > a;
  };
  const esc = value => String(value ?? "").replace(/[&<>\"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[char]));
  const money = value => new Intl.NumberFormat("de-AT", { style: "currency", currency: "EUR" }).format(num(value));
  const dateLabel = value => validDate(value) ? new Intl.DateTimeFormat("de-AT").format(new Date(`${value}T12:00:00`)) : clean(value, 20);

  function buildSegments(events, employeeId, date) {
    const rows = (events || [])
      .filter(event => String(event.employeeId) === String(employeeId) && String(event.date) === String(date))
      .sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
    const result = [];
    for (let index = 0; index < rows.length - 1; index += 1) {
      const current = rows[index], next = rows[index + 1];
      if (!["start", "weiter", "resume"].includes(String(current.type || current.command || "").toLowerCase())) continue;
      result.push({
        id: `seg_${index}`,
        from: clean(current.at, 5),
        to: clean(next.at, 5),
        jobId: clean(current.jobId, 100),
        jobName: clean(current.jobName || current.jobId, 180),
        employeeId: clean(current.employeeId, 100),
        employeeName: clean(current.employeeName, 180),
      });
    }
    return result;
  }

  function normalizeEmployee(row) {
    const from = clean(row?.from, 5), to = clean(row?.to, 5);
    const blocks = (Array.isArray(row?.blocks) && row.blocks.length ? row.blocks : [{ from, to }])
      .map(block => ({ from: clean(block?.from, 5), to: clean(block?.to, 5) }))
      .filter(block => hoursBetween(block.from, block.to) > 0);
    const hasHourlyRate = row?.hourlyRate !== undefined && row?.hourlyRate !== null && String(row.hourlyRate).trim() !== "";
    return {
      id: clean(row?.employeeId || row?.id, 100),
      name: clean(row?.name || row?.employeeName, 180),
      from,
      to,
      hours: round(num(row?.hours) || blocks.reduce((sum, block) => sum + hoursBetween(block.from, block.to), 0)),
      blocks,
      timeLabel: blocks.map(block => `${block.from}–${block.to}`).join(" / "),
      bookedTo: clean(row?.bookedTo, 5),
      bookedBlocks: Array.isArray(row?.bookedBlocks) ? row.bookedBlocks : [],
      discountPercent: Math.min(100, Math.max(0, round(num(row?.discountPercent)))),
      hourlyRate: hasHourlyRate ? Math.max(0, round(num(row.hourlyRate))) : null,
    };
  }

  const REGIE_TASK_MARKER = "[REGIE_APPROVAL]";
  const REGIE_PRECHECK_MARKER = "[REGIE_PRECHECK]";
  const normalizedName = value => clean(value, 180).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  async function alexAssignee() {
    const employees = [...await readJson(SYSTEM_EMPLOYEES, []), ...await readJson(EMPLOYEES, [])];
    const alex = employees.find(row => /\balexander\b.*\bkrista\b|\balex\b.*\bkrista\b/.test(normalizedName(row?.name)))
      || employees.find(row => /\balexander\b|\balex\b/.test(normalizedName(row?.name)));
    return { id: clean(alex?.id || alex?.employeeId || "admin", 100), name: clean(alex?.name || "Alexander Krista", 180) };
  }

  async function bettinaAssignee() {
    const employees = [...await readJson(SYSTEM_EMPLOYEES, []), ...await readJson(EMPLOYEES, [])];
    const bettina = employees.find(row => /\bbettina\b/.test(normalizedName(row?.name)));
    return { id: clean(bettina?.id || bettina?.employeeId || "bettina-office", 100), name: clean(bettina?.name || "Bettina / Büro", 180) };
  }

  function regieTaskMeta(report) {
    return `${REGIE_TASK_MARKER}reportId=${encodeURIComponent(report.id)};reportNumber=${encodeURIComponent(report.reportNumber || "")}`;
  }

  function regiePrecheckTaskMeta(report) {
    return `${REGIE_PRECHECK_MARKER}reportId=${encodeURIComponent(report.id)};reportNumber=${encodeURIComponent(report.reportNumber || "")}`;
  }

  async function ensureRegiePrecheckTask(report) {
    const tasks = await readJson(TASKS, []), assignee = await bettinaAssignee(), marker = `${REGIE_PRECHECK_MARKER}reportId=${encodeURIComponent(report.id)}`;
    const now = new Date().toISOString(), existing = tasks.find(row => String(row.reminder || "").includes(marker));
    const changesRequested = report.reviewStatus === "changes_requested";
    const task = {
      ...(existing || {}),
      id: existing?.id || `regie_precheck_${safeId(report.id)}`,
      title: `${changesRequested ? "Regiebericht ändern" : "Regiebericht vorprüfen"} · Rapport ${reportSequenceOf(report, report.jobId) || report.reportNumber || "–"}`,
      taskType: "Prüfung",
      priority: "heute",
      assigneeId: assignee.id,
      assigneeName: assignee.name,
      jobId: report.jobId,
      jobName: report.jobName,
      dueDate: new Date().toISOString().slice(0, 10),
      reminder: regiePrecheckTaskMeta(report),
      creatorId: changesRequested ? "admin" : clean(report.createdBy?.id || "kgo", 100),
      creatorName: changesRequested ? "Alexander Krista" : clean(report.createdBy?.name || "KGO / Mitarbeiter", 180),
      status: "open",
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      completedAt: null,
    };
    if (existing) Object.assign(existing, task); else tasks.unshift(task);
    await writeJson(TASKS, tasks.slice(0, 20000));
    return task;
  }

  async function completeRegiePrecheckTask(report, decision = "forwarded") {
    const tasks = await readJson(TASKS, []), marker = `${REGIE_PRECHECK_MARKER}reportId=${encodeURIComponent(report.id)}`, now = new Date().toISOString();
    let changed = false;
    for (const task of tasks.filter(row => String(row.reminder || "").includes(marker))) {
      task.status = "done";
      task.completedAt = now;
      task.updatedAt = now;
      task.regieDecision = decision;
      changed = true;
    }
    if (changed) await writeJson(TASKS, tasks);
  }

  async function ensureRegieReviewTask(report) {
    const tasks = await readJson(TASKS, []), assignee = await alexAssignee(), marker = `${REGIE_TASK_MARKER}reportId=${encodeURIComponent(report.id)}`;
    const now = new Date().toISOString(), existing = tasks.find(row => String(row.reminder || "").includes(marker));
    const task = {
      ...(existing || {}),
      id: existing?.id || `regie_review_${safeId(report.id)}`,
      title: `Regiebericht prüfen · Rapport ${reportSequenceOf(report, report.jobId) || report.reportNumber || "–"}`,
      taskType: "Freigabe",
      priority: "heute",
      assigneeId: assignee.id,
      assigneeName: assignee.name,
      jobId: report.jobId,
      jobName: report.jobName,
      dueDate: new Date().toISOString().slice(0, 10),
      reminder: regieTaskMeta(report),
      creatorId: "regie-office",
      creatorName: "Bettina / Büro",
      status: "open",
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      completedAt: null,
    };
    if (existing) Object.assign(existing, task); else tasks.unshift(task);
    await writeJson(TASKS, tasks.slice(0, 20000));
    return task;
  }

  async function completeRegieReviewTask(report, decision, requestedTaskId = "") {
    const tasks = await readJson(TASKS, []), marker = `${REGIE_TASK_MARKER}reportId=${encodeURIComponent(report.id)}`, now = new Date().toISOString();
    const explicitTaskId = safeId(requestedTaskId), canonicalTaskId = `regie_review_${safeId(report.id)}`;
    let changed = false;
    for (const task of tasks.filter(row => {
      if (String(row.reminder || "").includes(marker)) return true;
      const taskId = String(row.id || "");
      return taskId === canonicalTaskId || (explicitTaskId && taskId === explicitTaskId && String(row.reminder || "").includes(REGIE_TASK_MARKER));
    })) {
      task.status = "done";
      task.completedAt = now;
      task.updatedAt = now;
      task.regieDecision = decision;
      changed = true;
    }
    if (changed) await writeJson(TASKS, tasks);
  }

  async function reconcileCompletedRegieReviewTasks(reports) {
    const finished = new Map((reports || [])
      .filter(report => report?.status === "completed" || ["approved", "sent", "signed"].includes(report?.processingStatus))
      .map(report => [String(report.id || ""), String(report.processingStatus || "approved")]));
    if (!finished.size) return;
    const tasks = await readJson(TASKS, []), now = new Date().toISOString();
    let changed = false;
    for (const task of tasks) {
      if (task?.status === "done" || !String(task?.reminder || "").includes(REGIE_TASK_MARKER)) continue;
      const encodedReportId = String(task.reminder).match(/reportId=([^;]*)/)?.[1];
      let reportId = "";
      try { reportId = decodeURIComponent(encodedReportId || ""); } catch { reportId = encodedReportId || ""; }
      if (!finished.has(reportId)) continue;
      task.status = "done";
      task.completedAt = task.completedAt || now;
      task.updatedAt = now;
      task.regieDecision = task.regieDecision || finished.get(reportId);
      changed = true;
    }
    if (changed) await writeJson(TASKS, tasks);
  }

  function normalizeIssuedEmployee(row) {
    const employee = normalizeEmployee(row);
    const netHours = row?.netMinutes !== undefined
      ? Math.max(0, num(row.netMinutes) / 60)
      : (num(row?.hours) || hoursBetween(employee.from, employee.to));
    employee.netMinutes = Math.round(netHours * 60);
    employee.hours = quarterHours(num(row?.hours) || netHours);
    employee.bookedTo = clean(row?.bookedTo || employee.to, 5);
    employee.bookedBlocks = row?.bookedBlocks || employee.blocks.map(block => ({ ...block }));
    const extra = Math.round(employee.hours * 60) - employee.netMinutes;
    const end = minutes(employee.bookedTo);
    if (end !== null && extra >= 0 && extra < 15 && end + extra < 1440) {
      const roundedEnd = end + extra;
      employee.to = `${String(Math.floor(roundedEnd / 60)).padStart(2, "0")}:${String(roundedEnd % 60).padStart(2, "0")}`;
      if (employee.blocks.length) employee.blocks[employee.blocks.length - 1].to = employee.to;
      employee.timeLabel = employee.blocks.map(block => `${block.from}–${block.to}`).join(" / ");
    }
    return employee;
  }

  function employeeRate(row, fallback) {
    return row?.hourlyRate === null || row?.hourlyRate === undefined
      ? Math.max(0, num(fallback))
      : Math.max(0, num(row.hourlyRate));
  }

  function laborAmount(row, fallback) { return round(num(row.hours) * employeeRate(row, fallback) * (1 - Math.min(100, Math.max(0, num(row.discountPercent))) / 100)); }

  function normalizeMaterial(row, defaultMarkup = 80, preservePrice = false) {
    const purchasePrice = round(num(row?.purchasePrice ?? row?.unitPrice ?? row?.ek));
    const explicitSale = num(row?.salePrice ?? row?.vkNet);
    const fixedSalePrice = row?.fixedSalePrice === true || (!purchasePrice && explicitSale > 0);
    const markup = fixedSalePrice
      ? 0
      : Math.max(0, round(num(preservePrice || row?.markupOverride === true ? (row?.markup ?? row?.markupPercent ?? defaultMarkup) : defaultMarkup)));
    const salePrice = round(
      fixedSalePrice || preservePrice
        ? (explicitSale || purchasePrice * (1 + markup / 100))
        : purchasePrice * (1 + markup / 100)
    );
    return {
      materialId: clean(row?.materialId, 140),
      product: clean(row?.product || row?.name, 240),
      supplier: clean(row?.supplier, 180),
      quantity: round(num(row?.quantity) || 1),
      unit: clean(row?.unit || "Stk", 40),
      containerSize: round(num(row?.containerSize) || 1),
      purchasePrice,
      markup,
      markupOverride: row?.markupOverride === true,
      salePrice,
      fixedSalePrice,
      salePriceGross: round(salePrice * 1.2),
      total: round((num(row?.quantity) || 1) * salePrice),
      color: clean(row?.color, 120),
      room: clean(row?.room, 120),
      component: clean(row?.component, 120),
      area: clean(row?.area, 120),
      extraAnswer: clean(row?.extraAnswer, 300),
      provisional: row?.provisional === true,
      unknownMaterialId: clean(row?.unknownMaterialId, 150),
      regieEntryId: clean(row?.regieEntryId, 150),
      labelPhotoName: clean(row?.labelPhotoName, 500),
      searchAlias: clean(row?.searchAlias, 240),
      machineBookingId: clean(row?.machineBookingId, 180),
      machineHistoryId: clean(row?.machineHistoryId, 180),
      sourceSystem: clean(row?.sourceSystem, 80),
      machineExcessFor: clean(row?.machineExcessFor, 180),
    };
  }

  function packageLiters(value) {
    const match = String(value || "").replace(",", ".").match(/(\d+(?:\.\d+)?)\s*l\b/i);
    return match ? num(match[1]) : 0;
  }

  function canonicalPaintProduct(value) {
    return clean(value, 240).toLowerCase()
      .replace(/\b(the\s+)?little\s+greene\b/g, "")
      .replace(/\b(emulsion|paint)\b/g, "")
      .replace(/[·|].*$/, "")
      .replace(/\b\d+(?:[.,]\d+)?\s*l\b/g, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
  }

  function machineMaterialRows(bookings, masterRows, reports, jobId, date, currentReportId = "") {
    const otherMaterials = reports
      .filter(report => String(report.jobId || "") === jobId && String(report.id || "") !== currentReportId)
      .flatMap(report => report.materials || []);
    const alreadyUsed = new Set(otherMaterials.map(row => clean(row.machineBookingId, 180)).filter(Boolean));
    const legacyUsed = new Map();
    for (const row of otherMaterials.filter(row => !row.machineBookingId)) {
      const key = canonicalPaintProduct(row.product || row.name), size = packageLiters(row.product || row.name) || num(row.containerSize) || 1;
      if (key) legacyUsed.set(key, round((legacyUsed.get(key) || 0) + num(row.quantity) * size));
    }
    const masterFor = booking => {
      const articleId = clean(booking.articleId, 180), size = packageLiters(booking.size) || (num(booking.quantity) ? num(booking.liters) / num(booking.quantity) : 0);
      return masterRows.find(row => articleId && [row.sourceId, row.articleId, row.id, row.materialId].some(value => String(value || "") === articleId))
        || masterRows.find(row => canonicalPaintProduct(row.product || row.name) === canonicalPaintProduct(booking.product) && Math.abs(num(row.containerSize) - size) < .001)
        || null;
    };
    const rows = [];
    for (const booking of bookings.filter(booking =>
      String(booking.jobId || "") === jobId
      && booking.source === "innovatint-history"
      && !alreadyUsed.has(clean(booking.id, 180))
      && (!validDate(date) || !clean(booking.mixedAt || booking.at, 10) || clean(booking.mixedAt || booking.at, 10) <= date)
    )) {
      const master = masterFor(booking) || {}, size = num(master.containerSize) || packageLiters(booking.size) || (num(booking.quantity) ? num(booking.liters) / num(booking.quantity) : 1);
      const bookedQuantity = num(booking.quantity) || (size ? num(booking.liters) / size : 1), bookedLiters = bookedQuantity * size;
      const key = canonicalPaintProduct(booking.product), legacyCoverage = legacyUsed.get(key) || 0;
      if (legacyCoverage + .001 >= bookedLiters) { legacyUsed.set(key, round(legacyCoverage - bookedLiters)); continue; }
      const quantity = bookedQuantity;
      const purchasePrice = num(master.purchasePrice ?? master.unitPrice ?? booking.purchasePrice);
      const explicitSale = num(master.salePrice ?? master.vkNet ?? booking.salePrice);
      rows.push({
        materialId: clean(master.materialId || master.id, 140),
        product: clean(master.product || master.name || [booking.product, booking.size].filter(Boolean).join(" · "), 240),
        supplier: clean(master.supplier || "Little Greene", 180),
        quantity: round(quantity), unit: clean(master.unit || "L", 40), containerSize: round(size),
        purchasePrice: round(purchasePrice), salePrice: round(explicitSale), fixedSalePrice: master.fixedSalePrice === true,
        color: clean(booking.colourTone, 120), component: clean(booking.component, 120),
        machineBookingId: clean(booking.id, 180), machineHistoryId: clean(booking.historyId, 180), sourceSystem: "innovatint-history",
        historicalAssignment: booking.knowledgeOnly === true,
      });
    }
    return rows;
  }

  function calculateTotals(report) {
    const laborHours = round((report.employees || []).reduce((sum, row) => sum + num(row.hours), 0));
    const laborTotal = round((report.employees || []).reduce((sum, row) => sum + laborAmount(row, report.hourlyRate), 0));
    const materialTotal = round((report.materials || []).reduce((sum, row) => sum + num(row.quantity) * num(row.salePrice), 0));
    const net = round(laborTotal + materialTotal);
    const vat = round(net * 0.2);
    return { laborHours, laborTotal, materialTotal, net, vat, gross: round(net + vat) };
  }

  function reportSequenceOf(report, jobId = report?.jobId) {
    const direct = Number(report?.reportSequence);
    if (Number.isInteger(direct) && direct >= 1 && direct <= 999) return direct;
    const raw = clean(report?.reportNumber, 60);
    if (/^\d{1,3}$/.test(raw)) return Number(raw);
    const prefix = safeId(jobId);
    if (prefix && raw.startsWith(prefix) && /^\d{3}$/.test(raw.slice(prefix.length))) return Number(raw.slice(prefix.length));
    const suffix = raw.match(/(\d{3})$/)?.[1];
    return suffix ? Number(suffix) : 0;
  }

  const isExpressJob = jobId => /^express(?:_|-|$)/i.test(clean(jobId, 140));

  function expressMonth(date) {
    return validDate(date) ? String(date).slice(0, 7).replace("-", "") : new Date().toISOString().slice(0, 7).replace("-", "");
  }

  function fullReportNumber(jobId, sequence, date) {
    return isExpressJob(jobId)
      ? `Express ${expressMonth(date)}${String(sequence).padStart(3, "0")}`
      : `${safeId(jobId)}${String(sequence).padStart(3, "0")}`;
  }

  const isDelivery = report => report?.documentType === "delivery_note";
  const missingPrices = report => (report.materials || []).filter(row => num(row.quantity) > 0 && num(row.salePrice) <= 0);
  function enforcePrices(report) {
    if (!isDelivery(report) && missingPrices(report).length) throw new Error("Materialpreis fehlt. Bitte Preis ergänzen oder eine Materiallieferung als Lieferschein erfassen.");
  }

  async function nextReportSequence(jobId, reports, date, documentType = "regie") {
    const month = expressMonth(date);
    const serials = (reports || [])
      .filter(row => isDelivery(row) === (documentType === "delivery_note"))
      .filter(row => isExpressJob(jobId)
        ? isExpressJob(row.jobId) && expressMonth(row.date) === month
        : String(row.jobId) === String(jobId))
      .map(row => reportSequenceOf(row, jobId))
      .filter(value => value >= 1 && value <= 999);
    return (serials.length ? Math.max(...serials) : 0) + 1;
  }

  function normalizeLegacyExpressNumbers(reports) {
    let changed = false;
    const months = [...new Set((reports || []).filter(row => !isDelivery(row) && isExpressJob(row.jobId)).map(row => expressMonth(row.date)))];
    for (const month of months) {
      const rows = reports.filter(row => !isDelivery(row) && isExpressJob(row.jobId) && expressMonth(row.date) === month)
        .sort((a, b) => String(a.createdAt || a.id).localeCompare(String(b.createdAt || b.id)));
      const used = new Set(rows.map(row => String(row.reportNumber || "").match(new RegExp(`^Express ${month}(\\d{3})$`))?.[1]).filter(Boolean).map(Number));
      for (const row of rows) {
        if (new RegExp(`^Express ${month}\\d{3}$`).test(String(row.reportNumber || ""))) continue;
        let sequence = reportSequenceOf(row, row.jobId);
        if (!Number.isInteger(sequence) || sequence < 1 || sequence > 999 || used.has(sequence)) {
          sequence = 1;
          while (used.has(sequence) && sequence <= 999) sequence += 1;
        }
        if (sequence > 999) continue;
        used.add(sequence);
        row.reportSequence = sequence;
        row.reportNumber = fullReportNumber(row.jobId, sequence, row.date);
        changed = true;
      }
    }
    return changed;
  }

  async function saveAttachments(reportId, uploads, existing = []) {
    const directory = path.join(FILES, safeId(reportId));
    await fsp.mkdir(directory, { recursive: true });
    const rows = Array.isArray(existing) ? existing.filter(item => item?.storedName) : [];
    for (const upload of (Array.isArray(uploads) ? uploads : []).slice(0, 30)) {
      const match = String(upload?.data || "").match(/^data:([^;,]+);base64,(.+)$/s);
      if (!match) continue;
      const buffer = Buffer.from(match[2], "base64");
      if (!buffer.length || buffer.length > 20 * 1024 * 1024) continue;
      const originalName = path.basename(clean(upload.name, 180)).replace(/[^a-zA-Z0-9äöüÄÖÜß._ -]/g, "_") || "Anlage";
      const contentHash = crypto.createHash("sha256").update(originalName).update(buffer).digest("hex");
      if (rows.some(row => row.contentHash === contentHash)) continue;
      const storedName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${originalName}`;
      await fsp.writeFile(path.join(directory, storedName), buffer);
      rows.push({ id: `file_${crypto.randomBytes(6).toString("hex")}`, contentHash, name: originalName, storedName, type: clean(match[1], 100), size: buffer.length, createdAt: new Date().toISOString() });
    }
    return rows.slice(-100);
  }

  async function storeRegiePhotos(report, uploads) {
    const images = (Array.isArray(uploads) ? uploads : []).filter(upload => String(upload?.data || "").startsWith("data:image/")).slice(0, 30);
    if (!images.length) return [];
    const employeeId = safeId(report.createdBy?.id || "regie") || "regie";
    const directory = path.join(ROOT, "media", report.date, employeeId);
    await fsp.mkdir(directory, { recursive: true });
    const reviews = await readJson(REVIEWS, []), stored = [];
    for (const upload of images) {
      const match = String(upload.data).match(/^data:([^;,]+);base64,(.+)$/s);
      if (!match) continue;
      const buffer = Buffer.from(match[2], "base64");
      if (!buffer.length || buffer.length > 20 * 1024 * 1024) continue;
      const extension = String(match[1]).includes("png") ? ".png" : String(match[1]).includes("webp") ? ".webp" : ".jpg";
      const contentHash = crypto.createHash("sha256").update(String(upload.name || "")).update(buffer).digest("hex");
      if (reviews.some(row => row.reportId === report.id && row.contentHash === contentHash)) continue;
      const filename = `${Math.floor(Date.now() / 1000)}_${safeId(report.id)}_${crypto.randomBytes(3).toString("hex")}${extension}`;
      const absolute = path.join(directory, filename);
      await fsp.writeFile(absolute, buffer);
      const relative = path.relative(dataDir, absolute).split(path.sep).join("/");
      const entry = {
        id: `regie_photo_${safeId(report.id)}_${crypto.randomBytes(4).toString("hex")}`,
        createdAt: new Date().toISOString(),
        employeeId: clean(report.createdBy?.id, 100),
        employeeName: clean(report.createdBy?.name, 180),
        date: report.date,
        category: "photo",
        kind: "photo",
        source: "regie",
        tag: "Regie",
        tags: ["Regie"],
        file: relative,
        mime: clean(match[1], 100),
        jobId: report.jobId,
        jobName: report.jobName,
        assignmentStatus: "assigned",
        needsOfficeReview: false,
        content: `Regie · ${clean(report.description, 500)}`,
        reportId: report.id,
        contentHash,
      };
      reviews.push(entry);
      stored.push(entry);
    }
    await writeJson(REVIEWS, reviews.slice(-20000));
    return stored;
  }

  async function storeInDayRegie(report) {
    if (!validDate(report.date) || !safeId(report.jobId)) return;
    const [year, month, day] = report.date.split("-");
    const directory = path.join(dataDir, safeId(report.jobId), year, month, day);
    const file = path.join(directory, "regie.json");
    await fsp.mkdir(directory, { recursive: true });
    const existing = await readJson(file, {}), reportIds = Array.isArray(existing.reportIds) ? existing.reportIds : [];
    const materialRows = (Array.isArray(existing.materials) ? existing.materials : []).filter(row => row.reportId !== report.id).concat(report.materials.map(row => ({
      name: row.product,
      quantity: String(row.quantity),
      unit: row.unit,
      materialId: row.materialId,
      supplier: row.supplier,
      containerSize: row.containerSize,
      color: row.color,
      component: row.component,
      machineBookingId: row.machineBookingId,
      machineHistoryId: row.machineHistoryId,
      sourceSystem: row.sourceSystem,
      machineExcessFor: row.machineExcessFor,
      source: "Regie",
      reportId: report.id,
    })));
    const employeeRows = (Array.isArray(existing.employees) ? existing.employees : []).filter(row => row.reportId !== report.id).concat(report.employees.map(row => ({
      employeeId: row.id,
      name: row.name,
      from: row.from,
      to: row.to,
      breakMinutes: 0,
      totalHours: row.hours,
      regieHours: row.hours,
      regieDescription: report.description,
      reportId: report.id,
    })));
    const previousDescription = clean(existing.regieDescriptions?.[report.id], 4000);
    let customerText = clean(existing.customerText, 12000);
    if (previousDescription && customerText.includes(previousDescription)) customerText = customerText.replace(previousDescription, report.description);
    else if (!reportIds.includes(report.id)) customerText = [customerText, report.description].filter(Boolean).join("\n\n").slice(0, 12000);
    await writeJson(file, {
      ...existing,
      version: existing.version || "3.2.0",
      jobId: report.jobId,
      day: report.date,
      status: report.processingStatus === "draft" ? "Entwurf" : "Ausgestellt",
      employees: employeeRows,
      customerText,
      internalNote: clean(existing.internalNote, 12000),
      materials: materialRows,
      specialMaterial: clean(existing.specialMaterial, 4000),
      materialTomorrow: existing.materialTomorrow || { needed: false, text: "" },
      reportIds: [...new Set([...reportIds, report.id])],
      regieDescriptions: { ...(existing.regieDescriptions || {}), [report.id]: report.description },
      createdAt: existing.createdAt || report.createdAt,
      updatedAt: new Date().toISOString(),
    });
  }

  function recipientRows(meta) {
    const contacts = meta?.projectContacts || {}, owner = contacts.owner || {}, siteManager = contacts.siteManager || {};
    const rows = [];
    const add = (role, name, email) => {
      const cleanEmail = clean(email, 180).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || rows.some(row => row.email === cleanEmail)) return;
      rows.push({ role, name: clean(name, 180) || role, email: cleanEmail });
    };
    add("Kunde", owner.customer || meta?.contactName, owner.womanEmail || owner.email || meta?.contactEmail);
    add("Kunde", [owner.manFirstName, owner.manLastName].filter(Boolean).join(" "), owner.manEmail);
    add("Bauleiter", [siteManager.firstName, siteManager.lastName].filter(Boolean).join(" ") || siteManager.company, siteManager.email);
    return rows;
  }

  async function createRegiePdf(report, meta) {
    const pdf = await PDFDocument.create(), regular = await pdf.embedFont(StandardFonts.Helvetica), bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const size = [595.28, 841.89], margin = 48, line = 15;
    const wrap = (text, maxWidth, font = regular, fontSize = 10) => {
      const words = String(text || "").replace(/\s+/g, " ").trim().split(" ").filter(Boolean), lines = []; let current = "";
      for (const word of words) { const candidate = current ? `${current} ${word}` : word; if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) current = candidate; else { if (current) lines.push(current); current = word; } }
      if (current) lines.push(current); return lines.length ? lines : [""];
    };
    let page, y;
    const newPage = () => { page = pdf.addPage(size); y = size[1] - margin; page.drawText("KRISTA GmbH", { x: margin, y, size: 15, font: bold, color: rgb(.12,.34,.2) }); y -= 30; };
    const ensure = height => { if (y - height < margin) newPage(); };
    const text = (value, options = {}) => { const font = options.bold ? bold : regular, fontSize = options.size || 10, rows = wrap(value, options.width || size[0] - margin * 2, font, fontSize); ensure(rows.length * (options.line || line)); for (const row of rows) { page.drawText(row, { x: options.x || margin, y, size: fontSize, font, color: options.color || rgb(.08,.12,.09) }); y -= options.line || line; } };
    newPage(); text(`${isDelivery(report) ? "Lieferschein" : "Regiebericht"} Nr. ${report.reportNumber}`, { bold: true, size: 20, line: 26 });
    text(`Projekt ${report.jobId} · ${report.jobName}`, { bold: true, size: 11 }); text(`Datum: ${dateLabel(report.date)}`); y -= 10;
    text("Durchgeführte Arbeiten", { bold: true, size: 12, color: rgb(.12,.34,.2) }); text(report.description, { size: 11, line: 16 }); y -= 10;
    if (!isDelivery(report)) text("Arbeitszeit", { bold: true, size: 12, color: rgb(.12,.34,.2) });
    for (const row of report.employees) { text(`${row.name} · ${row.from || ""}–${row.to || ""} · ${num(row.hours).toLocaleString("de-AT")} Std. · ${money(laborAmount(row, report.hourlyRate))}`); if (num(row.discountPercent)>0) text(`${num(row.discountPercent)} % Nachlass${num(row.discountPercent)===100?" - geschenkt":""}: ${money(round(num(row.hours)*employeeRate(row,report.hourlyRate))-laborAmount(row,report.hourlyRate))}`, {bold:true}); }
    if (report.materialDeliveryNumber) text(`Material siehe Lieferschein ${report.materialDeliveryNumber}`, {bold:true});
    if (report.sourceRegieNumber) text(`Zu Regiebericht ${report.sourceRegieNumber}`, {bold:true});
    if (report.materials.length) { y -= 8; text("Material", { bold: true, size: 12, color: rgb(.12,.34,.2) }); for (const row of report.materials) text(`${row.product}${row.color ? ` · Farbton ${row.color}` : ""} · ${num(row.quantity).toLocaleString("de-AT")} × ${num(row.containerSize || 1).toLocaleString("de-AT")} ${row.unit} · ${num(row.salePrice) > 0 ? money(num(row.quantity) * num(row.salePrice)) : "Preis offen"}`); }
    if (isDelivery(report) && missingPrices(report).length) text("PREIS OFFEN – noch nicht verrechenbar", { bold: true, color: rgb(.8,.1,.1) });
    y -= 12; text(`Arbeit: ${money(report.totals.laborTotal)}`, { bold: true }); text(`Material: ${money(report.totals.materialTotal)}`, { bold: true }); text(`Netto: ${money(report.totals.net)} · 20 % MwSt.: ${money(report.totals.vat)} · Brutto: ${money(report.totals.gross)}`, { bold: true });
    y -= 35; ensure(80); page.drawLine({ start: { x: margin, y }, end: { x: margin + 190, y }, thickness: .7 }); page.drawLine({ start: { x: size[0] - margin - 190, y }, end: { x: size[0] - margin, y }, thickness: .7 }); y -= 14; text("Ort, Datum                              Auftraggeber", { size: 9 });
    const bytes = await pdf.save(); return Buffer.from(bytes);
  }

  async function storeInJobFile(report) {
    if (!report.jobId || typeof readDocumentation !== "function" || typeof writeDocumentation !== "function") return;
    const rows = await readDocumentation(report.jobId);
    const item = {
      id: `regie-office-${report.id}`,
      type: "regie_report",
      documentType: report.documentType || "regie",
      materialDeliveryId: report.materialDeliveryId, materialDeliveryNumber: report.materialDeliveryNumber, sourceRegieId: report.sourceRegieId, sourceRegieNumber: report.sourceRegieNumber,
      billingReady: !isDelivery(report) || (report.status === "completed" && !missingPrices(report).length),
      pricePending: missingPrices(report).length > 0,
      name: `${isDelivery(report) ? "Lieferschein" : "Regiebericht"} ${report.reportNumber}`,
      reportNumber: report.reportNumber,
      reportDate: report.date,
      description: report.description,
      employees: report.employees.map(row => row.name).filter(Boolean).join(", "),
      totalHours: report.totals.laborHours,
      employeeDetails: report.employees.map(row => ({ name: row.name, hours: row.hours, hourlyRate: employeeRate(row, report.hourlyRate), unitPrice: employeeRate(row, report.hourlyRate), discountPercent: num(row.discountPercent), originalCost: round(num(row.hours) * employeeRate(row, report.hourlyRate)), cost: laborAmount(row, report.hourlyRate) })),
      laborCost: report.totals.laborTotal,
      materialTotal: money(isDelivery(report) && (missingPrices(report).length || report.status !== "completed") ? 0 : report.totals.materialTotal),
      totalNet: isDelivery(report) && (missingPrices(report).length || report.status !== "completed") ? 0 : report.totals.net,
      materialCost: isDelivery(report) && (missingPrices(report).length || report.status !== "completed") ? 0 : report.totals.materialTotal,
      deliveryValue: isDelivery(report) ? report.totals.materialTotal : 0,
      materials: report.materials.map(row => ({ name: row.product, quantity: row.quantity, unit: row.unit, containerSize: row.containerSize, supplier: row.supplier, color: row.color, component: row.component, machineBookingId: row.machineBookingId, machineHistoryId: row.machineHistoryId, sourceSystem: row.sourceSystem, pricePending: num(row.salePrice) <= 0, unitPrice: row.salePrice, machineExcessFor: row.machineExcessFor, cost: round(num(row.quantity) * num(row.salePrice)) })),
      importedAt: report.completedAt || report.updatedAt,
      source: report.source || "office",
      url: `/kristine/regie-report/${encodeURIComponent(report.id)}/print`,
      attachments: report.attachments || [],
      processingStatus: report.processingStatus || (report.status === "completed" ? "approved" : "issued"),
      billingStatus: report.billingStatus || "open",
    };
    const index = rows.findIndex(row => row.id === item.id);
    if (index >= 0) rows[index] = item; else rows.unshift(item);
    await writeDocumentation(report.jobId, rows.slice(0, 1000));
  }

  async function hourSources() {
    const [events,archive,system,legacy]=await Promise.all([readJson(TIME_EVENTS,[]),readJson(PROJECT_TIME_ARCHIVE,[]),readJson(SYSTEM_EMPLOYEES,[]),readJson(EMPLOYEES,[])]);
    return [events,archive,[...system,...legacy]];
  }
  async function checkHours(report,reports,sources) {
    if (isDelivery(report)) return { blocked: false, warnings: [], exceeded: [] };
    return require('./regie-hours-check').auditReport(report,reports,...(sources||await hourSources()));
  }
  const hoursCheckKey = check => JSON.stringify((check?.exceeded || []).map(row => [
    clean(row.employee, 180), round(row.hours), round(row.limit), Math.round(num(row.stampedMinutes)),
  ]));
  const hoursCheckAccepted = (report, check) => Boolean(
    check?.blocked && report?.hoursCheckConfirmedAt && report?.hoursCheckConfirmationKey === hoursCheckKey(check)
  );
  async function enforceHours(report,reports) {
    enforcePrices(report);
    const check=await checkHours(report,reports);
    if(check.blocked&&!hoursCheckAccepted(report,check))throw new Error(check.warnings[0]);
    return check;
  }
  async function persistReport(body, finish) {
    const reports = await readJson(REPORTS, []);
    const id = safeId(body.id) || `regie_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const existingIndex = reports.findIndex(row => row.id === id);
    const existing = existingIndex >= 0 ? reports[existingIndex] : {};
    const documentType = existing.documentType || (existingIndex >= 0 ? "regie" : body.documentType === "delivery_note" ? "delivery_note" : "regie");
    const delivery = documentType === "delivery_note";
    const jobId = safeId(body.jobId || existing.jobId);
    if (!jobId) throw new Error("Bitte eine Baustelle auswählen.");
    if (!clean(body.description || existing.description, 4000) && (finish || (body.source || existing.source) !== "missing-hours")) throw new Error("Beschreibung der Arbeit fehlt.");
    const meta = typeof readJobMeta === "function" ? await readJobMeta(jobId) : {};
    const precheckPending = existing.reviewStatus === "bettina_pending" || existing.processingStatus === "bettina_review";
    const priceLocked = ["prepared", "completed"].includes(existing.status) && !precheckPending;
    const hourlyRate = Math.max(0, num(priceLocked ? existing.hourlyRate : (body.hourlyRate ?? meta.regieHourlyRate ?? 75)));
    const materialMarkup = Math.max(0, num(priceLocked ? existing.materialMarkup : (body.materialMarkup ?? meta.regieMaterialMarkup ?? 80)));
    if (!priceLocked && typeof writeJobMeta === "function") await writeJobMeta(jobId, { regieHourlyRate: hourlyRate, regieMaterialMarkup: materialMarkup });
    const now = new Date().toISOString();
    const correctReport = body.correctReport === true;
    const employeeSource = delivery ? [] : priceLocked && !correctReport ? existing.employees : (Array.isArray(body.employees) ? body.employees : existing.employees || []);
    const employees = employeeSource
      .map(normalizeEmployee)
      .map(row => priceLocked ? row : { ...row, hourlyRate: null })
      .filter(row => row.name && row.hours > 0);
    if (!delivery && !employees.length) throw new Error("Mindestens ein Mitarbeiter mit Stunden fehlt.");
    const materialSource = existing.materialDeliveryId ? (existing.materials || []) : priceLocked && !correctReport ? existing.materials : (Array.isArray(body.materials) ? body.materials : existing.materials || []);
    const materials = materialSource
      .map(row => normalizeMaterial(row, materialMarkup, priceLocked && !correctReport))
      .filter(row => row.product && row.quantity > 0);
    let reportSequence = Number(body.reportSequence);
    if (!Number.isInteger(reportSequence) || reportSequence < 1 || reportSequence > 999) reportSequence = reportSequenceOf(body, jobId) || reportSequenceOf(existing, jobId);
    if (!Number.isInteger(reportSequence) || reportSequence < 1 || reportSequence > 999) reportSequence = await nextReportSequence(jobId, reports, body.date || existing.date, documentType);
    if (reportSequence > 999) throw new Error("Für diese Baustelle sind bereits 999 Rapportnummern vergeben.");
    if (reports.some(row => row.id !== id && isDelivery(row) === delivery &&
      (isExpressJob(jobId) ? isExpressJob(row.jobId) && expressMonth(row.date) === expressMonth(body.date || existing.date) : String(row.jobId) === jobId) &&
      reportSequenceOf(row, jobId) === reportSequence)) {
      throw new Error(`Rapport-Nr. ${reportSequence} ist bei dieser Baustelle bereits vergeben.`);
    }
    const report = {
      ...existing,
      id,
      documentType,
      status: precheckPending ? "prepared" : (priceLocked ? existing.status : (finish ? "prepared" : "draft")),
      processingStatus: precheckPending ? "issued" : (priceLocked ? existing.processingStatus : (finish ? "issued" : (existing.processingStatus || "draft"))),
      billingStatus: existing.billingStatus || body.billingStatus || "open",
      source: clean(existing.source || body.source || "office", 30),
      reportSequence,
      reportNumber: `${delivery ? "LS-" : ""}${fullReportNumber(jobId, reportSequence, body.date || existing.date)}`,
      date: validDate(body.date) ? body.date : new Date().toISOString().slice(0, 10),
      jobId,
      jobName: clean(body.jobName || meta.name || existing.jobName || jobId, 220),
      description: clean(body.description, 5000),
      employees,
      people: employees.map(row => ({ id: row.id, name: row.name })),
      materials,
      hourlyRate: round(hourlyRate),
      materialMarkup: round(materialMarkup),
      internalNote: clean(body.internalNote, 4000),
      attachments: await saveAttachments(id, body.uploads, existing.attachments),
      createdAt: existing.createdAt || now,
      updatedAt: now,
      submittedAt: finish ? now : existing.submittedAt || null,
      reviewStatus: finish ? "pending" : (precheckPending ? "bettina_pending" : (existing.reviewStatus || "draft")),
      completedAt: existing.status === "completed" ? existing.completedAt || now : null,
    };
    if (delivery && !materials.length) throw new Error("Mindestens ein Material mit Menge fehlt.");
    report.pricePending = missingPrices(report).length > 0;
    // Once every material-only position is priced, the linked delivery appears with Regieberichte.
    if (delivery && report.sourceRegieId && !report.pricePending) {
      report.status = "completed";
      report.processingStatus = "approved";
      report.reviewStatus = "approved";
      report.completedAt = existing.completedAt || now;
    }
    if (finish || existing.status === "completed") enforcePrices(report);
    report.totals = calculateTotals(report);
    report.hoursCheck = await checkHours(report,reports);
    if(body.hoursCheckConfirmed===true&&report.hoursCheck.blocked){
      report.hoursCheckConfirmedAt=now;
      report.hoursCheckConfirmedBy=precheckPending?"Bettina / Büro":"Alexander Krista";
      report.hoursCheckConfirmationKey=hoursCheckKey(report.hoursCheck);
    }
    report.hoursCheck.accepted=hoursCheckAccepted(report,report.hoursCheck);
    if ((finish || existing.status === "completed") && report.hoursCheck.blocked && !hoursCheckAccepted(report,report.hoursCheck)) throw new Error(report.hoursCheck.warnings[0]);
    if (existingIndex >= 0) reports[existingIndex] = report; else reports.push(report);
    await writeJson(REPORTS, reports.slice(-10000));
    if (correctReport) {
      if (!delivery) await storeInDayRegie(report);
      await storeInJobFile(report);
      if (typeof appendJobHistory === "function") await appendJobHistory(jobId, {
        type: "regie_report_corrected", title: `Regiebericht ${report.reportNumber} gespeichert`,
        detail: `${report.totals.laborHours} h · Material ${money(report.totals.materialTotal)}`,
        source: "Regie-Büro", data: { reportId: report.id },
      }).catch(() => {});
    }
    if (finish) {
      await ensureRegieReviewTask(report);
      await completeRegiePrecheckTask(report, "forwarded_to_alex");
      await storeInJobFile(report);
      if (typeof appendJobHistory === "function") await appendJobHistory(jobId, {
        type: "regie_report_submitted",
        title: `Regiebericht ${report.reportNumber} an Alex zur Prüfung`,
        detail: `${report.totals.laborHours} h · Material ${money(report.totals.materialTotal)} · Gesamt ${money(report.totals.net)}`,
        source: "KRISTINE Eingang",
        data: { reportId: report.id },
      }).catch(() => {});
    }
    return report;
  }

  function printHtml(report, meta) {
    const employeeRows = report.employees.map(row => { const rate = employeeRate(row, report.hourlyRate), time = clean(row.timeLabel, 300); const timeCells = time && (row.blocks || []).length > 1 ? `<td colspan="2">${esc(time)}</td>` : `<td>${esc(row.from || "")}</td><td>${esc(row.to || "")}</td>`; return `<tr><td>${esc(row.name)}${num(row.discountPercent)>0?`<br><strong>${num(row.discountPercent)} % Nachlass${num(row.discountPercent)===100?" – geschenkt":""} (${money(round(num(row.hours)*rate)-laborAmount(row,report.hourlyRate))})</strong>`:""}</td>${timeCells}<td class="n">${num(row.hours).toLocaleString("de-AT")} Std</td><td class="n">${money(rate)}</td><td class="n">${money(laborAmount(row, report.hourlyRate))}</td></tr>`; }).join("");
    const materialRows = report.materials.map(row => `<tr><td>${esc(row.product)}</td><td class="n">${num(row.quantity).toLocaleString("de-AT")} ${esc(row.unit)}</td><td class="n">${money(row.salePrice)}</td><td class="n">${money(num(row.quantity) * num(row.salePrice))}</td></tr>`).join("");
    const address = [meta?.contactName || meta?.name || report.jobName, `${meta?.street || ""} ${meta?.houseNumber || ""}`.trim(), `${meta?.postalCode || ""} ${meta?.city || ""}`.trim()].filter(Boolean);
    const sequence = reportSequenceOf(report, report.jobId) || report.reportNumber;
    return `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Regiebericht ${esc(report.reportNumber)}</title><style>
@font-face{font-family:Titillium;src:url('/public/fonts/TitilliumWeb-Regular.ttf')}@font-face{font-family:Titillium;src:url('/public/fonts/TitilliumWeb-SemiBold.ttf');font-weight:600}
@page{size:A4;margin:22mm 18mm 18mm;@top-right{content:"";width:30mm;height:13mm;background:url('/public/krista-logo.png') no-repeat right bottom/25mm auto;}@bottom-left{content:"Seite " counter(page) " / " counter(pages);font-family:Titillium,Arial,sans-serif;font-size:9px;color:#49604f}}
@page:first{@top-right{content:none}}
*{box-sizing:border-box}body{font-family:Titillium,Arial,sans-serif;color:#142019;font-size:12px;margin:0}.page{display:block}.head{display:flex;justify-content:space-between;align-items:flex-start}.brand{width:48mm}.logo{display:block;width:48mm;height:auto}.address{line-height:1.35;margin-top:15mm}.project{text-align:left;margin-top:7mm}.project strong{font-size:13px}.title{margin-top:13mm;border-bottom:2px solid #31583b;padding-bottom:4px;display:flex;align-items:baseline;justify-content:space-between;gap:12px}.title h1,.title-meta{font-size:23px;line-height:1.1;margin:0}.title-meta{font-weight:600;white-space:nowrap}.work-box{border:1.5px solid #879b89;border-radius:5px;margin:12px 0 15px;padding:8px 10px;display:grid;grid-template-columns:125px 1fr;gap:10px;background:#fbfcfa;break-inside:avoid}.work-box strong{font-size:14px}.work-description{white-space:pre-wrap;line-height:1.4;font-size:14px}.section{margin-top:12px;font-size:15px;font-weight:600;color:#31583b}table{width:100%;border-collapse:collapse;margin-top:5px;break-inside:auto}thead{display:table-header-group}tr{break-inside:avoid}th{font-weight:600;text-align:left;border-bottom:1.5px solid #31583b;padding:4px 6px}td{padding:5px 6px;border-bottom:1px solid #d9ded9}.n{text-align:right;white-space:nowrap}.totals{margin:16px 0 0 auto;width:75mm;break-inside:avoid}.totals div{display:flex;justify-content:space-between;padding:3px 2px}.totals .net{border-top:2px solid #31583b;font-weight:600}.totals .gross{border-top:1.5px solid #31583b;font-weight:600;font-size:13px}.closing{break-inside:avoid}.accept{margin-top:18px;line-height:1.5}.signatures{display:grid;grid-template-columns:1fr 1fr;gap:22mm;margin-top:18mm}.signature{border-top:1px solid #333;padding-top:4px}.footer{margin-top:7mm;padding-top:4px;font-size:9px;color:#49604f;display:flex;justify-content:space-between}@media print{.no-print{display:none!important}}
</style></head><body><main class="page"><header class="head"><div class="address">${address.map(esc).join("<br>")}</div><div class="brand"><img class="logo" src="/public/krista-logo.png" alt="Krista"><div class="project"><strong>Projekt ${esc(report.jobId)}</strong><br>${esc(report.jobName)}</div></div></header><section class="title"><h1>${isDelivery(report) ? "Lieferschein" : "Regiebericht"}</h1><div class="title-meta">Nr. ${esc(sequence)} vom ${dateLabel(report.date)}</div></section><div class="work-box"><strong>${isDelivery(report) ? "Materiallieferung" : "Durchgeführte Arbeiten"}</strong><span class="work-description">${esc(report.description)}</span></div><div class="section">Arbeitszeit</div><table><thead><tr><th>Mitarbeiter</th><th>Von</th><th>Bis</th><th class="n">Stunden</th><th class="n">Stundensatz</th><th class="n">Betrag</th></tr></thead><tbody>${employeeRows}</tbody></table>${report.materialDeliveryNumber?`<p>Material siehe Lieferschein <strong>${esc(report.materialDeliveryNumber)}</strong></p>`:""}${report.sourceRegieNumber?`<p>Zu Regiebericht <strong>${esc(report.sourceRegieNumber)}</strong></p>`:""}${materialRows ? `<div class="section">Material</div><table><thead><tr><th>Material</th><th class="n">Menge</th><th class="n">Einzelpreis</th><th class="n">Betrag</th></tr></thead><tbody>${materialRows}</tbody></table>` : ""}${isDelivery(report) && missingPrices(report).length ? '<p style="color:#b4232c;font-weight:bold">PREIS OFFEN – noch nicht verrechenbar</p>' : ""}<div class="totals"><div><span>Arbeit</span><strong>${money(report.totals.laborTotal)}</strong></div><div><span>Material</span><strong>${money(report.totals.materialTotal)}</strong></div><div class="net"><span>Netto</span><strong>${money(report.totals.net)}</strong></div><div><span>20 % MwSt.</span><strong>${money(report.totals.vat)}</strong></div><div class="gross"><span>Brutto</span><strong>${money(report.totals.gross)}</strong></div></div><div class="closing"><div class="accept">Die angeführten Arbeiten und Materialien wurden ordnungsgemäß ausgeführt bzw. geliefert. Mit der Unterschrift bestätigt der Auftraggeber die Richtigkeit dieses Regieberichts.</div><div class="signatures"><div class="signature">Ort, Datum</div><div class="signature">Auftraggeber</div></div><footer class="footer"><span>Krista GmbH · Studa 104 · 6800 Feldkirch</span><span>Regiebericht ${esc(report.reportNumber)}</span></footer></div></main><script>if(new URLSearchParams(location.search).has('print'))setTimeout(()=>print(),350)<\/script></body></html>`;
  }

  const sendPage = (name, req, res) => {
    if (!requireAdmin(req, res)) return;
    const file = path.join(publicDir || path.join(process.cwd(), "public"), name);
    if (!fs.existsSync(file)) return res.status(404).send(`${name} fehlt`);
    res.sendFile(file);
  };

  app.get("/kristine/regie", (req, res) => {
    const file = path.join(publicDir || path.join(process.cwd(), "public"), "regie-assistant.html");
    if (!fs.existsSync(file)) return res.status(404).send("regie-assistant.html fehlt");
    res.sendFile(file);
  });
  app.get("/kristine/eingang", (req, res) => sendPage("regie-workbench.html", req, res));
  require("./employee-delivery").registerEmployeeDelivery(app, {dataDir, requireAdmin, publicDir, normalizeMaterial});

  app.get("/kristine/api/regie/context", async (req, res) => {
    try {
      const date = clean(req.query.date, 10) || new Date().toISOString().slice(0, 10), employeeId = clean(req.query.employeeId, 100);
      const [events, assignments, employees] = await Promise.all([readJson(TIME_EVENTS, []), readJson(ASSIGNMENTS, []), readJson(EMPLOYEES, [])]);
      let segments = buildSegments(events, employeeId, date);
      if (!segments.length) segments = assignments.filter(row => String(row.employeeId) === employeeId && String(row.date) === date).map((row, index) => ({ id: `assignment_${index}`, from: row.from || "07:00", to: row.to || "17:00", jobId: clean(row.jobId), jobName: clean(row.jobName || row.jobId), employeeId, employeeName: clean(row.employeeName) }));
      const dayJobIds = new Set(segments.map(row => row.jobId).filter(Boolean));
      const team = assignments.filter(row => String(row.date) === date && dayJobIds.has(String(row.jobId))).map(row => ({ id: clean(row.employeeId), name: clean(row.employeeName || employees.find(employee => String(employee.id) === String(row.employeeId))?.name || row.employeeId) }));
      res.json({ ok: true, date, segments, team: [...new Map(team.map(row => [row.id, row])).values()] });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });

  app.get("/kristine/api/regie/drafts", async (req, res) => {
    try {
      const employeeId = clean(req.query.employeeId, 100), jobId = safeId(req.query.jobId), date = clean(req.query.date, 10);
      const drafts = (await readJson(REPORTS, []))
        .filter(report => report.status === "draft")
        .filter(report => !employeeId || String(report.createdBy?.id) === employeeId || (report.people || []).some(person => String(person.id) === employeeId))
        .filter(report => !jobId || String(report.jobId) === jobId)
        .filter(report => !date || String(report.date) === date)
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
      res.json({ ok: true, drafts });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });

  app.get("/kristine/api/regie-reports", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const reports = await readJson(REPORTS, []);
    if (normalizeLegacyExpressNumbers(reports)) await writeJson(REPORTS, reports);
    await reconcileCompletedRegieReviewTasks(reports);
    const sources=await hourSources();
    for(const report of reports){report.hoursCheck=await checkHours(report,reports,sources);report.hoursCheck.accepted=hoursCheckAccepted(report,report.hoursCheck)}
    res.json({ ok: true, reports: reports.slice().sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || ""))) });
  });
  app.get("/kristine/api/regie-reports/next-number", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const reports = await readJson(REPORTS, []), jobId = safeId(req.query.jobId), date = clean(req.query.date, 10);
    const documentType = req.query.documentType === "delivery_note" ? "delivery_note" : "regie";
    const reportSequence = await nextReportSequence(jobId, reports, date, documentType);
    res.json({ ok: true, reportSequence, reportNumber: `${documentType === "delivery_note" ? "LS-" : ""}${fullReportNumber(jobId, reportSequence, date)}` });
  });
  app.get("/kristine/api/regie-reports/time-suggestions", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const jobId = safeId(req.query.jobId), date = clean(req.query.date, 10);
    const [events, projectArchive, assignments, systemEmployees, legacyEmployees] = await Promise.all([readJson(TIME_EVENTS, []), readJson(PROJECT_TIME_ARCHIVE, []), readJson(ASSIGNMENTS, []), readJson(SYSTEM_EMPLOYEES, []), readJson(EMPLOYEES, [])]);
    const employeeMaster = [...systemEmployees, ...legacyEmployees];
    const normName = value => clean(value, 180).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const resolveEmployee = row => {
      const rawId = clean(row.id || row.employeeId, 100), rawName = clean(row.name || row.employeeName, 180);
      const found = employeeMaster.find(employee => String(employee.id) === rawId)
        || employeeMaster.find(employee => normName(employee.name) === normName(rawName));
      return { ...row, id: clean(found?.id || rawId, 100), name: clean(found?.name || rawName || rawId, 180) };
    };
    const assigned = assignments.filter(row => String(row.jobId) === jobId && String(row.date) === date).map(row => ({ ...resolveEmployee(normalizeEmployee({ id: row.employeeId, name: row.employeeName, from: row.from || "07:00", to: row.to || "", hours: row.hours || row.durationHours })), source: "planning" }));
    // Nach der Tagesfreigabe wird die Baustellenzuordnung absichtlich aus der
    // persönlichen KRISZEIT-Karte entfernt. Das unveränderliche
    // project-time-archive ist dann die Wahrheit für das Baustellenleben.
    const archivedDayRows = projectArchive.filter(row => String(row.date) === date);
    const archivedEmployeeKeys = new Set(archivedDayRows.map(row => {
      const employee = resolveEmployee({ id: row.employeeId, name: row.employeeName });
      return String(employee.id || normName(employee.name));
    }).filter(Boolean));
    const archivedRows = archivedDayRows.flatMap(row => (row.segments || [])
      .filter(segment => segment.type === "work" && String(segment.jobId) === jobId)
      .map(segment => ({
        ...resolveEmployee(normalizeEmployee({
          id: row.employeeId,
          name: row.employeeName,
          from: segment.from,
          to: segment.to,
        })),
        source: "stamped",
        sourceSystem: "project-time-archive",
      })));
    const ids = [...new Set(events.filter(row => String(row.jobId) === jobId && String(row.date) === date).map(row => String(row.employeeId || "")).filter(Boolean))];
    const eventRows = ids.flatMap(id => buildSegments(events, id, date))
      .filter(row => String(row.jobId) === jobId)
      .map(row => ({ ...resolveEmployee(normalizeEmployee(row)), source: "stamped", sourceSystem: "time-events" }))
      .filter(row => !archivedEmployeeKeys.has(String(row.id || normName(row.name))));
    const actualRows = [...archivedRows, ...eventRows];
    const actualEmployeeIds = new Set(actualRows.map(row => String(row.id || normName(row.name))).filter(Boolean));
    const fallbackRows = assigned.filter(row => !actualEmployeeIds.has(String(row.id || normName(row.name))));
    const grouped = new Map();
    for (const row of [...actualRows, ...fallbackRows].filter(row => row.name && row.hours > 0)) {
      const key = String(row.id || normName(row.name));
      const current = grouped.get(key);
      if (!current) grouped.set(key, { ...row });
      else {
        const blocks = [...(current.blocks || []), ...(row.blocks || [])];
        grouped.set(key, {
          ...current,
          from: [current.from, row.from].filter(Boolean).sort()[0] || "",
          to: [current.to, row.to].filter(Boolean).sort().slice(-1)[0] || "",
          hours: round(num(current.hours) + num(row.hours)),
          blocks,
          timeLabel: blocks.map(block => `${block.from}–${block.to}`).join(" / "),
        });
      }
    }
    const suggestions = [...grouped.values()];
    const stampedSuggestions = suggestions.filter(row => row.source === "stamped");
    const [paintBookings, materialMaster, reports] = await Promise.all([readJsonl(PAINT_JOB_MATERIALS), readJson(MATERIALS_FILE, []), readJson(REPORTS, [])]);
    const materialSuggestions = machineMaterialRows(paintBookings, materialMaster, reports, jobId, date, safeId(req.query.reportId));
    res.json({ ok: true, suggestions, stampedSuggestions, materialSuggestions });
  });

  const missingHours=require("./regie-missing-hours");
  const viennaDay=()=>new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Vienna"}).format(new Date());
  async function missingPlan(jobId){
    const meta=await readJobMeta(jobId);
    if(!meta)throw new Error("Baustelle fehlt.");
    const job={...meta,jobId},sources=await hourSources();
    const bootstrap=typeof options.readHoursBootstrap==="function"?await options.readHoursBootstrap():{timeEvents:sources[0],projectTimeArchive:sources[1],employees:sources[2],today:viennaDay()};
    const recorded=await missingHours.recordedRows({dataDir,job,bootstrap});
    const yesterday=new Date(viennaDay()+"T12:00:00Z");yesterday.setUTCDate(yesterday.getUTCDate()-1);
    const localHour=Number(new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Vienna",hour:"2-digit",hourCycle:"h23"}).format(new Date()));
    const throughDate=localHour>=18?viennaDay():yesterday.toISOString().slice(0,10);
    const plan=missingHours.missingHoursPlan({jobId,rows:recorded.rows,reports:await readJson(REPORTS,[]),documents:typeof readDocumentation==="function"?await readDocumentation(jobId):[],employees:sources[2],throughDate});
    return {...plan,jobId,jobName:meta.name||jobId,regieOnly:meta.regieOnly===true,throughDate,missingProjects:recorded.missingProjects};
  }
  async function reconcileMissingTasks(){
    if(typeof options.readHoursBootstrap!=="function")return;
    const jobIds=(await fsp.readdir(dataDir)).filter(id=>/^\d{2,12}$/.test(id));
    const plans=[];
    for(const jobId of jobIds){const meta=await readJobMeta(jobId);if(meta?.regieOnly===true)plans.push(await missingPlan(jobId))}
    const tasks=await readJson(TASKS,[]),assignee=await bettinaAssignee(),now=new Date().toISOString(),open=new Set();
    for(const p of plans)for(const day of p.days.filter(d=>d.missing>.01||d.draftIds.length)){
      const id="regie_missing_"+p.jobId+"_"+day.date;open.add(id);
      const old=tasks.find(t=>t.id===id),next={...old,id,title:"Regiebericht fehlt – "+p.jobName+" · "+dateLabel(day.date),taskType:"Regiebericht",priority:"heute",jobId:p.jobId,jobName:p.jobName,assigneeId:assignee.id,assigneeName:assignee.name,dueDate:viennaDay(),reminder:"100 % Regie: "+day.booked+" h gebucht / "+day.reported+" h in Berichten. Tätigkeit und Material ergänzen.",status:"open",createdAt:old?.createdAt||now,updatedAt:now,completedAt:null,source:"regie-missing-hours",reportDate:day.date};
      if(old)Object.assign(old,next);else tasks.unshift(next);
    }
    for(const task of tasks)if(task.source==="regie-missing-hours"&&!open.has(task.id)){task.status="done";task.completedAt=now;task.updatedAt=now}
    await writeJson(TASKS,tasks.slice(0,20000));
  }
  app.get("/kristine/api/regie-reports/missing-hours",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{const jobId=safeId(req.query.jobId);if(!jobId)throw new Error("Baustelle auswählen.");res.json({ok:true,...await missingPlan(jobId)})}
    catch(error){res.status(400).json({ok:false,error:String(error.message||error)})}
  });
  app.post("/kristine/api/regie-reports/missing-hours",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const jobId=safeId(req.body?.jobId);if(!jobId)throw new Error("Baustelle auswählen.");
      const plan=await missingPlan(jobId),created=[];
      if(plan.issues.length)throw new Error("Stundenabgleich prüfen: "+plan.issues.join("; "));
      // Recompute under the same mutation queue as report saves; client totals are never trusted.
      for(const day of plan.days.filter(d=>d.create>.01)){
        const reports=await readJson(REPORTS,[]);
        const draft=reports.find(r=>String(r.jobId)===jobId&&r.date===day.date&&r.source==="missing-hours"&&r.status==="draft");
        const employees=(draft?.employees||[]).map(e=>({...e}));
        for(const e of day.employees.filter(e=>e.create>.01)){
          const existing=employees.find(p=>normalizedName(p.name)===normalizedName(e.name));
          if(existing)existing.hours=round(num(existing.hours)+e.create);else employees.push({id:e.id,name:e.name,hours:e.create});
        }
        created.push(await persistReport({...draft,jobId,jobName:plan.jobName,date:day.date,source:"missing-hours",description:draft?.description||"",employees,materials:draft?.materials||[],internalNote:draft?.internalNote||"Aus fehlenden gebuchten Stunden übernommen. Tätigkeit und Material ergänzen."},false));
      }
      await reconcileMissingTasks();
      res.status(201).json({ok:true,created:created.map(r=>({id:r.id,date:r.date,reportNumber:r.reportNumber,hours:r.totals.laborHours})),plan:await missingPlan(jobId)});
    }catch(error){res.status(400).json({ok:false,error:String(error.message||error)})}
  });
  if(typeof options.readHoursBootstrap==="function"){
    const runMissingCheck=()=>{const run=pending.then(reconcileMissingTasks);pending=run.catch(error=>console.warn("Regie-Tageskontrolle:",error.message));};
    const dailyTimer=setInterval(runMissingCheck,15*60*1000);dailyTimer.unref?.();
    const startupTimer=setTimeout(runMissingCheck,30000);startupTimer.unref?.();
  }

  app.get("/kristine/api/regie-reports/:id", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const reports = await readJson(REPORTS, []), report = reports.find(row => row.id === safeId(req.params.id));
    if (!report) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
    report.hoursCheck=await checkHours(report,reports);report.hoursCheck.accepted=hoursCheckAccepted(report,report.hoursCheck);
    res.json({ ok: true, report });
  });
  app.get("/kristine/api/regie-reports/:id/recipients", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const report = (await readJson(REPORTS, [])).find(row => row.id === safeId(req.params.id));
    if (!report) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
    const meta = typeof readJobMeta === "function" ? await readJobMeta(report.jobId) : {};
    res.json({ ok: true, recipients: recipientRows(meta) });
  });
  let attachmentQueue = Promise.resolve();
  app.post("/kristine/api/regie-reports/:id/attachments", async (req, res) => {
    const operation = attachmentQueue.then(async () => {
      const reports = await readJson(REPORTS, []), report = reports.find(row => row.id === safeId(req.params.id));
      if (!report) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
      const supplied = clean(req.body?.uploadToken, 100);
      if (!(supplied && supplied === report.attachmentUploadToken) && !requireAdmin(req, res)) return;
      if (report.status !== "draft") return res.status(409).json({ ok: false, error: "Fotos bitte an einen offenen Entwurf anhängen." });
      const upload = req.body?.upload, match = String(upload?.data || "").match(/^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/);
      if (!match || !upload?.name) return res.status(400).json({ ok: false, error: "Eine JPEG-, PNG-, WebP- oder PDF-Datei ist erforderlich." });
      const bytes = Buffer.from(match[2], "base64").length;
      if (!bytes || bytes > 8 * 1024 * 1024) return res.status(413).json({ ok: false, error: "Einzeldatei ist größer als 8 MB." });
      const hash = crypto.createHash("sha256").update(path.basename(clean(upload.name, 180)).replace(/[^a-zA-Z0-9äöüÄÖÜß._ -]/g, "_")).update(Buffer.from(match[2], "base64")).digest("hex");
      if ((report.attachments || []).length >= 100 && !report.attachments.some(row => row.contentHash === hash)) return res.status(400).json({ ok: false, error: "Maximal 100 Anlagen pro Bericht." });
      report.attachments = await saveAttachments(report.id, [upload], report.attachments);
      report.photos = report.attachments.filter(file => String(file.type).startsWith("image/"));
      report.updatedAt = new Date().toISOString();
      await writeJson(REPORTS, reports);
      await storeRegiePhotos(report, [upload]);
      await storeInJobFile(report);
      res.json({ ok: true, report });
    });
    attachmentQueue = operation.catch(() => {});
    try { await operation; } catch (error) { res.status(400).json({ ok: false, error: String(error.message || error) }); }
  });

  // Explicit project-wide pricing scope; financial snapshots are retained for audit.
  async function projectPriceState(jobId) {
    const reports=await readJson(REPORTS,[]), docs=typeof readDocumentation==="function"?await readDocumentation(jobId):[];
    const locked=r=>r.billingStatus==="billed"||Boolean(r.billedAt||r.invoiceId||r.invoiceNumber)||docs.some(d=>(d.id==="regie-office-"+r.id||d.regieReportId===r.id)&&(d.billingStatus==="billed"||d.invoiceId||d.invoiceNumber));
    const project=reports.filter(r=>String(r.jobId)===jobId&&!isDelivery(r));
    const eligible=project.filter(r=>!locked(r));
    const fingerprint=crypto.createHash("sha256").update(JSON.stringify(eligible)).digest("hex");
    return {reports,eligible,lockedCount:project.length-eligible.length,fingerprint};
  }
  app.get("/kristine/api/regie-project/:jobId/pricing",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{const state=await projectPriceState(clean(req.params.jobId,100));res.json({ok:true,count:state.eligible.length,lockedCount:state.lockedCount,fingerprint:state.fingerprint});}
    catch(error){res.status(500).json({ok:false,error:String(error.message||error)});}
  });
  app.post("/kristine/api/regie-project/:jobId/pricing",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const jobId=clean(req.params.jobId,100),body=req.body||{},rate=Number(body.hourlyRate),markup=Number(body.materialMarkup);
      if(!jobId||!["future","all"].includes(body.scope)||!Number.isFinite(rate)||rate<0||rate>10000||!Number.isFinite(markup)||markup<0||markup>10000)return res.status(400).json({ok:false,error:"Ungültige Preisangabe oder Auswahl."});
      const state=await projectPriceState(jobId);
      if(body.scope==="all"&&body.fingerprint!==state.fingerprint)return res.status(409).json({ok:false,error:"Berichte wurden inzwischen geändert. Bitte die Auswahl erneut öffnen."});
      const now=new Date().toISOString(),changed=[];
      if(body.scope==="all")for(const report of state.eligible){
        if(num(report.hourlyRate)===rate&&(report.employees||[]).every(row=>row.hourlyRate==null||num(row.hourlyRate)===rate))continue;
        report.pricingHistory=[...(report.pricingHistory||[]),{at:now,reason:"project_hourly_rate",hourlyRate:report.hourlyRate,employees:JSON.parse(JSON.stringify(report.employees||[])),totals:report.totals}];
        report.hourlyRate=rate;report.employees=(report.employees||[]).map(row=>({...row,hourlyRate:null}));report.totals=calculateTotals(report);report.updatedAt=now;changed.push(report);
      }
      if(changed.length)await writeJson(REPORTS,state.reports);
      await writeJobMeta(jobId,{regieHourlyRate:rate,regieMaterialMarkup:markup});
      const failures=[];
      for(const report of changed){try{await storeInDayRegie(report);await storeInJobFile(report);}catch(error){failures.push(report.id);console.error("REGIE_PRICING_SYNC",report.id,error.message);}}
      if(typeof appendJobHistory==="function")try{await appendJobHistory(jobId,{type:"regie_pricing_changed",detail:`Stundensatz ${rate} EUR; ${changed.length} bestehende Berichte angepasst`,data:{scope:body.scope,hourlyRate:rate,reportIds:changed.map(r=>r.id)}});}catch(error){console.error("REGIE_PRICING_HISTORY",error.message);}
      res.json({ok:true,updatedCount:changed.length,lockedCount:state.lockedCount,warning:failures.length?"Preise gespeichert; einzelne Übersichten konnten nicht aktualisiert werden.":""});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)});}
  });

  app.post("/kristine/api/regie-reports/save", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try { const report = await persistReport(req.body || {}, req.body?.finish === true); res.status(201).json({ ok: true, report }); }
    catch (error) { res.status(400).json({ ok: false, error: String(error.message || error) }); }
  });
  app.post("/kristine/api/regie-reports/:id/material-delivery", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const reports = await readJson(REPORTS, []), report = reports.find(row => row.id === safeId(req.params.id));
      if (!report || isDelivery(report)) return res.status(404).json({ok:false,error:"Regiebericht nicht gefunden."});
      if (report.materialDeliveryId) {
        const delivery = reports.find(row => row.id === report.materialDeliveryId);
        if (!delivery) throw Error("Verknüpfter Lieferschein fehlt. Bitte prüfen lassen.");
        await storeInJobFile(report); await storeInJobFile(delivery);
        return res.json({ok:true,report,delivery});
      }
      if (report.status === "completed" || report.billingStatus === "billed" || report.reviewStatus === "bettina_pending") return res.status(409).json({ok:false,error:"Material vor dem Abschluss und nach der Vorprüfung auslagern."});
      if (!report.materials?.length || !report.employees?.length) return res.status(400).json({ok:false,error:"Material und Arbeitsstunden fehlen."});
      // Only unknown/unpriced material is parked in a delivery note.
      // Known material and all labor remain in the original Regiebericht.
      const unresolved = report.materials.filter(row =>
        row.unknownMaterialId || row.provisional === true || Number(row.salePrice || 0) <= 0);
      if (!unresolved.length) return res.status(409).json({ok:false,error:"Keine unbekannten Materialpositionen vorhanden."});
      const unresolvedSet = new Set(unresolved);
      const known = report.materials.filter(row => !unresolvedSet.has(row));
      const candidate = {...report,materials:known};
      await enforceHours(candidate,reports);
      const now = new Date().toISOString(), sequence = await nextReportSequence(report.jobId,reports,report.date,"delivery_note");
      if (sequence > 999) throw Error("Alle Lieferscheinnummern sind vergeben.");
      const delivery = {id:`regie_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,documentType:"delivery_note",jobId:report.jobId,jobName:report.jobName,date:report.date,description:`Material zu Regiebericht ${report.reportNumber}: ${report.description}`,source:report.source,sourceRegieId:report.id,sourceRegieNumber:report.reportNumber,reportSequence:sequence,reportNumber:`LS-${fullReportNumber(report.jobId,sequence,report.date)}`,employees:[],people:[],materials:unresolved.map(row=>({...row,salePrice:0,purchasePrice:0,fixedSalePrice:false,total:0})),hourlyRate:report.hourlyRate,materialMarkup:report.materialMarkup,attachments:[],status:"draft",processingStatus:"draft",reviewStatus:"draft",billingStatus:"open",createdAt:now,updatedAt:now};
      delivery.pricePending = true; delivery.totals = calculateTotals(delivery);
      Object.assign(report,{materials:known,materialDeliveryId:delivery.id,materialDeliveryNumber:delivery.reportNumber,updatedAt:now});
      report.totals = calculateTotals(report);
      reports.push(delivery);
      await writeJson(REPORTS,reports);
      await storeInJobFile(report); await storeInJobFile(delivery);
      if (typeof storeInDayRegie === "function") await storeInDayRegie(report);
      res.json({ok:true,report,delivery});
    } catch(error) { res.status(400).json({ok:false,error:String(error.message||error)}); }
  });
  app.post("/kristine/api/regie-reports/:id/review", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const reports = await readJson(REPORTS, []), report = reports.find(row => row.id === safeId(req.params.id));
      if (!report) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
      if (report.status !== "prepared" || report.processingStatus !== "issued") return res.status(409).json({ ok: false, error: "Dieser Regiebericht wartet nicht auf Freigabe." });
      if (report.reviewStatus === "bettina_pending") return res.status(409).json({ ok: false, error: "Der Regiebericht muss zuerst von Bettina vorgeprüft und an Alex weitergegeben werden." });
      const decision = clean(req.body?.decision, 30), now = new Date().toISOString();
      if (!['changes', 'archive'].includes(decision)) return res.status(400).json({ ok: false, error: "Bitte Ändern oder Nur ablegen auswählen." });
      if (decision === "archive") await enforceHours(report,reports);
      report.reviewedAt = now;
      report.reviewedBy = { id: "admin", name: "Alexander Krista" };
      report.updatedAt = now;
      if (decision === "changes") {
        report.status = "draft";
        report.processingStatus = "draft";
        report.reviewStatus = "changes_requested";
        report.reviewNote = clean(req.body?.note, 1000);
        report.completedAt = null;
      } else {
        report.status = "completed";
        report.processingStatus = "approved";
        report.reviewStatus = "approved";
        report.approvedAt = now;
        report.completedAt = now;
      }
      await writeJson(REPORTS, reports);
      await completeRegieReviewTask(report, decision, req.body?.taskId);
      if (decision === "changes") await ensureRegiePrecheckTask(report);
      await storeInJobFile(report);
      if (typeof appendJobHistory === "function") await appendJobHistory(report.jobId, {
        type: decision === "changes" ? "regie_changes_requested" : "regie_report_approved",
        title: decision === "changes" ? `Regiebericht ${report.reportNumber} zurück zur Änderung` : `Regiebericht ${report.reportNumber} nur abgelegt`,
        detail: decision === "changes" ? (report.reviewNote || "Änderung durch Alex angefordert") : "Von Alex geprüft und in der Baustellenakte abgelegt",
        source: "KRISTINE Eingang",
        data: { reportId: report.id, decision },
      }).catch(() => {});
      res.json({ ok: true, report, decision });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });
  app.post("/kristine/api/regie-reports/:id/status", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const reports = await readJson(REPORTS, []), report = reports.find(row => row.id === safeId(req.params.id));
      if (!report) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
      const processing = clean(req.body?.processingStatus, 30), billing = clean(req.body?.billingStatus, 30);
      const allowedProcessing = ["issued", "approved", "sent", "signed"];
      const allowedBilling = ["open", "billed"];
      if (processing && !allowedProcessing.includes(processing)) return res.status(400).json({ ok: false, error: "Ungültiger Bearbeitungsstatus" });
      if (billing === "billed" && missingPrices(report).length) return res.status(409).json({ok:false,error:"Preis offen – noch nicht verrechenbar."});
      if (billing && !allowedBilling.includes(billing)) return res.status(400).json({ ok: false, error: "Ungültiger Abrechnungsstatus" });
      if (["approved", "sent", "signed"].includes(processing) && report.reviewStatus === "bettina_pending") return res.status(409).json({ ok: false, error: "Der Regiebericht muss zuerst von Bettina vorgeprüft und an Alex weitergegeben werden." });
      if (["approved","sent","signed"].includes(processing) || billing === "billed") await enforceHours(report,reports);
      if (processing) report.processingStatus = processing;
      if (billing) report.billingStatus = billing;
      if (["approved", "sent", "signed"].includes(report.processingStatus)) report.status = "completed";
      report.updatedAt = new Date().toISOString();
      if (report.processingStatus === "approved" && !report.approvedAt) report.approvedAt = report.updatedAt;
      if (report.processingStatus === "sent" && !report.sentAt) report.sentAt = report.updatedAt;
      if (report.processingStatus === "signed" && !report.signedAt) report.signedAt = report.updatedAt;
      if (report.billingStatus === "billed" && !report.billedAt) report.billedAt = report.updatedAt;
      await writeJson(REPORTS, reports);
      if (["approved", "sent", "signed"].includes(report.processingStatus)) await completeRegieReviewTask(report, report.processingStatus);
      report.totals = report.totals || calculateTotals(report);
      await storeInJobFile(report);
      if (typeof appendJobHistory === "function") await appendJobHistory(report.jobId, {
        type: "regie_status_changed",
        title: `Regiebericht ${report.reportNumber} · ${report.processingStatus}`,
        detail: `Bearbeitung ${report.processingStatus} · Abrechnung ${report.billingStatus}`,
        source: "KRISTINE Eingang",
        data: { reportId: report.id, processingStatus: report.processingStatus, billingStatus: report.billingStatus },
      }).catch(() => {});
      res.json({ ok: true, report });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });
  app.post("/kristine/api/regie-reports/:id/send", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const reports = await readJson(REPORTS, []), report = reports.find(row => row.id === safeId(req.params.id));
      if (!report) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
      if (!["approved", "sent", "signed"].includes(report.processingStatus)) return res.status(409).json({ ok: false, error: "Regiebericht zuerst prüfen und freigeben." });
      await enforceHours(report,reports);
      const to = clean(req.body?.to, 180).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ ok: false, error: "Gültige Empfänger-E-Mail fehlt." });
      if (typeof sendRegieMail !== "function") return res.status(503).json({ ok: false, error: "E-Mail-Versand ist nicht eingerichtet." });
      report.totals = report.totals || calculateTotals(report);
      const meta = typeof readJobMeta === "function" ? await readJobMeta(report.jobId) : {};
      const directory = path.join(FILES, safeId(report.id)); await fsp.mkdir(directory, { recursive: true });
      const filename = `${isDelivery(report) ? "Lieferschein" : "Regiebericht"}_${safeId(report.reportNumber)}.pdf`, filePath = path.join(directory, filename);
      await fsp.writeFile(filePath, await createRegiePdf(report, meta));
      const info = await sendRegieMail({
        to,
        subject: `${isDelivery(report) ? "Lieferschein" : "Regiebericht"} ${report.reportNumber} · ${report.jobName}`,
        text: `Guten Tag,\n\nim Anhang erhalten Sie den ${isDelivery(report) ? "Lieferschein" : "Regiebericht"} ${report.reportNumber} vom ${dateLabel(report.date)}.\n\nFreundliche Grüße\nKrista GmbH`,
        filePath,
      });
      if (!info) return res.status(502).json({ ok: false, error: "E-Mail konnte nicht versendet werden." });
      report.processingStatus = "sent"; report.status = "completed"; report.sentAt = new Date().toISOString(); report.sentTo = to; report.updatedAt = report.sentAt;
      const existingPdf = (report.attachments || []).find(row => row.kind === "generated_pdf");
      const pdfAttachment = { id: existingPdf?.id || `file_${crypto.randomBytes(6).toString("hex")}`, name: filename, storedName: filename, type: "application/pdf", kind: "generated_pdf", createdAt: report.sentAt };
      report.attachments = [...(report.attachments || []).filter(row => row.kind !== "generated_pdf"), pdfAttachment];
      await writeJson(REPORTS, reports); await completeRegieReviewTask(report, "sent"); await storeInJobFile(report);
      if (typeof appendJobHistory === "function") await appendJobHistory(report.jobId, { type: "regie_report_sent", title: `Regiebericht ${report.reportNumber} versendet`, detail: `PDF an ${to}`, source: "KRISTINE Eingang", data: { reportId: report.id, to } }).catch(() => {});
      res.json({ ok: true, report, to });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });
  app.delete("/kristine/api/regie-reports/:id", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const id = safeId(req.params.id), reports = await readJson(REPORTS, []);
      const index = reports.findIndex(row => row.id === id);
      if (index < 0) return res.status(404).json({ ok: false, error: "Regiebericht nicht gefunden" });
      const report=reports[index];
      const dayFile=path.join(dataDir,safeId(report.jobId),...String(report.date).split('-'),'regie.json');
      const day=await readJson(dayFile,null);
      const documentation=typeof readDocumentation==='function'?await readDocumentation(report.jobId):[];
      await writeJson(path.join(ROOT,'regie-deleted',id+'.json'),{report,day,documentation,deletedAt:new Date().toISOString(),reason:clean(req.body?.reason||'Fehleingabe / keine Regie',1000)});
      reports.splice(index,1);
      await writeJson(REPORTS,reports);
      await writeJson(CONFIRMATIONS,(await readJson(CONFIRMATIONS,[])).filter(row=>row.reportId!==id));
      if(day){
        day.employees=(day.employees||[]).filter(row=>row.reportId!==id);
        day.materials=(day.materials||[]).filter(row=>row.reportId!==id);
        day.reportIds=(day.reportIds||[]).filter(value=>value!==id);
        const oldText=day.regieDescriptions?.[id];if(oldText)day.customerText=String(day.customerText||'').replace(oldText,'').trim();
        if(day.regieDescriptions)delete day.regieDescriptions[id];
        await writeJson(dayFile,day);
      }
      if(typeof writeDocumentation==='function')await writeDocumentation(report.jobId,documentation.filter(row=>row.id!=='regie-office-'+id));
      await completeRegieReviewTask(report,'deleted');
      await completeRegiePrecheckTask(report,'deleted');
      if(typeof appendJobHistory==='function')await appendJobHistory(report.jobId,{type:'regie_report_deleted',title:'Regiebericht '+report.reportNumber+' gelöscht',detail:'Fehleingabe / keine Regie',data:{reportId:id}});
      res.json({ ok: true, deleted: id });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });
  app.get("/kristine/api/regie-reports/:id/file/:fileId", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const report = (await readJson(REPORTS, [])).find(row => row.id === safeId(req.params.id));
    const file = report?.attachments?.find(row => row.id === safeId(req.params.fileId));
    if (!file) return res.status(404).send("Datei nicht gefunden");
    const absolute = path.join(FILES, safeId(report.id), path.basename(file.storedName));
    if (!fs.existsSync(absolute)) return res.status(404).send("Datei nicht gefunden");
    res.type(file.type || path.extname(file.name)).sendFile(absolute);
  });
  app.get("/kristine/regie-report/:id/review.pdf", async (req,res)=>{
    try{
      const report=(await readJson(REPORTS,[])).find(row=>row.id===safeId(req.params.id)&&row.status!=="deleted");
      if(!report)return res.status(404).send("Regiebericht nicht gefunden");
      const review=require("./regie-review-pdf");
      if(!review.authorized(report,req.query?.key)&&!requireAdmin(req,res))return;
      res.setHeader("Cache-Control","private, no-store");
      res.setHeader("Content-Disposition",'inline; filename="Regiebericht_'+safeId(report.reportNumber)+'_ohne_Preise.pdf"');
      res.type("application/pdf").send(await review.createReviewPdf(report));
    }catch(error){res.status(500).json({ok:false,error:"Kontroll-PDF konnte nicht erstellt werden."})}
  });
  app.get("/kristine/regie-report/:id/print", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const report = (await readJson(REPORTS, [])).find(row => row.id === safeId(req.params.id));
    if (!report) return res.status(404).send("Regiebericht nicht gefunden");
    const meta = typeof readJobMeta === "function" ? await readJobMeta(report.jobId) : {};
    res.type("html").send(printHtml({ ...report, totals: report.totals || calculateTotals(report) }, meta));
  });

  app.post("/kristine/api/regie", async (req, res) => {
    try {
      const body = req.body || {}, segment = body.segment || {}, draft = body.draft === true;
      if (!Array.isArray(body.people) || !body.people.length) return res.status(400).json({ ok: false, error: "Mindestens eine Person auswählen" });
      if (!clean(body.description)) return res.status(400).json({ ok: false, error: "Beschreibung fehlt" });
      const reports = await readJson(REPORTS, []), confirmations = await readJson(CONFIRMATIONS, []), now = new Date().toISOString();
      const jobId = safeId(segment.jobId);
      if (!jobId) return res.status(400).json({ ok: false, error: "Baustelle fehlt" });
      const requestedId = safeId(body.id);
      const alreadyIssued = requestedId && reports.find(report => report.id === requestedId && report.status !== "draft");
      if (alreadyIssued) return res.json({ ok: true, submitted:true, report: {...alreadyIssued,reviewPdfUrl:require("./regie-review-pdf").reviewUrl(alreadyIssued)}, message: "Regiebericht wurde bereits ausgestellt." });
      const existingIndex = reports.findIndex(report => report.status === "draft" && (
        (requestedId && report.id === requestedId) ||
        (!requestedId && String(report.jobId) === jobId && String(report.date) === String(body.date) && String(report.createdBy?.id) === String(body.createdBy?.id))
      ));
      const existing = existingIndex >= 0 ? reports[existingIndex] : null;
      const incomingEmployees = Array.isArray(body.employees) && body.employees.length
        ? body.employees
        : body.people.map(person => ({ ...person, from: body.from, to: body.to }));
      const employees = incomingEmployees.map(normalizeIssuedEmployee).map(row => ({ ...row, hourlyRate: null })).filter(row => row.name && row.hours > 0);
      if (!employees.length) return res.status(400).json({ ok: false, error: "Mindestens ein Mitarbeiter mit Regiestunden fehlt" });
      const meta = typeof readJobMeta === "function" ? await readJobMeta(jobId) : {};
      const reportSequence = reportSequenceOf(existing, jobId) || await nextReportSequence(jobId, reports, body.date);
      const report = {
        id: existing?.id || `regie_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
        status: draft ? "draft" : "prepared",
        processingStatus: draft ? "draft" : "issued",
        billingStatus: "open",
        source: "kgo",
        attachmentUploadToken: existing?.attachmentUploadToken || crypto.randomBytes(24).toString("hex"),
        reportSequence,
        reportNumber: fullReportNumber(jobId, reportSequence, body.date),
        date: validDate(body.date) ? body.date : new Date().toISOString().slice(0, 10),
        jobId,
        jobName: clean(segment.jobName || meta.name || jobId),
        segment: { from: segment.from, to: segment.to },
        hoursMode: body.hoursMode === "range" ? "range" : "day",
        teamMode: body.teamMode === "partial" ? "partial" : "all",
        from: clean(body.from || employees.map(row => row.from).filter(Boolean).sort()[0], 5),
        to: clean(body.to || employees.map(row => row.to).filter(Boolean).sort().slice(-1)[0], 5),
        createdBy: body.createdBy || body.people[0],
        people: employees.map(person => ({ id: person.id, name: person.name })),
        employees,
        description: clean(body.description, 4000),
        materials: (body.materials || []).map(material => normalizeMaterial(material, meta.regieMaterialMarkup ?? 80)),
        hourlyRate: round(Math.max(0, num(meta.regieHourlyRate ?? 75))),
        materialMarkup: round(Math.max(0, num(meta.regieMaterialMarkup ?? 80))),
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        submittedAt: draft ? (existing?.submittedAt || null) : now,
        reviewStatus: draft ? (existing?.reviewStatus || "draft") : "bettina_pending",
      };
      report.attachments = await saveAttachments(report.id, body.uploads, existing?.attachments || []);
      report.photos = report.attachments.filter(file => String(file.type || "").startsWith("image/"));
      report.totals = calculateTotals(report);
      report.hoursCheck=await checkHours(report,reports);
      if (!draft && report.hoursCheck.blocked) return res.status(409).json({ok:false,submitted:false,draftSaved:Boolean(existing),error:report.hoursCheck.warnings[0],hoursCheck:report.hoursCheck,report:existing?{...existing,reviewPdfUrl:require("./regie-review-pdf").reviewUrl(existing)}:null});
      if (existingIndex >= 0) reports[existingIndex] = report; else reports.push(report);
      if (!draft) for (const person of report.people) {
        if (String(person.id) === String(report.createdBy?.id) || confirmations.some(item => item.reportId === report.id && String(item.employeeId) === String(person.id))) continue;
        confirmations.push({ id: `confirm_${report.id}_${person.id}`, reportId: report.id, employeeId: person.id, employeeName: person.name, status: "open", createdAt: now });
      }
      // A stored report must never be presented as unsent because a derived view failed.
      await writeJson(REPORTS, reports.slice(-10000));
      const syncResults=await Promise.allSettled([
        writeJson(CONFIRMATIONS, confirmations.slice(-20000)),
        storeRegiePhotos(report, body.uploads),
        storeInDayRegie(report),
        storeInJobFile(report),
      ]);
      const syncFailed=syncResults.some(result=>result.status==="rejected");
      if(syncFailed)console.error("REGIE_SAVED_SYNC_INCOMPLETE",{reportId:report.id,failed:syncResults.map((result,index)=>result.status==="rejected"?index:null).filter(index=>index!==null)});
      let officeWarning=syncFailed?"Der Bericht ist gespeichert. Die Aktualisierung der Baustellenakte ist noch unvollständig; bitte im Büro prüfen.":"";
      if (!draft) try{await ensureRegiePrecheckTask(report)}catch(error){
        officeWarning="Der Bericht ist gespeichert und ausgestellt. Die Büro-Benachrichtigung konnte nicht bestätigt werden.";
        console.error("REGIE_PRECHECK_NOTIFICATION_FAILED",{reportId:report.id,error:String(error.message||error)});
      }
      if (typeof appendJobHistory === "function") await appendJobHistory(jobId, {
        type: draft ? "regie_report_draft_saved" : "regie_report_issued",
        title: draft ? `Regiebericht ${report.reportNumber} als Entwurf gespeichert` : `Regiebericht ${report.reportNumber} ausgestellt`,
        detail: `${report.totals.laborHours} h · ${report.materials.length} Materialposition(en) · ${report.photos.length} Foto(s)`,
        source: "KGO",
        data: { reportId: report.id, processingStatus: report.processingStatus, billingStatus: "open" },
      }).catch(() => {});
      res.json({ ok: true, submitted:!draft, officeWarning, report:{...report,reviewPdfUrl:require("./regie-review-pdf").reviewUrl(report)}, message: draft ? "Regiebericht ist gespeichert und kann später fertig gemacht werden." : "Regiebericht ist ausgestellt und liegt bei Bettina zur Vorprüfung." });
    } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); }
  });
  app.get("/kristine/api/regie/confirmations", async (req, res) => { const employeeId = clean(req.query.employeeId, 100); const rows = await readJson(CONFIRMATIONS, []); res.json({ ok: true, items: rows.filter(row => row.employeeId === employeeId && row.status === "open") }); });
  app.post("/kristine/api/regie/confirmations/:id", async (req, res) => { try { const rows = await readJson(CONFIRMATIONS, []), item = rows.find(row => row.id === req.params.id); if (!item) return res.status(404).json({ ok: false, error: "Bestätigung nicht gefunden" }); item.status = req.body?.accept === false ? "rejected" : "confirmed"; item.updatedAt = new Date().toISOString(); await writeJson(CONFIRMATIONS, rows); res.json({ ok: true, item }); } catch (error) { res.status(500).json({ ok: false, error: String(error.message || error) }); } });
  app.get("/admin/api/regie-reports", async (req, res) => { if (!requireAdmin(req, res)) return; res.json({ ok: true, reports: await readJson(REPORTS, []) }); });
}

module.exports = { registerRegieAssistant };
