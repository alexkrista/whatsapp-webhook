'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {camperFinance,validateInvoiceSplit}=require('../camper-public/finance');
const invoice=(id,total)=>({id,category:'rechnung',paymentTerms:{totalMinor:total}});
const parts=[{fileId:'a',amountMinor:6001},{fileId:'b',amountMinor:3999}];
const state=()=>({budget:{egon:100,elio:100},purchases:[],costs:[],files:[invoice('a',6001),invoice('b',5000)]});
test('one bank payment settles two invoice shares and uses its original expense split once',()=>{
 const s=state(),row={amount:'-100.00',currency:'EUR',egonPercent:70,invoiceAllocations:parts};
 const bank={rows:[row]},f=camperFinance(s,bank);
 assert.deepEqual(f.invoiceDue.get('a'),{due:0,ambiguous:false});
 assert.deepEqual(f.invoiceDue.get('b'),{due:1001,ambiguous:false});
 assert.equal(f.totals.paid,10000);assert.equal(f.totals.open,10000);
 assert.equal(camperFinance(s,bank,'egon').totals.paid,7000);
 s.costs.push({status:'bezahlt',vehicle:'both',amount:10.01,fileId:'b'});
 assert.equal(camperFinance(s,bank).invoiceDue.get('b').due,0);
 row.amount='-101.00';assert.equal(camperFinance(s,bank).invoiceDue.get('a').ambiguous,true);
});
test('manual payment and independent order balances accept the same cent-exact distribution',()=>{
 const s=state();s.files.forEach((f,i)=>{f.purchaseId='order'+i;s.purchases.push({id:f.purchaseId,paidAmount:0});});
 s.costs=[{status:'bezahlt',amount:100,vehicle:'both',invoiceAllocations:parts}];
 const f=camperFinance(s,null);
 assert.equal(f.totals.paid,10000);assert.equal(f.invoiceDue.get('b').due,1001);
 assert.deepEqual(validateInvoiceSplit(parts,100,'EUR',s.files),parts);
 for(const invalid of [[parts[0]], [parts[0],parts[0]],[parts[0],{fileId:'b',amountMinor:3998}],[parts[0],{fileId:'x',amountMinor:3999}]])
  assert.throws(()=>validateInvoiceSplit(invalid,100,'EUR',s.files));
});
test('reimport by bank ID keeps both receipt links and independent equal-value payments',async t=>{
 const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'camper-split-')),token=crypto.randomUUID(),prior=process.env.CAMPER_BANK_PUSH_TOKEN;
 process.env.CAMPER_BANK_PUSH_TOKEN=token;
 const app=require('express')(),{store}=require('../camper-project').registerCamper(app,{dir});
 const server=app.listen(0,'127.0.0.1');
 t.after(async()=>{if(prior===undefined)delete process.env.CAMPER_BANK_PUSH_TOKEN;else process.env.CAMPER_BANK_PUSH_TOKEN=prior;
  await new Promise(resolve=>server.close(resolve));await fs.rm(dir,{recursive:true,force:true});});
 await new Promise(resolve=>server.once('listening',resolve));
 const origin='http://127.0.0.1:'+server.address().port,api=origin+'/camper/api/';
 const password=crypto.randomUUID(),salt=crypto.randomBytes(16).toString('hex');
 await fs.writeFile(path.join(dir,'users.json'),JSON.stringify([{id:'user',name:'Test',login:'test',salt,hash:crypto.scryptSync(password,salt,64).toString('hex')}]));
 const headers={origin,'Content-Type':'application/json'};
 const request=(url,method,data,extra={})=>fetch(api+url,{method,headers:{...headers,...extra},...(data?{body:JSON.stringify(data)}:{})});
 const login=await request('login','POST',{login:'test',password});assert.equal(login.status,200);headers.cookie=login.headers.get('set-cookie').split(';')[0];
 await store.update(s=>{s.files=state().files;});
 const movement={id:'id-one',label:'Moneybooker',amount:'-100.00',currency:'EUR',date:'2026-10-20'};
 const payload={account:{id:'man',currency:'EUR',balance:'300.00'},fetchedAt:new Date().toISOString(),rows:[movement]};
 async function sync(){const response=await request('man-tge/import','POST',payload,{authorization:'Bearer '+token});assert.equal(response.status,200);return (await response.json()).count;}
 async function rows(){return (await (await request('bank-balance','GET')).json()).rows;}
 assert.equal(await sync(),1);
 const first=(await rows())[0],body={previous:first,fileId:'',prepaymentId:'',displayLabel:'Sammelzahlung',egonPercent:70,invoiceAllocations:parts};
 assert.equal((await request('man-tge/rows/id-one','PATCH',body)).status,200);
 payload.rows=[{...movement,label:'Updated bank text'}, {...movement,id:'id-two'}];assert.equal(await sync(),2);assert.equal(await sync(),2);
 const saved=(await rows()).find(r=>r.id==='id-one');
 assert.deepEqual(saved.invoiceAllocations,parts);assert.equal(saved.displayLabel,'Sammelzahlung');assert.equal(saved.egonPercent,70);
 assert.equal((await request('man-tge/rows/id-one','PATCH',body)).status,409);
 assert.equal((await request('man-tge/rows/id-one','PATCH',{...body,previous:saved,invoiceAllocations:[parts[0],{...parts[1],amountMinor:4000}]})).status,400);
 assert.deepEqual((await rows()).find(r=>r.id==='id-one'),saved);
 const blocked=await request('files/a/trash','POST',{restore:false,version:1});assert.equal(blocked.status,400);assert.match((await blocked.json()).error,/Sammelzahlung/);
 assert.ok((await store.read()).files.some(f=>f.id==='a'));
});
