'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');const os=require('node:os');const crypto=require('node:crypto');
const {archiveEtermin,monthWindows,safeOutput}=require('../tools/kristermin-archive-etermin');
async function temp(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'kristermin-archive-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;}
test('explicit month ranges are bounded and preserve boundary day overlap',()=>{
  assert.deepEqual(monthWindows('2026-01-15','2026-03-10'),[{start:'2026-01-15',end:'2026-02-01'},{start:'2026-02-01',end:'2026-03-01'},{start:'2026-03-01',end:'2026-03-10'}]);assert.throws(()=>monthWindows(undefined,'2026-03-10'));assert.throws(()=>monthWindows('2026-02-31','2026-03-10'));assert.throws(()=>monthWindows('2026-03-11','2026-03-10'));
});
test('archive saves raw data with verifiable SHA256 hashes and no PII in manifest',async t=>{
  const root=await temp(t),calls=[];const client={listCalendars:async()=>[{CalendarID:123,CalendarName:'Private Calendar'}],listServices:async()=>[{ServiceID:9,Service:'Private Service'}],listAppointments:async q=>{calls.push(q);return [{ExternalID:'same-id',Email:'private@example.test',CalendarID:123}];}};
  const {directory,manifest}=await archiveEtermin({client,output:path.join(root,'archive'),from:'2026-01-15',to:'2026-03-10'});
  assert.equal(manifest.complete,true);assert.equal(manifest.files.length,5);assert.equal(calls.length,3);assert.equal(manifest.counts.rawAppointmentRows,3);assert.equal(manifest.counts.uniqueAppointmentIds,1);
  for(const file of manifest.files){const data=await fs.readFile(path.join(directory,file.name));assert.equal(crypto.createHash('sha256').update(data).digest('hex'),file.sha256);assert.equal(data.length,file.bytes);}
  const text=JSON.stringify(manifest);assert.ok(!text.includes('private@example.test'));assert.ok(!text.includes('Private Calendar'));assert.ok(!text.includes('same-id'));assert.ok((await fs.readFile(path.join(directory,manifest.files[2].name),'utf8')).includes('private@example.test'));
});
test('partial failure is recorded without exception contents and other exports continue',async t=>{
  const root=await temp(t);let calls=0;const client={listCalendars:async()=>[{CalendarID:123}],listServices:async()=>{throw Object.assign(Error('secret password'),{code:'ETERMIN_HTTP',status:502});},listAppointments:async()=>{calls++;return [];}};
  const {manifest}=await archiveEtermin({client,output:path.join(root,'partial'),from:'2026-01-01',to:'2026-02-01'});assert.equal(manifest.complete,false);assert.equal(calls,1);assert.equal(manifest.failures[0].code,'ETERMIN_HTTP');assert.ok(!JSON.stringify(manifest).includes('secret'));assert.equal(JSON.parse(await fs.readFile(path.join(root,'partial','manifest.json'),'utf8')).complete,false);
});
test('output must be fresh, absolute, and outside Git checkouts',async t=>{
  const root=await temp(t);await assert.rejects(safeOutput('relative-output'));await assert.rejects(safeOutput(root));const repo=path.join(root,'repo');await fs.mkdir(repo);await fs.writeFile(path.join(repo,'.git'),'gitdir: fake');await assert.rejects(safeOutput(path.join(repo,'nested','archive')),/outside any Git/);
});
test('missing external identities mark archive incomplete rather than claiming full success',async t=>{
  const root=await temp(t);const client={listCalendars:async()=>[{CalendarID:123}],listServices:async()=>[],listAppointments:async()=>[{Email:'private@example.test'}]};const {manifest}=await archiveEtermin({client,output:path.join(root,'missing'),from:'2026-01-01',to:'2026-01-02'});assert.equal(manifest.complete,false);assert.equal(manifest.failures[0].code,'APPOINTMENT_ID_MISSING');
});
