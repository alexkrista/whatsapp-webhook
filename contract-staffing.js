"use strict";

const dayMs=86400000;
function isoDay(value){
  if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
  const time=Date.parse(value+"T00:00:00Z");
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value?time:null;
}

function readWindows(rows){
  if(!Array.isArray(rows)||!rows.length||rows.length>20)throw Error("Bitte mindestens ein Zeitfenster eintragen.");
  return rows.map(({label,from,to})=>{
    const start=isoDay(from),end=isoDay(to);
    if(start===null||end===null||end<start||end-start>366*dayMs)throw Error("Zeitfenster prüfen (maximal ein Jahr).");
    return {label:String(label||"Ausführung").trim().slice(0,100),start,end};
  });
}

function staffingPreview(body, {employees, assignments, holidays, workSchedule, employeeAvailable, isClosed=()=>false, jobId, today}){
  const net=Number(body.net),material=Number(body.material),rate=Number(body.rate),dailyHours=Number(body.dailyHours);
  if(![net,material,rate,dailyHours].every(Number.isFinite)||net<=0||material<0||material>=100||rate<=0||dailyHours<=0||dailyHours>12)
    throw Error("Bitte Nettobetrag, Stundensatz, Materialanteil und Stunden pro Person prüfen.");
  const windows=readWindows(body.windows);
  const selected=new Set(Array.isArray(body.employeeIds)?body.employeeIds.map(String):[]);
  const team=employees.filter(e=>selected.has(String(e.id||e.employeeId)));
  if(team.length!==selected.size||team.length>30)throw Error("Bitte die Mannschaft aus der Mitarbeiterauswahl wählen.");
  const projectedDays=new Map();
  for(const window of windows){
    for(let n=window.start;n<=window.end;n+=dayMs){
      const day=new Date(n),date=day.toISOString().slice(0,10),weekday=day.getUTCDay();
      if(date<today||weekday===0||weekday===6||holidays.has(date)||isClosed(date))continue;
      if(!projectedDays.has(date))projectedDays.set(date,new Set());
      projectedDays.get(date).add(window.label);
    }
  }
  const dates=[...projectedDays.keys()].sort();
  const labor=net*(1-material/100),targetMinutes=Math.ceil(labor/rate*60-1e-8),perDay=Math.round(dailyHours*60);
  const neededPeople=dates.length?Math.ceil(targetMinutes/(dates.length*perDay)):null;
  const planned=[],blocked=[],slots=[];
  for(const date of dates){
    for(const employee of team){
      const id=String(employee.id||employee.employeeId),name=String(employee.name||employee.employeeName||id);
      if(!employeeAvailable(employee,date))continue;
      const schedule=workSchedule(employee,date);
      if(!schedule?.minutes)continue;
      if(assignments.some(row=>String(row.employeeId)===id&&row.date===date)){
        blocked.push({date,name});
        continue;
      }
      const [hour,minute]=schedule.from.split(":").map(Number),start=hour*60+minute;
      const capacity=Math.min(schedule.minutes,perDay,1439-start);
      if(capacity>0)slots.push({id,name,date,start,from:schedule.from,capacity});
    }
  }
  const totalCapacity=slots.reduce((total,row)=>total+row.capacity,0);
  const target=Math.min(totalCapacity,targetMinutes);
  let cumulative=0,allocated=0;
  for(const slot of slots){
    cumulative+=slot.capacity;
    const minutes=Math.floor(target*cumulative/totalCapacity)-allocated;
    if(minutes<1)continue;
    const end=slot.start+minutes,to=`${String(Math.floor(end/60)).padStart(2,"0")}:${String(end%60).padStart(2,"0")}`;
    planned.push({employeeId:slot.id,employeeName:slot.name,date:slot.date,from:slot.from,to,hours:minutes/60,jobId,note:[...projectedDays.get(slot.date)].join(" / ")});
    allocated+=minutes;
  }
  const remaining=targetMinutes-allocated;
  return {labor,effectiveRate:rate/(1-material/100),targetMinutes,personDays:targetMinutes/perDay,weekDays:dates.length,neededPeople,remaining,planned,blocked};
}

module.exports={staffingPreview};
