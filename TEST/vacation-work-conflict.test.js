"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs/promises"),os=require("node:os"),path=require("node:path"),test=require("node:test");
const {registerKristine}=require("../kristine");
test("work plus planned vacation is not double counted; choice required, and work is preserved",async()=>{
 const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),"vacation-conflict-")),root=path.join(dataDir,"_kristine");await fs.mkdir(root);
 const id="edi",date="2026-12-14",employee={id,name:"Edi",employmentStart:"2020-01-01",worktimeModelId:"test-40h"};
 const write=(file,value)=>fs.writeFile(path.join(root,file),JSON.stringify(value));
 const events=[{employeeId:id,date,type:"start",at:"07:00",jobId:"26080"},{employeeId:id,date,type:"ende",at:"12:00",jobId:"26080"}];
 const plan=[{id:"plan",employeeId:id,date,cardType:"urlaub",jobId:"__urlaub__",jobName:"Urlaub"}];
 await write("time-events.json",events);await write("assignments.json",plan); await fs.mkdir(path.join(dataDir,"_system")); await fs.writeFile(path.join(dataDir,"_system","worktime-models.json"),JSON.stringify([{id:"test-40h",blocks:{finkTarget:{rows:[{days:[1,2,3,4,5],from:"07:00",to:"15:00"}]}}}]));
 const routes=new Map(),app={};for(const method of ["get","post","put","patch","delete"])app[method]=(route,handler)=>routes.set(method.toUpperCase()+" "+route,handler);
 const instance=registerKristine(app,{dataDir,publicDir:dataDir,requireAdmin:()=>true,readEmployees:async()=>[employee]});await instance.startupReady;
 const call=async(name,body={},query={})=>{const res={statusCode:200,status(code){this.statusCode=code;return this},json(body){this.body=body;return this}};await routes.get(name)({params:{employeeId:id,date},body,query},res);return res};
 const checks={times:true,regie:true,close:true,diet:true,fl:true,ch:true};
 try {
  let res=await call("GET /kristine/api/day-control/:date");assert.equal(res.statusCode,200);assert(res.body.items[0].vacationConflict);assert.equal(res.body.items[0].totals.absence,0);assert(res.body.items[0].totals.work>0);
  res=await call("GET /kristine/api/day-release/:employeeId/:date");const conflict=res.body.vacationConflict;assert(conflict);assert.equal(conflict.decision,"");
  res=await call("PUT /kristine/api/day-release/:employeeId/:date",{reviewer:"Bettina",checks});assert.equal(res.statusCode,409);
  res=await call("PUT /kristine/api/day-release/:employeeId/:date",{reviewer:"Bettina",checks,vacationDecision:"both",vacationSignature:conflict.signature});assert.equal(res.statusCode,409);
  res=await call("PUT /kristine/api/day-release/:employeeId/:date",{reviewer:"Bettina",checks,vacationDecision:"work",vacationSignature:conflict.signature});assert.equal(res.statusCode,200,JSON.stringify(res.body));assert.equal(res.body.release.vacationResolution.choice,"work");
  res=await call("GET /kristine/api/monthly-days/:employeeId",{}, {from:date,to:date});assert.equal(res.statusCode,200);assert.equal(res.body.days[0].vacationDays,0);assert(res.body.days[0].workingMinutes>0);
  await write("assignments.json",[]);
  res=await call("GET /kristine/api/monthly-days/:employeeId",{}, {from:date,to:date});assert.equal(res.statusCode,200);assert.equal(res.body.days[0].vacationDays,0);assert.equal(res.body.days[0].vacationConflict,null);assert(res.body.days[0].workingMinutes>0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,"time-events.json"),"utf8")),events);
  const both=[events[0],{employeeId:id,date,type:"up",at:"12:00",reason:"Urlaub",unproductiveCode:"900",absenceType:"urlaub"},{employeeId:id,date,type:"ende",at:"13:00"}];
  await write("time-events.json",both);
  res=await call("GET /kristine/api/day-release/:employeeId/:date");
  const actualConflict=res.body.vacationConflict;assert(actualConflict);assert(actualConflict.canBoth);assert.equal(res.body.release.released,false);
  res=await call("GET /kristine/api/monthly-days/:employeeId",{}, {from:date,to:date});assert.equal(res.body.days[0].vacationDays,0);assert(res.body.days[0].workingMinutes>0);
  res=await call("PUT /kristine/api/day-release/:employeeId/:date",{reviewer:"Bettina",checks,vacationDecision:"work",vacationSignature:conflict.signature});assert.equal(res.statusCode,409);
  res=await call("PUT /kristine/api/day-release/:employeeId/:date",{reviewer:"Bettina",checks,vacationDecision:"work",vacationSignature:actualConflict.signature});assert.equal(res.statusCode,200);
  res=await call("GET /kristine/api/monthly-days/:employeeId",{}, {from:date,to:date});assert.equal(res.body.days[0].vacationDays,0);assert(res.body.days[0].workingMinutes>0);
  res=await call("PUT /kristine/api/day-release/:employeeId/:date",{reviewer:"Bettina",checks,vacationDecision:"both",vacationSignature:actualConflict.signature});assert.equal(res.statusCode,200,JSON.stringify(res.body));
  res=await call("GET /kristine/api/monthly-days/:employeeId",{}, {from:date,to:date});assert.equal(res.statusCode,200);assert(res.body.days[0].vacationDays>0);assert(res.body.days[0].workingMinutes>0);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,"time-events.json"),"utf8")),both);

 }finally{await fs.rm(dataDir,{recursive:true,force:true})}
});
