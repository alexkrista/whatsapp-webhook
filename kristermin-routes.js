"use strict";

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('./kristermin-core');
const cookieName = 'kristermin_portal';
const fail = (status, message) => Object.assign(new Error(message), {status});
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const same = (a,b) => typeof a==='string' && typeof b==='string' && a.length>0 && a.length===b.length && crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));

function registerKristermin(app, options) {
  const root=path.join(options.dataDir,'_system','kristermin');
  const templates=options.templates || require('./kristermin-templates').createTemplateStore({file:path.join(root,'templates.json')});
  const store=options.store || createStore({file:path.join(root,'appointments.json'),config:{...options.config,getExternalBusy:options.calendar?.busy},now:options.now});
  const now=options.now || Date.now;
  options.calendar?.bind?.(store);
  const sessions=new Map(), attempts=new Map(),bookings=new Map();
  const origin=new URL(options.publicBaseUrl || 'https://protokoll.krista.at').origin;
  const wrap=fn=>async(req,res)=>{res.setHeader('Cache-Control','no-store');try {await fn(req,res)} catch(e) {res.status(e.status||400).json({ok:false,error:e.status?e.message:'Vorgang nicht möglich. Bitte erneut versuchen.'});}};
  function checkOrigin(req) {if(req.headers.origin!==origin)throw fail(403,'Fremder Ursprung abgewiesen.');}
  function session(req, mutate=false) {
    const token=String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(cookieName+'='))?.slice(cookieName.length+1)||'';
    const value=sessions.get(digest(token));
    if(!value || value.expires<=now())throw fail(401,'Bitte erneut anmelden.');
    if(mutate){checkOrigin(req);if(!same(req.headers['x-csrf-token'],value.csrf))throw fail(403,'Bitte Seite neu laden.');}
    return value;
  }
  async function view(id) {
    const a=await store.get(id);
    if(!a)throw fail(404,'Termin nicht gefunden.');
    return {id:a.id,number:a.number,serviceId:a.serviceId,serviceName:a.serviceName,start:a.start,end:a.end,status:a.status,noDocuments:a.noDocuments,documents:(a.documents||[]).map(d=>({name:d.name,id:d.id}))};
  }
  function limited(key) {
    const a=attempts.get(key)||{count:0,until:now()+15*60000};
    if(a.until<=now()){a.count=0;a.until=now()+15*60000;}
    a.count++;attempts.set(key,a);
    if(a.count>10)throw fail(429,'Zu viele Versuche. Bitte in 15 Minuten erneut versuchen.');
    if(attempts.size>5000)for(const [k,v] of attempts)if(v.until<=now())attempts.delete(k);
  }
  const base='/api/kristermin/portal';
  app.get('/kundenportal/termin',(_req,res)=>res.sendFile(path.join(__dirname,'public','kristermin.html')));
  app.get('/termin',(_req,res)=>res.sendFile(path.join(__dirname,'public','kristermin-buchen.html')));
  const booking='/api/kristermin/booking';
  app.get(booking+'/config',wrap(async(req,res)=>{
    limited('config:'+req.ip);
    for(const [key,b] of bookings)if(b.expires<=now())bookings.delete(key);
    const token=crypto.randomBytes(32).toString('hex'),csrf=crypto.randomBytes(32).toString('hex');
    bookings.set(digest(token),{csrf,expires:now()+3600000});
    res.setHeader('Set-Cookie',`kristermin_booking=${token}; Path=/api/kristermin/booking; HttpOnly; Secure; SameSite=Strict; Max-Age=3600`);
    res.json({ok:true,csrf,enabled:options.bookingEnabled===true,services:Object.entries(require('./kristermin-core').SERVICES).map(([id,s])=>({id,name:s.name})),topics:require('./kristermin-config').topics});
  }));
  app.get(booking+'/slots',wrap(async(req,res)=>{
    if(options.bookingEnabled!==true)throw fail(503,'Die Onlinebuchung wird noch eingerichtet.');
    limited('slots:'+req.ip);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(req.query.from||''))throw fail(400,'Bitte ein Datum wählen.');
    const from=new Date(req.query.from+'T00:00:00Z');
    const slots=await store.availableSlots({serviceId:req.query.serviceId,from:from.toISOString(),to:new Date(from.getTime()+14*86400000).toISOString(),limit:40});
    res.json({ok:true,slots});
  }));
  app.post(booking,wrap(async(req,res)=>{
    checkOrigin(req);
    if(options.bookingEnabled!==true||!options.calendar?.create)throw fail(503,'Die Onlinebuchung wird noch eingerichtet.');
    const token=String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('kristermin_booking='))?.slice(19)||'';
    const b=bookings.get(digest(token));
    if(!b||b.expires<=now()||!same(req.headers['x-csrf-token'],b.csrf))throw fail(403,'Bitte die Buchungsseite neu laden.');
    limited('booking:'+req.ip);
    const input=req.body||{},customer={};
    for(const name of [...require('./kristermin-config').bookingConfig.requiredFields,'notes']){
      const value=String(input.customer?.[name]||'').trim(),max=name==='notes'?2000:name==='email'?254:200;
      if(value.length>max)throw fail(400,'Eine Eingabe ist zu lang. Bitte kürzen.');
      customer[name]=value;
    }
    if(!['Frau','Herr','Divers','Firma'].includes(customer.salutation)||!require('./kristermin-config').topics.includes(customer.topic))throw fail(400,'Bitte Anrede und Beratungsthema auswählen.');
    if(!/^\+?[\d ()/-]{6,30}$/.test(customer.whatsapp))throw fail(400,'Bitte eine gültige Mobilnummer eingeben.');
    customer.whatsapp=customer.whatsapp.replace(/[ ()/-]/g,'').replace(/^00/,'+');
    if(/^0[1-9]/.test(customer.whatsapp))customer.whatsapp='+43'+customer.whatsapp.slice(1);
    if(!/^\+[1-9]\d{6,14}$/.test(customer.whatsapp))throw fail(400,'Bitte Mobilnummer mit Landesvorwahl eingeben, zum Beispiel +43.');
    const result=await options.calendar.create({input:{serviceId:input.serviceId,start:input.start,customer,requestId:input.requestId},store});
    res.status(201).json({ok:true,appointment:await view(result.appointment.id),credentials:{number:result.number,password:result.password}});
  }));
  app.post(base+'/login',wrap(async(req,res)=>{
    checkOrigin(req);limited('ip:'+req.ip);limited('number:'+String(req.body?.number||'').trim().toUpperCase().slice(0,80));
    const a=await store.authenticate(String(req.body?.number||''),String(req.body?.password||''));
    if(!a)throw fail(401,'Terminnummer oder Passwort stimmt nicht.');
    const token=crypto.randomBytes(32).toString('hex'),csrf=crypto.randomBytes(32).toString('hex');
    for(const [key,s] of sessions)if(s.expires<=now())sessions.delete(key);
    sessions.set(digest(token),{id:a.id,csrf,expires:now()+2*3600000});
    res.setHeader('Set-Cookie',`${cookieName}=${token}; Path=/api/kristermin/portal; HttpOnly; Secure; SameSite=Strict; Max-Age=7200`);
    res.json({ok:true,csrf,appointment:await view(a.id)});
  }));
  app.get(base+'/session',wrap(async(req,res)=>{const s=session(req);res.json({ok:true,csrf:s.csrf,appointment:await view(s.id)});}));
  app.post(base+'/logout',wrap(async(req,res)=>{const s=session(req,true);for(const [k,v] of sessions)if(v===s)sessions.delete(k);res.setHeader('Set-Cookie',`${cookieName}=; Path=/api/kristermin/portal; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);res.json({ok:true});}));
  app.post(base+'/no-documents',wrap(async(req,res)=>{const s=session(req,true);await store.setDocuments(s.id,{noDocuments:true});res.json({ok:true,appointment:await view(s.id)});}));
  app.post(base+'/documents',wrap(async(req,res)=>{
    const s=session(req,true),a=await store.get(s.id),files=req.body?.files;
    if(a.status==='cancelled')throw fail(409,'Dieser Termin wurde storniert.');
    if(!Array.isArray(files)||!files.length||files.length>10||(a.documents||[]).length+files.length>30)throw fail(400,'Bitte 1 bis 10 Dateien auswählen (höchstens 30 je Termin).');
    let total=0;
    const prepared=files.map(f=>{
      if(typeof f.data!=='string'||f.data.length>12*1024*1024||!/^[A-Za-z0-9+/]*={0,2}$/.test(f.data))throw fail(400,'Ungültige Datei.');
      const buffer=Buffer.from(f.data,'base64');total+=buffer.length;
      if(!buffer.length||buffer.length>8*1024*1024||total>15*1024*1024)throw fail(413,'Maximal 8 MB pro Datei und 15 MB je Upload.');
      const pdf=buffer.subarray(0,5).toString()==='%PDF-',jpg=buffer[0]===255&&buffer[1]===216&&buffer[2]===255,png=buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])),webp=buffer.subarray(0,4).toString()==='RIFF'&&buffer.subarray(8,12).toString()==='WEBP';
      if(!pdf&&!jpg&&!png&&!webp)throw fail(400,'Erlaubt sind PDF, JPG, PNG und WebP.');
      const id=crypto.randomUUID(),name=String(f.name||'Unterlage').replace(/[\x00-\x1f\\/]/g,'_').slice(0,150);
      return {id,name,buffer,extension:pdf?'pdf':jpg?'jpg':png?'png':'webp'};
    });
    const dir=path.join(root,'documents',s.id);fs.mkdirSync(dir,{recursive:true});
    for(const f of prepared){const dest=path.join(dir,f.id+'.'+f.extension);fs.writeFileSync(dest,f.buffer,{mode:0o600,flag:'wx'});try{await store.setDocuments(s.id,{noDocuments:false,document:{id:f.id,name:f.name,storedName:path.basename(dest),size:f.buffer.length}});}catch(e){fs.rmSync(dest,{force:true});throw e;}}
    res.json({ok:true,appointment:await view(s.id)});
  }));
  async function slots(id) {
    const a=await store.get(id);
    if(!options.calendar?.busy)throw fail(503,'Die Kalenderanbindung wird noch eingerichtet. Bitte Ersatztermin telefonisch vereinbaren.');
    const from=new Date(now()).toISOString(),to=new Date(now()+28*86400000).toISOString();
    return store.availableSlots({serviceId:a.serviceId,from,to,excludeId:id});
  }
  app.get(base+'/slots',wrap(async(req,res)=>{res.json({ok:true,slots:await slots(session(req).id)});}));
  async function cancel(id,details){
    if(options.calendar){
      if(!options.calendar.cancel)throw fail(503,'Kalender-Stornierung noch nicht eingerichtet. Bitte kontaktieren Sie uns.');
      await options.calendar.cancel({id,details,store});
    }else await store.cancel(id,details);
  }
  app.post(base+'/cancel',wrap(async(req,res)=>{const s=session(req,true);await cancel(s.id,{actor:'customer'});res.json({ok:true,appointment:await view(s.id)});}));
  app.post(base+'/reschedule',wrap(async(req,res)=>{
    const s=session(req,true),start=String(req.body?.start||'');
    if(!(await slots(s.id)).some(x=>x.start===start))throw fail(409,'Dieser Termin ist nicht mehr verfügbar.');
    // A calendar adapter must reserve and confirm changes before this can be enabled.
    if(!options.calendar?.reschedule)throw fail(503,'Terminverschiebung wird noch eingerichtet.');
    await options.calendar.reschedule({id:s.id,start,store});
    res.json({ok:true,appointment:await view(s.id)});
  }));
  const admin='/admin/api/kristermin';
  app.get(admin+'/templates',wrap(async(req,res)=>{
    if(!options.requireAdmin(req,res))return;
    res.json({ok:true,...await templates.list(),whatsappReady:options.config?.channels?.whatsapp===true});
  }));
  app.post(admin+'/templates',wrap(async(req,res)=>{
    if(!options.requireAdmin(req,res))return;
    checkOrigin(req);
    res.json({ok:true,...await templates.save(req.body||{}),whatsappReady:options.config?.channels?.whatsapp===true});
  }));
  app.post(admin+'/templates/preview',wrap(async(req,res)=>{
    if(!options.requireAdmin(req,res))return;
    checkOrigin(req);
    res.json({ok:true,preview:await templates.preview(req.body||{})});
  }));
  app.get(admin+'/readiness',wrap(async(req,res)=>{
    if(!options.requireAdmin(req,res))return;
    const result=await options.checkCalendar?.();
    res.json({ok:true,build:'KRISTERMIN-20261130.1',calendar:!!result,email:!!options.sendJob,whatsapp:options.config?.channels?.whatsapp===true,bookingEnabled:options.bookingEnabled===true});
  }));
  app.get('/kristermin-admin',(req,res)=>{if(!options.requireAdmin(req,res))return;res.sendFile(path.join(__dirname,'public','kristermin-admin.html'));});
  app.get(admin,wrap(async(req,res)=>{if(!options.requireAdmin(req,res))return;res.json({ok:true,appointments:await store.list(),notifications:await store.notificationStatus?.(),calendarReady:!!options.calendar,notificationsReady:!!options.sendJob});}));
  app.get(admin+'/appointments/:id/documents/:documentId',wrap(async(req,res)=>{
    if(!options.requireAdmin(req,res))return;
    const a=await store.get(req.params.id),d=(a.documents||[]).find(x=>x.id===req.params.documentId);
    if(!d||!d.storedName||path.basename(d.storedName)!==d.storedName||!/^[a-f0-9-]+\.(pdf|jpg|png|webp)$/.test(d.storedName))throw fail(404,'Unterlage nicht gefunden.');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.download(path.join(root,'documents',a.id,d.storedName),d.name);
  }));
  app.post(admin+'/appointments',wrap(async(req,res)=>{
    if(!options.requireAdmin(req,res))return;
    if(!options.calendar?.create)throw fail(503,'Buchung erst nach geprüfter Kalenderanbindung möglich.');
    const result=await options.calendar.create({input:req.body,store});res.status(201).json({ok:true,...result});
  }));
  app.post(admin+'/appointments/:id/cancel',wrap(async(req,res)=>{if(!options.requireAdmin(req,res))return;await cancel(req.params.id,{actor:'provider',reason:String(req.body?.reason||'').slice(0,1000)});res.json({ok:true});}));
  let running=false;
  async function tick(){
    if(running)return;
    running=true;
    try{
      await options.calendar?.reconcile?.();
      if(!options.sendJob)return;
      for(const job of await store.dueJobs(now())){
        try{
          const current=await store.get(job.appointmentId);
          if(current.revision!==job.revision)continue;
          if(job.kind==='documents'&&(current.noDocuments||current.documents?.length))continue;
          if(['documents','reminder'].includes(job.kind)&&(current.status!=='confirmed'||Date.parse(current.start)<=now()))continue;
          await options.sendJob(job,{store,slots,templates});
          await store.completeJob(job.id,job.leaseToken);
        }catch(e){if(e.status!==409){const fail=e.retryable===false&&store.reviewJob?store.reviewJob:store.failJob;await fail(job.id,e.retryable===false?'Versandausgang unklar – bitte prüfen':'Versand fehlgeschlagen',job.leaseToken).catch(error=>{if(error.status!==409)throw error;});}}
      }
    }finally{running=false;}
  }
  const timer=options.startWorker===true?setInterval(()=>tick().catch(()=>{}),60000):null;timer?.unref();
  return {store,tick,close:()=>{if(timer)clearInterval(timer);sessions.clear();}};
}
module.exports={registerKristermin};
