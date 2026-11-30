'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createOutlookClient,MARKER}=require('../kristermin-outlook-client');
const source={id:'event-1',start:{dateTime:'2026-12-02T10:00:00.0000000',timeZone:'UTC'},end:{dateTime:'2026-12-02T11:00:00.0000000',timeZone:'UTC'},showAs:'busy',isAllDay:false,isCancelled:false,attendees:[],singleValueExtendedProperties:[{id:MARKER,value:'appointment-1'}],'@odata.etag':'W/"version1"'};
const input={appointmentId:'appointment-1',transactionId:'transaction-1',start:'2026-12-02T10:00:00Z',end:'2026-12-02T11:00:00Z',subject:'Beratung'};
function harness(responses,options={}){const calls=[];const client=createOutlookClient({accessToken:async()=>'test-token',fetchImpl:async(url,init)=>{calls.push({url:new URL(url),init});const next=responses.shift();if(next instanceof Error)throw next;return {ok:true,status:next===null?204:200,text:async()=>JSON.stringify(next)};},...options});return {client,calls};}
test('calendarView expands recurrence through API, follows pagination and uses UTC',async()=>{
  const first={value:[source,{...source,id:'free',showAs:'free'},{...source,id:'cancelled',isCancelled:true}],'@odata.nextLink':'https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=next'};
  const {client,calls}=harness([first,{value:[{...source,id:'all-day',isAllDay:true,showAs:'free'}]}]);
  const rows=await client.listBusy({from:'2026-12-01T00:00:00Z',to:'2026-12-04T00:00:00Z'});assert.deepEqual(rows.map(r=>r.id),['event-1','all-day']);assert.equal(rows[0].start,'2026-12-02T10:00:00.000Z');assert.equal(rows[0].appointmentId,'appointment-1');assert.equal(calls.length,2);assert.match(calls[0].init.headers.Prefer,/timezone="UTC"/);assert.equal(calls[0].url.pathname,'/v1.0/me/calendarView');assert.equal(calls[0].init.redirect,'error');
});
test('hostile nextLink is refused before sending token elsewhere',async()=>{
  const {client,calls}=harness([{value:[],'@odata.nextLink':'https://attacker.example/collect'}]);await assert.rejects(client.listBusy({from:input.start,to:input.end}),{code:'OUTLOOK_RESPONSE'});assert.equal(calls.length,1);
});
test('create uses durable transactionId and non-visible ownership property, no invitations',async()=>{
  const {client,calls}=harness([source],{allowWrites:true});const result=await client.createEvent(input);const body=JSON.parse(calls[0].init.body);assert.equal(body.transactionId,'transaction-1');assert.deepEqual(body.singleValueExtendedProperties,[{id:MARKER,value:'appointment-1'}]);assert.equal(body.sensitivity,'private');assert.equal(body.isReminderOn,false);assert.equal(body.attendees,undefined);assert.equal(body.start.timeZone,'UTC');assert.equal(result.id,'event-1');
});
test('write permissions and attendee policy fail closed',async()=>{
  const readOnly=harness([]);await assert.rejects(readOnly.client.createEvent(input),{code:'OUTLOOK_READ_ONLY'});assert.equal(readOnly.calls.length,0);
  const invitations=harness([],{allowWrites:true});await assert.rejects(invitations.client.createEvent({...input,attendees:[{email:'customer@example.test'}]}),{code:'OUTLOOK_INVITATIONS'});assert.equal(invitations.calls.length,0);
});
test('PATCH and DELETE require exact managed ownership and preserve concurrency header',async()=>{
  const update=harness([source,source],{allowWrites:true});await update.client.updateEvent({...input,eventId:'event-1'});assert.equal(update.calls[1].init.method,'PATCH');assert.equal(update.calls[1].init.headers['If-Match'],'W/"version1"');assert.equal(JSON.parse(update.calls[1].init.body).transactionId,undefined);
  const deletion=harness([source,null],{allowWrites:true});assert.deepEqual(await deletion.client.deleteEvent({eventId:'event-1',appointmentId:'appointment-1'}),{id:'event-1',deleted:true});assert.equal(deletion.calls[1].init.method,'DELETE');
  const unowned=harness([{...source,singleValueExtendedProperties:[]}],{allowWrites:true});await assert.rejects(unowned.client.deleteEvent({eventId:'event-1',appointmentId:'appointment-1'}),{code:'OUTLOOK_OWNERSHIP'});assert.equal(unowned.calls.length,1);
});
test('meeting mutations are refused when they could send unconfigured attendee messages',async()=>{
  const {client,calls}=harness([{...source,attendees:[{emailAddress:{address:'customer@example.test'}}]}],{allowWrites:true});await assert.rejects(client.deleteEvent({eventId:'event-1',appointmentId:'appointment-1'}),{code:'OUTLOOK_INVITATIONS'});assert.equal(calls.length,1);
});
test('failed pages do not return partial availability, transport errors are redacted and not retried',async()=>{
  const {client,calls}=harness([{value:[source],'@odata.nextLink':'https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=next'},new Error('secret token customer data')]);await assert.rejects(client.listBusy({from:input.start,to:input.end}),e=>e.code==='OUTLOOK_TRANSPORT'&&!e.message.includes('secret'));assert.equal(calls.length,2);
  const malformed=harness([{value:[{...source,start:{dateTime:'2026-12-02T10:00:00',timeZone:'Europe/Vienna'}}]}]);await assert.rejects(malformed.client.listBusy({from:input.start,to:input.end}),{code:'OUTLOOK_RESPONSE'});
});
