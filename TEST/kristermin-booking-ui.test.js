'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {JSDOM}=require('jsdom');
const html=fs.readFileSync(path.join(__dirname,'../public/kristermin-buchen.html'),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const config={ok:true,csrf:'booking-token',services:[{id:'showroom',name:'Fachberatung im Schauraum'},{id:'zoom',name:'Fachberatung per Zoom'}],topics:['Kalk','Farbberatung']};
const slot={start:'2099-12-01T10:00:00.000Z',end:'2099-12-01T11:00:00.000Z'};
const receipt={ok:true,appointment:{...slot,number:'T-123',serviceId:'showroom',serviceName:'Fachberatung im Schauraum',status:'booked'},credentials:{number:'T-123',password:'secret-once'}};

function setup(t,handler=()=>({data:receipt}),configuration=config){
  const requests=[];
  const dom=new JSDOM(html,{url:'https://protokoll.krista.at/termin-buchen',runScripts:'dangerously',beforeParse(window){
    window.crypto.randomUUID=()=>crypto.randomUUID();
    window.fetch=async(url,options)=>{requests.push({url,options});const result=url.endsWith('/config')?{data:configuration}:url.includes('/slots?')?{data:{ok:true,slots:[slot]}}:await handler(url,options);return {ok:(result.status||200)<400,status:result.status||200,json:async()=>result.data};};
  }});
  t.after(()=>dom.window.close());
  const $=id=>dom.window.document.getElementById(id);
  function change(id,value){$(id).value=value;$(id).dispatchEvent(new dom.window.Event('change',{bubbles:true}));}
  function submit(){ $('bookingForm').dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})); }
  async function choose(){await tick();$('service-0').checked=true;$('service-0').dispatchEvent(new dom.window.Event('change',{bubbles:true}));await tick();$('slots').querySelector('button').click();}
  function fill(){for(const [id,value] of Object.entries({salutation:'Frau',firstName:'Test',lastName:'Kundin',street:'Testweg 1',postalCode:'6800',city:'Feldkirch',whatsapp:'+43 660 1234567',email:'test@example.test',topic:'Kalk'}))$(id).value=value;}
  return {dom,requests,$,change,submit,choose,fill};
}

test('booking page loads real configuration and keeps required fields and four observed salutations',async t=>{
  const f=setup(t);await tick();
  assert.equal(f.$('bookingForm').hidden,false);assert.equal(f.$('submitBooking').disabled,true);
  assert.deepEqual(Array.from(f.$('salutation').options).slice(1).map(x=>x.value),['Frau','Herr','Divers','Firma']);
  for(const id of ['salutation','firstName','lastName','street','postalCode','city','whatsapp','email','topic'])assert.equal(f.$(id).required,true,id);
  assert.equal(f.$('notes').required,false);assert.equal(f.$('topic').options[1].value,'Kalk');
});

test('disabled booking hides the form and shows a friendly unavailable state without fetching slots',async t=>{
  const f=setup(t,undefined,{...config,enabled:false});await tick();
  assert.equal(f.$('bookingForm').hidden,true);assert.equal(f.$('submitBooking').disabled,true);assert.match(f.$('configStatus').textContent,/Onlinebuchung ist derzeit nicht verfügbar/);
  assert.equal(f.$('retryConfig').hidden,false);assert.equal(f.requests.length,1);assert.equal(f.requests[0].url,'/api/kristermin/booking/config');
});

test('missing customer fields and invalid email cannot submit a booking',async t=>{
  const f=setup(t);await f.choose();f.submit();await tick();
  assert.equal(f.requests.some(r=>r.options.method==='POST'),false);
  f.fill();f.$('email').value='not-an-email';f.submit();await tick();
  assert.equal(f.requests.some(r=>r.options.method==='POST'),false);
});

test('booking sends normalized contact fields, selected slot and CSRF; success shows credentials without storage',async t=>{
  const f=setup(t);await f.choose();f.fill();f.submit();await tick();
  const request=f.requests.find(r=>r.options.method==='POST'),body=JSON.parse(request.options.body);
  assert.equal(request.url,'/api/kristermin/booking');assert.equal(request.options.headers['X-CSRF-Token'],'booking-token');
  assert.equal(body.serviceId,'showroom');assert.equal(body.start,slot.start);assert.equal(body.customer.whatsapp,'+436601234567');assert.match(body.requestId,/^[0-9a-f-]{36}$/);
  assert.equal(f.$('success').hidden,false);assert.equal(f.$('successPassword').textContent,'secret-once');assert.equal(f.$('bookingForm').hidden,true);
  assert.match(f.$('successDate').textContent,/11:00 – 12:00/);
  assert.equal(f.dom.window.localStorage.length,0);assert.equal(f.dom.window.sessionStorage.length,0);
});

test('network uncertainty keeps original request immutable and retries same request id without claiming success',async t=>{
  let count=0;const f=setup(t,()=>{if(++count===1)throw Error('connection reset');return {data:receipt};});
  await f.choose();f.fill();f.submit();await tick();
  assert.equal(f.$('success').hidden,true);assert.equal(f.$('bookingFields').disabled,true);assert.match(f.$('bookingStatus').textContent,/noch nicht bestätigen/);
  f.$('firstName').value='Changed after timeout';f.submit();await tick();
  const posts=f.requests.filter(r=>r.options.method==='POST');assert.equal(posts.length,2);assert.equal(posts[0].options.body,posts[1].options.body);assert.equal(f.$('success').hidden,false);
});

test('slot conflict clears selection, reloads availability and does not claim a booking',async t=>{
  const f=setup(t,()=>({status:409,data:{error:'Termin bereits belegt.'}}));await f.choose();f.fill();f.submit();await tick();await tick();
  assert.equal(f.$('success').hidden,true);assert.equal(f.$('bookingFields').disabled,false);assert.equal(f.$('submitBooking').disabled,true);
  assert.equal(f.requests.filter(r=>r.url.includes('/slots?')).length,2);assert.match(f.$('bookingStatus').textContent,/anderen freien Termin/);
});

test('successful payload content is displayed as text rather than injected HTML',async t=>{
  const dangerous='<img src=x onerror=alert(1)>';
  const f=setup(t,()=>({data:{...receipt,appointment:{...receipt.appointment,serviceName:dangerous},credentials:{number:'T-123',password:dangerous}}}));
  await f.choose();f.fill();f.submit();await tick();
  assert.equal(f.$('successService').textContent,dangerous);assert.equal(f.$('success').querySelector('img'),null);
  f.dom.window.dispatchEvent(new f.dom.window.Event('pagehide'));assert.equal(f.$('successPassword').textContent,'');
});
