'use strict';
// Explicit local demo only: synthetic appointment, no mail, no external calendar.
const express=require('express'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {createStore}=require('../kristermin-core');
const {registerKristermin}=require('../kristermin-routes');
(async()=>{
 const port=4318,origin=`http://localhost:${port}`,dir=fs.mkdtempSync(path.join(os.tmpdir(),'kristermin-preview-'));
 const config={enabled:true,credentialKey:crypto.randomBytes(32).toString('hex'),getExternalBusy:async()=>[],weeklyAvailability:Object.fromEntries(['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d=>[d,[['08:00','18:00']]]))};
 const store=createStore({config});
 const start=new Date();start.setUTCDate(start.getUTCDate()+2);start.setUTCHours(10,0,0,0);
 const created=await store.createAppointment({serviceId:'showroom',start:start.toISOString(),customer:{name:'Demo Kundin',email:'demo@example.invalid'}});
 const app=express();app.use(express.json({limit:'22mb'}));
 // This explicit loopback-only demo has synthetic data and no delivery adapter.
 registerKristermin(app,{store,dataDir:dir,publicBaseUrl:origin,requireAdmin:()=>true,calendar:{busy:async()=>[],reschedule:async({id,start})=>store.reschedule(id,start),cancel:async({id,details})=>store.cancel(id,details)}});
 app.listen(port,'127.0.0.1',()=>console.log(JSON.stringify({url:origin+'/kundenportal/termin',number:created.appointment.number,password:created.password,demo:true})));
})().catch(e=>{console.error(e.message);process.exitCode=1;});
