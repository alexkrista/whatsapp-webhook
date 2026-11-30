'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {credentialKey,whatsappReady}=require('../kristermin-runtime');
test('credential key survives restart on persistent volume',t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kt-key-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const a=credentialKey(dir);assert.equal(a.length,64);assert.equal(credentialKey(dir),a);});
test('WhatsApp is enabled only with all required approved templates',()=>{assert.equal(whatsappReady({}),false);const all=Object.fromEntries(['booked','reminder','cancelled','rescheduled'].map(k=>[k,{status:'APPROVED',name:k,language:'de'}]));assert.equal(whatsappReady(all),true);all.reminder.status='PENDING';assert.equal(whatsappReady(all),false);});
