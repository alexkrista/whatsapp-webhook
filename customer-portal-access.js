"use strict";

const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), QRCode = require("qrcode");
const { sanitizeCustomerPortal, customerContactDefaults } = require("./customer-portal");
const { sanitizePortalRecipient } = require("./workflow-contacts");
const { createAliasResolver } = require("./job-renumber");
const { dedupeReports } = require("./public/ui/regie-billing-state");
const { readMaterialSources, collectCustomerMaterials } = require("./customer-portal-materials");
const { readCustomerInvoices, invoiceView } = require("./customer-portal-invoices");
const { registerCustomerExports } = require("./customer-portal-export");
const { pointTitle, customerPointView, updatePointAndTask } = require("./customer-portal-points");
const { OFFER_TERMS } = require("./offer-terms");
const { PDFDocument } = require("pdf-lib");
const { PDFParse } = require("pdf-parse");
const { cleanDate:cleanOrderScheduleDate, customerScheduleView } = require("./order-schedule-workflow");
const { cleanOfferSchedule, customerOfferSchedule } = require("./offer-scheduling");
const safeId = id => /^[A-Za-z0-9_-]{1,80}$/.test(String(id || ""));
const hash = text => crypto.createHash("sha256").update(String(text)).digest("hex");
const random = () => crypto.randomBytes(32).toString("base64url");
const read = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch(e) { if(e.code === "ENOENT") return fallback; throw e; } };
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive:true }); const tmp=file+"."+crypto.randomUUID()+".tmp"; try { fs.writeFileSync(tmp,JSON.stringify(value,null,2),{mode:0o600}); fs.renameSync(tmp,file); } finally { fs.rmSync(tmp,{force:true}); } };
const clean = (value, max=500) => String(value || "").trim().slice(0,max);
const documentNumber = value => { if(typeof value==="number")return Number.isFinite(value)?value:0;const parsed=Number(String(value||"").replace(/\s/g,"").replace(/\.(?=\d{3}(?:\D|$))/g,"").replace(",","."));return Number.isFinite(parsed)?parsed:0; };
const fail = (status, message) => Object.assign(new Error(message),{status});
const cookieName = "krista_kundenportal";
const cookieOptions = {httpOnly:true,secure:true,sameSite:"lax",path:"/kundenportal"};
const fingerprint = portal => hash(JSON.stringify([portal.customerEmail.toLowerCase(),portal.customerPhone.replace(/\D/g,""),portal.customerName]));
const recipientFingerprint = recipient => hash(JSON.stringify([clean(recipient?.id,80),clean(recipient?.email,180).toLowerCase(),clean(recipient?.phone,80).replace(/\D/g,""),clean(recipient?.name,180)]));
const portalSlug = value => String(value || "projekt").normalize("NFKD").replace(/[\u0300-\u036f]/g,"").replace(/ß/g,"ss").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,80) || "projekt";

function currentCustomerDocuments(rows) {
  const latest = new Map();
  const key = row => row.source === "order-confirmation"
    ? clean(row.confirmationNumber || (row.offerNumber && `AB-${row.offerNumber}`) || row.name || row.storedName || row.id,180).toLowerCase()
    : "";
  const revision = row => Number.isFinite(Number(row.confirmationRevision)) ? Number(row.confirmationRevision) : 0;
  const created = row => Date.parse(row.renderedAt || row.importedAt || row.documentDate) || 0;
  rows.forEach((row,index) => {
    const number = key(row);
    if (!number) return;
    const previous = latest.get(number);
    if (!previous || revision(row) > revision(previous.row) || (revision(row) === revision(previous.row) && created(row) > created(previous.row))) {
      latest.set(number,{row,index});
    }
  });
  // Select the current version before checking visibility, so hiding it cannot
  // expose an older AB. Historical PDFs remain available to the office.
  return rows.filter((row,index) => (!key(row) || latest.get(key(row)).index === index) && row.customerVisible === true && row.type !== "regie_report");
}

// Customer points have their own durable files. The ordinary task reader merges
// them by ID, so an old browser's bulk save cannot discard a new customer point.
function mergePortalTasks(dataDir, tasks) {
  const dir=path.join(dataDir,"_kristine/customer-portal-tasks"), known=new Set(tasks.map(row=>row.id)), rows=[...tasks];
  if(!fs.existsSync(dir))return rows;
  for(const name of fs.readdirSync(dir).filter(name=>/^[a-f0-9-]+\.json$/.test(name))) {
    const task=read(path.join(dir,name),null);if(task?.id&&!known.has(task.id)){rows.push(task);known.add(task.id)}
  }
  return rows;
}

function registerCustomerAccess(app, options) {
  const {dataDir,requireAdmin,readJobMeta,writeJobMeta,appendJobHistory,collectionMembers,readDocumentation,writeDocumentation,listJobMedia,readEmployees}=options;
  const activity=async(jobId,event)=>{
    try{return await options.onActivity?.(jobId,event)}catch(error){console.error("CUSTOMER_ACTIVITY_NOTICE_FAILED",{jobId,error:error.message});return {sent:false,error:error.message}}
  };
  const root=path.join(dataDir,"_system/customer-access"), origin=new URL(options.publicBaseUrl || "https://protokoll.krista.at").origin;
  const now=options.now || Date.now, aliases=createAliasResolver(dataDir);
  const guard=fn=>async(req,res)=>{try{await fn(req,res)}catch(e){res.status(e.status||500).json({ok:false,error:e.status?e.message:"Kundenportal derzeit nicht verfügbar. Bitte erneut versuchen."})}};
  const portalEventsFile=path.join(root,"portal-activity.jsonl");
  const portalReadFile=path.join(root,"portal-activity-read.json");
  const portalEvent=(ctx,action,detail="")=>{
    if(ctx?.grant?.preview)return;
    const row={id:crypto.randomUUID(),at:new Date(now()).toISOString(),jobId:ctx.jobId,customer:clean(ctx.recipient?.name||ctx.portal.customerName||ctx.meta.name,160),action:clean(action,100),detail:clean(detail,200)};
    fs.mkdirSync(root,{recursive:true});fs.appendFileSync(portalEventsFile,JSON.stringify(row)+"\n");
  };
  const portalEntries=()=>{
    if(!fs.existsSync(portalEventsFile))return [];
    return fs.readFileSync(portalEventsFile,"utf8").split(/\r?\n/).filter(Boolean).slice(-500).map(line=>{try{return JSON.parse(line)}catch{return null}}).filter(Boolean).reverse();
  };
  app.get("/admin/api/customer-portal/activity",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const read=readPortalActivityIds();
    res.setHeader("Cache-Control","no-store");
    res.json({ok:true,items:portalEntries().map(row=>({...row,read:!!read[row.id]}))});
  }));
  const readPortalActivityIds=()=>read(portalReadFile,{});
  app.post("/admin/api/customer-portal/activity/read",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const ids=Array.isArray(req.body?.ids)?req.body.ids.filter(id=>typeof id==="string"&&/^[a-f0-9-]{36}$/.test(id)).slice(0,500):[];
    const known=new Set(portalEntries().map(x=>x.id)),state=readPortalActivityIds();
    ids.filter(id=>known.has(id)).forEach(id=>state[id]=new Date(now()).toISOString());
    write(portalReadFile,state);res.json({ok:true});
  }));
  const grantPath=id=>path.join(root,"invitations",id+".json");
  const sessionPath=value=>path.join(root,"sessions",hash(value)+".json");
  const accountPath=jobId=>path.join(root,"password-accounts",String(jobId)+".json");
  const offerPath=jobId=>path.join(dataDir,jobId,".offer-draft.json");
  const offerSnapshotPath=(jobId,number,revision)=>path.join(dataDir,jobId,"_offers",`offer-${number}-v${revision}.json`);
  const offerPdfName=(number,revision)=>`angebot-${String(number).replace(/[^A-Za-z0-9_-]/g,"")}-v${Math.max(1,Number(revision)||1)}.pdf`;
  const offerPdfSnapshotPath=(jobId,number,revision)=>path.join(dataDir,jobId,"_offers",offerPdfName(number,revision));
  const offerPdfManifestPath=(jobId,number,revision)=>offerPdfSnapshotPath(jobId,number,revision)+".json";
  const writeBuffer=(file,buffer)=>{fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+"."+crypto.randomUUID()+".tmp";try{fs.writeFileSync(tmp,buffer);fs.renameSync(tmp,file)}finally{fs.rmSync(tmp,{force:true})}};
  async function separateLegacyOfferLegalAnnex(jobId,offer,storedName,source,manifest={}) {
    if(source!=="offer-browser-render"||offer?.acceptance||manifest.legalAnnexCheckedAt)return manifest;
    const snapshot=offerPdfSnapshotPath(jobId,offer.number,offer.revision),buffer=secureFile(jobId,"_offers/"+storedName)&&fs.readFileSync(snapshot);if(!buffer)return manifest;
    let parsed;
    const parser=new PDFParse({data:buffer});
    try{parsed=await parser.getText()}catch{return manifest}finally{await parser.destroy().catch(()=>{})}
    const annexIndex=(parsed.pages||[]).findIndex(page=>/ALLGEMEINE\s+GESCH(?:Ä|AE)FTSBEDINGUNGEN/i.test(String(page?.text||"")));
    const checkedAt=new Date(now()).toISOString(),nextManifest={...manifest,offerNumber:offer.number,offerRevision:offer.revision,storedName,source,legalAnnexCheckedAt:checkedAt};
    if(annexIndex>0){
      const pdf=await PDFDocument.load(buffer),originalPageCount=pdf.getPageCount();
      if(annexIndex<originalPageCount){
        const historyDir=path.join(dataDir,jobId,"_offers/history"),stamp=checkedAt.replace(/[:.]/g,"-");fs.mkdirSync(historyDir,{recursive:true});fs.copyFileSync(snapshot,path.join(historyDir,`${path.basename(storedName,".pdf")}-mit-agb-${stamp}.pdf`));
        for(let index=originalPageCount-1;index>=annexIndex;index--)pdf.removePage(index);
        const offerOnly=Buffer.from(await pdf.save()),documentation=secureFile(jobId,"_documentation/"+storedName);writeBuffer(snapshot,offerOnly);if(documentation)writeBuffer(documentation,offerOnly);
        Object.assign(nextManifest,{legalAnnexSeparatedAt:checkedAt,originalPageCount,offerPageCount:annexIndex});
      }
    }
    write(offerPdfManifestPath(jobId,offer.number,offer.revision),nextManifest);return nextManifest;
  }

  async function mainId(id) {
    if(!safeId(id))throw fail(404,"Akte nicht gefunden.");
    const resolved=await options.resolveMain?.(id) || id;
    if(!safeId(resolved))throw fail(404,"Akte nicht gefunden.");
    return aliases.canonical(resolved);
  }
  async function scope(id) {
    const jobId=await mainId(id),meta=await readJobMeta(jobId),portal=sanitizeCustomerPortal(meta.customerPortal);
    if(!meta.name||portal.status==="off")throw fail(403,"Dieser Kundenzugang ist nicht freigegeben.");
    const members=portal.mode==="collection" ? await collectionMembers(jobId) || [] : [];
    const selected=new Set(portal.includedJobIds);
    const jobIds=[...new Set([jobId,...members.filter(id=>id!==jobId&&selected.has(id))])].filter(safeId);
    return {jobId,meta,portal,jobIds,label:portal.mode==="collection"?"S"+jobId:jobId};
  }
  const normalizeLogin=value=>String(value||"").normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim().replace(/\s+/g," ");
  function loginAliases(current) {
    const owner=current.meta?.projectContacts?.owner||{},master=current.meta?.customerMaster||{},values=[
      current.portal.customerName,customerContactDefaults(current.meta).customerName,current.meta?.contactName,master.name,
      owner.customer,owner.company,owner.sharedLastName,owner.womanLastName,owner.manLastName,
      ...(current.portal.recipients||[]).map(row=>row.name),
    ];
    const aliases=new Set;
    for(const value of values){
      const full=normalizeLogin(value);if(!full)continue;aliases.add(full);
      for(const part of full.split(/\s+und\s+/)){
        const words=part.split(" ").filter(Boolean),suffixes=new Set(["gmbh","kg","og","ag","co","mbh","e u","eu"]);
        while(words.length&&suffixes.has(words.at(-1)))words.pop();
        if(words.length)aliases.add(words.at(-1));
      }
    }
    return [...aliases].filter(value=>value.length>=2).slice(0,40);
  }
  const passwordHash=(password,salt)=>crypto.scryptSync(String(password),salt,32).toString("hex");
  function passwordMatches(account,password){
    if(!account?.passwordSalt||!/^[a-f0-9]{64}$/.test(String(account.passwordHash||"")))return false;
    const candidate=passwordHash(password,account.passwordSalt);return crypto.timingSafeEqual(Buffer.from(account.passwordHash,"hex"),Buffer.from(candidate,"hex"));
  }
  function passwordAccounts(){
    const dir=path.join(root,"password-accounts");if(!fs.existsSync(dir))return [];
    return fs.readdirSync(dir).filter(name=>/^[A-Za-z0-9_-]{1,80}\.json$/.test(name)).map(name=>read(path.join(dir,name),null)).filter(Boolean);
  }
  function selectedRecipient(portal, recipientId) {
    const id=clean(recipientId,80);
    return id?(portal.recipients||[]).find(row=>row.id===id):null;
  }
  async function issueInvitation(id,{preview=false,pointId="",recipientId="",purpose="portal",offerNumber="",offerRevision=0}={}) {
    const current=await scope(id);
    if(!Object.values(current.portal.modules).some(Boolean))throw fail(400,"Bitte mindestens einen Bereich freigeben.");
    const recipient=selectedRecipient(current.portal,recipientId);
    if(recipientId&&!recipient)throw fail(400,"Der ausgewählte Empfänger ist nicht mehr in den Stammdaten gespeichert.");
    const grantId=crypto.randomBytes(16).toString("hex"),secret=random();
    const offerPurpose=purpose==="offer";
    const grant={id:grantId,jobId:current.jobId,jobIds:current.jobIds,recipientId:recipient?.id||"",recipient:recipient?sanitizePortalRecipient(recipient):null,contact:recipient?recipientFingerprint(recipient):fingerprint(current.portal),secretHash:hash(secret),createdAt:now(),expiresAt:now()+(preview?600000:offerPurpose?90*86400000:7*86400000),preview,purpose:offerPurpose?"offer":"portal",offerNumber:offerPurpose?clean(offerNumber,20):"",offerRevision:offerPurpose?Math.max(1,Number(offerRevision)||1):0};
    write(grantPath(grantId),grant);
    const focus=/^[a-f0-9-]{36}$/.test(String(pointId||""))?`&punkt=${pointId}`:"";
    const portalUrl=origin+"/kundenportal#zugang="+grantId+"."+secret+focus;
    const qrSvg=offerPurpose?await QRCode.toString(portalUrl,{type:"svg",errorCorrectionLevel:"M",margin:1,width:220,color:{dark:"#17211b",light:"#ffffff"}}):"";
    return {ok:true,grantId,portalUrl,qrSvg,expiresAt:new Date(grant.expiresAt).toISOString(),jobId:current.jobId,purpose:grant.purpose,offerNumber:grant.offerNumber,offerRevision:grant.offerRevision,recipient:grant.recipient};
  }
  function readSession(req) {
    const raw=String(req.headers.cookie||"").split(";").map(s=>s.trim()).find(s=>s.startsWith(cookieName+"="))?.slice(cookieName.length+1)||"";
    return /^[A-Za-z0-9_-]{43}$/.test(raw)?read(sessionPath(raw),null):null;
  }
  async function context(req) {
    const session=readSession(req);
    if(!session||session.expiresAt<=now())throw fail(401,"Bitte anmelden oder den persönlichen Einladungslink öffnen.");
    if(session.authMode==="password"){
      if(session.mustChangePassword)throw fail(428,"Bitte zuerst ein eigenes Passwort festlegen.");
      const current=await scope(session.jobId),account=read(accountPath(current.jobId),null);
      if(!account||account.revoked||session.contact!==fingerprint(current.portal))throw fail(401,"Dieser Zugang wurde geändert. Bitte erneut anmelden.");
      return {...current,session,grant:{id:`password-${current.jobId}`,jobId:current.jobId,jobIds:current.jobIds,contact:session.contact,preview:false,purpose:"portal"},recipient:null};
    }
    const grant=read(grantPath(session.grantId),null);
    if(!grant||grant.revoked)throw fail(401,"Dieser Zugang wurde beendet. Bitte einen neuen Link anfordern.");
    const current=await scope(grant.jobId);
    const recipient=grant.recipientId?selectedRecipient(current.portal,grant.recipientId):null,currentFingerprint=recipient?recipientFingerprint(recipient):fingerprint(current.portal);
    if(grant.contact!==currentFingerprint)throw fail(401,"Die Freigabe wurde geändert. Bitte den neuen Einladungslink öffnen.");
    return {...current,session,grant,recipient,jobIds:current.jobIds.filter(id=>grant.jobIds.includes(id))};
  }
  function sameOrigin(req) { if(req.headers.origin!==origin)throw fail(403,"Anfrage nicht erlaubt."); }
  const attempts=new Map();
  function throttle(req,identity="",limit=30) {
    const key=(req.ip||req.socket?.remoteAddress||"")+"|"+normalizeLogin(identity),time=now(),previous=attempts.get(key),record=previous&&previous.until>time?previous:{count:0,until:time+900000};
    if(++record.count>limit)throw fail(429,"Zu viele Versuche. Bitte später erneut versuchen.");attempts.set(key,record);
    if(attempts.size>1000)for(const [key,row]of attempts)if(row.until<=time)attempts.delete(key);
  }
  function resetJob(jobId) {
    const dir=path.join(root,"invitations");if(fs.existsSync(dir))for(const name of fs.readdirSync(dir).filter(n=>/^[a-f0-9]{32}\.json$/.test(n))) {
      const file=path.join(dir,name),grant=read(file,null);if(grant?.jobId===jobId&&!grant.revoked)write(file,{...grant,revoked:true});
    }
    const account=read(accountPath(jobId),null);if(account)write(accountPath(jobId),{...account,revoked:true,revokedAt:now()});
  }
  function listInvitations(jobId) {
    const dir=path.join(root,"invitations");if(!fs.existsSync(dir))return [];
    return fs.readdirSync(dir).filter(name=>/^[a-f0-9]{32}\.json$/.test(name)).map(name=>read(path.join(dir,name),null)).filter(grant=>grant?.jobId===String(jobId)).sort((a,b)=>Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,100).map(grant=>({
      id:grant.id,recipientId:grant.recipientId||"legacy",recipient:grant.recipient||null,createdAt:new Date(grant.createdAt).toISOString(),expiresAt:new Date(grant.expiresAt).toISOString(),sentAt:grant.sentAt?new Date(grant.sentAt).toISOString():null,readAt:grant.readAt?new Date(grant.readAt).toISOString():null,channels:grant.channels||[],error:grant.error||"",revoked:!!grant.revoked,expired:grant.expiresAt<=now(),preview:!!grant.preview,
    }));
  }
  app.use("/kundenportal",(req,res,next)=>{
    res.setHeader("Cache-Control","private, no-store");res.setHeader("Referrer-Policy","no-referrer");res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("X-Frame-Options","SAMEORIGIN");
    res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");next();
  });
  app.get("/kundenportal",(_req,res)=>res.sendFile(path.join(options.publicDir,"kundenportal.html")));
  app.get("/projektakte/:slug",(_req,res)=>res.sendFile(path.join(options.publicDir,"kundenportal.html")));
  app.get("/kundenportal/assets/:name",(req,res)=>{
    if(!["kundenportal.js","kundenportal.css"].includes(req.params.name))return res.sendStatus(404);
    res.sendFile(path.join(options.publicDir,"ui",req.params.name));
  });
  app.post("/admin/api/job/:jobId/customer-portal/invitation",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const jobId=await mainId(req.params.jobId),purpose=req.body?.purpose==="offer"?"offer":"portal";
    if(purpose==="offer"){
      const meta=await readJobMeta(jobId),draft=read(offerPath(jobId),null),offerNumber=clean(req.body?.offerNumber,20),offerRevision=Math.max(1,Number(req.body?.offerRevision)||1);
      if(!draft||draft.offerNumber!==offerNumber||Number(draft.offerRevision||1)!==offerRevision)throw fail(409,"Das Angebot wurde inzwischen geändert. Bitte die Druckansicht neu erzeugen.");
      const snapshot=offerSnapshotPath(jobId,offerNumber,offerRevision);if(!read(snapshot,null))write(snapshot,draft);
      const before=sanitizeCustomerPortal(meta.customerPortal),portal=sanitizeCustomerPortal({...before,status:before.status==="active"?"active":"prepared",modules:{...before.modules,projectFile:true}},before);
      if(typeof writeJobMeta!=="function")throw fail(503,"Kundenportal kann derzeit nicht vorbereitet werden.");
      await writeJobMeta(jobId,{customerPortal:{...portal,updatedAt:new Date(now()).toISOString()}});
    }
    // Secrets stay in the fragment: neither access logs nor referrers receive it.
    res.setHeader("Cache-Control","no-store");res.json(await issueInvitation(jobId,{preview:req.body?.preview===true,pointId:req.body?.pointId,recipientId:req.body?.recipientId,purpose,offerNumber:req.body?.offerNumber,offerRevision:req.body?.offerRevision}));
  }));
  app.post("/admin/api/job/:jobId/customer-portal/invitations/send",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const jobId=await mainId(req.params.jobId),meta=await readJobMeta(jobId);
    let portal=sanitizeCustomerPortal(meta.customerPortal);
    if(portal.status==="off"){
      if(typeof writeJobMeta!=="function")throw fail(503,"Kundenportal kann derzeit nicht vorbereitet werden.");
      portal={...portal,status:"prepared",updatedAt:new Date(now()).toISOString()};
      await writeJobMeta(jobId,{customerPortal:portal});
    }
    const current=await scope(jobId);
    if(!Object.values(current.portal.modules).some(Boolean))throw fail(400,"Bitte mindestens einen Bereich freigeben.");
    const requested=Array.isArray(req.body?.recipientIds)?req.body.recipientIds:current.portal.selectedRecipientIds,recipientIds=[...new Set(requested.map(id=>clean(id,80)))].filter(Boolean);
    if(!recipientIds.length)throw fail(400,"Bitte mindestens einen Empfänger auswählen.");
    const results=[];
    for(const recipientId of recipientIds){
      const recipient=selectedRecipient(current.portal,recipientId);
      if(!recipient)throw fail(400,"Der ausgewählte Empfänger ist nicht mehr in den Stammdaten gespeichert.");
      const portalUrl=origin+"/projektakte/"+portalSlug(recipient.name||current.portal.customerName||current.meta.name);
      let delivery={sent:false,channels:[],error:"Automatischer Versand ist nicht eingerichtet."};
      if(typeof options.sendPortalInvitation==="function")try{delivery=await options.sendPortalInvitation({jobId:current.jobId,portalUrl,recipient})||delivery}catch(error){delivery={sent:false,channels:[],error:String(error?.message||error)}}
      results.push({recipient,portalUrl,expiresAt:null,sent:!!delivery.sent,channels:delivery.channels||[],error:clean(delivery.error,500)});
    }
    try{await options.appendJobHistory?.(current.jobId,{type:"customer_portal_access_sent",title:`${results.length} Projektakte(n) versendet`,detail:results.map(row=>`${row.recipient?.roleLabel||"Empfänger"}: ${row.recipient?.name||row.recipient?.email||row.recipient?.phone||"–"} · ${row.sent?(row.channels||[]).join(" + "):"Versand offen"}`).join("\n"),source:"KRISTINE Kundenportal"})}catch{}
    res.json({ok:true,jobId:current.jobId,results});
  }));
  app.post("/kundenportal/api/session",guard(async(req,res)=>{
    sameOrigin(req);throttle(req);
    const match=String(req.body?.ticket||"").match(/^([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/);
    if(!match)throw fail(401,"Bitte einen gültigen Einladungslink öffnen.");
    const grant=read(grantPath(match[1]),null),digest=hash(match[2]);
    if(!grant||grant.revoked||grant.expiresAt<=now()||!crypto.timingSafeEqual(Buffer.from(grant.secretHash),Buffer.from(digest)))throw fail(401,"Der Einladungslink ist abgelaufen oder wurde gesperrt. Bitte Farben Krista um einen neuen Link bitten.");
    const current=await scope(grant.jobId);
    const recipient=grant.recipientId?selectedRecipient(current.portal,grant.recipientId):null,currentFingerprint=recipient?recipientFingerprint(recipient):fingerprint(current.portal);
    if(grant.contact!==currentFingerprint)throw fail(401,"Die Freigabe wurde geändert. Bitte den neuen Link verwenden.");
    write(grantPath(grant.id),{...grant,readAt:grant.readAt||now(),lastOpenedAt:now()});
    const secret=random(),session={grantId:grant.id,expiresAt:now()+(grant.preview?600000:30*86400000),csrf:random()};
    write(sessionPath(secret),session);
    res.cookie(cookieName,secret,{...cookieOptions,maxAge:session.expiresAt-now()});res.json({ok:true});
  }));
  app.post("/kundenportal/api/login",guard(async(req,res)=>{
    sameOrigin(req);const loginName=normalizeLogin(req.body?.loginName),password=String(req.body?.password||"");throttle(req,loginName,10);
    if(loginName.length<2||password.length<1||password.length>128)throw fail(401,"Anmeldung nicht möglich. Bitte Namen und Passwort prüfen.");
    let current=null,account=null,mustChangePassword=false;
    for(const candidate of passwordAccounts().filter(row=>!row.revoked&&(row.loginNames||[]).includes(loginName))){
      if(passwordMatches(candidate,password)){current=await scope(candidate.jobId);account=candidate;break}
    }
    if(!current&&safeId(password)){
      try{current=await scope(password)}catch{current=null}
      const existing=current?read(accountPath(current.jobId),null):null;
      if(current&&(!existing||existing.revoked)&&loginAliases(current).includes(loginName))mustChangePassword=true;
      else current=null;
    }
    if(!current)throw fail(401,"Anmeldung nicht möglich. Bitte Namen und Passwort prüfen.");
    if(account&&account.contact!==fingerprint(current.portal))throw fail(401,"Dieser Zugang wurde geändert. Bitte Farben Krista kontaktieren.");
    const secret=random(),session={authMode:"password",jobId:current.jobId,loginName,contact:fingerprint(current.portal),mustChangePassword,expiresAt:now()+(mustChangePassword?15*60000:30*86400000),csrf:random()};
    write(sessionPath(secret),session);res.cookie(cookieName,secret,{...cookieOptions,maxAge:session.expiresAt-now()});
    if(!mustChangePassword)portalEvent({...current,recipient:null,grant:{preview:false}},"Angemeldet");
    res.json({ok:true,mustChangePassword});
  }));
  app.post("/kundenportal/api/password",guard(async(req,res)=>{
    sameOrigin(req);const session=readSession(req);if(!session||session.authMode!=="password"||!session.mustChangePassword||session.expiresAt<=now())throw fail(401,"Bitte erneut mit dem Startpasswort anmelden.");
    const password=String(req.body?.password||""),confirmation=String(req.body?.confirmation||"");
    if(password!==confirmation)throw fail(400,"Die beiden Passwörter stimmen nicht überein.");
    if(password.length<10||password.length>128||!/\p{L}/u.test(password)||!/\d/.test(password))throw fail(400,"Bitte mindestens 10 Zeichen sowie Buchstaben und eine Zahl verwenden.");
    if(password===session.jobId||normalizeLogin(password)===session.loginName)throw fail(400,"Bitte ein anderes Passwort als Name oder Baustellennummer wählen.");
    const current=await scope(session.jobId),salt=crypto.randomBytes(16).toString("hex"),account={jobId:current.jobId,loginNames:loginAliases(current),loginLabel:current.portal.customerName||customerContactDefaults(current.meta).customerName,contact:fingerprint(current.portal),passwordSalt:salt,passwordHash:passwordHash(password,salt),createdAt:now(),changedAt:now(),revoked:false};
    write(accountPath(current.jobId),account);write(sessionPath(String(req.headers.cookie||"").split(";").map(s=>s.trim()).find(s=>s.startsWith(cookieName+"="))?.slice(cookieName.length+1)||""),{...session,mustChangePassword:false,expiresAt:now()+30*86400000,csrf:random()});
    res.cookie(cookieName,String(req.headers.cookie||"").split(";").map(s=>s.trim()).find(s=>s.startsWith(cookieName+"="))?.slice(cookieName.length+1)||"",{...cookieOptions,maxAge:30*86400000});res.json({ok:true});
  }));
  app.post("/kundenportal/api/logout",guard(async(req,res)=>{
    sameOrigin(req);const session=readSession(req);if(session){const raw=String(req.headers.cookie).split(";").map(s=>s.trim()).find(s=>s.startsWith(cookieName+"="))?.slice(cookieName.length+1);if(raw)fs.rmSync(sessionPath(raw),{force:true})}
    res.clearCookie(cookieName,cookieOptions);res.json({ok:true});
  }));
  function secureFile(jobId,relative) {
    if(!safeId(jobId)||!relative||relative.includes("..")||path.isAbsolute(relative))return null;
    const file=path.resolve(dataDir,jobId,relative),base=path.resolve(dataDir,jobId)+path.sep;
    if(!file.startsWith(base)||!fs.existsSync(file))return null;
    const actual=fs.realpathSync(file),actualBase=fs.realpathSync(path.join(dataDir,jobId))+path.sep;
    return actual.startsWith(actualBase)&&fs.statSync(actual).isFile()?actual:null;
  }
  async function catalog(ctx, includeMaterials = true) {
    const files=new Map(),projects=[],reports=[],materials=[],emptyRegie=()=>({hours:0,labor:0,material:0,total:0,count:0}),regieSummary={billed:emptyRegie(),open:emptyRegie(),total:emptyRegie()};
    const materialSources = ctx.portal.modules.projectFile && includeMaterials
      ? await readMaterialSources({ dataDir, jobIds:ctx.jobIds, canonicalId:id=>aliases.canonical(id), listDaysForJob:options.listDaysForJob, regiePathForDay:options.regiePathForDay })
      : null;
    const add=(jobId,type,name,physical,group,date="")=>{
      if(!physical)return null;const id=hash(jobId+"|"+type+"|"+physical).slice(0,32),url="/kundenportal/api/file/"+encodeURIComponent(jobId)+"/"+id;
      if(!files.has(id))files.set(id,{id,jobId,name:clean(name,180),type,group,date,url,physical});return url;
    };
    for(const jobId of ctx.jobIds) {
      const meta=jobId===ctx.jobId?ctx.meta:await readJobMeta(jobId);
      projects.push({jobId,name:meta.name,address:[meta.street,meta.houseNumber,meta.postalCode,meta.city].filter(Boolean).join(" ")});
      const documents=(await readDocumentation(jobId)).filter(row=>row&&typeof row==="object");
      if(ctx.portal.modules.projectFile) {
        const calc=read(path.join(dataDir,jobId,".order-calculation.json"),{}),doc=calc.sourceDocument;
        if(doc?.storedName&&path.basename(doc.storedName)===doc.storedName)add(jobId,"pdf",doc.name||"Auftrag",secureFile(jobId,"_auftrag/"+doc.storedName),"documents");
        const visibleDocuments=currentCustomerDocuments(documents),seenOffers=new Set();
        for(const row of visibleDocuments){
          const documentName=clean(row.name,180),numberFromName=documentName.match(/^Angebot\s+(\d+)\.pdf$/i)?.[1]||"";
          if(row.type==="offer"||numberFromName){
            const offerKey=clean(row.offerNumber,20)||numberFromName||documentName.toLowerCase();
            if(seenOffers.has(offerKey))continue;
            seenOffers.add(offerKey);
          }
          if(row.storedName&&path.basename(row.storedName)===row.storedName&&/\.pdf$/i.test(row.storedName))add(jobId,"pdf",documentName||"Dokument",secureFile(jobId,"_documentation/"+row.storedName),"documents");
        }
        for(const row of await listJobMedia({dataDir,jobId,includeCollection:false})) {
          if(!/\.(jpe?g|png|webp|gif|mp4|mov|webm)$/i.test(row.file||""))continue;
          const normalized=String(row.file).replace(/\\/g,"/"),first=normalized.split("/")[0];
          let physical=null;
          // listJobMedia already applies the current photo assignment. A reassigned
          // photo can still be stored in its original job's directory.
          if(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(first))physical=secureFile(first,normalized.split("/").slice(1).join("/"));
          else if(normalized.startsWith("_kristine/media/")) {
            const full=path.resolve(dataDir,normalized),mediaRoot=path.resolve(dataDir,"_kristine/media")+path.sep;
            if(!normalized.includes("..")&&fs.existsSync(full)&&fs.realpathSync(full).startsWith(mediaRoot)&&fs.statSync(full).isFile())physical=full;
          }
          add(jobId,/\.(mp4|mov|webm)$/i.test(normalized)?"video":"photo",row.content||row.filename||"Baustellenfoto",physical,"photos",row.date||"");
        }
        // Intake photographs are attached to the job metadata, separately from
        // the daily gallery. Only referenced images are published, never memos.
        for(const row of (Array.isArray(meta.intakeProtocol?.files)?meta.intakeProtocol.files:[])) {
          if(!row||row.internal===true||row.customerVisible===false)continue;
          const match=String(row.url||"").match(/^\/kristine\/api\/tasks\/([A-Za-z0-9_-]+)\/visit-file\/(photo-[A-Za-z0-9_-]+)$/);
          if(!match)continue;
          const [,taskId,fileId]=match,root=path.resolve(dataDir,"_kristine","visit-files"),dir=path.join(root,taskId);
          const info=read(path.join(dir,fileId+".json"),null);
          if(!info||info.id!==fileId||info.taskId!==taskId||!/^image\/(jpeg|png|webp|gif)$/i.test(info.mimeType||""))continue;
          const name=fs.existsSync(dir)&&fs.readdirSync(dir).find(name=>name.startsWith(fileId+".")&&/\.(jpe?g|png|webp|gif)$/i.test(name));
          if(!name)continue;
          const physical=path.join(dir,name),actualRoot=fs.realpathSync(root)+path.sep,actual=fs.realpathSync(physical);
          if(!actual.startsWith(actualRoot)||!fs.statSync(actual).isFile())continue;
          add(jobId,"photo",row.name||info.name||"Termin-Foto",actual,"photos",String(row.createdAt||info.createdAt||"").slice(0,10));
        }
        if (materialSources) materials.push(...collectCustomerMaterials({ jobId, metaRows:meta.surfaceMaterialMeta, documents, days:materialSources.days.get(jobId), bookings:materialSources.bookings.get(jobId) }));
      }
      if(ctx.portal.modules.regie)for(const row of dedupeReports(documents.filter(row=>row.type==="regie_report"))) {
        const physical=row.storedName&&path.basename(row.storedName)===row.storedName&&/\.pdf$/i.test(row.storedName)?secureFile(jobId,"_documentation/"+row.storedName):null;
        const url=add(jobId,"pdf",row.reportNumber||row.name||"Regiebericht",physical,"regie",row.reportDate||"");
        const hours=Math.max(0,documentNumber(row.totalHours)),labor=Math.max(0,documentNumber(row.laborCost)),materialValue=row.materialCost??row.materialTotal,material=Math.max(0,documentNumber(materialValue)),hasDetails=row.laborCost!==undefined&&materialValue!==undefined,totalNet=Math.max(0,documentNumber(row.totalNet)),net=hasDetails?labor+material:totalNet||labor+material;
        const manual=String(row.billingStatus||"").toLowerCase(),settled=["geschlossen","abgerechnet"].includes(String(meta.status||"").trim().toLowerCase()),automatic=Boolean(String(row.billedDocumentId||"").trim());
        const status=settled||manual==="billed"||(manual!=="open"&&automatic)?"billed":"open",target=regieSummary[status];
        for(const bucket of [target,regieSummary.total]){bucket.hours+=hours;bucket.labor+=labor;bucket.material+=material;bucket.total+=net;bucket.count++}
        reports.push({jobId,id:clean(row.id,100),number:clean(row.reportNumber||row.name,120),date:clean(row.reportDate,10),hours,labor,material,net,status,description:clean(row.description,12000),employees:clean(row.employees,1000),materials:(row.materials||[]).map(m=>({name:clean(m.name),quantity:Number(m.quantity)||0,unit:clean(m.unit,30)})),url});
      }
    }
    return {files,projects,reports,regieSummary,materials,materialStatus:{complete:!materialSources?.unavailable.length,unavailable:materialSources?.unavailable||[]}};
  }
  function storedPointRows(jobId) {
    const folder=path.join(dataDir,jobId,"_customer-portal");
    return fs.existsSync(folder)?fs.readdirSync(folder).filter(name=>/^[a-f0-9-]{36}\.json$/.test(name)).map(name=>read(path.join(folder,name),null)).filter(Boolean):[];
  }
  function pointPhotos(value,jobId,pointId,internal=false) {
    const rows=Array.isArray(value)?value:[];
    if(rows.length>6)throw fail(400,"Bitte höchstens 6 Fotos pro Punkt auswählen.");
    let total=0;
    return rows.map(row=>{
      const match=String(row?.data||"").match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
      if(!match)throw fail(400,"Ein Foto hat ein nicht unterstütztes Format.");
      const buffer=Buffer.from(match[2],"base64");total+=buffer.length;
      if(!buffer.length||buffer.length>5*1024*1024||total>15*1024*1024)throw fail(400,"Die Fotos sind zu groß. Maximal 5 MB je Foto und 15 MB insgesamt.");
      const id=crypto.randomUUID(),extension={"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif"}[match[1]],relative=path.join("_customer-portal","_files",pointId,id+"."+extension);
      const file=path.join(dataDir,jobId,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,buffer,{mode:0o600});
      return {id,name:clean(row?.name,180)||"Foto",type:match[1],file:relative.replace(/\\/g,"/"),internal:internal===true};
    });
  }
  async function createPoint({jobId,meta,portal,contact,source,creatorName,contactPerson,body}) {
    const module=body?.module;if(!["communication","projectPoints"].includes(module))throw fail(400,"Ungültiger Bereich.");
    const text=clean(body?.text,5000),area=clean(body?.area,140),title=pointTitle({title:clean(body?.title,140),text,area});if(!text)throw fail(400,"Bitte eine Nachricht eingeben.");
    const responsibility=body?.responsibility==="bauherr"?"bauherr":"krista",id=crypto.randomUUID(),taskId="customer_"+id,date=new Date(now()).toISOString();
    const photosInternal=source==="office"&&body?.photosInternal===true;
    let photos=[];try{photos=pointPhotos(body?.photos,jobId,id,photosInternal)}catch(error){fs.rmSync(path.join(dataDir,jobId,"_customer-portal","_files",id),{recursive:true,force:true});throw error}
    const employees=typeof readEmployees==="function"?await readEmployees():[],owner=employees.find(row=>/^alexander krista$/i.test(row.name||""));
    const initialState=source==="office"?"captured":"received",history=[{kind:source==="office"?"captured":"submitted",status:"open",date}];
    const taskContact=contactPerson||{name:portal.customerName,phone:portal.customerPhone,email:portal.customerEmail};
    const task={id:taskId,title:(module==="communication"?"Kundennachricht":"Kundenpunkt prüfen")+" · "+meta.name+" · "+title.slice(0,70),jobId,jobName:meta.name,assigneeId:owner?.id||"admin",assigneeName:owner?.name||"Alexander Krista",taskType:"Sonstiges",priority:"normal",creatorId:source==="office"?"krista-office":"customer-portal",creatorName:creatorName||taskContact.name||portal.customerName||meta.name,contactName:taskContact.name||portal.customerName,contactPhone:taskContact.phone||portal.customerPhone,contactEmail:taskContact.email||portal.customerEmail,customerResponsibility:responsibility,reminder:text.slice(0,500),status:"open",createdAt:date,completedAt:null,customerPointId:id,customerPointSource:source==="office"?"office":"customer",customerPointState:initialState,customerPointAssignedAt:null,customerPointUpdatedAt:date,customerPointRevision:1};
    const stored={id,taskId,module,title,text,area,responsibility,photos,date,contact,source,visibility:"customer",history};
    write(path.join(dataDir,jobId,"_customer-portal",id+".json"),stored);
    write(path.join(dataDir,"_kristine/customer-portal-tasks",id+".json"),task);
    const point=customerPointView(stored,task);
    await activity(jobId,{key:`point:${id}:created`,audience:source==="office"?"customer":"office",module:source==="office"?module:undefined,pointId:id,title:module==="communication"?"Neue Kundennachricht":source==="office"?"Neuer Punkt in Ihrer Projektakte":"Neuer Kundenwunsch",text:title+"\n"+text});
    return source==="office"?{...point,photos:photos.map(photo=>({id:photo.id,name:photo.name,type:photo.type,internal:photo.internal===true})),internalPhotoCount:photos.filter(photo=>photo.internal===true).length}:point;
  }
  function customerOffer(ctx) {
    const current=read(offerPath(ctx.jobId),null),isOfferGrant=ctx.grant.purpose==="offer",wantedNumber=isOfferGrant?clean(ctx.grant.offerNumber,20):clean(current?.offerNumber,20),wantedRevision=isOfferGrant?Math.max(1,Number(ctx.grant.offerRevision)||1):Math.max(1,Number(current?.offerRevision)||1);
    if(!wantedNumber)return null;
    const snapshot=read(offerSnapshotPath(ctx.jobId,wantedNumber,wantedRevision),null),draft=snapshot||(isOfferGrant?current:null);
    // Normale Portalzugänge sehen ausschließlich eine bereits finalisierte
    // Angebotsfassung. Ein noch nicht gedruckter Entwurf bleibt intern.
    if(!draft)return null;
    if(!draft||draft.offerNumber!==wantedNumber||Number(draft.offerRevision||1)!==wantedRevision)return{available:false,number:wantedNumber,revision:wantedRevision,message:"Dieses Angebot wurde inzwischen überarbeitet. Bitte fordern Sie die aktuelle Fassung bei Farben Krista an."};
    const positions=(Array.isArray(draft.positions)?draft.positions:[]).filter(row=>row?.isAlternative!==true&&Number(row?.quantity)>0).map(row=>({text:clean(row.text,1000),quantity:Math.max(0,Number(row.quantity)||0),unit:clean(row.unit,20),unitPrice:Math.max(0,Number(row.unitPrice)||0),groupName:clean(row.groupName,160)}));
    const base=positions.reduce((sum,row)=>sum+row.quantity*row.unitPrice,0),discounts=draft.groupDiscounts&&typeof draft.groupDiscounts==="object"?draft.groupDiscounts:{},groups=[...new Set(positions.map(row=>row.groupName).filter(Boolean))],groupDiscount=groups.reduce((sum,group)=>{const subtotal=positions.filter(row=>row.groupName===group).reduce((value,row)=>value+row.quantity*row.unitPrice,0);return sum+subtotal*Math.max(0,Math.min(100,Number(discounts[group])||0))/100},0),finance=draft.financials||{},afterGroups=Math.max(0,base-groupDiscount),globalDiscount=afterGroups*Math.max(0,Math.min(100,Number(finance.discountPercent)||0))/100,after=Math.max(0,afterGroups-globalDiscount),vatRate=Math.max(0,Math.min(100,Number(finance.vatRate??20)||0)),net=finance.priceMode==="gross"?after/(1+vatRate/100):after,vat=finance.priceMode==="gross"?after-net:net*vatRate/100,gross=finance.priceMode==="gross"?after:net+vat,acceptance=draft.customerAcceptance?.offerNumber===draft.offerNumber&&Number(draft.customerAcceptance?.offerRevision)===Number(draft.offerRevision)?draft.customerAcceptance:null;
    const createdAt=draft.offerCreatedAt||draft.updatedAt||"",validUntil=Number.isFinite(Date.parse(createdAt))?new Date(Date.parse(createdAt)+30*86400000).toISOString():"";
    return{available:true,offerSchedule:cleanOfferSchedule(draft.offerSchedule),number:draft.offerNumber,revision:Number(draft.offerRevision||1),createdAt,validUntil,intro:clean(draft.intro,1000),scopeDescription:clean(draft.scopeDescription,2000),positions,totals:{base,groupDiscount,globalDiscount,net,vat,vatRate,gross},terms:OFFER_TERMS,acceptance:acceptance?{status:"accepted",acceptedAt:acceptance.acceptedAt,customerName:acceptance.customerName,paymentTerm:acceptance.paymentTerm,paymentLabel:acceptance.paymentLabel,preferredDate:acceptance.preferredDate||"",termsVersion:acceptance.termsVersion||"",termsAcceptedAt:acceptance.termsAcceptedAt||acceptance.acceptedAt}:null};
  }
  async function ensureOfferPdf(ctx,offer) {
    if(!offer?.available||typeof readDocumentation!=="function"||typeof writeDocumentation!=="function")return null;
    const storedName=offerPdfName(offer.number,offer.revision),rows=await readDocumentation(ctx.jobId),matching=rows.filter(row=>row?.type==="offer"&&(row?.storedName===storedName||row?.offerNumber===offer.number&&Number(row?.offerRevision||1)===offer.revision));
    const snapshot=secureFile(ctx.jobId,"_offers/"+storedName);
    const approvedSources=new Set(["offer-approved-original","offer-approved-correction","offer-browser-render"]),manifest=read(offerPdfManifestPath(ctx.jobId,offer.number,offer.revision),null);
    if(snapshot&&approvedSources.has(manifest?.source)){await separateLegacyOfferLegalAnnex(ctx.jobId,offer,storedName,manifest.source,manifest);return{type:"offer",storedName,offerNumber:offer.number,offerRevision:offer.revision,customerVisible:true,source:manifest.source,storage:"offers"}}
    const exact=matching.find(row=>row.customerVisible===true&&approvedSources.has(row.source)&&row.storedName&&secureFile(ctx.jobId,"_documentation/"+row.storedName));
    const source=exact&&secureFile(ctx.jobId,"_documentation/"+exact.storedName);
    // Die beim Versand verwendete PDF wird unveränderlich in _offers gesichert.
    // Ein verlorener Dokumentenindex darf sie niemals aus dem Portal entfernen.
    if(source){const target=offerPdfSnapshotPath(ctx.jobId,offer.number,offer.revision),nextManifest={offerNumber:offer.number,offerRevision:offer.revision,storedName,source:exact.source,approvedAt:exact.approvedAt||exact.importedAt||new Date(now()).toISOString()};fs.mkdirSync(path.dirname(target),{recursive:true});if(!fs.existsSync(target))fs.copyFileSync(source,target);write(offerPdfManifestPath(ctx.jobId,offer.number,offer.revision),nextManifest);await separateLegacyOfferLegalAnnex(ctx.jobId,offer,storedName,exact.source,nextManifest);return{...(exact||{}),type:"offer",storedName,offerNumber:offer.number,offerRevision:offer.revision,customerVisible:true,source:exact.source,storage:"offers"}}
    return null;
  }
  function pointTaskMap() {
    return new Map(mergePortalTasks(dataDir,read(path.join(dataDir,"_kristine/tasks.json"),[])).map(task=>[task.id,task]));
  }
  function validPointContacts(ctx) {
    return new Set([fingerprint(ctx.portal),...(ctx.portal.recipients||[]).map(recipientFingerprint)]);
  }
  function canViewPoint(ctx,row,task,contacts) {
    if(!row||row.visibility==="internal"||!ctx.portal.modules[row.module])return false;
    if(contacts.has(row.contact))return true;

    // Earlier password sessions did not persist a contact on customer points.
    // Recover those points for the matching primary customer via the saved task.
    if(row.contact!=null||row.source!=="customer"||ctx.recipient||!task||
       task.jobId!==ctx.jobId||task.customerPointId!==row.id||task.customerPointSource!=="customer")return false;
    const email=ctx.portal.customerEmail.toLowerCase(),phone=ctx.portal.customerPhone.replace(/\D/g,"");
    const taskEmail=String(task.contactEmail||"").toLowerCase(),taskPhone=String(task.contactPhone||"").replace(/\D/g,"");
    return Boolean((email&&email===taskEmail)||(phone&&phone===taskPhone));
  }
  function pointRows(ctx) {
    const tasks=pointTaskMap(),contacts=validPointContacts(ctx);
    return storedPointRows(ctx.jobId)
      .filter(row=>canViewPoint(ctx,row,tasks.get(row.taskId),contacts))
      .map(row=>customerPointView(row,tasks.get(row.taskId)))
      .sort((a,b)=>(b.date||"").localeCompare(a.date||""));
  }
  function pointForCustomer(ctx,pointId) {
    if(!/^[a-f0-9-]{36}$/.test(String(pointId||"")))throw fail(404,"Punkt nicht gefunden.");
    const row=read(path.join(dataDir,ctx.jobId,"_customer-portal",pointId+".json"),null);
    const task=row?.contact==null&&row ? pointTaskMap().get(row.taskId) : null;
    if(!canViewPoint(ctx,row,task,validPointContacts(ctx)))throw fail(404,"Punkt nicht gefunden.");
    return row;
  }
  async function notifyPoint({jobId,pointId,reason="update",onlyPublished=false}) {
    const ctx=await scope(jobId);
    if(!ctx.portal.modules.projectPoints)throw fail(409,"Projektpunkte sind für diesen Kunden noch nicht freigegeben.");
    const file=path.join(dataDir,ctx.jobId,"_customer-portal",pointId+".json"),row=read(file,null);
    if(!row||row.module!=="projectPoints")throw fail(404,"Kundenpunkt nicht gefunden.");
    if(onlyPublished&&row.visibility==="internal")return {sent:false,skipped:true,channels:[],error:""};
    const task=pointTaskMap().get(row.taskId)||read(path.join(dataDir,"_kristine/customer-portal-tasks",pointId+".json"),null);
    const date=new Date(now()).toISOString(),contact=fingerprint(ctx.portal);
    updatePointAndTask(dataDir,{jobId:ctx.jobId,pointId,pointPatch:{visibility:"customer",contact},taskPatch:{contactName:ctx.portal.customerName,contactPhone:ctx.portal.customerPhone,contactEmail:ctx.portal.customerEmail}});
    const invitation=await issueInvitation(ctx.jobId,{pointId});
    let result={sent:false,channels:[],error:"Automatischer Versand ist nicht eingerichtet."};
    if(typeof options.sendCustomerPointNotice==="function"){
      try{result=await options.sendCustomerPointNotice({jobId:ctx.jobId,pointId,title:pointTitle(row),reason,notificationKey:`point:${pointId}:${reason}:${(row.history||[]).filter(event=>!["sent","read"].includes(event.kind)).at(-1)?.date||row.date}`,portalUrl:invitation.portalUrl,customerName:ctx.portal.customerName,customerPhone:ctx.portal.customerPhone,customerEmail:ctx.portal.customerEmail,task})||result;}
      catch(error){result={sent:false,channels:[],error:String(error?.message||error)};}
    }
    if(result.sent){
      const channel=Array.isArray(result.channels)?result.channels.join(" + "):clean(result.channel,80);
      updatePointAndTask(dataDir,{jobId:ctx.jobId,pointId,event:{kind:"sent",date,channel,reason},pointPatch:{lastNotification:{sent:true,channels:result.channels||[channel].filter(Boolean),date,reason}},taskPatch:{customerPointNotificationSentAt:date}});
    }else{
      updatePointAndTask(dataDir,{jobId:ctx.jobId,pointId,pointPatch:{lastNotification:{sent:false,date,reason,error:clean(result.error,500)}},taskPatch:{customerPointNotificationError:clean(result.error,500)}});
    }
    return {...result,portalUrl:invitation.portalUrl};
  }

  app.get("/admin/api/job/:jobId/customer-points",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const jobId=await mainId(req.params.jobId),meta=await readJobMeta(jobId);if(!meta.name)throw fail(404,"Baustelle nicht gefunden.");
    const portal=sanitizeCustomerPortal(meta.customerPortal),tasks=pointTaskMap();
    const points=storedPointRows(jobId).map(row=>{const task=tasks.get(row.taskId),view=customerPointView(row,task),internalPhotos=(row.photos||[]).filter(photo=>photo?.internal===true&&/^[a-f0-9-]{36}$/.test(photo.id||""));return {...view,photos:[...(view.photos||[]),...internalPhotos.map(photo=>({id:photo.id,name:clean(photo.name,180)||"Foto",type:clean(photo.type,80),internal:true}))],internalPhotoCount:internalPhotos.length,visibility:row.visibility||"customer",lastNotification:row.lastNotification||null,task:task?{id:task.id,assigneeId:task.assigneeId,assigneeName:task.assigneeName,dueDate:task.dueDate,status:task.status}:null};}).sort((a,b)=>(b.date||"").localeCompare(a.date||""));
    res.json({ok:true,jobId,portal,contactDefaults:customerContactDefaults(meta),points});
  }));

  app.post("/admin/api/job/:jobId/customer-points",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    const jobId=await mainId(req.params.jobId),meta=await readJobMeta(jobId);if(!meta.name)throw fail(404,"Baustelle nicht gefunden.");
    const body=req.body||{},description=clean(body.text,5000),area=clean(body.area,140),title=pointTitle({title:clean(body.title,140),text:description,area});if(!description)throw fail(400,"Bitte den Punkt oder die Gesprächsnotiz eingeben.");
    const id=crypto.randomUUID(),taskId="customer_"+id,date=new Date(now()).toISOString(),employees=typeof readEmployees==="function"?await readEmployees():[],responsibility=body.responsibility==="bauherr"?"bauherr":"krista";
    let photos=[];try{photos=pointPhotos(body.photos,jobId,id,body.photosInternal===true)}catch(error){fs.rmSync(path.join(dataDir,jobId,"_customer-portal","_files",id),{recursive:true,force:true});throw error}
    const selected=employees.find(row=>String(row.id)===String(body.assigneeId||"")),owner=employees.find(row=>/^alexander krista$/i.test(row.name||"")),assignee=selected||owner;
    const dueDate=/^\d{4}-\d{2}-\d{2}$/.test(String(body.dueDate||""))?String(body.dueDate):"",assignedAt=(selected||dueDate)?date:null,portal=sanitizeCustomerPortal(meta.customerPortal),contacts=customerContactDefaults(meta);
    const contactName=portal.customerName||contacts.customerName,contactPhone=portal.customerPhone||contacts.customerPhone,contactEmail=portal.customerEmail||contacts.customerEmail;
    const history=[{kind:"captured",status:"open",date}];if(assignedAt)history.push({kind:"assigned",date:assignedAt,assigneeName:assignee?.name||"Alexander Krista",dueDate});
    const task={id:taskId,title:"Kundenpunkt · "+meta.name+" · "+title.slice(0,70),jobId,jobName:meta.name,assigneeId:assignee?.id||"admin",assigneeName:assignee?.name||"Alexander Krista",taskType:"Sonstiges",priority:["normal","heute","sofort"].includes(body.priority)?body.priority:"normal",creatorId:"admin",creatorName:clean(body.creatorName,140)||"Alex / Büro",contactName,contactPhone,contactEmail,customerResponsibility:responsibility,reminder:description.slice(0,500),dueDate,status:"open",createdAt:date,completedAt:null,customerPointId:id,customerPointSource:"office",customerPointState:assignedAt?"assigned":"captured",customerPointAssignedAt:assignedAt,customerPointUpdatedAt:assignedAt||date,customerPointRevision:1};
    write(path.join(dataDir,jobId,"_customer-portal",id+".json"),{id,taskId,module:"projectPoints",source:"office",visibility:"internal",title,text:description,area,responsibility,photos,date,contact:"",history});
    write(path.join(dataDir,"_kristine/customer-portal-tasks",id+".json"),task);
    let notification=null;if(body.sendNow===true)notification=await notifyPoint({jobId,pointId:id,reason:"update"});
    const current=read(path.join(dataDir,jobId,"_customer-portal",id+".json"),null),currentTask=pointTaskMap().get(taskId)||task;
    res.status(201).json({ok:true,point:{...customerPointView(current,currentTask),visibility:current.visibility,lastNotification:current.lastNotification||null},task:currentTask,notification});
  }));

  app.post("/admin/api/job/:jobId/customer-points/:pointId/send",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;
    res.json({ok:true,notification:await notifyPoint({jobId:req.params.jobId,pointId:req.params.pointId,reason:req.body?.reason==="confirmation"?"confirmation":"update"})});
  }));
  app.get("/kundenportal/api/project",guard(async(req,res)=>{
    const ctx=await context(req),offer=customerOffer(ctx),offerPdf=await ensureOfferPdf(ctx,offer),data=await catalog(ctx);
    const billing = ctx.portal.modules.projectFile ? await readCustomerInvoices(dataDir, await Promise.all(ctx.jobIds.map(async jobId=>({...await readJobMeta(jobId),jobId})))) : {entries:[],complete:true,unavailable:[],syncedAt:null};
    const orderSchedule=typeof options.readOrderSchedule==="function"?customerScheduleView(await options.readOrderSchedule(ctx.jobId)):customerScheduleView({});
    portalEvent(ctx,"Projektakte geöffnet");
    res.json({ok:true,name:ctx.meta.name,customerName:ctx.recipient?.name||ctx.portal.customerName,recipient:ctx.recipient||null,number:ctx.label,mainJobId:ctx.jobId,modules:ctx.portal.modules,csrf:ctx.session.csrf,preview:!!ctx.grant.preview,offer:offer?{...offer,pdfUrl:offerPdf?"/kundenportal/api/offer/pdf":""}:offer,orderSchedule,projects:data.projects,reports:data.reports,regieSummary:data.regieSummary,materials:data.materials,materialStatus:data.materialStatus,invoices:billing.entries.map(entry=>invoiceView(entry,!!options.readInvoicePdf)),invoiceStatus:{complete:billing.complete,unavailable:billing.unavailable,syncedAt:billing.syncedAt},files:[...data.files.values()].map(({physical,...row})=>row),points:pointRows(ctx)});
  }));
  app.get("/kundenportal/api/offer/pdf",guard(async(req,res)=>{
    const ctx=await context(req),offer=customerOffer(ctx),item=await ensureOfferPdf(ctx,offer),file=item&&secureFile(ctx.jobId,(item.storage==="offers"?"_offers/":"_documentation/")+item.storedName);if(!file)throw fail(404,"Angebots-PDF nicht verfügbar.");
    // Only this authenticated PDF may be framed by the customer portal itself.
    // The general portal keeps frame-ancestors 'none' against third-party embedding.
    res.setHeader("Content-Security-Policy","default-src 'none'; frame-ancestors 'self'");
    portalEvent(ctx,"Angebot geöffnet",String(offer.number||""));
    res.type("application/pdf").setHeader("Content-Disposition",`inline; filename="Angebot-${String(offer.number).replace(/[^A-Za-z0-9_-]/g,"")}.pdf"`);res.sendFile(file,{headers:{"Cache-Control":"private, no-store"}});
  }));
  app.post("/kundenportal/api/offer/accept",guard(async(req,res)=>{
    sameOrigin(req);const ctx=await context(req);if(req.headers["x-csrf-token"]!==ctx.session.csrf||ctx.grant.preview)throw fail(403,"Diese Aktion ist nicht erlaubt.");
    const offer=customerOffer(ctx);if(!offer?.available)throw fail(409,offer?.message||"Dieses Angebot ist nicht mehr verfügbar.");
    if(!await ensureOfferPdf(ctx,offer))throw fail(409,"Die verbindliche Angebots-PDF fehlt. Bitte Farben Krista kontaktieren; der Auftrag wurde noch nicht bestätigt.");
    const file=offerSnapshotPath(ctx.jobId,offer.number,offer.revision),draft=read(file,null);if(!draft)throw fail(409,"Die verbindliche Angebotsfassung ist nicht mehr verfügbar.");
    const persistOrder=async acceptance=>{
      const result=typeof options.onCustomerOfferAccepted==="function"?await options.onCustomerOfferAccepted({jobId:ctx.jobId,draft,acceptance,meta:ctx.meta,recipient:ctx.recipient||null}):null;
      await activity(ctx.jobId,{key:`offer:${offer.number}:${offer.revision}:accepted`,audience:"office",title:acceptance.preferredDate?"Angebot angenommen – neuer Terminwunsch":"Kunde hat das Angebot beauftragt",text:`${acceptance.customerName} · Angebot ${offer.number} · ${acceptance.paymentLabel}${acceptance.preferredDate?` · Terminwunsch: ${acceptance.preferredDate}`:""}${offer.offerSchedule?.mode==="fixed"?` · Vereinbarter Termin: ${offer.offerSchedule.date}, ${offer.offerSchedule.from}–${offer.offerSchedule.to} Uhr`:""}`});
      return result;
    };
    if(draft.customerAcceptance?.offerNumber===offer.number&&Number(draft.customerAcceptance?.offerRevision)===offer.revision){const orderResult=await persistOrder(draft.customerAcceptance);return res.json({ok:true,acceptance:draft.customerAcceptance,alreadyAccepted:true,orderCreated:orderResult?.created===true,orderSchedule:customerScheduleView(orderResult?.schedule||{})})}
    if(req.body?.confirmed!==true)throw fail(400,"Bitte bestätigen Sie die verbindliche Beauftragung.");
    if(req.body?.termsAccepted!==true||clean(req.body?.termsVersion,40)!==OFFER_TERMS.version)throw fail(400,"Bitte bestätigen Sie die aktuelle Fassung der AGB.");
    const paymentLabels={net14:"14 Tage netto",skonto5_2:"2 % Skonto bei Zahlung binnen 5 Tagen",deposit50:"4 % Skonto bei 50 % Anzahlung, fällig bei Auftragserteilung"},paymentTerm=clean(req.body?.paymentTerm,30),paymentLabel=paymentLabels[paymentTerm];if(!paymentLabel)throw fail(400,"Bitte wählen Sie eine Zahlungsbedingung.");
    const {preferredDate}=customerOfferSchedule(draft,req.body?.preferredDate);
    const acceptedAt=new Date(now()).toISOString(),acceptance={status:"accepted",acceptedAt,offerNumber:offer.number,offerRevision:offer.revision,customerName:ctx.recipient?.name||ctx.portal.customerName||ctx.meta.name,grantId:ctx.grant.id,paymentTerm,paymentLabel,preferredDate,termsVersion:OFFER_TERMS.version,termsAcceptedAt:acceptedAt};draft.customerAcceptance=acceptance;write(file,draft);const current=read(offerPath(ctx.jobId),null);if(current?.offerNumber===offer.number&&Number(current.offerRevision||1)===offer.revision){current.customerAcceptance=acceptance;write(offerPath(ctx.jobId),current)}
    const orderResult=await persistOrder(acceptance);
    if(typeof writeJobMeta==="function")await writeJobMeta(ctx.jobId,{status:"Auftrag"});
    if(typeof appendJobHistory==="function")await appendJobHistory(ctx.jobId,{type:"offer_customer_accepted",title:`Angebot ${offer.number} verbindlich beauftragt`,detail:`${acceptance.customerName} · ${paymentLabel}${preferredDate?` · Wunschtermin ${preferredDate}`:""}`,source:"Kundenportal",data:{offerNumber:offer.number,offerRevision:offer.revision,acceptedAt,paymentTerm,paymentLabel,preferredDate,termsAcceptedAt:acceptedAt}});
    res.json({ok:true,acceptance,orderCreated:orderResult?.created===true,orderSchedule:customerScheduleView(orderResult?.schedule||{})});
  }));
  app.post("/kundenportal/api/order-schedule/response",guard(async(req,res)=>{
    sameOrigin(req);const ctx=await context(req);if(req.headers["x-csrf-token"]!==ctx.session.csrf||ctx.grant.preview)throw fail(403,"Diese Aktion ist nicht erlaubt.");
    if(typeof options.respondToOrderScheduleProposal!=="function")throw fail(503,"Die Terminbestätigung ist derzeit nicht verfügbar.");
    const confirmed=req.body?.confirmed===true,comment=clean(req.body?.comment,1000);if(!confirmed&&!comment)throw fail(400,"Bitte kurz dazuschreiben, weshalb der Termin nicht passt.");
    const contact=ctx.recipient||{name:ctx.portal.customerName};
    const schedule=await options.respondToOrderScheduleProposal({jobId:ctx.jobId,confirmed,comment,customerName:contact.name||ctx.meta.name});
    res.json({ok:true,orderSchedule:customerScheduleView(schedule)});
  }));
  app.get("/kundenportal/api/invoice/:jobId/:id",guard(async(req,res)=>{
    const ctx=await context(req),jobId=req.params.jobId;
    if(!ctx.portal.modules.projectFile||!ctx.jobIds.includes(jobId)||!options.readInvoicePdf)throw fail(404,"Rechnung nicht freigegeben.");
    const billing=await readCustomerInvoices(dataDir,[{...await readJobMeta(jobId),jobId}]),entry=billing.entries.find(row=>row.id===req.params.id);
    if(!entry)throw fail(404,"Rechnung nicht freigegeben.");
    const pdf=await options.readInvoicePdf(entry);
    const current=await context(req); // Recheck after a potentially slow archive request.
    if(!current.portal.modules.projectFile||!current.jobIds.includes(jobId))throw fail(404,"Rechnung nicht freigegeben.");
    res.type("application/pdf").setHeader("Content-Disposition",'inline; filename="Rechnung.pdf"');res.send(pdf);
  }));
  app.get("/kundenportal/api/file/:jobId/:id",guard(async(req,res)=>{
    const ctx=await context(req);
    if(!ctx.jobIds.includes(req.params.jobId))throw fail(404,"Datei nicht freigegeben.");
    const data=await catalog({...ctx,jobIds:[req.params.jobId]},false),file=data.files.get(req.params.id);
    if(!file)throw fail(404,"Datei nicht freigegeben.");
    portalEvent(ctx,"Dokument geöffnet",file.name);
    res.sendFile(file.physical,{headers:{"Cache-Control":"private, no-store"}});
  }));
  app.get("/kundenportal/api/point-photo/:pointId/:photoId",guard(async(req,res)=>{
    const ctx=await context(req);if(!/^[a-f0-9-]{36}$/.test(req.params.pointId)||!/^[a-f0-9-]{36}$/.test(req.params.photoId))throw fail(404,"Foto nicht gefunden.");
    const point=pointForCustomer(ctx,req.params.pointId);
    if(point.contact!=null&&point.source!=="office"&&point.contact!==ctx.grant.contact)throw fail(404,"Foto nicht freigegeben.");
    const photo=(point.photos||[]).find(row=>row.id===req.params.photoId&&row.internal!==true),file=photo&&secureFile(ctx.jobId,photo.file);
    if(!file)throw fail(404,"Foto nicht gefunden.");
    res.type(photo.type).sendFile(file,{headers:{"Cache-Control":"private, no-store"}});
  }));
  app.get("/admin/api/job/:jobId/customer-portal/points",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;const jobId=await mainId(req.params.jobId);await readJobMeta(jobId);const tasks=pointTaskMap(),points=storedPointRows(jobId).map(row=>{const point=customerPointView(row,tasks.get(row.taskId)),internalPhotos=(row.photos||[]).filter(photo=>photo?.internal===true&&/^[a-f0-9-]{36}$/.test(photo.id||""));return{...point,photos:[...(point.photos||[]),...internalPhotos.map(photo=>({id:photo.id,name:clean(photo.name,180)||"Foto",type:clean(photo.type,80),internal:true}))],internalPhotoCount:internalPhotos.length}});res.json({ok:true,points});
  }));
  app.post("/admin/api/job/:jobId/customer-portal/points",guard(async(req,res)=>{
    if(!requireAdmin(req,res))return;const jobId=await mainId(req.params.jobId),meta=await readJobMeta(jobId),portal=sanitizeCustomerPortal(meta.customerPortal);
    const point=await createPoint({jobId,meta,portal,contact:fingerprint(portal),source:"office",creatorName:"Farben Krista · Besprechungsprotokoll",body:{...req.body,module:"projectPoints"}});
    res.status(201).json({ok:true,point});
  }));
  app.post("/kundenportal/api/point",guard(async(req,res)=>{
    sameOrigin(req);const ctx=await context(req);if(req.headers["x-csrf-token"]!==ctx.session.csrf||ctx.grant.preview)throw fail(403,"Diese Aktion ist nicht erlaubt.");
    const module=req.body?.module,offerQuestion=module==="communication"&&req.body?.offerQuestion===true&&customerOffer(ctx)?.available;if(!["communication","projectPoints"].includes(module)||(!ctx.portal.modules[module]&&!offerQuestion))throw fail(403,"Dieser Bereich ist nicht freigegeben.");
    const portalContact=ctx.recipient||{name:ctx.portal.customerName,phone:ctx.portal.customerPhone,email:ctx.portal.customerEmail};
    const point=await createPoint({jobId:ctx.jobId,meta:ctx.meta,portal:ctx.portal,contact:ctx.grant.contact,source:"customer",creatorName:portalContact.name||ctx.meta.name,contactPerson:portalContact,body:req.body});
    res.status(201).json({ok:true,id:point.id,point});
  }));

  app.post("/kundenportal/api/point/:pointId/read",guard(async(req,res)=>{
    sameOrigin(req);const ctx=await context(req);if(req.headers["x-csrf-token"]!==ctx.session.csrf||ctx.grant.preview)throw fail(403,"Diese Aktion ist nicht erlaubt.");
    const row=pointForCustomer(ctx,req.params.pointId),task=pointTaskMap().get(row.taskId),view=customerPointView(row,task),sentIndex=view.history.map(event=>event.kind).lastIndexOf("sent");
    if(sentIndex<0||view.history.slice(sentIndex+1).some(event=>event.kind==="read"))return res.json({ok:true,point:view});
    const date=new Date(now()).toISOString(),updated=updatePointAndTask(dataDir,{jobId:ctx.jobId,pointId:row.id,event:{kind:"read",date}});
    res.json({ok:true,point:updated.view});
  }));

  app.post("/kundenportal/api/point/:pointId/confirmation",guard(async(req,res)=>{
    sameOrigin(req);const ctx=await context(req);if(req.headers["x-csrf-token"]!==ctx.session.csrf||ctx.grant.preview)throw fail(403,"Diese Aktion ist nicht erlaubt.");
    const row=pointForCustomer(ctx,req.params.pointId),task=pointTaskMap().get(row.taskId),view=customerPointView(row,task);if(!view.canConfirm)throw fail(409,"Für diesen Punkt ist derzeit keine Bestätigung offen.");
    const confirmed=req.body?.confirmed===true,date=new Date(now()).toISOString();let updated;
    if(confirmed){
      updated=updatePointAndTask(dataDir,{jobId:ctx.jobId,pointId:row.id,event:{kind:"customer_confirmed",status:"done",date},taskPatch:{status:"done",completedAt:task?.completedAt||date,customerPointConfirmedAt:date,customerPointResponse:""}});
    }else{
      const comment=clean(req.body?.comment,1000);if(!comment)throw fail(400,"Bitte kurz dazuschreiben, was noch fehlt.");
      updated=updatePointAndTask(dataDir,{jobId:ctx.jobId,pointId:row.id,event:{kind:"customer_reopened",status:"open",date,comment},taskPatch:{status:"open",completedAt:null,customerPointResponse:comment,customerPointUpdatedAt:date}});
      try{await options.onCustomerPointReopened?.({jobId:ctx.jobId,pointId:row.id,title:pointTitle(row),comment,task:updated.task});}catch(error){console.error("Kundenpunkt wieder geöffnet; Mitarbeiterhinweis fehlgeschlagen:",String(error?.message||error));}
    }
    await activity(ctx.jobId,{key:`point:${row.id}:response:${date}`,audience:"office",title:confirmed?"Kunde hat die Erledigung bestätigt":"Kunde hat einen Punkt wieder geöffnet",text:pointTitle(row)+(confirmed?"":`\n${updated.task.customerPointResponse||""}`)});
    res.json({ok:true,point:updated.view});
  }));
  registerCustomerExports(app,{dataDir,context,catalog,readJobMeta,pointRows,readInvoicePdf:options.readInvoicePdf,origin,now,
    closePortal:options.writeJobMeta?async ctx=>{
      const current=sanitizeCustomerPortal((await readJobMeta(ctx.jobId)).customerPortal);
      const recipient=ctx.grant.recipientId?selectedRecipient(current,ctx.grant.recipientId):null;
      if((recipient?recipientFingerprint(recipient):fingerprint(current))!==ctx.grant.contact)throw fail(409,"Die Freigabe hat sich geändert. Bitte erneut öffnen.");
      await options.writeJobMeta(ctx.jobId,{customerPortal:{...current,status:"off",updatedAt:new Date(now()).toISOString()}});
      resetJob(ctx.jobId);
      await activity(ctx.jobId,{key:`portal:closed:${new Date(now()).toISOString()}`,audience:"office",title:"Kunde hat den Portalzugang geschlossen",text:ctx.recipient?.name||ctx.portal.customerName||ctx.meta.name});
      try{await options.appendJobHistory?.(ctx.jobId,{type:"customer_portal_closed",title:"Kunde hat seinen Portalzugang geschlossen",detail:"Online-Zugang beendet; interne Projektunterlagen bleiben erhalten.",source:"Kundenportal"});}catch{console.error("Kundenzugang geschlossen; Chronikeintrag konnte nicht gespeichert werden.");}
    }:null});
  return {revoke:resetJob,scope,createInvitation:issueInvitation,notifyPoint,listInvitations};
}

module.exports={registerCustomerAccess,mergePortalTasks};
