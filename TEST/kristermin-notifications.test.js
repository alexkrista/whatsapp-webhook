'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {messageFor,createSender}=require('../kristermin-notifications');
const appointment={number:'KT-TEST',serviceName:'Fachberatung',start:'2026-12-05T10:00:00Z'};
const store={get:async()=>appointment,credentials:async()=>({number:'KT-TEST',password:'test-password'})};
test('Vortagsmail enthält Zugangsdaten, keine Upload-Links',async()=>{
 const m=await messageFor({appointmentId:'a',kind:'documents',recipient:'customer',channel:'email'},{store});
 assert.match(m.text,/test-password/);assert.match(m.text,/Fotos oder Pläne/);assert.doesNotMatch(m.text,/https?:|href=/);
});
test('WhatsApp enthält kein Passwort',async()=>{
 const m=await messageFor({appointmentId:'a',kind:'reminder',recipient:'customer',channel:'whatsapp'},{store});assert.doesNotMatch(m.text,/test-password/);
});
test('Anbieterabsage enthält Entschuldigung und freie Ersatztermine',async()=>{
 const m=await messageFor({appointmentId:'a',kind:'cancelled',recipient:'customer',channel:'email',actor:'provider',reason:'Ich bin verhindert.'},{store,slots:async()=>[{start:'2026-12-07T10:00:00Z'}]});assert.match(m.text,/Es tut uns leid/);assert.match(m.text,/7. Dezember/);assert.match(m.text,/nicht reserviert/);
});
test('Kalenderausfall verhindert Absagebestätigung nicht',async()=>{
 const m=await messageFor({appointmentId:'a',kind:'cancelled',recipient:'customer',channel:'email',actor:'provider'},{store,slots:async()=>{throw Error('offline')}});assert.match(m.text,/kontaktieren/);
});
test('SMTP ohne Annahme wird nicht als versendet behandelt',async()=>{
 const send=createSender({sendMail:async()=>null});await assert.rejects(send({kind:'reminder',recipient:'provider',channel:'email',contact:'a@example.com',id:'x'},{store}),/nicht angenommen/);
});
