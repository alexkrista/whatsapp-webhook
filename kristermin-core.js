'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeVehicleJsonAtomic } = require('./vehicle-json-atomic');
const MINUTE = 60000;
const SERVICES = Object.freeze({
  showroom: { name: 'Fachberatung im Schauraum', duration: 60, before: 15, after: 15 },
  zoom: { name: 'Fachberatung per Zoom', duration: 60, before: 45, after: 30 }
});
const queues = new Map();
function error(message, status = 400) { return Object.assign(new Error(message), { status }); }
function instant(value) { const n = new Date(value).getTime(); if (!Number.isFinite(n)) throw error('Ungültiger Zeitpunkt'); return n; }
function parts(value, timeZone = 'Europe/Vienna') {
  return Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',weekday:'short' }).formatToParts(new Date(value)).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
}
function dayKey(p) { return `${p.year}-${p.month}-${p.day}`; }
function localTime(date, hour, minute, timeZone) {
  let guess = Date.parse(`${date}T${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}:00Z`);
  for(let i=0;i<3;i++) { const p=parts(guess,timeZone); const actual=Date.parse(`${dayKey(p)}T${p.hour}:${p.minute}:00Z`); const wanted=Date.parse(`${date}T${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}:00Z`); guess += wanted-actual; }
  return guess;
}
function previousMorning(start, timeZone) {
  const p=parts(start,timeZone); const d=new Date(`${dayKey(p)}T12:00:00Z`); d.setUTCDate(d.getUTCDate()-1);
  return localTime(d.toISOString().slice(0,10),9,0,timeZone);
}
function publicAppointment(a) { if(!a) return null; const { passwordHash, passwordSalt, credentialEnvelope, ...out }=a; return structuredClone(out); }
function hash(password,salt) { return crypto.scryptSync(password,salt,32).toString('hex'); }
function overlap(a,b) { return a.start < b.end && b.start < a.end; }
function createStore({ file, config = {}, now = () => Date.now() } = {}) {
  const zone=config.timeZone || 'Europe/Vienna';
  const services=config.services || SERVICES;
  const key=file ? path.resolve(file) : crypto.randomUUID();
  let memory={ version:1, appointments:[], jobs:[] };
  function credentialKey() { if(!config.credentialKey) throw error('Terminzugang ist noch nicht konfiguriert',503); return crypto.createHash('sha256').update(config.credentialKey).digest(); }
  function seal(password) { const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',credentialKey(),iv); const ciphertext=Buffer.concat([cipher.update(password,'utf8'),cipher.final()]); return {iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),ciphertext:ciphertext.toString('hex')}; }
  function unseal(e) { const decipher=crypto.createDecipheriv('aes-256-gcm',credentialKey(),Buffer.from(e.iv,'hex'));decipher.setAuthTag(Buffer.from(e.tag,'hex'));return Buffer.concat([decipher.update(Buffer.from(e.ciphertext,'hex')),decipher.final()]).toString('utf8'); }
  async function read() {
    if(!file) return structuredClone(memory);
    try { const s=JSON.parse(await fs.readFile(file,'utf8')); if(s.version!==1 || !Array.isArray(s.appointments)||!Array.isArray(s.jobs)) throw error('Ungültiger Terminspeicher',500); return s; }
    catch(e) { if(e.code==='ENOENT') return {version:1,appointments:[],jobs:[]}; throw e; }
  }
  function transact(fn) {
    const job=(queues.get(key)||Promise.resolve()).catch(()=>{}).then(async()=>{
      const state=await read(); const result=await fn(state);
      if(file) { await fs.mkdir(path.dirname(file),{recursive:true}); await writeVehicleJsonAtomic(file,state); } else memory=state;
      return result;
    });
    queues.set(key,job); void job.finally(()=>{if(queues.get(key)===job) queues.delete(key);}).catch(()=>{}); return job;
  }
  function service(id) { if(!services[id]) throw error('Unbekannte Beratungsart'); return services[id]; }
  function busy(a) { const s=service(a.serviceId); return {start:instant(a.start)-s.before*MINUTE,end:instant(a.start)+(s.duration+s.after)*MINUTE}; }
  function allowed(start,s) {
    // An explicit availability configuration is required before taking bookings.
    const p=parts(start,zone), date=dayKey(p);
    const windows=Object.hasOwn(config.exceptions||{},date) ? config.exceptions[date] : (config.weeklyAvailability||{})[p.weekday];
    if(!Array.isArray(windows)) return false;
    return windows.some(([from,to])=>{
      const [fh,fm]=from.split(':').map(Number), [th,tm]=to.split(':').map(Number);
      return start-s.before*MINUTE>=localTime(date,fh,fm,zone) && start+(s.duration+s.after)*MINUTE<=localTime(date,th,tm,zone);
    });
  }
  async function check(state,serviceId,start,excludeId,externalSnapshot) {
    if(config.enabled!==true || typeof config.getExternalBusy!=='function') throw error('Terminbuchung ist noch nicht freigeschaltet',503);
    const s=service(serviceId); const n=instant(start);
    const horizon=new Date(now());horizon.setUTCMonth(horizon.getUTCMonth()+6);
    if(n<=now() || n>horizon.getTime() || !allowed(n,s)) throw error('Termin liegt außerhalb der verfügbaren Zeiten',409);
    const proposed={start:n-s.before*MINUTE,end:n+(s.duration+s.after)*MINUTE};
    const existing=state.appointments.filter(a=>a.status==='confirmed'&&a.id!==excludeId).map(busy);
    // The adapter must fail closed if its calendar cannot be read.
    const excluded=excludeId ? state.appointments.find(a=>a.id===excludeId) : null;
    const external=externalSnapshot || await config.getExternalBusy({from:new Date(proposed.start).toISOString(),to:new Date(proposed.end).toISOString(),excludeId,metadata:excluded?.metadata});
    if(!Array.isArray(external)) throw error('Kalenderverfügbarkeit konnte nicht geprüft werden',503);
    if(existing.concat(external.map(x=>({start:instant(x.start),end:instant(x.end)}))).some(x=>overlap(proposed,x))) throw error('Termin ist bereits belegt',409);
  }
  function find(state,id) { const a=state.appointments.find(x=>x.id===id); if(!a) throw error('Termin nicht gefunden',404); return a; }
  function enqueue(state,a,kind,dueAt,recipient,channel,contact,extra={}) {
    if(!contact || config.channels?.[channel]===false) return;
    const id=`${a.id}:${a.revision}:${kind}:${recipient}:${channel}`;
    if(!state.jobs.some(j=>j.id===id)) state.jobs.push({id,appointmentId:a.id,revision:a.revision,kind,dueAt:new Date(dueAt).toISOString(),recipient,channel,contact,status:'pending',attempts:0,...extra});
  }
  function both(state,a,kind,dueAt,recipient,contact,extra) { for(const channel of ['email','whatsapp']) enqueue(state,a,kind,dueAt,recipient,channel,contact?.[channel],extra); }
  function schedule(state,a) {
    const start=instant(a.start), reminder=start-120*MINUTE;
    if(reminder>=now()) { both(state,a,'reminder',reminder,'customer',a.customer); both(state,a,'reminder',reminder,'provider',a.provider); }
    const morning=previousMorning(start,zone);
    if(morning>=now()) enqueue(state,a,'documents',morning,'customer','email',a.customer.email);
  }
  function invalidate(state,a) { for(const j of state.jobs) if(j.appointmentId===a.id&&j.status!=='sent') j.status='superseded'; }
  return {
    // Only the authoritative calendar bridge calls this. Never exposed directly
    // to customers: importing an existing booking must not create another one.
    async syncExternal(input,{notifyAccess=false}={}) {
      if(!input?.externalId||!input?.start||!input?.serviceId)throw error('Unvollständiger Kalendertermin');
      service(input.serviceId);instant(input.start);
      return transact(state=>{
        let a=state.appointments.find(x=>x.metadata?.eterminId===String(input.externalId));
        const start=new Date(input.start).toISOString(),end=new Date(instant(input.start)+service(input.serviceId).duration*MINUTE).toISOString();
        const customer={...input.customer};
        customer.name=customer.name||[customer.firstName,customer.lastName].filter(Boolean).join(' ');
        if(!a){
          const password=crypto.randomBytes(12).toString('base64url'),salt=crypto.randomBytes(16).toString('hex');
          a={id:crypto.randomUUID(),number:`KT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,serviceId:input.serviceId,serviceName:service(input.serviceId).name,start,end,customer,provider:input.provider||{},metadata:{eterminId:String(input.externalId),...input.metadata},status:input.cancelled?'cancelled':'confirmed',revision:1,documents:[],noDocuments:false,passwordSalt:salt,passwordHash:hash(password,salt),credentialEnvelope:seal(password),createdAt:new Date(now()).toISOString(),history:[{action:'imported',at:new Date(now()).toISOString()}]};
          state.appointments.push(a);
          if(a.status==='confirmed'){schedule(state,a);if(notifyAccess)both(state,a,'booked',now(),'customer',a.customer);}
        }else{
          // An accepted cancellation must not be undone while its upstream write retries.
          if(a.metadata.cancelPending&&!input.cancelled)return publicAppointment(a);
          const changed=a.start!==start||a.serviceId!==input.serviceId||JSON.stringify(a.customer)!==JSON.stringify(customer)||a.status!==(input.cancelled?'cancelled':'confirmed');
          a.metadata={...a.metadata,...input.metadata};
          if(input.cancelled)a.metadata.cancelPending=false;
          if(changed){invalidate(state,a);a.revision++;Object.assign(a,{start,end,customer,serviceId:input.serviceId,serviceName:service(input.serviceId).name,status:input.cancelled?'cancelled':'confirmed'});a.history.push({action:'calendar_sync',at:new Date(now()).toISOString()});if(a.status==='confirmed')schedule(state,a);}
        }
        return publicAppointment(a);
      });
    },
    async updateMetadata(id,patch) {return transact(state=>{const a=find(state,id);a.metadata={...a.metadata,...patch};return publicAppointment(a);});},
    async createAppointment({serviceId,start,customer,provider={},metadata={}}) {
      customer={...customer};
      if(typeof customer.name!=='string'||!customer.name.trim()) customer.name=[customer.firstName,customer.lastName].filter(v=>typeof v==='string'&&v.trim()).map(v=>v.trim()).join(' ');
      const requiredFields=config.requiredFields || ['name','email'];
      if(requiredFields.some(field=>typeof customer?.[field]!=='string'||!customer[field].trim())) throw error('Bitte alle Pflichtfelder ausfüllen');
      if(!customer?.name?.trim() || (!customer.email&&!customer.whatsapp)) throw error('Name und mindestens eine Kontaktmöglichkeit erforderlich');
      if(customer.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) throw error('Ungültige E-Mail-Adresse');
      return transact(async state=>{
        await check(state,serviceId,start);
        const password=crypto.randomBytes(12).toString('base64url'), salt=crypto.randomBytes(16).toString('hex');
        const a={id:crypto.randomUUID(),number:`KT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,serviceId,start:new Date(start).toISOString(),end:new Date(instant(start)+service(serviceId).duration*MINUTE).toISOString(),customer:structuredClone(customer),provider:structuredClone(provider),metadata:structuredClone(metadata),status:'confirmed',revision:1,documents:[],noDocuments:false,passwordSalt:salt,passwordHash:hash(password,salt),createdAt:new Date(now()).toISOString(),history:[]};
        a.serviceName=service(serviceId).name;
        a.credentialEnvelope=seal(password);
        state.appointments.push(a); schedule(state,a); both(state,a,'booked',now(),'customer',a.customer);
        return {appointment:publicAppointment(a),password};
      });
    },
    async authenticate(number,password) {
      if(typeof password!=='string'||password.length>256||typeof number!=='string') return null;
      const state=await read(), a=state.appointments.find(x=>x.number===number.trim().toUpperCase());
      const candidate=hash(password,a?.passwordSalt||'nonexistent-appointment');
      return a && crypto.timingSafeEqual(Buffer.from(candidate,'hex'),Buffer.from(a.passwordHash,'hex')) ? publicAppointment(a) : null;
    },
    async get(id) { return publicAppointment(find(await read(),id)); },
    async credentials(id) { const a=find(await read(),id); return {number:a.number,password:unseal(a.credentialEnvelope)}; },
    async getMessageSnapshot(id) {
      const j=(await read()).jobs.find(x=>x.id===id);
      if(!j)throw error('Nachricht nicht gefunden',404);
      return j.messageEnvelope?JSON.parse(unseal(j.messageEnvelope)):null;
    },
    async saveMessageSnapshot(id,message,leaseToken) {
      return transact(state=>{
        const j=state.jobs.find(x=>x.id===id);
        if(!j||j.status!=='processing'||j.leaseToken!==leaseToken||find(state,j.appointmentId).revision!==j.revision)throw error('Nachrichtenauftrag nicht mehr gültig',409);
        if(!j.messageEnvelope){
          if(typeof message?.subject!=='string'||typeof message?.text!=='string'||message.subject.length>300||message.text.length>20000)throw error('Ungültiger Nachrichtentext',400);
          j.messageEnvelope=seal(JSON.stringify({subject:message.subject,text:message.text}));
        }
        return JSON.parse(unseal(j.messageEnvelope));
      });
    },
    async list() { return (await read()).appointments.map(publicAppointment); },
    async notificationStatus() { return (await read()).jobs.map(({id,appointmentId,kind,channel,status,lastError,attempts,dueAt})=>({id,appointmentId,kind,channel,status,lastError,attempts,dueAt})); },
    async availableSlots({serviceId,from,to,excludeId,limit=12}) {
      const s=service(serviceId), state=await read(), first=instant(from), last=instant(to);
      if(last<=first||last-first>32*86400000) throw error('Zeitraum muss zwischen 0 und 32 Tagen liegen');
      if(config.enabled!==true || typeof config.getExternalBusy!=='function') throw error('Terminbuchung ist noch nicht freigeschaltet',503);
      const excluded=excludeId ? state.appointments.find(a=>a.id===excludeId) : null;
      const external=await config.getExternalBusy({from:new Date(first-s.before*MINUTE).toISOString(),to:new Date(last+(s.duration+s.after)*MINUTE).toISOString(),excludeId,metadata:excluded?.metadata});
      if(!Array.isArray(external)) throw error('Kalenderverfügbarkeit konnte nicht geprüft werden',503);
      const result=[];
      for(let n=Math.ceil(first/(15*MINUTE))*15*MINUTE;n<last&&result.length<Math.min(limit,100);n+=15*MINUTE) {
        if(!allowed(n,s)||n<=now()) continue;
        try { await check(state,serviceId,n,excludeId,external); result.push({start:new Date(n).toISOString(),end:new Date(n+s.duration*MINUTE).toISOString()}); } catch(e) { if(e.status!==409) throw e; }
      }
      return result;
    },
    async reschedule(id,start,{actor='customer'}={}) {
      return transact(async state=>{const a=find(state,id); await check(state,a.serviceId,start,id); const oldStart=a.start, action=a.status==='cancelled'?'rebooked':'rescheduled'; invalidate(state,a); a.revision++; a.status='confirmed'; a.start=new Date(start).toISOString(); a.end=new Date(instant(start)+service(a.serviceId).duration*MINUTE).toISOString(); a.history.push({action,actor,at:new Date(now()).toISOString(),oldStart}); schedule(state,a); both(state,a,'rescheduled',now(),'customer',a.customer); both(state,a,'rescheduled',now(),'provider',a.provider); return publicAppointment(a);});
    },
    async cancel(id,{actor='customer',reason=''}={}) {
      return transact(state=>{const a=find(state,id); if(a.status==='cancelled') return publicAppointment(a); invalidate(state,a); a.revision++; a.status='cancelled'; a.history.push({action:'cancelled',actor,reason:String(reason).slice(0,2000),at:new Date(now()).toISOString()}); both(state,a,'cancelled',now(),'customer',a.customer,{actor,reason:String(reason).slice(0,2000)}); both(state,a,'cancelled',now(),'provider',a.provider,{actor}); return publicAppointment(a);});
    },
    async setDocuments(id,{noDocuments,document}={}) {
      return transact(state=>{const a=find(state,id); if(typeof noDocuments==='boolean') a.noDocuments=noDocuments; if(document) {a.documents.push(structuredClone(document));a.noDocuments=false;} return publicAppointment(a);});
    },
    async dueJobs(at=now()) {
      return transact(state=>state.jobs.filter(j=>{
        if(!['pending','processing'].includes(j.status)||instant(j.dueAt)>instant(at)||(j.status==='processing'&&instant(j.leaseUntil)>instant(at))) return false;
        if(config.channels?.[j.channel]===false){j.status='superseded';return false;}
        const a=find(state,j.appointmentId);
        if(a.metadata?.syncPending)return false;
        if(j.revision!==a.revision || (['reminder','documents'].includes(j.kind)&&(a.status!=='confirmed'||instant(a.start)<=instant(at))) || (j.kind==='documents'&&(a.documents.length||a.noDocuments))) {j.status='superseded';return false;}
        j.status='processing';j.leaseUntil=new Date(instant(at)+300000).toISOString();j.leaseToken=crypto.randomUUID();return true;
      }).map(j=>({...structuredClone(j),appointment:publicAppointment(find(state,j.appointmentId))})));
    },
    async completeJob(id,leaseToken) {return transact(state=>{const j=state.jobs.find(x=>x.id===id);if(!j)throw error('Nachricht nicht gefunden',404);if(j.status!=='processing'||j.leaseToken!==leaseToken)throw error('Nachrichtenauftrag nicht mehr gültig',409);j.status='sent';j.sentAt=new Date(now()).toISOString();});},
    async reviewJob(id,message,leaseToken) {return transact(state=>{const j=state.jobs.find(x=>x.id===id);if(!j||j.status!=='processing'||j.leaseToken!==leaseToken)throw error('Nachrichtenauftrag nicht mehr gültig',409);j.status='needs_review';j.lastError=String(message).slice(0,500);});},
    async failJob(id,message,leaseToken) {return transact(state=>{const j=state.jobs.find(x=>x.id===id);if(!j)throw error('Nachricht nicht gefunden',404);if(j.status!=='processing'||j.leaseToken!==leaseToken)throw error('Nachrichtenauftrag nicht mehr gültig',409);j.status='pending';j.attempts++;j.lastError=String(message).slice(0,500);j.dueAt=new Date(now()+Math.min(3600000,60000*2**Math.min(j.attempts,6))).toISOString();});}
  };
}
module.exports={ createStore, SERVICES, previousMorning, publicAppointment };
