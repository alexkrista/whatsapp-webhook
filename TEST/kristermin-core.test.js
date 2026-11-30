'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createStore,previousMorning}=require('../kristermin-core');
const base=Date.parse('2026-11-30T07:00:00Z');
const weeklyAvailability=Object.fromEntries(['Mon','Tue','Wed','Thu','Fri'].map(d=>[d,[['09:00','18:00']]]));
const config={enabled:true,credentialKey:'test-key-not-for-production',weeklyAvailability,getExternalBusy:async()=>[]};
const input={serviceId:'showroom',start:'2026-12-02T10:00:00Z',customer:{name:'Test Kunde',email:'customer@example.test',whatsapp:'+431234567'},provider:{email:'provider@example.test',whatsapp:'+437654321'}};

test('message snapshots are encrypted, immutable across retries and reject stale leases',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'kristermin-message-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'appointments.json');let clock=base;const store=createStore({file,config,now:()=>clock});
 const created=await store.createAppointment(input);const job=(await store.dueJobs())[0];
 const original={subject:'Privater Betreff',text:'Passwort: '+created.password};
 assert.equal(await store.getMessageSnapshot(job.id),null);
 await assert.rejects(store.saveMessageSnapshot(job.id,original,'wrong'),e=>e.status===409);
 assert.deepEqual(await store.saveMessageSnapshot(job.id,original,job.leaseToken),original);
 assert.deepEqual(await store.saveMessageSnapshot(job.id,{subject:'Geändert',text:'Neuer Text'},job.leaseToken),original);
 const raw=await fs.readFile(file,'utf8');assert.ok(!raw.includes(created.password));assert.ok(!raw.includes(original.subject));
 const restarted=createStore({file,config,now:()=>clock});assert.deepEqual(await restarted.getMessageSnapshot(job.id),original);
 clock+=300001;const retry=(await restarted.dueJobs()).find(j=>j.id===job.id);
 await assert.rejects(restarted.saveMessageSnapshot(job.id,original,job.leaseToken),e=>e.status===409);
 assert.deepEqual(await restarted.saveMessageSnapshot(job.id,{subject:'Neu',text:'Neu'},retry.leaseToken),original);
 await restarted.cancel(created.appointment.id);await assert.rejects(restarted.saveMessageSnapshot(job.id,original,retry.leaseToken),e=>e.status===409);
});

test('external import is idempotent and preserves access, uploads and accepted cancellation',async()=>{
 const store=createStore({config,now:()=>base}),external={...input,externalId:'external-1'};
 const a=await store.syncExternal(external),credentials=await store.credentials(a.id);
 await store.setDocuments(a.id,{document:{id:'doc',name:'Plan.pdf'}});
 const b=await store.syncExternal(external);
 assert.equal(b.id,a.id);assert.equal((await store.list()).length,1);assert.equal(b.documents.length,1);assert.deepEqual(await store.credentials(b.id),credentials);
 assert.equal((await store.dueJobs()).length,0,'no unsolicited bulk welcome on import');
 await store.updateMetadata(a.id,{cancelPending:true});await store.cancel(a.id,{actor:'customer'});
 assert.equal((await store.syncExternal(external)).status,'cancelled');
 await store.syncExternal({...external,cancelled:true});assert.equal((await store.get(a.id)).metadata.cancelPending,false);
});

test('credentials are encrypted at rest, never returned in appointment and survive restart',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'kristermin-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'appointments.json');
  const first=createStore({file,config,now:()=>base});const {appointment,password}=await first.createAppointment(input);
  assert.ok(password.length>=16);assert.equal(appointment.passwordHash,undefined);assert.equal(appointment.credentialEnvelope,undefined);
  assert.ok(!(await fs.readFile(file,'utf8')).includes(password));
  const restarted=createStore({file,config,now:()=>base});assert.equal((await restarted.authenticate(appointment.number,password)).id,appointment.id);assert.equal(await restarted.authenticate(appointment.number,'wrong'),null);assert.equal((await restarted.credentials(appointment.id)).password,password);
});
test('racing reservations are serialized and conflicting reschedule keeps original',async()=>{
  const store=createStore({config,now:()=>base});const results=await Promise.allSettled([store.createAppointment(input),store.createAppointment(input)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const a=results.find(r=>r.status==='fulfilled').value.appointment;
  const b=(await store.createAppointment({...input,start:'2026-12-02T13:00:00Z'})).appointment;
  await assert.rejects(store.reschedule(a.id,b.start),{status:409});assert.equal((await store.get(a.id)).start,a.start);
});
test('buffers and external busy are respected, adapter failure fails closed',async()=>{
  const store=createStore({config,now:()=>base});await store.createAppointment(input);
  await assert.rejects(store.createAppointment({...input,start:'2026-12-02T11:15:00Z'}),{status:409});
  await store.createAppointment({...input,start:'2026-12-02T11:30:00Z'});
  await assert.rejects(createStore({config:{...config,getExternalBusy:async()=>[{start:input.start,end:'2026-12-02T11:00:00Z'}]},now:()=>base}).createAppointment(input),{status:409});
  await assert.rejects(createStore({config:{...config,getExternalBusy:async()=>{throw new Error('calendar offline');}},now:()=>base}).createAppointment(input),/calendar offline/);
  await assert.rejects(createStore({config:{...config,enabled:false},now:()=>base}).createAppointment(input),{status:503});
});
test('availability exceptions close holidays and buffers stay within work hours',async()=>{
  const store=createStore({config:{...config,exceptions:{'2026-12-02':[]}},now:()=>base});await assert.rejects(store.createAppointment(input),{status:409});
  const open=createStore({config,now:()=>base});await assert.rejects(open.createAppointment({...input,start:'2026-12-02T08:00:00Z'}),{status:409});
});
test('reminders claim once per channel; cancellation is unrestricted and supersedes them',async()=>{
  let clock=base;const store=createStore({config,now:()=>clock});const {appointment:a}=await store.createAppointment(input);
  for(const j of await store.dueJobs()) await store.completeJob(j.id,j.leaseToken);
  clock=Date.parse('2026-12-01T08:00:00Z');const docs=await store.dueJobs();assert.equal(docs.length,1);assert.equal(docs[0].kind,'documents');await store.completeJob(docs[0].id,docs[0].leaseToken);
  clock=Date.parse('2026-12-02T08:00:00Z');const reminders=await store.dueJobs();assert.equal(reminders.length,4);assert.equal((await store.dueJobs()).length,0);
  clock=Date.parse('2026-12-02T09:59:59Z');await store.cancel(a.id,{actor:'customer'});const cancellation=await store.dueJobs();assert.equal(cancellation.length,4);assert.ok(cancellation.every(j=>j.kind==='cancelled'));assert.equal((await store.get(a.id)).status,'cancelled');
  await assert.rejects(store.completeJob(reminders[0].id,reminders[0].leaseToken),{status:409});
});
test('documents reminder is suppressed by upload or explicit no-documents',async()=>{
  for(const value of [{noDocuments:true},{document:{id:'example.pdf'}}]) {let clock=base;const store=createStore({config,now:()=>clock});const {appointment:a}=await store.createAppointment(input);await store.setDocuments(a.id,value);clock=Date.parse('2026-12-01T08:00:00Z');assert.ok((await store.dueJobs()).every(j=>j.kind!=='documents'));}
});
test('expired leases recover after restart and stale acknowledgement is refused',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'kristermin-jobs-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'state.json');let clock=base;
  const store=createStore({file,config,now:()=>clock});await store.createAppointment(input);const old=await store.dueJobs();
  clock+=300001;const recovered=await createStore({file,config,now:()=>clock}).dueJobs();assert.equal(recovered.length,old.length);assert.notEqual(recovered[0].leaseToken,old[0].leaseToken);await assert.rejects(store.completeJob(old[0].id,old[0].leaseToken),{status:409});
});
test('previous-day 09:00 respects Vienna DST changes',()=>{
  assert.equal(new Date(previousMorning('2026-03-30T10:00:00Z','Europe/Vienna')).toISOString(),'2026-03-29T07:00:00.000Z');
  assert.equal(new Date(previousMorning('2026-10-26T10:00:00Z','Europe/Vienna')).toISOString(),'2026-10-25T08:00:00.000Z');
});
test('slot search loads external calendar once and reschedule supplies exclusion metadata',async()=>{
  const calls=[];const store=createStore({config:{...config,getExternalBusy:async query=>{calls.push(query);return [];}},now:()=>base});
  const slots=await store.availableSlots({serviceId:'showroom',from:'2026-12-01T00:00:00Z',to:'2026-12-03T00:00:00Z'});assert.ok(slots.length);assert.equal(calls.length,1);
  const {appointment:a}=await store.createAppointment({...input,metadata:{outlookEventId:'event-1'}});
  await store.reschedule(a.id,'2026-12-02T13:00:00Z');assert.equal(calls.at(-1).excludeId,a.id);assert.equal(calls.at(-1).metadata.outlookEventId,'event-1');
});
test('cancelled appointment can be rebooked without losing cancellation history',async()=>{
  let clock=base;const store=createStore({config,now:()=>clock});const {appointment:a}=await store.createAppointment(input);
  clock=Date.parse(input.start)+1000;await store.cancel(a.id,{actor:'provider',reason:'Entschuldigung'});await store.setDocuments(a.id,{noDocuments:true});
  const b=await store.reschedule(a.id,'2026-12-03T10:00:00Z');assert.equal(b.status,'confirmed');assert.equal(b.history[0].action,'cancelled');assert.equal(b.history[1].action,'rebooked');assert.equal(b.serviceName,'Fachberatung im Schauraum');
});
test('six-month horizon and configured required fields are enforced',async()=>{
  const store=createStore({config,now:()=>base});await assert.rejects(store.createAppointment({...input,start:'2027-06-02T10:00:00Z'}),{status:409});
  await assert.rejects(store.createAppointment({...input,customer:{name:'Test',whatsapp:'+4312345'}}),/Pflichtfelder/);
});
test('first and last names form display name without weakening required fields',async()=>{
  const store=createStore({config:{...config,requiredFields:['firstName','lastName','email']},now:()=>base});
  const customer={firstName:' Erika ',lastName:' Muster ',email:'erika@example.test'};
  const {appointment:a}=await store.createAppointment({...input,customer});assert.equal(a.customer.name,'Erika Muster');assert.equal(customer.name,undefined);
  await assert.rejects(store.createAppointment({...input,customer:{firstName:'Erika',email:'erika@example.test'}}),/Pflichtfelder/);
});
test('disabled WhatsApp skips booking, reminder and cancellation jobs while email continues',async()=>{
  let clock=base;const store=createStore({config:{...config,channels:{whatsapp:false}},now:()=>clock});const {appointment:a}=await store.createAppointment(input);
  let jobs=await store.dueJobs();assert.equal(jobs.length,1);assert.equal(jobs[0].channel,'email');await store.completeJob(jobs[0].id,jobs[0].leaseToken);
  clock=Date.parse('2026-12-01T08:00:00Z');jobs=await store.dueJobs();assert.equal(jobs.length,1);assert.equal(jobs[0].kind,'documents');await store.completeJob(jobs[0].id,jobs[0].leaseToken);
  clock=Date.parse('2026-12-02T08:00:00Z');jobs=await store.dueJobs();assert.equal(jobs.length,2);assert.ok(jobs.every(j=>j.channel==='email'&&j.kind==='reminder'));for(const j of jobs)await store.completeJob(j.id,j.leaseToken);
  await store.cancel(a.id);jobs=await store.dueJobs();assert.equal(jobs.length,2);assert.ok(jobs.every(j=>j.channel==='email'&&j.kind==='cancelled'));
});
test('channel disabled after restart also suppresses persisted pending jobs',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'kristermin-channels-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'state.json');await createStore({file,config,now:()=>base}).createAppointment(input);
  const restarted=createStore({file,config:{...config,channels:{whatsapp:false}},now:()=>base});const jobs=await restarted.dueJobs();assert.equal(jobs.length,1);assert.equal(jobs[0].channel,'email');
});
