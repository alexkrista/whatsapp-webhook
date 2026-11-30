'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const express=require('express');
const {registerKristermin}=require('../kristermin-routes');
const {createCalendar}=require('../kristermin-calendar');
const {bookingConfig}=require('../kristermin-config');
const origin='https://protokoll.krista.at';
const input={requestId:'request-111111111111',serviceId:'showroom',start:'2026-12-01T10:00:00.000Z',customer:{salutation:'Frau',firstName:' Test ',lastName:' Kundin ',street:' Testweg 1 ',postalCode:' 6800 ',city:' Feldkirch ',email:' test@example.test ',whatsapp:'0660 1234567',topic:'Kalk',notes:' Bitte Farbproben zeigen. '}};

async function fixture(t,extra={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kristermin-booking-routes-'));
  let clock=Date.parse('2026-11-30T08:00:00.000Z');const now=()=>clock;
  const events=new Map(),calls=[];
  const client={listBusy:async({from,to,excludeEventId})=>[...events.values()].filter(e=>e.id!==excludeEventId&&Date.parse(e.start)<Date.parse(to)&&Date.parse(e.end)>Date.parse(from)),createEvent:async data=>{calls.push(data);const event={...data,id:'event-'+calls.length};events.set(event.id,event);return event;}};
  const calendar=createCalendar({client,now});const app=express();app.use(express.json());
  const controller=registerKristermin(app,{dataDir:dir,publicBaseUrl:origin,now,calendar,bookingEnabled:true,config:{...bookingConfig,enabled:true,credentialKey:'test-only-secret'},requireAdmin:(_req,res)=>{res.status(403).json({ok:false});return false;},...extra});
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(async()=>{controller.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
  async function request(suffix,{method='GET',body,headers={}}={}){
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/kristermin/booking'+suffix,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:r.status,headers:r.headers,data:await r.json()};
  }
  async function session(){const r=await request('/config');assert.equal(r.status,200);return {Cookie:'unrelated=keep; '+r.headers.get('set-cookie').split(';')[0],Origin:origin,'X-CSRF-Token':r.data.csrf};}
  return {request,session,store:controller.store,calls,advance:ms=>{clock+=ms;}};
}

test('public booking config issues a scoped secure cookie and exposes services and required topic choices',async t=>{
  const f=await fixture(t),r=await f.request('/config');
  assert.equal(r.status,200);assert.equal(r.data.enabled,true);assert.deepEqual(r.data.services.map(x=>x.id),['showroom','zoom']);assert.ok(r.data.topics.includes('Kalk'));
  const cookie=r.headers.get('set-cookie');for(const part of ['kristermin_booking=','Path=/api/kristermin/booking','HttpOnly','Secure','SameSite=Strict'])assert.ok(cookie.includes(part));
  assert.match(r.data.csrf,/^[a-f0-9]{64}$/);assert.equal(r.headers.get('cache-control'),'no-store');
});

test('valid booking parses cookie among others, normalizes fields and retry returns the same credentials',async t=>{
  const f=await fixture(t),headers=await f.session();
  const first=await f.request('',{method:'POST',headers,body:input});
  assert.equal(first.status,201,JSON.stringify(first.data));assert.equal(first.data.appointment.status,'confirmed');assert.ok(first.data.credentials.password);
  const stored=await f.store.get(first.data.appointment.id);assert.equal(stored.customer.firstName,'Test');assert.equal(stored.customer.lastName,'Kundin');assert.equal(stored.customer.email,'test@example.test');assert.equal(stored.customer.whatsapp,'+436601234567');assert.equal(stored.customer.notes,'Bitte Farbproben zeigen.');
  const second=await f.request('',{method:'POST',headers,body:input});assert.equal(second.status,201);assert.deepEqual(second.data.credentials,first.data.credentials);assert.equal(second.data.appointment.id,first.data.appointment.id);assert.equal(f.calls.length,1);
  assert.equal(first.data.appointment.passwordHash,undefined);assert.equal(first.data.appointment.customer,undefined);assert.equal(first.data.appointment.metadata,undefined);
});

test('required customer fields are enforced server-side and missing values never reach Graph',async t=>{
  const f=await fixture(t),headers=await f.session();
  for(const name of bookingConfig.requiredFields){const customer={...input.customer,[name]:'   '};const r=await f.request('',{method:'POST',headers,body:{...input,customer}});assert.equal(r.status,400,`${name}: ${JSON.stringify(r.data)}`);}
  assert.equal(f.calls.length,0);assert.deepEqual(await f.store.list(),[]);
});

test('foreign origin, missing cookie, mismatched CSRF and expired session cannot create bookings',async t=>{
  const f=await fixture(t),headers=await f.session();
  for(const invalid of [{...headers,Origin:'https://evil.invalid'},{Origin:origin,'X-CSRF-Token':headers['X-CSRF-Token']},{...headers,'X-CSRF-Token':'wrong'}])assert.equal((await f.request('',{method:'POST',headers:invalid,body:input})).status,403);
  f.advance(3600001);assert.equal((await f.request('',{method:'POST',headers,body:input})).status,403);assert.equal(f.calls.length,0);
});

test('disabled booking advertises disabled and rejects slot lookup and mutation',async t=>{
  const f=await fixture(t,{bookingEnabled:false});const configuration=await f.request('/config');assert.equal(configuration.data.enabled,false);
  assert.equal((await f.request('/slots?serviceId=showroom&from=2026-12-01')).status,503);
  assert.equal((await f.request('',{method:'POST',headers:{Origin:origin},body:input})).status,503);assert.equal(f.calls.length,0);
});

test('slot lookup rejects invalid service and date and excludes an already booked buffered time',async t=>{
  const f=await fixture(t),headers=await f.session();
  assert.equal((await f.request('/slots?serviceId=unknown&from=2026-12-01')).status,400);
  assert.equal((await f.request('/slots?serviceId=showroom&from=not-a-date')).status,400);
  assert.equal((await f.request('',{method:'POST',headers,body:input})).status,201);
  const slots=await f.request('/slots?serviceId=showroom&from=2026-12-01');assert.equal(slots.status,200);assert.ok(slots.data.slots.length);
  assert.equal(slots.data.slots.some(x=>x.start===input.start),false);assert.equal(slots.data.slots.some(x=>x.start==='2026-12-01T11:00:00.000Z'),false);
});

test('changed contents with the same request id conflict instead of creating a second booking',async t=>{
  const f=await fixture(t),headers=await f.session();
  assert.equal((await f.request('',{method:'POST',headers,body:input})).status,201);
  const r=await f.request('',{method:'POST',headers,body:{...input,start:'2026-12-02T10:00:00.000Z'}});assert.equal(r.status,409);assert.equal(f.calls.length,1);
});

test('malformed email and unknown topic are rejected without creating appointments',async t=>{
  const f=await fixture(t),headers=await f.session();
  for(const customer of [{...input.customer,email:'broken-address'},{...input.customer,topic:'unconfigured topic'}])assert.equal((await f.request('',{method:'POST',headers,body:{...input,customer}})).status,400);
  assert.equal(f.calls.length,0);
});

test('long valid email address is preserved exactly rather than silently truncated',async t=>{
  const f=await fixture(t),headers=await f.session();
  const email='a'.repeat(60)+'@'+'b'.repeat(60)+'.'+'c'.repeat(60)+'.'+'d'.repeat(30)+'.test';
  assert.ok(email.length>200&&email.length<=254);
  const r=await f.request('',{method:'POST',headers,body:{...input,customer:{...input.customer,email}}});
  assert.equal(r.status,201,JSON.stringify(r.data));assert.equal((await f.store.get(r.data.appointment.id)).customer.email,email);
});
