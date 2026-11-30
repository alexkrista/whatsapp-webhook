'use strict';

async function invoicePage(bytes,page){
 const {PDFParse}=require('pdf-parse');
 const parser=new PDFParse({data:bytes,isEvalSupported:false,maxImageSize:32000000});
 try{
   const info=await parser.getInfo({partial:[page],parsePageInfo:true});
   if(page>info.total)throw Error('Diese Seite gibt es im Beleg nicht.');
   const size=info.pages.find(p=>p.num===page)||info.pages[0];
   if(!(size?.width>0&&size.height>0))throw Error('Das Seitenformat konnte nicht gelesen werden.');
   const scale=Math.min(2.8,1600/size.width,2200/size.height);
   const shot=await parser.getScreenshot({partial:[page],scale,imageDataUrl:false,imageBuffer:true});
   const jpeg=await require('sharp')(shot.pages[0].data).flatten({background:'#fff'}).jpeg({quality:88}).toBuffer();
   return {page,pages:info.total,image:'data:image/jpeg;base64,'+jpeg.toString('base64')};
 }finally{await parser.destroy();}
}
module.exports={invoicePage};
