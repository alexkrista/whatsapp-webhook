"use strict";
const fs=require('fs/promises'),path=require('path'),crypto=require('crypto');
function registerEmployeeDelivery(app,{dataDir,requireAdmin,publicDir,normalizeMaterial}){
 const file=path.join(dataDir,'_kristine','employee-deliveries.json');
 const read=async(p)=>{try{return JSON.parse(await fs.readFile(p,'utf8'))}catch(e){if(e.code==='ENOENT')return [];throw e}};
 const save=async(rows)=>{await fs.mkdir(path.dirname(file),{recursive:true});const tmp=file+'.tmp';await fs.writeFile(tmp,JSON.stringify(rows,null,2));await fs.rename(tmp,file)};
 const round=n=>Math.round((n+Number.EPSILON)*100)/100;
 const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=n=>Number(n).toLocaleString('de-AT',{style:'currency',currency:'EUR'});
 const employees=async()=>{const rows=[...await read(path.join(dataDir,'_system','employees.json')),...await read(path.join(dataDir,'_kristine','employees.json'))];return [...new Map(rows.filter(e=>e&&e.active!==false&&(e.id||e.employeeId)&&e.name).map(e=>[String(e.id||e.employeeId),{id:String(e.id||e.employeeId),name:e.name}])).values()]};
 const route=(method,url,fn)=>app[method](url,async(req,res)=>{if(!requireAdmin(req,res))return;try{await fn(req,res)}catch(e){res.status(400).json({ok:false,error:String(e.message||e)})}});
 route('get','/kristine/mitarbeiterverkauf',async(req,res)=>res.sendFile(path.join(publicDir,'employee-delivery.html')));
 route('get','/kristine/api/employee-deliveries',async(req,res)=>res.json({ok:true,employees:await employees(),items:(await read(file)).slice().reverse()}));
 route('post','/kristine/api/employee-deliveries',async(req,res)=>{
  const b=req.body||{},rows=await read(file),old=rows.find(r=>r.id===b.id);if(b.id&&!old)throw Error('Lieferschein nicht gefunden');
  if(old&&old.status==='completed')throw Error('Fertiger Lieferschein ist gesperrt');
  const employee=(await employees()).find(e=>e.id===String(b.employeeId));if(!employee)throw Error('Mitarbeiter auswählen');
  const discount=Number(b.discountPercent??38);if(!Number.isFinite(discount)||discount<0||discount>100)throw Error('Rabatt 0 bis 100 %');
  const date=String(b.date||'');if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw Error('Datum fehlt');
  const materials=(Array.isArray(b.materials)?b.materials:[]).map(r=>{if(!Number.isFinite(Number(r.quantity))||Number(r.quantity)<=0||!Number.isFinite(Number(r.salePrice))||Number(r.salePrice)<=0)throw Error('Menge und Verkaufspreis müssen positiv sein');return normalizeMaterial({...r,fixedSalePrice:true},0,true)}).filter(r=>r.product);if(!materials.length)throw Error('Material fehlt');
  const subtotal=round(materials.reduce((s,r)=>s+r.total,0)),deduction=round(subtotal*discount/100),net=round(subtotal-deduction),vat=round(net*.2),year=date.slice(0,4);
  const seq=Math.max(0,...rows.filter(r=>r.number.startsWith('MA-'+year+'-')).map(r=>Number(r.number.split('-').at(-1))||0))+1;
  const row={id:old?.id||crypto.randomUUID(),number:old?.number||'MA-'+year+'-'+String(seq).padStart(4,'0'),employeeId:employee.id,employeeName:employee.name,date,materials,discountPercent:discount,subtotal,deduction,net,vat,gross:round(net+vat),status:b.finish===true?'completed':'draft',createdAt:old?.createdAt||new Date().toISOString(),updatedAt:new Date().toISOString()};
  if(old)rows[rows.indexOf(old)]=row;else rows.push(row);await save(rows);res.json({ok:true,item:row});
 });
 route('get','/kristine/mitarbeiterverkauf/:id/print',async(req,res)=>{const r=(await read(file)).find(x=>x.id===req.params.id);if(!r)return res.status(404).send('Lieferschein fehlt');res.type('html').send(`<!doctype html><html lang="de"><meta charset="utf-8"><title>${esc(r.number)}</title><style>body{font:15px Arial;max-width:760px;margin:40px auto;color:#203a28}table{width:100%;border-collapse:collapse}td,th{padding:9px;border-bottom:1px solid #ccc;text-align:left}td:not(:first-child),th:not(:first-child){text-align:right}.totals{margin:24px 0 0 auto;width:340px}.totals p{display:flex;justify-content:space-between}@media print{button{display:none}}</style><h2>FARBEN KRISTA</h2><h1>Lieferschein Mitarbeiterverkauf</h1><p>${esc(r.number)} · ${esc(r.date)}${r.status==='draft'?' · ENTWURF':''}</p><p>Empfänger: <strong>${esc(r.employeeName)}</strong></p><table><thead><tr><th>Material</th><th>Menge</th><th>Einzelpreis netto</th><th>Betrag</th></tr></thead><tbody>${r.materials.map(m=>`<tr><td>${esc(m.product)}</td><td>${m.quantity} ${esc(m.unit)}</td><td>${money(m.salePrice)}</td><td>${money(m.total)}</td></tr>`).join('')}</tbody></table><div class="totals"><p>Materialsumme <b>${money(r.subtotal)}</b></p><p>${r.discountPercent} % Mitarbeiterrabatt <b>−${money(r.deduction)}</b></p><p>Netto <b>${money(r.net)}</b></p><p>20 % MwSt. <b>${money(r.vat)}</b></p><hr><p>Brutto <b>${money(r.gross)}</b></p></div><p style="margin-top:70px">Unterschrift __________________________</p><button onclick="print()">Drucken / PDF speichern</button></html>`)});
}
module.exports={registerEmployeeDelivery};
