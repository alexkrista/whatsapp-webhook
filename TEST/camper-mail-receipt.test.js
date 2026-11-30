'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const express=require('express');
const {PDFDocument,PDFName}=require('pdf-lib');
const {mailHtml}=require('../camper-mail-receipt');
const {registerReceiptIntake}=require('../camper-receipt-intake');
const {createStore}=require('../camper-project');

test('mail text and addresses are printable as inert text, blank mails are rejected',()=>{
  const html=mailHtml({subject:'Auftrag <A>',from:{name:'Muster'},body:'Auftrag 17\n<img src="https://example.org/pixel">\nGesamtsumme: 10,25 EUR'});
  assert.ok(html.includes('&lt;img'));assert.ok(!html.includes('<img src='));
  assert.ok(html.includes('Gesamtsumme: 10,25 EUR'));
  assert.throws(()=>mailHtml({body:'  '}),/keinen lesbaren/);
});

test('mailbox PDF, duplicate prevention, and versioned replacement of a linked receipt',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'camper-mail-receipt-')),store=createStore(dir);
  const app=express(),wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next);
  const mail={id:'test1',messageId:'<test1@shop.example>',subject:'Testbestellung',body:'Vorkasse 43,62 EUR',to:[],cc:[]};
  app.use(express.json(),(req,res,next)=>{req.camperActor={name:'Test'};next();});
  registerReceiptIntake(app,{express,wrap,store,dir,mailbox:()=>({detail:async()=>mail}),assignment:f=>({vehicle:f.vehicle,category:f.category,supplier:'Testlieferant'})});
  app.use((e,req,res,next)=>res.status(e.status||400).json({error:e.message}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{await new Promise(r=>server.close(r));await fs.rm(dir,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port+'/api';
  const importMail=()=>fetch(url+'/mailbox/messages/test1/receipt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({category:'vorkasse',vehicle:'elio'})});
  const printed=await fetch(url+'/mailbox/messages/test1/receipt.pdf');
  assert.equal(printed.status,200);assert.equal(printed.headers.get('content-type'),'application/pdf');
  const pdf=Buffer.from(await printed.arrayBuffer());assert.equal((await PDFDocument.load(pdf)).getPageCount(),1);
  const first=await importMail();assert.equal(first.status,201);
  const f=(await first.json()).files[0];assert.equal(f.name,'Testbestellung.pdf');
  await store.update(s=>{s.costs.push({prepaymentId:f.id});s.files[0].paymentTerms={reference:'alt'};});
  assert.equal((await importMail()).status,409);
  const replace=(version,bytes)=>fetch(url+'/files/'+f.id+'/replace?name=Beleg.pdf&version='+version,{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:bytes});
  const collection=await PDFDocument.load(pdf);collection.catalog.set(PDFName.of('Collection'),collection.context.obj({}));
  assert.equal((await replace(1,await collection.save())).status,400);
  assert.equal((await replace(1,Buffer.from('leer'))).status,400);
  const ok=await replace(1,pdf);assert.equal(ok.status,200);
  const s=await ok.json();assert.equal(s.files.length,1);assert.equal(s.costs[0].prepaymentId,f.id);
  assert.equal(s.files[0].name,'Beleg.pdf');assert.equal(s.files[0].vehicle,'elio');assert.equal(s.files[0].supplier,'Testlieferant');
  assert.equal(s.files[0].paymentTerms,undefined);assert.deepEqual(await fs.readFile(path.join(dir,'files',s.files[0].disk)),pdf);
  assert.equal((await replace(1,pdf)).status,409);assert.equal((await fs.readdir(path.join(dir,'files'))).length,1);
});
