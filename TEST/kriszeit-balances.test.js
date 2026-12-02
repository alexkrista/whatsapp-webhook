"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {calculate,weeklySurcharges}=require("../kriszeit-balances");
const employee={id:"cathrin",personnelNumber:"276"};
test("approved October balances and November opening are preserved for every employee",()=>{
  for(const [pnr,time,vacation] of [[60,817,38.33],[384,30.65,7.77],[26,41.18,5.12],[276,50.61,8.17],[18,5.50,4.08],[39,-1.28,0],[139,55.84,5.09],[54,0,7.50],[14,69.05,19.06],[402,3.23,3.17],[20,1.67,0]]){
    const e={id:String(pnr),personnelNumber:String(pnr)};
    const oct=calculate(e,"2026-10",[],{},null,null);
    assert.equal(oct.newTime,time);assert.equal(oct.newVacation,vacation);
    const nov=calculate(e,"2026-11",[],{balanceMinutes:0},{monthlyDays:25/12},null);
    assert.equal(nov.openingTime,time);assert.equal(nov.openingVacation,vacation);
  }
});
test("vacation accrues monthly without resetting on anniversary; corrections and transfers remain separate",()=>{
  const adjustment={employeeId:"cathrin",month:"2026-11",kind:"correction",timeHours:1,vacationDays:-.5};
  const transfer={employeeId:"cathrin",from:"2026-11-01",type:"monthly_transfer",minutes:120,note:"Umbuchung Zeitkonto in ZA alt"};
  const nov=calculate(employee,"2026-11",[],{balanceMinutes:180,vacation:.5},{monthlyDays:25/12},{z10:5,z50:2},[adjustment],[transfer]);
  assert.equal(nov.premiumHours,1.5);assert.equal(nov.newTime,54.11);assert.equal(nov.transferTime,-2);assert.equal(nov.correctionTime,1);
  assert.ok(Math.abs(nov.newVacation-(8.17+25/12-1))<1e-10);
  const dec=calculate(employee,"2026-12",[{employeeId:"cathrin",month:"2026-11",report:{balances:nov}}],{balanceMinutes:0,vacation:0},{monthlyDays:2.5},null);
  assert.equal(dec.openingTime,nov.newTime);assert.equal(dec.openingVacation,nov.newVacation);
  assert.equal(dec.newVacation,nov.newVacation+2.5);
  assert.equal(calculate(employee,"2026-12",[],{},null,null).newTime,null);
});
test("calendar-week thresholds allocate only the in-month increment, never duplicate a prior month",()=>{
  const days=[{date:"2026-10-26",minutes:2400},{date:"2026-10-31",minutes:240},{date:"2026-11-01",minutes:180},{date:"2026-11-02",minutes:600}];
  assert.deepEqual(weeklySurcharges(days,"2026-10-01","2026-10-31"),{z10:4,z50:0});
  assert.deepEqual(weeklySurcharges(days,"2026-11-01","2026-11-30"),{z10:1,z50:2});
});
test("November ZA without a code never increases the paid attendance",()=>{
  const {isPaidSegment}=require("../monthly-payroll-model");
  for(const [paid,goal,count,delta] of [[3978,4032,5,-54],[6647,7875,4,-1228],[9877,9828,2,49]]){
    const rows=[{type:"work",minutes:paid},...Array(count).fill({type:"up",reason:"Zeitausgleich",minutes:30})];
    const balanceMinutes=rows.filter(isPaidSegment).reduce((sum,row)=>sum+row.minutes,0)-goal;
    assert.equal(balanceMinutes,delta);
    assert.equal(calculate({},"2026-11",[],{balanceMinutes},null,null).monthTime,delta/60);
  }
  assert.ok(isPaidSegment({type:"up",reason:"Werkstatt"}));
  assert.equal(isPaidSegment({type:"up",absenceType:"za"}),false);
  assert.equal(isPaidSegment({type:"up",unproductiveCode:"930"}),false);
});
test("weekly surcharge bases and added credit have distinct units",()=>{
  for(const [minutes,expected10,expected50,credit] of [[2400,0,0,0],[2700,5,0,.5],[2701,5,1/60,.5+1/120],[2820,5,2,1.5]]){
    const bases=weeklySurcharges([{date:"2026-11-06",minutes}],"2026-11-01","2026-11-30");
    assert.deepEqual(bases,{z10:expected10,z50:expected50});
    assert.equal(calculate(employee,"2026-11",[],{balanceMinutes:0},null,bases).premiumHours,credit);
  }
});
test("Teilzeiturlaub in 8-Stunden-Tagen, einschließlich des ersten Übertrags",()=>{
  const {vacationBasis,vacationEntitlement,vacationDebit}=require("../vacation-entitlement");
  const judith={id:"j",personnelNumber:"54",worktimeModelId:"office-judith",employmentStart:"2015-01-01",employmentPercent:50};
  const models=[{id:"office-judith",blocks:{finkTarget:{rows:[
    {days:[1,5],from:"08:00",to:"16:00"},{days:[2],from:"08:00",to:"12:00"}]}}}];
  const basis=vacationBasis(judith,"2026-11-30",models);
  const leave=vacationEntitlement(judith,"2026-11-30",basis);
  assert.equal(leave.annualDays,12.5);
  assert.equal(vacationEntitlement({...judith,employmentStart:"1990-01-01"},"2026-11-30",basis).annualDays,15);
  assert.deepEqual([480,240,480,0].map(min=>vacationDebit(min,min,basis.unit)),[1,.5,1,0]);
  assert.equal(vacationDebit(480,120,basis.unit),.25);
  const november=calculate(judith,"2026-11",[],{vacation:2.5},leave,null,[],[],basis);
  assert.equal(november.openingVacation,6.25);
  const closure={employeeId:"j",month:"2026-11",report:{balances:november}};
  assert.equal(calculate(judith,"2026-12",[closure],{},leave,null,[],[],basis).openingVacation,november.newVacation);
  const oldAdjustment={employeeId:"j",month:"2026-11",kind:"correction",vacationDays:1.5};
  const newAdjustment={...oldAdjustment,kind:"transfer",vacationUnit:basis.unit};
  const adjusted=calculate(judith,"2026-11",[],{},leave,null,[oldAdjustment,newAdjustment],[],basis);
  assert.equal(adjusted.correctionVacation,1.25);
  assert.equal(adjusted.transferVacation,1.5);
  const standard=vacationBasis({...judith,worktimeModelId:"office-bettina"},"2026-11-30",models);
  assert.equal(vacationEntitlement(judith,"2026-11-30",standard).annualDays,25);
  assert.equal(vacationDebit(192,192,standard.unit),1);
  assert.equal(vacationDebit(192,96,standard.unit),.5);
});
test("nur das bestätigte Schulungsmuster vom 17.11. entspricht 7:48 Sollzeit",()=>{
  const {isConfirmedTrainingTemplate}=require("../monthly-payroll-model");
  const training=[["08:00","09:00"],["09:15","12:00"],["12:30","17:30"]]
    .map(([from,to])=>({type:"up",reason:"Schulung extern",from,to}));
  assert.equal(isConfirmedTrainingTemplate(training),true);
  assert.equal(isConfirmedTrainingTemplate([...training.slice(0,2),{...training[2],reason:"Büro"}]),false);
});
