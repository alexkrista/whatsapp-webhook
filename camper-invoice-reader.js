'use strict';

const {invoiceTerms, paymentPayload, normalizeIban} = require('./camper-payment-qr');
const moneyPattern = /(?<![\d.,])(?:\d{1,3}(?:[. '’]\d{3})+,\d{2}|\d{1,3}(?:,\d{3})+\.\d{2}|\d+[,.]\d{2})(?!\d)/g;
const legalName = /\b(?:GmbH|AG|GmbH\s*&\s*Co\.?\s*KG|KG|OG|e\.\s*U\.|Ltd\.?|S\.?r\.?l\.?|UG|e\.?K\.?)\b/i;
const unique = values => [...new Set(values.filter(Boolean))];
const single = values => {const items=unique(values);return items.length===1?items[0]:'';};

function minorUnits(value) {
  const clean=value.replace(/[^\d]/g,'');
  const minor=Number(clean);
  return Number.isSafeInteger(minor)&&minor>0&&minor<=99999999999?minor:0;
}
function ibans(lines) {
  const found=[];
  for(const line of lines){
    for(const match of line.matchAll(/\b[A-Z]{2}\s*\d{2}(?:[ \t-]*[A-Z\d]){10,35}/gi)){
      const raw=match[0].replace(/[\s-]/g,'').toUpperCase();
      for(let length=15;length<=Math.min(raw.length,34);length++){
        try{const iban=normalizeIban(raw.slice(0,length));if(iban)found.push(iban);}catch{}
      }
    }
  }
  return unique(found);
}
function possibleAccountName(value) {
  return value.length >= 2 && value.length <= 70 && /\p{L}/u.test(value)
    && !/^(?:USt[ .-]?Id|UID|IBAN|BIC|SWIFT|Web|Internet|Telefon|Fax|Bankverbindung|E-?Mail|Steuer[ -]?Nr)\s*[:.]/i.test(value)
    && !/^(?:https?:\/\/|www\.|[A-Z]{2}\s*\d{2}[\d\s-]+$)/i.test(value)
    && !value.endsWith(':');
}
function paymentText(text) {
  const lines=text.normalize('NFKC').replace(/\u00ad/g,'').split(/\r?\n/).map(s=>s.replace(/\s+/g,' ').trim()).filter(Boolean);
  const result={},issues=[];
  if(/\b(?:Gutschrift|Credit note|Stornorechnung|Lastschrifteinzug|bereits (?:vollständig |per .*? )?(?:bezahlt|beglichen)|wird (?:.{0,30} )?(?:eingezogen|abgebucht))\b/i.test(text))issues.push('Der Beleg enthält einen Hinweis auf Gutschrift, Einzug oder bereits erfolgte Zahlung.');
  const accounts=ibans(lines);
  result.iban=single(accounts);
  if(accounts.length>1)issues.push('Mehrere Empfänger-IBANs im Beleg.');
  if(/(?:zu zahlen|Zahlbetrag|Restbetrag|offener Betrag|amount due|balance due)[\s:|]*(?:EUR|€)?\s*0[,.]00\b/i.test(text))issues.push('Auf dem Beleg steht ein Zahlbetrag von null.');
  const currencyEUR=/(?:\bEUR\b|€|\bEuro\b)/i.test(text);
  if(!currencyEUR||/\b(?:CHF|USD|GBP|PLN|CZK|DKK|NOK|SEK)\b/i.test(text))issues.push('Die Zahlungswährung ist nicht eindeutig EUR.');
  const labelled=(pattern)=>lines.flatMap((line,index)=>{
    const m=line.match(pattern);if(!m)return [];
    const tail=line.slice(m.index+m[0].length).replace(/^[\s:|#]+/,'').trim();
    return [tail||lines[index+1]||''];
  });
  function amounts(pattern){
    const values=labelled(pattern);
    if(values.some(value=>/(?:[-−]\s*(?:(?:EUR|€)\s*)?\d|\d[,.]\d{2}-)/i.test(value)))issues.push('Der Beleg weist einen negativen Betrag aus.');
    return unique(values.flatMap(line=>[...line.matchAll(moneyPattern)].map(m=>minorUnits(m[0]))));
  }
  const due=amounts(/\b(?:zu (?:zahlender Betrag|zahlen|überweisen)|(?:offener|fälliger) (?:Gesamt)?betrag|(?:Rest|Zahl|Überweisungs|Vorkasse|Anzahlungs)betrag|amount (?:due|payable)|balance due)\b/i);
  const gross=amounts(/\b(?:Rechnungs(?:end|gesamt)?betrag|Gesamt(?:summe|betrag|preis)(?:\s+brutto)?(?!\s+netto)|Brutto(?:summe|betrag|gesamt)|(?:Summe|Gesamt)\s+(?:brutto|inkl\.?\s+(?:MwSt|USt))|Endbetrag|grand total|total incl\.? vat)\b(?!\s*(?:\(?netto|ohne\s+(?:MwSt|USt)))/i);
  if(!gross.length&&!due.length)gross.push(...amounts(/^(?:Gesamt|Total|Summe)\s*(?=[:€\d]|EUR\b)/i));
  if(gross.length>1||due.length>1)issues.push('Mehrere unterschiedliche Gesamt- oder Zahlbeträge gefunden.');
  result.totalMinor=single(gross)||single(due)||0;
  if(single(due)&&single(gross)&&single(due)!==single(gross)){
    if(single(due)<single(gross))result.payableMinor=single(due);
    else issues.push('Der Zahlbetrag übersteigt den Rechnungsbetrag.');
  }
  if(!gross.length&&due.length&&/(?:geleistete|abzüglich|abzgl\.).{0,30}(?:Zahlung|Anzahlung|Vorauszahlung|Vorkasse)/i.test(text))issues.push('Eine Anzahlung ist abgezogen. Bitte den ursprünglichen Rechnungsbetrag prüfen.');
  const bankLabel=/(?:^|\s)(?:Empf\.|Zahlungsempf\.|Kontoinh\.|Kontoinhaber(?:in)?|Zahlungsempfänger(?:in)?)\s*:\s*/i;
  const bankPayees=unique(labelled(bankLabel)
    .map(s=>s.split(/\s+(?:IBAN|BIC|Seite|USt[ .-]?Id|Tel\.|Fax|Bankverbindung)\b/i)[0].trim()).filter(possibleAccountName));
  const payees=unique(labelled(/^(?:(?:Zahlungs?empfänger(?:in)?|Empfänger(?:in)?|Kontoinhaber(?:in)?|Begünstigte[rn]?|Beneficiary|Account holder|Lieferant)\s*[:|]|(?:Zahlungsempfänger|Kontoinhaber)\s+)/i)
    .map(s=>s.split(/\s+(?:IBAN|BIC|Bankverbindung)\b/i)[0].trim()).filter(possibleAccountName));
  const candidates=unique(lines.slice(0,12).filter(s=>legalName.test(s)&&s.length<=70&&!/\b(?:IBAN|BIC|UID|Bank|Kunde|Rechnung an|Empfängeradresse|Farben[- ]Krista)\b/i.test(s))
    .map(s=>s.split(/\s+[·|•]\s+|\s+–\s+/)[0].trim()));
  result.payee=lines.some(line=>bankLabel.test(line))?single(bankPayees):single(payees)||(payees.length===0?single(candidates):'');
  const refs=labelled(/\b(?:Zahlungsreferenz|Verwendungszweck|Zahlungszweck|payment reference)\s*[:#]?\s*/i)
    .filter(s=>s.length<=140&&/[\d]/.test(s)&&!/(?:bitte|angeben|verwenden|anführen|IBAN|BIC)/i.test(s));
  const numbers=labelled(/\b(?:Vorkasse(?:rechnung)?|Pro.?forma(?:rechnung)?|Rechnung|Auftrag)(?:s)?[\s.\-]*(?:Nr\.?|Nummer|No\.?)\s*[:#]?\s*|\binvoice\s*(?:no\.?|number|#)\s*[:#]?\s*/i)
    .map(s=>s.match(/^([\w][\w./-]{1,53})\b/)?.[1]).filter(s=>s&&/\d/.test(s));
  // An advance order can give its reference as a heading without a 'Nr.' label.
  const headings=unique(lines.map(line=>line.match(/^(?:Auftrag(?:sbestätigung)?|Vorkasserechnung|Pro[ -]?forma(?:rechnung)?|Rechnung)\s*(?:[:#]\s*|\s+)((?=[A-Z0-9./_-]*\d)[A-Z0-9][A-Z0-9./_-]{1,40})(?=\s|$)/i)?.[1])
    .filter(value=>value&&!/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(value)));
  result.reference=refs.length?single(refs):numbers.length?single(numbers):single(headings);
  const bics=labelled(/\b(?:BIC(?:\s*\/\s*SWIFT)?|SWIFT(?:[ -]Code)?)\s*:?\s*/i).map(s=>s.match(/^([A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?)\b/i)?.[1]?.toUpperCase());
  result.bic=single(bics);
  return {terms:result,issues,foreignCurrency:/\b(?:CHF|USD|GBP|PLN|CZK|DKK|NOK|SEK)\b/i.test(text)};
}

function parseEpc(value) {
  const p=value.replace(/\r/g,'').split('\n');
  if(p[0]!=='BCD'||!['001','002'].includes(p[1])||p[3]!=='SCT'||!/^EUR\d{1,9}(?:\.\d{1,2})?$/.test(p[7]||''))return null;
  try{
    const terms=invoiceTerms({totalMinor:Math.round(Number(p[7].slice(3))*100),iban:p[6],bic:p[4],payee:p[5],reference:p[9]||p[10]||''});
    paymentPayload(terms,terms.totalMinor);return terms;
  }catch{return null;}
}

function checked(read,epc) {
  const {terms,issues}=read;
  if(epc){
    if(terms.reference&&terms.reference.replace(/\s+/g,'').toUpperCase()!==epc.reference.replace(/\s+/g,'').toUpperCase())issues.push('Zahlungsreferenz im Beleg und im QR bitte vergleichen.');
    if(terms.iban&&terms.iban!==epc.iban)issues.push('IBAN im Beleg und im aufgedruckten QR unterscheiden sich.');
    const printed=terms.payableMinor||terms.totalMinor;
    if(printed&&printed!==epc.totalMinor)issues.push('Betrag im Beleg und im aufgedruckten QR unterscheiden sich.');
    Object.assign(terms,{...epc,totalMinor:terms.totalMinor||epc.totalMinor});
    if(!printed&&!read.foreignCurrency)issues.splice(0,issues.length,...issues.filter(s=>!s.startsWith('Die Zahlungswährung')));
  }
  let normalized;
  try {normalized=invoiceTerms(terms);paymentPayload(normalized,normalized.payableMinor||normalized.totalMinor);}catch(err){issues.push(err.message);}
  return {terms:normalized||terms,issues:unique(issues),ready:!!normalized&&issues.length===0};
}

async function raster(buffer) {
  const sharp=require('sharp');
  return sharp(buffer,{limitInputPixels:40000000}).rotate().resize({width:1650,height:2200,fit:'inside',withoutEnlargement:true}).flatten({background:'#fff'}).png().toBuffer();
}
async function qrOnPage(image){
  const sharp=require('sharp'),decode=require('jsqr');
  const {data,info}=await sharp(image).ensureAlpha().raw().toBuffer({resolveWithObject:true});
  const found=decode(new Uint8ClampedArray(data.buffer,data.byteOffset,data.byteLength),info.width,info.height,{inversionAttempts:'dontInvert'});
  return found?parseEpc(found.data):null;
}
async function ocrPages(images){
  const {createWorker}=require('tesseract.js'),deu=require('@tesseract.js-data/deu');
  const worker=await createWorker('deu',1,{langPath:deu.langPath,gzip:true,cacheMethod:'none'});
  let timer;
  try {
    const task=(async()=>{const pages=[];for(const image of images)pages.push((await worker.recognize(image)).data.text);return pages.join('\n');})();
    return await Promise.race([task,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Texterkennung hat zu lange gedauert.')),80000);})]);
  }finally{clearTimeout(timer);await worker.terminate();}
}
async function readInvoice(bytes,type) {
  const images=[];let parser,text='';
  try {
    if(type==='application/pdf'){
      const {PDFParse}=require('pdf-parse');
      parser=new PDFParse({data:bytes,isEvalSupported:false,maxImageSize:32000000});
      const info=await parser.getInfo({first:1,parsePageInfo:true});
      const pages=unique([1,Math.min(2,info.total),info.total]);
      const content=await parser.getText({partial:pages});
      text=content.pages.map(p=>p.text).join('\n');
      for(const page of pages){
        const pageInfo=await parser.getInfo({partial:[page],parsePageInfo:true}),size=pageInfo.pages.find(p=>p.num===page)||pageInfo.pages[0];
        if(!size?.width||!size.height)continue;
        const scale=Math.min(2.5,1500/size.width,1900/size.height);
        const shot=await parser.getScreenshot({partial:[page],scale,imageBuffer:true,imageDataUrl:false});
        if(shot.pages[0])images.push(Buffer.from(shot.pages[0].data));
      }
    }else images.push(await raster(bytes));
  }finally{if(parser)await parser.destroy();}
  const epcs=[];
  for(const image of images){const qr=await qrOnPage(image);if(qr)epcs.push(qr);}
  const different=new Set(epcs.map(q=>JSON.stringify(q))).size>1;
  const first=paymentText(text);
  if(different)first.issues.push('Mehrere unterschiedliche Zahlungs-QRs gefunden.');
  if(text.trim().length>=35||epcs.length){
    const direct=checked({...first,terms:{...first.terms},issues:[...first.issues]},epcs[0]);
    if(direct.ready||epcs.length||!images.length||first.issues.some(s=>s.includes('Einzug')))return direct;
    // Compare the two readings. Keep clear native fields and flag conflicting candidates.
    let scanned;
    try{scanned=paymentText(await ocrPages(images));}catch{return direct;}
    const issues=unique([...first.issues,...scanned.issues].filter(s=>!s.startsWith('Die Zahlungswährung')||first.foreignCurrency||scanned.foreignCurrency||[first,scanned].every(r=>r.issues.includes(s))));
    const merged={...first.terms};
    for(const [key,label] of Object.entries({iban:'IBAN',payee:'Empfänger',reference:'Referenz',totalMinor:'Rechnungsbetrag',payableMinor:'Zahlbetrag',bic:'BIC'})){
      const a=first.terms[key],b=scanned.terms[key];
      const normalize=v=>String(v).trim().replace(/\s+/g,' ').toUpperCase();
      if(a&&b&&normalize(a)!==normalize(b)){
        issues.push(label+' in PDF-Text und Bild bitte vergleichen.');
        merged[key]=typeof a==='number'?0:'';
      }
      if(!a&&b)merged[key]=b;
    }
    return checked({terms:merged,issues,foreignCurrency:first.foreignCurrency||scanned.foreignCurrency},null);
  }
  const ocr=await ocrPages(images);
  return checked(paymentText(text+'\n'+ocr),null);
}
module.exports={readInvoice,paymentText,parseEpc,checked};
