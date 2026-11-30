'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');

async function renderThumbnail(source,type){
 const sharp=require('sharp');
 if(type!=='application/pdf'){
  return sharp(source).rotate().resize({width:480,height:640,fit:'inside',withoutEnlargement:true})
   .flatten({background:'#fff'}).jpeg({quality:82}).toBuffer();
 }
 const {PDFParse}=require('pdf-parse');
 const parser=new PDFParse({data:await fs.readFile(source),isEvalSupported:false,maxImageSize:32000000});
 try{
  const info=await parser.getInfo({first:1,parsePageInfo:true});
  const page=info.pages[0];
  if(!page||!(page.width>0&&page.height>0))throw Error('Ungültige Seitengröße.');
  const scale=Math.min(480/page.width,640/page.height);
  const rendered=await parser.getScreenshot({first:1,scale,imageDataUrl:false,imageBuffer:true});
  return sharp(rendered.pages[0].data).flatten({background:'#fff'}).jpeg({quality:84}).toBuffer();
 }finally{await parser.destroy();}
}

function invoiceThumbnails(dir){
 const folder=path.join(dir,'invoice-thumbnails');
 let queue=Promise.resolve();
 return function thumbnail(file){
  // Originals are immutable. A re-upload has its own file ID.
  const cached=path.join(folder,path.basename(file.disk)+'.jpg');
  const work=queue.then(async()=>{
   try{return await fs.readFile(cached);}catch(e){if(e.code!=='ENOENT')throw e;}
   const data=await renderThumbnail(path.join(dir,'files',file.disk),file.type);
   await fs.mkdir(folder,{recursive:true});
   const tmp=cached+'.'+randomUUID()+'.tmp';
   try{
    await fs.writeFile(tmp,data,{flag:'wx',mode:0o600});
    await fs.rename(tmp,cached);
   }finally{await fs.rm(tmp,{force:true});}
   return data;
  });
  queue=work.catch(()=>{});
  return work;
 };
}
module.exports={invoiceThumbnails};
