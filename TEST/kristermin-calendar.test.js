'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createCalendar}=require('../kristermin-calendar');
const {createStore}=require('../kristermin-core');
const {bookingConfig}=require('../kristermin-config');
const now=()=>Date.parse('2026-11-30T08:00:00.000Z');
const input={requestId:'request-111111111111',serviceId:'showroom',start:'2026-12-01T10:00:00.000Z',customer:{salutation:'Frau',firstName:'Test',lastName:'Kundin',street:'Testweg 1',postalCode:'6800',city:'Feldkirch',email:'test@example.test',whatsapp:'+436601234567',topic:'Kalk'}};
const replacement='2026-12-02T10:00:00.000Z';
const fail=()=>Object.assign(Error('remote unavailable'),{status:503});

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kristermin-calendar-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const remote=new Map(),calls={create:0,update:0,delete:0},faults={};
  const client={
    listBusy:async({from,to,excludeEventId})=>[...remote.values()].filter(e=>e.id!==excludeEventId&&Date.parse(e.start)<Date.parse(to)&&Date.parse(e.end)>Date.parse(from)).map(x=>({...x})),
    createEvent:async event=>{calls.create++;const result={...event,id:'graph-'+calls.create};remote.set(result.id,result);if(faults.createAfter)throw fail();return {...result};},
    getManagedEvent:async({eventId})=>{if(!remote.has(eventId))throw Object.assign(Error('gone'),{status:404});return {...remote.get(eventId)};},
    updateEvent:async({eventId,...patch})=>{calls.update++;if(faults.updateBefore)throw fail();Object.assign(remote.get(eventId),patch);if(faults.updateAfter)throw fail();return {...remote.get(eventId)};},
    deleteEvent:async({eventId})=>{calls.delete++;if(faults.deleteBefore)throw fail();if(!remote.has(eventId))throw Object.assign(Error('gone'),{status:404});remote.delete(eventId);if(faults.deleteAfter)throw fail();}
  };
  function connect(){const calendar=createCalendar({client,now});const store=createStore({file:path.join(dir,'appointments.json'),now,config:{...bookingConfig,credentialKey:'test-only-key',enabled:true,getExternalBusy:calendar.busy}});calendar.bind(store);return {calendar,store};}
  return {...connect(),connect,client,remote,calls,faults};
}

test('create and identical retry create one calendar event and return stable credentials',async t=>{
  const f=fixture(t),a=await f.calendar.create({input,store:f.store}),b=await f.calendar.create({input,store:f.store});
  assert.equal(f.calls.create,1);assert.equal((await f.store.list()).length,1);
  assert.equal(a.appointment.id,b.appointment.id);assert.equal(a.number,b.number);assert.equal(a.password,b.password);
  assert.equal(b.appointment.metadata.syncPending,false);assert.equal(b.appointment.metadata.outlookId,'graph-1');
  await assert.rejects(f.calendar.create({input:{...input,customer:{...input.customer,firstName:'Other'}},store:f.store}),{status:409});
  assert.equal(f.calls.create,1);
});

test('ambiguous remote creation reconciles after restart without recreating an accepted event',async t=>{
  const f=fixture(t);f.faults.createAfter=true;
  await assert.rejects(f.calendar.create({input,store:f.store}),{status:503});
  const pending=(await f.store.list())[0];assert.equal(pending.metadata.syncAttempted,true);assert.equal(pending.metadata.syncPending,true);
  assert.deepEqual(await f.store.dueJobs(now()),[],'No confirmation is sent before calendar acknowledgement');
  const restarted=f.connect();await restarted.calendar.reconcile();
  assert.equal(f.calls.create,1);const synced=await restarted.store.get(pending.id);assert.equal(synced.metadata.syncPending,false);assert.equal(synced.metadata.outlookId,'graph-1');
  const response=await restarted.calendar.create({input,store:restarted.store});assert.equal(response.appointment.id,pending.id);assert.ok(response.password);
});

test('cancellation is saved during remote outage and pending deletion survives restart for reconciliation',async t=>{
  const f=fixture(t),created=await f.calendar.create({input,store:f.store});f.faults.deleteBefore=true;
  const cancelled=await f.calendar.cancel({id:created.appointment.id,details:{actor:'customer'},store:f.store});
  assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.metadata.cancelPending,true);assert.equal(f.remote.size,1);
  f.faults.deleteBefore=false;const restarted=f.connect();await restarted.calendar.reconcile();
  const final=await restarted.store.get(cancelled.id);assert.equal(final.status,'cancelled');assert.equal(final.metadata.cancelPending,false);assert.equal(final.metadata.outlookId,null);assert.equal(f.remote.size,0);
});

test('lost deletion acknowledgement reconciles a 404 without undoing cancellation',async t=>{
  const f=fixture(t),created=await f.calendar.create({input,store:f.store});f.faults.deleteAfter=true;
  await f.calendar.cancel({id:created.appointment.id,details:{actor:'customer'},store:f.store});assert.equal(f.remote.size,0);
  f.faults.deleteAfter=false;await f.calendar.reconcile();
  const a=await f.store.get(created.appointment.id);assert.equal(a.status,'cancelled');assert.equal(a.metadata.cancelPending,false);
});

test('reschedule retains original visible time until Graph confirms and commits after retry',async t=>{
  const f=fixture(t),created=await f.calendar.create({input,store:f.store});f.faults.updateBefore=true;
  await assert.rejects(f.calendar.reschedule({id:created.appointment.id,start:replacement,store:f.store}),{status:503});
  const pending=await f.store.get(created.appointment.id);assert.equal(pending.start,input.start);assert.equal(pending.metadata.movePending.start,replacement);assert.equal(pending.metadata.syncPending,true);
  f.faults.updateBefore=false;await f.calendar.reconcile();
  const moved=await f.store.get(created.appointment.id);assert.equal(moved.start,replacement);assert.equal(moved.metadata.movePending,null);assert.equal(moved.metadata.syncPending,false);
});

test('lost update acknowledgement reconciles the existing remote time without sending another update',async t=>{
  const f=fixture(t),created=await f.calendar.create({input,store:f.store});f.faults.updateAfter=true;
  await assert.rejects(f.calendar.reschedule({id:created.appointment.id,start:replacement,store:f.store}),{status:503});
  assert.equal((await f.store.get(created.appointment.id)).start,input.start);
  await f.calendar.reconcile();assert.equal((await f.store.get(created.appointment.id)).start,replacement);assert.equal(f.calls.update,1);
});

test('pending replacement reserves its buffered slot for others and blocks changing the pending target',async t=>{
  const f=fixture(t),created=await f.calendar.create({input,store:f.store});f.faults.updateBefore=true;
  await assert.rejects(f.calendar.reschedule({id:created.appointment.id,start:replacement,store:f.store}),{status:503});
  const slots=await f.store.availableSlots({serviceId:'showroom',from:'2026-12-02T09:30:00.000Z',to:'2026-12-02T12:00:00.000Z',limit:20});
  assert.equal(slots.some(slot=>slot.start===replacement),false);assert.equal(slots.some(slot=>slot.start==='2026-12-02T11:00:00.000Z'),false);
  await assert.rejects(f.calendar.reschedule({id:created.appointment.id,start:'2026-12-03T10:00:00.000Z',store:f.store}),{status:409});
  await assert.rejects(f.calendar.create({input:{...input,requestId:'request-222222222222',start:replacement},store:f.store}),{status:409});
});

test('a cancelled appointment can reserve a new event only after its old calendar deletion completes',async t=>{
  const f=fixture(t),created=await f.calendar.create({input,store:f.store});f.faults.deleteBefore=true;
  await f.calendar.cancel({id:created.appointment.id,details:{actor:'provider'},store:f.store});
  await assert.rejects(f.calendar.reschedule({id:created.appointment.id,start:replacement,store:f.store}),{status:503});
  f.faults.deleteBefore=false;await f.calendar.reconcile();
  const moved=await f.calendar.reschedule({id:created.appointment.id,start:replacement,store:f.store});
  assert.equal(moved.start,replacement);assert.equal(moved.status,'confirmed');assert.equal(f.remote.size,1);assert.equal(f.calls.create,2);
});

test('an unresolved initial booking cannot create a second remote event through rescheduling',async t=>{
  const f=fixture(t);f.faults.createAfter=true;
  await assert.rejects(f.calendar.create({input,store:f.store}),{status:503});
  const pending=(await f.store.list())[0];f.faults.createAfter=false;
  await assert.rejects(f.calendar.reschedule({id:pending.id,start:replacement,store:f.store}),{status:503});
  assert.equal(f.remote.size,1);assert.equal(f.calls.create,1);assert.equal((await f.store.get(pending.id)).start,input.start);
});
