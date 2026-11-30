'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const crypto=require('node:crypto');
const {createEterminClient,normalizeAppointment}=require('../kristermin-etermin-client');
function harness(result=[],opts={}){const calls=[];const client=createEterminClient({publicKey:'public-test',privateKey:'private-test',fetchImpl:async(url,init)=>{calls.push({url:new URL(url),init});return {ok:true,status:200,text:async()=>JSON.stringify(result)};},...opts});return {client,calls};}
test('official HMAC salt signature and query parameters; never follow redirects',async()=>{
  const {client,calls}=harness();await client.listAppointments({start:'2026-11-30',end:'2026-12-30',calendarId:217240});await client.getAppointment('external-1');
  const {url,init}=calls[0];assert.equal(url.origin,'https://www.etermin.net');assert.equal(url.pathname,'/api/appointment');assert.equal(url.searchParams.get('calendarid'),'217240');assert.equal(init.redirect,'error');assert.equal(init.headers.publickey,'public-test');assert.equal(init.headers.signature,crypto.createHmac('sha256','private-test').update(init.headers.salt).digest('base64'));assert.notEqual(init.headers.salt,calls[1].init.headers.salt);assert.equal(calls[1].url.searchParams.get('id'),'external-1');assert.ok(!url.href.includes('private-test'));
});
test('availability uses documented serviceid and raw timezone-less response',async()=>{
  const rows=[{start:'2026-12-02T10:00:00',end:'2026-12-02T11:00:00',calendarid:217240}];const {client,calls}=harness(rows);assert.deepEqual(await client.listSlots({date:'2026-12-02',serviceId:'229572',calendarId:217240}),rows);assert.equal(calls[0].url.pathname,'/api/timeslots');assert.equal(calls[0].url.searchParams.get('rangesearch'),'0');assert.equal(calls[0].url.searchParams.get('serviceid'),'229572');
});
test('calendar and service discovery use official resources and preserve authoritative IDs',async()=>{
  const calendars=harness([{CalendarID:217240,CalendarName:'Alexander Krista'}]);assert.equal((await calendars.client.listCalendars())[0].CalendarID,217240);assert.equal(calendars.calls[0].url.pathname,'/api/calendar');
  const services=harness([{ServiceID:229572,Service:'Fachberatung im Schauraum',TimeSlotMinutes:60}]);assert.equal((await services.client.listServices())[0].ServiceID,229572);assert.equal(services.calls[0].url.pathname,'/api/service');assert.equal(services.calls[0].url.searchParams.get('languageid'),'DE');
});
test('writes default disabled and cannot remove broad date ranges',async()=>{
  const {client,calls}=harness();await assert.rejects(client.deleteAppointment('external-1'),{code:'ETERMIN_READ_ONLY'});await assert.rejects(client.deleteAppointment(''),{code:'ETERMIN_INPUT'});assert.equal(calls.length,0);
});
test('create checks existence, syncs external calendars and disables duplicate vendor messages',async()=>{
  const {client,calls}=harness({Status:200,ID:'external-1',IID:123,AdditionalInformation:'EXT1'},{allowWrites:true});
  const a=await client.createAppointment({start:'2026-12-02 10:00',end:'2026-12-02 11:00',calendarId:217240,fields:{services:'229572',firstname:'Test',email:'a+b@example.test'}});
  assert.equal(a.externalId,'external-1');assert.equal(a.internalId,123);const q=calls[0].url.searchParams;assert.equal(q.get('checkexist'),'1');assert.equal(q.get('sync'),'1');assert.equal(q.get('sendemail'),'0');assert.equal(q.get('sms'),'0');assert.equal(q.get('email'),'a+b@example.test');assert.equal(calls[0].init.method,'POST');assert.equal(calls[0].init.body,undefined);
});
test('update and delete use external ID and documented synchronization behavior',async()=>{
  const update=harness('1 record(s) updated!',{allowWrites:true});await update.client.updateAppointment({externalId:'external-1',start:'2026-12-02 12:00',end:'2026-12-02 13:00',calendarId:217240});assert.equal(update.calls[0].url.searchParams.get('id'),'external-1');assert.equal(update.calls[0].url.searchParams.get('checkexist'),null);
  const del=harness('1 record(s) deleted',{allowWrites:true});await del.client.deleteAppointment('external-1');assert.equal(del.calls[0].url.searchParams.get('externalid'),'external-1');assert.equal(del.calls[0].url.searchParams.get('id'),null);assert.equal(del.calls[0].url.searchParams.get('start'),null);assert.equal(del.calls[0].url.searchParams.get('sync'),'1');
});
test('transport errors and uncertain writes fail closed without retries or credential leakage',async()=>{
  let calls=0;const client=createEterminClient({publicKey:'public-test',privateKey:'private-test',allowWrites:true,fetchImpl:async()=>{calls++;throw Error('https://foo?private-test&customer-private');}});
  await assert.rejects(client.createAppointment({start:'2026-12-02 10:00',end:'2026-12-02 11:00',calendarId:1}),e=>e.code==='ETERMIN_TRANSPORT'&&!e.message.includes('private'));assert.equal(calls,1);
  const unknown=harness({Status:500,StatusMsg:'private customer detail'},{allowWrites:true});await assert.rejects(unknown.client.createAppointment({start:'2026-12-02 10:00',end:'2026-12-02 11:00',calendarId:1}),{code:'ETERMIN_WRITE_UNCONFIRMED'});
  await assert.rejects(harness({error:'Unauthorized'}).client.listSlots({date:'2026-12-02',serviceId:1,calendarId:1}),{code:'ETERMIN_RESPONSE'});
});
test('malformed dates, object payloads and unknown flags are rejected before network',async()=>{
  const {client,calls}=harness([],{allowWrites:true});await assert.rejects(client.listSlots({date:'2026-02-31',serviceId:1,calendarId:1}),{code:'ETERMIN_INPUT'});
  await assert.rejects(client.createAppointment({start:'2026-12-02 10:00',end:'2026-12-02 11:00',calendarId:1,fields:{checkexist:0}}),{code:'ETERMIN_INPUT'});assert.equal(calls.length,0);
});
test('normalize vendor UTC fields without relying on process timezone or ambiguous service text',()=>{
  const raw={ID:12,ExternalID:'external-1',CalendarID:217240,StartDateTimeUTC:'2026-12-02T09:00:00',EndDateTimeUTC:'2026-12-02T10:00:00',FirstName:'Erika',LastName:'Test',SelectedAnswers:'Fachberatung',ZIP:'6820',Town:'Frastanz',Phone:'+4312345'};
  const a=normalizeAppointment(raw);assert.equal(a.start,'2026-12-02T09:00:00.000Z');assert.deepEqual(a.serviceIds,[]);assert.equal(a.customer.name,'Erika Test');assert.equal(a.customer.postalCode,'6820');assert.equal(a.metadata.externalId,'external-1');assert.equal(a.raw,raw);
  assert.throws(()=>normalizeAppointment({...raw,StartDateTimeUTC:null}),{code:'ETERMIN_RESPONSE'});
});
