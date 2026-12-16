"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),express=require("express");
const {registerCustomerAccess,mergePortalTasks}=require("../customer-portal-access");
const {PDFDocument,StandardFonts}=require("pdf-lib");
async function fixture(t,withOffice=false,overrides={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"customer-access-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const write=(file,value)=>{fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});fs.writeFileSync(path.join(dir,file),typeof value==="string"?value:JSON.stringify(value))};
 const metas={};for(const id of ["24177",...Array.from({length:38},(_,i)=>String(26001+i)),"25018"]){metas[id]={name:"Project "+id,notes:"DO_NOT_EXPOSE",billingRate:99999,customerPortal:{status:"prepared",mode:"collection",customerName:"Testkunde",customerPhone:"+430000001",customerEmail:"",modules:{projectFile:true,regie:true,communication:true,projectPoints:true},includedJobIds:Array.from({length:38},(_,i)=>String(26001+i))}};write(id+"/.meta.json",metas[id])}
 write("24177/.order-calculation.json",{netTotal:1100,sourceDocument:{name:"Auftrag.pdf",storedName:"order.pdf"},internal:"DO_NOT_EXPOSE"});write("24177/_auftrag/order.pdf","%PDF-original-project");
 write("26001/_documentation/report.pdf","%PDF-authorized-report");write("25018/_documentation/report.pdf","%PDF-other-customer");
 let members=["24177",...Array.from({length:38},(_,i)=>String(26001+i))],time=Date.now(),beforePdf=null,documentation={};const customerNotices=[],reopenedNotices=[],portalInvitations=[],acceptedOffers=[];
 const app=express();app.use(express.json());const access=registerCustomerAccess(app,{dataDir:dir,publicDir:path.join(__dirname,"../public"),publicBaseUrl:"https://protokoll.krista.at",now:()=>time,
 requireAdmin:(req,res)=>{if(req.headers["x-test-admin"]==="yes")return true;res.sendStatus(401);return false},readJobMeta:async id=>metas[id]||{},writeJobMeta:async(id,patch)=>{Object.assign(metas[id],patch);write(id+"/.meta.json",metas[id]);},collectionMembers:async id=>id==="24177"?members:null,onCustomerOfferAccepted:async payload=>{acceptedOffers.push(payload);return overrides.onCustomerOfferAccepted?overrides.onCustomerOfferAccepted(payload):{created:true,schedule:{status:"requested",requestedDate:payload.acceptance.preferredDate}}},
 listDaysForJob:async()=>["2026-09-01"],regiePathForDay:(id,day)=>path.join(dir,id,day,"regie.json"),readInvoicePdf:async entry=>{await beforePdf?.();return Buffer.from("%PDF-invoice-"+entry.projectNumber);},sendPortalInvitation:async payload=>{portalInvitations.push(payload);return {sent:true,channels:[payload.recipient.email?"E-Mail":"WhatsApp"]};},appendJobHistory:async()=>{},readOrderSchedule:overrides.readOrderSchedule,respondToOrderScheduleProposal:overrides.respondToOrderScheduleProposal,
 readDocumentation:async id=>documentation[id]||(["26001","25018"].includes(id)?[{id:"report-1",type:"regie_report",reportNumber:"M01",totalHours:12,totalNet:1000,storedName:"report.pdf",materials:[{name:"Farbe",quantity:5,unit:"l",purchaseCost:123456}],internal:"DO_NOT_EXPOSE"}]:[{id:"internal-mail",type:"mail",name:"DO_NOT_EXPOSE"}]),writeDocumentation:async(id,rows)=>{documentation[id]=rows;write(id+"/_documentation/index.json",rows)},listJobMedia:overrides.listJobMedia||(async()=>[]),readEmployees:async()=>[{id:"alex",name:"Alexander Krista"},{id:"mario",name:"Mario"}],sendCustomerPointNotice:async payload=>{customerNotices.push(payload);return {sent:true,channels:["WhatsApp"]};},onCustomerPointReopened:async payload=>reopenedNotices.push(payload)});
 if(withOffice)require("../kristine").registerKristine(app,{dataDir:dir,requireAdmin:(req,res)=>{if(req.headers["x-test-admin"]==="yes")return true;res.sendStatus(401);return false;},readEmployees:async()=>[],readJobMeta:async id=>metas[id]||{},notifyCustomerPoint:overrides.notifyOnCompletion?change=>access.notifyPoint({jobId:change.jobId,pointId:change.pointId,reason:change.type==="internal_done"?"confirmation":"update",onlyPublished:change.type!=="internal_done"}):undefined});
 const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s))});t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}));
 const request=(route,opts={})=>fetch(`http://127.0.0.1:${server.address().port}`+route,{...opts,headers:{"Content-Type":"application/json",Origin:"https://protokoll.krista.at",...opts.headers}});
 const invite=async(preview=false)=>{const res=await request("/admin/api/job/24177/customer-portal/invitation",{method:"POST",headers:{"x-test-admin":"yes"},body:JSON.stringify({preview})});assert.equal(res.status,200);return res.json()};
 const login=async(url)=>{const ticket=new URL(url).hash.slice("#zugang=".length),res=await request("/kundenportal/api/session",{method:"POST",body:JSON.stringify({ticket})});assert.equal(res.status,200);const cookie=res.headers.get("set-cookie");assert.match(cookie,/HttpOnly/i);assert.match(cookie,/Secure/i);assert.match(cookie,/SameSite=Lax/i);return cookie.split(";")[0]};
 return {dir,write,metas,request,invite,login,access,customerNotices,reopenedNotices,portalInvitations,acceptedOffers,advance:ms=>time+=ms,setMembers:ids=>members=ids,setBeforePdf:fn=>beforePdf=fn,setDocumentation:(id,rows)=>{documentation[id]=rows}};
}
test("WhatsApp link authenticates only the issued project, protects files and omits internal fields",async t=>{
 const f=await fixture(t);
 assert.equal((await f.request("/admin/api/job/24177/customer-portal/invitation",{method:"POST",body:"{}"})).status,401);
 assert.equal((await f.request("/kundenportal/api/project")).status,401);
 const invitation=await f.invite(),url=new URL(invitation.portalUrl);assert.equal(url.origin,"https://protokoll.krista.at");assert.equal(url.pathname,"/kundenportal");assert.equal(url.search,"");assert(!url.href.includes("chatgpt"));
 const secret=url.hash.split(".")[1];const grantFiles=fs.readdirSync(path.join(f.dir,"_system/customer-access/invitations"));assert.equal(grantFiles.length,1);assert(!fs.readFileSync(path.join(f.dir,"_system/customer-access/invitations",grantFiles[0]),"utf8").includes(secret));
 const cookie=await f.login(invitation.portalUrl),response=await f.request("/kundenportal/api/project?jobId=25018",{headers:{Cookie:cookie}}),data=await response.json();assert.equal(response.status,200);assert.equal(data.mainJobId,"24177");assert.equal(data.number,"S24177");assert.equal(data.projects.length,39);assert(!data.projects.some(row=>row.jobId==="25018"));assert.equal(data.reports.length,1);assert.equal(data.regieSummary.open.hours,12);assert.equal(data.regieSummary.open.total,1000);assert.equal(data.regieSummary.billed.total,0);assert(!JSON.stringify(data).includes("DO_NOT_EXPOSE"));assert(!JSON.stringify(data).includes("123456"));assert(!JSON.stringify(data).includes("physical"));assert(!JSON.stringify(data).includes("secretHash"));
 const doc=data.files.find(row=>row.jobId==="26001");assert(doc);assert.equal((await f.request(doc.url)).status,401);const pdf=await f.request(doc.url,{headers:{Cookie:cookie}});assert.equal(await pdf.text(),"%PDF-authorized-report");assert.equal((await f.request("/kundenportal/api/file/guess-other-customer",{headers:{Cookie:cookie}})).status,404);
 assert.equal((await f.request(doc.url.replace("/26001/","/25018/"),{headers:{Cookie:cookie}})).status,404);
 assert.equal((await f.request("/kundenportal")).status,200);
});
test("customer can use name and job number once, must change password, and can then log in without a link",async t=>{
 const f=await fixture(t),first=await f.request("/kundenportal/api/login",{method:"POST",body:JSON.stringify({loginName:"Testkunde",password:"24177"})}),firstBody=await first.json();
 assert.equal(first.status,200);assert.equal(firstBody.mustChangePassword,true);const cookie=first.headers.get("set-cookie").split(";")[0];
 assert.equal((await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).status,428,"No project data before password change");
 assert.equal((await f.request("/kundenportal/api/password",{method:"POST",headers:{Cookie:cookie},body:JSON.stringify({password:"kurz",confirmation:"kurz"})})).status,400);
 const changed=await f.request("/kundenportal/api/password",{method:"POST",headers:{Cookie:cookie},body:JSON.stringify({password:"SicheresPortal9",confirmation:"SicheresPortal9"})});assert.equal(changed.status,200);
 assert.equal((await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).status,200);
 const accountFile=path.join(f.dir,"_system/customer-access/password-accounts/24177.json"),stored=fs.readFileSync(accountFile,"utf8");assert(!stored.includes("SicheresPortal9"));
 const oldPassword=await f.request("/kundenportal/api/login",{method:"POST",body:JSON.stringify({loginName:"Testkunde",password:"24177"})});assert.equal(oldPassword.status,401);
 const again=await f.request("/kundenportal/api/login",{method:"POST",body:JSON.stringify({loginName:"testkunde",password:"SicheresPortal9"})});assert.equal(again.status,200);assert.equal((await again.json()).mustChangePassword,false);
 const newCookie=again.headers.get("set-cookie").split(";")[0];assert.equal((await f.request("/kundenportal/api/project",{headers:{Cookie:newCookie}})).status,200);
 const headers={Cookie:newCookie},project=async()=>(await f.request("/kundenportal/api/project",{headers})).json();
 const initial=await project();
 const response=await f.request("/kundenportal/api/point",{method:"POST",
   headers:{...headers,"x-csrf-token":initial.csrf},body:JSON.stringify({module:"projectPoints",text:"Eigener Wunsch",
   photos:[{name:"Foto.png",data:"data:image/png;base64,Zm90bw=="}]})});
 assert.equal(response.status,201);
 const {point}=await response.json();
 assert.equal((await project()).points.find(row=>row.id===point.id)?.state,"received");
 const filename="24177/_customer-portal/"+point.id+".json";
 const storedPoint=JSON.parse(fs.readFileSync(path.join(f.dir,filename),"utf8"));
 assert.ok(storedPoint.contact);
 delete storedPoint.contact;
 f.write(filename,storedPoint);
 assert.equal((await project()).points.find(row=>row.id===point.id)?.state,"received");
 assert.equal((await f.request(point.photos[0].url,{headers})).status,200);

 const outbox="_kristine/customer-portal-tasks/"+point.id+".json";
 const task=JSON.parse(fs.readFileSync(path.join(f.dir,outbox),"utf8"));
 f.write(outbox,{...task,contactPhone:"+430000099"});
 assert.equal((await project()).points.length,0);
 assert.equal((await f.request(point.photos[0].url,{headers})).status,404);

});
test("only the newest AB is listed, downloadable and exported; older PDFs stay internal",async t=>{
 const f=await fixture(t),name="Auftragsbestätigung AB-2609002.pdf";
 const old={id:"ab-old",type:"order",source:"order-confirmation",confirmationNumber:"AB-2609002",confirmationRevision:1,name,customerVisible:true,storedName:"ab-v1.pdf",renderedAt:"2026-09-19T19:00:00Z"};
 const current={...old,id:"ab-new",confirmationRevision:2,storedName:"ab-v2.pdf",renderedAt:"2026-09-19T20:00:00Z"};
 f.write("24177/_documentation/ab-v1.pdf","%PDF-old-AB");f.write("24177/_documentation/ab-v2.pdf","%PDF-new-AB");f.setDocumentation("24177",[old]);
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie};
 let project=await(await f.request("/kundenportal/api/project",{headers})).json();const oldUrl=project.files.find(row=>row.name===name).url;
 assert.equal((await f.request(oldUrl,{headers})).status,200);
 // Existing indexes may have both versions released and in either order.
 const unrelated={...old,id:"another-ab",confirmationNumber:"AB-2609003",name:"Auftragsbestätigung AB-2609003.pdf",storedName:"another-ab.pdf"};
 f.write("24177/_documentation/another-ab.pdf","%PDF-other-AB");f.setDocumentation("24177",[old,unrelated,current]);
 f.write("26002/_documentation/ab-v1.pdf","%PDF-other-project-AB");f.setDocumentation("26002",[old]);
 project=await(await f.request("/kundenportal/api/project",{headers})).json();
 const visible=project.files.filter(row=>row.jobId==="24177"&&row.name===name);assert.equal(visible.length,1);
 assert.equal(await(await f.request(visible[0].url,{headers})).text(),"%PDF-new-AB");assert.equal((await f.request(oldUrl,{headers})).status,404);
 assert(project.files.some(row=>row.name===unrelated.name));assert(project.files.some(row=>row.jobId==="26002"&&row.name===name));
 const job=await preparedExport(f,{...headers,"x-csrf-token":project.csrf});assert.equal(job.status,"ready");
 const zip=path.join(f.dir,"ab-export.zip");fs.writeFileSync(zip,Buffer.from(await(await f.request(job.downloadUrl,{headers})).arrayBuffer()));
 const inspect=require("node:child_process").spawnSync("python3",["-c","import zipfile,json,sys; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps([z.read(n).decode() for n in z.namelist() if n.endswith('.pdf')]))",zip],{encoding:"utf8"});assert.equal(inspect.status,0,inspect.stderr);
 const pdfs=JSON.parse(inspect.stdout);assert(pdfs.includes("%PDF-new-AB"));assert(!pdfs.includes("%PDF-old-AB"));assert(pdfs.includes("%PDF-other-project-AB"));
 assert.equal(fs.readFileSync(path.join(f.dir,"24177/_documentation/ab-v1.pdf"),"utf8"),"%PDF-old-AB");assert.equal(old.customerVisible,true,"Read-time filtering preserves the internal document history");
 f.setDocumentation("24177",[old,{...current,customerVisible:false}]);
 project=await(await f.request("/kundenportal/api/project",{headers})).json();assert(!project.files.some(row=>row.jobId==="24177"&&row.name===name));
 assert.equal((await f.request(oldUrl,{headers})).status,404);assert.equal((await f.request(visible[0].url,{headers})).status,404);
});
test("revocation, module changes, removed collection members, changed contact and expiry take effect on existing sessions",async t=>{
 const f=await fixture(t),invite=await f.invite(),cookie=await f.login(invite.portalUrl),headers={Cookie:cookie};
 f.metas["24177"].customerPortal.modules.regie=false;let data=await (await f.request("/kundenportal/api/project",{headers})).json();assert.equal(data.reports.length,0);assert(!data.files.some(row=>row.group==="regie"));
 f.setMembers(["24177"]);data=await(await f.request("/kundenportal/api/project",{headers})).json();assert.equal(data.projects.length,1);
 f.metas["24177"].customerPortal.status="off";assert.equal((await f.request("/kundenportal/api/project",{headers})).status,403);f.access.revoke("24177");f.metas["24177"].customerPortal.status="active";assert.equal((await f.request("/kundenportal/api/project",{headers})).status,401);
 const second=await f.invite(),newCookie=await f.login(second.portalUrl);f.metas["24177"].customerPortal.customerPhone="+430000002";assert.equal((await f.request("/kundenportal/api/project",{headers:{Cookie:newCookie}})).status,401);
 const third=await f.invite();f.advance(8*86400000);assert.equal((await f.request("/kundenportal/api/session",{method:"POST",body:JSON.stringify({ticket:new URL(third.portalUrl).hash.slice(8)})})).status,401);
});
test("invalid secrets, cross-origin posts and preview writes are rejected; customer points become durable KRISTINE tasks",async t=>{
 const f=await fixture(t),invite=await f.invite(),ticket=new URL(invite.portalUrl).hash.slice(8);
 assert.equal((await f.request("/kundenportal/api/session",{method:"POST",headers:{Origin:"https://attacker.test"},body:JSON.stringify({ticket})})).status,403);
 assert.equal((await f.request("/kundenportal/api/session",{method:"POST",body:JSON.stringify({ticket:ticket.slice(0,33)+"A".repeat(43)})})).status,401);
 const cookie=await f.login(invite.portalUrl),data=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json();
 const payload={module:"projectPoints",text:"Bitte Fensterbank prüfen",area:"Küche",jobId:"25018"};
 assert.equal((await f.request("/kundenportal/api/point",{method:"POST",headers:{Cookie:cookie},body:JSON.stringify(payload)})).status,403);
 const headers={Cookie:cookie,"x-csrf-token":data.csrf};assert.equal((await f.request("/kundenportal/api/point",{method:"POST",headers,body:JSON.stringify(payload)})).status,201);
 const tasks=mergePortalTasks(f.dir,[{id:"existing",title:"Keep me"}]);assert.equal(tasks.length,2);assert.equal(tasks[1].jobId,"24177");assert.equal(tasks[1].assigneeId,"alex");assert.equal(tasks[1].reminder,payload.text);assert.equal(mergePortalTasks(f.dir,tasks).length,2);
 f.write("_kristine/tasks.json",tasks.map(row=>({...row,status:"done"})));assert.equal((await(await f.request("/kundenportal/api/project",{headers})).json()).points[0].status,"done");
 f.metas["24177"].customerPortal.modules.projectPoints=false;assert.equal((await f.request("/kundenportal/api/point",{method:"POST",headers,body:JSON.stringify(payload)})).status,403);
 const preview=await f.invite(true),previewCookie=await f.login(preview.portalUrl),previewData=await(await f.request("/kundenportal/api/project",{headers:{Cookie:previewCookie}})).json();assert.equal(previewData.preview,true);
 assert.equal((await f.request("/kundenportal/api/point",{method:"POST",headers:{Cookie:previewCookie,"x-csrf-token":previewData.csrf},body:JSON.stringify({module:"communication",text:"Preview"})})).status,403);
});
test("office meeting notes keep responsibility and private photos in the customer portal",async t=>{
 const f=await fixture(t),image=Buffer.from("private-photo").toString("base64"),route="/admin/api/job/24177/customer-portal/points";
 assert.equal((await f.request(route)).status,401);
 const created=await f.request(route,{method:"POST",headers:{"x-test-admin":"yes"},body:JSON.stringify({title:"Fenster prüfen",area:"Wohnzimmer",text:"Bauherr kontrolliert die Farbe.",responsibility:"bauherr",photos:[{name:"fenster.jpg",data:"data:image/jpeg;base64,"+image}]})}),createdBody=await created.json();
 assert.equal(created.status,201,JSON.stringify(createdBody));const point=createdBody.point;assert.equal(point.responsibility,"bauherr");assert.equal(point.photos.length,1);
 const adminRows=await(await f.request(route,{headers:{"x-test-admin":"yes"}})).json();assert.equal(adminRows.points[0].title,"Fenster prüfen");
 const cookie=await f.login((await f.invite()).portalUrl),project=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json(),visible=project.points.find(row=>row.id===point.id);
 assert.equal(visible.responsibility,"bauherr");assert.equal(visible.photos.length,1);assert.equal((await f.request(visible.photos[0].url)).status,401);
 const photo=await f.request(visible.photos[0].url,{headers:{Cookie:cookie}});assert.equal(photo.headers.get("content-type"),"image/jpeg");assert.equal(await photo.text(),"private-photo");
 const task=mergePortalTasks(f.dir,[]).find(row=>row.id==="customer_"+point.id);assert.equal(task.customerResponsibility,"bauherr");assert.equal(task.creatorId,"krista-office");
});
test("a finalized offer is visible and commissionable through an existing normal portal link",async t=>{
 const f=await fixture(t),draft={offerNumber:"2609002",offerRevision:1,positions:[{text:"Regiearbeiten",quantity:2,unit:"Std",unitPrice:75}],financials:{vatRate:20}};
 f.write("24177/.offer-draft.json",draft);f.write("24177/_offers/offer-2609002-v1.json",draft);f.write("24177/_documentation/angebot-2609002-v1.pdf","%PDF-approved-original"+"x".repeat(600));f.setDocumentation("24177",[{id:"offer-current",type:"offer",name:"Angebot 2609002.pdf",offerNumber:"2609002",offerRevision:1,customerVisible:true,storedName:"angebot-2609002-v1.pdf",source:"offer-approved-original"}]);
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie},project=await(await f.request("/kundenportal/api/project",{headers})).json();
 assert.equal(project.offer.number,"2609002");assert.equal(project.offer.acceptance,null);assert(project.offer.pdfUrl);assert(project.files.some(row=>row.name==="Angebot 2609002.pdf"));
 const pdf=await f.request(project.offer.pdfUrl,{headers});assert.equal(pdf.status,200);assert.equal(pdf.headers.get("content-security-policy"),"default-src 'none'; frame-ancestors 'self'");assert.equal(pdf.headers.get("x-frame-options"),"SAMEORIGIN");assert.equal((await pdf.arrayBuffer()).byteLength>500,true);
 const question=await f.request("/kundenportal/api/point",{method:"POST",headers:{...headers,"x-csrf-token":project.csrf},body:JSON.stringify({module:"communication",offerQuestion:true,title:"Frage zu Angebot 2609002",text:"Ist der Termin noch frei?"})});assert.equal(question.status,201);assert.match(mergePortalTasks(f.dir,[]).find(row=>row.creatorId==="customer-portal").title,/Frage zu Angebot 2609002/);
 const rejected=await f.request("/kundenportal/api/offer/accept",{method:"POST",headers:{...headers,"x-csrf-token":project.csrf},body:JSON.stringify({confirmed:true})});assert.equal(rejected.status,400);
 const invalidDate=await f.request("/kundenportal/api/offer/accept",{method:"POST",headers:{...headers,"x-csrf-token":project.csrf},body:JSON.stringify({confirmed:true,termsAccepted:true,termsVersion:project.offer.terms.version,paymentTerm:"net14",preferredDate:"2026-13-40"})});assert.equal(invalidDate.status,400);
 const accepted=await f.request("/kundenportal/api/offer/accept",{method:"POST",headers:{...headers,"x-csrf-token":project.csrf},body:JSON.stringify({confirmed:true,termsAccepted:true,termsVersion:project.offer.terms.version,paymentTerm:"skonto5_2",preferredDate:"2026-10-10"})}),acceptedText=await accepted.text();assert.equal(accepted.status,200,acceptedText);const acceptedBody=JSON.parse(acceptedText);assert.equal(acceptedBody.orderCreated,true);assert.equal(acceptedBody.orderSchedule.status,"requested");assert.equal(f.acceptedOffers.length,1);assert.equal(f.acceptedOffers[0].acceptance.paymentTerm,"skonto5_2");assert.equal(f.acceptedOffers[0].acceptance.preferredDate,"2026-10-10");
 const refreshed=await(await f.request("/kundenportal/api/project",{headers})).json();assert.equal(refreshed.offer.acceptance.status,"accepted");assert.equal(refreshed.offer.acceptance.paymentLabel,"2 % Skonto bei Zahlung binnen 5 Tagen");assert.equal(refreshed.offer.acceptance.preferredDate,"2026-10-10");assert.equal(f.metas["24177"].status,"Auftrag");
 f.setDocumentation("24177",[]);const afterIndexLoss=await(await f.request("/kundenportal/api/project",{headers})).json();assert(afterIndexLoss.offer.pdfUrl,"Angenommene Angebots-PDF bleibt auch ohne Dokumentenindex sichtbar");const preserved=await f.request(afterIndexLoss.offer.pdfUrl,{headers});assert.equal(preserved.status,200);assert.equal((await preserved.arrayBuffer()).byteLength>500,true);
});
test("the stored browser-rendered dispatch PDF is shown once and replaces the wide fallback",async t=>{
 const f=await fixture(t),draft={offerNumber:"2609003",offerRevision:2,positions:[{text:"Regiearbeiten",quantity:18,unit:"Std",unitPrice:75}],financials:{vatRate:20}};
 f.write("24177/.offer-draft.json",draft);f.write("24177/_offers/offer-2609003-v2.json",draft);f.write("24177/_documentation/angebot-2609003-v2.pdf","%PDF-browser-render"+"x".repeat(600));f.write("24177/_documentation/angebot-2609003-v2-copy.pdf","%PDF-duplicate"+"x".repeat(600));
 f.setDocumentation("24177",[{id:"offer-current",type:"offer",name:"Angebot 2609003.pdf",offerNumber:"2609003",offerRevision:2,customerVisible:true,storedName:"angebot-2609003-v2.pdf",source:"offer-browser-render"},{id:"offer-duplicate",type:"pdf",name:"Angebot 2609003.pdf",customerVisible:true,storedName:"angebot-2609003-v2-copy.pdf"}]);
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie},project=await(await f.request("/kundenportal/api/project",{headers})).json();
 assert(project.offer.pdfUrl,"Die gespeicherte Versand-PDF wird statt der breiten Ersatzliste angeboten");assert.equal(project.files.filter(row=>row.name==="Angebot 2609003.pdf").length,1,"Das Angebot erscheint in Dokumente nur einmal");
 const pdf=await f.request(project.offer.pdfUrl,{headers});assert.equal(pdf.status,200);assert.equal((await pdf.arrayBuffer()).byteLength>500,true);
});
test("legacy AGB pages are separated from an unaccepted browser-rendered offer PDF",async t=>{
 const f=await fixture(t),draft={offerNumber:"2609003",offerRevision:2,positions:[{text:"Malerarbeiten",quantity:1,unit:"PA",unitPrice:1000}],financials:{vatRate:20}},pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica);
 for(const text of ["Angebot 2609003 Seite 1","Angebot 2609003 Seite 2","ALLGEMEINE GESCHAEFTSBEDINGUNGEN","Muster-Widerrufsformular"]){const page=pdf.addPage();page.drawText(text,{x:40,y:760,size:12,font})}
 const bytes=Buffer.from(await pdf.save()),stored="angebot-2609003-v2.pdf";f.write("24177/.offer-draft.json",draft);f.write("24177/_offers/offer-2609003-v2.json",draft);fs.mkdirSync(path.join(f.dir,"24177/_documentation"),{recursive:true});fs.writeFileSync(path.join(f.dir,"24177/_documentation",stored),bytes);
 f.setDocumentation("24177",[{id:"offer-current",type:"offer",name:"Angebot 2609003.pdf",offerNumber:"2609003",offerRevision:2,customerVisible:true,storedName:stored,source:"offer-browser-render"}]);
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie},project=await(await f.request("/kundenportal/api/project",{headers})).json(),response=await f.request(project.offer.pdfUrl,{headers}),offerOnly=await PDFDocument.load(await response.arrayBuffer());
 assert.equal(offerOnly.getPageCount(),2,"Im Portal bleiben nur die beiden Angebotsseiten");assert.equal((await PDFDocument.load(fs.readFileSync(path.join(f.dir,"24177/_documentation",stored)))).getPageCount(),2,"Auch die Dokumentkarte öffnet dieselbe Angebotsfassung");assert.equal(fs.readdirSync(path.join(f.dir,"24177/_offers/history")).length,1,"Die alte PDF mit AGB bleibt intern gesichert");
});
test("an unfinished offer draft stays hidden in a normal portal link",async t=>{
 const f=await fixture(t);f.write("24177/.offer-draft.json",{offerNumber:"DRAFT",offerRevision:1,positions:[]});
 const cookie=await f.login((await f.invite()).portalUrl),project=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json();assert.equal(project.offer,null);
});
test("office meeting photos marked internal stay out of the customer file, portal and photo endpoint",async t=>{
 const f=await fixture(t),image=Buffer.from("internal-photo").toString("base64"),route="/admin/api/job/24177/customer-portal/points";
 const response=await f.request(route,{method:"POST",headers:{"x-test-admin":"yes"},body:JSON.stringify({title:"Interner Befund",area:"Gang",text:"Nur intern dokumentieren.",responsibility:"krista",photosInternal:true,photos:[{name:"intern.jpg",data:"data:image/jpeg;base64,"+image}]})}),body=await response.json();
 assert.equal(response.status,201,JSON.stringify(body));assert.equal(body.point.internalPhotoCount,1);assert.equal(body.point.photos[0].internal,true);
 const adminRows=await(await f.request(route,{headers:{"x-test-admin":"yes"}})).json(),adminPoint=adminRows.points.find(row=>row.id===body.point.id);assert.equal(adminPoint.internalPhotoCount,1);assert.equal(adminPoint.photos[0].internal,true);
 const cookie=await f.login((await f.invite()).portalUrl),project=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json(),customerPoint=project.points.find(row=>row.id===body.point.id);assert(customerPoint);assert.equal(customerPoint.photos.length,0);
 const hiddenUrl=`/kundenportal/api/point-photo/${body.point.id}/${body.point.photos[0].id}`;assert.equal((await f.request(hiddenUrl,{headers:{Cookie:cookie}})).status,404);
 const stored=JSON.parse(fs.readFileSync(path.join(f.dir,"24177/_customer-portal",body.point.id+".json"),"utf8"));assert.equal(stored.photos[0].internal,true);
});
test("customer sees an open alternative appointment and can confirm it once",async t=>{
 let schedule={status:"proposed",requestedDate:"2026-10-05",proposedDate:"2026-10-07",proposedFrom:"08:00",proposedTo:"16:00",updatedAt:"2026-09-18T10:00:00.000Z"},responses=[];
 const f=await fixture(t,false,{readOrderSchedule:async()=>schedule,respondToOrderScheduleProposal:async payload=>{responses.push(payload);schedule={...schedule,status:"confirmed",confirmedDate:schedule.proposedDate,confirmedFrom:schedule.proposedFrom,confirmedTo:schedule.proposedTo,customerConfirmedAt:"2026-09-18T11:00:00.000Z"};return schedule;}}),cookie=await f.login((await f.invite()).portalUrl),project=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json();
 assert.equal(project.orderSchedule.status,"proposed");assert.equal(project.orderSchedule.canRespond,true);
 const response=await f.request("/kundenportal/api/order-schedule/response",{method:"POST",headers:{Cookie:cookie,"x-csrf-token":project.csrf},body:JSON.stringify({confirmed:true})});assert.equal(response.status,200);const body=await response.json();assert.equal(body.orderSchedule.status,"confirmed");assert.equal(responses.length,1);assert.equal(responses[0].jobId,"24177");
 assert.equal((await f.request("/kundenportal/api/order-schedule/response",{method:"POST",headers:{Cookie:cookie},body:JSON.stringify({confirmed:true})})).status,403);
});
test("single-project access ignores unrelated project-number parameters and ungranted files",async t=>{
 const f=await fixture(t);f.metas["24177"].customerPortal.mode="single";f.metas["24177"].customerPortal.modules.projectFile=false;f.metas["24177"].customerPortal.modules.regie=false;
 const cookie=await f.login((await f.invite()).portalUrl),data=await(await f.request("/kundenportal/api/project?project=25018",{headers:{Cookie:cookie}})).json();assert.equal(data.projects.length,1);assert.equal(data.files.length,0);assert.equal(data.materials.length,0);
});

test("Bauherr, Architekt und Bauleitung erhalten dauerhafte Links zur gemeinsamen Projektakte",async t=>{
 const f=await fixture(t),portal=f.metas["24177"].customerPortal;
 portal.recipients=[
  {id:"owner",role:"owner",roleLabel:"Bauherrschaft",name:"Egon Bauherr",phone:"+43664111",email:""},
  {id:"architect",role:"architect",roleLabel:"Architekt",name:"Anna Architektur",phone:"",email:"architekt@example.at"},
 {id:"siteManager",role:"siteManager",roleLabel:"Bauleitung",name:"Berta Bauleitung",phone:"+43664222",email:""},
 ];portal.selectedRecipientIds=["owner","architect","siteManager"];
 const pointResponse=await f.request("/admin/api/job/24177/customer-points",{method:"POST",headers:{"x-test-admin":"yes"},body:JSON.stringify({title:"Farbton abstimmen",text:"Bitte den Farbton gemeinsam bestätigen.",sendNow:true})});assert.equal(pointResponse.status,201);const sharedPoint=(await pointResponse.json()).point;
 const response=await f.request("/admin/api/job/24177/customer-portal/invitations/send",{method:"POST",headers:{"x-test-admin":"yes"},body:JSON.stringify({recipientIds:portal.selectedRecipientIds})});
 assert.equal(response.status,200);const data=await response.json();assert.equal(data.results.length,3);assert.equal(new Set(data.results.map(row=>row.portalUrl)).size,3);assert.equal(f.portalInvitations.length,3);assert(data.results.every(row=>row.sent));
 const architect=data.results.find(row=>row.recipient.id==="architect");
 const link=new URL(architect.portalUrl);
 assert.equal(link.pathname,"/projektakte/anna-architektur");
 assert.equal(link.hash,"");
 assert.equal(architect.expiresAt,null);
 const login=await f.request("/kundenportal/api/login",{method:"POST",body:JSON.stringify({loginName:architect.recipient.name,password:"24177"})});
 assert.equal(login.status,200);
 assert.equal((await login.json()).mustChangePassword,true);
 const cookie=login.headers.get("set-cookie").split(";")[0],headers={Cookie:cookie};
 assert.equal((await f.request("/kundenportal/api/project",{headers})).status,428);
 const password="SicheresPortal9";
 assert.equal((await f.request("/kundenportal/api/password",{method:"POST",headers,body:JSON.stringify({password,confirmation:password})})).status,200);
 const project=await(await f.request("/kundenportal/api/project",{headers})).json();
 assert.equal(project.mainJobId,"24177");
 assert(project.points.some(point=>point.id===sharedPoint.id));
 const activity=await(await f.request("/admin/api/customer-portal/activity",{headers:{"x-test-admin":"yes"}})).json();
 assert(activity.items.some(row=>row.jobId==="24177"&&row.action==="Projektakte geöffnet"));
});

test("points keep titles and every office task transition while the customer is offline, including after restart and stale omission",async t=>{
 const f=await fixture(t,true),cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie},data=await(await f.request("/kundenportal/api/project",{headers})).json();
 const response=await f.request("/kundenportal/api/point",{method:"POST",headers:{...headers,"x-csrf-token":data.csrf},body:JSON.stringify({module:"projectPoints",title:"Fensterbank nachbessern",text:"Bitte die ganze Fensterbank ansehen.",area:"Küche",history:[{kind:"status",status:"done",date:"2020-01-01T00:00:00Z"}]})});assert.equal(response.status,201);
 let tasks=mergePortalTasks(f.dir,[]);const initial=structuredClone(tasks[0]);
 const save=async tasks=>{const response=await f.request("/kristine/api/tasks",{method:"PUT",headers:{"x-test-admin":"yes"},body:JSON.stringify({tasks})});assert.equal(response.status,200);return response.json();};
 let saved=await save(tasks.map(task=>({...task,status:"done",completedAt:new Date().toISOString(),reminder:"DO_NOT_EXPOSE_INTERNAL_COMMENT"})));tasks=saved.tasks;
 saved=await save(tasks.map(task=>({...task,status:"open",completedAt:null})));tasks=saved.tasks;
 saved=await save(tasks.map(task=>({...task,status:"done",completedAt:new Date().toISOString()})));tasks=saved.tasks;
 await save([]); // Old browser omitted the point: durable task remains done.
 assert.equal(mergePortalTasks(f.dir,[])[0].status,"done");
 let result=await(await f.request("/kundenportal/api/project",{headers})).json(),point=result.points[0];
 assert.equal(point.title,"Fensterbank nachbessern");assert.equal(point.status,"done");assert.deepEqual(point.history.map(event=>event.status),["open","done","open","done"]);assert(point.history.every(event=>event.date));assert(!JSON.stringify(point).includes("INTERNAL"));
 const {customerPointView}=require("../customer-portal-points"),stored=JSON.parse(fs.readFileSync(path.join(f.dir,"24177/_customer-portal",point.id+".json"),"utf8"));assert.deepEqual(customerPointView(stored,mergePortalTasks(f.dir,[])[0]).history,point.history);
 const legacy=customerPointView({id:"old",text:"Alte Überschrift\nBeschreibung",date:initial.createdAt},{status:"done"});assert.equal(legacy.title,"Alte Überschrift");assert.equal(legacy.history[1].date,null);
 f.metas["24177"].customerPortal.modules.projectPoints=false;result=await(await f.request("/kundenportal/api/project",{headers})).json();assert.equal(result.points.length,0);
});

test("office points can be captured privately, sent with a direct link and followed through customer confirmation",async t=>{
 const f=await fixture(t,true,{notifyOnCompletion:true}),admin={"x-test-admin":"yes"};
 let response=await f.request("/admin/api/job/24177/customer-points",{method:"POST",headers:admin,body:JSON.stringify({title:"Silikonfuge Dusche",area:"Bad OG",text:"Fuge beim Ablauf sauber nachziehen.",assigneeId:"mario",dueDate:"2026-09-22",sendNow:false})});
 assert.equal(response.status,201);let created=await response.json();assert.equal(created.point.state,"assigned");assert.equal(created.point.visibility,"internal");assert.equal(created.task.assigneeName,"Mario");
 const cookie=await f.login((await f.invite()).portalUrl),projectHeaders={Cookie:cookie};let project=await(await f.request("/kundenportal/api/project",{headers:projectHeaders})).json();assert(!project.points.some(row=>row.id===created.point.id));
 response=await f.request(`/admin/api/job/24177/customer-points/${created.point.id}/send`,{method:"POST",headers:admin,body:"{}"});assert.equal(response.status,200);const sent=await response.json();assert.equal(sent.notification.sent,true);assert.equal(f.customerNotices.length,1);assert.match(f.customerNotices[0].portalUrl,new RegExp(`punkt=${created.point.id}$`));
 project=await(await f.request("/kundenportal/api/project",{headers:projectHeaders})).json();let point=project.points.find(row=>row.id===created.point.id);assert.equal(point.state,"sent");assert(point.history.some(event=>event.kind==="captured"));assert(point.history.some(event=>event.kind==="assigned"));assert(point.history.some(event=>event.kind==="sent"));
 let tasks=mergePortalTasks(f.dir,[]),task=tasks.find(row=>row.customerPointId===point.id),save=async rows=>{const result=await f.request("/kristine/api/tasks",{method:"PUT",headers:admin,body:JSON.stringify({tasks:rows})});assert.equal(result.status,200);return result.json();};
 const completed=await save(tasks.map(row=>row.id===task.id?{...row,status:"done",completedAt:"2026-09-22T15:00:00.000Z"}:row)),change=completed.customerPointChanges.find(row=>row.taskId===task.id);assert.equal(change.type,"internal_done");assert.equal(change.notification.sent,true);assert.equal(f.customerNotices.length,2);assert.equal(f.customerNotices[1].reason,"confirmation");
 project=await(await f.request("/kundenportal/api/project",{headers:projectHeaders})).json();point=project.points.find(row=>row.id===point.id);assert.equal(point.state,"awaiting_confirmation");assert.equal(point.canConfirm,true);const staleDone=structuredClone(mergePortalTasks(f.dir,[]).find(row=>row.customerPointId===point.id));
 const csrfHeaders={...projectHeaders,"x-csrf-token":project.csrf};response=await f.request(`/kundenportal/api/point/${point.id}/read`,{method:"POST",headers:csrfHeaders,body:"{}"});assert.equal(response.status,200);point=(await response.json()).point;assert.equal(point.state,"awaiting_confirmation");assert.equal(point.history.at(-1).kind,"read");
 response=await f.request(`/kundenportal/api/point/${point.id}/confirmation`,{method:"POST",headers:csrfHeaders,body:JSON.stringify({confirmed:false,comment:"Beim Ablauf fehlt noch ein kleines Stück."})});assert.equal(response.status,200);point=(await response.json()).point;assert.equal(point.state,"reopened");assert.equal(point.status,"open");assert.equal(point.history.at(-1).comment,"Beim Ablauf fehlt noch ein kleines Stück.");assert.equal(f.reopenedNotices.length,1);
 let staleResult=await save([staleDone]);assert(staleResult.customerPointChanges.some(row=>row.type==="stale_status_ignored"));assert.equal(f.customerNotices.length,2);
 tasks=mergePortalTasks(f.dir,[]);task=tasks.find(row=>row.customerPointId===point.id);assert.equal(task.status,"open");assert.equal(task.customerPointResponse,"Beim Ablauf fehlt noch ein kleines Stück.");
 await save(tasks.map(row=>row.id===task.id?{...row,status:"done",completedAt:"2026-09-23T09:00:00.000Z"}:row));project=await(await f.request("/kundenportal/api/project",{headers:projectHeaders})).json();point=project.points.find(row=>row.id===point.id);assert.equal(point.state,"awaiting_confirmation");
 response=await f.request(`/kundenportal/api/point/${point.id}/confirmation`,{method:"POST",headers:{...projectHeaders,"x-csrf-token":project.csrf},body:JSON.stringify({confirmed:true})});assert.equal(response.status,200);point=(await response.json()).point;assert.equal(point.state,"confirmed");assert.equal(point.status,"done");assert.equal(point.history.at(-1).kind,"customer_confirmed");
});

test("customer project contains material evidence and issued invoices; removing a module immediately removes access to both",async t=>{
 const f=await fixture(t);
 f.write("_kristine/paint/job-materials.jsonl",JSON.stringify({id:"b1",jobId:"26001",product:"Little Greene",colourTone:"Grey",liters:5})+"\n"+JSON.stringify({id:"b2",jobId:"25018",product:"PRIVATE OTHER MATERIAL"}));
 f.write("26001/2026-09-01/regie.json",{materials:[{name:"Spachtel",quantity:"1,5",unit:"kg"}]});
 const invoice={id:1,status:"issued",kind:"RE",invoiceNumber:"RE100",issueDate:"2026-09-01",net:100,gross:120};
 f.write("_system/ww-cache/billing/26001.json",{projectNumber:"26001",data:{projectNumber:"26001",projectIndex:100,found:true,invoices:[invoice]}});
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie};let data=await(await f.request("/kundenportal/api/project",{headers})).json();
 assert(data.materials.some(row=>row.name==="Little Greene · Grey"));assert(data.materials.some(row=>row.name==="Spachtel"));assert(!JSON.stringify(data.materials).includes("PRIVATE"));assert.equal(data.invoices.length,1);
 const url=data.invoices[0].url;assert.equal((await f.request(url)).status,401);assert.equal((await f.request(url.replace("/26001/","/25018/"),{headers})).status,404);assert.equal(await(await f.request(url,{headers})).text(),"%PDF-invoice-26001");
 f.setBeforePdf(()=>{f.metas["24177"].customerPortal.modules.projectFile=false;});assert.equal((await f.request(url,{headers})).status,404);
 data=await(await f.request("/kundenportal/api/project",{headers})).json();assert.equal(data.materials.length,0);assert.equal(data.invoices.length,0);
});

async function preparedExport(f,headers){
 const start=await f.request("/kundenportal/api/exports",{method:"POST",headers,body:"{}"});assert.equal(start.status,202);const {id}=await start.json();
 for(let i=0;i<100;i++){const response=await f.request("/kundenportal/api/exports/"+id,{headers});assert.equal(response.status,200);const job=await response.json();if(job.status!=="preparing")return job;await new Promise(resolve=>setTimeout(resolve,20));}
 throw Error("Export did not finish");
}
test("offline ZIP contains scoped files and materials; combined close requires a delivered complete ZIP and preserves originals",async t=>{
 const f=await fixture(t);for(const id of ["24177",...Array.from({length:38},(_,i)=>String(26001+i))])f.write("_system/ww-cache/billing/"+id+".json",{projectNumber:id,data:{projectNumber:id,found:true,invoices:[]}});
 const cookie=await f.login((await f.invite()).portalUrl),data=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json(),headers={Cookie:cookie,"x-csrf-token":data.csrf};
 assert.equal((await f.request("/kundenportal/api/exports",{method:"POST",headers:{Cookie:cookie},body:"{}"})).status,403);
 const job=await preparedExport(f,headers);assert.equal(job.status,"ready");assert.equal(job.complete,true);assert.equal((await f.request(job.downloadUrl)).status,401);
 assert.equal((await f.request("/kundenportal/api/close",{method:"POST",headers,body:JSON.stringify({afterExport:job.id})})).status,409);
 const zip=Buffer.from(await(await f.request(job.downloadUrl,{headers})).arrayBuffer()),filename=path.join(f.dir,"test-export.zip");fs.writeFileSync(filename,zip);
 const inspect=require("node:child_process").spawnSync("python3",["-c","import zipfile,json,sys; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({'names':z.namelist(),'html':z.read('START.html').decode(),'data':json.loads(z.read('projekt.json'))}))",filename],{encoding:"utf8"});assert.equal(inspect.status,0,inspect.stderr);
 const packed=JSON.parse(inspect.stdout);assert(packed.names.includes("START.html"));assert.equal(packed.data.projects.length,39);assert.equal(packed.data.materials[0].name,"Farbe");assert(packed.names.some(name=>name.endsWith("report.pdf")));assert(!JSON.stringify(packed).includes("DO_NOT_EXPOSE"));assert(!packed.html.includes("/kundenportal/api"));assert(!Object.hasOwn(packed.data,"csrf"));
 assert.equal((await f.request("/kundenportal/api/close",{method:"POST",headers,body:JSON.stringify({afterExport:job.id})})).status,200);assert.equal(f.metas["24177"].customerPortal.status,"off");assert.equal(fs.readFileSync(path.join(f.dir,"24177/_auftrag/order.pdf"),"utf8"),"%PDF-original-project");assert.equal((await f.request("/kundenportal/api/project",{headers})).status,401);
});
test("incomplete exports cannot close the portal, preview cannot close it, and another invitation cannot download an export",async t=>{
 const f=await fixture(t),invite=await f.invite(),cookie=await f.login(invite.portalUrl),data=await(await f.request("/kundenportal/api/project",{headers:{Cookie:cookie}})).json(),headers={Cookie:cookie,"x-csrf-token":data.csrf};
 const job=await preparedExport(f,headers);assert.equal(job.complete,false);assert(job.missing.length);await(await f.request(job.downloadUrl,{headers})).arrayBuffer();
 assert.equal((await f.request("/kundenportal/api/close",{method:"POST",headers,body:JSON.stringify({afterExport:job.id})})).status,409);assert.equal(f.metas["24177"].customerPortal.status,"prepared");
 const otherCookie=await f.login((await f.invite()).portalUrl);assert.equal((await f.request(job.downloadUrl,{headers:{Cookie:otherCookie}})).status,404);
 const previewCookie=await f.login((await f.invite(true)).portalUrl),preview=await(await f.request("/kundenportal/api/project",{headers:{Cookie:previewCookie}})).json();assert.equal((await f.request("/kundenportal/api/close",{method:"POST",headers:{Cookie:previewCookie,"x-csrf-token":preview.csrf},body:"{}"})).status,403);
 assert.equal((await f.request("/kundenportal/api/close",{method:"POST",headers,body:"{}"})).status,200);assert.equal(fs.readFileSync(path.join(f.dir,"26001/_documentation/report.pdf"),"utf8"),"%PDF-authorized-report");
});

test("reassigned photos appear in customer files, remain downloadable only while assigned, and export",async t=>{
 const {listJobMedia}=require("../media-migration");
 const f=await fixture(t,false,{listJobMedia});
 const file="25018/2026-10-07/reassigned.jpg";
 f.write(file,"assigned-photo");
 f.write("25018/2026-10-07/private.jpg","private-photo");
 f.write("_kristine/media-assignments.json",{[file]:{jobId:"24177",originalJobId:"25018"}});
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie};
 let project=await(await f.request("/kundenportal/api/project",{headers})).json();
 const photo=project.files.find(row=>row.group==="photos"&&row.name==="reassigned.jpg");
 assert(photo,"photo stored at the original job must be included");
 assert.equal(photo.jobId,"24177");assert(!project.files.some(row=>row.name==="private.jpg"));
 assert.equal(await(await f.request(photo.url,{headers})).text(),"assigned-photo");
 assert.equal((await f.request(photo.url)).status,401);
 const job=await preparedExport(f,{...headers,"x-csrf-token":project.csrf});
 assert.equal(job.status,"ready");
 const zip=path.join(f.dir,"photos-export.zip");fs.writeFileSync(zip,Buffer.from(await(await f.request(job.downloadUrl,{headers})).arrayBuffer()));
 const inspect=require("node:child_process").spawnSync("python3",["-c","import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print([z.read(n).decode() for n in z.namelist() if n.endswith('.jpg')])",zip],{encoding:"utf8"});
 assert.equal(inspect.status,0,inspect.stderr);assert(inspect.stdout.includes("assigned-photo"));assert(!inspect.stdout.includes("private-photo"));
 f.write("_kristine/media-assignments.json",{[file]:{jobId:"25018",originalJobId:"25018"}});
 project=await(await f.request("/kundenportal/api/project",{headers})).json();
 assert(!project.files.some(row=>row.id===photo.id));assert.equal((await f.request(photo.url,{headers})).status,404);
});

test("site visit photos enter customer file and ZIP without internal calculation notes",async t=>{
 const f=await fixture(t),headersAdmin={"x-test-admin":"yes"};
 const file={id:"photo-123-abcd",taskId:"visit-one",name:"IMG_0706.jpeg",mimeType:"image/jpeg",createdAt:"2026-09-02T10:00:00Z",url:"/kristine/api/tasks/visit-one/visit-file/photo-123-abcd"};
 f.write("_kristine/visit-files/visit-one/photo-123-abcd.json",file);f.write("_kristine/visit-files/visit-one/photo-123-abcd.jpg","visit-photo");
 f.write("_kristine/visit-files/visit-one/photo-unreferenced.jpg","private-unreferenced");
 f.metas["24177"].intakeProtocol={files:[file,{...file,id:"photo-internal",internal:true,url:"/kristine/api/tasks/visit-one/visit-file/photo-internal"}],recordings:[{kind:"own_memo",transcript:"SECRET_CALCULATION"}]};
 f.write("_kristine/visit-files/visit-one/photo-internal.json",{...file,id:"photo-internal"});f.write("_kristine/visit-files/visit-one/photo-internal.jpg","private-internal");
 const cookie=await f.login((await f.invite()).portalUrl),headers={Cookie:cookie};
 let project=await(await f.request("/kundenportal/api/project",{headers})).json();
 const photos=project.files.filter(row=>row.group==="photos");assert.equal(photos.length,1);assert.equal(photos[0].name,"IMG_0706.jpeg");
 assert.equal(await(await f.request(photos[0].url,{headers})).text(),"visit-photo");assert(!JSON.stringify(project).includes("SECRET_CALCULATION"));
 const job=await preparedExport(f,{...headers,"x-csrf-token":project.csrf});assert.equal(job.status,"ready");
 const zip=path.join(f.dir,"visit-export.zip");fs.writeFileSync(zip,Buffer.from(await(await f.request(job.downloadUrl,{headers})).arrayBuffer()));
 const inspect=require("node:child_process").spawnSync("python3",["-c","import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print([z.read(n).decode() for n in z.namelist() if n.endswith('.jpg') or n.endswith('.json')])",zip],{encoding:"utf8"});
 assert.equal(inspect.status,0,inspect.stderr);assert(inspect.stdout.includes("visit-photo"));assert(!inspect.stdout.includes("private-internal"));assert(!inspect.stdout.includes("SECRET_CALCULATION"));
 f.metas["24177"].intakeProtocol.files=[];assert.equal((await f.request(photos[0].url,{headers})).status,404);
});
