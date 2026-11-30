'use strict';

const key = name => name.trim().replace(/\s+/g,' ').normalize('NFC').toLocaleLowerCase('de');
const payable = file => file.category==='rechnung' || file.category==='vorkasse';
const stale = () => Object.assign(Error('Die Zuordnung wurde inzwischen geändert. Bitte neu laden.'),{status:409});

function normalized(value) {
  if(typeof value!=='string'||value.length>160)throw Error('Lieferantenname ungültig.');
  return value.trim().replace(/\s+/g,' ').normalize('NFC');
}

function rememberSupplier(state,raw) {
  const name=normalized(raw);
  if(!name)return '';
  const existing=state.suppliers.find(entry=>key(entry)===key(name));
  if(existing)return existing;
  state.suppliers.push(name);
  return name;
}

function initializeSuppliers(state) {
  if(Array.isArray(state.suppliers))return state;
  state.suppliers=[];
  for(const row of [...state.files,...state.purchases,...(state.receiptTrash||[])]) {
    if(typeof row.supplier==='string')rememberSupplier(state,row.supplier.slice(0,160));
  }
  return state;
}

function assign(file,supplier) {
  file.supplier=supplier;
  file.supplierDetached=!supplier;
  file.version=(file.version||1)+1;
}

function removeSupplier(state,name,replacement) {
  const index=state.suppliers.findIndex(entry=>key(entry)===key(name));
  if(index===-1)throw stale();
  const target=replacement && state.suppliers.find(entry=>key(entry)===key(replacement));
  if(replacement && (!target||key(target)===key(name)))throw Error('Bitte einen anderen Lieferanten wählen.');
  const purchases=new Map(state.purchases.map(row=>[row.id,row.supplier]));
  for(const file of [...state.files,...(state.receiptTrash||[])]) {
    if(!payable(file))continue;
    const current=file.supplier||(!file.supplierDetached && purchases.get(file.purchaseId))||'';
    if(key(current)===key(name))assign(file,target||'');
  }
  state.suppliers.splice(index,1);
}

function registerSupplierRoutes(router,{store,wrap}) {
  router.post('/api/suppliers',wrap(async(req,res)=>{
    const name=normalized(req.body.name);
    if(!name)throw Error('Bitte einen Lieferantennamen eingeben.');
    res.json(await store.update(state=>{rememberSupplier(state,name);}));
  }));

  router.put('/api/suppliers/receipts',wrap(async(req,res)=>{
    const {name,receipts}=req.body;
    const selected=normalized(name);
    if(!selected||!Array.isArray(receipts)||!receipts.length)throw Error('Bitte Lieferant und Belege auswählen.');
    res.json(await store.update(state=>{
      const supplier=req.body.create===true?rememberSupplier(state,selected):state.suppliers.find(entry=>key(entry)===key(selected));
      if(!supplier)throw stale();
      const files=new Map(state.files.filter(payable).map(file=>[file.id,file]));
      for(const entry of receipts){
        const file=files.get(entry.id);
        if(!file||(file.version||1)!==entry.version)throw stale();
        assign(file,supplier);
      }
    }));
  }));

  router.delete('/api/suppliers',wrap(async(req,res)=>{
    const {name,replacement='',revision}=req.body;
    res.json(await store.update(state=>{
      if(state.revision!==revision)throw stale();
      removeSupplier(state,normalized(name),normalized(replacement));
    }));
  }));

  router.put('/api/files/:id/supplier',wrap(async(req,res)=>{
    res.json(await store.update(state=>{
      const file=state.files.find(f=>f.id===req.params.id && payable(f));
      if(!file)throw Object.assign(Error('Beleg fehlt.'),{status:404});
      if((file.version||1)!==req.body.version)throw stale();
      assign(file,rememberSupplier(state,req.body.supplier));
    }));
  }));
}

module.exports={initializeSuppliers,rememberSupplier,registerSupplierRoutes};
