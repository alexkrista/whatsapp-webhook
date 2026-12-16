'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const marker='[FINANCE_APPROVAL]';
function fail(status,msg){throw Object.assign(Error(msg),{status})}
function saveDecision(file,b){
 const tasks=JSON.parse(fs.readFileSync(file,'utf8'));const t=tasks.find(t=>String(t.id)===String(b.taskId));
 if(!t||t.creatorId!=='brain-finance'||!String(t.reminder).startsWith(marker))fail(404,'Rechnungsaufgabe fehlt.');
 if(t.status==='done'||t.reminder!==b.expectedReminder)fail(409,'Rechnung inzwischen geaendert. Bitte neu laden.');
 const meta=Object.fromEntries(t.reminder.slice(marker.length).split(';').filter(x=>x.includes('=')).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),decodeURIComponent(x.slice(i+1))]}));
 const gross=Number(meta.amount),decision=b.decision,reason=String(b.reason||'').trim();
 if(meta.source!=='KRISTINE'||!/^kristine:\d+$/.test(meta.id)||!Number.isFinite(gross)||gross<0)fail(400,'Rechnungsdaten ungueltig.');
 if(!['approved','reduced','blocked'].includes(decision))fail(400,'Entscheidung ungueltig.');
 const deduction=decision==='reduced'?Math.round(Number(b.deduction)*100)/100:0;
 if(decision==='reduced'&&(!Number.isFinite(deduction)||deduction<=0||deduction>=gross||!reason))fail(400,'Kuerzung ungueltig.');
 if(decision==='blocked'&&!reason)fail(400,'Sperrgrund fehlt.');
 Object.assign(meta,{decision,mode:decision==='reduced'?(b.mode==='percent'?'percent':'absolute'):'',deduction:deduction.toFixed(2),approved:(decision==='blocked'?0:gross-deduction).toFixed(2),reason:decision==='approved'?'':reason});
 const keys=['source','id','doc','invoice','amount','currency','decision','mode','deduction','approved','reason'];
 const reminder=marker+keys.map(k=>k+'='+encodeURIComponent(meta[k]??'')).join(';');if(reminder.length>500)fail(400,'Begruendung zu lang.');
 Object.assign(t,{reminder,status:decision==='blocked'?'open':'done',completedAt:decision==='blocked'?null:new Date().toISOString()});
 const tmp=file+'.'+crypto.randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(tasks,null,2),'utf8');fs.renameSync(tmp,file)}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}return t;
}
module.exports={saveDecision};
