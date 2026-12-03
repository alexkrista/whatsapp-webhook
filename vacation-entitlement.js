"use strict";

function months(value) {
  const n=Number(value);
  return Number.isFinite(n)?Math.max(0,Math.floor(n)):0;
}

const {schedule} = require("./monthly-payroll-model");
const eightHourModels = new Set(["office-dunja","office-geri","office-judith"]);
const fullDayMinutes = 480;
const vacationRuleForModel = modelId => eightHourModels.has(modelId)
  ? "Urlaub in 8-Stunden-Tagen. Jahresanspruch = 25 bzw. 30 Tage × Anstellungsgrad. Monatsgutschrift = Jahresanspruch ÷ 12. Abzug = gebuchte Urlaubsstunden ÷ 8 (höchstens das Tagessoll)."
  : "";

function vacationBasis(employee, asOf, models = []) {
  if (asOf < "2026-11-01" || !eightHourModels.has(employee.worktimeModelId)) {
    return {unit:"workday", factor:1};
  }
  const monday = new Date(asOf + "T12:00:00Z");
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay()+6)%7);
  const shifts = [];
  for (let offset=0; offset<7; offset++) {
    const day = new Date(monday);
    day.setUTCDate(day.getUTCDate()+offset);
    const minutes = schedule(models,employee,day.toISOString().slice(0,10)).targetMinutes;
    if (minutes>0) shifts.push(minutes);
  }
  const weekMinutes = shifts.reduce((sum, minutes)=>sum+minutes,0);
  const percent = employee.employmentPercent ?? employee.employmentPercentage ?? employee.workPercent;
  const factor = percent != null && percent !== "" && Number.isFinite(Number(percent)) && Number(percent)>=0
    ? Number(percent)/100 : weekMinutes ? weekMinutes/(5*fullDayMinutes) : null;
  return {unit:"eightHourDay", factor, averageWorkdayMinutes:shifts.length ? weekMinutes/shifts.length : null};
}

function vacationDebit(targetMinutes, leaveMinutes, unit) {
  if (!(targetMinutes>0) || !(leaveMinutes>0)) return 0;
  return Math.min(leaveMinutes,targetMinutes)/(unit==="eightHourDay" ? fullDayMinutes : targetMinutes);
}

function vacationEntitlement(employee, asOf, basis = vacationBasis(employee,asOf)) {
  const entry=String(employee.employmentStart||"");
  if(!/^\d{4}-\d{2}-\d{2}$/.test(entry)||entry>asOf)return null;
  const [year,month,day]=entry.split("-").map(Number);
  const entryDate=new Date(entry+"T12:00:00Z");
  if(!Number.isFinite(+entryDate)||entryDate.toISOString().slice(0,10)!==entry)return null;
  const overFive=employee.vacationPriorServiceOverFive??(employee.vacationPriorServiceConfirmed===true&&months(employee.vacationPriorServiceMonths)>60);
  const priorMonths=overFive===true?60:0;
  const eligibleMonths=year*12+month-1+300-priorMonths;
  const eligibleYear=Math.floor(eligibleMonths/12);
  const eligibleMonth=eligibleMonths%12;
  const eligibleDay=Math.min(day,new Date(Date.UTC(eligibleYear,eligibleMonth+1,0)).getUTCDate());
  const eligibleFrom=new Date(Date.UTC(eligibleYear,eligibleMonth,eligibleDay)).toISOString().slice(0,10);
  if (basis.factor==null) return null;
  const fullTimeDays=asOf>=eligibleFrom?30:25;
  const annualDays=fullTimeDays*basis.factor;
  return {entry,eligibleFrom,unit:basis.unit,fullTimeDays,employmentPercent:basis.factor*100,annualDays,monthlyDays:annualDays/12};
}
module.exports={months,vacationEntitlement,vacationBasis,vacationDebit,vacationRuleForModel};
