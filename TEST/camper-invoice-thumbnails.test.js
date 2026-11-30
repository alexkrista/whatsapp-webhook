'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {PDFDocument,rgb}=require('pdf-lib');
const sharp=require('sharp');
const {invoiceThumbnails}=require('../camper-invoice-thumbnails');

test('receipt preview renders the first page, fits portrait pages and reuses the JPEG',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'camper-preview-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 await fs.mkdir(path.join(dir,'files'));
 const doc=await PDFDocument.create();
 for(const color of [rgb(1,0,0),rgb(0,0,1)]){
  doc.addPage([240,480]).drawRectangle({x:0,y:0,width:240,height:480,color});
 }
 const file={disk:'test.pdf',type:'application/pdf'};
 const source=path.join(dir,'files',file.disk);
 await fs.writeFile(source,await doc.save());
 const thumbnail=invoiceThumbnails(dir);
 const [a,b]=await Promise.all([thumbnail(file),thumbnail(file)]);
 assert.deepEqual(a,b);
 const {data,info}=await sharp(a).raw().toBuffer({resolveWithObject:true});
 assert.equal(info.width,320);assert.equal(info.height,640);
 assert.ok(data[0]>245&&data[2]<10);
 await fs.unlink(source);
 assert.deepEqual(await invoiceThumbnails(dir)(file),a);
 assert.equal((await fs.readdir(path.join(dir,'invoice-thumbnails'))).length,1);
});
test('a broken PDF leaves the next photo preview usable',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'camper-preview-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const files=path.join(dir,'files');await fs.mkdir(files);
 await fs.writeFile(path.join(files,'broken.pdf'),'%PDF-incomplete');
 const thumbnail=invoiceThumbnails(dir);
 await assert.rejects(thumbnail({disk:'broken.pdf',type:'application/pdf'}));
 await sharp({create:{width:1500,height:1000,channels:3,background:'#abc'}}).png().toFile(path.join(files,'photo.png'));
 const img=await thumbnail({disk:'photo.png',type:'image/png'});
 const meta=await sharp(img).metadata();
 assert.equal(meta.format,'jpeg');assert.equal(meta.width,480);assert.equal(meta.height,320);
});
