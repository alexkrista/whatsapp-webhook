'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {JSDOM}=require('jsdom');
const html=fs.readFileSync(path.join(__dirname,'../public/kristermin-admin.html'),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const appointment={id:'appointment-1',number:'KT-123',serviceName:'Beratung',start:'2099-12-01T10:00:00.000Z',end:'2099-12-01T11:00:00.000Z',status:'confirmed',customer:{name:'Test Kundin',email:'test@example.test',whatsapp:'+436601234567'},documents:[{id:'document-1',name:'plan.pdf'}],metadata:{}};
function setup(t,handler){
 const calls=[];const dom=new JSDOM(html,{url:'https://protokoll.krista.at/kristermin-admin',runScripts:'dangerously',beforeParse(window){window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};window.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};window.fetch=async(url,options)=>{calls.push({url,options});const r=await handler(url,options);return {ok:(r.status||200)<400,status:r.status||200,json:async()=>r.data};};}});t.after(()=>dom.window.close());return {dom,calls,$:id=>dom.window.document.getElementById(id)};
}
const response=()=>({data:{ok:true,appointments:[appointment],notifications:[],calendarReady:true,notificationsReady:true}});

test('unauthenticated admin visits show login and no customer data, using only same-origin cookies',async t=>{
 const f=setup(t,()=>({status:401,data:{error:'Anmeldung erforderlich'}}));await tick();
 assert.equal(f.$('auth').hidden,false);assert.equal(f.$('content').hidden,true);assert.equal(f.$('auth').querySelector('a').getAttribute('href'),'/anmelden');assert.equal(f.calls[0].options.credentials,'same-origin');assert.equal(f.dom.window.localStorage.length,0);
});

test('admin displays sync and notification issues and creates scoped document links without interpolating HTML',async t=>{
 const unsafe='<img src=x onerror=alert(1)>';
 const f=setup(t,()=>({data:{ok:true,appointments:[{...appointment,customer:{...appointment.customer,name:unsafe},documents:[{id:'document-1',name:unsafe}],metadata:{syncPending:true,syncError:'Kalender prüfen'}}],notifications:[{appointmentId:appointment.id,kind:'reminder',channel:'email',status:'needs_review',lastError:'Versandausgang unklar'}],calendarReady:true,notificationsReady:false}}));await tick();
 assert.equal(f.$('review').hidden,false);assert.match(f.$('reviewList').textContent,/Manuelle Prüfung/);assert.match(f.$('appointments').textContent,/Kalender prüfen/);assert.equal(f.$('appointments').querySelector('img'),null);
 assert.equal(f.$('appointments').querySelector('.files a').getAttribute('href'),'/admin/api/kristermin/appointments/appointment-1/documents/document-1');
});

test('owner cancellation requires explicit submit and transmits the personal message to the selected appointment',async t=>{
 let cancelled=false;
 const f=setup(t,(url,options)=>{if(options.method==='POST'){cancelled=true;return {data:{ok:true}};}const r=response();if(cancelled)r.data.appointments=[{...appointment,status:'cancelled'}];return r;});await tick();
 f.$('appointments').querySelector('button').click();assert.equal(f.$('cancelDialog').open,true);assert.equal(f.calls.filter(c=>c.options.method==='POST').length,0);
 f.$('reason').value='Leider bin ich verhindert. Danke für Ihr Verständnis.';f.$('cancelForm').dispatchEvent(new f.dom.window.Event('submit',{bubbles:true,cancelable:true}));await tick();await tick();
 const send=f.calls.find(c=>c.options.method==='POST');assert.equal(send.url,'/admin/api/kristermin/appointments/appointment-1/cancel');assert.deepEqual(JSON.parse(send.options.body),{reason:'Leider bin ich verhindert. Danke für Ihr Verständnis.'});assert.equal(send.options.credentials,'same-origin');assert.equal(f.$('cancelDialog').open,false);assert.match(f.$('pageStatus').textContent,/Absage wurde gespeichert/);assert.equal(f.$('appointments').querySelector('button'),null);
});

test('failed cancellation stays visible for review and never claims the appointment was cancelled',async t=>{
 const f=setup(t,(_url,options)=>options.method==='POST'?{status:503,data:{error:'Kalender nicht erreichbar'}}:response());await tick();f.$('appointments').querySelector('button').click();f.$('cancelForm').dispatchEvent(new f.dom.window.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.equal(f.$('cancelDialog').open,true);assert.match(f.$('cancelStatus').textContent,/Kalender nicht erreichbar/);assert.equal(f.$('pageStatus').textContent,'');assert.ok(f.$('appointments').querySelector('button'));
});

const templateSnapshot={ok:true,revision:3,whatsappReady:false,templates:[{key:'reminder.customer',event:'reminder',recipient:'customer',label:'Erinnerung an Kunde',subject:'Ihr Termin',email:'Hallo {{vorname}}',whatsapp:'Ihr Termin um {{uhrzeit}}',revision:3},{key:'reminder.provider',event:'reminder',recipient:'provider',label:'Erinnerung an mich',subject:'Beratung',email:'Termin mit {{kunde}}',whatsapp:'Beratung mit {{kunde}}',revision:3}],placeholders:[{name:'vorname',label:'Vorname'},{name:'uhrzeit',label:'Uhrzeit'}]};

test('template editor provides two text areas and switches recipients without losing an unsaved draft',async t=>{
 const f=setup(t,url=>url.endsWith('/templates')?{data:templateSnapshot}:response());await tick();await tick();
 assert.equal(f.$('templateForm').hidden,false);assert.equal(f.$('templateForm').querySelectorAll('textarea').length,2);assert.equal(f.$('templateEmail').value,'Hallo {{vorname}}');assert.match(f.$('whatsappTemplateNotice').textContent,/Meta genehmigte Vorlage/);
 f.$('templateEmail').value='Mein Entwurf';f.$('templateRecipient').value='provider';f.$('templateRecipient').dispatchEvent(new f.dom.window.Event('change'));assert.equal(f.$('templateEmail').value,'Termin mit {{kunde}}');
 f.$('templateRecipient').value='customer';f.$('templateRecipient').dispatchEvent(new f.dom.window.Event('change'));assert.equal(f.$('templateEmail').value,'Mein Entwurf');
});

test('template preview posts only the editable template and renders server example text safely',async t=>{
 const unsafe='<img src=x onerror=alert(1)>';
 const f=setup(t,url=>url.endsWith('/templates/preview')?{data:{ok:true,preview:{subject:'Beispieltermin',email:unsafe,whatsapp:'Beispielkunde um 10:00'}}}:url.endsWith('/templates')?{data:templateSnapshot}:response());await tick();await tick();f.$('templatePreview').click();await tick();
 const call=f.calls.find(c=>c.url.endsWith('/templates/preview'));assert.deepEqual(Object.keys(JSON.parse(call.options.body)).sort(),['email','key','subject','whatsapp']);assert.equal(call.options.body.includes('test@example.test'),false);assert.equal(call.options.credentials,'same-origin');
 assert.equal(f.$('templatePreviews').hidden,false);assert.equal(f.$('previewEmail').textContent,unsafe);assert.equal(f.$('templatePreviews').querySelector('img'),null);assert.match(f.$('templateStatus').textContent,/nichts versendet/);
});

test('template save sends revision, reports only local save, and keeps inputs on a revision conflict',async t=>{
 let saves=0;
 const f=setup(t,(url,options)=>{if(url.endsWith('/templates')&&options.method==='POST'){if(++saves===2)return {status:409,data:{error:'Vorlagen geändert'}};const body=JSON.parse(options.body);return {data:{ok:true,revision:4,templates:templateSnapshot.templates.map(row=>({...row,...(row.key===body.key?body:{}),revision:4}))}};}return url.endsWith('/templates')?{data:templateSnapshot}:response();});await tick();await tick();
 f.$('templateEmail').value='Neue Erinnerung';f.$('templateForm').dispatchEvent(new f.dom.window.Event('submit',{cancelable:true}));await tick();
 const sent=f.calls.find(c=>c.options.method==='POST');assert.equal(JSON.parse(sent.options.body).revision,3);assert.match(f.$('templateStatus').textContent,/lokal gespeichert/);assert.match(f.$('templateStatus').textContent,/nicht erteilt/);
 f.$('templateEmail').value='Entwurf nach Änderung';f.$('templateForm').dispatchEvent(new f.dom.window.Event('submit',{cancelable:true}));await tick();
 assert.equal(f.$('templateEmail').value,'Entwurf nach Änderung');assert.match(f.$('templateStatus').textContent,/inzwischen geändert/);assert.equal(f.$('templateReload').hidden,false);
});
