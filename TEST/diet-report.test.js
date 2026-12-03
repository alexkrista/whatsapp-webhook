"use strict";

const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const os=require("node:os");
const path=require("node:path");
const vm=require("node:vm");
const {registerKristine}=require("../kristine");

test("diary shows strict six-hour cutoff, office work, absences and saved rules",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"diet-report-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,"_kristine");
  await fs.mkdir(root);
  const event=(day,at,type,extra={})=>({employeeId:"alex",date:"2026-11-"+day,at,type,...extra});
  await fs.writeFile(path.join(root,"time-events.json"),JSON.stringify([
    event("02","07:00","up",{reason:"Büro",unproductiveCode:"022"}),event("02","13:00","ende"),
    event("03","07:00","start"),event("03","09:00","pause"),event("03","09:15","weiter"),event("03","13:16","ende"),
    event("04","07:00","up",{reason:"Zeitausgleich",unproductiveCode:"930"}),event("04","14:00","ende"),
  ]));
  const routes=new Map(),app={};
  for(const method of ["get","post","put","patch","delete"])app[method]=(route,handler)=>routes.set(method+" "+route,handler);
  const api=registerKristine(app,{dataDir:dir,publicDir:dir,requireAdmin:(req,res)=>{if(req.admin)return true;res.status(403).json({});return false;},
    readEmployees:async()=>[{id:"alex",name:"Alexander Krista",worktimeModelId:"office-alex"}]});
  await api.startupReady;
  const call=async(method,route,body={},admin=true)=>{
    const res={statusCode:200,status(code){this.statusCode=code;return this;},json(data){this.body=data;return this;}};
    await routes.get(method+" /kristine/api/"+route)({query:{from:"2026-11-02",to:"2026-11-04"},body,admin},res);
    return res;
  };
  const report=async()=>(await call("get","diet-report")).body.employees[0].rows;
  const rows=await report();
  assert.deepEqual(rows.map(row=>row.taggeld),[0,1,0]);
  assert.match(rows[0].reason,/Zu wenig Stunden.*6:00/);
  assert.match(rows[1].reason,/erfüllt.*6:01/);
  assert.equal(rows[2].reason,"Zeitausgleich");
  assert.equal(rows[1].dietEmployee,1);
  assert.equal((await call("put","diet-rules",{},false)).statusCode,403);
  const {rules}=(await call("get","diet-rules")).body;
  rules.employee6[0].strict=false;
  assert.equal((await call("put","diet-rules",{rules})).statusCode,200);
  assert.equal((await report())[0].taggeld,1);
  assert.equal((await call("put","diet-rules",{rules:{}})).statusCode,400);
});

test("calendar month follows the selected day and the PDF prints reason and final count",async()=>{
  const src=await fs.readFile(path.join(__dirname,"../public/kristool-preview/kristool.js"),"utf8");
  const controls={dietFrom:{},dietTo:{}};
  let html;
  const popup={document:{open(){},write(value){html=value;},close(){}},focus(){}};
  const context={state:{activeDate:"2026-11-27"},$:(id)=>controls[id],popup,shortDate:String,setTimeout(){},
    data:{from:"2026-11-01",to:"2026-11-30",employees:[{employeeName:"Alex",dailyAllowanceModel:"employee6",rows:[
      {date:"2026-11-02",reason:"Regel erfüllt",taggeld:1},{date:"2026-11-03",reason:"Zeitausgleich",taggeld:0}
    ]}]}};
  vm.runInNewContext(src.slice(src.indexOf("function dietReportDate"),src.indexOf("let dietRuleSettings"))+
    '\nselectDietPeriod("month");dietPrintReport(data,{popup,mode:"detail"});',context);
  assert.equal(controls.dietFrom.value,"2026-11-01");
  assert.equal(controls.dietTo.value,"2026-11-30");
  assert.match(html,/Regel erfüllt<\/td>.*<td>1<\/td>/);
  assert.match(html,/Zeitausgleich/);
});

test("the archive PDF has a separate page for each employee and handles BUAK",async()=>{
  const {createRuleSheet}=require("../kriszeit-rule-sheet");
  const {defaults}=require("../diet-rules");
  const {PDFDocument}=require("pdf-lib");
  const pdf=await createRuleSheet({date:"2026-12-03",rules:defaults,people:[
    {name:"Judith Krista",number:"54",dietGroup:"none",week:[480,240,0,0,480,0,0],
     entitlement:{unit:"eightHourDay",annualDays:12.5,monthlyDays:12.5/12,fullTimeDays:25,employmentPercent:50}},
    {name:"Mitarbeiter BUAK",number:"20",dietGroup:"buak",buak:true}
  ]});
  assert.equal((await PDFDocument.load(pdf)).getPageCount(),2);
});
