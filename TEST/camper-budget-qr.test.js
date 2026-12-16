'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {camperFinance}=require('../camper-public/finance');
const {invoiceTerms,paymentPayload}=require('../camper-payment-qr');
const state=()=>({budget:{egon:12000,elio:10000},files:[],costs:[],purchases:[]});
const data={payee:'Camperbedarf GmbH',iban:'AT61 1904 3002 3457 3201',bic:'',reference:'RE 2026-17',totalMinor:100000};
test('one purchase, advance, invoice, actual vehicle split and residual EPC amount',()=>{
 const s=state();s.purchases=[{id:'p',stage:'bestellung',title:'Ausbau',amount:1000,paidAmount:300,vehicle:'both'}];
 s.files=[{id:'proof',purchaseId:'p',vehicle:'both',category:'angebot'}];
 const bank={rows:[{amount:'-300',currency:'EUR',prepaymentId:'proof',egonPercent:100,label:'Anzahlung'}]};
 let f=camperFinance(s,bank);
 assert.deepEqual(f.totals,{budget:2200000,paid:0,advance:30000,open:2170000,deposits:0});
 const t=invoiceTerms(data);
 s.files.push({id:'f',category:'rechnung',purchaseId:'p',vehicle:'both',name:'Rechnung',paymentTerms:t});
 bank.rows[0].fileId='f';
 f=camperFinance(s,bank);
 assert.equal(f.totals.advance,0);assert.equal(f.totals.paid,30000);assert.equal(f.totals.open,2170000);
 assert.equal(camperFinance(s,bank,'egon').totals.paid,30000);assert.equal(camperFinance(s,bank,'elio').totals.paid,0);
 const due=f.invoiceDue.get('f');assert.equal(due.due,70000);assert.equal(due.ambiguous,false);
 assert.equal(paymentPayload(t,due.due),'BCD\n002\n1\nSCT\n\nCamperbedarf GmbH\nAT611904300234573201\nEUR700.00\n\n\nRE 2026-17');
 bank.rows.push({amount:'-700',currency:'EUR',fileId:'f',label:'Rest'});
 assert.throws(()=>paymentPayload(t,camperFinance(s,bank).invoiceDue.get('f').due),/Restbetrag/);
});
test('manual deposits, uploaded standalone invoices and multiple invoices with unallocated advance',()=>{
 const s=state();s.files=[{id:'f',category:'rechnung',vehicle:'egon',paymentTerms:invoiceTerms(data)}];
 s.costs=[{status:'einzahlung',amount:150,vehicle:'both',payer:'split',incomeEgonMinor:4100},
 {status:'bezahlt',amount:100,vehicle:'egon',fileId:'f',title:'Überweisung'}];
 assert.equal(camperFinance(s,null,'egon').totals.open,1190000);
 assert.equal(camperFinance(s,null).invoiceDue.get('f').due,90000);
 assert.equal(camperFinance(s,null,'elio').totals.deposits,10900);
 s.purchases.push({id:'p',stage:'rechnung',amount:1000,paidAmount:150,vehicle:'both'});
 s.files[0].purchaseId='p';s.files.push({...s.files[0],id:'g'});
 assert.equal(camperFinance(s,null).invoiceDue.get('g').ambiguous,true);
});
test('reject corrupt IBAN, multiline QR fields, invalid amount, incomplete account and non-EEA without BIC',()=>{
 assert.throws(()=>invoiceTerms({...data,iban:'AT621904300234573201'}));
 assert.throws(()=>invoiceTerms({...data,reference:'abc\ndef'}));
 assert.throws(()=>invoiceTerms({...data,totalMinor:20.8}));
 assert.throws(()=>paymentPayload(invoiceTerms({...data,iban:''}),1000));
 assert.throws(()=>paymentPayload(invoiceTerms({...data,iban:'CH93 0076 2011 6238 5295 7'}),10000),/BIC/);
});

test('over budget, manual payment and invoice attached after advance count the outgoing only once',()=>{
 const s=state();s.budget={egon:40,elio:60};
 s.files=[{id:'advance',purchaseId:'p',category:'angebot'},{id:'invoice',category:'rechnung',paymentTerms:invoiceTerms(data)}];
 s.purchases=[{id:'p',vehicle:'both',stage:'bestellung',title:'Ausbau',paidAmount:150}];
 const row={label:'Werkstatt',amount:-150,currency:'EUR',prepaymentId:'advance',egonPercent:60},bank={rows:[row]};
 let f=camperFinance(s,bank);
 assert.equal(f.totals.open,-5000);assert.equal(f.totals.advance,15000);assert.equal(f.totals.paid,0);
 row.fileId='invoice';
 f=camperFinance(s,bank);assert.equal(f.totals.open,-5000);assert.equal(f.totals.advance,0);assert.equal(f.totals.paid,15000);
 assert.equal(f.invoiceDue.get('invoice').due,85000);assert.equal(camperFinance(s,bank,'egon').totals.open,-5000);
});

test('invoice upload terms and QR through authenticated HTTP, including partial and complete payment',async()=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'camper-invoice-test-'));
 const express=require('express'),app=express();
 const {store}=require('../camper-project').registerCamper(app,{dir:root});
 const server=app.listen(0,'127.0.0.1');
 try {
  await new Promise(resolve=>server.once('listening',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const salt=crypto.randomBytes(16).toString('hex'),password=crypto.randomUUID();
  await fs.writeFile(path.join(root,'users.json'),JSON.stringify([{id:'fixture',name:'Test',login:'test',salt,hash:crypto.scryptSync(password,salt,64).toString('hex')}]));
  const login=await fetch(origin+'/camper/api/login',{method:'POST',headers:{origin,'Content-Type':'application/json'},body:JSON.stringify({login:'test',password})});
  assert.equal(login.status,200);
  const headers={origin,cookie:login.headers.get('set-cookie').split(';')[0],'Content-Type':'application/json'};
  const fileurl=origin+'/camper/api/files';
  const upload=await fetch(fileurl+'?vehicle=both&category=rechnung&name=Test.pdf',{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream'},body:Buffer.from('%PDF-1.4\n%%EOF')});
  assert.equal(upload.ok,true);
  const file=(await upload.json()).files[0];
  const url=fileurl+'/'+file.id;
  const body=JSON.stringify({...data,version:file.version||1});
  assert.equal((await fetch(url+'/payment-terms',{method:'PUT',headers,body})).ok,true);
  assert.equal((await fetch(url+'/payment-terms',{method:'PUT',headers,body})).status,409);
  await store.update(s=>s.costs.push({status:'bezahlt',amount:300,fileId:file.id,vehicle:'both',title:'Teilzahlung'}));
  const qr=await fetch(url+'/payment-qr',{headers});
  assert.equal(qr.status,200);
  const result=await qr.json();
  assert.equal(result.due,70000);
  const png=Buffer.from(result.image.split(',')[1],'base64');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  await store.update(s=>s.costs.push({status:'bezahlt',amount:700,fileId:file.id,vehicle:'both',title:'Restzahlung'}));
  const paid=await fetch(url+'/payment-qr',{headers});
  assert.equal(paid.status,400);assert.match((await paid.json()).error,/Restbetrag/);
  const receiptAction=(endpoint,method,values)=>fetch(endpoint,{method,headers,body:JSON.stringify(values)});
  const latest=(await store.read()).files.find(f=>f.id===file.id);
  const linked=await receiptAction(url+'/trash','POST',{version:latest.version,restore:false});
  assert.equal(linked.status,400);assert.match((await linked.json()).error,/zugeordnet/);
  const copy=await fetch(fileurl+'?vehicle=elio&category=vorkasse&name=Test.pdf',{method:'POST',headers:{...headers,'Content-Type':'application/octet-stream'},body:Buffer.from('%PDF-1.4\n%%EOF')});
  const duplicate=(await copy.json()).files.find(f=>f.id!==file.id);
  const endpoint=fileurl+'/'+duplicate.id;
  const assigned=await receiptAction(endpoint+'/supplier','PUT',{version:duplicate.version,supplier:'Muster Ausbau'});
  assert.equal(assigned.status,200);
  const tagged=(await assigned.json()).files.find(f=>f.id===duplicate.id);
  assert.equal(tagged.supplier,'Muster Ausbau');
  assert.equal((await receiptAction(endpoint+'/trash','POST',{version:duplicate.version,restore:false})).status,409);
  const archived=await receiptAction(endpoint+'/trash','POST',{version:tagged.version,restore:false});
  const removed=await archived.json(); assert.equal(archived.status,200);
  assert.deepEqual(removed.files.map(f=>f.id),[file.id]);
  const trash=removed.receiptTrash[0];assert.equal(trash.id,duplicate.id);
  const restored=await receiptAction(endpoint+'/trash','POST',{version:trash.version,restore:true});
  assert.equal(restored.status,200);
  const recovered=(await restored.json()).files.find(f=>f.id===duplicate.id);
  assert.equal(recovered.category,'vorkasse');assert.equal(recovered.supplier,'Muster Ausbau');
  assert.equal((await fetch(endpoint,{headers})).status,200);

 }finally{
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  await fs.rm(root,{recursive:true,force:true});
 }
});

test('a later invoice on the same purchase inherits the paid advance without a second debit',()=>{
 const s=state();
 const advance={id:'proof',category:'vorkasse',purchaseId:'p',paymentTerms:invoiceTerms(data)};
 const invoice={id:'invoice',category:'rechnung',purchaseId:'p',paymentTerms:invoiceTerms(data)};
 s.purchases=[{id:'p',stage:'bestellung',vehicle:'both',title:'Ausbau'}];
 s.files=[advance,invoice];
 const row={amount:-1000,currency:'EUR',prepaymentId:advance.id,egonPercent:60,label:'Vorkasse'};
 const bank={rows:[row]};
 let f=camperFinance(s,bank);
 assert.deepEqual(f.invoiceDue.get(invoice.id),{due:0,ambiguous:false,paidByAdvance:true});
 assert.equal(f.invoiceDue.get(advance.id).due,0);
 assert.equal(f.totals.advance,0);
 assert.equal(f.totals.paid,100000);
 assert.equal(camperFinance(s,bank,'egon').totals.paid,60000);

 row.amount=-300;
 f=camperFinance(s,bank);
 assert.deepEqual(f.invoiceDue.get(invoice.id),{due:70000,ambiguous:false});
 assert.equal(f.totals.paid,30000);

 s.files.push({...invoice,id:'second'});
 f=camperFinance(s,bank);
 assert.equal(f.invoiceDue.get(invoice.id).ambiguous,true);
 assert.equal(f.totals.advance,30000);
 assert.equal(f.totals.paid,0);
});
