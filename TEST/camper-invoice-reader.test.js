'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {readInvoice,paymentText,checked,parseEpc}=require('../camper-invoice-reader');
const {camperFinance}=require('../camper-public/finance');
const fixture=['Vorkasserechnung','Zahlungsempfänger: Muster Ausbau GmbH','Rechnungsnummer: RE-2026-42','Betrag netto: EUR 250,00','Rechnungsbetrag: EUR 300,00','IBAN: AT61 1904 3002 3457 3201','BIC: BKAUATWW'];
async function makePdf(lines){
 const {PDFDocument,StandardFonts}=require('pdf-lib');const doc=await PDFDocument.create();
 const font=await doc.embedFont(StandardFonts.Helvetica),page=doc.addPage([600,680]);
 lines.forEach((line,i)=>page.drawText(line,{x:35,y:620-i*44,size:17,font}));
 return Buffer.from(await doc.save());
}
test('reads digital advance invoice without data entry',async()=>{
 const found=await readInvoice(await makePdf(fixture),'application/pdf');
 assert.equal(found.ready,true,found.issues.join(' / '));assert.equal(found.terms.totalMinor,30000);
 assert.equal(found.terms.payee,'Muster Ausbau GmbH');assert.equal(found.terms.iban,'AT611904300234573201');assert.equal(found.terms.reference,'RE-2026-42');
});
test('reads photographed German payment details locally',async()=>{
 const sharp=require('sharp');
 const svg='<svg width="1300" height="710" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="white"/>'+fixture.map((line,i)=>'<text x="32" y="'+(65+i*80)+'" font-family="Arial" font-size="37" fill="black">'+line+'</text>').join('')+'</svg>';
 const result=await readInvoice(await sharp(Buffer.from(svg)).png().toBuffer(),'image/png');
 assert.equal(result.ready,true,JSON.stringify(result));assert.equal(result.terms.totalMinor,30000);assert.equal(result.terms.iban,'AT611904300234573201');assert.equal(result.terms.reference,'RE-2026-42');
});
test('recognizes a printed EPC and routes ambiguous and already paid documents to review',async()=>{
 const qr='BCD\n002\n1\nSCT\n\nMuster Ausbau GmbH\nAT611904300234573201\nEUR300.00\n\n\nRE-2026-42';
 const encoded=await require('qrcode').toBuffer(qr,{width:380,margin:4});
 const found=await readInvoice(encoded,'image/png');assert.equal(found.ready,true);assert.equal(found.terms.reference,'RE-2026-42');
 for(const ambiguous of ['Weitere IBAN DE89 3704 0044 0532 0130 00','Der Betrag wird per Lastschrift eingezogen.','Restbetrag: EUR 0,00','Zahlbetrag: EUR -300,00','Zahlbetrag: CHF 300,00','Rechnungsbetrag: EUR 310,00']){
   const result=checked(paymentText([...fixture,ambiguous].join('\n')),null);assert.equal(result.ready,false,ambiguous);
 }
 assert.equal(checked(paymentText(fixture.join('\n').replace('300,00','350,00')),parseEpc(qr)).ready,false);
});
test('a linked advance is counted once on the final invoice, including a printed residual',()=>{
 const state={budget:{egon:800,elio:800},costs:[],purchases:[{id:'P',title:'Auftrag',amount:1000,vehicle:'both'}],files:[{id:'a',purchaseId:'P',category:'vorkasse',paymentTerms:{totalMinor:30000}},{id:'i',purchaseId:'P',category:'rechnung',paymentTerms:{totalMinor:100000,payableMinor:70000}}]};
 const row={prepaymentId:'a',amount:-300,currency:'EUR'},bank={rows:[row]};
 let f=camperFinance(state,bank);assert.equal(f.invoiceDue.get('a').due,0);assert.equal(f.invoiceDue.get('i').due,70000);assert.equal(f.totals.advance,30000);
 row.fileId='i';f=camperFinance(state,bank);assert.equal(f.totals.advance,0);assert.equal(f.totals.paid,30000);assert.equal(f.invoiceDue.get('i').due,70000);
});
