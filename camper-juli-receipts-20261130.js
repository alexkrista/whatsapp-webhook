'use strict';

// One-time, owner-confirmed correction of the three existing Camper receipts.
const {rememberSupplier}=require('./camper-suppliers');
const names=['RE-1024.pdf','RE-1025.pdf','RE-1019 (1).pdf'];
const marker='juliReceipts20261130';
const cutoff=Date.parse('2026-11-30T15:43:00Z');

async function applyJuliReceipts(store) {
  if((await store.read()).migrations?.[marker])return;
  const state=await store.update(s=>{
    if(s.migrations?.[marker])return;
    const files=names.map(name=>{
      const matches=s.files.filter(f=>f.name===name && f.category==='rechnung' && f.type==='application/pdf' && Date.parse(f.created)<=cutoff);
      if(matches.length!==1)throw Error(name+' ist nicht eindeutig vorhanden.');
      const f=matches[0],purchase=s.purchases.find(p=>p.id===f.purchaseId);
      const supplier=f.supplier||(!f.supplierDetached && purchase?.supplier)||'';
      if(supplier && supplier.trim().toLowerCase()!=='juli')throw Error(name+' hat bereits einen anderen Lieferanten.');
      return f;
    });
    const supplier=rememberSupplier(s,'JULI');
    for(const f of files){
      if(f.supplier===supplier && !f.supplierDetached)continue;
      f.supplier=supplier;f.supplierDetached=false;f.version=(f.version||1)+1;
    }
    s.migrations={...s.migrations,[marker]:files.map(f=>f.id)};
  });
  const ids=state.migrations[marker],saved=await store.read();
  const verified=ids.every((id,i)=>saved.files.some(f=>f.id===id&&f.name===names[i]&&f.supplier?.toLowerCase()==='juli'));
  if(!verified)throw Error('Gespeicherte Zuordnung konnte nicht bestätigt werden.');
  console.info('[camper-juli-20261130] Drei Zuordnungen nach dem Speichern bestätigt: '+names.join(', '));
}
module.exports={applyJuliReceipts};
