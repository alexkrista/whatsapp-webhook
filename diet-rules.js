"use strict";

const groups = {
  employee6: "Angestellte",
  site6: "Baustellenmodell",
  maler: "Maler",
  buak: "BUAK"
};
const defaults = {
  employee6: [{minutes:360, strict:true, basis:"work", category:"employee6"}],
  site6: [{minutes:360, strict:false, basis:"site", category:"site6"}],
  maler: [{minutes:180, strict:true, basis:"site", category:"maler"}],
  buak: [
    {minutes:540, strict:false, basis:"site", category:"buak_gross"},
    {minutes:180, strict:false, basis:"site", category:"buak_klein"}
  ]
};
const categories = {
  employee6: "Angestellte", site6:"Angestellte", maler:"Maler",
  buak_gross:"Verputz groß", buak_klein:"Verputz klein"
};
const durationLabel = minutes => `${Math.floor(minutes/60)}:${String(minutes%60).padStart(2,"0")} Std.`;
const ruleLabel = rule => `${rule.basis==="work"?"Arbeitszeit":"Baustellenzeit"} ${rule.strict?">":"≥"} ${durationLabel(rule.minutes)}`;

function validateRules(value) {
  if(!value || typeof value!=="object")return null;
  const rules={};
  for(const key of Object.keys(groups)){
    const rows=value[key];
    if(!Array.isArray(rows)||rows.length>8)return null;
    rules[key]=[];
    for(const {minutes,strict,basis,category} of rows.filter(row=>row && typeof row==="object")){
      if(!Number.isInteger(minutes)||minutes<1||minutes>1440||typeof strict!=="boolean"||
         !["work","site"].includes(basis)||!Object.hasOwn(categories,category))return null;
      rules[key].push({minutes,strict,basis,category});
    }
    if(rules[key].length!==rows.length)return null;
  }
  return rules;
}

function evaluateDiet(rules, group, {workMinutes,siteMinutes}, override, absence) {
  const options=rules[group]||[];
  const measured=rule=>rule.basis==="work"?workMinutes:siteMinutes;
  const rule=options.find(entry=>entry.strict?measured(entry)>entry.minutes:measured(entry)>=entry.minutes);
  if(override==="0")return {taggeld:0,allowanceType:"",reason:"Manuell abgewählt"};
  if(override==="1")return {taggeld:1,allowanceType:rule?.category||(group==="buak"?"buak_klein":group==="none"?"maler":group),reason:"Manuell als Diät erfasst"};
  if(rule)return {taggeld:1,allowanceType:rule.category,reason:`${ruleLabel(rule)} erfüllt (${durationLabel(measured(rule))})`};
  if(absence&&!workMinutes)return {taggeld:0,allowanceType:"",reason:absence};
  if(!options.length)return {taggeld:0,allowanceType:"",reason:"Für diese Gruppe gilt keine Diätenregel"};
  const limits=options.map(entry=>`${ruleLabel(entry)}, erfasst ${durationLabel(measured(entry))}`);
  return {taggeld:0,allowanceType:"",reason:!workMinutes?"Keine Arbeitszeit erfasst":`Zu wenig Stunden (${limits.join(" / ")})`};
}

module.exports={groups,defaults,categories,ruleLabel,validateRules,evaluateDiet};
