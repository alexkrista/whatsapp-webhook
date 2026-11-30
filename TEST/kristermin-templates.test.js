'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');const os=require('node:os');
const {createTemplateStore}=require('../kristermin-templates');const {messageFor,createSender}=require('../kristermin-notifications');
async function setup(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'kristermin-templates-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const file=path.join(dir,'templates.json');return {file,templates:createTemplateStore({file})};}
const appointment={id:'a',revision:1,number:'KT-REAL',serviceName:'Fachberatung',start:'2026-12-07T10:00:00Z',customer:{firstName:'Ada',lastName:'Test',name:'Ada Test'}};
const store={get:async()=>appointment,credentials:async()=>({number:'KT-REAL',password:'real-private-password'})};
test('twelve templates expose channels and explicit local WhatsApp notice',async t=>{const {templates}=await setup(t);const data=await templates.list();assert.equal(data.templates.length,12);assert.equal(data.revision,0);assert.ok(data.templates.every(x=>x.revision===0&&typeof x.email==='string'&&typeof x.whatsapp==='string'));assert.match(data.whatsappNotice,/keine Meta-Vorlage/);});
test('atomic saves survive restart and racing editors cannot overwrite one another',async t=>{
  const {file,templates}=await setup(t);const row=(await templates.list()).templates.find(x=>x.key==='reminder.customer');const other=createTemplateStore({file});
  const results=await Promise.allSettled([templates.save({...row,email:'Text A'}),other.save({...row,email:'Text B'})]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(results.find(x=>x.status==='rejected').reason.status,409);
  const data=await createTemplateStore({file}).list();assert.equal(data.revision,1);assert.equal(data.templates.find(x=>x.key===row.key).email,results.find(x=>x.status==='fulfilled').value.templates.find(x=>x.key===row.key).email);assert.ok(data.templates.every(x=>x.revision===1));
});
test('unknown and malformed placeholders, executable-looking markup and subject injection are rejected',async t=>{
  const {templates}=await setup(t);const row=(await templates.list()).templates[0];
  for(const email of ['Hallo {{passwort}}','{{constructor}}','{{vorname}','<script>alert(1)</script>'])await assert.rejects(templates.save({...row,email}),{status:400});
  await assert.rejects(templates.save({...row,subject:'Hallo\r\nBcc: attacker@example.test'}),{status:400});await assert.rejects(templates.save({...row,key:'__proto__'}),{status:400});assert.equal((await templates.list()).revision,0);
});
test('preview uses only demo data, renders whitelisted fields once and retains protected sections',async t=>{
  const {templates}=await setup(t);const row=(await templates.list()).templates.find(x=>x.key==='documents.customer');
  const preview=await templates.preview({...row,email:'Hallo {{vorname}}, bitte Unterlagen für {{leistung}}.',whatsapp:'Hallo {{kunde}}'});
  assert.match(preview.email,/Hallo Erika/);assert.match(preview.email,/KT-DEMO-1234/);assert.match(preview.email,/DEMO-NICHT-GUELTIG/);assert.match(preview.whatsapp,/Erika Beispiel/);assert.doesNotMatch(preview.whatsapp,/Passwort|DEMO-NICHT/);assert.equal((await templates.list()).revision,0);
  const empty=await templates.preview({...row,email:'',whatsapp:''});assert.match(empty.email,/Terminnummer/);assert.match(empty.email,/Passwort/);
});
test('saved templates affect first render while credentials and cancellation alternatives remain protected',async t=>{
  const {templates}=await setup(t);let data=await templates.list();let row=data.templates.find(x=>x.key==='reminder.customer');await templates.save({...row,email:'Grüß Sie {{vorname}} um {{uhrzeit}}',whatsapp:'Hallo {{kunde}}'});
  const mail=await messageFor({kind:'reminder',recipient:'customer',channel:'email',appointmentId:'a',revision:1},{store,templates});assert.match(mail.text,/Grüß Sie Ada/);assert.match(mail.text,/real-private-password/);assert.match(mail.text,/KT-REAL/);
  data=await templates.list();row=data.templates.find(x=>x.key==='cancelled_provider.customer');await templates.save({...row,email:'Leider verhindert.'});const cancel=await messageFor({kind:'cancelled',actor:'provider',recipient:'customer',channel:'email',appointmentId:'a',revision:1,reason:'Persönlicher Zusatz'},{store,templates,slots:async()=>[{start:'2026-12-09T10:00:00Z'}]});assert.match(cancel.text,/Leider verhindert/);assert.match(cancel.text,/Persönlicher Zusatz/);assert.match(cancel.text,/nicht reserviert/);
});
test('rendered retries keep the persisted snapshot despite edited template, stale revisions never send',async t=>{
  const {templates}=await setup(t);let snapshot=null,current={...appointment};const saves=[],sent=[];
  const fake={...store,get:async()=>current,getMessageSnapshot:async()=>snapshot,saveMessageSnapshot:async(id,message,lease)=>{saves.push({id,lease});snapshot||=message;return snapshot;}};
  const send=createSender({sendMail:async message=>{sent.push(message);if(sent.length===1)throw Error('uncertain send');return {accepted:['test@example.test']};}});
  const job={id:'job-1',appointmentId:'a',revision:1,leaseToken:'lease-1',kind:'reminder',recipient:'customer',channel:'email',contact:'test@example.test'};
  await assert.rejects(send(job,{store:fake,templates}));const row=(await templates.list()).templates.find(x=>x.key==='reminder.customer');await templates.save({...row,email:'Changed after first attempt'});
  await send({...job,leaseToken:'lease-2'},{store:fake,templates});assert.equal(sent[0].text,sent[1].text);assert.equal(saves.length,1);assert.equal(saves[0].lease,'lease-1');current={...current,revision:2};await assert.rejects(send(job,{store:fake,templates}),{status:409});assert.equal(sent.length,2);
});
