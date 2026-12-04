"use strict";

const assert=require("node:assert/strict");
const test=require("node:test");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const {staffingPreview}=require("../contract-staffing");

test("two contract windows count the overlap once, skip holidays and honor bookings",()=>{
  const body={
    net:6000,rate:75,material:25,dailyHours:8,employeeIds:["a","b"],
    windows:[{label:"16a",from:"2027-04-05",to:"2027-04-25"},{label:"16b",from:"2027-04-19",to:"2027-05-16"}]
  };
  const ctx={
    employees:[{id:"a",name:"Anna"},{id:"b",name:"Bernd"}],jobId:"x",today:"2026-12-04",
    holidays:new Set(["2027-05-06"]),
    assignments:[{employeeId:"a",date:"2027-04-05"}],
    workSchedule:()=>({from:"07:00",minutes:480}),employeeAvailable:()=>true
  };
  const plan=staffingPreview(body,ctx);
  assert.equal(plan.weekDays,29);
  assert.equal(plan.effectiveRate,100);
  assert.equal(plan.targetMinutes,3600);
  assert.equal(plan.personDays,7.5);
  assert.equal(plan.remaining,0);
  assert.ok(plan.planned.some(r=>r.note==="16a / 16b"));
  assert.ok(plan.planned.some(r=>r.note==="16b"));
  assert.ok(!plan.planned.some(r=>r.date==="2027-05-06" || (r.date==="2027-04-05"&&r.employeeId==="a")));
  assert.equal(new Set(plan.planned.map(r=>r.date+"|"+r.employeeId)).size,plan.planned.length);
  assert.equal(staffingPreview({...body,net:100000},ctx).remaining>0,true);
  assert.throws(()=>staffingPreview({...body,rate:0},ctx),/Stundensatz/);
});

test("Bludenz document opens with both derived sections and contractual net amount",()=>{
  const context={window:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../public/ui/contract-planning.js"),"utf8"),context);
  const doc="Beginn KW 14/2027\nFertigstellung KW 19/2027\nAuftragssumme ermäßigt - 2% 72.269,32\n78025 Alte Landstraße 16A+B\nBauablaufplan | Atelier Ender · Architektur | 03.12.2026";
  const {windowsIn,netIn}=context.window.KristaContractPlanning;
  assert.equal(netIn(doc),72269.32);
  assert.deepEqual(JSON.parse(JSON.stringify(windowsIn(doc))).map(r=>[r.from,r.to]),[["2027-04-05","2027-04-25"],["2027-04-19","2027-05-16"]]);
});
