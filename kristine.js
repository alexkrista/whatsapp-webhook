
"use strict";
const { upFromJobId } = require("./up-reasons");
const { normalizeOfficeTimeRow, normalizeOfficeTimeData, isOfficeJobId } = require("./office-time");
const { normalizeTimeEvents, normalizeSegments, normalizeProjectArchive } = require("./start-time-rules");

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { createKriszeitMonthlyPdf } = require("./kriszeit-monthly-pdf");
const { financeTaskWhatsAppDetail } = require("./finance-task-whatsapp");
const { structuredAddress, projectContactsFromMaster } = require("./workflow-contacts");

function registerKristine(app, { dataDir, requireAdmin, publicDir, markJobRunning, sendWhatsApp, chefPhoneNumber, phoneNumberId, readEmployees, readJobMeta, notifyCustomerPoint }) {
  const ROOT = path.join(dataDir, "_kristine");
  const ASSIGNMENTS = path.join(ROOT, "assignments.json");
  const STATES = path.join(ROOT, "states.json");
  const TASKS = path.join(ROOT, "tasks.json");
  const EVENTS = path.join(ROOT, "events.jsonl");
  const TIME_EVENTS = path.join(ROOT, "time-events.json");
  const REVIEW_ENTRIES = path.join(ROOT, "day-review-entries.json");
  const GPS_IMPORTS_DIR = path.join(ROOT, "gps-imports");
  const GPS_LATEST = path.join(GPS_IMPORTS_DIR, "latest.json");
  const DAY_CORRECTIONS = path.join(ROOT, "day-corrections.json");
  const DAY_RELEASES = path.join(ROOT, "day-releases.json");
  const DAY_CONTROLS = path.join(ROOT, "day-controls.json");
  const WORKTIME_MODELS = path.join(dataDir, "_system", "worktime-models.json");
  const payrollModel = require("./monthly-payroll-model");
  const {vacationEntitlement,vacationBasis,vacationDebit}=require("./vacation-entitlement");
  const monthBalances=require("./kriszeit-balances");
  const PAYROLL_CORRECTIONS = path.join(ROOT,"monthly-payroll-corrections.json");
  const MONTH_REOPENINGS = path.join(ROOT,"month-reopenings.json");
  const MONTH_CLOSURES = path.join(ROOT, "month-closures.json");
  const MONTH_BALANCE_ADJUSTMENTS=path.join(ROOT,"month-balance-adjustments.json");
  const PROJECT_TIME_ARCHIVE = path.join(ROOT, "project-time-archive.json");
  const MATERIAL_REQUESTS = path.join(ROOT, "material-requests.json");
  const MATERIAL_NOTIFY_STATE = path.join(ROOT, "material-notify-state.json");
  const EMPLOYEE_WORK_RULES = path.join(ROOT, "employee-work-rules.json");
  const dietRulesFile=path.join(ROOT,"diet-rules.json");
  const ZA_OLD_LEDGER = path.join(ROOT, "za-old-ledger.json");

  let timeMutationTail = Promise.resolve();
  function serializedTimeMutation(handler) {
    return (req,res) => {
      const result = timeMutationTail.then(() => handler(req,res));
      timeMutationTail = result.catch(() => {});
      return result;
    };
  }

  async function ensureRoot() {
    await fsp.mkdir(ROOT, { recursive: true });
  }

  async function readJson(file, fallback) {
    try {
      let value = JSON.parse(await fsp.readFile(file, "utf8"));
      if ([TIME_EVENTS,PROJECT_TIME_ARCHIVE].includes(file)) {
        const [rules,closures] = await Promise.all([readJson(EMPLOYEE_WORK_RULES,{}),readJson(MONTH_CLOSURES,[])]);
        value = file === TIME_EVENTS ? normalizeTimeEvents(value,rules,closures) : normalizeProjectArchive(value,rules,closures);
      }
      if (file === TIME_EVENTS) {
        const closures = await readJson(MONTH_CLOSURES, []);
        const days = closures.flatMap(row => row.days || []);
        const keys = new Set(days.map(row => `${row.employeeId}|${row.date}`));
        value = [...value.filter(row => !keys.has(`${row.employeeId}|${row.date}`)), ...days.flatMap(row => row.events || [])];
      }
      if (file === ASSIGNMENTS) return require("./calendar-employee-bookings").assignmentsForCalendar(dataDir,Array.isArray(value)?value:[],{employees:typeof readEmployees==="function"?await readEmployees():[]});
      if (file === TASKS) return require("./krisdrive-daily-review").mergeTasks(dataDir, await require("./customer-portal-access").mergePortalTasks(dataDir, Array.isArray(value) ? value : []));
      return [TIME_EVENTS, PROJECT_TIME_ARCHIVE, DAY_CORRECTIONS].includes(file) ? normalizeOfficeTimeData(value) : value;
    } catch (error) {
      if ([MONTH_CLOSURES,TIME_EVENTS,PAYROLL_CORRECTIONS,MONTH_REOPENINGS,MONTH_BALANCE_ADJUSTMENTS,ZA_OLD_LEDGER,dietRulesFile].includes(file) && error.code !== "ENOENT") throw error;
      if (file === TASKS) return require("./krisdrive-daily-review").mergeTasks(dataDir, await require("./customer-portal-access").mergePortalTasks(dataDir, []));
      return fallback;
    }
  }

  async function writeJson(file, value) {
    await ensureRoot();
    if ([TIME_EVENTS,PROJECT_TIME_ARCHIVE].includes(file)) {
      const [rules,closures] = await Promise.all([readJson(EMPLOYEE_WORK_RULES,{}),readJson(MONTH_CLOSURES,[])]);
      value = file === TIME_EVENTS ? normalizeTimeEvents(value,rules,closures) : normalizeProjectArchive(value,rules,closures);
    }
    // Every writer must preserve the fixed payroll snapshot of closed months.
    if (file === TIME_EVENTS) {
      const closures = await readJson(MONTH_CLOSURES, []);
      const frozen = closures.flatMap(row => row.days || []);
      const keys = new Set(frozen.map(row => `${row.employeeId}|${row.date}`));
      value = [...value.filter(row => !keys.has(`${row.employeeId}|${row.date}`)), ...frozen.flatMap(row => row.events || [])];
    }
    if (file === TASKS) value = value.filter(task => !String(task.id).startsWith("krisdrive-day-"));
    const previousPortalTasks = file === TASKS ? await readJson(TASKS, []) : null;
    if ([TIME_EVENTS, PROJECT_TIME_ARCHIVE, DAY_CORRECTIONS].includes(file)) value = normalizeOfficeTimeData(value);
    const customerPointChanges = file === TASKS ? require("./customer-portal-points").recordPortalTaskChanges(dataDir, previousPortalTasks, value) : [];
    if ([MONTH_CLOSURES,PAYROLL_CORRECTIONS,MONTH_REOPENINGS,MONTH_BALANCE_ADJUSTMENTS,ZA_OLD_LEDGER,dietRulesFile].includes(file)) {
      const temporary = `${file}.tmp`;
      await fsp.writeFile(temporary,JSON.stringify(value,null,2),"utf8");
      await fsp.rename(temporary,file);
    } else await fsp.writeFile(file, JSON.stringify(value, null, 2), "utf8");
    if (typeof notifyCustomerPoint === "function") for (const change of customerPointChanges.filter(row=>["assigned","internal_done","office_reopened"].includes(row.type))) {
      try { change.notification = await notifyCustomerPoint(change); }
      catch (error) { change.notification = { sent:false, error:String(error?.message || error) }; }
    }
    return customerPointChanges;
  }



  function parseCsvRows(text, delimiter = ";") {
    const source = String(text || "").replace(/^\uFEFF/, "");
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      const next = source[index + 1];
      if (char === '"') {
        if (quoted && next === '"') { cell += '"'; index += 1; }
        else quoted = !quoted;
      } else if (char === delimiter && !quoted) {
        row.push(cell); cell = "";
      } else if ((char === "\n" || char === "\r") && !quoted) {
        if (char === "\r" && next === "\n") index += 1;
        row.push(cell); cell = "";
        if (row.some(value => String(value).trim() !== "")) rows.push(row);
        row = [];
      } else {
        cell += char;
      }
    }
    row.push(cell);
    if (row.some(value => String(value).trim() !== "")) rows.push(row);
    if (!rows.length) return [];
    const headers = rows[0].map(value => String(value || "").trim());
    return rows.slice(1).map(values => Object.fromEntries(headers.map((header, index) => [header, String(values[index] || "").trim()])));
  }

  function gpsDateISO(value) {
    const match = String(value || "").trim().match(/^(\d{2})[-./](\d{2})[-./](\d{4})$/);
    if (match) return `${match[3]}-${match[2]}-${match[1]}`;
    return String(value || "").slice(0, 10);
  }

  function gpsNumber(value) {
    const normalized = String(value || "").trim().replace(/\./g, "").replace(",", ".");
    const result = Number(normalized);
    return Number.isFinite(result) ? result : 0;
  }

  function normalizePersonName(value) {
    return String(value || "")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function personNameParts(value) {
    return normalizePersonName(value).split(/\s+/).filter(Boolean);
  }

  function employeeEverydayName(employee) {
    const official = String(employee?.name || employee?.employeeName || "").trim();
    const nickname = String(employee?.nickname || employee?.rufname || "").trim();
    if (!nickname) return official;
    const officialParts = official.split(/\s+/).filter(Boolean);
    const lastName = officialParts.length > 1 ? officialParts.slice(1).join(" ") : "";
    return lastName ? `${nickname} ${lastName}` : nickname;
  }

  function matchGpsEmployee(driverName, employees) {
    const wanted = personNameParts(driverName);
    if (!wanted.length) return null;
    let best = null;
    for (const employee of employees || []) {
      const official = String(employee.name || employee.employeeName || "");
      const officialParts = official.split(/\s+/).filter(Boolean);
      const lastName = officialParts.length > 1 ? officialParts.slice(1).join(" ") : "";
      const candidates = [
        official,
        employee.nickname ? `${employee.nickname}${lastName ? " " + lastName : ""}` : "",
        employee.nickname || ""
      ].filter(Boolean);
      let employeeBest = 0;
      for (const candidate of candidates) {
        const parts = personNameParts(candidate);
        if (!parts.length) continue;
        let score = 0;
        if (parts.join(" ") === wanted.join(" ")) score = 100;
        else {
          const wantedLast = wanted[wanted.length - 1];
          const actualLast = parts[parts.length - 1];
          const wantedFirst = wanted[0];
          const actualFirst = parts[0];
          if (wantedLast === actualLast) score += 60;
          if (wantedFirst === actualFirst) score += 35;
          else if (wantedFirst.startsWith(actualFirst) || actualFirst.startsWith(wantedFirst)) score += 24;
          score += wanted.filter(part => parts.includes(part)).length * 5;
        }
        employeeBest = Math.max(employeeBest, score);
      }
      if (!best || employeeBest > best.score) best = { score: employeeBest, employee };
    }
    return best && best.score >= 70 ? best.employee : null;
  }


  function reconcileGpsMappings(data, employees) {
    if (!data) return false;
    data.mappings = data.mappings || {};

    const firstRowByDriver = new Map();
    for (const row of data.rows || []) {
      const driverKey = String(row.driverKey || "").trim();
      if (driverKey && !firstRowByDriver.has(driverKey)) firstRowByDriver.set(driverKey, row);
    }

    let changed = false;
    for (const [driverKey, row] of firstRowByDriver) {
      const existing = data.mappings[driverKey] || {};

      // Explicit office corrections always win.
      if (existing.employeeId && existing.autoMatched !== true) continue;

      const match = matchGpsEmployee(row.driverName, employees);
      if (!match) continue;

      const employeeId = String(match.id || match.employeeId || "");
      const employeeName = employeeEverydayName(match) || row.driverName;
      if (!employeeId) continue;

      if (
        String(existing.employeeId || "") !== employeeId ||
        String(existing.employeeName || "") !== employeeName ||
        existing.autoMatched !== true
      ) {
        data.mappings[driverKey] = {
          employeeId,
          employeeName,
          autoMatched: true,
          matchedAt: new Date().toISOString(),
          matchedBy: "official-name-or-rufname",
        };
        changed = true;
      }
    }
    return changed;
  }

  function cleanGpsRow(row, index) {
    const driverName = String(row["Fahrername"] || "").replace(/\s+/g, " ").trim() || "Ohne Fahrer";
    const date = gpsDateISO(row["Datum"]);
    const driverKey = normalizePersonName(driverName).replace(/\s+/g, "_") || `ohne_fahrer_${index}`;
    return {
      id: `gps_${date}_${driverKey}_${index}`,
      date,
      driverName,
      driverKey,
      gpsEmployeeId: String(row["Mitarbeiter-ID"] || row["Fahrernummer"] || ""),
      vehicleName: String(row["Fahrzeugname"] || ""),
      vehicleNumber: String(row["Fahrzeugnummer"] || ""),
      licensePlate: String(row["Kennzeichen"] || ""),
      startLocation: String(row["Startstandort"] || ""),
      stopLocation: String(row["Stoppstandort"] || ""),
      startTime: String(row["Startzeit"] || "").slice(0, 5),
      arrivalTime: String(row["Ankunftszeit"] || "").slice(0, 5),
      departureTime: String(row["Abfahrtszeit"] || "").slice(0, 5),
      travelSeconds: Math.max(0, Number(row["Fahrzeit (in Sekunden)"] || 0) || 0),
      staySeconds: Math.max(0, Number(row["Zeit vor Ort (in Sekunden)"] || 0) || 0),
      idleSeconds: Math.max(0, Number(row["Leerlaufzeit (in Sekunden)"] || 0) || 0),
      distanceKm: gpsNumber(row["Strecke"]),
      odometerStart: gpsNumber(row["KilometerzÃ¤hlerstart"]),
      odometerEnd: gpsNumber(row["KilometerzÃ¤hlerende"]),
      startLat: gpsNumber(row["Breitengrad am Start"]),
      startLng: gpsNumber(row["LÃ¤ngengrad am Start"]),
      stopLat: gpsNumber(row["Breitengrad am Stopp"]),
      stopLng: gpsNumber(row["LÃ¤ngengrad am Stopp"]),
      fuelType: String(row["Kraftstoffart"] || ""),
      isPrivate: false,
      privateMarkedAt: null,
      assignedEmployeeId: "",
      assignedEmployeeName: "",
      assignmentUpdatedAt: null,
      passengers: [],
      changeHistory: [],
    };
  }

  async function readGpsImport(importId = "latest") {
    try {
      const file = importId === "latest" ? GPS_LATEST : path.join(GPS_IMPORTS_DIR, `${String(importId).replace(/[^A-Za-z0-9_-]/g, "")}.json`);
      return JSON.parse(await fsp.readFile(file, "utf8"));
    } catch { return null; }
  }

  async function writeGpsImport(data) {
    await fsp.mkdir(GPS_IMPORTS_DIR, { recursive: true });
    const file = path.join(GPS_IMPORTS_DIR, `${data.id}.json`);
    await fsp.writeFile(file, JSON.stringify(data, null, 2), "utf8");
    await fsp.writeFile(GPS_LATEST, JSON.stringify(data, null, 2), "utf8");
  }

  function gpsImportSummary(data) {
    if (!data) return null;
    const groups = new Map();
    for (const row of data.rows || []) {
      const key = `${row.driverKey}|${row.date}`;
      if (!groups.has(key)) groups.set(key, {
        key, driverKey: row.driverKey, driverName: row.driverName, date: row.date,
        employeeId: data.mappings?.[row.driverKey]?.employeeId || "",
        employeeName: data.mappings?.[row.driverKey]?.employeeName || "",
        vehicleName: row.vehicleName, licensePlate: row.licensePlate,
        vehicles: [], trips: 0, distanceKm: 0, privateKm: 0,
      });
      const group = groups.get(key);
      const vehicleKey = `${row.licensePlate || ""}|${row.vehicleName || ""}`;
      if (!group.vehicles.some(vehicle => vehicle.key === vehicleKey)) {
        group.vehicles.push({ key: vehicleKey, licensePlate: row.licensePlate || "", vehicleName: row.vehicleName || "" });
      }
      group.trips += 1;
      group.distanceKm += Number(row.distanceKm || 0);
      if (row.isPrivate) group.privateKm += Number(row.distanceKm || 0);
    }
    return {
      id: data.id, filename: data.filename, importedAt: data.importedAt,
      rowCount: (data.rows || []).length,
      groups: [...groups.values()].sort((a,b) => a.date.localeCompare(b.date) || a.driverName.localeCompare(b.driverName, "de")),
    };
  }


  function effectiveGpsDriver(data, row) {
    const mapping = data?.mappings?.[row.driverKey] || {};
    return {
      employeeId: String(row.assignedEmployeeId || mapping.employeeId || ""),
      employeeName: String(row.assignedEmployeeName || mapping.employeeName || row.driverName || ""),
      source: row.assignedEmployeeId ? "manual" : (mapping.employeeId ? "mapping" : "gps"),
    };
  }

  function gpsEmployeeDay(data, employeeId, date) {
    const id = String(employeeId || "");
    const wantedDate = String(date || "").slice(0, 10);
    const ownRows = [];
    const passengerRows = [];
    for (const row of data?.rows || []) {
      if (wantedDate && row.date !== wantedDate) continue;
      const driver = effectiveGpsDriver(data, row);
      if (driver.employeeId && driver.employeeId === id) {
        ownRows.push({ ...row, effectiveDriver: driver });
      }
      const passenger = (row.passengers || []).find(item => String(item.employeeId || "") === id);
      if (passenger) {
        passengerRows.push({
          rideId: row.id,
          date: row.date,
          startTime: row.startTime,
          arrivalTime: row.arrivalTime,
          departureTime: row.departureTime,
          startLocation: row.startLocation,
          stopLocation: row.stopLocation,
          distanceKm: row.distanceKm,
          travelSeconds: row.travelSeconds,
          staySeconds: row.staySeconds,
          vehicleName: row.vehicleName,
          licensePlate: row.licensePlate,
          startLat: row.startLat,
          startLng: row.startLng,
          stopLat: row.stopLat,
          stopLng: row.stopLng,
          driver,
          passenger,
        });
      }
    }
    ownRows.sort((a,b) => String(a.startTime).localeCompare(String(b.startTime)));
    passengerRows.sort((a,b) => String(a.startTime).localeCompare(String(b.startTime)));
    return { ownRows, passengerRows };
  }

  async function appendEvent(event) {
    await ensureRoot();
    const line = JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n";
    await fsp.appendFile(EVENTS, line, "utf8");
  }

  function viennaParts(d = new Date()) {
    const parts = new Intl.DateTimeFormat("de-AT", {
      timeZone: "Europe/Vienna",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(d);
    return Object.fromEntries(parts.map((part) => [part.type, part.value]));
  }

  function localDateISO(d = new Date()) {
    const p = viennaParts(d);
    return `${p.year}-${p.month}-${p.day}`;
  }

  function localTimeHM(d = new Date()) {
    const p = viennaParts(d);
    return `${p.hour}:${p.minute}`;
  }

  function minutesFromHM(value) {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
  }

  async function officialStartForEmployee(employeeId, actualTime, jobId = "", date = localDateISO()) {
    const rules = await readJson(EMPLOYEE_WORK_RULES, {});
    if (rules?.[String(employeeId)]?.activityMode === "unproductive" || isOfficeJobId(jobId)) return minutesFromHM(actualTime) !== null && minutesFromHM(actualTime) < 420 ? "07:00" : actualTime;
    const rows = await readJson(TIME_EVENTS, []);
    return normalizeTimeEvents([...rows,{employeeId,date,jobId,type:"start",at:actualTime}],rules).at(-1).at;
  }

  async function appendTimeEvent(event) {
    const rows = await readJson(TIME_EVENTS, []);
    const normalizedEvent = { ...event };
    if (normalizedEvent.type === "start") {
      const actualAt = normalizedEvent.actualAt || normalizedEvent.at;
      const bookedAt = await officialStartForEmployee(normalizedEvent.employeeId, normalizedEvent.at, normalizedEvent.jobId, normalizedEvent.date);
      normalizedEvent.at = bookedAt;
      normalizedEvent.actualAt = actualAt;
      normalizedEvent.adjusted = bookedAt !== actualAt;
    }
    const up = upFromJobId(normalizedEvent.jobId);
    if (up && ["start", "weiter"].includes(normalizedEvent.type)) {
      normalizedEvent.type = "up";
      normalizedEvent.reason = up.reason;
      normalizedEvent.upCode = up.upCode;
    }
    rows.push(normalizedEvent);
    // Genug Historie fÃ¼r BÃ¼roprÃ¼fung behalten, Datei aber begrenzen.
    await writeJson(TIME_EVENTS, rows.slice(-20000));
  }

  function normalizeText(text) {
    return String(text || "")
      .trim()
      .toLowerCase()
      .replace(/[.!?,;:]+/g, "")
      .replace(/\s+/g, " ");
  }

  function detectIntent(text) {
    const t = normalizeText(text);
    if (/^(start|beginn|los|arbeitsbeginn|geht los|auf gehts)$/.test(t)) return "start";
    if (/^(pause|kaffee|kaffeepause|kurze pause)$/.test(t)) return "pause";
    if (/^(mittag|essen|mittagspause|mahlzeit)$/.test(t)) return "lunch";
    if (/^(weiter|wieder da|geht weiter|pause fertig|los gehts)$/.test(t)) return "resume";
    if (/^(fertig|ende|stopp|stop|feierabend|schluss|wir sind fertig|bin fertig)$/.test(t)) return "finish";
    if (/^(ja|jup|passt|ok|okay|genau|ðŸ‘)$/.test(t)) return "yes";
    if (/^(nein|passt nicht|falsch|ðŸ‘Ž)$/.test(t)) return "no";
    if (/^(status|wo bin ich|was steht an|heute)$/.test(t)) return "status";
    if (/^(andere baustelle|baustelle wechseln|wechseln)$/.test(t)) return "switch_site";
    if (/^(erledigt|aufgabe erledigt)$/.test(t)) return "task_done";
    if (/^(anrufen|anruf|rufen)$/.test(t)) return "task_call";
    return "message";
  }

  function assignmentKey(a) {
    return `${a.date}|${a.employeeId}|${a.from || ""}|${a.jobId || ""}`;
  }

  function sortedAssignments(items) {
    return [...items].sort((a, b) =>
      String(a.date).localeCompare(String(b.date)) ||
      String(a.from || "").localeCompare(String(b.from || ""))
    );
  }

  function assignmentsFor(items, employeeId, date) {
    return sortedAssignments(items.filter(a =>
      String(a.employeeId) === String(employeeId) &&
      String(a.date) === String(date)
    ));
  }

  function activeAssignment(dayAssignments, state) {
    if (state?.activeAssignmentKey) {
      const found = dayAssignments.find(a => assignmentKey(a) === state.activeAssignmentKey);
      if (found) return found;
    }
    return dayAssignments[0] || null;
  }

  function nextAssignment(dayAssignments, current) {
    if (!current) return dayAssignments[0] || null;
    const idx = dayAssignments.findIndex(a => assignmentKey(a) === assignmentKey(current));
    return idx >= 0 ? dayAssignments[idx + 1] || null : null;
  }

  function assignmentLabel(a) {
    if (!a) return "keine Baustelle";
    return `${a.jobName || ("#" + a.jobId)}${a.city ? ", " + a.city : ""}`;
  }

  function uniqueSites(assignments) {
    const map = new Map();
    for (const assignment of assignments) {
      const jobId = String(assignment?.jobId || "").trim();
      const jobName = String(assignment?.jobName || "").trim();
      if (!jobId && !jobName) continue;
      const key = jobId || normalizeText(jobName);
      if (!map.has(key)) map.set(key, {
        jobId, jobName, city: assignment?.city || "", address: assignment?.address || "",
      });
    }
    return [...map.values()];
  }

  function findSiteCandidates(assignments, query, preferredAssignments = []) {
    const q = normalizeText(query);
    const preferredKeys = new Set(preferredAssignments.map((assignment) => String(assignment.jobId || normalizeText(assignment.jobName))));
    return uniqueSites(assignments)
      .map((site) => {
        const id = normalizeText(site.jobId);
        const name = normalizeText(site.jobName);
        let score = preferredKeys.has(String(site.jobId || name)) ? 100 : 0;
        if (!q) score += 1;
        if (id === q || name === q) score += 1000;
        else if (id.startsWith(q) || name.startsWith(q)) score += 500;
        else if (id.includes(q) || name.includes(q)) score += 200;
        return { ...site, score };
      })
      .filter((site) => !q || site.score > 0)
      .sort((a, b) => b.score - a.score || String(a.jobName).localeCompare(String(b.jobName), "de"));
  }

  function formatDaySummary(timeEvents, employeeId, date, state) {
    const segments = buildEditableSegments(timeEvents, employeeId, date, state);
    if (!segments.length) return "Keine Zeitabschnitte vorhanden.";
    return segments.map((segment) => {
      const label = segment.type === "lunch" ? "Mittag" : segment.type === "pause" ? "Pause" : (segment.jobName || segment.jobId || "Arbeit");
      return `${segment.from}â€“${segment.to || "offen"} ${label}`;
    }).join("\n");
  }

  function stateLabel(state) {
    const map = {
      idle: "noch nicht gestartet",
      working: "arbeitet",
      pause: "Pause",
      lunch: "Mittagspause",
      finished_site: "Baustelle fertig",
      finished_day: "Feierabend",
    };
    return map[state?.mode] || map.idle;
  }

  async function getBootstrap() {
    const [assignments, states, tasks, timeEvents, projectTimeArchive, employees, latestGps] = await Promise.all([
      readJson(ASSIGNMENTS, []),
      readJson(STATES, {}),
      readJson(TASKS, []),
      readJson(TIME_EVENTS, []),
      readJson(PROJECT_TIME_ARCHIVE, []),
      typeof readEmployees === "function" ? readEmployees() : [],
      readGpsImport("latest"),
    ]);
    // Status fÃ¼r die OberflÃ¤che immer aus den HEUTIGEN Zeitereignissen ableiten.
    // states.json ist mitarbeiterbezogen und kann noch den Status vom Vortag enthalten.
    // Ein nachgeholter Tagesabschluss darf deshalb niemals "Feierabend" fÃ¼r heute vortÃ¤uschen.
    const today = localDateISO();
    const visibleStates = { ...states };
    const byEmployee = new Map();
    for (const event of Array.isArray(timeEvents) ? timeEvents : []) {
      if (String(event?.date || "") !== today) continue;
      if (String(event?.source || "") === "employee_finished_job_afterentry") continue;
      const type = String(event?.type || "").toLowerCase();
      if (!["start","weiter","up","pause","mittag","ende","fertig","stop","stopp"].includes(type)) continue;
      const id = String(event?.employeeId || "");
      if (!id) continue;
      const rows = byEmployee.get(id) || [];
      rows.push(event);
      byEmployee.set(id, rows);
    }
    const modeForType = (type) => {
      type = String(type || "").toLowerCase();
      if (["start","weiter","up"].includes(type)) return "working";
      if (type === "pause") return "pause";
      if (type === "mittag") return "lunch";
      if (["ende","fertig","stop","stopp"].includes(type)) return "finished_day";
      return "idle";
    };
    for (const employee of employees || []) {
      const id = String(employee?.id || employee?.employeeId || "");
      if (!id) continue;
      const rows = (byEmployee.get(id) || []).sort((a,b) =>
        String(a.createdAt || "").localeCompare(String(b.createdAt || "")) ||
        String(a.at || "").localeCompare(String(b.at || ""))
      );
      const base = visibleStates[id] || { employeeId:id, employeeName:employee?.nickname || employee?.name || id, timeline:[] };
      visibleStates[id] = { ...base, mode: rows.length ? modeForType(rows[rows.length-1].type) : "idle" };
    }
    // KRISTOOL braucht fÃ¼r DiÃ¤ten/Entsendung die echte Baustellenadresse.
    // Die Planung enthÃ¤lt sie nicht immer. Deshalb nur fÃ¼r die Ausgabe des Bootstrap
    // mit dem Baustellenstamm anreichern â€“ assignments.json selbst bleibt unverÃ¤ndert.
    // Resolve each job once per bootstrap, with bounded parallel reads.
    const enrichedAssignments = await require("./assignment-addresses")
      .enrichAssignmentAddresses(assignments, readJobMeta);

    const projectTimeEvents = projectEventsForBootstrap(timeEvents, projectTimeArchive);
    return { assignments: enrichedAssignments, states: visibleStates, tasks, timeEvents, projectTimeEvents, projectTimeArchive, employees, gpsImport: gpsImportSummary(latestGps) };
  }

  async function handleMessage({ employeeId, employeeName, text, date }) {
    const today = date || localDateISO();
    const [assignments, states, tasks, timeEvents] = await Promise.all([
      readJson(ASSIGNMENTS, []),
      readJson(STATES, {}),
      readJson(TASKS, []),
      readJson(TIME_EVENTS, []),
    ]);

    const dayAssignments = assignmentsFor(assignments, employeeId, today);
    const previous = states[employeeId] || {
      employeeId,
      employeeName: employeeName || employeeId,
      mode: "idle",
      activeAssignmentKey: dayAssignments[0] ? assignmentKey(dayAssignments[0]) : null,
      pending: null,
      timeline: [],
    };
    const state = { ...previous, employeeName: employeeName || previous.employeeName || employeeId };
    // Der gespeicherte Dialogstatus kann vom Vortag stammen, wenn nicht alle
    // Kontrollfragen beantwortet wurden. FÃ¼r "lÃ¤uft / lÃ¤uft nicht" zÃ¤hlen
    // ausschlieÃŸlich die tatsÃ¤chlichen Zeitbuchungen des angefragten Tages.
    const todaysTimeEvents = timeEvents
      .filter(row => String(row?.employeeId || "") === String(employeeId) && String(row?.date || "") === String(today))
      .sort((a,b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.at || "").localeCompare(String(b.at || "")));
    const lastTimeEvent = [...todaysTimeEvents].reverse().find(row =>
      ["start","weiter","up","pause","mittag","ende","fertig","stop","stopp"].includes(String(row?.type || "").toLowerCase())
    );
    const lastTimeType = String(lastTimeEvent?.type || "").toLowerCase();
    state.mode = ["start","weiter","up"].includes(lastTimeType) ? "working"
      : lastTimeType === "pause" ? "pause"
      : lastTimeType === "mittag" ? "lunch"
      : ["ende","fertig","stop","stopp"].includes(lastTimeType) ? "finished_day"
      : "idle";
    const pendingDate = state.pending?.createdAt ? localDateISO(new Date(state.pending.createdAt)) : "";
    if (!lastTimeEvent && pendingDate && pendingDate !== today) {
      state.pending = null;
      state.dayReview = null;
    }
    let current = activeAssignment(dayAssignments, state);
    if (
  state.activeJobOverride?.date === today &&
  (state.activeJobOverride?.jobId || state.activeJobOverride?.jobName)
) {
  current = state.activeJobOverride;
} else if (state.activeJobOverride) {
  delete state.activeJobOverride;
}
    // Ein bereits gebuchter Arbeitsbeginn ist stÃ¤rker als die Planung. Besonders
    // bei einem Start vor 07:00 darf der auf 07:00 gerundete Zeitstempel niemals
    // wieder die Planbaustelle aktivieren oder einen zweiten Startblock erzeugen.
    const bookedSiteEvent=[...timeEvents].reverse().find(row=>
      String(row.employeeId)===String(employeeId) && String(row.date)===String(today) &&
      ["start","weiter","up"].includes(String(row.type||"").toLowerCase()) &&
      (row.jobId||row.jobName)
    );
    if(["working","pause","lunch"].includes(state.mode)&&bookedSiteEvent){
      current={jobId:String(bookedSiteEvent.jobId||""),jobName:String(bookedSiteEvent.jobName||bookedSiteEvent.jobId||""),city:""};
      state.activeAssignmentKey=null;
      state.activeJobOverride={date:today,jobId:current.jobId,jobName:current.jobName,city:""};
    }
    const rawText = String(text || "").trim();

if (rawText.startsWith("task_call:")) {
  state.taskId = rawText.slice("task_call:".length);
}

if (rawText.startsWith("task_done:")) {
  state.taskId = rawText.slice("task_done:".length);
}

const intent = rawText.startsWith("task_call:")
  ? "task_call"
  : rawText.startsWith("task_done:")
    ? "task_done"
    : detectIntent(rawText);
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const actualTime = localTimeHM(nowDate);

    const saveState = async () => {
      states[employeeId] = state;
      await writeJson(STATES, states);
    };
    const hasDayEnd = () => timeEvents.some((row) =>
      String(row.employeeId) === String(employeeId) &&
      String(row.date) === String(today) &&
      ["ende", "fertig", "stop", "stopp"].includes(String(row.type || "").toLowerCase())
    );
    const ensureDayEnd = async (at = actualTime) => {
      if (hasDayEnd()) return false;
      const endEvent = {
        employeeId,
        employeeName: state.employeeName,
        date: today,
        type: "ende",
        at,
        jobId: current?.jobId || state.activeJobOverride?.jobId || null,
        jobName: current?.jobName || state.activeJobOverride?.jobName || "",
        createdAt: now,
      };
      await appendTimeEvent(endEvent);
      timeEvents.push(endEvent);
      return true;
    };
    const addTimeline = (type, detail, assignment = current) => {
      state.timeline = Array.isArray(state.timeline) ? state.timeline : [];
      state.timeline.push({
        at: now,
        time: actualTime,
        type,
        detail,
        assignmentKey: assignment ? assignmentKey(assignment) : null,
        jobId: assignment?.jobId || null,
        jobName: assignment?.jobName || "",
      });
      state.timeline = state.timeline.slice(-200);
    };

    const automaticPrompt = state.automaticWorktimePrompt;
    if (
      intent === "no" &&
      automaticPrompt?.date === today &&
      ["lunch", "finish"].includes(automaticPrompt.phase)
    ) {
      const expectedType = automaticPrompt.phase === "lunch" ? "mittag" : "ende";
      const automaticStillActive =
        String(lastTimeEvent?.type || "").toLowerCase() === expectedType &&
        lastTimeEvent?.source === "automatic_worktime" &&
        String(lastTimeEvent?.at || "") === String(automaticPrompt.eventAt || "");
      delete state.automaticWorktimePrompt;
      if (!automaticStillActive) {
        await saveState();
        return {
          reply: "Die automatische Buchung wurde bereits geÃ¤ndert. Bitte die nÃ¤chste Zeitaktion selbst stempeln.",
          buttons: [],
          state,
        };
      }
      const correctionAt = String(automaticPrompt.eventAt || actualTime);
      state.mode = "working";
      state.pending = null;
      addTimeline(
        automaticPrompt.phase === "lunch" ? "automatic_lunch_declined" : "automatic_finish_declined",
        automaticPrompt.phase === "lunch" ? "Automatisches Mittag abgelehnt" : "Automatischen Feierabend abgelehnt",
        current
      );
      const automaticIndex = timeEvents.indexOf(lastTimeEvent);
      if (automaticIndex >= 0) timeEvents.splice(automaticIndex, 1);
      await writeJson(TIME_EVENTS, timeEvents.slice(-20000));
      await appendEvent({
        type: automaticPrompt.phase === "lunch" ? "automatic_lunch_declined" : "automatic_finish_declined",
        employeeId,
        employeeName: state.employeeName,
        date: today,
        jobId: lastTimeEvent?.jobId || current?.jobId || null,
        time: correctionAt,
        source: "employee",
      });
      await saveState();
      return {
        reply: automaticPrompt.phase === "lunch"
          ? "Okay, Mittag um 12:00 wurde aufgehoben. Bitte nicht vergessen, deine Mittagspause spÃ¤ter selbst zu stempeln."
          : "Okay, Feierabend um 17:00 wurde aufgehoben. Bitte spÃ¤ter selbst â€žEndeâ€œ stempeln.",
        buttons: [],
        state,
      };
    }

    // Pending questions have priority.
    if (state.pending?.type === "confirm_assignment") {
      if (intent === "yes") {
        state.pending = null;
        await saveState();
        return {
          reply: `Perfekt. Sag einfach â€žStartâ€œ, wenn ihr bei ${assignmentLabel(current)} beginnt.`,
          buttons: ["Start", "Navigation"],
          state,
        };
      }
      if (intent === "no") {
        state.pending = { type: "ask_actual_assignment", createdAt: now };
        await saveState();
        return {
          reply: "Okay. Wo wurdest du stattdessen eingeteilt?",
          buttons: [],
          state,
        };
      }
    }

    if (state.pending?.type === "ask_actual_assignment" && intent === "message") {
      const query = String(text).trim();
      const candidates = findSiteCandidates(assignments, query, dayAssignments);
      if (!candidates.length) {
        return {
          reply: `Ich finde keine Baustelle zu â€ž${query}â€œ. Bitte Name oder Nummer anders schreiben.`,
          buttons: [],
          state,
        };
      }
      if (candidates.length === 1 || candidates[0].score >= 1000) {
        const selected = candidates[0];
        const wasWorking = ["working", "pause", "lunch"].includes(state.mode) || state.pending?.forSwitch;
        state.activeAssignmentKey = null;
        state.activeJobOverride = {
  date: today,
  jobId: selected.jobId,
  jobName: selected.jobName,
  city: selected.city || ""
};
        state.mode = wasWorking ? "working" : state.mode;
        state.pending = null;
        addTimeline(wasWorking ? "site_switch" : "assignment_deviation", `${wasWorking ? "Baustellenwechsel" : "Abweichende Einteilung"} zu ${assignmentLabel(selected)}`, selected);
        await saveState();
        if (wasWorking) {
          await appendTimeEvent({ employeeId, employeeName: state.employeeName, date: today, type: "weiter", at: actualTime, jobId: selected.jobId, jobName: selected.jobName || "", createdAt: now });
          await appendEvent({ type: "site_switch", employeeId, employeeName: state.employeeName, date: today, jobId: selected.jobId, detail: assignmentLabel(selected), time: actualTime });
          return { reply: `âœ… Baustelle gewechselt.\nArbeitszeit lÃ¤uft weiter auf ${assignmentLabel(selected)}.`, buttons: [], state };
        }
        return { reply: `âœ… Baustelle ausgewÃ¤hlt: ${assignmentLabel(selected)}.\nSag â€žStartâ€œ, wenn die Arbeit beginnt.`, buttons: ["Start"], state };
      }
      state.pending = { type: "choose_site_search", choices: candidates.slice(0, 6), forSwitch: Boolean(state.pending?.forSwitch), createdAt: now };
      await saveState();
      return {
        reply: `Welche Baustelle meinst du?\n${candidates.slice(0, 6).map((site, index) => `${index + 1}. ${assignmentLabel(site)}`).join("\n")}`,
        buttons: candidates.slice(0, 3).map((_, index) => String(index + 1)),
        state,
      };
    }

    if (state.pending?.type === "choose_site_search") {
      const number = Number(normalizeText(text));
      const choices = Array.isArray(state.pending.choices) ? state.pending.choices : [];
      const selected = Number.isInteger(number) && number > 0 ? choices[number - 1] : choices.find((site) => normalizeText(site.jobName).includes(normalizeText(text)) || normalizeText(site.jobId) === normalizeText(text));
      if (!selected) return { reply: "Bitte Nummer oder Baustellenname auswÃ¤hlen.", buttons: choices.slice(0, 3).map((_, index) => String(index + 1)), state };
      const wasWorking = Boolean(state.pending.forSwitch) || ["working", "pause", "lunch"].includes(state.mode);
      state.activeAssignmentKey = null;
      state.activeJobOverride = {
  date: today,
  jobId: selected.jobId,
  jobName: selected.jobName,
  city: selected.city || ""
};
      state.mode = wasWorking ? "working" : state.mode;
      state.pending = null;
      addTimeline(wasWorking ? "site_switch" : "assignment_deviation", `${wasWorking ? "Baustellenwechsel" : "Abweichende Einteilung"} zu ${assignmentLabel(selected)}`, selected);
      await saveState();
      if (wasWorking) {
        await appendTimeEvent({ employeeId, employeeName: state.employeeName, date: today, type: "weiter", at: actualTime, jobId: selected.jobId, jobName: selected.jobName || "", createdAt: now });
        return { reply: `âœ… Baustelle gewechselt.\nArbeitszeit lÃ¤uft weiter auf ${assignmentLabel(selected)}.`, buttons: [], state };
      }
      return { reply: `âœ… Baustelle ausgewÃ¤hlt: ${assignmentLabel(selected)}.`, buttons: ["Start"], state };
    }

    if (state.pending?.type === "finish_choice") {
      if (intent === "yes" && state.pending.nextAssignmentKey) {
        const next = dayAssignments.find(a => assignmentKey(a) === state.pending.nextAssignmentKey);
        if (next) {
          state.activeAssignmentKey = assignmentKey(next);
          state.mode = "idle";
          state.pending = null;
          addTimeline("site_switch", `Wechsel zu ${assignmentLabel(next)}`, next);
          await saveState();
          await appendEvent({
            type: "site_switch",
            employeeId,
            employeeName: state.employeeName,
            date: today,
            jobId: next.jobId,
            detail: assignmentLabel(next),
          });
          return {
            reply: `Passt. NÃ¤chste Baustelle: ${assignmentLabel(next)}${next.from ? ` ab ${next.from}` : ""}. Sag â€žStartâ€œ, wenn du dort beginnst.`,
            buttons: ["Navigation", "Start"],
            state,
          };
        }
      }
      if (intent === "finish" || /feierabend/.test(normalizeText(text)) || intent === "no") {
        state.mode = "finished_day";
        state.pending = null;
        addTimeline("day_finished", "Feierabend", current);
        await saveState();
        await appendTimeEvent({
          employeeId,
          employeeName: state.employeeName,
          date: today,
          type: "ende",
          at: actualTime,
          jobId: current?.jobId || null,
          jobName: current?.jobName || "",
          createdAt: now,
        });
        await appendEvent({
          type: "day_finished",
          employeeId,
          employeeName: state.employeeName,
          date: today,
          jobId: current?.jobId || null,
          time: actualTime,
        });
        return {
          reply: "Feierabend ist gespeichert. Danke und schÃ¶nen Abend! ðŸ‘‹",
          buttons: [],
          state,
        };
      }
    }

    if (intent === "switch_site") {
      const alternatives = dayAssignments.filter((assignment) => !current || assignmentKey(assignment) !== assignmentKey(current));
      if (!alternatives.length) {
        state.pending = { type: "ask_actual_assignment", forSwitch: true, createdAt: now };
        await saveState();
        return { reply: "Welche Baustelle ist richtig? Schreib bitte Name oder Nummer.", buttons: [], state };
      }
      state.pending = { type: "choose_switch_assignment", choices: alternatives.map((assignment) => assignmentKey(assignment)), createdAt: now };
      await saveState();
      return {
        reply: `Welche Baustelle?\n${alternatives.map((assignment, index) => `${index + 1}. ${assignmentLabel(assignment)}`).join("\n")}\nOder schreibe Name bzw. Nummer.`,
       buttons: [
       ...alternatives.slice(0, 2).map((assignment, index) => ({
       id: String(index + 1),
       title: assignmentLabel(assignment).slice(0, 20)
       })),
       {
       id: "other_site",
       title: "Andere Baustelle"
       }
    ],
    state,
    };
    }

    if (state.pending?.type === "choose_switch_assignment") {
      const normalized = normalizeText(text);
      if (text === "other_site") {
  state.pending = {
    type: "ask_actual_assignment",
    forSwitch: true,
    createdAt: now
  };

  await saveState();

  return {
    reply: "Schreib bitte Name oder Nummer der anderen Baustelle.",
    buttons: [],
    state
  };
}
      const alternatives = dayAssignments.filter((assignment) => state.pending.choices?.includes(assignmentKey(assignment)));
      const number = Number(normalized);
      const selected = Number.isInteger(number) && number > 0 && number <= alternatives.length
        ? alternatives[number - 1]
        : alternatives.find((assignment) => normalizeText(assignment.jobName).includes(normalized) || normalizeText(assignment.jobId) === normalized);
      if (selected) {
        state.activeAssignmentKey = assignmentKey(selected);
        delete state.activeJobOverride;
        state.mode = "working";
        state.pending = null;
        addTimeline("site_switch", `Baustellenwechsel zu ${assignmentLabel(selected)}`, selected);
        await saveState();
        await appendTimeEvent({ employeeId, employeeName: state.employeeName, date: today, type: "weiter", at: actualTime, jobId: selected.jobId, jobName: selected.jobName || "", createdAt: now });
        return { reply: `âœ… Baustelle gewechselt.\nArbeitszeit lÃ¤uft weiter auf ${assignmentLabel(selected)}.`, buttons: [], state };
      }
      state.pending = { type: "ask_actual_assignment", forSwitch: true, createdAt: now };
      await saveState();
      return { reply: "Schreib bitte Name oder Nummer der Baustelle.", buttons: [], state };
    }

    if (intent === "status") {
      if (!dayAssignments.length) {
        state.pending = { type: "ask_actual_assignment", createdAt: now };
        await saveState();
        return {
          reply: "FÃ¼r heute finde ich noch keine Einteilung. Wo wurdest du eingeteilt?",
          buttons: [],
          state,
        };
      }
      return {
        reply: `Heute: ${dayAssignments.map(a => `${a.from || "ganztÃ¤gig"}${a.to ? "â€“" + a.to : ""} ${assignmentLabel(a)}`).join(" Â· ")}. Aktueller Status: ${stateLabel(state)}.`,
        buttons: state.mode === "working" ? ["Andere Baustelle"] : ["Start"],
        state,
      };
    }

    if (intent === "start") {
      if (state.mode === "working") {
        state.pending = null;
        await saveState();
        return {
          reply:`Deine Arbeitszeit lÃ¤uft bereits auf ${assignmentLabel(current)}. Es wurde kein zweiter Start und kein Baustellenwechsel gespeichert.`,
          buttons:["Andere Baustelle"],
          state,
        };
      }
      if (!current) {
        state.pending = { type: "ask_actual_assignment", createdAt: now };
        await saveState();
        return {
          reply: "Ich finde fÃ¼r heute noch keine Baustelle. Wo wurdest du eingeteilt?",
          buttons: [],
          state,
        };
      }
      const bookedTime = await officialStartForEmployee(employeeId, actualTime, current?.jobId, today);
      state.mode = "working";
      state.pending = null;
      state.activeAssignmentKey = assignmentKey(current);
      state.lastStartActual = actualTime;
      state.lastStartBooked = bookedTime;
      addTimeline("work_started", `Arbeitsbeginn ${bookedTime}${bookedTime !== actualTime ? ` (gestempelt ${actualTime})` : ""}`, current);
      await saveState();
      if (!upFromJobId(current.jobId) && typeof markJobRunning === "function") await markJobRunning(current.jobId, "time_booking").catch(() => false);
      await appendTimeEvent({
        employeeId,
        employeeName: state.employeeName,
        date: today,
        type: "start",
        at: bookedTime,
        actualAt: actualTime,
        adjusted: bookedTime !== actualTime,
        jobId: current.jobId,
        jobName: current.jobName || "",
        createdAt: now,
      });
      await appendEvent({
        type: "work_started",
        employeeId,
        employeeName: state.employeeName,
        date: today,
        jobId: current.jobId,
        actualTime,
        bookedTime,
        adjusted: bookedTime !== actualTime,
      });
      return {
        reply: bookedTime !== actualTime
          ? `Arbeitsbeginn bei ${assignmentLabel(current)} ist gespeichert. GemÃ¤ÃŸ Betriebsregel wurde ${actualTime} auf 07:00 Uhr gesetzt. Gute Arbeit!`
          : `Arbeitsbeginn bei ${assignmentLabel(current)} ist um ${bookedTime} gespeichert. Gute Arbeit!`,
        buttons: ["Andere Baustelle"],
        state,
      };
    }

    if (intent === "pause" || intent === "lunch") {
      if (state.mode !== "working") {
        return {
          reply: "Deine Arbeitszeit lÃ¤uft gerade nicht. Soll ich zuerst den Arbeitsbeginn speichern?",
          buttons: ["Start"],
          state,
        };
      }
      state.mode = intent === "lunch" ? "lunch" : "pause";
      addTimeline(intent === "lunch" ? "lunch_started" : "pause_started", intent === "lunch" ? "Mittagspause" : "Pause", current);
      await saveState();
      await appendTimeEvent({
        employeeId,
        employeeName: state.employeeName,
        date: today,
        type: intent === "lunch" ? "mittag" : "pause",
        at: actualTime,
        jobId: current?.jobId || null,
        jobName: current?.jobName || "",
        createdAt: now,
      });
      return {
        reply: intent === "lunch" ? "Mittagspause begonnen. Mahlzeit! ðŸ½ï¸" : "Pause begonnen. â˜•",
        buttons: ["Weiter"],
        state,
      };
    }

    if (intent === "resume") {
      if (!["pause", "lunch"].includes(state.mode)) {
        return {
          reply: "Bei mir ist gerade keine Pause offen. Deine Arbeitszeit lÃ¤uft weiter.",
          buttons: ["Andere Baustelle"],
          state,
        };
      }
      state.mode = "working";
      addTimeline("work_resumed", "Arbeit fortgesetzt", current);
      await saveState();
      await appendTimeEvent({
        employeeId,
        employeeName: state.employeeName,
        date: today,
        type: "weiter",
        at: actualTime,
        jobId: current?.jobId || null,
        jobName: current?.jobName || "",
        createdAt: now,
      });
      return {
        reply: "Weiter gehtâ€™s. Arbeitszeit lÃ¤uft wieder.",
        buttons: ["Andere Baustelle"],
        state,
      };
    }

    if (state.pending?.type === "day_review_summary") {
      if (intent === "no") {
        state.pending = null;
        await saveState();
        return { reply: "Bitte die Zeiten im Leitstand korrigieren und danach nochmals â€žFertigâ€œ schreiben.", buttons: [], state };
      }
      if (intent === "yes") {
        state.dayReview = { ...(state.dayReview || {}), summaryConfirmed: true };
        state.pending = { type: "day_review_photo", createdAt: now };
        await saveState();
        return { reply: "Sind alle Fotos fÃ¼r heute erfasst?", buttons: ["Ja", "Nein"], state };
      }
      return { reply: "Passt die Zusammenfassung?", buttons: ["Ja", "Nein"], state };
    }

    if (state.pending?.type === "day_review_photo") {
      if (!["yes", "no"].includes(intent)) return { reply: "Sind alle Fotos erfasst?", buttons: ["Ja", "Nein"], state };
      state.dayReview = { ...(state.dayReview || {}), photosComplete: intent === "yes" };
      state.pending = { type: "day_review_material", createdAt: now };
      await saveState();
      return { reply: "Ist das verwendete Material erfasst?", buttons: ["Ja", "Nein"], state };
    }

    if (state.pending?.type === "day_review_material") {
      if (!["yes", "no"].includes(intent)) return { reply: "Ist das Material erfasst?", buttons: ["Ja", "Nein"], state };
      state.dayReview = { ...(state.dayReview || {}), materialComplete: intent === "yes" };
      state.pending = { type: "day_review_regie", createdAt: now };
      await saveState();
      return { reply: "Ist noch ein Regiebericht nÃ¶tig?", buttons: ["Ja", "Nein"], state };
    }

    if (state.pending?.type === "day_review_regie") {
      if (!["yes", "no"].includes(intent)) return { reply: "Ist ein Regiebericht nÃ¶tig?", buttons: ["Ja", "Nein"], state };
      state.dayReview = { ...(state.dayReview || {}), regieNeeded: intent === "yes" };
      state.pending = { type: "day_review_task", createdAt: now };
      await saveState();
      return { reply: "Ist noch etwas offen, das als Aufgabe gespeichert werden soll?", buttons: ["Ja", "Nein"], state };
    }

    if (state.pending?.type === "day_review_task") {
      if (intent === "yes") {
        state.pending = { type: "day_review_task_text", createdAt: now };
        await saveState();
        return { reply: "Was ist noch offen? Schreib mir kurz die Aufgabe.", buttons: [], state };
      }
      if (intent !== "no") return { reply: "Soll ich noch eine Aufgabe speichern?", buttons: ["Ja", "Nein"], state };
      state.pending = null;
      state.mode = "finished_day";
      addTimeline("day_finished", "Tagesabschluss bestÃ¤tigt", current);
      await ensureDayEnd(state.dayReview?.finishedAt || actualTime);
      await appendEvent({ type: "day_finished", employeeId, employeeName: state.employeeName, date: today, jobId: current?.jobId || state.activeJobOverride?.jobId || null, time: actualTime, review: state.dayReview || {} });
      await saveState();
      return { reply: "âœ… Tagesabschluss gespeichert. Danke und schÃ¶nen Feierabend! ðŸ‘‹", buttons: [], state };
    }

    if (state.pending?.type === "day_review_task_text" && intent === "message") {
      const title = String(text).trim();
      tasks.push({
        id: `t_${Date.now()}`, title, assigneeId: String(employeeId), assigneeName: state.employeeName,
        jobId: current?.jobId || state.activeJobOverride?.jobId || "", jobName: current?.jobName || state.activeJobOverride?.jobName || "",
        dueDate: today, reminder: "Beim Tagesabschluss erstellt", status: "open", createdAt: now, completedAt: null, createdBy: employeeId,
      });
      await writeJson(TASKS, tasks);
      state.dayReview = { ...(state.dayReview || {}), taskCreated: title };
      state.pending = null;
      state.mode = "finished_day";
      addTimeline("day_finished", "Tagesabschluss bestÃ¤tigt", current);
      await ensureDayEnd(state.dayReview?.finishedAt || actualTime);
      await appendEvent({ type: "day_finished", employeeId, employeeName: state.employeeName, date: today, jobId: current?.jobId || state.activeJobOverride?.jobId || null, time: actualTime, review: state.dayReview || {} });
      await saveState();
      return { reply: `âœ… Aufgabe â€ž${title}â€œ gespeichert. Tagesabschluss erledigt. SchÃ¶nen Feierabend! ðŸ‘‹`, buttons: [], state };
    }

    if (intent === "finish") {
      await ensureDayEnd(actualTime);
      const summary = formatDaySummary(timeEvents, employeeId, today, state);
      state.pending = { type: "day_review_summary", createdAt: now };
      state.dayReview = { startedAt: now, finishedAt: actualTime, summary };
      await saveState();
      return {
        reply: `âœ… Ende ${actualTime} ist gespeichert.\n\nðŸ“‹ Tageszusammenfassung\n${summary}\n\nPasst das so?`,
        buttons: ["Ja", "Nein"],
        state,
      };
    }

    if (intent === "task_call") {
  const taskId = String(state?.taskId || "").trim();

  const open = taskId
    ? tasks.find(t =>
        String(t.id) === taskId &&
        String(t.assigneeId) === String(employeeId) &&
        t.status !== "done"
      )
    : tasks.find(t =>
        String(t.assigneeId) === String(employeeId) &&
        t.status !== "done"
      );

  if (!open) {
    return {
      reply: "Ich finde diese offene Aufgabe nicht mehr.",
      buttons: [],
      state
    };
  }

  const phone = String(open.contactPhone || "").trim();

  if (!phone) {
    return {
      reply: `Bei â€ž${open.title}â€œ ist keine RÃ¼ckrufnummer hinterlegt.`,
      buttons: [
  { id: `task_done:${open.id}`, title: "Erledigt" }
],
      state
    };
  }

  return {
    reply: `ðŸ“ž ${open.contactName ? open.contactName + ": " : ""}${phone}`,
    buttons: [
  { id: `task_done:${open.id}`, title: "Erledigt" }
],
    state
  };
}

    if (intent === "task_done") {
      const taskId = String(state?.taskId || "").trim();

const open = taskId
  ? tasks.find(t =>
      String(t.id) === taskId &&
      String(t.assigneeId) === String(employeeId) &&
      t.status !== "done"
    )
  : tasks.find(t =>
      String(t.assigneeId) === String(employeeId) &&
      t.status !== "done"
    );
      if (!open) {
        return { reply: "Ich finde gerade keine offene Aufgabe fÃ¼r dich.", buttons: [], state };
      }
      if (String(open.id).startsWith("krisdrive-day-")) return { reply: "Bitte die Fahrten in KRISDRIVE prÃ¼fen und den Tag dort freigeben: https://protokoll.krista.at/public/krisdrive.html?reviewDay=" + String(open.id).slice("krisdrive-day-".length), buttons: [], state };
      open.status = "done";
      open.completedAt = now;
      await writeJson(TASKS, tasks);
      await appendEvent({
        type: "task_completed",
        employeeId,
        employeeName: state.employeeName,
        taskId: open.id,
        detail: open.title,
      });
      return {
        reply: `Danke. â€ž${open.title}â€œ ist als erledigt markiert.`,
        buttons: [],
        state,
      };
    }

    // If this is the first contact of the day, confirm plan.
    if (state.mode === "idle" && current && !state.pending) {
      state.pending = { type: "confirm_assignment", createdAt: now };
      await saveState();
      return {
        reply: `Hallo ${state.employeeName}. Du bist heute bei ${assignmentLabel(current)}${current.from ? ` von ${current.from}${current.to ? " bis " + current.to : ""}` : ""} eingeteilt. Passt das?`,
        buttons: ["Ja", "Nein", "Navigation"],
        state,
      };
    }

    addTimeline("message", String(text), current);
    await saveState();
    await appendEvent({
      type: "employee_message",
      employeeId,
      employeeName: state.employeeName,
      date: today,
      jobId: current?.jobId || null,
      detail: String(text),
    });
    return {
      reply: "Danke, ich habe deine Nachricht gespeichert.",
      buttons: state.mode === "working" ? ["Andere Baustelle"] : ["Status", "Start"],
      state,
    };
  }

  const storyPoolDir = path.join(__dirname, "story-pool");
  function serveStoryPoolFile(filename) {
    return (req, res) => {
      if (!requireAdmin(req, res)) return;
      res.sendFile(path.join(storyPoolDir, filename), {
        headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      });
    };
  }

  const { registerSupplierStoryPool } = require("./supplier-story-pool");
  registerSupplierStoryPool(app, requireAdmin, { file: path.join(dataDir || process.env.DATA_DIR || "/var/data", "_kristine", "supplier-story-items.json") });
  app.get("/kristine/story-pool/supplier-ui.js", serveStoryPoolFile("supplier-ui.js"));

  app.get("/kristine/story-pool", serveStoryPoolFile("index.html"));
  app.get("/kristine/story-pool/cozy.jpg", serveStoryPoolFile("cozy.jpg"));
  app.get("/kristine/story-pool/schauraum.jpg", serveStoryPoolFile("schauraum.jpg"));

  app.get("/kristine", (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.sendFile(path.join(publicDir, "kristine.html"));
  });

  // Dieselbe Baustellen-OberflÃ¤che und Datenlogik, jetzt unter KRISTINE.
  app.get(["/kristine/baustellen", "/kristine/baustellen/"], (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.sendFile(path.join(publicDir, "baustellen.html"), { headers: { "Cache-Control": "no-store" } });
  });

  app.get(["/kristine/sammelmappe", "/kristine/sammelmappe/"], (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.sendFile(path.join(publicDir, "sammelmappe.html"), { headers: { "Cache-Control": "no-store" } });
  });

  app.get("/kontrollzentrum", (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.sendFile(path.join(publicDir, "kontrollzentrum.html"));
  });


  function materialAlertPhones() {
    return String(process.env.WHATSAPP_ALERT_PHONES || process.env.MATERIAL_ALERT_PHONES || process.env.MATERIAL_ALERT_PHONE || "")
      .split(/[;,]/)
      .map(value => value.replace(/\D/g, ""))
      .filter(Boolean);
  }

  function materialNeedLabel(value) {
    return value === "urgent_today" ? "Heute dringend" : value === "tomorrow" ? "FÃ¼r morgen" : "Nur dokumentieren";
  }

  async function materialEmployeePhone(employeeId) {
    if (typeof readEmployees !== "function") return "";
    const employees = await readEmployees().catch(() => []);
    const employee = (employees || []).find(item =>
      String(item.id || item.employeeId || "") === String(employeeId || "")
    );
    return String(
      employee?.phone ||
      employee?.phoneNumber ||
      employee?.whatsapp ||
      employee?.mobile ||
      ""
    ).replace(/\D/g, "");
  }

  async function sendMaterialResponseToEmployee(request) {
    if (typeof sendWhatsApp !== "function") return { sent: false, reason: "whatsapp_not_configured" };
    const phone = await materialEmployeePhone(request.employeeId);
    if (!phone) return { sent: false, reason: "employee_phone_missing" };

    const statusLabel = request.status === "stocked" ? "ðŸ“¦ Lagernd" : "âœ… Bestellt";
    const lines = [
      "ðŸ“¦ Materialmeldung beantwortet",
      "",
      statusLabel,
      request.materialText ? `Material: ${request.materialText}` : "",
      request.jobName ? `Baustelle: ${request.jobName}${request.jobId ? ` (#${request.jobId})` : ""}` : "",
      request.availableAt ? `VerfÃ¼gbar: ${request.availableAt}` : "",
      request.responseNote ? `Info: ${request.responseNote}` : "",
      "",
      "KRISTINE kÃ¼mmert sich."
    ].filter(Boolean);

    try {
      await sendWhatsApp({ to: phone, reply: lines.join("\n"), buttons: [] });
      return { sent: true, phoneTail: phone.slice(-5) };
    } catch (error) {
      return { sent: false, reason: String(error?.message || error) };
    }
  }

  async function sendMaterialAlert(request, mode = "urgent") {
    const phones = materialAlertPhones();
    if (!phones.length || typeof sendWhatsApp !== "function") {
      return { sent: false, reason: !phones.length ? "material_alert_phone_missing" : "whatsapp_not_configured" };
    }
    const headline = mode === "late"
      ? "âš ï¸ Material-Nachmeldung nach 15 Uhr"
      : "ðŸš¨ Material heute dringend";
    const lines = [
      headline,
      request.jobName ? `ðŸ—ï¸ ${request.jobName}${request.jobId ? ` (#${request.jobId})` : ""}` : "",
      request.employeeName ? `ðŸ‘· Von: ${request.employeeName}` : "",
      `ðŸ“¦ ${request.materialText}`,
      request.note ? `â„¹ï¸ ${request.note}` : "",
    ].filter(Boolean);
    const results = [];
    for (const phone of phones) {
      try {
        await sendWhatsApp({ to: phone, reply: lines.join("\n"), buttons: [] });
        results.push({ phoneTail: phone.slice(-5), sent: true });
      } catch (error) {
        results.push({ phoneTail: phone.slice(-5), sent: false, reason: String(error?.message || error) });
      }
    }
    return { sent: results.some(row => row.sent), results };
  }

  async function sendMaterialSummary(date = localDateISO()) {
    const requests = await readJson(MATERIAL_REQUESTS, []);
    const rows = requests.filter(row =>
      row.status === "open" &&
      row.need === "tomorrow" &&
      String(row.createdDate || "") === String(date) &&
      !row.summaryNotifiedAt
    );
    if (!rows.length) return { sent: false, reason: "nothing_open" };

    const phones = materialAlertPhones();
    if (!phones.length || typeof sendWhatsApp !== "function") {
      return { sent: false, reason: "notification_not_configured" };
    }

    const grouped = new Map();
    for (const row of rows) {
      const key = row.jobId || row.jobName || "Ohne Baustelle";
      if (!grouped.has(key)) grouped.set(key, { title: row.jobName || row.jobId || "Ohne Baustelle", items: [] });
      grouped.get(key).items.push(row);
    }
    const lines = ["ðŸ“¦ Material fÃ¼r morgen"];
    for (const group of grouped.values()) {
      lines.push("", `ðŸ—ï¸ ${group.title}`);
      group.items.forEach(row => lines.push(`â€¢ ${row.materialText}${row.employeeName ? ` Â· ${row.employeeName}` : ""}`));
    }

    let sent = false;
    for (const phone of phones) {
      try {
        await sendWhatsApp({ to: phone, reply: lines.join("\n"), buttons: [] });
        sent = true;
      } catch (error) {
        console.error("Material-Sammelmeldung fehlgeschlagen:", error);
      }
    }
    if (sent) {
      const now = new Date().toISOString();
      const ids = new Set(rows.map(row => row.id));
      requests.forEach(row => { if (ids.has(row.id)) row.summaryNotifiedAt = now; });
      await writeJson(MATERIAL_REQUESTS, requests);
    }
    return { sent, count: rows.length };
  }

  app.get("/kristine/api/material-requests", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = await readJson(MATERIAL_REQUESTS, []);
      res.json({ ok: true, requests: rows });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.post("/kristine/api/material-requests", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const materialText = String(req.body?.materialText || "").trim().slice(0, 600);
      if (!materialText) return res.status(400).json({ ok: false, error: "Material fehlt." });

      const need = ["urgent_today", "tomorrow", "document"].includes(String(req.body?.need))
        ? String(req.body.need)
        : "document";
      const requestType = ["consumption", "missing", "new_material"].includes(String(req.body?.requestType))
        ? String(req.body.requestType)
        : "missing";
      const now = new Date();
      const createdDate = localDateISO(now);
      const createdMinutes = Number(viennaParts(now).hour) * 60 + Number(viennaParts(now).minute);

      const row = {
        id: `mat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        employeeId: String(req.body?.employeeId || "").slice(0, 100),
        employeeName: String(req.body?.employeeName || "").trim().slice(0, 140),
        jobId: String(req.body?.jobId || "").slice(0, 80),
        jobName: String(req.body?.jobName || "").trim().slice(0, 180),
        materialText,
        note: String(req.body?.note || "").trim().slice(0, 500),
        requestType,
        need,
        needLabel: materialNeedLabel(need),
        status: "open",
        newMaterial: requestType === "new_material",
        createdAt: now.toISOString(),
        createdDate,
        summaryNotifiedAt: null,
        directNotifiedAt: null,
      };

      const rows = await readJson(MATERIAL_REQUESTS, []);
      rows.push(row);
      await writeJson(MATERIAL_REQUESTS, rows.slice(-5000));
      await appendEvent({
        type: "material_request_created",
        employeeId: row.employeeId,
        employeeName: row.employeeName,
        jobId: row.jobId,
        detail: `${row.needLabel}: ${row.materialText}`,
      });

      let notification = { sent: false, reason: "not_required" };
      if (need === "urgent_today") {
        notification = await sendMaterialAlert(row, "urgent");
      } else if (need === "tomorrow" && createdMinutes >= 15 * 60) {
        notification = await sendMaterialAlert(row, "late");
      }
      if (notification.sent) {
        row.directNotifiedAt = new Date().toISOString();
        const latest = await readJson(MATERIAL_REQUESTS, []);
        const found = latest.find(item => item.id === row.id);
        if (found) found.directNotifiedAt = row.directNotifiedAt;
        await writeJson(MATERIAL_REQUESTS, latest);
      }

      res.json({ ok: true, request: row, notification });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.patch("/kristine/api/material-requests/:id", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = await readJson(MATERIAL_REQUESTS, []);
      const row = rows.find(item => String(item.id) === String(req.params.id));
      if (!row) return res.status(404).json({ ok: false, error: "Materialaufgabe nicht gefunden." });

      const status = String(req.body?.status || "");
      if (!["open", "stocked", "ordered", "completed"].includes(status)) {
        return res.status(400).json({ ok: false, error: "UngÃ¼ltiger Status." });
      }

      const previousStatus = row.status;
      row.status = status;
      row.availableAt = String(req.body?.availableAt || "").trim().slice(0, 120);
      row.responseNote = String(req.body?.responseNote || "").trim().slice(0, 500);
      row.respondedBy = String(req.body?.respondedBy || "").trim().slice(0, 140);
      row.updatedAt = new Date().toISOString();

      let notification = { sent: false, reason: "not_required" };
      if (["stocked", "ordered"].includes(status)) {
        row.respondedAt = new Date().toISOString();
        row.employeeReadAt = null;
        notification = await sendMaterialResponseToEmployee(row);
        row.employeeNotifiedAt = notification.sent ? new Date().toISOString() : null;
        row.employeeNotification = notification;
      }

      await writeJson(MATERIAL_REQUESTS, rows);
      await appendEvent({
        type: "material_request_updated",
        employeeId: row.employeeId,
        employeeName: row.employeeName,
        jobId: row.jobId,
        detail: `${previousStatus || "open"} â†’ ${status}: ${row.materialText}`,
      });

      res.json({ ok: true, request: row, notification });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.delete("/kristine/api/material-requests/:id", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = await readJson(MATERIAL_REQUESTS, []);
      const index = rows.findIndex(item => String(item.id) === String(req.params.id));
      if (index < 0) return res.status(404).json({ ok: false, error: "Materialaufgabe nicht gefunden." });

      const [removed] = rows.splice(index, 1);
      await writeJson(MATERIAL_REQUESTS, rows);
      await appendEvent({
        type: "material_request_deleted",
        employeeId: removed.employeeId,
        employeeName: removed.employeeName,
        jobId: removed.jobId,
        detail: removed.materialText,
      });
      res.json({ ok: true, deletedId: removed.id });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.get("/kristine/api/material-responses/:employeeId", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = await readJson(MATERIAL_REQUESTS, []);
      const employeeId = String(req.params.employeeId || "");
      const responses = rows
        .filter(row =>
          String(row.employeeId || "") === employeeId &&
          ["stocked", "ordered"].includes(String(row.status || "")) &&
          row.respondedAt &&
          !row.employeeReadAt
        )
        .sort((a, b) => String(b.respondedAt).localeCompare(String(a.respondedAt)));
      res.json({ ok: true, responses });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.post("/kristine/api/material-responses/:id/read", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = await readJson(MATERIAL_REQUESTS, []);
      const row = rows.find(item => String(item.id) === String(req.params.id));
      if (!row) return res.status(404).json({ ok: false, error: "Materialmeldung nicht gefunden." });
      row.employeeReadAt = new Date().toISOString();
      await writeJson(MATERIAL_REQUESTS, rows);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  const materialSummaryTimer = setInterval(async () => {
    try {
      const p = viennaParts();
      if (Number(p.hour) !== 15 || Number(p.minute) > 4) return;
      const state = await readJson(MATERIAL_NOTIFY_STATE, {});
      const today = localDateISO();
      if (state.lastSummaryDate === today) return;
      const result = await sendMaterialSummary(today);
      if (result.sent || result.reason === "nothing_open") {
        await writeJson(MATERIAL_NOTIFY_STATE, { ...state, lastSummaryDate: today, updatedAt: new Date().toISOString() });
      }
    } catch (error) {
      console.error("Material-15-Uhr-PrÃ¼fung fehlgeschlagen:", error);
    }
  }, 60 * 1000);
  materialSummaryTimer.unref?.();


  app.get("/kristine/api/employee-context/:employeeId/:date", async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const employeeId=String(req.params.employeeId||""),date=String(req.params.date||"");
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return res.status(400).json({ok:false,error:"Datum prÃ¼fen."});
      const [states,events,employees]=await Promise.all([readJson(STATES,{}),readJson(TIME_EVENTS,[]),typeof readEmployees==="function"?readEmployees():[]]);
      const employee=(employees||[]).find(e=>String(e.id||e.employeeId)===employeeId);
      if(!employee)return res.status(404).json({ok:false,error:"Mitarbeiter nicht gefunden."});
      const today=localDateISO();
      const own=(events||[]).filter(e=>String(e.employeeId)===employeeId);
      const todayEvents=own.filter(e=>e.date===today&&e.source!=="employee_finished_job_afterentry"&&["start","weiter","up","pause","mittag","ende","fertig","stop","stopp"].includes(String(e.type||"").toLowerCase())).sort((a,b)=>String(a.createdAt||"").localeCompare(String(b.createdAt||""))||String(a.at||"").localeCompare(String(b.at||"")));
      const last=String(todayEvents.at(-1)?.type||"").toLowerCase();
      const mode=["start","weiter","up"].includes(last)?"working":last==="pause"?"pause":last==="mittag"?"lunch":["ende","fertig","stop","stopp"].includes(last)?"finished_day":"idle";
      const state={employeeId,employeeName:employee.nickname||employee.name||employeeId,mode};
      if(states[employeeId]?.activeJobOverride?.date===today)state.activeJobOverride=states[employeeId].activeJobOverride;
      res.setHeader("Cache-Control","no-store");
      res.json({ok:true,today,employees:[{id:employeeId,name:employee.name||employeeId}],states:{[employeeId]:state},timeEvents:own.filter(e=>e.date===date)});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  });

  app.get("/kristine/api/bootstrap", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    await startupReady;
    try {
      const [bootstrap, employeeWorkRules] = await Promise.all([
        getBootstrap(),
        readJson(EMPLOYEE_WORK_RULES, {}),
      ]);
      res.json({ ok: true, ...bootstrap, employeeWorkRules, today: localDateISO() });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });



  // ===================== KRISTOOL GPS / Tagesfolie =====================
  app.post("/kristine/api/gps/import", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const filename = String(req.body?.filename || "gps.csv").slice(0, 180);
      const content = String(req.body?.content || "");
      if (!content.trim()) return res.status(400).json({ ok: false, error: "CSV-Datei ist leer." });
      const sourceRows = parseCsvRows(content, ";");
      if (!sourceRows.length) return res.status(400).json({ ok: false, error: "Keine GPS-Zeilen erkannt." });
      const rows = sourceRows.map(cleanGpsRow).filter(row => row.date && row.startTime);
      const employees = typeof readEmployees === "function" ? await readEmployees() : [];
      const id = `gps_${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
      const data = { id, filename, importedAt: new Date().toISOString(), mappings: {}, rows };
      reconcileGpsMappings(data, employees);
      await writeGpsImport(data);
      await appendEvent({ type: "gps_csv_imported", detail: `${rows.length} GPS-Fahrten aus ${filename}`, source: "office" });
      res.json({ ok: true, import: gpsImportSummary(data) });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.get("/kristine/api/gps/imports/latest", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const data = await readGpsImport("latest");
      const employees = typeof readEmployees === "function" ? await readEmployees() : [];
      if (data && reconcileGpsMappings(data, employees)) await writeGpsImport(data);
      res.json({ ok: true, import: gpsImportSummary(data) });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.get("/kristine/api/gps/day", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const data = await readGpsImport(String(req.query.importId || "latest"));
      if (!data) return res.json({ ok: true, rows: [], mapping: null });
      const driverKey = String(req.query.driverKey || "");
      const date = String(req.query.date || "").slice(0, 10);
      const rows = (data.rows || []).filter(row => (!driverKey || row.driverKey === driverKey) && (!date || row.date === date));
      res.json({ ok: true, importId: data.id, rows, mapping: data.mappings?.[driverKey] || null });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });



  // 0023.43 Â· Finkzeit-Personalnummer = fÃ¼hrende Mitarbeiter-IdentitÃ¤t.
  function finkzeitPersonnelNumber(employee) {
    return String(
      employee?.finkzeitPersonnelNumber ||
      employee?.finkzeitPersonalNumber ||
      employee?.personalnummerFinkzeit ||
      employee?.personnelNumber ||
      ""
    ).trim();
  }

  function normalizeEmployeeIdentityName(value) {
    return String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function findEmployeeMaster(employees, ref = {}) {
    const wantedFink=String(
      ref.finkzeitPersonnelNumber ||
      ref.finkzeitPersonalNumber ||
      ref.personalnummerFinkzeit ||
      ref.personnelNumber ||
      ""
    ).trim();
    if(wantedFink){
      const byFink=(employees||[]).find(e=>finkzeitPersonnelNumber(e)===wantedFink);
      if(byFink)return byFink;
    }

    const wantedId=String(ref.employeeId||ref.id||"").trim();
    if(wantedId){
      const byId=(employees||[]).find(e=>String(e.id||e.employeeId||"").trim()===wantedId);
      if(byId)return byId;
    }

    const wantedName=normalizeEmployeeIdentityName(ref.employeeName||ref.name||"");
    if(wantedName){
      const byName=(employees||[]).find(e=>
        normalizeEmployeeIdentityName(e.name||e.employeeName||e.nickname||"")===wantedName
      );
      if(byName)return byName;
    }
    return null;
  }

  function assignmentAbsenceType(assignment) {
    const explicit=String(assignment?.cardType||assignment?.assignmentType||assignment?.type||"").toLowerCase();
    if(["urlaub","za","feiertag","krank","sonderurlaub","arzt","schulung"].includes(explicit))return explicit;
    const raw=[
      assignment?.cardType, assignment?.assignmentType, assignment?.type,
      assignment?.category, assignment?.status, assignment?.reason,
      assignment?.jobId, assignment?.jobName, assignment?.name, assignment?.note
    ].map(v=>String(v||"").trim().toLowerCase()).join(" ");

    if (/sonderurlaub/.test(raw)) return "sonderurlaub";
    if (/(^|[^a-z])urlaub([^a-z]|$)|vacation/.test(raw)) return "urlaub";
    if (/(^|[^a-z])krank([^a-z]|$)|krankenstand|(^|[^a-z])sick([^a-z]|$)/.test(raw)) return "krank";
    if (/(^|[^a-z])arzt([^a-z]|$)|arzttermin/.test(raw)) return "arzt";
    if (/feiertag|holiday/.test(raw)) return "feiertag";
    if (/zeitausgleich|(^|[^a-z])za([^a-z]|$)/.test(raw)) return "za";
    return "";
  }


  // Planning is a proposal, not proof of an absence. Retain the actual booking.
  function vacationConflictFor(segments, planned, release) {
    const work=segments.filter(r=>["work","up"].includes(r.type) && dayControlSegmentKind(r)==="work" && dayControlMinutes(r)>0);
    const leave=segments.filter(r=>r.type==="up" && dayControlSegmentKind(r)==="vacation" && dayControlMinutes(r)>0);
    if(!work.length || (!leave.length && planned?.type!=="urlaub"))return null;
    const signature=JSON.stringify([planned?.type==="urlaub",work.map(r=>[r.from,r.to,r.jobId||""]),leave.map(r=>[r.from,r.to])]);
    const decision=release?.vacationResolution?.signature===signature ? release.vacationResolution.choice : "";
    const overlap=leave.some(a=>work.some(b=>minutesFromHM(a.from)<minutesFromHM(b.to)&&minutesFromHM(b.from)<minutesFromHM(a.to)));
    return {signature,decision,canBoth:Boolean(leave.length&&!overlap),workMinutes:work.reduce((n,r)=>n+dayControlMinutes(r),0),vacationMinutes:leave.reduce((n,r)=>n+dayControlMinutes(r),0)};
  }
  function vacationPreview(segments,conflict){
    if(!conflict||conflict.decision==="both"||conflict.decision==="vacation")return segments;
    return segments.filter(r=>r.type!=="up" || dayControlSegmentKind(r)!=="vacation");
  }
  function vacationConflictMessage(conflict){
    return conflict&&!conflict.decision?"Arbeit und Urlaub vorhanden: bitte Arbeit, Urlaub oder beide getrennten ZeitblÃ¶cke bestÃ¤tigen.":"";
  }

  function employeeAbsenceForDay(assignments, employee, date) {
    const employeeId=String(employee?.id||employee?.employeeId||"").trim();
    const employeeName=normalizeEmployeeIdentityName(employee?.name||employee?.employeeName||employee?.nickname||"");
    const fink=finkzeitPersonnelNumber(employee);

    const rows=(assignments||[]).filter(a=>{
      if(String(a.date||a.day||"").slice(0,10)!==String(date))return false;

      const rowFink=String(
        a.finkzeitPersonnelNumber ||
        a.finkzeitPersonalNumber ||
        a.personalnummerFinkzeit ||
        a.personnelNumber ||
        ""
      ).trim();

      if(fink && rowFink && fink===rowFink)return true;
      if(employeeId && String(a.employeeId||a.id||"").trim()===employeeId)return true;

      const rowName=normalizeEmployeeIdentityName(a.employeeName||a.name||"");
      return Boolean(employeeName && rowName && employeeName===rowName);
    });

    for(const row of rows){
      const type=assignmentAbsenceType(row);
      if(type)return {type,row};
    }
    return null;
  }


  // KRISTOOL Â· Mitarbeiter-Arbeitslogik.
  // Fehlende EintrÃ¤ge sind bewusst: Produktiv + BUAK Nein.
  app.get("/kristine/api/employee-work-rules", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const rules=await readJson(EMPLOYEE_WORK_RULES,{});
    res.json({ok:true,rules});
  });

  app.put("/kristine/api/employee-work-rules", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try{
      const incoming=req.body?.rules&&typeof req.body.rules==="object"?req.body.rules:{};
      const clean={};
      for(const [employeeId,row] of Object.entries(incoming)){
        const id=String(employeeId||"").trim().slice(0,120);
        if(!id)continue;
        const activityMode=["productive","partial","unproductive"].includes(row?.activityMode)?row.activityMode:"productive";
        clean[id]={activityMode,buak:row?.buak===true};
      }
      await writeJson(EMPLOYEE_WORK_RULES,clean);
      res.json({ok:true,rules:clean});
    }catch(error){res.status(500).json({ok:false,error:String(error?.message||error)})}
  });

  // KRISTOOL Tagesarbeitsliste:
  // 1) tatsÃ¤chliche Fahrer aus GPS
  // 2) danach Teammitglieder ohne eigene Fahrt
  app.get("/kristine/api/day-queue/:date", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const date = String(req.params.date || localDateISO()).slice(0, 10);
      const [gpsData, employees, events, states, corrections, releases, assignments, employeeWorkRules] = await Promise.all([
        readGpsImport("latest"),
        typeof readEmployees === "function" ? readEmployees() : [],
        readJson(TIME_EVENTS, []),
        readJson(STATES, {}),
        readJson(DAY_CORRECTIONS, []),
        readJson(DAY_RELEASES, []),
        readJson(ASSIGNMENTS, []),
        readJson(EMPLOYEE_WORK_RULES, {}),
      ]);

      if (gpsData && reconcileGpsMappings(gpsData, employees)) {
        await writeGpsImport(gpsData);
      }

      const items = [];
      const activeEmployees = (employees || []).filter(employee =>
        employee && employee.active !== false && employee.archived !== true
      );

      for (const employee of activeEmployees) {
        const employeeId = String(employee.id || employee.employeeId || "").trim();
        if (!employeeId) continue;
        const employeeName = employeeEverydayName(employee) || employeeId;

        const gpsDay = gpsEmployeeDay(gpsData, employeeId, date);
        const ownRows = gpsDay.ownRows || [];
        const passengerRows = gpsDay.passengerRows || [];
        const segments = buildEditableSegments(
          events,
          employeeId,
          date,
          states[employeeId] || {}
        );
        const correction = (corrections || []).find(row =>
          String(row.employeeId) === employeeId && String(row.date) === date
        );

        const vehicleMap = new Map();
        for (const row of ownRows) {
          const key = `${row.licensePlate || ""}|${row.vehicleName || ""}`;
          if (!vehicleMap.has(key)) {
            vehicleMap.set(key, {
              licensePlate: String(row.licensePlate || ""),
              vehicleName: String(row.vehicleName || ""),
            });
          }
        }

        const passengerDrivers = [...new Set(
          passengerRows
            .map(row => String(row.driver?.employeeName || row.effectiveDriver?.employeeName || "").trim())
            .filter(Boolean)
        )];

        const driverKeys = [...new Set(ownRows.map(row => String(row.driverKey || "")).filter(Boolean))];
        const employeeFinkzeit=finkzeitPersonnelNumber(employee);
        const absence=employeeAbsenceForDay(assignments,employee,date);
        const employeeRule=(employeeWorkRules||{})[employeeId]||{activityMode:"productive",buak:false};
        const release=(releases||[]).find(row =>
          String(row.date)===date &&
          row.released===true &&
          (
            (employeeFinkzeit && String(row.finkzeitPersonnelNumber||"")===employeeFinkzeit) ||
            String(row.employeeId)===employeeId
          )
        );

        const conflict=vacationConflictFor(segments,absence,release);
        items.push({
          employeeId,
          employeeName,
          vacationConflict:conflict,
          finkzeitPersonnelNumber: employeeFinkzeit,
          employeeIdentityKey: employeeFinkzeit ? `fink:${employeeFinkzeit}` : `legacy:${employeeId}`,
          activityMode:employeeRule.activityMode||"productive",
          buak:employeeRule.buak===true,
          role: ownRows.length ? "driver" : "team",
          driverKey: driverKeys[0] || "",
          ownTripCount: ownRows.length,
          distanceKm: ownRows.reduce((sum, row) => sum + Number(row.distanceKm || 0), 0),
          vehicles: [...vehicleMap.values()],
          passengerDrivers,
          passengerRideCount: passengerRows.length,
          segmentCount: segments.length,
          copiedCorrection: Boolean(
            correction &&
            (
              String(correction.reason || "").toLowerCase().includes("team") ||
              String(correction.note || "").toLowerCase().includes("team") ||
              (correction.history || []).some(entry =>
                String(entry.note || "").toLowerCase().includes("team")
              )
            )
          ),
          corrected: Boolean(correction?.updatedAt),
          released: Boolean(release&&release.returned!==true&&(!conflict||conflict.decision)),
          returned: Boolean(release?.returned===true),
          returnedReason: String(release?.returnedReason||""),
          absenceType: conflict&&conflict.decision!=="vacation"&&conflict.decision!=="both"?"":absence?.type || "",
          absenceLabel: String(absence?.row?.jobName || absence?.row?.reason || absence?.row?.note || ""),
          gpsTripCount: ownRows.length,
        });
      }

      items.sort((a, b) =>
        (a.role === b.role ? 0 : a.role === "driver" ? -1 : 1) ||
        a.employeeName.localeCompare(b.employeeName, "de")
      );

      res.json({
        ok: true,
        date,
        items,
        drivers: items.filter(item => item.role === "driver").length,
        team: items.filter(item => item.role !== "driver").length,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.get("/kristine/api/gps/employee-day", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const data = await readGpsImport(String(req.query.importId || "latest"));
      if (!data) return res.json({ ok: true, ownRows: [], passengerRows: [] });
      const employees = typeof readEmployees === "function" ? await readEmployees() : [];
      if (reconcileGpsMappings(data, employees)) await writeGpsImport(data);
      const employeeId = String(req.query.employeeId || "");
      const date = String(req.query.date || "").slice(0, 10);
      if (!employeeId || !date) return res.status(400).json({ ok: false, error: "Mitarbeiter und Datum fehlen." });
      res.json({ ok: true, importId: data.id, ...gpsEmployeeDay(data, employeeId, date) });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.put("/kristine/api/gps/imports/:importId/mapping", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const data = await readGpsImport(String(req.params.importId || "latest"));
      if (!data) return res.status(404).json({ ok: false, error: "GPS-Import nicht gefunden." });
      const driverKey = String(req.body?.driverKey || "");
      const employeeId = String(req.body?.employeeId || "");
      const employeeName = String(req.body?.employeeName || "");
      if (!driverKey) return res.status(400).json({ ok: false, error: "Fahrer fehlt." });
      data.mappings = data.mappings || {};
      data.mappings[driverKey] = { employeeId, employeeName, autoMatched: false, updatedAt: new Date().toISOString() };
      await writeGpsImport(data);
      res.json({ ok: true, import: gpsImportSummary(data) });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.put("/kristine/api/gps/imports/:importId/rows/:rowId", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const data = await readGpsImport(String(req.params.importId || "latest"));
      if (!data) return res.status(404).json({ ok: false, error: "GPS-Import nicht gefunden." });
      const row = (data.rows || []).find(item => String(item.id) === String(req.params.rowId));
      if (!row) return res.status(404).json({ ok: false, error: "GPS-Fahrt nicht gefunden." });
      const changedAt = new Date().toISOString();
      row.changeHistory = Array.isArray(row.changeHistory) ? row.changeHistory : [];
      if (typeof req.body?.isPrivate === "boolean") {
        row.changeHistory.push({ at: changedAt, type: "private", from: !!row.isPrivate, to: req.body.isPrivate, by: "Bettina / BÃ¼ro" });
        row.isPrivate = req.body.isPrivate;
        row.privateMarkedAt = changedAt;
      }
      if (Object.prototype.hasOwnProperty.call(req.body || {}, "assignedEmployeeId")) {
        const oldDriver = effectiveGpsDriver(data, row);
        const assignedEmployeeId = String(req.body?.assignedEmployeeId || "");
        const assignedEmployeeName = String(req.body?.assignedEmployeeName || "");
        row.assignedEmployeeId = assignedEmployeeId;
        row.assignedEmployeeName = assignedEmployeeName;
        row.assignmentUpdatedAt = changedAt;
        row.changeHistory.push({
          at: changedAt,
          type: "driver_changed",
          from: { employeeId: oldDriver.employeeId, employeeName: oldDriver.employeeName },
          to: { employeeId: assignedEmployeeId, employeeName: assignedEmployeeName },
          by: "Bettina / BÃ¼ro",
        });
      }
      if (Array.isArray(req.body?.passengers)) {
        const cleanPassengers = req.body.passengers
          .map(item => ({ employeeId: String(item.employeeId || ""), employeeName: String(item.employeeName || "").trim() }))
          .filter(item => item.employeeId)
          .filter((item, index, list) => list.findIndex(other => other.employeeId === item.employeeId) === index);
        row.changeHistory.push({ at: changedAt, type: "passengers_changed", from: row.passengers || [], to: cleanPassengers, by: "Bettina / BÃ¼ro" });
        row.passengers = cleanPassengers;
      }
      await writeGpsImport(data);
      res.json({ ok: true, row: { ...row, effectiveDriver: effectiveGpsDriver(data, row) }, import: gpsImportSummary(data) });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });

  app.post("/kristine/api/calendar-bookings/:employeeId/:date",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const employeeId=String(req.params.employeeId||""),date=String(req.params.date||""),type=String(req.body?.type||"");
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!["urlaub","za","auto","none"].includes(type))return res.status(400).json({ok:false,error:"Buchungsart oder Datum prÃ¼fen."});
      if(await closedMonthFor(employeeId,date))return res.status(409).json({ok:false,error:"Der Monat ist abgeschlossen."});
      const helper=require("./calendar-employee-bookings"),employees=typeof readEmployees==="function"?await readEmployees():[],context=await helper.calendarContext(dataDir,{employees});
      if(context.releases.some(row=>String(row.employeeId)===employeeId&&row.date===date&&row.released===true&&row.returned!==true))return res.status(409).json({ok:false,error:"Der Tag ist freigegeben. Zuerst in der Zeitkontrolle zurÃ¼ckgeben."});
      if(context.timeEvents.some(row=>String(row.employeeId)===employeeId&&row.date===date&&["start","weiter","up"].includes(row.type)))return res.status(409).json({ok:false,error:"FÃ¼r diesen Tag sind Zeiten erfasst. Bitte in der Zeitkontrolle bearbeiten."});
      const rows=await readJson(ASSIGNMENTS,[]),current=rows.find(row=>row.source===helper.SOURCE&&String(row.employeeId)===employeeId&&row.date===date);
      const previous=context.overrides.find(row=>String(row.employeeId)===employeeId&&row.date===date);
      if(!current&&!previous)return res.status(409).json({ok:false,error:"Kalenderbelegung hat sich geÃ¤ndert. Planung neu laden."});
      if(current?.cardType==="feiertag")return res.status(400).json({ok:false,error:"Feiertag bleibt ohne Urlaubs- oder ZA-Abzug."});
      const remaining=context.overrides.filter(row=>!(String(row.employeeId)===employeeId&&row.date===date));
      if(type!=="auto")remaining.push({employeeId,date,type,updatedAt:new Date().toISOString(),changedBy:String(req.body?.changedBy||"BÃ¼ro").slice(0,100),history:[...(previous?.history||[]),{at:new Date().toISOString(),from:previous?.type||current?.cardType||"auto",to:type}].slice(-100)});
      await writeJson(path.join(ROOT,"calendar-booking-overrides.json"),remaining);
      await appendEvent({type:"calendar_booking_changed",detail:employeeId+" "+date+" "+type,source:"office"});
      res.json({ok:true,assignments:await readJson(ASSIGNMENTS,[])});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  }));
  app.get("/kristine/api/calendar-bookings/summary",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const year=Number(req.query.year||new Date().getFullYear());
      if(!Number.isInteger(year)||year<2026||year>2100)return res.status(400).json({ok:false,error:"Jahr prÃ¼fen."});
      const from=year+"-01-01",to=year+"-12-31",helper=require("./calendar-employee-bookings"),employees=typeof readEmployees==="function"?await readEmployees():[];
      const assignments=await helper.assignmentsForCalendar(dataDir,await readJson(ASSIGNMENTS,[]),{employees,from,to});
      res.json({ok:true,year,status:"planned",employees:employees.filter(e=>e.active!==false&&e.archived!==true).map(e=>({employeeId:String(e.id),employeeName:e.name,...helper.totals(assignments,e.id,from,to)}))});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  });
  app.post("/kristine/api/contract-staffing",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const data=req.body||{},jobId=String(data.jobId||"");
      if(!/^[a-z0-9_-]{1,80}$/i.test(jobId))throw Error("Baustelle fehlt.");
      const job=await readJobMeta(jobId);
      if(!job?.name)throw Error("Baustelle nicht gefunden.");
      const [employees,assignments,models,holidayRows,companyVacations]=await Promise.all([
        readEmployees(),readJson(ASSIGNMENTS,[]),readJson(WORKTIME_MODELS,[]),
        readJson(path.join(dataDir,"_system","holidays.json"),[]),readJson(path.join(dataDir,"_system","company-vacations.json"),[])
      ]);
      const holidays=new Set(holidayRows.map(row=>String(row.date)));
      const result=require("./contract-staffing").staffingPreview(data,{
        employees,assignments,holidays,jobId,today:localDateISO(),
        workSchedule:(employee,date)=>dayControlPayrollSchedule(models,employee,date),employeeAvailable:employeeBelongsToDay,
        isClosed:date=>companyVacations.some(row=>date>=row.from&&date<=row.to)
      });
      const digest=require("node:crypto").createHash("sha256").update(JSON.stringify([jobId,result])).digest("hex");
      if(data.commit===true){
        if(!result.planned.length||result.remaining>0)throw Error("Die gewÃ¤hlte Mannschaft hat im Zeitfenster zu wenig freie Stunden.");
        if(data.preview!==digest)return res.status(409).json({ok:false,error:"Die Planung hat sich geÃ¤ndert. Bitte Vorschau neu berechnen."});
        const added=result.planned.map(row=>({...row,id:require("node:crypto").randomUUID(),jobName:job.name,city:job.city||"",address:job.address||"",
          cardType:"site",source:"contract_staffing"}));
        await writeJson(ASSIGNMENTS,[...assignments.filter(row=>row.source!=="company_calendar"),...added]);
      }
      res.json({ok:true,...result,preview:digest,saved:data.commit===true});
    }catch(error){res.status(400).json({ok:false,error:String(error.message||error)});}
  }));

  app.put("/kristine/api/assignments", serializedTimeMutation(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const rows = Array.isArray(req.body?.assignments) ? req.body.assignments.filter(row=>row.source!=="company_calendar") : [];
      const employeeMaster = typeof readEmployees === "function" ? await readEmployees().catch(()=>[]) : [];
      const clean = rows.map((a, index) => {
        const master=findEmployeeMaster(employeeMaster,a)||{};
        const fink=String(
          a.finkzeitPersonnelNumber ||
          a.finkzeitPersonalNumber ||
          a.personalnummerFinkzeit ||
          a.personnelNumber ||
          finkzeitPersonnelNumber(master) ||
          ""
        ).trim();
        return ({
        id: String(a.id || `a_${Date.now()}_${index}`),
        date: String(a.date || "").slice(0, 10),
        cardType: String(a.cardType || a.assignmentType || a.type || "").trim().toLowerCase().slice(0,40),
        jobId: String(a.jobId || "").slice(0, 80),
        jobName: String(a.jobName || "").trim().slice(0, 140),
        city: String(a.city || "").trim().slice(0, 100),
        address: String(a.address || "").trim().slice(0, 300),
        contactName: String(a.contactName || "").trim().slice(0, 140),
        contactPhone: String(a.contactPhone || "").trim().slice(0, 80),
        employeeId: String(master.id || master.employeeId || a.employeeId || "").slice(0, 100),
        employeeName: String(master.name || master.employeeName || a.employeeName || "").trim().slice(0, 140),
        finkzeitPersonnelNumber: fink.slice(0,40),
        employeeIdentityKey: fink ? `fink:${fink}` : `legacy:${String(master.id || master.employeeId || a.employeeId || "").slice(0,100)}`,
        vehicle: String(a.vehicle || "").trim().slice(0, 100),
        from: String(a.from || "").slice(0, 5),
        to: String(a.to || "").slice(0, 5),
        hours: Math.max(0, Number(a.hours || 0)),
        note: String(a.note || "").trim().slice(0, 500),
        source: String(a.source || "").trim().slice(0, 80),
        externalEventId: String(a.externalEventId || "").trim().slice(0, 500),
        externalSeriesMasterId: String(a.externalSeriesMasterId || "").trim().slice(0, 500),
        externalLastModified: String(a.externalLastModified || "").trim().slice(0, 80),
        syncedAt: String(a.syncedAt || "").trim().slice(0, 80),
        });
      }).filter(a => a.date && a.employeeId && (a.jobId || a.jobName));
      await writeJson(ASSIGNMENTS, clean);
      if (typeof markJobRunning === "function") {
        for (const jobId of [...new Set(clean.map(a => a.jobId).filter(Boolean))]) {
          await markJobRunning(jobId, "planning").catch(() => false);
        }
      }
      await appendEvent({ type: "planning_saved", detail: `${clean.length} Einteilungen gespeichert`, source: "office" });
      res.json({ ok: true, assignments: await readJson(ASSIGNMENTS,[]) });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  }));

  app.post("/kristine/api/message", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const employeeId = String(req.body?.employeeId || "").trim();
      const employeeName = String(req.body?.employeeName || employeeId).trim();
      const text = String(req.body?.text || "").trim();
      const date = String(req.body?.date || localDateISO()).slice(0, 10);
      if (!employeeId || !text) return res.status(400).json({ ok: false, error: "employeeId und text erforderlich" });
      res.json({ ok: true, ...(await handleMessage({ employeeId, employeeName, text, date })) });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  app.post("/kristine/api/finished-job-afterentry", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const employeeId = String(req.body?.employeeId || "").trim();
      const employeeName = String(req.body?.employeeName || employeeId).trim().slice(0, 160);
      const date = String(req.body?.date || localDateISO()).slice(0, 10);
      const query = String(req.body?.job || "").trim();
      const from = String(req.body?.from || "").trim().slice(0, 5);
      const to = String(req.body?.to || "").trim().slice(0, 5);
      const reason = String(req.body?.reason || "").trim().slice(0, 300);
      if (!employeeId || !query || minutesFromHM(from) === null || minutesFromHM(to) === null) {
        return res.status(400).json({ ok:false, error:"Mitarbeiter, Baustelle sowie Von und Bis sind erforderlich." });
      }
      if (minutesFromHM(to) <= minutesFromHM(from)) {
        return res.status(400).json({ ok:false, error:"Die Bis-Zeit muss nach der Von-Zeit liegen." });
      }
      if (!reason) return res.status(400).json({ ok:false, error:"Bitte einen kurzen Grund fÃ¼r den Nachtrag angeben." });

      const assignments = await readJson(ASSIGNMENTS, []);
      const candidates = findSiteCandidates(assignments, query);
      let selected = candidates.find(site => normalizeText(site.jobId) === normalizeText(query) || normalizeText(site.jobName) === normalizeText(query));
      if (!selected && candidates.length === 1) selected = candidates[0];
      if (!selected) {
        const choices = candidates.slice(0, 5).map(site => assignmentLabel(site)).join(", ");
        throw new Error(choices ? `Baustelle nicht eindeutig. Bitte genauer eingeben: ${choices}` : `Fertige Baustelle â€ž${query}â€œ nicht gefunden.`);
      }
      const meta = typeof readJobMeta === "function" ? await readJobMeta(selected.jobId) : {};
      if (!["Fertig â€“ nicht abgerechnet", "Geschlossen"].includes(String(meta?.status || ""))) {
        throw new Error(`${assignmentLabel(selected)} ist nicht als fertige Baustelle markiert. Bitte normal einstempeln.`);
      }

      const events = await readJson(TIME_EVENTS, []);
      const segmentId = `afterentry_${employeeId}_${date}_${Date.now()}`;
      const createdAt = new Date().toISOString();
      events.push({ employeeId, employeeName, date, type:"start", at:from, jobId:selected.jobId, jobName:selected.jobName, segmentId, source:"employee_finished_job_afterentry", manual:true, afterCompletion:true, reason, createdAt });
      events.push({ employeeId, employeeName, date, type:"ende", at:to, jobId:selected.jobId, jobName:selected.jobName, segmentId, source:"employee_finished_job_afterentry", manual:true, afterCompletion:true, reason, createdAt });
      await writeJson(TIME_EVENTS, events.slice(-20000));

      const states = await readJson(STATES, {});
      const state = { ...(states[employeeId] || {}), employeeId, employeeName, timeline:Array.isArray(states[employeeId]?.timeline) ? states[employeeId].timeline : [] };
      state.afterEntryJob = { date, jobId:selected.jobId, jobName:selected.jobName, from, to, reason, segmentId, createdAt };
      state.timeline.push({ at:createdAt, time:to, type:"finished_job_afterentry", detail:`Nachtrag ${from}â€“${to} Â· ${reason}`, jobId:selected.jobId, jobName:selected.jobName, source:"employee", manual:true });
      state.timeline = state.timeline.slice(-200);
      states[employeeId] = state;
      await writeJson(STATES, states);
      await appendEvent({ type:"finished_job_afterentry", employeeId, employeeName, date, from, to, reason, jobId:selected.jobId, jobName:selected.jobName, source:"employee" });

      let notification = { sent:false, reason:"notification_not_configured" };
      const chefPhone = String(chefPhoneNumber || "").replace(/\D/g, "");
      if (chefPhone && typeof sendWhatsApp === "function") {
        try {
          await sendWhatsApp({
            to:chefPhone,
            reply:["ðŸ“ Nachtrag auf fertige Baustelle", `ðŸ‘· ${employeeName}`, `ðŸ—ï¸ ${assignmentLabel(selected)}`, `ðŸ“… ${date} Â· ${from}â€“${to}`, `â„¹ï¸ ${reason}`, "ðŸ“¸ Weitere WhatsApp-Fotos werden diesem Nachtrag zugeordnet."].join("\n"),
            buttons:[],
          });
          notification = { sent:true };
        } catch (error) { notification = { sent:false, reason:String(error?.message || error) }; }
      }
      res.json({ ok:true, job:selected, from, to, date, notification, state });
    } catch (error) {
      res.status(400).json({ ok:false, error:String(error?.message || error) });
    }
  });


  function hmFromMinutes(value) {
    const minutes = Math.max(0, Math.min(24 * 60, Math.round(Number(value) || 0)));
    return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  }

  function buildEditableSegments(events, employeeId, date, state) {
    const rows = events
      .filter((row) => String(row.employeeId) === String(employeeId) && String(row.date) === String(date))
      .map((row, index) => ({ ...row, _index: index, _minutes: minutesFromHM(row.at) }))
      .filter((row) => row._minutes !== null)
      .sort((a, b) => a._minutes - b._minutes || String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || a._index - b._index);

    const result = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const officeUnproductive =
        row.activityMode === "unproductive" ||
        row.billingType === "unproductive" ||
        row.source === "kgo-office-core";
      const type =
        (row.type === "start" || row.type === "weiter") && officeUnproductive ? "up" :
        row.type === "start" || row.type === "weiter" ? "work" :
        row.type === "pause" ? "pause" :
        row.type === "mittag" ? "lunch" :
        row.type === "up" ? "up" : null;
      if (!type) continue;
      const next = rows[index + 1];
      let toMinutes = next?._minutes ?? null;
      if (toMinutes === null && ["working", "pause", "lunch"].includes(state?.mode)) {
        toMinutes = minutesFromHM(localTimeHM());
      }
      result.push({
        id: String(row.segmentId || `seg_${employeeId}_${date}_${index}`),
        type,
        from: row.at,
        ...(row.actualAt ? {actualFrom:row.actualAt} : {}),
        ...(row.earlyStartConfirmed===true ? {earlyStartConfirmed:true} : {}),
        to: toMinutes === null ? "" : hmFromMinutes(toMinutes),
        jobId: String(row.jobId || ""),
        jobName: String(row.jobName || ""),
        reason: String(row.reason || (officeUnproductive ? "BÃ¼ro" : "")),
        unproductiveCategory: String(row.unproductiveCategory || ""),
        unproductiveCode: String(row.unproductiveCode || row.upCode || ""),
        absenceType: String(row.absenceType || ""),
        source: String(row.source || "employee"),
      });
    }
    return result;
  }

  function eventTypeForSegment(segment) {
    if (segment.type === "pause") return "pause";
    if (segment.type === "lunch") return "mittag";
    if (segment.type === "up") return "up";
    return "start";
  }

  function productiveKind(segment) {
    return segment?.type === "work" ? "productive" : segment?.type === "up" ? "unproductive" : segment?.type;
  }

  function unproductiveDetails(segment) {
    const reason=String(segment?.reason || segment?.jobName || segment?.absenceType || "").trim();
    const raw=reason.toLowerCase();
    const category=/urlaub/.test(raw)&&!/sonderurlaub/.test(raw)?"vacation":/krank/.test(raw)?"sick":/arzt|sonderurlaub/.test(raw)?"other":"";
    const codes={"bÃ¼ro":"022","urlaub":"900","krank":"901","arzt":"902","berufsschule":"903","feiertag":"904","schulung extern":"905","schulung intern":"909","sonderurlaub":"911","musterung":"912","werkstatt":"913","firma aufrÃ¤umen":"917","lehrlingswettbewerb":"918","betriebsausflug":"927","zeitausgleich":"930","quarantÃ¤ne":"945","kurzarbeit":"946","sanierung":"9999"};
    return {category,code:String(segment?.unproductiveCode || codes[raw] || ""),reason};
  }

  function employeeTimeKind(segment) {
    if(segment?.type !== "up") return productiveKind(segment);
    const detail = unproductiveDetails(segment);
    if (["900","904","930"].includes(detail.code)) return "unproductive";
    return detail.category || detail.code === "022" ? "unproductive" : "productive";
  }

  function employeeEventType(segment) {
    const detail = unproductiveDetails(segment);
    return segment?.type === "up" && !detail.category && !["022","900","904","930"].includes(detail.code) ? "start" : eventTypeForSegment(segment);
  }

  function segmentsAtRelease({ release, correction, currentSegments }) {
    const releasedAt = Date.parse(release?.releasedAt || release?.updatedAt || "") || 0;
    const history = Array.isArray(correction?.history) ? [...correction.history].sort((a,b) =>
      (Date.parse(a?.at || "") || 0) - (Date.parse(b?.at || "") || 0)
    ) : [];
    const beforeOrAt = history.filter(row => (Date.parse(row?.at || "") || 0) <= releasedAt).at(-1);
    if (Array.isArray(beforeOrAt?.after)) return beforeOrAt.after;
    const firstAfter = history.find(row => (Date.parse(row?.at || "") || 0) > releasedAt);
    if (Array.isArray(firstAfter?.before)) return firstAfter.before;
    // Bei alten Freigaben kann die Mitarbeiterzeit inzwischen bereits entkoppelt
    // sein. Dann ist der ursprÃ¼ngliche Korrekturstand die letzte Quelle mit
    // Baustellenwissen und muss vor der baustellenlosen Zeitkarte Vorrang haben.
    if (Array.isArray(correction?.originalSegments) && correction.originalSegments.some(row=>row?.jobId||row?.jobName)) {
      return correction.originalSegments;
    }
    return Array.isArray(currentSegments) ? currentSegments : [];
  }

  async function archiveReleasedProjectTime({ release, segments, source = "day_release" }) {
    const archive = await readJson(PROJECT_TIME_ARCHIVE, []);
    const key = `${String(release.employeeId)}|${String(release.date)}`;
    let row = archive.find(item => `${String(item.employeeId)}|${String(item.date)}` === key);
    if (row) {
      if (row.updatedAt) return row; // An intentionally corrected/deleted project day is never backfilled.
      const existingJobs=(row.segments||[]).filter(segment=>segment?.type==="work"&&(segment.jobId||segment.jobName)).length;
      const candidateJobs=(segments||[]).filter(segment=>segment?.type==="work"&&(segment.jobId||segment.jobName)).length;
      if(existingJobs||!candidateJobs)return row;
      row.segments=(segments||[]).map(segment=>({
        id:String(segment.id||""),type:String(segment.type||""),from:String(segment.from||""),to:String(segment.to||""),
        jobId:String(segment.jobId||""),jobName:String(segment.jobName||""),reason:String(segment.reason||""),activityMode:productiveKind(segment),
        ...(segment.type==="up"?{unproductiveCategory:unproductiveDetails(segment).category,unproductiveCode:unproductiveDetails(segment).code}:{}),
      }));
      row.repairedAt=new Date().toISOString();
      row.repairSource=source;
      await writeJson(PROJECT_TIME_ARCHIVE,archive);
      return row;
    }
    const now = new Date().toISOString();
    row = {
      id:`project_time_${release.employeeId}_${release.date}`,
      employeeId:String(release.employeeId), employeeName:String(release.employeeName || release.employeeId),
      finkzeitPersonnelNumber:String(release.finkzeitPersonnelNumber || ""), date:String(release.date),
      releasedAt:release.releasedAt || now, archivedAt:now, source,
      segments:(segments || []).map(segment => ({
        id:String(segment.id || ""), type:String(segment.type || ""), from:String(segment.from || ""), to:String(segment.to || ""),
        jobId:String(segment.jobId || ""), jobName:String(segment.jobName || ""), reason:String(segment.reason || ""),
        activityMode:productiveKind(segment),
        ...(segment.type === "up" ? {unproductiveCategory:unproductiveDetails(segment).category,unproductiveCode:unproductiveDetails(segment).code} : {}),
      })),
    };
    archive.push(row);
    await writeJson(PROJECT_TIME_ARCHIVE, archive);
    return row;
  }

  function eventsForEmployeeSegments({employeeId,employeeName,date,segments}) {
    return eventsForProjectSegments({employeeId,employeeName,date,segments}).map(event => {
      const segment = (segments || []).find(row => row.from === event.at && event.type !== "ende");
      return {...event,jobId:null,jobName:"",type:segment ? employeeEventType(segment) : event.type,
        activityMode:segment ? employeeTimeKind(segment) : "boundary",source:"closed_employee_time",detachedFromProject:true,
        ...(segment?.type === "up" ? {unproductiveCategory:unproductiveDetails(segment).category,unproductiveCode:unproductiveDetails(segment).code} : {})};
    });
  }

  function eventsForProjectSegments(row) {
    const segments = row.segments || [];
    const events = segments.flatMap((segment,index) => {
      const base = {employeeId:row.employeeId,employeeName:row.employeeName,date:row.date,segmentId:segment.id || `project_${row.employeeId}_${row.date}_${index}`,source:"project_time",manual:true,...(segment.earlyStartConfirmed===true?{earlyStartConfirmed:true}:{})};
      const job = {jobId:segment.type === "work" ? segment.jobId : null,jobName:segment.type === "work" ? segment.jobName : ""};
      return [{...base,...job,type:eventTypeForSegment(segment),at:segment.from,reason:segment.reason || "",activityMode:productiveKind(segment),unproductiveCode:segment.unproductiveCode,unproductiveCategory:segment.unproductiveCategory,absenceType:segment.absenceType},
        ...(segment.to ? [{...base,...job,type:"ende",at:segment.to}] : [])];
    });
    return events;
  }

  function projectEventsForBootstrap(events, archive) {
    // Archived project blocks stay visible forever, also after monthly closing.
    const liveKeys = new Set(events.filter(row => row.jobId && !row.detachedFromProject).map(row => `${row.employeeId}|${row.date}`));
    const effectiveArchive = archive.filter(row => !liveKeys.has(`${row.employeeId}|${row.date}`));
    const keys = new Set(effectiveArchive.map(row => `${row.employeeId}|${row.date}`));
    return [...events.filter(row => !keys.has(`${row.employeeId}|${row.date}`)), ...effectiveArchive.flatMap(eventsForProjectSegments)];
  }

  async function closedMonthFor(employeeId, date) {
    const closures = await readJson(MONTH_CLOSURES, []);
    return closures.find(row => row.month === String(date).slice(0,7) && String(row.employeeId) === String(employeeId)) || null;
  }

  async function saveProjectSegments({employeeId,employeeName,date,segments,source}) {
    const archive = await readJson(PROJECT_TIME_ARCHIVE, []);
    let row = archive.find(item => String(item.employeeId) === String(employeeId) && item.date === date);
    const now = new Date().toISOString();
    if (!row) { row = {id:`project_time_${employeeId}_${date}`,employeeId,employeeName,date,archivedAt:now,segments:[]}; archive.push(row); }
    row.history = [...(row.history || []), {at:now,source,before:row.segments,after:segments}].slice(-100);
    Object.assign(row,{employeeName,segments,updatedAt:now,source});
    await writeJson(PROJECT_TIME_ARCHIVE, archive);
    return row;
  }

  async function migrateHistoricalReleasedTime() {
    const [releases,corrections,states,closures] = await Promise.all([
      readJson(DAY_RELEASES,[]),readJson(DAY_CORRECTIONS,[]),readJson(STATES,{}),readJson(MONTH_CLOSURES,[])
    ]);
    let events = await readJson(TIME_EVENTS,[]);
    const originalEvents = events;
    let changed = false;
    for (const release of releases.filter(row => row?.released === true && row.employeeId && row.date)) {
      const employeeId = String(release.employeeId), date = String(release.date);
      if (closures.some(row => row.month === date.slice(0,7) && String(row.employeeId) === employeeId)) continue;
      const currentSegments = buildEditableSegments(events,employeeId,date,states[employeeId]||{});
      const correction = corrections.find(row => String(row.employeeId) === employeeId && row.date === date);
      const archived = await archiveReleasedProjectTime({release,segments:segmentsAtRelease({release,correction,currentSegments}),source:"historical_backfill"});
      const dayEvents = events.filter(row => String(row.employeeId) === employeeId && row.date === date);
      if (!dayEvents.some(row => row.detachedFromProject === true)) continue;
      let segments = archived.segments || [];
      // Keep later personal corrections; recover only the project assignments.
      const editedAfter = (correction?.history || []).some(row => Date.parse(row.at) > Date.parse(release.releasedAt));
      if (editedAfter) segments = currentSegments.map(segment => {
        if (segment.type !== "work") return segment;
        const match = (archived.segments || []).find(old => old.type === "work" &&
          (old.id && old.id === segment.id || (minutesFromHM(old.from) <= minutesFromHM(segment.from) && minutesFromHM(old.to) > minutesFromHM(segment.from))));
        return match ? {...segment,jobId:match.jobId,jobName:match.jobName} : segment;
      });
      if (!segments.length) continue;
      const replacement = eventsForProjectSegments({...release,segments});
      events = [...events.filter(row => !(String(row.employeeId) === employeeId && row.date === date)), ...replacement];
      await saveProjectSegments({employeeId,employeeName:release.employeeName,date,segments,source:"restore_shared_time"});
      changed = true;
    }
    if (changed) {
      await fsp.writeFile(path.join(ROOT,"time-events-before-month-separation.json"),JSON.stringify(originalEvents,null,2),{encoding:"utf8",flag:"wx"}).catch(error => {if(error.code !== "EEXIST") throw error});
      await writeJson(TIME_EVENTS,events);
    }
  }

  function entryMinutes(entry) {
    const direct = minutesFromHM(entry.at || entry.time || entry.capturedAt);
    if (direct !== null) return direct;
    const raw = entry.createdAt || entry.timestamp || entry.capturedAt;
    if (!raw) return null;
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : minutesFromHM(localTimeHM(parsed));
  }


  // Tagesfolien derselben Baustelle fÃ¼r den Teamabgleich.
  // Es werden ausschlieÃŸlich Mitarbeiter vorgeschlagen, die am selben Tag
  // zumindest einen Arbeitsblock auf einer identischen Baustelle besitzen.
  app.get("/kristine/api/team-candidates/:employeeId/:date", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const sourceEmployeeId = String(req.params.employeeId || "").trim();
      const date = String(req.params.date || localDateISO()).slice(0, 10);
      const [events, states, employees] = await Promise.all([
        readJson(TIME_EVENTS, []),
        readJson(STATES, {}),
        typeof readEmployees === "function" ? readEmployees() : [],
      ]);

      const sourceSegments = buildEditableSegments(
        events,
        sourceEmployeeId,
        date,
        states[sourceEmployeeId] || {}
      );
      const sourceJobMap = new Map();
      sourceSegments
        .filter(segment => segment.type === "work" && segment.jobId)
        .forEach(segment => sourceJobMap.set(
          String(segment.jobId),
          String(segment.jobName || segment.jobId)
        ));

      if (!sourceJobMap.size) {
        return res.json({ ok: true, sourceJobs: [], candidates: [] });
      }

      const candidates = [];
      for (const employee of employees || []) {
        const employeeId = String(employee.id || employee.employeeId || "").trim();
        if (!employeeId || employeeId === sourceEmployeeId) continue;
        const employeeName = employeeEverydayName(employee) || employeeId;
        const segments = buildEditableSegments(
          events,
          employeeId,
          date,
          states[employeeId] || {}
        );
        const sharedJobs = [];
        const seen = new Set();
        for (const segment of segments) {
          const jobId = String(segment.jobId || "");
          if (segment.type !== "work" || !jobId || !sourceJobMap.has(jobId) || seen.has(jobId)) continue;
          seen.add(jobId);
          sharedJobs.push({ jobId, jobName: sourceJobMap.get(jobId) || segment.jobName || jobId });
        }
        if (!sharedJobs.length) continue;
        candidates.push({
          employeeId,
          employeeName,
          sharedJobs,
          segmentCount: segments.length,
        });
      }

      candidates.sort((a, b) => a.employeeName.localeCompare(b.employeeName, "de"));
      res.json({
        ok: true,
        sourceJobs: [...sourceJobMap].map(([jobId, jobName]) => ({ jobId, jobName })),
        candidates,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });


  // KRISTOOL 0023.43 Â· endgÃ¼ltige Tagesfreigabe
  app.get("/kristine/api/day-release/:employeeId/:date", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const employeeId=String(req.params.employeeId||"").trim();
      const date=String(req.params.date||localDateISO()).slice(0,10);
      const employees=typeof readEmployees==="function"?await readEmployees().catch(()=>[]):[];
      const master=findEmployeeMaster(employees,{employeeId})||{};
      const fink=finkzeitPersonnelNumber(master);
      const releases=await readJson(DAY_RELEASES,[]);
      const release=releases.find(row=>
        String(row.date)===date &&
        (
          (fink && String(row.finkzeitPersonnelNumber||"")===fink) ||
          String(row.employeeId)===employeeId
        )
      )||null;
      const [events,states,assignments]=await Promise.all([readJson(TIME_EVENTS,[]),readJson(STATES,{}),readJson(ASSIGNMENTS,[])]);
      const conflict=await closedMonthFor(employeeId,date)?null:vacationConflictFor(buildEditableSegments(events,employeeId,date,states[employeeId]||{}),employeeAbsenceForDay(assignments,master,date),release);
      res.json({ok:true,release:conflict&&!conflict.decision&&release?{...release,released:false}:release,vacationConflict:conflict});
    } catch(error) {
      res.status(500).json({ok:false,error:String(error?.message||error)});
    }
  });

  app.put("/kristine/api/day-release/:employeeId/:date", serializedTimeMutation(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    await startupReady;
    try {
      const employeeId=String(req.params.employeeId||"").trim();
      const date=String(req.params.date||localDateISO()).slice(0,10);
      if(!employeeId||!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ok:false,error:"Mitarbeiter oder Datum fehlt."});
      if (await closedMonthFor(employeeId,date)) return res.status(409).json({ok:false,error:"Der Monat ist bereits abgeschlossen."});
      const checks=req.body?.checks&&typeof req.body.checks==="object"?req.body.checks:{};
      const required=["times","regie","close","diet","fl","ch"];
      if(required.some(key=>checks[key]!==true)) return res.status(400).json({ok:false,error:"Bitte alle Kontrollpunkte bestÃ¤tigen."});
      const reviewer=String(req.body?.reviewer||"").trim().slice(0,120);
      if(!reviewer) return res.status(400).json({ok:false,error:"Name der Kontrolle fehlt."});
      const employeeName=String(req.body?.employeeName||employeeId).trim().slice(0,160);
      const note=String(req.body?.note||"").trim().slice(0,300);
      const employees=typeof readEmployees==="function"?await readEmployees().catch(()=>[]):[];
      const master=findEmployeeMaster(employees,{employeeId,employeeName})||{};
      const fink=finkzeitPersonnelNumber(master);
      const releases=await readJson(DAY_RELEASES,[]);
      let release=releases.find(row=>
        String(row.date)===date &&
        (
          (fink && String(row.finkzeitPersonnelNumber||"")===fink) ||
          String(row.employeeId)===employeeId
        )
      );
      const now=new Date().toISOString();
      if(!release){
        release={id:`release_${employeeId}_${date}`,employeeId,date,createdAt:now};
        releases.push(release);
      }
      Object.assign(release,{
        employeeId:String(master.id||master.employeeId||employeeId),
        employeeName:String(master.name||master.employeeName||employeeName),
        finkzeitPersonnelNumber:fink,
        employeeIdentityKey:fink?`fink:${fink}`:`legacy:${String(master.id||master.employeeId||employeeId)}`,
        checks:{...checks},reviewer,note,released:true,returned:false,returnedAt:null,returnedBy:"",returnedReason:"",releasedAt:now,updatedAt:now
      });
      const [events,states]=await Promise.all([readJson(TIME_EVENTS,[]),readJson(STATES,{})]);
      const currentSegments=buildEditableSegments(events,employeeId,date,states[employeeId]||{});
      const assignments=await readJson(ASSIGNMENTS,[]);
      const conflict=vacationConflictFor(currentSegments,employeeAbsenceForDay(assignments,master,date),release);
      if(conflict){
        const choice=String(req.body?.vacationDecision||conflict.decision||"");
        if(!["work","vacation","both"].includes(choice)||req.body?.vacationSignature!==conflict.signature)
          return res.status(409).json({ok:false,error:"Arbeit und Urlaub: bitte den Konflikt ausdrÃ¼cklich bestÃ¤tigen."});
        if(choice==="both"&&!conflict.canBoth)
          return res.status(409).json({ok:false,error:"Bitte zuerst getrennte, nicht Ã¼berlappende Arbeits- und UrlaubszeitblÃ¶cke erfassen."});
        if(choice==="both"||choice==="vacation"){
          const models=await readJson(WORKTIME_MODELS,[]);
          const target=payrollModel.schedule(models,master,date).targetMinutes;
          if(choice==="vacation"&&target<=0)return res.status(409).json({ok:false,error:"Kein Tagessoll eingetragen: Urlaub bitte zuerst im Zeitmodell prÃ¼fen."});
          if(choice==="both"&&conflict.vacationMinutes>Math.max(0,target-conflict.workMinutes))
            return res.status(409).json({ok:false,error:"Urlaubszeit ist grÃ¶ÃŸer als das verbleibende Tagessoll."});
        }
        release.vacationResolution={choice,signature:conflict.signature,reviewer,at:now};
      }else delete release.vacationResolution;
      await saveProjectSegments({employeeId:release.employeeId,employeeName:release.employeeName,date,segments:currentSegments,source:"day_release_shared"});
      await writeJson(TIME_EVENTS,events);
      await writeJson(DAY_RELEASES,releases);
      res.json({ok:true,release});
    } catch(error) {
      res.status(500).json({ok:false,error:String(error?.message||error)});
    }
  }));

  function dayControlReleaseForEmployee(releases, employee, date) {
    const employeeId=String(employee?.id||employee?.employeeId||"").trim();
    const fink=finkzeitPersonnelNumber(employee);
    return (releases||[]).find(row=>
      String(row.date)===String(date) &&
      (
        (fink && String(row.finkzeitPersonnelNumber||"")===fink) ||
        String(row.employeeId||"")===employeeId
      )
    )||null;
  }

  function dayControlMinutes(segment) {
    const from=minutesFromHM(segment?.from),to=minutesFromHM(segment?.to);
    return from===null||to===null||to<=from?0:to-from;
  }

  function dayControlSegmentKind(segment) {
    if(["pause","lunch"].includes(String(segment?.type||"")))return "break";
    const text=String(segment?.reason||segment?.jobName||segment?.absenceType||"")
      .normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
    const code=String(segment?.unproductiveCode||"");
    if(code==="930"||/zeitausgleich|(^|[^a-z])za([^a-z]|$)/.test(text))return "za";
    if(code==="900"||/(^|[^a-z])urlaub([^a-z]|$)/.test(text))return "vacation";
    return code==="901"||code==="911"||code==="904"||/sonderurlaub|krank/.test(text)?"absence":"work";
  }

  function dayControlSegmentLabel(segment, kind) {
    if(kind==="break")return segment?.type==="lunch"?"Mittag":"Pause";
    if(kind==="za")return "ZA Â· Zeitausgleich";
    if(kind==="vacation"||kind==="absence")return String(segment?.reason||segment?.jobName||segment?.absenceType||"Abwesenheit");
    const detail=String(segment?.reason||"").trim();
    return detail?`Arbeit Â· ${detail}`:"Arbeit";
  }

  function dayControlEmployeeModel(models, employee, {preferInferred=false}={}) {
    const directId=String(employee?.worktimeModelId||"").trim();
    const direct=(models||[]).find(row=>String(row?.id||"")===directId);
    const normalizedName=String(employee?.nickname||employee?.name||employee?.employeeName||"")
      .normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase();
    const inferredId=/\balex(?:ander)?\b/.test(normalizedName)?"office-alex":
      /\bjudith\b/.test(normalizedName)?"office-judith":
      /\bgeri\b|\bgerry\b/.test(normalizedName)?"office-geri":"";
    const inferred=(models||[]).find(row=>String(row?.id||"")===inferredId)||null;
    return preferInferred?(inferred||direct||null):(direct||inferred||null);
  }

  function dayControlNetRowMinutes(row) {
    const from=minutesFromHM(row?.from),to=minutesFromHM(row?.to);
    if(from===null||to===null||to<=from)return 0;
    const overlap=(start,end)=>{
      const a=minutesFromHM(start),b=minutesFromHM(end);
      return a===null||b===null||b<=a?0:Math.max(0,Math.min(to,b)-Math.max(from,a));
    };
    return Math.max(0,to-from-overlap(row?.pauseFrom,row?.pauseTo)-overlap(row?.lunchFrom,row?.lunchTo));
  }

  function dayControlPayrollSchedule(models, employee, date) {
    const model=dayControlEmployeeModel(models,employee);
    const parsed=new Date(`${date}T12:00:00`);
    if(!model||Number.isNaN(parsed.getTime()))return null;
    const weekday=parsed.getDay()===0?7:parsed.getDay();
    const factor=model.configured===true||model.officeModel||String(model.id)!=="krista-standard"?1:Math.max(0,Number(employee?.employmentPercent??employee?.employmentPercentage??employee?.workPercent??100)||0)/100;
    const targetRow=(model?.blocks?.finkTarget?.rows||[]).find(row=>(row?.days||[]).map(Number).includes(weekday));
    let targetMinutes=targetRow?dayControlNetRowMinutes(targetRow):0;
    let from=String(targetRow?.from||"");
    if(targetMinutes<=0){
      const month=parsed.getMonth()+1;
      const season=(model.seasons||[]).find(row=>(row.months||[]).map(Number).includes(month))||(model.seasons||[])[0]||null;
      const legacy=season?.weekdays?.[String(parsed.getDay())]||{};
      targetMinutes=Math.round(Number(legacy.payrollTargetHours??model.payrollTargetHoursWeekday??legacy.targetHours??0)*60);
      from=String(legacy.from||"07:00");
    }
    targetMinutes=Math.round(targetMinutes*factor);
    const fromMinutes=minutesFromHM(from);
    if(targetMinutes<=0||fromMinutes===null)return null;
    return {from,to:`${String(Math.floor((fromMinutes+targetMinutes)/60)).padStart(2,"0")}:${String((fromMinutes+targetMinutes)%60).padStart(2,"0")}`,minutes:targetMinutes,modelName:String(model.name||"Zeitmodell")};
  }

  function dayControlAutomaticTime(models, employee, date, segments, plannedAbsence) {
    if(plannedAbsence)return null;
    const model=dayControlEmployeeModel(models,employee,{preferInferred:true});
    const block=model?.blocks?.finkFixed;
    if(!model||block?.enabled!==true)return null;
    const parsed=new Date(`${date}T12:00:00`);
    if(Number.isNaN(parsed.getTime()))return null;
    const weekday=parsed.getDay()===0?7:parsed.getDay();
    const row=(block.rows||[]).find(candidate=>(candidate?.days||[]).map(Number).includes(weekday)&&candidate?.from&&candidate?.to)||null;
    if(!row)return null;
    const lunchMinutes=(segments||[]).filter(segment=>segment?.type==="lunch").reduce((sum,segment)=>sum+dayControlMinutes(segment),0);
    return {
      modelName:String(model.name||"Zeitmodell"),
      from:String(row.from),to:String(row.to),
      activityLabel:String(row.activityLabel||row.activityCode||"Automatische Zeit"),
      pauseMinutes:15,
      lunchMinutes,
      counted:false
    };
  }

  function employeeBelongsToDay(employee,date) {
    if(!employee||employee.active===false||employee.archived===true)return false;
    const day=String(date||"").slice(0,10);
    const start=String(employee.employmentStart||employee.entryDate||employee.startDate||"").slice(0,10);
    const end=String(employee.employmentEnd||employee.exitDate||employee.endDate||"").slice(0,10);
    if(start&&day<start)return false;
    if(end&&day>end)return false;
    return true;
  }

  async function buildDayControl(date) {
    const [employees,events,states,releases,assignments,controls,worktimeModels,closures]=await Promise.all([
      typeof readEmployees==="function"?readEmployees().catch(()=>[]):[],
      readJson(TIME_EVENTS,[]),readJson(STATES,{}),readJson(DAY_RELEASES,[]),
      readJson(ASSIGNMENTS,[]),readJson(DAY_CONTROLS,[]),readJson(WORKTIME_MODELS,[]),readJson(MONTH_CLOSURES,[])
    ]);
    const activeEmployees=(employees||[]).filter(employee=>employeeBelongsToDay(employee,date));
    const items=activeEmployees.map(employee=>{
      const employeeId=String(employee.id||employee.employeeId||"").trim();
      const employeeName=employeeEverydayName(employee)||employeeId;
      let segments=buildEditableSegments(events,employeeId,date,states[employeeId]||{});
      const plannedAbsence=employeeAbsenceForDay(assignments,employee,date);
      const release=dayControlReleaseForEmployee(releases,employee,date);
      const closed=closures.find(c=>String(c.employeeId)===employeeId&&c.month===date.slice(0,7));
      if(closed)segments=closed.days.find(d=>d.date===date)?.segments||[];
      const conflict=closed?null:vacationConflictFor(segments,plannedAbsence,release);
      segments=vacationPreview(segments,conflict);
      const recordedFullDayType=(segments||[]).map(segment=>dayControlSegmentKind(segment)).find(kind=>kind==="vacation"||kind==="za")||"";
      const fullDayType=closed?"":conflict ? (conflict.decision==="vacation"?"urlaub":"") : ["urlaub","za","feiertag"].includes(String(plannedAbsence?.type||""))
        ? String(plannedAbsence.type)
        : recordedFullDayType==="vacation"?"urlaub":recordedFullDayType;
      const payrollSchedule=fullDayType?dayControlPayrollSchedule(worktimeModels,employee,date):null;
      let scheduleWarning=vacationConflictMessage(conflict);
      if(fullDayType&&payrollSchedule){
        const label=fullDayType==="feiertag"?"Feiertag":fullDayType==="za"?"ZA Â· Zeitausgleich":"Urlaub";
        segments=[{type:"up",from:payrollSchedule.from,to:payrollSchedule.to,reason:label,absenceType:fullDayType,unproductiveCode:fullDayType==="za"?"930":fullDayType==="feiertag"?"904":"900"}];
      }else if(fullDayType){
        segments=[];
        scheduleWarning=`${fullDayType==="za"?"ZA":"Urlaub"}: Im Zeitmodell fehlen Sollstunden fÃ¼r diesen Tag.`;
      }else if(!closed&&!segments.length&&plannedAbsence){
        const type=String(plannedAbsence.type||"");
        const row=plannedAbsence.row||{};
        const reason=String(row.jobName||row.reason||row.note||type||"Abwesenheit");
        segments=[{type:"up",from:String(row.from||"07:00"),to:String(row.to||"14:48"),reason,absenceType:type,unproductiveCode:type==="krank"?"901":type==="sonderurlaub"?"911":""}];
      }
      const cleanSegments=segments.map(segment=>{
        const kind=dayControlSegmentKind(segment);
        return {from:String(segment.from||""),to:String(segment.to||""),kind,label:dayControlSegmentLabel(segment,kind),minutes:dayControlMinutes(segment)};
      }).filter(segment=>segment.from&&segment.to&&segment.minutes>0);
      const totals=cleanSegments.reduce((sum,segment)=>{const key=segment.kind==="vacation"?"absence":segment.kind;sum[key]+=segment.minutes;return sum;},{work:0,absence:0,za:0,break:0});
      const automatic=dayControlAutomaticTime(worktimeModels,employee,date,segments,plannedAbsence);
      return {
        employeeId,employeeName,
        released:Boolean(release?.released===true&&release?.returned!==true&&(!conflict||conflict.decision)),
        vacationConflict:conflict,
        returned:Boolean(release?.returned===true),
        returnedReason:String(release?.returnedReason||""),
        releasedAt:release?.releasedAt||null,
        segments:cleanSegments,automatic,totals,scheduleWarning
      };
    }).filter(item=>item.employeeId).sort((a,b)=>a.employeeName.localeCompare(b.employeeName,"de"));
    const control=(controls||[]).find(row=>String(row.date)===date)||null;
    const totals=items.reduce((sum,item)=>{sum.work+=item.totals.work;sum.absence+=item.totals.absence;sum.za+=item.totals.za;sum.break+=item.totals.break;return sum;},{work:0,absence:0,za:0,break:0});
    return {date,items,totals,allReleased:items.length>0&&items.every(item=>item.released),control};
  }

  app.get("/kristine/api/day-control/:date", async (req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const date=String(req.params.date||localDateISO()).slice(0,10);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return res.status(400).json({ok:false,error:"Datum fehlt."});
      res.json({ok:true,...await buildDayControl(date)});
    }catch(error){res.status(500).json({ok:false,error:String(error?.message||error)})}
  });

  app.put("/kristine/api/day-control/:date", async (req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const date=String(req.params.date||localDateISO()).slice(0,10);
      const reviewer=String(req.body?.reviewer||"Bettina / BÃ¼ro").trim().slice(0,120);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!reviewer)return res.status(400).json({ok:false,error:"Datum oder Kontrolle fehlt."});
      const overview=await buildDayControl(date);
      if(!overview.items.length)return res.status(409).json({ok:false,error:"FÃ¼r diesen Tag wurden keine Mitarbeiter gefunden."});
      if(!overview.allReleased)return res.status(409).json({ok:false,error:"Bitte zuerst alle Mitarbeiter prÃ¼fen und freigeben."});
      const controls=await readJson(DAY_CONTROLS,[]),now=new Date().toISOString();
      let control=controls.find(row=>String(row.date)===date);
      if(!control){control={id:`day_control_${date}`,date,createdAt:now};controls.push(control)}
      Object.assign(control,{confirmed:true,reviewer,confirmedAt:now,updatedAt:now,employeeIds:overview.items.map(item=>item.employeeId),employeeCount:overview.items.length,totals:overview.totals,returnedEmployeeId:"",returnedReason:""});
      await writeJson(DAY_CONTROLS,controls);
      res.json({ok:true,control});
    }catch(error){res.status(500).json({ok:false,error:String(error?.message||error)})}
  });

  app.post("/kristine/api/day-control/:date/return", serializedTimeMutation(async (req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const date=String(req.params.date||localDateISO()).slice(0,10);
      const employeeId=String(req.body?.employeeId||"").trim();
      if (await closedMonthFor(employeeId,date)) return res.status(409).json({ok:false,error:"Der Monat ist bereits abgeschlossen."});
      const reason=String(req.body?.reason||"Bitte Tageszeiten nochmals prÃ¼fen.").trim().slice(0,300);
      const returnedBy=String(req.body?.returnedBy||"Bettina / BÃ¼ro").trim().slice(0,120);
      if(!employeeId||!/^\d{4}-\d{2}-\d{2}$/.test(date))return res.status(400).json({ok:false,error:"Mitarbeiter oder Datum fehlt."});
      const employees=typeof readEmployees==="function"?await readEmployees().catch(()=>[]):[];
      const employee=findEmployeeMaster(employees,{employeeId});
      if(!employee)return res.status(404).json({ok:false,error:"Mitarbeiter nicht gefunden."});
      const releases=await readJson(DAY_RELEASES,[]);
      const release=dayControlReleaseForEmployee(releases,employee,date);
      if(!release?.released)return res.status(409).json({ok:false,error:"Dieser Mitarbeiter ist noch nicht freigegeben."});
      const now=new Date().toISOString();
      Object.assign(release,{returned:true,returnedAt:now,returnedBy,returnedReason:reason,updatedAt:now});
      const controls=await readJson(DAY_CONTROLS,[]);
      let control=controls.find(row=>String(row.date)===date);
      if(!control){control={id:`day_control_${date}`,date,createdAt:now};controls.push(control)}
      Object.assign(control,{confirmed:false,updatedAt:now,returnedEmployeeId:String(employee.id||employee.employeeId||employeeId),returnedEmployeeName:employeeEverydayName(employee)||employeeId,returnedReason:reason});
      await Promise.all([writeJson(DAY_RELEASES,releases),writeJson(DAY_CONTROLS,controls)]);
      res.json({ok:true,release,control});
    }catch(error){res.status(500).json({ok:false,error:String(error?.message||error)})}
  }));

  app.get("/kristine/api/job-reassignment/:jobId", async (req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    const jobId=String(req.params.jobId||"");
    try{
      const [events,archive,states,closures]=await Promise.all([
        readJson(TIME_EVENTS,[]),readJson(PROJECT_TIME_ARCHIVE,[]),readJson(STATES,{}),readJson(MONTH_CLOSURES,[]),
      ]);
      const days=new Map();
      for(const row of [...events.filter(row=>String(row.jobId||"")===jobId&&!row.detachedFromProject),...archive.filter(row=>row.segments?.some(segment=>segment.type==="work"&&String(segment.jobId)===jobId))]){
        if(row.employeeId&&/^\d{4}-\d{2}-\d{2}$/.test(row.date))days.set(row.employeeId+"|"+row.date,row);
      }
      const rows=[];
      for(const row of days.values()){
        const employeeId=String(row.employeeId),date=row.date;
        const closed=closures.some(item=>String(item.employeeId)===employeeId&&item.month===date.slice(0,7));
        const project=archive.find(item=>String(item.employeeId)===employeeId&&item.date===date);
        const segments=closed?(project?.segments||[]):buildEditableSegments(events,employeeId,date,states[employeeId]||{});
        const matched=segments.filter(segment=>segment.type==="work"&&String(segment.jobId)===jobId);
        if(matched.length)rows.push({employeeId,employeeName:row.employeeName||employeeId,date,segments:matched.map(({from,to})=>({from,to})),closed});
      }
      res.setHeader("Cache-Control","private, no-store");
      res.json({ok:true,rows});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)});}
  });

  app.get("/kristine/api/segments/:employeeId/:date", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    await startupReady;
    try {
      const employeeId = String(req.params.employeeId || "");
      const date = String(req.params.date || localDateISO()).slice(0, 10);
      const [events, states, corrections, releases] = await Promise.all([
        readJson(TIME_EVENTS, []), readJson(STATES, {}), readJson(DAY_CORRECTIONS, []), readJson(DAY_RELEASES, []),
      ]);
      const closed = await closedMonthFor(employeeId,date);
      const archive = req.query?.scope === "project" ? await readJson(PROJECT_TIME_ARCHIVE,[]) : [];
      const project = archive.find(row => String(row.employeeId) === employeeId && row.date === date);
      const segments = project && (closed || !events.some(row => String(row.employeeId) === employeeId && row.date === date && row.jobId)) ? project.segments : closed ? (closed.days.find(row => row.date === date)?.segments || []) : buildEditableSegments(events, employeeId, date, states[employeeId] || {});
      const correction = corrections.find(row => String(row.employeeId) === employeeId && String(row.date) === date) || null;
      const release = releases.find(row => row?.released === true && String(row.employeeId) === employeeId && String(row.date) === date) || null;
      res.json({
        ok: true,
        released:Boolean(release&&release.returned!==true),
        timeSeparated:Boolean(closed),
        monthClosed:Boolean(closed),
        closedAt:closed?.closedAt || null,
        releasedAt:release?.releasedAt || null,
        segments,
        originalSegments: closed && !project ? segments : correction?.originalSegments || segments,
        correction: correction && !(closed && !project) ? {
          reason: correction.reason || "",
          earlyStartConfirmed:correction.earlyStartConfirmed===true,
          note: correction.note || "",
          updatedAt: correction.updatedAt || null,
          updatedBy: correction.updatedBy || "BÃ¼ro",
          history: Array.isArray(correction.history) ? correction.history.slice(-20) : [],
        } : null,
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error?.message || error) });
    }
  });


  async function monthlyContext() {
    const [employees,models,events,states,releases,assignments,corrections,closures,holidays,reopenings] = await Promise.all([
      typeof readEmployees==="function"?readEmployees():[],readJson(WORKTIME_MODELS,[]),readJson(TIME_EVENTS,[]),
      readJson(STATES,{}),readJson(DAY_RELEASES,[]),readJson(ASSIGNMENTS,[]),readJson(PAYROLL_CORRECTIONS,[]),
      readJson(MONTH_CLOSURES,[]),readJson(path.join(dataDir,"_system","holidays.json"),[]),readJson(MONTH_REOPENINGS,[])
    ]);
    return {employees,models,events,states,releases,assignments,corrections,closures,holidays,reopenings};
  }
  function payrollUndoSteps(row) {
    const steps=[];
    for(const entry of row?.history||[]){
      if(row.undoResetAt && entry.at<row.undoResetAt)continue;
      if(entry.undo)steps.pop();
      else if(Array.isArray(entry.before)){
        steps.push(entry);
        if(steps.length>3)steps.shift();
      }
    }
    return steps;
  }
  function payrollUndoVersion(row){return row ? row.updatedAt+":"+row.history.length : "";}
  function monthlyDay(context,employee,date) {
    const employeeId=String(employee.id||employee.employeeId),schedule=payrollModel.schedule(context.models,employee,date);
    const closed=context.closures.find(r=>r.employeeId===employeeId&&r.month===date.slice(0,7));
    const correction=context.corrections.find(r=>r.employeeId===employeeId&&r.date===date);
    const original=buildEditableSegments(context.events,employeeId,date,context.states[employeeId]||{});
    const absence=employeeAbsenceForDay(context.assignments,employee,date);
    const holiday=context.holidays.find(h=>String(h.date)===date);
    const release=dayControlReleaseForEmployee(context.releases,employee,date);
    const office=schedule.model?.officeModel||String(schedule.model?.id||"").startsWith("office-");
    const conflict=closed?null:vacationConflictFor(original,absence,release);
    let segments=vacationPreview(original,conflict),source="Buchungen",automatic=false;
    if(schedule.fixedSegments!==null&&employeeBelongsToDay(employee,date)&&!conflict){
      segments=schedule.fixedSegments;automatic=true;source="Fixe Lohnzeit Â· "+schedule.model.name;
    }
    const confirmedOctoberSick=monthBalances.personnelNumber(employee)==="276"&&["2026-10-12","2026-10-13"].includes(date);
    const type=conflict?(conflict.decision==="vacation"?"urlaub":""):holiday?"feiertag":absence?assignmentAbsenceType(absence):confirmedOctoberSick?"krank":"";
    const paidOrZa=["feiertag","urlaub","krank","za"].includes(type);
    const hasWork=segments.some(segment=>segment.type==="work");
    if(employeeBelongsToDay(employee,date)&&type&&((schedule.fixedSegments!==null)||(paidOrZa&&!hasWork)||conflict?.decision==="vacation")){
      automatic=true;
      const code={urlaub:"900",krank:"901",feiertag:"904",za:"930",arzt:"902",sonderurlaub:"911"}[type]||"";
      const label=holiday?.name||{urlaub:"Urlaub",krank:"Krank",feiertag:"Feiertag",za:"Zeitausgleich",arzt:"Arzt",sonderurlaub:"Sonderurlaub"}[type]||String(absence?.jobName||"Abwesenheit");
      const from=segments[0]?.from||"07:00",start=minutesFromHM(from),minutes=schedule.targetMinutes;
      segments=minutes>0?[{id:"absence_"+date,type:"up",from,to:payrollModel.hm(start+minutes),reason:label,absenceType:type,unproductiveCategory:type==="urlaub"?"vacation":type==="krank"?"sick":"other",unproductiveCode:code}]:[];
      source=label+" Â· "+schedule.model.name;
    }
    const closedDay=closed?.report?.days?.find(d=>d.date===date);
    let trainingTargetMinutes=closedDay?.trainingTargetMinutes || 0;
    if(type==="schulung" && employeeBelongsToDay(employee,date) && !correction && !closed){
      if(original.some(payrollModel.isPaidSegment)){
        segments=original;
        automatic=false;
        source="Buchungen";
      }else if(schedule.targetMinutes>0 && !absence.row.from && !absence.row.to && !absence.row.startTime && !absence.row.endTime){
        // A day-only assignment carries a duration; it does not supply clock-in/out times.
        segments=[];
        trainingTargetMinutes=schedule.targetMinutes;
        automatic=true;
        source="Schulung Â· Tagessoll";
      }
    }
    if(conflict&&!conflict.decision)source="Arbeit / Urlaub â€“ KlÃ¤rung erforderlich";
    if(correction){
      segments=vacationPreview(correction.segments,conflict);
      source="Lohnzeit korrigiert";
      automatic ||= schedule.fixedSegments !== null || context.reopenings.some(r=>r.employeeId===employeeId&&r.month===date.slice(0,7));
    }
    if(!office&&!closed&&!correction?.pauseRemovalReason)segments=payrollModel.withMorningPause(segments);
    if(!closed && date==="2026-11-17" && monthBalances.personnelNumber(employee)==="139" &&
       schedule.targetMinutes===468 && payrollModel.isConfirmedTrainingTemplate(segments)){
      segments=[];trainingTargetMinutes=schedule.targetMinutes;automatic=true;
      source="Schulung Â· bestÃ¤tigtes Tagessoll";
    }
    if(closed){segments=closed.days.find(d=>d.date===date)?.segments||[];source="Abgeschlossen";automatic=true}
    segments=segments.map(segment=>payrollModel.isTimeOffInLieu(segment) && String(segment.unproductiveCode)!=="930"
      ? {...segment,unproductiveCode:"930"} : segment);
    const targetMinutes=closedDay?.targetMinutes??(employeeBelongsToDay(employee,date)?schedule.targetMinutes:0);
    return {date,employeeId,segments,vacationConflict:conflict,trainingTargetMinutes,originalSegments:original,released:automatic||Boolean(release?.released&&!release.returned),monthClosed:Boolean(closed),closedAt:closed?.closedAt||null,targetMinutes,regularWeekMinutes:schedule.regularWeekMinutes,contractOvertimeWeekMinutes:schedule.contractOvertimeWeekMinutes,modelName:closed?.report?.modelLabel||schedule.model?.name||"Zeitmodell",modelId:schedule.model?.id||"",payrollFixed:schedule.fixedSegments!==null||context.reopenings.some(r=>r.employeeId===employeeId&&r.month===date.slice(0,7)),payrollAutomatic:automatic,source,workingMinutes:trainingTargetMinutes || payrollModel.workMinutes(segments),correction:correction?{history:correction.history,reason:correction.reason,undoCount:closed?0:payrollUndoSteps(correction).length,undoVersion:payrollUndoVersion(correction)}:null};
  }
  function monthCorrection(context, employeeId, month, days, balances) {
    const reopening = context.reopenings.findLast(row => row.employeeId === employeeId && row.month === month);
    if (!reopening) return null;
    const block = ({type,from,to,unproductiveCode,reason}) => ({type,from,to,code:String(unproductiveCode||""),reason:reason||""});
    const previous = new Map((reopening.previousClosure.days || []).map(day => [day.date, day.segments]));
    const changes = days.flatMap(day => {
      const before = (previous.get(day.date) || []).map(block);
      const after = day.segments.map(block);
      return JSON.stringify(before) === JSON.stringify(after) ? [] : [{date:day.date,before,after}];
    });
    const previousBalances = reopening.previousClosure.report?.balances || {};
    const balanceChanges = ["newTime","newVacation","z10","z50"].flatMap(key => {
      const before = previousBalances[key] ?? null, after = balances?.[key] ?? null;
      return before === after ? [] : [{key,before,after}];
    });
    const revision = require("node:crypto").createHash("sha256")
      .update(JSON.stringify([reopening.id,changes,balanceChanges])).digest("hex");
    return {changes,balanceChanges,revision};
  }

  function leaveMinutes(segments){
    return segments.filter(s=>s.type==="up" && (String(s.unproductiveCode)==="900" || s.absenceType==="urlaub" || s.unproductiveCategory==="vacation"))
      .reduce((total,s)=>total+Math.max(0,minutesFromHM(s.to)-minutesFromHM(s.from)),0);
  }
  function plannedVacation(context,employee,today) {
    const end=new Date(today+"T12:00:00Z");
    end.setUTCMonth(end.getUTCMonth()+6);
    const until=end.toISOString().slice(0,10);
    const holidays=new Set(context.holidays.map(h=>h.date));
    const dates=new Set();
    for(const row of context.assignments){
      const date=String(row.date||row.day||"").slice(0,10);
      if(date<today || date>until || holidays.has(date))continue;
      if(employeeAbsenceForDay([row],employee,date)?.type==="urlaub")dates.add(date);
    }
    const plan={days:0,dates:[]};
    for(const date of [...dates].sort()){
      const minutes=payrollModel.schedule(context.models,employee,date).targetMinutes;
      if(!minutes || !employeeBelongsToDay(employee,date))continue;
      const unit=vacationBasis(employee,date,context.models).unit;
      plan.days+=vacationDebit(minutes,minutes,unit);
      plan.dates.push(date);
    }
    return plan;
  }
  function payrollBalanceTotals(days,basis){
    return days.reduce((a,d)=>{
      const paid=d.released?d.segments.filter(payrollModel.isPaidSegment):[];
      const duration=s=>Math.max(0,minutesFromHM(s.to)-minutesFromHM(s.from));
      a.balanceMinutes+=(d.trainingTargetMinutes || paid.reduce((n,s)=>n+duration(s),0))-d.targetMinutes;
      a.vacation+=vacationDebit(d.targetMinutes,leaveMinutes(paid),basis.unit);
      return a;
    },{balanceMinutes:0,vacation:0});
  }
  function payrollSurcharges(context,employee,from,to){
    const start=new Date(from+"T12:00:00Z");
    start.setUTCDate(start.getUTCDate()-(start.getUTCDay()+6)%7);
    const days=[];
    for(let d=start;d<=new Date(to+"T12:00:00Z");d.setUTCDate(d.getUTCDate()+1)){
      const date=d.toISOString().slice(0,10),day=monthlyDay(context,employee,date);
      if(!day.released&&(day.targetMinutes>0||day.segments.length))return null;
      if(day.modelId.startsWith("office-")||day.contractOvertimeWeekMinutes>0)return null;
      const monday=new Date(d);monday.setUTCDate(monday.getUTCDate()-(monday.getUTCDay()+6)%7);
      let weeklyTarget=0;
      for(let offset=0;offset<7;offset++){const weekDay=new Date(monday);weekDay.setUTCDate(weekDay.getUTCDate()+offset);weeklyTarget+=payrollModel.schedule(context.models,employee,weekDay.toISOString().slice(0,10)).targetMinutes;}
      if(weeklyTarget!==2340)return null;
      days.push({date,minutes:day.workingMinutes});
    }
    return monthBalances.weeklySurcharges(days,from,to);
  }
  app.get("/kristine/api/monthly-days/:employeeId",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const from=String(req.query?.from||""),to=String(req.query?.to||"");
      if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to||(new Date(to)-new Date(from))/86400000>370)return res.status(400).json({ok:false,error:"Zeitraum prÃ¼fen (maximal 12 Monate)."});
      const context=await monthlyContext(),employee=context.employees.find(e=>String(e.id||e.employeeId)===String(req.params.employeeId));
      if(!employee)return res.status(404).json({ok:false,error:"Mitarbeiter nicht gefunden."});
      const days=[];
      for(let d=new Date(from+"T12:00:00Z");d<=new Date(to+"T12:00:00Z");d.setUTCDate(d.getUTCDate()+1))days.push(monthlyDay(context,employee,d.toISOString().slice(0,10)));
      const basis=vacationBasis(employee,to,context.models);
      const entitlement=vacationEntitlement(employee,to,basis);
      for(const day of days){
        const paidLeave=day.released ? leaveMinutes(day.segments) : 0;
        day.vacationDays=vacationDebit(day.targetMinutes,paidLeave,basis.unit);
      }
      const totals=payrollBalanceTotals(days,basis);
      const month=from.slice(0,7), last=new Date(month+"-01T12:00:00Z");last.setUTCMonth(last.getUTCMonth()+1,0);
      const yesterday=new Date(localDateISO()+"T12:00:00Z");yesterday.setUTCDate(yesterday.getUTCDate()-1);
      const through=[last.toISOString().slice(0,10),yesterday.toISOString().slice(0,10)].sort()[0];
      const fixed=context.closures.find(r=>String(r.employeeId)===String(req.params.employeeId)&&r.month===month);
      const adjustments=await readJson(MONTH_BALANCE_ADJUSTMENTS,[]);
      const balances=from===month+"-01"&&to===through?(fixed?.report?.balances||monthBalances.calculate(employee,month,context.closures,totals,entitlement,payrollSurcharges(context,employee,from,to),adjustments,await readJson(ZA_OLD_LEDGER,[]),basis)):null;
      const correction = !fixed && to === last.toISOString().slice(0,10) && from === month+"-01"
        ? monthCorrection(context,String(req.params.employeeId),month,days,balances) : null;
      res.json({ok:true,days,vacationEntitlement:entitlement,plannedVacation:plannedVacation(context,employee,localDateISO()),balances,correction});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  });
  app.put("/kristine/api/monthly-payroll/:employeeId/:date",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const employeeId=String(req.params.employeeId),date=String(req.params.date);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date>=localDateISO())return res.status(400).json({ok:false,error:"Nur vergangene Tage bearbeiten."});
      if(await closedMonthFor(employeeId,date))return res.status(409).json({ok:false,error:"Monat abgeschlossen â€“ Stunden gesperrt. Zuerst ausdrÃ¼cklich mit BegrÃ¼ndung wieder Ã¶ffnen."});
      const context=await monthlyContext(),employee=context.employees.find(e=>String(e.id||e.employeeId)===employeeId);
      if(!employee)return res.status(404).json({ok:false,error:"Mitarbeiter nicht gefunden."});
      const by=String(req.body?.correctedBy||"Bettina / BÃ¼ro").slice(0,120);
      let row=context.corrections.find(r=>r.employeeId===employeeId&&r.date===date);
      const now=new Date().toISOString();
      if(req.body?.undoVersion){
        const step=payrollUndoSteps(row).at(-1);
        if(!step||payrollUndoVersion(row)!==req.body.undoVersion)return res.status(409).json({ok:false,error:"RÃ¼ckgÃ¤ngig-Stand hat sich geÃ¤ndert. Bitte die Ansicht neu laden."});
        const reason="Lohnzeitkorrektur rÃ¼ckgÃ¤ngig gemacht";
        row.history.push({at:now,by,reason,before:row.segments,after:step.before,beforePauseRemovalReason:row.pauseRemovalReason||"",undo:true});
        Object.assign(row,{segments:step.before,pauseRemovalReason:step.beforePauseRemovalReason||"",reason,updatedAt:now,updatedBy:by});
        await writeJson(PAYROLL_CORRECTIONS,context.corrections);
        return res.json({ok:true,segments:monthlyDay(context,employee,date).segments});
      }
      const reason=String(req.body?.reason||"").trim().slice(0,300);
      if(reason.length<5)return res.status(400).json({ok:false,error:"Bitte einen nachvollziehbaren Ã„nderungsgrund eingeben."});
      if(!Array.isArray(req.body?.segments))return res.status(400).json({ok:false,error:"ZeitblÃ¶cke fehlen."});
      const segments=req.body.segments.map((r,i)=>({id:String(r.id||"payroll_"+Date.now()+"_"+i),type:r.type,from:String(r.from||""),to:String(r.to||""),reason:String(r.reason||"").slice(0,140),unproductiveCategory:String(r.unproductiveCategory||"").slice(0,40),unproductiveCode:String(r.unproductiveCode||"").slice(0,12),absenceType:String(r.absenceType||"").slice(0,40),jobId:"",jobName:""})).sort((a,b)=>String(a.from).localeCompare(String(b.from)));
      for(let i=0;i<segments.length;i++){
        const r=segments[i],a=payrollModel.minute(r.from),b=payrollModel.minute(r.to);
        if(!["work","up","lunch","pause"].includes(r.type)||a===null||b===null||b<=a||(i&&payrollModel.minute(segments[i-1].to)>a))return res.status(400).json({ok:false,error:"ZeitblÃ¶cke sind ungÃ¼ltig oder Ã¼berschneiden sich."});
      }
      const before=monthlyDay(context,employee,date).segments;
      const requestedPauseRemoval=req.body?.pauseRemovalReason;
      const beforePauseRemovalReason=row?.pauseRemovalReason||"";
      const pauseRemovalReason=typeof requestedPauseRemoval==="string"?requestedPauseRemoval.trim().slice(0,300):beforePauseRemovalReason;
      if(typeof requestedPauseRemoval==="string"&&pauseRemovalReason.length<5)return res.status(400).json({ok:false,error:"Bitte begrÃ¼nden, warum die Morgenpause entfÃ¤llt."});
      if(!row){row={employeeId,date,history:[]};context.corrections.push(row)}
      row.history.push({at:now,by,reason,before,after:segments,beforePauseRemovalReason,pauseRemovalReason});Object.assign(row,{segments,pauseRemovalReason,reason,updatedAt:now,updatedBy:by});
      await writeJson(PAYROLL_CORRECTIONS,context.corrections);
      res.json({ok:true,segments:monthlyDay(context,employee,date).segments,history:row.history});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  }));


  app.post("/kristine/api/month-reopen",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const employeeId=String(req.body?.employeeId||""),month=String(req.body?.month||""),
        reason=String(req.body?.reason||"").trim().slice(0,500),reviewer=String(req.body?.reviewer||"").trim().slice(0,120);
      if(!employeeId||!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||reason.length<5||!reviewer||req.body?.acknowledge!==true)return res.status(400).json({ok:false,error:"WiederÃ¶ffnung ausdrÃ¼cklich bestÃ¤tigen und mit Name sowie nachvollziehbarer BegrÃ¼ndung protokollieren."});
      const closures=await readJson(MONTH_CLOSURES,[]),closed=closures.find(r=>r.employeeId===employeeId&&r.month===month);
      if(!closed)return res.status(409).json({ok:false,error:"Dieser Mitarbeiter-Monat ist nicht abgeschlossen."});
      const history=await readJson(MONTH_REOPENINGS,[]),corrections=await readJson(PAYROLL_CORRECTIONS,[]),now=new Date().toISOString();
      const audit={id:"reopen_"+Date.now(),employeeId,month,reason,reviewer,reopenedAt:now,previousClosure:closed};
      history.push(audit);
      // Seed only fixed payroll times. Subsequent payroll corrections never rewrite project history.
      for(const day of closed.days||[]){
        const segments=day.segments||[],existing=corrections.find(r=>r.employeeId===employeeId&&r.date===day.date);
        if(existing)Object.assign(existing,{segments,reason,updatedAt:now,updatedBy:reviewer,undoResetAt:now});
        else corrections.push({employeeId,date:day.date,segments,reason,updatedAt:now,updatedBy:reviewer,history:[]});
      }
      await writeJson(MONTH_REOPENINGS,history);
      await writeJson(PAYROLL_CORRECTIONS,corrections);
      // Unlock last: any earlier failure keeps the original closure in force.
      await writeJson(MONTH_CLOSURES,closures.filter(r=>r!==closed));
      res.json({ok:true,employeeId,month,reopenedAt:now});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  }));

  app.post("/kristine/api/month-balance-adjustment",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const body=req.body||{},month=String(body.month||""),employeeId=String(body.employeeId||""),kind=String(body.kind||"");
      const timeHours=Number(body.timeHours||0),vacationDays=Number(body.vacationDays||0),reason=String(body.reason||"").trim().slice(0,500);
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month<"2026-11"||month>localDateISO().slice(0,7)||!["correction","transfer"].includes(kind)||!reason||!Number.isFinite(timeHours)||!Number.isFinite(vacationDays)||Math.abs(timeHours)>1000||Math.abs(vacationDays)>100||(!timeHours&&!vacationDays))return res.status(400).json({ok:false,error:"Monat, Stunden/Tage und Begruendung pruefen."});
      const employees=await readEmployees(),employee=employees.find(e=>String(e.id||e.employeeId)===employeeId);
      if(!employee)return res.status(404).json({ok:false,error:"Mitarbeiter nicht gefunden."});
      const closures=await readJson(MONTH_CLOSURES,[]);
      if(closures.some(r=>String(r.employeeId)===employeeId&&r.month===month))return res.status(409).json({ok:false,error:"Monat abgeschlossen. Zuerst mit Begruendung wieder oeffnen."});
      const rows=await readJson(MONTH_BALANCE_ADJUSTMENTS,[]),id=String(body.id||"");
      if(!id||id.length>100)return res.status(400).json({ok:false,error:"Buchungs-ID fehlt."});
      const basis=vacationBasis(employee,month+"-01",await readJson(WORKTIME_MODELS,[]));
      if(!rows.some(r=>r.id===id))await writeJson(MONTH_BALANCE_ADJUSTMENTS,[...rows,{id,month,employeeId,kind,timeHours,vacationDays,vacationUnit:basis.unit,vacationWorkdayMinutes:basis.averageWorkdayMinutes,reason,createdAt:new Date().toISOString()}]);
      res.json({ok:true});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  }));

  app.get("/kristine/api/month-closures", async (req,res) => {
    if (!requireAdmin(req,res)) return;
    const closures = await readJson(MONTH_CLOSURES,[]);
    res.json({ok:true,closures:closures.filter(row => !req.query?.month || row.month === req.query.month)});
  });

  app.post("/kristine/api/month-close", serializedTimeMutation(async (req,res) => {
    if (!requireAdmin(req,res)) return;
    await startupReady;
    try {
      const month = String(req.body?.month || "");
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ok:false,error:"Monat prÃ¼fen."});
      const from = `${month}-01`, end = new Date(`${from}T12:00:00Z`);
      end.setUTCMonth(end.getUTCMonth()+1,0);
      const to = end.toISOString().slice(0,10);
      if (to >= localDateISO()) return res.status(400).json({ok:false,error:"Nur vollstÃ¤ndig vergangene Monate kÃ¶nnen abgeschlossen werden."});
      const people = Array.isArray(req.body?.people) ? req.body.people : [];
      if (!people.length) return res.status(400).json({ok:false,error:"Mindestens einen Mitarbeiter auswÃ¤hlen."});
      const [closures,events,states,releases,employees,assignments] = await Promise.all([
        readJson(MONTH_CLOSURES,[]),readJson(TIME_EVENTS,[]),readJson(STATES,{}),readJson(DAY_RELEASES,[]),
        typeof readEmployees === "function" ? readEmployees() : [],readJson(ASSIGNMENTS,[])
      ]);
      const payrollContext=await monthlyContext();
      const created = [], pendingProjects = [];
      for (const person of people) {
        const employeeId = String(person.employeeId || "");
        const employee = employees.find(row => String(row.id || row.employeeId) === employeeId);
        if (!employee) return res.status(400).json({ok:false,error:"Mitarbeiter nicht gefunden."});
        if (closures.some(row => row.month === month && row.employeeId === employeeId) || created.some(row => row.employeeId === employeeId)) continue;
        const days = [];
        for (let d = new Date(`${from}T12:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate()+1)) {
          const date = d.toISOString().slice(0,10);
          const payrollDay=monthlyDay(payrollContext,employee,date);
          if(payrollDay.vacationConflict&&!payrollDay.vacationConflict.decision)return res.status(409).json({ok:false,error:`${employee.name||employeeId}: Arbeit/Urlaub am ${date} zuerst klÃ¤ren.`});
          const segments=payrollDay.segments;
          if (!payrollDay.payrollAutomatic && segments.length && (!dayControlReleaseForEmployee(releases,employee,date)?.released || dayControlReleaseForEmployee(releases,employee,date)?.returned)) {
            return res.status(409).json({ok:false,error:`${employee.name || employeeId}: ${date} ist noch nicht freigegeben.`});
          }
          if (segments.some(row => !row.to || minutesFromHM(row.to) <= minutesFromHM(row.from))) return res.status(409).json({ok:false,error:`${employee.name || employeeId}: ${date} enthÃ¤lt offene oder ungÃ¼ltige Zeiten.`});
          const employeeName = String(employee.name || employeeId);
          if(!payrollContext.reopenings.some(r=>r.employeeId===employeeId&&r.month===month))pendingProjects.push({employeeId,employeeName,date,segments:buildEditableSegments(events,employeeId,date,states[employeeId]||{}),source:"month_close"});
          const frozenEvents = eventsForEmployeeSegments({employeeId,employeeName,date,segments});
          days.push({employeeId,date,events:frozenEvents,segments:buildEditableSegments(frozenEvents,employeeId,date,{})});
        }
        const reportDays = Array.isArray(person.days) ? person.days : [];
        const reportedByDate = new Map(reportDays.map(row => [row.date,row]));
        if (reportDays.length !== days.length || reportedByDate.size !== days.length || days.some(day => !reportedByDate.has(day.date))) {
          return res.status(400).json({ok:false,error:"Die vollstÃ¤ndige MonatsÃ¼bersicht zuerst neu aufbauen."});
        }
        for (const day of days) {
          const payrollDay=monthlyDay(payrollContext,employee,day.date);
          const reportedDay=reportedByDate.get(day.date);
          reportedDay.trainingTargetMinutes=payrollDay.trainingTargetMinutes;
          const actual = payrollDay.trainingTargetMinutes || day.segments.filter(payrollModel.isPaidSegment).reduce((sum,row) => sum + minutesFromHM(row.to) - minutesFromHM(row.from),0);
          const reportedActual = Number(reportedByDate.get(day.date).actualMinutes);
          const release = dayControlReleaseForEmployee(releases,employee,day.date);
          const paidAbsence = actual === 0 && reportedActual > 0 && employeeAbsenceForDay(assignments,employee,day.date) && release?.released && !release.returned;
          if (!Number.isFinite(reportedActual) || reportedActual < 0 || (reportedActual !== actual && !paidAbsence)) {
            return res.status(409).json({ok:false,error:`${employee.name || employeeId}: Die Zeiten am ${day.date} wurden geÃ¤ndert. MonatsÃ¼bersicht neu aufbauen.`});
          }
        }
        const reportedTotal = reportDays.reduce((sum,row) => sum + Number(row.actualMinutes || 0),0);
        if (!Number.isFinite(reportedTotal) || Number(person.totals?.actualMinutes) !== reportedTotal) return res.status(400).json({ok:false,error:"Die Monatssumme stimmt nicht. MonatsÃ¼bersicht neu aufbauen."});
        const basis=vacationBasis(employee,to,payrollContext.models);
        person.balances=monthBalances.calculate(employee,month,closures,payrollBalanceTotals(days.map(d=>monthlyDay(payrollContext,employee,d.date)),basis),vacationEntitlement(employee,to,basis),payrollSurcharges(payrollContext,employee,from,to),await readJson(MONTH_BALANCE_ADJUSTMENTS,[]),await readJson(ZA_OLD_LEDGER,[]),basis);
        const correction = monthCorrection(payrollContext,employeeId,month,days.map(day=>monthlyDay(payrollContext,employee,day.date)),person.balances);
        if (correction && req.body?.correctionRevision !== correction.revision) return res.status(409).json({ok:false,error:"Korrektur bitte neu laden, prÃ¼fen und bestÃ¤tigen."});
        created.push({month,employeeId,employeeName:employee.name || employeeId,from,to,closedAt:new Date().toISOString(),days,report:person,...(correction?{correction}:{})});
      }
      // Validate all employees first. Failed closing never closes a partial selection.
      for (const row of pendingProjects) await saveProjectSegments(row);
      await writeJson(MONTH_CLOSURES,[...closures,...created]);
      await writeJson(TIME_EVENTS,events);
      res.json({ok:true,month,closures:[...closures,...created].filter(row => row.month === month)});
    } catch(error) {res.status(500).json({ok:false,error:String(error?.message || error)});}
  }));

  app.post("/kristine/api/monthly-report.pdf", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const closures = await readJson(MONTH_CLOSURES,[]);
      const people = (Array.isArray(req.body?.people) ? req.body.people : []).map(person =>
        (()=>{const fixed=closures.find(row=>row.employeeId===String(person.employeeId)&&row.from===req.body?.from&&row.to===req.body?.to);return fixed?{...fixed.report,balances:fixed.report.balances||person.balances,monthClosed:true}:person})());
      if (!people.length) return res.status(400).json({ ok:false, error:"Mindestens einen Mitarbeiter auswÃ¤hlen." });
      const pdf = await createKriszeitMonthlyPdf({
        company: "Farben Krista GmbH & Co KG, 6820 Frastanz",
        from: String(req.body?.from || "").slice(0, 10),
        to: String(req.body?.to || "").slice(0, 10),
        people,
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", "inline; filename=Kriszeit_Monatsuebersicht.pdf");
      res.send(pdf);
    } catch (error) {
      res.status(500).json({ ok:false, error:String(error?.message || error) });
    }
  });

  function normalizeZaOldEntry(row = {}) {
    return {
      id:String(row.id || ""), employeeId:String(row.employeeId || ""), employeeName:String(row.employeeName || ""),
      date:String(row.date || "").slice(0,10), minutes:Math.round(Number(row.minutes) || 0),
      type:row.type === "payout" ? "payout" : "monthly_transfer",
      from:String(row.from || "").slice(0,10), to:String(row.to || "").slice(0,10),
      note:String(row.note || "").slice(0,300), createdAt:String(row.createdAt || ""), updatedAt:String(row.updatedAt || ""),
    };
  }
  function zaOldBalances(entries) {
    const balances = {};
    for (const row of entries) balances[row.employeeId] = (balances[row.employeeId] || 0) + Number(row.minutes || 0);
    return balances;
  }
  app.get("/kristine/api/za-old-ledger", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const entries = (await readJson(ZA_OLD_LEDGER, [])).map(normalizeZaOldEntry).sort((a,b)=>String(b.date).localeCompare(String(a.date)) || String(b.createdAt).localeCompare(String(a.createdAt)));
      res.json({ok:true, entries, balances:zaOldBalances(entries)});
    } catch(error) { res.status(500).json({ok:false,error:String(error?.message || error)}); }
  });
  app.post("/kristine/api/za-old-ledger/monthly-transfer", serializedTimeMutation(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const from=String(req.body?.from||"").slice(0,10),to=String(req.body?.to||"").slice(0,10),people=Array.isArray(req.body?.people)?req.body.people:[];
      if(!from||!to||from>to)return res.status(400).json({ok:false,error:"Zeitraum prÃ¼fen."});
      const entries=(await readJson(ZA_OLD_LEDGER,[])).map(normalizeZaOldEntry),now=new Date().toISOString();
      for(const person of people){
        const employeeId=String(person.employeeId||"").trim(),minutes=Math.max(0,Math.round(Number(person.minutes)||0));
        if(!employeeId||!minutes)continue;
        const key=`monthly:${employeeId}:${from}:${to}`;
        let row=entries.find(item=>item.id===key);
        if(!row){row={id:key,employeeId,employeeName:String(person.employeeName||employeeId),type:"monthly_transfer",date:to,from,to,minutes,note:"Aus MonatsÃ¼bersicht in ZA alt Ã¼bertragen",createdAt:now,updatedAt:now};entries.push(row)}
        else Object.assign(row,{employeeName:String(person.employeeName||row.employeeName),minutes,date:to,from,to,updatedAt:now});
      }
      await writeJson(ZA_OLD_LEDGER,entries);
      res.json({ok:true,entries,balances:zaOldBalances(entries)});
    }catch(error){res.status(400).json({ok:false,error:String(error?.message||error)})}
  }));
  app.post("/kristine/api/za-old-ledger/transfer-balance",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const body=req.body||{},month=String(body.month||""),employeeId=String(body.employeeId||""),minutes=Math.round(Number(body.minutes)||0),id=String(body.id||"");
      if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month<"2026-11"||month>=localDateISO().slice(0,7)||minutes<=0||minutes>60000||!id||id.length>100)return res.status(400).json({ok:false,error:"Vergangenen Monat, Mitarbeiter und Stunden pruefen."});
      const context=await monthlyContext(),employee=context.employees.find(e=>String(e.id||e.employeeId)===employeeId);
      if(!employee)return res.status(404).json({ok:false,error:"Mitarbeiter nicht gefunden."});
      if(context.closures.some(r=>String(r.employeeId)===employeeId&&r.month===month))return res.status(409).json({ok:false,error:"Monat abgeschlossen. Zuerst mit Begruendung wieder oeffnen."});
      const entries=(await readJson(ZA_OLD_LEDGER,[])).map(normalizeZaOldEntry);
      if(entries.some(r=>r.id===id))return res.json({ok:true,entries,balances:zaOldBalances(entries)});
      const from=month+"-01",end=new Date(from+"T12:00:00Z");end.setUTCMonth(end.getUTCMonth()+1,0);
      const to=end.toISOString().slice(0,10),days=[];
      for(let d=new Date(from+"T12:00:00Z");d<=end;d.setUTCDate(d.getUTCDate()+1)){
        const day=monthlyDay(context,employee,d.toISOString().slice(0,10));
        if(!day.released&&(day.targetMinutes>0||day.segments.length))return res.status(409).json({ok:false,error:"Zuerst alle Tage des Monats kontrollieren."});
        days.push(day);
      }
      const basis=vacationBasis(employee,to,context.models);
      const b=monthBalances.calculate(employee,month,context.closures,payrollBalanceTotals(days,basis),vacationEntitlement(employee,to,basis),payrollSurcharges(context,employee,from,to),await readJson(MONTH_BALANCE_ADJUSTMENTS,[]),entries,basis);
      if(b.newTime==null||minutes/60>b.newTime+0.000001)return res.status(400).json({ok:false,error:"Umbuchung ist hoeher als der verfuegbare Zeitkontostand."});
      const now=new Date().toISOString();
      entries.push({id,employeeId,employeeName:String(employee.name||employeeId),type:"monthly_transfer",date:to,from,to,minutes,note:"Umbuchung Zeitkonto in ZA alt",createdAt:now,updatedAt:now});
      await writeJson(ZA_OLD_LEDGER,entries);
      res.json({ok:true,entries,balances:zaOldBalances(entries)});
    }catch(error){res.status(500).json({ok:false,error:String(error.message||error)})}
  }));

  app.post("/kristine/api/za-old-ledger/payout", serializedTimeMutation(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const employeeId=String(req.body?.employeeId||"").trim(),employeeName=String(req.body?.employeeName||employeeId).trim(),date=String(req.body?.date||localDateISO()).slice(0,10),minutes=Math.max(0,Math.round(Number(req.body?.minutes)||0)),note=String(req.body?.note||"Auszahlung").trim().slice(0,300);
      if(!employeeId||!minutes)return res.status(400).json({ok:false,error:"Mitarbeiter und auszuzahlende Stunden angeben."});
      const entries=(await readJson(ZA_OLD_LEDGER,[])).map(normalizeZaOldEntry),balance=zaOldBalances(entries)[employeeId]||0;
      if(minutes>balance)return res.status(400).json({ok:false,error:`Auszahlung ist hÃ¶her als der ZA-alt-Stand (${Math.floor(balance/60)}:${String(balance%60).padStart(2,"0")}).`});
      const now=new Date().toISOString();entries.push({id:`payout:${employeeId}:${Date.now()}`,employeeId,employeeName,type:"payout",date,from:"",to:"",minutes:-minutes,note,createdAt:now,updatedAt:now});
      await writeJson(ZA_OLD_LEDGER,entries);res.json({ok:true,entries,balances:zaOldBalances(entries)});
    }catch(error){res.status(400).json({ok:false,error:String(error?.message||error)})}
  }));


  const dietRules=require("./diet-rules");
  const getDietRules=async()=>dietRules.validateRules(await readJson(dietRulesFile,null))||dietRules.defaults;
  app.get("/kristine/api/diet-rules",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    res.json({ok:true,rules:await getDietRules(),groups:dietRules.groups,categories:dietRules.categories});
  });
  app.put("/kristine/api/diet-rules",serializedTimeMutation(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const rules=dietRules.validateRules(req.body?.rules);
    if(!rules)return res.status(400).json({ok:false,error:"Bitte Gruppe, Zeitgrenze und DiÃ¤tenart prÃ¼fen."});
    try{
      await writeJson(dietRulesFile,rules);
      res.json({ok:true,rules});
    }catch(error){
      res.status(500).json({ok:false,error:"Die DiÃ¤tenregeln konnten nicht gespeichert werden."});
    }
  }));

  function allowanceModelFor(employee,employeeWorkRules) {
        if(String(employee?.worktimeModelId||"")==="office-alex")return "employee6";
        const employeeId=String(employee?.id||employee?.employeeId||"");
        const direct=String(employee?.dailyAllowanceModel||"").trim().toLowerCase();
        if(["maler","buak","site6","none"].includes(direct))return direct;
        if(employeeWorkRules?.[employeeId]?.buak===true)return "buak";
        return /\bmaler\b/i.test(String(employee?.role||""))?"maler":"none";
      }
  app.get("/kristine/api/payroll-rule-sheet",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    await startupReady;
    try{
      const [employees,models,workRules,rules]=await Promise.all([
        readEmployees(),readJson(WORKTIME_MODELS,[]),readJson(EMPLOYEE_WORK_RULES,{}),getDietRules()
      ]);
      const date=localDateISO();
      const monday=new Date(date+"T12:00:00Z");
      monday.setUTCDate(monday.getUTCDate()-(monday.getUTCDay()+6)%7);
      const dates=Array.from({length:7},(_,offset)=>{
        const day=new Date(monday);
        day.setUTCDate(day.getUTCDate()+offset);
        return day.toISOString().slice(0,10);
      });
      const people=employees.filter(employee=>employeeBelongsToDay(employee,date)).map(employee=>{
        const personNumber=monthBalances.personnelNumber(employee);
        const dietGroup=allowanceModelFor(employee,workRules);
        return {
          name:employee.name||employee.employeeName||employee.nickname||String(employee.id||employee.employeeId),
          number:personNumber,
          modelName:payrollModel.modelFor(models,employee)?.name||"",
          week:dates.map(day=>payrollModel.schedule(models,employee,day).targetMinutes),
          dietGroup,
          buak:dietGroup==="buak"||["20","39"].includes(personNumber),
          entitlement:vacationEntitlement(employee,date,vacationBasis(employee,date,models))
        };
      }).sort((a,b)=>a.name.localeCompare(b.name,"de-AT"));
      if(!people.length)return res.status(404).json({ok:false,error:"Keine aktiven Mitarbeiter gefunden."});
      const pdf=await require("./kriszeit-rule-sheet").createRuleSheet({date,people,rules});
      res.setHeader("Cache-Control","private, no-store");
      res.setHeader("Content-Disposition",`inline; filename="KRISZEIT-Diaeten-und-Urlaub-${date}.pdf"`);
      res.type("application/pdf").send(pdf);
    }catch(error){
      res.status(500).json({ok:false,error:String(error.message||error)});
    }
  });

  // KRISTOOL 0023.43 Â· DiÃ¤tenbericht 16.â€“15.
  app.get("/kristine/api/diet-report", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const from = String(req.query?.from || "").slice(0, 10);
      const to = String(req.query?.to || "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
        return res.status(400).json({ ok:false, error:"Zeitraum prÃ¼fen." });
      }

      const [allEvents, states, corrections, employees, employeeWorkRules, rules, assignments, holidays] = await Promise.all([
        readJson(TIME_EVENTS, []),
        readJson(STATES, {}),
        readJson(DAY_CORRECTIONS, []),
        typeof readEmployees === "function" ? readEmployees() : [],
        readJson(EMPLOYEE_WORK_RULES, {}),
        getDietRules(),readJson(ASSIGNMENTS,[]),readJson(path.join(dataDir,"_system","holidays.json"),[]),
      ]);

      const dates = [];
      for (let d = new Date(`${from}T12:00:00`), e = new Date(`${to}T12:00:00`); d <= e; d.setDate(d.getDate()+1)) {
        dates.push(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`);
      }

      const cleanText = value => String(value || "")
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();

      const dietMarker = /\s*\[\[DIET:taggeld=(auto|0|1);fl=(auto|0|1);ch=(auto|0|1)\]\]\s*$/i;
      const parseOverride = note => {
        const m = String(note || "").match(dietMarker);
        return m ? { taggeld:m[1].toLowerCase(), fl:m[2].toLowerCase(), ch:m[3].toLowerCase() }
                 : { taggeld:"auto", fl:"auto", ch:"auto" };
      };
      const finalFlag = (override, automatic) =>
        override === "1" ? 1 : override === "0" ? 0 : (automatic ? 1 : 0);

      const minutesOf = segment => {
        const a = minutesFromHM(segment.from);
        const b = minutesFromHM(segment.to);
        return a === null || b === null || b <= a ? 0 : b - a;
      };

      const jobCache = new Map();
      const jobMetaFor = async jobId => {
        const key = String(jobId || "").trim();
        if (!key || typeof readJobMeta !== "function") return {};
        if (jobCache.has(key)) return jobCache.get(key);
        let meta = {};
        try { meta = await readJobMeta(key) || {}; } catch {}
        jobCache.set(key, meta);
        return meta;
      };

      const countryFor = meta => {
        const text = cleanText([
          meta.address, meta.street, meta.houseNumber, meta.postalCode,
          meta.city, meta.country, meta.countryCode
        ].filter(Boolean).join(" "));
        if (/liechtenstein|lichtenstein|\bfl[-\s]?\d{4}\b|\b94(?:8[5-9]|9[0-8])\b/.test(text)) return "FL";
        if (/schweiz|switzerland|suisse|svizzera|\bch[-\s]?\d{4}\b/.test(text)) return "CH";
        return "";
      };

      const isInternal = (segment, meta) => {
        const text = cleanText([
          segment.jobName, segment.reason, meta.name, meta.jobName,
          meta.address, meta.city
        ].filter(Boolean).join(" "));
        return /\b(buro|buero|firma|werkstatt|lager|intern)\b/.test(text);
      };

      const personalNo = employee => String(
        employee.finkzeitPersonnelNumber ||
        employee.finkzeitPersonalNumber ||
        employee.personalnummerFinkzeit ||
        employee.personnelNumber ||
        employee.personalNumber ||
        employee.employeeNumber ||
        employee.number ||
        ""
      ).trim();

      const people = [...(employees || [])]
        .filter(employee => employee && (employee.id || employee.employeeId))
        .sort((a,b) => {
          const an = personalNo(a), bn = personalNo(b);
          const ax = /^\d+$/.test(an) ? Number(an) : Number.MAX_SAFE_INTEGER;
          const bx = /^\d+$/.test(bn) ? Number(bn) : Number.MAX_SAFE_INTEGER;
          return ax - bx || an.localeCompare(bn, "de", {numeric:true}) ||
            String(a.name || "").localeCompare(String(b.name || ""), "de");
        });

      const reportEmployees = [];
      for (const employee of people) {
        const employeeId = String(employee.id || employee.employeeId);
        const employeeName = String(employee.name || employee.employeeName || employee.nickname || employeeId);
        const dailyAllowanceModel=allowanceModelFor(employee,employeeWorkRules);
        const rows = [];

        for (const date of dates) {
          const segments = buildEditableSegments(allEvents, employeeId, date, states[employeeId] || {});
          let siteMinutes = 0, workMinutes = 0, flMinutes = 0, chMinutes = 0;

          for (const segment of segments) {
            if (segment.type !== "work") {
              if (dailyAllowanceModel==="employee6" && segment.type==="up" &&
                  (String(segment.unproductiveCode)==="022" || /^(buro|buero)(\b|$)/.test(cleanText(segment.reason)))) {
                workMinutes+=minutesOf(segment);
              }
              continue;
            }
            const duration = minutesOf(segment);
            if (!duration) continue;

            workMinutes += duration;
            const meta = await jobMetaFor(segment.jobId);
            if (!isInternal(segment, meta)) siteMinutes += duration;

            const country = countryFor(meta);
            if (country === "FL") flMinutes += duration;
            if (country === "CH") chMinutes += duration;
          }

          const correction = corrections.find(row =>
            String(row.employeeId) === employeeId && String(row.date) === date
          );
          const override = parseOverride(correction?.note || "");
          const plannedAbsence=employeeAbsenceForDay(assignments,employee,date)?.type;
          const absenceLabels={urlaub:"Urlaub",krank:"Krankenstand",za:"Zeitausgleich",feiertag:"Feiertag",arzt:"Arzttermin",sonderurlaub:"Sonderurlaub"};
          const absence=segments.some(payrollModel.isTimeOffInLieu) ? "Zeitausgleich" :
            absenceLabels[plannedAbsence] || (holidays.some(row=>row.date===date)?"Feiertag":"") ||
            ({900:"Urlaub",901:"Krankenstand",904:"Feiertag",911:"Sonderurlaub"})[
              segments.find(row=>["900","901","904","911"].includes(row.unproductiveCode))?.unproductiveCode];
          const decision=dietRules.evaluateDiet(rules,dailyAllowanceModel,{siteMinutes,workMinutes},override.taggeld,absence);

          rows.push({
            date,
            ...decision,
            dietPainter:decision.allowanceType==="maler"?1:0,
            dietEmployee:["employee6","site6"].includes(decision.allowanceType)?1:0,
            dietSmall:decision.allowanceType==="buak_klein"?1:0,
            dietLarge:decision.allowanceType==="buak_gross"?1:0,
            flMinutes,
            flDay: finalFlag(override.fl, flMinutes > 0),
            chMinutes,
            chDay: finalFlag(override.ch, chMinutes > 0),
          });
        }

        reportEmployees.push({
          employeeId,
          employeeName,
          active:employee.active!==false,
          personalNumber: personalNo(employee),
          dailyAllowanceModel,
          rows,
        });
      }

      res.json({ ok:true, from, to, employees:reportEmployees });
    } catch (error) {
      res.status(500).json({ ok:false, error:String(error?.message || error) });
    }
  });

  app.get("/kristine/api/buak-vacation-report", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const from=String(req.query?.from||"").slice(0,10),to=String(req.query?.to||"").slice(0,10);
      if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to)return res.status(400).json({ok:false,error:"Zeitraum prÃ¼fen."});
      const [employees,assignments,employeeWorkRules,worktimeModels]=await Promise.all([
        typeof readEmployees==="function"?readEmployees():[],readJson(ASSIGNMENTS,[]),readJson(EMPLOYEE_WORK_RULES,{}),readJson(WORKTIME_MODELS,[])
      ]);
      const isBuak=employee=>{
        const id=String(employee?.id||employee?.employeeId||"");
        return String(employee?.dailyAllowanceModel||"").toLowerCase()==="buak"||employeeWorkRules?.[id]?.buak===true;
      };
      const personalNo=employee=>String(employee?.finkzeitPersonnelNumber||employee?.finkzeitPersonalNumber||employee?.personalnummerFinkzeit||employee?.personnelNumber||employee?.personalNumber||employee?.employeeNumber||employee?.number||"").trim();
      const rows=[];
      const seen=new Set();
      for(const assignment of assignments||[]){
        const date=String(assignment?.date||assignment?.day||"").slice(0,10);
        if(date<from||date>to||assignmentAbsenceType(assignment)!=="urlaub")continue;
        const employee=findEmployeeMaster(employees,assignment);
        if(!employee||!isBuak(employee))continue;
        const employeeId=String(employee.id||employee.employeeId||"");
        const key=`${employeeId}:${date}`;if(seen.has(key))continue;seen.add(key);
        const schedule=dayControlPayrollSchedule(worktimeModels,employee,date);
        rows.push({employeeId,employeeName:employeeEverydayName(employee)||employeeId,personalNumber:personalNo(employee),date,minutes:Number(schedule?.minutes||0)});
      }
      rows.sort((a,b)=>a.employeeName.localeCompare(b.employeeName,"de")||a.date.localeCompare(b.date));
      res.json({ok:true,from,to,rows});
    }catch(error){res.status(500).json({ok:false,error:String(error?.message||error)})}
  });

  app.put("/kristine/api/segments/:employeeId/:date", serializedTimeMutation(async (req, res) => {
    if (!requireAdmin(req, res)) return;
    await startupReady;
    try {
      const employeeId = String(req.params.employeeId || "").trim();
      const date = String(req.params.date || localDateISO()).slice(0, 10);
      const employeeName = String(req.body?.employeeName || employeeId).trim();
      const closed = await closedMonthFor(employeeId,date);
      const projectScope = req.query?.scope === "project" || req.body?.scope === "project";
      if(!closed&&!projectScope&&(await readJson(MONTH_REOPENINGS,[])).some(r=>r.employeeId===employeeId&&r.month===date.slice(0,7)))return res.status(409).json({ok:false,error:"Dieser Monat wurde fÃ¼r eine Lohnkorrektur wieder geÃ¶ffnet. Bitte die Einzelansicht in Monatskontrolle verwenden; Baustellenzeiten bleiben getrennt."});
      if (closed && !projectScope) return res.status(409).json({ok:false,error:"Der Monat ist abgeschlossen. Ã„nderungen sind nur noch in der Baustelle mÃ¶glich."});
      const correctionReason = String(req.body?.reason || "").trim().slice(0, 160);
      const correctionNote = String(req.body?.note || "").trim().slice(0, 500);
      const correctedBy = String(req.kristineActor?.name || req.body?.correctedBy || "BÃ¼ro").trim().slice(0, 120);
      const copiedFromRaw = req.body?.copiedFrom && typeof req.body.copiedFrom === "object" ? req.body.copiedFrom : null;
      const copiedFrom = copiedFromRaw ? { employeeId: String(copiedFromRaw.employeeId || "").slice(0, 100), employeeName: String(copiedFromRaw.employeeName || "").trim().slice(0, 160) } : null;
      const moveLinked = true; // Zeitblock ist die Wahrheit: verknÃ¼pfte EintrÃ¤ge werden immer mitgefÃ¼hrt.
      const reassign=req.body?.reassign;
      let incoming = Array.isArray(req.body?.segments) ? req.body.segments : [];
      if(reassign){
        const source=String(reassign.sourceJobId||""),target=String(reassign.targetJobId||"");
        if(!projectScope||!source||source===target||!/^[a-z0-9_-]+$/i.test(source)||!/^[a-z0-9_-]+$/i.test(target))
          return res.status(400).json({ok:false,error:"UngÃ¼ltige Quell- oder Zielbaustelle."});
        const [sourceMeta,targetMeta]=await Promise.all([readJobMeta(source),readJobMeta(target)]);
        if(!sourceMeta?.name||!targetMeta?.name)return res.status(409).json({ok:false,error:"Quell- oder Zielbaustelle fehlt."});
        const events=await readJson(TIME_EVENTS,[]),states=await readJson(STATES,{});
        const archive=closed?await readJson(PROJECT_TIME_ARCHIVE,[]):[];
        incoming=closed?(archive.find(row=>String(row.employeeId)===employeeId&&row.date===date)?.segments||[]):buildEditableSegments(events,employeeId,date,states[employeeId]||{});
        const matched=incoming.filter(segment=>segment.type==="work"&&String(segment.jobId)===source);
        if(!matched.length)return res.status(409).json({ok:false,error:"Die Quellbuchungen wurden inzwischen geÃ¤ndert. Bitte erneut prÃ¼fen."});
        if(matched.some(segment=>!segment.to))return res.status(409).json({ok:false,error:"Laufender Zeitabschnitt. Bitte zuerst abschlieÃŸen."});
        const seen=matched.map(({from,to})=>({from,to}));
        if(JSON.stringify(seen)!==JSON.stringify(reassign.expected))return res.status(409).json({ok:false,error:"Zeitabschnitte wurden inzwischen geÃ¤ndert. Bitte erneut prÃ¼fen."});
        incoming=incoming.map(segment=>segment.type==="work"&&String(segment.jobId)===source?{...segment,jobId:target,jobName:targetMeta.name}:segment);
      }
      let segments = incoming.map((segment, index) => ({
        id: String(segment.id || `seg_${Date.now()}_${index}`),
        type: ["work", "pause", "lunch", "up"].includes(segment.type) ? segment.type : "work",
        from: String(segment.from || "").slice(0, 5),
        to: String(segment.to || "").slice(0, 5),
        jobId: String(segment.jobId || "").slice(0, 80),
        jobName: String(segment.jobName || "").trim().slice(0, 140),
        reason: String(segment.reason || "").trim().slice(0, 140),
        absenceType: String(segment.absenceType || "").trim().slice(0, 40),
        unproductiveCategory: String(segment.unproductiveCategory || "").trim().slice(0, 40),
        unproductiveCode: String(segment.unproductiveCode || "").trim().slice(0, 12),
      })).map(normalizeOfficeTimeRow).filter((segment) => minutesFromHM(segment.from) !== null && (!segment.to || minutesFromHM(segment.to) !== null));

      const [rules,corrections] = await Promise.all([readJson(EMPLOYEE_WORK_RULES,{}),readJson(DAY_CORRECTIONS,[])]);
      const savedCorrection=corrections.find(row => String(row.employeeId)===employeeId && row.date===date);
      const hasEarlyWork=segments.some(row=>["work","up"].includes(row.type)&&minutesFromHM(row.from)<420);
      const requestedEarly=req.body?.earlyStartConfirmed;
      if(requestedEarly===true&&!hasEarlyWork)throw new Error("Bitte zuerst eine Arbeitszeit vor 07:00 Uhr eintragen.");
      const earlyStartConfirmed=!closed&&!copiedFrom&&hasEarlyWork&&
        (requestedEarly===true||(requestedEarly===undefined&&savedCorrection?.earlyStartConfirmed===true));
      if(earlyStartConfirmed)segments=segments.map(row=>({...row,earlyStartConfirmed:true}));
      segments = normalizeSegments(segments,employeeId,date,rules,closed?[closed]:[]);
      segments.sort((a, b) => minutesFromHM(a.from) - minutesFromHM(b.from));
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index];
        const from = minutesFromHM(segment.from);
        const to = segment.to ? minutesFromHM(segment.to) : null;
        if (to !== null && to <= from) throw new Error(`UngÃ¼ltiger Zeitraum ${segment.from}â€“${segment.to}`);
        if (index > 0) {
          const previous = segments[index - 1];
          const previousTo = previous.to ? minutesFromHM(previous.to) : null;
          if (previousTo === null || previousTo > from) throw new Error("Zeitsegmente Ã¼berschneiden sich oder ein offenes Segment steht nicht am Ende.");
        }
      }

      const [allEvents, states, reviewEntries] = await Promise.all([
        readJson(TIME_EVENTS, []), readJson(STATES, {}), readJson(REVIEW_ENTRIES, []),
      ]);
      const projectArchive = closed ? await readJson(PROJECT_TIME_ARCHIVE,[]) : [];
      const oldSegments = closed ? (projectArchive.find(row => String(row.employeeId) === employeeId && row.date === date)?.segments || []) : buildEditableSegments(allEvents, employeeId, date, states[employeeId] || {});
      if (closed) {
        const row = await saveProjectSegments({employeeId,employeeName,date,segments,source:"project_correction_after_month_close"});
        return res.json({ok:true,segments,monthClosed:true,correction:{history:row.history},movedLinkedEntries:0});
      }
      let correction = savedCorrection;
      if (!correction) {
        correction = {
          id: `corr_${employeeId}_${date}`,
          employeeId, employeeName, date,
          originalSegments: oldSegments,
          history: [],
          createdAt: new Date().toISOString(),
        };
        corrections.push(correction);
      }
      correction.employeeName = employeeName;
      correction.reason = correctionReason;
      correction.earlyStartConfirmed=earlyStartConfirmed;
      correction.note = correctionNote;
      correction.updatedBy = correctedBy;
      correction.updatedAt = new Date().toISOString();
      correction.history = Array.isArray(correction.history) ? correction.history : [];
      correction.history.push({
        at: correction.updatedAt,
        by: correctedBy,
        reason: correctionReason,
        note: correctionNote,
        earlyStartConfirmed,
        before: oldSegments,
        after: segments,
      });
      correction.history = correction.history.slice(-100);
      await writeJson(DAY_CORRECTIONS, corrections);

      await saveProjectSegments({employeeId,employeeName,date,segments,source:"shared_time_correction"});

      const retained = allEvents.filter((row) => !(String(row.employeeId) === employeeId && String(row.date) === date));
      const createdAt = new Date().toISOString();
      const replacement = [];
      for (const segment of segments) {
        replacement.push({
          employeeId, employeeName, date,
          type: eventTypeForSegment(segment), at: segment.from,
          jobId: segment.type === "work" ? segment.jobId : null,
          jobName: segment.type === "work" ? segment.jobName : "",
          reason: segment.type === "up" ? segment.reason : "",
          activityMode:productiveKind(segment), detachedFromProject:false,
          ...(segment.type === "up" && unproductiveDetails(segment).category ? {unproductiveCategory:unproductiveDetails(segment).category,unproductiveCode:unproductiveDetails(segment).code,absenceType:segment.absenceType} : {}),
          segmentId: segment.id, source: "office", manual: true, createdAt,
          ...(earlyStartConfirmed?{earlyStartConfirmed:true}:{}),
          ...(segment.actualFrom?{actualAt:segment.actualFrom}:{}),
        });
      }
      const last = segments.at(-1);
      // WICHTIG: "Bis" leer = laufender Abschnitt. Speichern darf keinen Ende-Event erzeugen.
      if (last?.to) replacement.push({
        employeeId, employeeName, date, type: "ende", at: last.to,
        jobId: last.type === "work" ? last.jobId : null,
        jobName: last.type === "work" ? last.jobName : "",
        activityMode:"boundary", detachedFromProject:false,
        source: "office", manual: true, createdAt,
        ...(earlyStartConfirmed?{earlyStartConfirmed:true}:{}),
      });
      await writeJson(TIME_EVENTS, [...retained, ...replacement].slice(-20000));

      let moved = 0;
      if (moveLinked) {
        for (const entry of reviewEntries) {
          if (String(entry.employeeId) !== employeeId || String(entry.date) !== date) continue;
          const minute = entryMinutes(entry);
          if (minute === null) continue;
          const target = segments.find((segment) => segment.type === "work" && minute >= minutesFromHM(segment.from) && (!segment.to || minute < minutesFromHM(segment.to)));
          if (!target) continue;
          if (String(entry.jobId || "") !== String(target.jobId || "")) {
            entry.history = Array.isArray(entry.history) ? entry.history : [];
            entry.history.push({ at: createdAt, action: "job_reassigned_from_time_segment", oldJobId: entry.jobId || null, oldJobName: entry.jobName || "", newJobId: target.jobId || null, newJobName: target.jobName || "", source: "office" });
            entry.jobId = target.jobId || null;
            entry.jobName = target.jobName || "";
            entry.bookingSegmentId = target.id;
            moved += 1;
          } else if (!entry.bookingSegmentId) entry.bookingSegmentId = target.id;
        }
        await writeJson(REVIEW_ENTRIES, reviewEntries);
      }

      // Tagesreport ist nur eine Ansicht: nach ZeitblockÃ¤nderungen immer neu erzeugen.
      const reportFile = path.join(ROOT, "reports", `Tagesreport_${date}.pdf`);
      await fsp.rm(reportFile, { force: true }).catch(() => {});
      const affectedJobs = new Set([
        ...oldSegments.filter((segment) => segment.type === "work" && segment.jobId).map((segment) => String(segment.jobId)),
        ...segments.filter((segment) => segment.type === "work" && segment.jobId).map((segment) => String(segment.jobId)),
      ]);
      for (const jobId of affectedJobs) {
        await fsp.rm(path.join(dataDir, jobId, "_chronik", `Tagesreport_${date}.pdf`), { force: true }).catch(() => {});
      }

      const state = { ...(states[employeeId] || {}), employeeId, employeeName, timeline: Array.isArray(states[employeeId]?.timeline) ? states[employeeId].timeline : [] };
      // Eine Korrektur an einem alten Tag darf den heutigen Live-Status des
      // Mitarbeiters nicht auf "Feierabend" oder "Arbeitet" umstellen.
      if (date === localDateISO()) {
        if (!segments.length) state.mode = "idle";
        else if (last?.to) state.mode = "finished_day";
        else state.mode = last.type === "pause" ? "pause" : last.type === "lunch" ? "lunch" : "working";
        const active = [...segments].reverse().find((segment) => segment.type === "work");
        if (active) state.activeAssignmentKey = `${date}|${employeeId}|${active.from}|${active.jobId}`;
        else delete state.activeAssignmentKey;
      }
      state.timeline.push({ at: createdAt, time: localTimeHM(), type: copiedFrom?.employeeId ? "day_segments_copied" : "day_segments_edited", detail: copiedFrom?.employeeId ? `${segments.length} Tagesabschnitt(e) wie ${copiedFrom.employeeName || copiedFrom.employeeId} Ã¼bernommen` : `${segments.length} Tagesabschnitt(e) durch BÃ¼ro gespeichert`, source: "office", manual: true, movedLinkedEntries: moved, copiedFrom });
      state.timeline = state.timeline.slice(-200);
      states[employeeId] = state;
      await writeJson(STATES, states);
      await appendEvent({ type: copiedFrom?.employeeId ? "day_segments_copied" : "day_segments_edited", employeeId, employeeName, date, segmentCount: segments.length, movedLinkedEntries: moved, source: "office", copiedFrom });
      res.json({
        ok: true,
        segments,
        originalSegments: correction.originalSegments || oldSegments,
        correction: {
          reason: correction.reason || "",
          earlyStartConfirmed,
          note: correction.note || "",
          updatedAt: correction.updatedAt,
          updatedBy: correction.updatedBy,
          history: correction.history.slice(-20),
        },
        movedLinkedEntries: moved,
        state,
        previousSegments: oldSegments.length,
      });
    } catch (error) {
      res.status(400).json({ ok: false, error: String(error?.message || error) });
    }
  }));

  app.post("/kristine/api/manual-action", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const employeeId = String(req.body?.employeeId || "").trim();
      const employeeName = String(req.body?.employeeName || employeeId).trim();
      const date = String(req.body?.date || localDateISO()).slice(0, 10);
      const action = String(req.body?.action || "").trim().toLowerCase();
      const actualAt = String(req.body?.at || localTimeHM()).slice(0, 5);
      const jobId = String(req.body?.jobId || "").trim().slice(0, 80);
      const jobName = String(req.body?.jobName || "").trim().slice(0, 140);
      const at = action === "start" || (minutesFromHM(actualAt) !== null && minutesFromHM(actualAt) < 420) ? await officialStartForEmployee(employeeId,actualAt,jobId,date) : actualAt;
      if (!employeeId) return res.status(400).json({ ok: false, error: "employeeId erforderlich" });
      if (!/^(start|pause|lunch|resume|end)$/.test(action)) return res.status(400).json({ ok: false, error: "UngÃ¼ltige Aktion" });
      if (minutesFromHM(at) === null) return res.status(400).json({ ok: false, error: "UngÃ¼ltige Uhrzeit" });

      const [states, assignments] = await Promise.all([readJson(STATES, {}), readJson(ASSIGNMENTS, [])]);
      const state = { ...(states[employeeId] || {}), employeeId, employeeName, timeline: Array.isArray(states[employeeId]?.timeline) ? states[employeeId].timeline : [] };
      const dayAssignments = assignments.filter(a => String(a.date) === date && String(a.employeeId) === employeeId);
      const selected = dayAssignments.find(a => String(a.jobId) === jobId) || activeAssignment(dayAssignments, state) || dayAssignments[0] || null;
      const effectiveJobId = jobId || selected?.jobId || null;
      const effectiveJobName = jobName || selected?.jobName || "";
      const now = new Date().toISOString();
      const map = {
        start: { mode: "working", eventType: "start", timelineType: "work_started", detail: `Arbeitsbeginn manuell ${at}` },
        pause: { mode: "pause", eventType: "pause", timelineType: "pause_started", detail: `Pause manuell ${at}` },
        lunch: { mode: "lunch", eventType: "mittag", timelineType: "lunch_started", detail: `Mittag manuell ${at}` },
        resume: { mode: "working", eventType: "weiter", timelineType: "work_resumed", detail: `Arbeit fortgesetzt / Baustelle gewechselt ${at}` },
        end: { mode: "finished_day", eventType: "ende", timelineType: "day_finished", detail: `Feierabend manuell ${at}` },
      };
      const cfg = map[action];
      state.mode = cfg.mode;
      state.pending = null;
      if (selected && ["start", "resume"].includes(action)) state.activeAssignmentKey = assignmentKey(selected);
      state.timeline.push({ at: now, time: at, type: cfg.timelineType, detail: cfg.detail, assignmentKey: selected ? assignmentKey(selected) : null, jobId: effectiveJobId, jobName: effectiveJobName, source: "office", manual: true });
      state.timeline = state.timeline.slice(-200);
      states[employeeId] = state;
      await writeJson(STATES, states);
      await appendTimeEvent({ employeeId, employeeName, date, type: cfg.eventType, at, actualAt, adjusted:at!==actualAt, jobId: effectiveJobId, jobName: effectiveJobName, createdAt: now, source: "office", manual: true });
      await appendEvent({ type: "manual_time_action", action, employeeId, employeeName, date, at, jobId: effectiveJobId, jobName: effectiveJobName, source: "office" });
      res.json({ ok: true, state, action, at });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  app.post("/kristine/api/reset-state/:employeeId", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const states = await readJson(STATES, {});
      delete states[String(req.params.employeeId)];
      await writeJson(STATES, states);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  app.delete("/kristine/api/states/:employeeId/unknown-assignment", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const employeeId=String(req.params.employeeId||""),states=await readJson(STATES,{}),state=states[employeeId];
      if(!state)return res.status(404).json({ok:false,error:"Mitarbeiterstatus nicht gefunden."});
      const wanted=req.body||{},timeline=Array.isArray(state.timeline)?state.timeline:[],index=timeline.findIndex(row=>row?.type==="assignment_deviation"&&String(row.at||"")===String(wanted.at||"")&&String(row.jobId||"")===String(wanted.jobId||"")&&String(row.jobName||row.siteName||row.site||"")===String(wanted.jobName||""));
      if(index<0)return res.status(404).json({ok:false,error:"Unbekannte Zuordnung nicht mehr gefunden."});
      const [removed]=timeline.splice(index,1);state.timeline=timeline;states[employeeId]=state;await writeJson(STATES,states);
      res.json({ok:true,removed});
    }catch(e){res.status(500).json({ok:false,error:String(e?.message||e)})}
  });

  app.put("/kristine/api/finance-decision", (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!req.kristineActor?.permissions?.financeApproval) return res.status(403).json({ok:false,error:"Rechnungsfreigabe nicht erlaubt."});
    try {
      const task = require("./finance-single-decision").saveDecision(TASKS, req.body || {});
      res.json({ok:true,task});
    } catch (e) { res.status(e.status || 500).json({ok:false,error:String(e.message || e)}); }
  });

  app.put("/kristine/api/tasks", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const previousTasks = await readJson(TASKS, []);
      if ((req.body?.tasks || []).some(task => String(task.id).startsWith("krisdrive-day-") && task.status === "done" && previousTasks.find(old => old.id === task.id)?.status !== "done")) return res.status(409).json({ ok: false, error: "Bitte das Tagesfahrtenbuch in KRISDRIVE prÃ¼fen und dort freigeben." });
      const previousIds = new Set(previousTasks.map(t => String(t.id || "")));
      const previousById = new Map(previousTasks.map(t => [String(t.id || ""), t]));
      const tasks = Array.isArray(req.body?.tasks) ? req.body.tasks : [];
      if (req.kristineActor?.permissions.taskCreate === false && tasks.some(t => !previousIds.has(String(t?.id || "")))) {
        return res.status(403).json({ ok:false, error:"Aufgaben anlegen ist fÃ¼r diesen Benutzer nicht freigegeben." });
      }
      const employees = typeof readEmployees === "function" ? await readEmployees() : [];
      const employeeById = new Map(employees.map(e => [String(e.id || ""), e]));
      const clean = [];
      for (let index = 0; index < tasks.length; index++) {
        const t = tasks[index] || {};
        const jobId = String(t.jobId || "").slice(0, 80);
        let jobMeta = {};
        if (jobId && typeof readJobMeta === "function") {
          try { jobMeta = await readJobMeta(jobId) || {}; } catch {}
        }
        const taskAddress = String(t.address || [jobMeta.street, jobMeta.houseNumber, [jobMeta.postalCode, jobMeta.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") || "").trim().slice(0, 300);
        const rawMaster = t.customerMaster && typeof t.customerMaster === "object" ? t.customerMaster : null;
        const masterAddressText = taskAddress || String(rawMaster?.address || "").trim().slice(0, 300);
        const taskAddressWasEdited = Boolean(rawMaster && taskAddress && taskAddress !== String(rawMaster.address || "").trim());
        const masterAddress = rawMaster ? structuredAddress(taskAddressWasEdited ? { address: taskAddress } : { ...rawMaster, address: masterAddressText }, masterAddressText) : null;
        const row = {
          id: String(t.id || `t_${Date.now()}_${index}`),
          title: String(t.title || "").trim().slice(0, 180),
          assigneeId: String(t.assigneeId || "").slice(0, 100),
          assigneeName: String(t.assigneeName || "").trim().slice(0, 140),
          jobId,
          jobName: String(t.jobName || jobMeta.name || "").trim().slice(0, 140),
          taskType: ["RÃ¼ckruf","Angebot","Problem","Termin","Reklamation","Sonstiges"].includes(String(t.taskType || "")) ? String(t.taskType) : "Sonstiges",
          appointmentPurpose: t.taskType === "Termin" && t.appointmentPurpose === "offer_site_visit" ? "offer_site_visit" : "",
          priority: ["normal","heute","sofort"].includes(String(t.priority || "")) ? String(t.priority) : "normal",
          creatorId: String(req.kristineActor ? (previousById.get(String(t.id || ""))?.creatorId || req.kristineActor.id) : (t.creatorId || "admin")).slice(0, 100),
          creatorName: String(req.kristineActor ? (previousById.get(String(t.id || ""))?.creatorName || req.kristineActor.name) : (t.creatorName || "Chef / BÃ¼ro")).trim().slice(0, 140),
          address: taskAddress,
          contactName: String(t.contactName || jobMeta.contactName || "").trim().slice(0, 140),
          contactPhone: String(t.contactPhone || jobMeta.contactPhone || "").trim().slice(0, 60),
          contactEmail: String(t.contactEmail || jobMeta.contactEmail || jobMeta.email || "").trim().slice(0, 180),
          customerMaster: rawMaster ? {
            status: ["linked","provisional","unchecked"].includes(String(rawMaster.status || "")) ? String(rawMaster.status) : "unchecked",
            wwAddressId: String(rawMaster.wwAddressId || "").slice(0, 80), wwCustomerNumber: String(rawMaster.wwCustomerNumber || "").slice(0, 80), wwKey: String(rawMaster.wwKey || "").slice(0, 140),
            role: ["customer","architect","site_manager","supplier","other"].includes(String(rawMaster.role || "")) ? String(rawMaster.role) : "customer",
            name: String(rawMaster.name || t.contactName || "").trim().slice(0, 180), phone: String(rawMaster.phone || t.contactPhone || "").trim().slice(0, 80), email: String(rawMaster.email || t.contactEmail || "").trim().slice(0, 180), address: masterAddressText,
            ...masterAddress,
          } : null,
          projectContacts: rawMaster ? projectContactsFromMaster(rawMaster, { projectContacts: t.projectContacts || jobMeta.projectContacts, name: t.contactName, phone: t.contactPhone, email: t.contactEmail }) : (t.projectContacts && typeof t.projectContacts === "object" ? t.projectContacts : null),
          dueDate: String(t.dueDate || "").slice(0, 10),
          reminder: String(t.reminder || "").trim().slice(0, 500),
          appointment: t.appointment && typeof t.appointment === "object" ? t.appointment : null,
          visitProtocol: t.visitProtocol && typeof t.visitProtocol === "object" ? t.visitProtocol : null,
          status: t.status === "done" ? "done" : "open",
          createdAt: t.createdAt || new Date().toISOString(),
          completedAt: t.completedAt || null,
          customerPointId: /^[a-f0-9-]{36}$/.test(String(t.customerPointId || "")) ? String(t.customerPointId) : null,
          customerPointSource: t.customerPointSource === "office" ? "office" : (t.customerPointSource === "customer" ? "customer" : null),
          customerPointState: ["captured","received","sent","read","assigned","awaiting_confirmation","confirmed","reopened","legacy_done"].includes(String(t.customerPointState || "")) ? String(t.customerPointState) : null,
          customerPointAssignedAt: t.customerPointAssignedAt || null,
          customerPointUpdatedAt: t.customerPointUpdatedAt || null,
          customerPointConfirmedAt: t.customerPointConfirmedAt || null,
          customerPointNotificationSentAt: t.customerPointNotificationSentAt || null,
          customerPointNotificationError: String(t.customerPointNotificationError || "").slice(0, 500),
          customerPointResponse: String(t.customerPointResponse || "").slice(0, 1000),
          customerPointRevision: Math.max(0, Math.floor(Number(t.customerPointRevision) || 0)),
        };
        if (row.title) clean.push(row);
      }
      const customerPointChanges = await writeJson(TASKS, clean);

      const notifications = [];
      const newOpenTasks = clean.filter(t => !previousIds.has(String(t.id)) && t.status !== "done");
      console.log("ðŸ§¾ Aufgaben gespeichert", { total: clean.length, newOpenTasks: newOpenTasks.length });
      for (const task of newOpenTasks) {
        console.log("ðŸ§ª TASK-WA 1/5 Aufgabe erkannt", { taskId: task.id, assigneeId: task.assigneeId, assigneeName: task.assigneeName });
        const employee = employeeById.get(String(task.assigneeId || ""));
        console.log("ðŸ§ª TASK-WA 2/5 Mitarbeiter gesucht", { taskId: task.id, found: Boolean(employee), employeeId: employee?.id || null, employeeName: employee?.name || null });
        const employeePhone = String(employee?.phone || "").replace(/\D/g, "");
        console.log("ðŸ§ª TASK-WA 3/5 Telefonnummer geprÃ¼ft", { taskId: task.id, phonePresent: Boolean(employeePhone), phoneTail: employeePhone.slice(-6) || null });
        if (!employeePhone) {
          notifications.push({ taskId: task.id, sent: false, reason: "no_employee_phone" });
          console.error("âŒ Aufgaben-WhatsApp: Mitarbeiter-Telefonnummer fehlt", {
            taskId: task.id, assigneeId: task.assigneeId, assigneeName: task.assigneeName,
          });
          continue;
        }
        if (typeof sendWhatsApp !== "function") {
          notifications.push({ taskId: task.id, sent: false, reason: "whatsapp_not_configured" });
          console.error("âŒ Aufgaben-WhatsApp: Versandfunktion fehlt", { taskId: task.id });
          continue;
        }
        const priorityLabel = task.priority === "sofort" ? "ðŸ”´ Sofort" : task.priority === "heute" ? "ðŸŸ¡ Heute" : "ðŸŸ¢ Normal";
        const lines = [
          `ðŸ“Œ Neue Aufgabe Â· ${task.taskType || "Aufgabe"}`,
          `*${task.title}*`,
          task.creatorName ? `ðŸ‘¤ Von: ${task.creatorName}` : "",
          task.jobName ? `ðŸ—ï¸ ${task.jobName}${task.jobId ? ` (#${task.jobId})` : ""}` : "",
          task.address ? `ðŸ“ ${task.address}` : "",
          task.dueDate ? `ðŸ“… FÃ¤llig: ${task.dueDate.split("-").reverse().join(".")}` : "",
          `PrioritÃ¤t: ${priorityLabel}`,
          task.reminder ? financeTaskWhatsAppDetail(task.reminder) || `â„¹ï¸ ${task.reminder}` : "",
          task.contactPhone ? `ðŸ“ž ${task.contactName ? task.contactName + ": " : ""}${task.contactPhone}` : "",
          task.contactEmail ? `âœ‰ï¸ ${task.contactEmail}` : "",
        ].filter(Boolean);
        try {
          console.log("ðŸ“¤ Aufgaben-WhatsApp wird gesendet", {
            taskId: task.id,
            assigneeId: task.assigneeId,
            assigneeName: task.assigneeName,
            employeePhone,
          });
          console.log("ðŸ§ª TASK-WA 4/5 sendWhatsApp wird aufgerufen", { taskId: task.id });
          // Absichtlich ohne eigenen Sonderweg: exakt dieselbe Versandfunktion wie Kristine.
          await sendWhatsApp({
  to: employeePhone,
  reply: lines.join("\n"),
  buttons: [
    { id: `task_call:${task.id}`, title: "Anrufen" },
    { id: `task_done:${task.id}`, title: "Erledigt" }
  ]
});
          console.log("ðŸ§ª TASK-WA 5/5 sendWhatsApp erfolgreich beendet", { taskId: task.id });
          notifications.push({ taskId: task.id, sent: true });
          console.log("âœ… Aufgaben-WhatsApp versendet", { taskId: task.id, assigneeName: task.assigneeName });
        } catch (error) {
          const reason = String(error?.message || error);
          const reasonCode = error?.metaCode === 131047 || /24.?hour|re-engagement|outside.*window/i.test(reason)
            ? "outside_24h_window"
            : error?.metaCode
              ? `meta_${error.metaCode}`
              : reason;
          notifications.push({ taskId: task.id, sent: false, reason: reasonCode, detail: reason });
          console.error("âŒ Aufgaben-WhatsApp fehlgeschlagen", {
            taskId: task.id,
            assigneeId: task.assigneeId,
            assigneeName: task.assigneeName,
            employeePhone,
            reason,
          });
        }
      }
      res.json({ ok: true, tasks: clean, notifications, customerPointChanges });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  // Restore the shared project assignment of previously detached, open months.
  // Das Promise bleibt nach auÃŸen verfÃ¼gbar, damit geordnete Shutdowns und
  // Tests auf die tatsÃ¤chlich abgeschlossene Startmigration warten kÃ¶nnen.
  const startupReady = new Promise(resolve => setImmediate(resolve))
    .then(() => migrateHistoricalReleasedTime())
    .catch(error => {
      console.error("KRISZEIT Wiederherstellung gemeinsamer Zeiten:", error);
    });

  // Derselbe Dialogkern wird vom Browser-Simulator und vom echten WhatsApp-Webhook verwendet.
  return { handleMessage, localDateISO, startupReady, getHoursBootstrap:async()=>{
    const [b,closures]=await Promise.all([getBootstrap(),readJson(MONTH_CLOSURES,[])]);
    const closedMonths=new Set(closures.map(row=>String(row.employeeId)+"|"+row.month));
    const archivedDays=new Set(b.projectTimeArchive.filter(row=>
      closedMonths.has(String(row.employeeId)+"|"+String(row.date).slice(0,7))&&
      row.segments?.some(segment=>segment.type==="work"&&segment.jobId)
    ).map(row=>String(row.employeeId)+"|"+row.date));
    return {states:b.states,timeEvents:b.timeEvents.filter(row=>!archivedDays.has(String(row.employeeId)+"|"+row.date)),
      projectTimeArchive:b.projectTimeArchive,employees:b.employees,today:localDateISO()};
  } };
}

module.exports = { registerKristine };
