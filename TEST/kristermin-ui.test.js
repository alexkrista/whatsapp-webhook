'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const html=fs.readFileSync(path.join(__dirname,'../public/kristermin.html'),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const sample={number:'TERM-123',serviceName:'Schauraum',start:'2026-12-01T10:00:00.000Z',end:'2026-12-01T11:00:00.000Z',status:'booked',documents:[]};
function setup(t,handler) {
  const requests=[];
  const dom=new JSDOM(html,{url:'https://protokoll.krista.at/kundenportal/termin',runScripts:'dangerously',beforeParse(window){
    window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
    window.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
    window.fetch=async(url,options)=>{requests.push({url,options});const result=await handler(url,options);return {ok:(result.status||200)<400,status:result.status||200,json:async()=>result.data};};
  }});
  t.after(()=>dom.window.close());return {dom,requests,$:id=>dom.window.document.getElementById(id)};
}

test('fresh unauthenticated visits show login without a misleading expired-session error',async t=>{
  const f=setup(t,async()=>({status:401,data:{error:'Bitte erneut anmelden.'}}));await tick();
  assert.equal(f.$('access').hidden,false);assert.equal(f.$('portal').hidden,true);assert.equal(f.$('loginStatus').textContent,'');
  assert.equal(f.requests[0].options.credentials,'same-origin');
});

test('appointment content is rendered as text and all displayed times use Vienna timezone',async t=>{
  const unsafe='<img src=x onerror=alert(1)>';
  const f=setup(t,async()=>({data:{ok:true,csrf:'token',appointment:{...sample,serviceName:unsafe,documents:[{name:unsafe}]}}}));await tick();
  assert.equal(f.$('portal').hidden,false);assert.equal(f.$('serviceName').textContent,unsafe);
  assert.equal(f.$('documents').querySelector('img'),null);assert.match(f.$('appointmentTime').textContent,/11:00 – 12:00/);
  assert.equal(f.$('noDocuments').hidden,true);
});

test('opening cancellation offers a replacement without cancelling until explicitly chosen',async t=>{
  const f=setup(t,async()=>({data:{ok:true,csrf:'token',appointment:sample}}));await tick();
  f.$('cancel').click();assert.equal(f.$('cancelDialog').open,true);
  assert.equal(f.requests.length,1);assert.equal(f.$('cancelChooseNew').textContent,'Termin verschieben');
});

test('a failed replacement keeps the old appointment and surfaces the conflict; mutations carry CSRF',async t=>{
  const f=setup(t,async(url)=>{
    if(url.endsWith('/slots'))return {data:{ok:true,slots:[{start:'2026-12-03T10:00:00.000Z',end:'2026-12-03T11:00:00.000Z'}]}};
    if(url.endsWith('/reschedule'))return {status:409,data:{error:'Dieser Termin ist nicht mehr verfügbar.'}};
    return {data:{ok:true,csrf:'token',appointment:sample}};
  });await tick();
  f.$('reschedule').click();await tick();f.$('slots').querySelector('button').click();f.$('confirmReschedule').click();await tick();
  assert.match(f.$('slotsStatus').textContent,/nicht mehr verfügbar/);assert.equal(f.$('slotsDialog').open,true);
  assert.match(f.$('appointmentDate').textContent,/01\. Dezember 2026/);
  const mutation=f.requests.find(r=>r.url.endsWith('/reschedule'));assert.equal(mutation.options.headers['X-CSRF-Token'],'token');
  assert.equal(JSON.parse(mutation.options.body).start,'2026-12-03T10:00:00.000Z');
});

test('cancelled appointments keep replacement choice but disable further cancellation and uploads',async t=>{
  const f=setup(t,async()=>({data:{ok:true,csrf:'token',appointment:{...sample,status:'cancelled'}}}));await tick();
  assert.equal(f.$('cancel').hidden,true);assert.equal(f.$('uploadForm').hidden,true);assert.equal(f.$('reschedule').hidden,false);
});
