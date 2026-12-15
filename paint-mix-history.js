"use strict";

const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { identityKey, sizeKey, baseKey, readLatestStockMap, stockForArticle } = require("./paint-stock-ledger");

function registerPaintMixHistory(app, options = {}) {
  const dataDir = options.dataDir || process.env.DATA_DIR || "/var/data";
  const adminToken = process.env.ADMIN_TOKEN || "";
  const bridgeToken = String(process.env.KRISTINE_LG_BRIDGE_TOKEN || "").trim();
  const root = path.join(dataDir, "_kristine", "paint");
  const kristineRoot = path.join(dataDir, "_kristine");
  const articlesFile = path.join(root, "articles.json");
  const movementsFile = path.join(root, "movements.jsonl");
  const correctionFile = path.join(root, "mix-resolution-corrections.jsonl");
  const historyFile = path.join(root, "mix-history.json");
  const mappingsFile = path.join(root, "mix-article-mappings.json");
  const syncStateFile = path.join(root, "mix-history-sync.json");
  const tasksFile = path.join(kristineRoot, "tasks.json");
  const employeesFile = path.join(dataDir, "_system", "employees.json");
  const jobMaterialsFile = path.join(root, "job-materials.jsonl");

  let writeChain = Promise.resolve();
  function serial(fn) { const result = writeChain.then(fn); writeChain = result.catch(() => {}); return result; }

  const requireAdmin = require("./admin-auth").requireAdmin;

  async function requireBridge(req, res) {
    const token = String(req.headers["x-lg-bridge-token"] || "");
    const paired = await readJson(path.join(root,"mix-bridge-pair.json"),{});
    const valid = token && ((bridgeToken && token === bridgeToken) || crypto.createHash("sha256").update(token).digest("hex") === paired.hash);
    if (!valid) { res.status(403).json({ok:false,error:"Mischcomputer nicht verbunden"}); return false; }
    return true;
  }
  app.post("/admin/api/paint/bridge/pair", async (req,res) => {
    if (!requireAdmin(req,res)) return;
    try { const token = crypto.randomBytes(32).toString("hex");
      await serial(() => writeJson(path.join(root,"mix-bridge-pair.json"),{hash:crypto.createHash("sha256").update(token).digest("hex"),createdAt:new Date().toISOString()}));
      res.json({ok:true,token});
    } catch { res.status(500).json({ok:false,error:"Verbindung konnte nicht vorbereitet werden"}); }
  });

  async function ensureDir(file) { await fsp.mkdir(path.dirname(file), { recursive: true }); }
  async function readJson(file, fallback) { try { return JSON.parse(await fsp.readFile(file, "utf8")); } catch (error) { if (error.code === "ENOENT") return fallback; throw error; } }
  async function writeJson(file, value) {
    await ensureDir(file);
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
    await fsp.rename(tmp, file);
  }
  async function appendJsonl(file, value) {
    await ensureDir(file);
    await fsp.appendFile(file, JSON.stringify(value) + "\n", "utf8");
  }
  async function readJsonl(file) {
    try {
      return (await fsp.readFile(file, "utf8")).split(/\r?\n/).filter(Boolean).map(line => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  }

  const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);
  const norm = value => clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "").trim();
  const number = (value, fallback = 0) => {
    if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
    const parsed = Number(clean(value, 80).replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  const get = (obj, dotted) => {
    let current = obj;
    for (const part of String(dotted).split(".")) {
      if (current === null || current === undefined || typeof current !== "object") return undefined;
      current = current[part];
    }
    return current;
  };
  const pick = (obj, paths, fallback = "") => {
    for (const candidate of paths) {
      const value = get(obj, candidate);
      if (value !== undefined && value !== null && String(value).trim() !== "") return value;
    }
    return fallback;
  };

  function viennaDate(value = new Date()) {
    const d = value instanceof Date ? value : new Date(value);
    const date = Number.isNaN(d.getTime()) ? new Date() : d;
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
    const map = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${map.year}-${map.month}-${map.day}`;
  }

  function normalizeTimestamp(value, row) {
    let raw = clean(value, 120);
    if (!raw) {
      const date = clean(pick(row, ["date", "orderDate", "createdDate", "dispenseDate"]), 40);
      const time = clean(pick(row, ["time", "orderTime", "createdTime", "dispenseTime"]), 40);
      raw = [date, time].filter(Boolean).join(" ");
    }
    const parsed = raw ? new Date(raw) : null;
    if (parsed && !Number.isNaN(parsed.getTime())) return parsed.toISOString();
    return raw || new Date().toISOString();
  }

  function sizeLiters(value) {
    const raw = clean(value, 50).toLowerCase().replace(/litre|liter|ltr/g, "l").replace(/\s+/g, "").replace(",", ".");
    const ml = raw.match(/^([0-9.]+)ml$/);
    if (ml) return Math.max(0, Number(ml[1]) || 0) / 1000;
    const l = raw.match(/^([0-9.]+)l$/);
    if (l) return Math.max(0, Number(l[1]) || 0);
    return 0;
  }

  function compactRaw(row) {
    try {
      const text = JSON.stringify(row);
      return text.length <= 12000 ? row : { truncated: true, preview: text.slice(0, 12000) };
    } catch { return null; }
  }

  function normalizeHistoryRow(raw) {
    const row = raw && typeof raw === "object" ? raw : {};
    const mixedAt = normalizeTimestamp(pick(row, [
      "dispensedAt", "dispenseAt", "dispenseDateTime", "tintedAt", "completedAt", "createdAt", "orderDateTime", "timestamp", "modifiedAt"
    ]), row);
    const colourCode = clean(pick(row, [
      "colour.code", "color.code", "colourCode", "colorCode", "code", "colour.uniqueCode", "color.uniqueCode"
    ]), 180);
    const colourName = clean(pick(row, [
      "colour.name", "color.name", "colourName", "colorName", "colour", "color"
    ]), 180) || colourCode;
    const productName = clean(pick(row, [
      "product.name", "productName", "product", "basePaint.product.name", "basepaint.product.name"
    ]), 180);
    const baseCode = clean(pick(row, [
      "base.code", "baseCode", "basePaint.code", "basepaint.code", "base.codeName"
    ]), 80);
    const baseName = clean(pick(row, [
      "base.name", "baseName", "basePaint.name", "basepaint.name", "base"
    ]), 120) || baseCode;
    const size = clean(pick(row, [
      "canSize.name", "cansize.name", "can.size", "canSize", "canSizeName", "size", "packageSize"
    ]), 60);
    const quantity = Math.max(1, Math.round(Math.abs(number(pick(row, ["quantity", "qty", "canCount", "cans"], 1), 1))));
    const externalId = clean(pick(row, [
      "historyId", "dispenseId", "tintingId", "orderLineId", "orderItemId", "id", "orderId", "orderID", "ORDERID"
    ]), 160);
    const orderNo = clean(pick(row, ["orderNo", "orderNumber", "order.number", "number"]), 120);
    const stable = [externalId, orderNo, mixedAt, colourCode || colourName, productName, baseCode || baseName, size, quantity].join("|");
    const historyId = externalId || `mix_${crypto.createHash("sha1").update(stable).digest("hex").slice(0, 20)}`;
    const statusText = norm(pick(row, ["status", "orderStatus", "state"], ""));
    const clearlyCancelled = /cancel|void|abgebroch|deleted/.test(statusText);
    return {
      id: historyId, externalId, orderNo, mixedAt,
      colourId: number(pick(row, ["colour.id", "color.id", "colourId", "colorId"], 0), 0),
      colourCode, colourName, productName, baseCode, baseName, size, quantity,
      liters: Number((sizeLiters(size) * quantity).toFixed(3)),
      requiresReview: row.requiresReview === true,
      ean: clean(row.ean, 40),
      sourceStatus: clean(pick(row, ["status", "orderStatus", "state"], ""), 80),
      cancelled: clearlyCancelled,
      raw: compactRaw(row),
    };
  }

  function taskTitle(row) {
    const tone = row.colourCode || row.colourName || "Farbton";
    return `Mischung zuordnen · ${tone}${row.size ? ` · ${row.size}` : ""}`.slice(0, 180);
  }

  async function mixingTaskAssignee() {
    const employees = await readJson(employeesFile, []);
    const list = Array.isArray(employees) ? employees.filter(employee => employee?.active !== false) : [];
    const alex = list.find(employee => norm(employee?.name) === "alexanderkrista")
      || list.find(employee => norm(employee?.name).startsWith("alex"));
    return {
      assigneeId: clean(alex?.id || "admin", 120),
      assigneeName: clean(alex?.name || "Alexander Krista", 180),
    };
  }

  function makeTask(row, assignee) {
    const parts = [
      row.productName, row.baseName || row.baseCode, row.size, row.colourCode || row.colourName,
      row.mixedAt ? new Date(row.mixedAt).toLocaleString("de-AT", { timeZone: "Europe/Vienna" }) : "",
      "Zuordnen: Verkauf / Baustelle / Lager / Fehlmischung",
      "Farben & Lager → Scan Abgang → Misch-History",
    ].filter(Boolean);
    return {
      id: `mix_task_${crypto.createHash("sha1").update(row.id).digest("hex").slice(0, 18)}`,
      title: taskTitle(row), assigneeId: assignee.assigneeId, assigneeName: assignee.assigneeName, jobId: "", jobName: "",
      taskType: "Sonstiges", priority: "heute", creatorId: "mixing-machine", creatorName: "Mischmaschine",
      address: "", contactName: "", contactPhone: "", contactEmail: "",
      dueDate: viennaDate(row.mixedAt), reminder: parts.join(" · ").slice(0, 500),
      status: "open", createdAt: new Date().toISOString(), completedAt: null,
    };
  }

  async function reconcileOpenMixTasks(rows) {
    const openRows = (Array.isArray(rows) ? rows : []).filter(row => row?.status === "open");
    if (!openRows.length) return { created: 0, repaired: 0, linked: 0 };
    const tasks = await readJson(tasksFile, []);
    const list = Array.isArray(tasks) ? tasks : [];
    const byId = new Map(list.map(task => [String(task?.id || ""), task]));
    const assignee = await mixingTaskAssignee();
    let created = 0, repaired = 0, linked = 0;
    for (const row of openRows) {
      const wanted = makeTask(row, assignee);
      if (row.taskId !== wanted.id) { row.taskId = wanted.id; linked += 1; }
      const existing = byId.get(wanted.id);
      if (!existing) {
        list.push(wanted); byId.set(wanted.id, wanted); created += 1;
        continue;
      }
      if (!clean(existing.assigneeId) || !clean(existing.assigneeName)) {
        existing.assigneeId = assignee.assigneeId;
        existing.assigneeName = assignee.assigneeName;
        repaired += 1;
      }
    }
    if (created || repaired) await writeJson(tasksFile, list.slice(-10000));
    return { created, repaired, linked };
  }

  async function ingest(rows, machine = "", options = {}) {
    const existing = await readJson(historyFile, []);
    const list = Array.isArray(existing) ? existing : [];
    const known = new Set(list.map(row => String(row?.id || "")));
    const additions = [];
    let skippedCancelled = 0;
    for (const raw of Array.isArray(rows) ? rows : []) {
      const normalized = normalizeHistoryRow(raw);
      if (normalized.cancelled) { skippedCancelled += 1; continue; }
      if (!normalized.id || known.has(normalized.id)) continue;
      normalized.status = options.baseline ? "baseline" : "open";
      normalized.resolution = options.baseline ? "baseline" : null;
      normalized.jobId = ""; normalized.jobName = "";
      normalized.importedAt = new Date().toISOString();
      normalized.machine = clean(machine, 120); normalized.taskId = "";
      list.push(normalized); additions.push(normalized); known.add(normalized.id);
    }
    const taskSync = options.baseline || options.createTasks === false
      ? { created: 0, repaired: 0, linked: 0 }
      : await reconcileOpenMixTasks(list);
    if (additions.length || taskSync.linked) await writeJson(historyFile, list);
    const now = new Date().toISOString();
    const state = await readJson(syncStateFile, {});
    const newest = additions.map(row => row.mixedAt).filter(Boolean).sort().at(-1) || state.lastHistoryAt || null;
    await writeJson(syncStateFile, {
      ...state, lastSyncAt: now, lastHistoryAt: newest, lastMachine: clean(machine, 120),
      lastReceivedRows: Array.isArray(rows) ? rows.length : 0, lastNewRows: additions.length,
      lastTasksCreated: taskSync.created, lastTasksRepaired: taskSync.repaired, lastSkippedCancelled: skippedCancelled,
      lastMode: options.baseline ? "baseline" : "incremental", updatedAt: now,
    });
    return {
      received: Array.isArray(rows) ? rows.length : 0,
      added: additions.length,
      tasksCreated: taskSync.created,
      tasksRepaired: taskSync.repaired,
      skippedCancelled,
      newest,
    };
  }

  async function markTaskDone(taskId) {
    if (!taskId) return;
    const tasks = await readJson(tasksFile, []);
    if (!Array.isArray(tasks)) return;
    const task = tasks.find(row => String(row?.id || "") === String(taskId));
    if (!task || task.status === "done") return;
    task.status = "done"; task.completedAt = new Date().toISOString();
    await writeJson(tasksFile, tasks);
  }

  async function findArticleForMix(row, articles) {
    const productAlias = value => {
      const product = String(value || "").trim();
      if (/^intelligent matt( emulsion)?$/i.test(product)) return "Intelligent Matt";
      if (/^absolute matt( emulsion)?$/i.test(product)) return "Absolute Matt";
      return product;
    };
    const mixIdentity = article => identityKey({...article,product:productAlias(article.product)});
    const wanted = mixIdentity({ product: row.productName, baseCode: row.baseCode || row.baseName, baseName: row.baseName, size: row.size });
    let candidates = (Array.isArray(articles) ? articles : []).filter(article => article && article.active !== false && mixIdentity(article) === wanted);
    if (candidates.length === 1) return { article: candidates[0], candidates };
    return { article: null, candidates };
  }

  async function appendProjectMaterial(row, article, resolution, jobId, jobName, movement) {
    if (resolution !== "project") return;
    const booking = {
      id: `mixmat_${crypto.createHash("sha1").update(`${row.id}|${jobId}`).digest("hex").slice(0, 18)}`,
      component: movement.component || row.component || "", at: movement.at, mixedAt: row.mixedAt, historyId: row.id, jobId, jobName,
      articleId: article.id || "", product: article.product || row.productName || "",
      baseCode: article.baseCode || row.baseCode || "", baseName: article.baseName || row.baseName || "",
      size: article.size || row.size || "", colourTone: row.colourCode || row.colourName || "",
      quantity: movement.quantity, liters: Number((sizeLiters(article.size || row.size) * movement.quantity).toFixed(3)),
      purchasePrice: Number(article.purchasePrice || 0), salePrice: Number(article.salePrice || 0), source: "innovatint-history", knowledgeOnly: movement.knowledgeOnly === true,
    };
    const existingBookings = await readJsonl(jobMaterialsFile);
    if (!existingBookings.some(x => x.id === booking.id)) await appendJsonl(jobMaterialsFile, booking);
    const jobDir = path.join(dataDir, String(jobId));
    try {
      const stat = await fsp.stat(jobDir);
      if (stat.isDirectory()) { const file = path.join(jobDir, "_chronik", "material-bookings.jsonl"); if (!(await readJsonl(file)).some(x => x.id === booking.id)) await appendJsonl(file, booking); }
    } catch {}
  }

  async function resolveMix(id, body) {
    const history = await readJson(historyFile, []);
    if (!Array.isArray(history)) throw new Error("Misch-History ist beschädigt");
    const row = history.find(item => String(item?.id || "") === String(id));
    if (!row) return { statusCode: 404, error: "Mischung nicht gefunden" };
    if (row.status === "resolved") return { statusCode: 200, row, alreadyResolved: true };
    if (row.status === "baseline") {
      if (body?.resolution !== "project") return {statusCode:409,error:"Altbestand kann nur ohne Lagerabzug einer Baustelle zugeordnet werden"};
      const jobId=clean(body?.jobId,80), jobName=clean(body?.jobName,180);
      if (!jobId || !/^[A-Za-z0-9_-]+$/.test(jobId)) return {statusCode:400,error:"Baustelle fehlt"};
      if (!row.colourCode && !row.colourName) return {statusCode:409,error:"Kein Farbton bekannt; Farbwissen kann nicht zugeordnet werden"};
      const existing=(await readJsonl(jobMaterialsFile)).find(x=>x.historyId===row.id && x.knowledgeOnly);
      if ((existing && existing.jobId!==jobId) || (row.jobId && row.jobId!==jobId)) return {statusCode:409,error:"Altbestand ist bereits einer anderen Baustelle zugeordnet"};
      const at=existing?.at || new Date().toISOString();
      await appendProjectMaterial(row,{},"project",jobId,jobName,{at,quantity:row.quantity,knowledgeOnly:true,component:existing?.component || clean(body?.component,180)});
      Object.assign(row,{resolution:"project",jobId,jobName,component:existing?.component || clean(body?.component,180),knowledgeOnly:true,resolvedAt:at});
      await writeJson(historyFile,history);
      return {statusCode:200,row,knowledgeOnly:true};
    }

    if (row.requiresReview) return {statusCode:409,error:"Freie Dosierung oder Nachmischung: kein automatischer Dosenabzug. Bitte prüfen."};
    const recorded = (await readJsonl(movementsFile)).find(x => x.historyId === row.id && x.source === "innovatint-history");
    if (recorded) {
      const articles = await readJson(articlesFile, []);
      const article = articles.find(x => x.id === recorded.articleId) || {};
      const resolution = recorded.reason === "mixed_stock" ? "stock" : recorded.reason;
      await appendProjectMaterial(row, article, resolution, recorded.jobId, recorded.jobName, recorded);
      Object.assign(row, {status:"resolved",resolution,component:recorded.component || "",jobId:recorded.jobId,jobName:recorded.jobName,resolvedAt:recorded.at,articleId:recorded.articleId,stockBefore:recorded.before,stockAfter:recorded.after});
      await writeJson(historyFile,history); await markTaskDone(row.taskId);
      return {statusCode:200,row,alreadyResolved:true};
    }
    const aliases = { verkauf: "sale", baustelle: "project", lager: "stock", fehlmischung: "waste", waste: "waste", stock: "stock", sale: "sale", project: "project" };
    const resolution = aliases[norm(body?.resolution)] || "";
    if (!resolution) return { statusCode: 400, error: "Verkauf, Baustelle, Lager oder Fehlmischung wählen" };
    const jobId = resolution === "project" ? clean(body?.jobId, 80) : "";
    const jobName = resolution === "project" ? clean(body?.jobName, 180) : "";
    if (resolution === "project" && (!jobId || !/^[A-Za-z0-9_-]+$/.test(jobId))) return { statusCode: 400, error: "Baustelle fehlt" };

    const articles = await readJson(articlesFile, []);
    const match = await findArticleForMix(row, articles);
    const mixKey = identityKey({product:row.productName,baseCode:row.baseCode||row.baseName,size:row.size});
    const complete = Boolean(norm(row.productName) && baseKey(row.baseCode||row.baseName) && sizeLiters(row.size)>0);
    const eligible = articles.filter(a=>a && a.id && a.active!==false && sizeLiters(row.size)>0 && sizeLiters(a.size)===sizeLiters(row.size));
    const mappings = await readJson(mappingsFile, {});
    if (!mappings || Array.isArray(mappings) || typeof mappings!=="object") throw Error("Artikelzuordnungen sind besch?digt");
    const learned = complete && mappings[mixKey];
    const learnedArticle = learned && eligible.find(a=>a.id===learned.articleId && identityKey(a)===learned.articleIdentity);
    const chosenId = clean(body?.articleId,220);
    let article = chosenId ? eligible.find(a=>String(a.id)===chosenId) : (learnedArticle || (!learned && match.article));
    if (!article) {
      const stockMap = await readLatestStockMap(root);
      const candidates = eligible.map(a=>({id:a.id,product:a.product,base:a.baseName||a.baseCode,size:a.size,stockCode:a.stockCode,stock:stockForArticle(a,stockMap).stock,exact:match.candidates.some(x=>x.id===a.id)})).sort((a,b)=>Number(b.exact)-Number(a.exact)||String(a.product).localeCompare(String(b.product),'de'));
      return {statusCode:409,error:chosenId?"Artikel nicht verf?gbar oder falsche Gebindegr??e":"Lagerartikel bitte manuell ausw?hlen",needsArticle:true,canRemember:complete,
        mix:{product:row.productName,base:row.baseName||row.baseCode,size:row.size},matches:candidates};
    }
    if (chosenId && body?.confirmArticle!==true) return {statusCode:400,error:"Bitte Lagerartikel ausdr?cklich best?tigen"};
    if (chosenId && body?.rememberArticle===true && !complete) return {statusCode:400,error:"Unvollst?ndige Mischdaten k?nnen nicht gelernt werden"};
    const stockMap = await readLatestStockMap(root);
    const resolvedStock = stockForArticle(article, stockMap);
    const quantity = Math.max(1, Math.round(Math.abs(Number(row.quantity || 1))));
    const before = Number(resolvedStock.stock || 0), after = before - quantity;
    if (after < 0) return { statusCode: 409, error: `Nicht genug Bestand (${before})`, articleId: article.id };

    const at = new Date().toISOString();
    article.stock = after; article.updatedAt = at;
    const reason = resolution === "project" ? "project" : resolution === "sale" ? "sale" : resolution === "stock" ? "mixed_stock" : "waste";
    const movement = {
      at, articleId: article.id || "", ean: article.ean || "", stockCode: article.stockCode || "",
      product: article.product || row.productName || "", baseCode: article.baseCode || row.baseCode || "",
      baseName: article.baseName || row.baseName || row.baseCode || "", size: article.size || row.size || "",
      direction: "out", quantity, delta: -quantity, before, after, reason, jobId, jobName, component: resolution === "project" ? clean(body?.component,180) : "",
      colourTone: row.colourCode || row.colourName || "", historyId: row.id, mixedAt: row.mixedAt,
      source: "innovatint-history", user: clean(body?.user || "KRISTINE Misch-History", 120),
      purchasePrice: Number(article.purchasePrice || 0), salePrice: Number(article.salePrice || 0),
    };
    await appendJsonl(movementsFile, movement);
    await writeJson(articlesFile, articles);
    if (chosenId && body?.rememberArticle===true) {
      mappings[mixKey]={articleId:article.id,articleIdentity:identityKey(article),updatedAt:at,historyId:row.id,user:movement.user};
      await writeJson(mappingsFile,mappings);
    }
    await appendProjectMaterial(row, article, resolution, jobId, jobName, movement);

    row.component = movement.component; row.status = "resolved"; row.resolution = resolution; row.jobId = jobId; row.jobName = jobName;
    row.resolvedAt = at; row.resolvedBy = movement.user; row.articleId = article.id || "";
    row.stockBefore = before; row.stockAfter = after;
    await writeJson(historyFile, history);
    await markTaskDone(row.taskId);
    return { statusCode: 200, row, article, movement };
  }

  // Zuordnungskorrektur ohne zweiten Lagerabgang. Originalbewegung bleibt
  // unveraendert, jede Korrektur wird separat und unveraenderlich protokolliert.
  async function correctMix(id, body, actor) {
    const history = await readJson(historyFile, []);
    if (!Array.isArray(history)) throw Error("Misch-History ist beschädigt");
    const row=history.find(item=>String(item?.id||"")===String(id));
    if(!row)return {statusCode:404,error:"Mischung nicht gefunden"};
    if(row.status!=="resolved" || row.requiresReview || !["sale","stock","waste","project"].includes(row.resolution))
      return {statusCode:409,error:"Diese Mischung ist nicht als normaler Lagerabgang korrigierbar"};
    const allowed={sale:"sale",project:"project",stock:"stock",waste:"waste"};
    const resolution=allowed[norm(body?.resolution)]||"";
    if(!resolution)return {statusCode:400,error:"Neue Zuordnung auswählen"};
    const jobId=resolution==="project"?clean(body?.jobId,80):"";
    const jobName=resolution==="project"?clean(body?.jobName,180):"";
    const component=resolution==="project"?clean(body?.component,180):"";
    if(resolution==="project"&&(!/^[A-Za-z0-9_-]{1,80}$/.test(jobId)||!jobName))
      return {statusCode:400,error:"Bitte eine gültige Baustelle auswählen"};
    if(row.resolution===resolution && (resolution!=="project"||row.jobId===jobId))
      return {statusCode:200,row,unchanged:true};
    // Bereits eingetragenes Baustellenwissen kann nicht ohne Gegenbuchung geloescht werden.
    if(row.resolution==="project")
      return {statusCode:409,error:"Baustellenbuchungen benötigen eine separate Korrektur des Projektwissens. Keine Änderung vorgenommen."};
    const movements=await readJsonl(movementsFile);
    const recorded=movements.find(x=>x.historyId===row.id && x.source==="innovatint-history" && x.direction==="out");
    if(!recorded)return {statusCode:409,error:"Original-Lagerabgang nicht gefunden; keine sichere Korrektur möglich"};
    if(row.articleId && String(row.articleId)!==String(recorded.articleId))
      return {statusCode:409,error:"Lagerartikel weicht vom Original ab; keine Änderung vorgenommen"};
    const article=(await readJson(articlesFile,[])).find(x=>String(x.id)===String(recorded.articleId));
    if(!article)return {statusCode:409,error:"Originalartikel nicht mehr vorhanden; keine Änderung vorgenommen"};
    const at=new Date().toISOString();
    const previous=row.resolution;
    const identity=clean(actor||"KRISTINE Farben/Lager",120);
    const correction={at,historyId:row.id,from:previous,to:resolution,jobId,jobName,component,
      originalMovementAt:recorded.at,articleId:recorded.articleId,stockChanged:false,user:identity};
    // Keine zusaetzliche Lagerbewegung; Projektmaterial wird nur im Ziel "project" erfasst.
    if(resolution==="project") {
      await appendProjectMaterial(row,article,"project",jobId,jobName,
        {...recorded,at,jobId,jobName,component,knowledgeOnly:false});
    }
    await appendJsonl(correctionFile,correction);
    row.originalResolution=row.originalResolution||previous;
    row.resolution=resolution;row.jobId=jobId;row.jobName=jobName;row.component=component;
    row.correctedAt=at;row.correctedBy=identity;
    await writeJson(historyFile,history);
    return {statusCode:200,row,stockChanged:false,correction};
  }

  function aggregateStats(movements, articles, year, history=[]) {
    const articleById = new Map((Array.isArray(articles) ? articles : []).map(article => [String(article?.id || ""), article]));
    const groups = { sale: [], project: [], waste: [], mixed_stock: [] };
    const classifications=new Map((Array.isArray(history)?history:[]).filter(row=>row.status==="resolved")
      .map(row=>[String(row.id),row.resolution]));
    for (const movement of movements) {
      if (String(movement?.direction || "") !== "out") continue;
      const at = String(movement?.at || "");
      if (!at.startsWith(`${year}-`)) continue;
      const original=String(movement?.reason||"");
      const effective=movement.source==="innovatint-history" && movement.historyId
        ? classifications.get(String(movement.historyId)) : null;
      const reason=effective==="stock"?"mixed_stock":(["sale","project","waste"].includes(effective)?effective:original);
      if(groups[reason])groups[reason].push(movement);
    }
    const summarize = rows => {
      let pieces = 0, liters = 0, value = 0;
      const products = new Map(), colours = new Map();
      for (const row of rows) {
        const qty = Math.max(0, Number(row.quantity || 0));
        const article = articleById.get(String(row.articleId || "")) || {};
        pieces += qty; liters += sizeLiters(row.size || article.size) * qty;
        value += qty * Number(row.salePrice || article.salePrice || 0);
        const product = clean(row.product || article.product || "Unbekannt", 180) || "Unbekannt";
        const colour = clean(row.colourTone || "ungemischt", 180) || "ungemischt";
        products.set(product, (products.get(product) || 0) + qty);
        colours.set(colour, (colours.get(colour) || 0) + qty);
      }
      return { pieces: Number(pieces.toFixed(3)), liters: Number(liters.toFixed(3)), value: Number(value.toFixed(2)),
        products: [...products.entries()].map(([name, quantity]) => ({ name, quantity })).sort((a,b) => b.quantity - a.quantity),
        colours: [...colours.entries()].map(([name, quantity]) => ({ name, quantity })).sort((a,b) => b.quantity - a.quantity) };
    };
    return { year, sale: summarize(groups.sale), project: summarize(groups.project), waste: summarize(groups.waste), mixedStock: summarize(groups.mixed_stock) };
  }

  app.post("/admin/api/paint/bridge/history", async (req, res) => {
    if (!await requireBridge(req, res)) return;
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 5000) : [];
      const result = await serial(() => ingest(rows, req.body?.machine || "", { baseline: req.body?.baseline === true, createTasks: req.body?.createTasks !== false }));
      res.json({ ok: true, ...result });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });

  app.get("/admin/api/paint/mix-history", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const status = clean(req.query.status || "open", 20).toLowerCase();
      const rows = await readJson(historyFile, []);
      const items = (Array.isArray(rows) ? rows : []).filter(row => status === "all" || String(row.status || "open") === status)
        .sort((a,b) => String(b.mixedAt || b.importedAt || "").localeCompare(String(a.mixedAt || a.importedAt || "")));
      res.json({ ok: true, items, count: items.length, status });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });

  app.get("/admin/api/paint/mix-history/status", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const [state, rows] = await Promise.all([readJson(syncStateFile, {}), readJson(historyFile, [])]);
      const list = Array.isArray(rows) ? rows : [];
      const last = Date.parse(String(state.lastSyncAt || ""));
      const ageMinutes = Number.isFinite(last) ? Math.max(0, Math.floor((Date.now() - last) / 60000)) : null;
      const timeParts = new Intl.DateTimeFormat("en-GB", {
        timeZone:"Europe/Vienna", hour:"2-digit", minute:"2-digit", hourCycle:"h23",
      }).formatToParts(new Date());
      const time = Object.fromEntries(timeParts.map(part => [part.type,part.value]));
      const minuteOfDay = Number(time.hour) * 60 + Number(time.minute);
      // Fuenf Minuten Anlaufzeit; danach gilt die Historie nur als aktuell,
      // wenn in den vergangenen 10 Minuten eine erfolgreiche Abfrage ankam.
      const expected = minuteOfDay >= 6*60+20 && minuteOfDay <= 18*60+30;
      const stale = expected && (ageMinutes === null || ageMinutes > 10);
      res.set("Cache-Control","no-store");
      res.json({
        ok:true, connectorVersion:2, state,
        open:list.filter(row => row.status === "open").length, total:list.length,
        schedule:"Täglich 06:15–18:30 · jede Minute",
        stale, expected, ageMinutes, lastSyncAt:state.lastSyncAt || null,
      });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });

  app.post("/admin/api/paint/mix-history/tasks/repair", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const result = await serial(async () => {
        const rows = await readJson(historyFile, []);
        const list = Array.isArray(rows) ? rows : [];
        const taskSync = await reconcileOpenMixTasks(list);
        if (taskSync.linked) await writeJson(historyFile, list);
        return taskSync;
      });
      res.json({ ok: true, ...result });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });

  // A free dispense is a real tinting event, but not evidence that an LG paint can was consumed.
  // Annotate it as a sample without mutating stocks, the machine history or its raw payload.
  app.post("/admin/api/paint/mix-history/:id/sample", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const result = await serial(async () => {
        const rows = await readJson(historyFile, []);
        if (!Array.isArray(rows)) throw new Error("Misch-History ist beschädigt");
        const row = rows.find(item => String(item?.id || "") === String(req.params.id));
        if (!row) return { statusCode:404,error:"Mischung nicht gefunden" };
        if (!row.requiresReview && row.resolution !== "sample") return { statusCode:409,error:"Nur freie Dosierungen können hier als Muster erfasst werden" };
        if (row.status === "resolved" && row.resolution !== "sample") return { statusCode:409,error:"Bereits anderweitig gebucht" };
        const colourName=clean(req.body?.colourName,180),productName=clean(req.body?.productName,180);
        const jobName=clean(req.body?.project,180),notes=clean(req.body?.notes,500);
        const materialAmount=number(req.body?.materialAmount,-1);
        const unit=clean(req.body?.unit,12).toLowerCase();
        if (!colourName || !productName) return {statusCode:400,error:"Farbton und Material sind erforderlich"};
        if (!(materialAmount>0 && materialAmount<=1000) || !["g","kg","ml","l"].includes(unit)) return {statusCode:400,error:"Menge und Einheit prüfen"};
        if (!jobName) return {statusCode:400,error:"Projekt oder Musterbezeichnung fehlt"};
        const now=new Date().toISOString();
        // Only supplementary metadata, never the original machine facts.
        row.sample={
          colourName,productName,project:jobName,materialAmount,unit,notes,
          savedAt:now
        };
        row.status="resolved";
        row.resolution="sample";
        row.resolvedAt=now;
        row.knowledgeOnly=true;
        await writeJson(historyFile,rows);
        await markTaskDone(row.taskId);
        return {statusCode:200,row,stockChanged:false};
      });
      if (result.error) return res.status(result.statusCode).json({ok:false,...result});
      res.json({ok:true,...result});
    } catch (error) { res.status(500).json({ok:false,error:String(error?.message || error)}); }
  });

  app.post("/admin/api/paint/mix-history/:id/correct",async(req,res)=>{
    if(!requireAdmin(req,res))return;
    try{
      const actor=req.kristineActor?.name || req.headers?.["x-krista-user-name"] || "KRISTINE Farben/Lager";
      const result=await serial(()=>correctMix(req.params.id,req.body||{},actor));
      if(result.error)return res.status(result.statusCode||400).json({ok:false,...result});
      res.status(result.statusCode||200).json({ok:true,...result});
    }catch(error){res.status(500).json({ok:false,error:String(error?.message||error)});}
  });

  app.post("/admin/api/paint/mix-history/:id/resolve", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const result = await serial(() => resolveMix(req.params.id, req.body || {}));
      if (result.error) return res.status(result.statusCode || 400).json({ ok: false, ...result });
      res.status(result.statusCode || 200).json({ ok: true, ...result });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });

  app.get("/admin/api/paint/sales-stats", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const year = /^20\d{2}$/.test(String(req.query.year || "")) ? String(req.query.year) : viennaDate().slice(0,4);
      const [movements, articles] = await Promise.all([readJsonl(movementsFile), readJson(articlesFile, [])]);
      const history=await readJson(historyFile,[]);
      res.json({ ok: true, ...aggregateStats(movements, articles, year, history) });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });

  app.get("/admin/api/paint/job-materials", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const jobId = clean(req.query.jobId, 80);
      const rows = await readJsonl(jobMaterialsFile);
      const items = jobId ? rows.filter(row => String(row.jobId || "") === jobId) : rows;
      res.json({ ok: true, items, count: items.length });
    } catch (error) { res.status(500).json({ ok: false, error: String(error?.message || error) }); }
  });
}

module.exports = { registerPaintMixHistory };
