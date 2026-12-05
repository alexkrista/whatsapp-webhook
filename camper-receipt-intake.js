'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const {randomUUID,createHash} = require('node:crypto');
const {receiptName,fromMsg,mailPdf} = require('./camper-mail-receipt');

function receiptCategory(value) {
  return value==='rechnung'||value==='vorkasse';
}

async function checkPortfolio(bytes,strict=false) {
  const {PDFDocument,PDFName} = require('pdf-lib');
  let doc;
  try { doc=await PDFDocument.load(bytes,{ignoreEncryption:true,updateMetadata:false}); } catch {}
  if(!doc?.catalog){
    if(strict)throw Error('Die PDF-Datei lässt sich nicht öffnen.');
    return;
  }
  if(doc.catalog.has(PDFName.of('Collection'))) {
    throw Error('Dieses PDF ist ein Adobe-Portfolio. Bitte die Outlook-Mail (.msg) oder den einzelnen PDF-Beleg auswählen.');
  }
}

function paymentTermsFromMail(mail) {
  const {paymentText,checked}=require('./camper-invoice-reader');
  const result=checked(paymentText(mail.body),null);
  return result.ready ? {paymentTerms:result.terms} : {};
}

function registerReceiptIntake(router,{express,wrap,store,dir,mailbox,assignment}) {
  const folder=path.join(dir,'files');
  const raw=express.raw({type:'application/octet-stream',limit:'10mb'});
  const conflict=message=>Object.assign(Error(message),{status:409});
  const find=(s,id)=>s.files.find(f=>f.id===id&&receiptCategory(f.category));

  async function save({bytes,name,source={},req,fields,replace}) {
    if(!replace && (!receiptCategory(fields.category)||!['egon','elio','both'].includes(fields.vehicle))) {
      throw Error('Bitte Belegart und Camper auswählen.');
    }
    const id=randomUUID(),disk=id+'.pdf',target=path.join(folder,disk);
    await fs.mkdir(folder,{recursive:true});
    await fs.writeFile(target,bytes,{flag:'wx',mode:0o600});
    let obsolete=[];
    try {
      const result=await store.update(s=>{
        const sameSource=f=>(source.sourceMailId && f.sourceMailId===source.sourceMailId)||
          (source.sourceMailHash && f.sourceMailHash===source.sourceMailHash)||
          (source.sourceMessage && f.sourceMessage===source.sourceMessage && !f.sourceAttachment);
        if(s.files.some(f=>f.id!==replace && sameSource(f))) throw conflict('Diese Mail wurde bereits als Beleg abgelegt.');
        const now=new Date().toISOString(),file={disk,name,type:'application/pdf',size:bytes.length,...source};
        if(!replace) {
          s.files.push({id,...file,...assignment(fields,s),version:1,created:now,by:req.camperActor.name});
          return;
        }
        const current=find(s,replace);
        if(!current || current.version!==Number(req.query.version)) throw conflict('Dieser Beleg wurde inzwischen geändert. Bitte neu laden.');
        obsolete=[current.disk,current.previewDisk].filter(Boolean);
        for(const key of ['storage','driveId','itemId','webUrl','previewDisk','paymentTerms']) delete current[key];
        Object.assign(current,file,{updated:now,version:current.version+1});
      });
      await Promise.all(obsolete.map(file=>fs.unlink(path.join(folder,path.basename(file))).catch(()=>{})));
      return result;
    } catch(err) { await fs.unlink(target).catch(()=>{}); throw err; }
  }

  async function fromUpload(req,res,replace) {
    const bytes=req.body;
    if(!Buffer.isBuffer(bytes)||!bytes.length) throw Error('Bitte eine Datei auswählen.');
    const filename=path.basename(String(req.query.name||'')).slice(0,180);
    if(/\.msg$/i.test(filename)) {
      const mail=fromMsg(bytes),sourceMailHash=createHash('sha256').update(bytes).digest('hex');
      const pdf=await mailPdf(mail);
      return res.status(replace?200:201).json(await save({bytes:pdf,name:receiptName(mail.subject),source:{sourceMailHash,sourceMailId:mail.messageId,...paymentTermsFromMail(mail)},req,fields:req.query,replace}));
    }
    if(!replace || !/\.pdf$/i.test(filename) || bytes.subarray(0,5).toString()!=='%PDF-') throw Error('Bitte eine Outlook-Mail (.msg) oder eine PDF-Datei auswählen.');
    await checkPortfolio(bytes,true);
    res.json(await save({bytes,name:filename,req,fields:req.query,replace}));
  }
  router.post('/api/receipts/from-msg',raw,wrap((req,res)=>fromUpload(req,res)));
  router.put('/api/files/:id/replace',raw,wrap((req,res)=>fromUpload(req,res,req.params.id)));
  router.get('/api/mailbox/messages/:id/receipt.pdf',wrap(async(req,res)=>{
    const mail=await mailbox().detail(req.params.id);
    const bytes=await mailPdf(mail);
    res.set('Content-Disposition',"inline; filename*=UTF-8''"+encodeURIComponent(receiptName(mail.subject)).replace(/'/g,'%27'));
    res.type('application/pdf').send(bytes);
  }));
  router.post('/api/mailbox/messages/:id/receipt',wrap(async(req,res)=>{
    const mail=await mailbox().detail(req.params.id),bytes=await mailPdf(mail);
    const fields={...req.body,supplier:req.body.supplier||''};
    res.status(201).json(await save({bytes,name:receiptName(mail.subject),source:{sourceMessage:mail.id,sourceMailId:mail.messageId,...paymentTermsFromMail(mail)},req,fields}));
  }));
}
module.exports={registerReceiptIntake,checkPortfolio};
