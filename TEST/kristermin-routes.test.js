'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const express=require('express');
const {registerKristermin}=require('../kristermin-routes');
const origin='https://protokoll.krista.at';
const prefix='/api/kristermin/portal';

async function fixture(t, extra={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kristermin-routes-'));
  const rows=new Map(['a','b'].map(id=>[id,{id,number:'TERM-'+id,serviceId:'showroom',serviceName:'Beratung',start:'2026-12-01T10:00:00.000Z',end:'2026-12-01T11:00:00.000Z',status:'booked',documents:[],password:'password-'+id}]));
  const calls=[];
  const store={
    get:async id=>rows.get(id),list:async()=>[...rows.values()],
    authenticate:async(number,password)=>[...rows.values()].find(row=>row.number===number&&row.password===password),
    setDocuments:async(id,input)=>{calls.push({kind:'documents',id,input});const row=rows.get(id);row.noDocuments=input.noDocuments;if(input.document)row.documents.push(input.document);},
    cancel:async(id,input)=>{calls.push({kind:'cancel',id,input});rows.get(id).status='cancelled';},
    availableSlots:async()=>[{start:'2026-12-02T10:00:00.000Z',end:'2026-12-02T11:00:00.000Z'}]
  };
  const app=express();app.use(express.json({limit:'24mb'}));
  const controller=registerKristermin(app,{dataDir:dir,store,publicBaseUrl:origin,requireAdmin:(_req,res)=>{res.status(403).json({ok:false});return false;},...extra});
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(async()=>{controller.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(dir,{recursive:true,force:true});});
  async function request(route,{method='GET',body,headers={}}={}) {
    const response=await fetch('http://127.0.0.1:'+server.address().port+prefix+route,{method,headers:{'Content-Type':'application/json',...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,headers:response.headers,data:await response.json()};
  }
  async function login(id='a') {
    const response=await request('/login',{method:'POST',headers:{Origin:origin},body:{number:'TERM-'+id,password:'password-'+id}});
    assert.equal(response.status,200);
    return {Cookie:response.headers.get('set-cookie').split(';')[0],Origin:origin,'X-CSRF-Token':response.data.csrf};
  }
  return {request,login,rows,calls,dir};
}

test('portal routes require authentication; login rejects a foreign origin and uses secure scoped cookies',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('/session')).status,401);
  assert.equal((await f.request('/documents',{method:'POST',headers:{Origin:origin},body:{files:[]}})).status,401);
  assert.equal((await f.request('/login',{method:'POST',headers:{Origin:'https://evil.invalid'},body:{number:'TERM-a',password:'password-a'}})).status,403);
  const r=await f.request('/login',{method:'POST',headers:{Origin:origin},body:{number:'TERM-a',password:'password-a'}});
  assert.equal(r.status,200);assert.equal(r.data.appointment.number,'TERM-a');assert.equal(r.data.appointment.password,undefined);
  const cookie=r.headers.get('set-cookie');for(const part of ['HttpOnly','Secure','SameSite=Strict','Path=/api/kristermin/portal'])assert.ok(cookie.includes(part));
  assert.equal(r.headers.get('cache-control'),'no-store');
});

test('mutations enforce CSRF and origin, and scope ignores a forged appointment id',async t=>{
  const f=await fixture(t), headers=await f.login();
  assert.equal((await f.request('/cancel',{method:'POST',headers:{Cookie:headers.Cookie,Origin:origin},body:{}})).status,403);
  assert.equal((await f.request('/cancel',{method:'POST',headers:{...headers,Origin:'https://evil.invalid'},body:{}})).status,403);
  assert.equal(f.calls.length,0);
  assert.equal((await f.request('/cancel',{method:'POST',headers,body:{id:'b',number:'TERM-b'}})).status,200);
  assert.equal(f.rows.get('a').status,'cancelled');assert.equal(f.rows.get('b').status,'booked');
  assert.equal((await f.request('/session',{headers})).data.appointment.number,'TERM-a');
});

test('uploads reject executable bytes despite a forged PDF MIME and extension',async t=>{
  const f=await fixture(t),headers=await f.login();
  const r=await f.request('/documents',{method:'POST',headers,body:{files:[{name:'plan.pdf',mime:'application/pdf',data:Buffer.from('<script>alert(1)</script>').toString('base64')}]}});
  assert.equal(r.status,400);assert.equal(f.calls.length,0);
  assert.equal(fs.existsSync(path.join(f.dir,'_system','kristermin','documents')),false);
});

test('uploads are validated as a batch before writes and stay in the authenticated appointment',async t=>{
  const f=await fixture(t),headers=await f.login();
  const pdf={name:'../../plan.pdf',mime:'application/pdf',data:Buffer.from('%PDF-1.4\nfixture').toString('base64')};
  const bad={name:'bad.png',mime:'image/png',data:Buffer.from('not an image').toString('base64')};
  assert.equal((await f.request('/documents',{method:'POST',headers,body:{files:[pdf,bad]}})).status,400);
  assert.equal(f.calls.length,0);
  const r=await f.request('/documents',{method:'POST',headers,body:{id:'b',files:[pdf]}});
  assert.equal(r.status,200);assert.equal(f.rows.get('a').documents.length,1);assert.equal(f.rows.get('b').documents.length,0);
  const doc=f.rows.get('a').documents[0];assert.ok(!/[\\/]/.test(doc.name));assert.ok(fs.existsSync(path.join(f.dir,'_system','kristermin','documents','a',doc.storedName)));
  assert.equal(r.data.appointment.documents[0].storedName,undefined);
});

test('logout revokes session and expiry prevents later access',async t=>{
  let now=0;const f=await fixture(t,{now:()=>now}),headers=await f.login();
  assert.equal((await f.request('/logout',{method:'POST',headers,body:{}})).status,200);
  assert.equal((await f.request('/session',{headers})).status,401);
  const second=await f.login();now=2*3600000+1;
  assert.equal((await f.request('/session',{headers:second})).status,401);
});

test('bad login attempts are rate limited and recover after the interval',async t=>{
  let now=0;const f=await fixture(t,{now:()=>now});
  const attempt=()=>f.request('/login',{method:'POST',headers:{Origin:origin},body:{number:'TERM-a',password:'incorrect'}});
  for(let i=0;i<10;i++)assert.equal((await attempt()).status,401);
  assert.equal((await attempt()).status,429);now=15*60000+1;assert.equal((await attempt()).status,401);
});

test('calendar integration absence never silently confirms a replacement',async t=>{
  const f=await fixture(t),headers=await f.login();
  assert.equal((await f.request('/slots',{headers})).status,503);
  assert.equal((await f.request('/reschedule',{method:'POST',headers,body:{start:'2026-12-02T10:00:00.000Z'}})).status,503);
  assert.equal(f.rows.get('a').start,'2026-12-01T10:00:00.000Z');
});
