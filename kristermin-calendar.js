'use strict';
const crypto=require('node:crypto');
const {SERVICES}=require('./kristermin-core');
const error=(message,status=503)=>Object.assign(Error(message),{status});
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function createCalendar({client,provider={},now=Date.now}){
 let store,queue=Promise.resolve();
 const serial=fn=>{const p=queue.catch(()=>{}).then(fn);queue=p;return p;};
 const endFor=(a,start)=>new Date(Date.parse(start)+SERVICES[a.serviceId].duration*60000).toISOString();
 async function busy({from,to,excludeId,metadata}){
   const events=await client.listBusy({from,to,excludeEventId:metadata?.outlookId});
   const reservations=store?(await store.list()).filter(a=>a.id!==excludeId&&a.metadata?.movePending).map(a=>({start:new Date(Date.parse(a.metadata.movePending.start)-SERVICES[a.serviceId].before*60000).toISOString(),end:new Date(Date.parse(a.metadata.movePending.end)+SERVICES[a.serviceId].after*60000).toISOString()})):[];
   return [...events.filter(e=>e.appointmentId!==excludeId),...reservations];
 }
 async function finishCreation(a){
   let event;
   if(a.metadata.syncAttempted){
     event=(await client.listBusy({from:a.start,to:a.end})).find(e=>e.appointmentId===a.id&&e.transactionId===a.id);
     if(!event)throw error('Buchung wird noch geprüft. Bitte nicht erneut mit anderen Angaben buchen.');
   }else{
     await store.updateMetadata(a.id,{syncAttempted:true});
     event=await client.createEvent({appointmentId:a.id,transactionId:a.id,start:a.start,end:a.end,subject:`${a.serviceName} · ${a.customer.name}`,body:`KRISTERMIN ${a.number}\n${a.customer.email||''}\n${a.customer.whatsapp||''}`});
   }
   await store.updateMetadata(a.id,{outlookId:event.id,syncPending:false,syncError:null});
   return {appointment:await store.get(a.id),...await store.credentials(a.id)};
 }
 async function finishMove(a){
   const move=a.metadata.movePending;
   if(!move)return a;
   let event;
   if(a.metadata.outlookId){
     event=await client.getManagedEvent({eventId:a.metadata.outlookId,appointmentId:a.id});
     if(event.start!==move.start||event.end!==move.end)event=await client.updateEvent({eventId:event.id,appointmentId:a.id,start:move.start,end:move.end});
   }else{
     // A rebooking after cancellation gets a new idempotency key.
     event=(await client.listBusy({from:move.start,to:move.end})).find(e=>e.appointmentId===a.id&&e.transactionId===move.transactionId);
     if(!event){
       if(move.attempted)throw error('Ersatztermin wird noch geprüft.');
       await store.updateMetadata(a.id,{movePending:{...move,attempted:true}});
       event=await client.createEvent({appointmentId:a.id,transactionId:move.transactionId,start:move.start,end:move.end,subject:`${a.serviceName} · ${a.customer.name}`});
     }
   }
   await store.updateMetadata(a.id,{outlookId:event.id});
   // Re-check availability before committing the new customer-visible time.
   await store.reschedule(a.id,move.start,{actor:'customer'});
   await store.updateMetadata(a.id,{movePending:null,syncPending:false,syncError:null});
   return store.get(a.id);
 }
 async function finishCancel(a){
   const ids=new Set(a.metadata.outlookId?[a.metadata.outlookId]:[]);
   const ranges=[{from:a.start,to:a.end}];
   if(a.metadata.movePending)ranges.push({from:a.metadata.movePending.start,to:a.metadata.movePending.end});
   if(a.metadata.syncAttempted||a.metadata.movePending)for(const range of ranges)for(const e of await client.listBusy(range))if(e.appointmentId===a.id)ids.add(e.id);
   for(const eventId of ids){try{await client.deleteEvent({eventId,appointmentId:a.id});}catch(e){if(e.status!==404)throw e;}}
   await store.updateMetadata(a.id,{outlookId:null,cancelPending:false,syncPending:false,movePending:null,syncError:null});
 }
 const api={
   bind(value){store=value;},busy,
   create({input,store:value}){store=value;return serial(async()=>{
     if(!/^[a-zA-Z0-9_-]{16,100}$/.test(input.requestId||''))throw error('Buchungskennung fehlt. Bitte Formular neu laden.',400);
     const signature=hash({serviceId:input.serviceId,start:input.start,customer:input.customer});
     let a=(await store.list()).find(x=>x.metadata.requestId===input.requestId);
     if(a&&a.metadata.requestHash!==signature)throw error('Diese Buchungskennung wurde bereits verwendet.',409);
     if(a&&!a.metadata.syncPending)return {appointment:a,...await store.credentials(a.id)};
     if(!a)a=(await store.createAppointment({...input,provider,metadata:{requestId:input.requestId,requestHash:signature,syncPending:true}})).appointment;
     try{return await finishCreation(a);}catch(e){await store.updateMetadata(a.id,{syncError:'Kalenderbuchung benötigt Prüfung'});throw e;}
   });},
   reschedule({id,start,store:value}){store=value;return serial(async()=>{
     let a=await store.get(id);
     if(a.metadata.syncPending&&!a.metadata.movePending)throw error('Die ursprüngliche Buchung wird noch geprüft.');
     if(a.metadata.cancelPending)throw error('Die Stornierung wird noch mit dem Kalender abgeglichen.');
     if(a.metadata.movePending&&a.metadata.movePending.start!==start)throw error('Eine Terminänderung wird bereits geprüft.',409);
     if(!a.metadata.movePending){
       const slots=await store.availableSlots({serviceId:a.serviceId,from:start,to:new Date(Date.parse(start)+60000).toISOString(),excludeId:id,limit:1});
       if(!slots.some(s=>s.start===start))throw error('Dieser Ersatztermin ist nicht mehr frei.',409);
       a=await store.updateMetadata(id,{movePending:{start,end:endFor(a,start),transactionId:crypto.randomUUID()},syncPending:true});
     }
     return finishMove(a);
   });},
   cancel({id,details,store:value}){store=value;return serial(async()=>{
     // Accept the customer's cancellation even when Outlook is unavailable.
     await store.updateMetadata(id,{cancelPending:true,syncPending:false});
     const a=await store.cancel(id,details);
     try{await finishCancel(a);}catch{await store.updateMetadata(id,{syncError:'Storno gespeichert; Kalenderabgleich ausstehend'});}
     return store.get(id);
   });},
   reconcile(){return serial(async()=>{
     for(const a of await store.list())try{
       if(a.metadata.cancelPending)await finishCancel(a);
       else if(a.metadata.movePending)await finishMove(a);
       else if(a.metadata.syncPending)await finishCreation(a);
     }catch{await store.updateMetadata(a.id,{syncError:'Kalenderabgleich benötigt Prüfung'});}
   });}
 };
 return api;
}
module.exports={createCalendar};
