'use strict';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);

function address(person) {
  return [person?.name, person?.email && person.email !== person.name && '<' + person.email + '>'].filter(Boolean).join(' ');
}

function receiptName(subject) {
  const name = String(subject || 'E-Mail').replace(/[\x00-\x1f<>:"/\\|?*]/g, ' ').trim().slice(0,150);
  return (name || 'E-Mail') + '.pdf';
}

function fromMsg(bytes) {
  if (!bytes.subarray(0,8).equals(Buffer.from('d0cf11e0a1b11ae1','hex'))) throw Error('Bitte eine Outlook-Nachricht (.msg) auswählen.');
  const {mail,info} = require('./kristine-msg-reader').parseMsg(bytes);
  const headers=String(info.headers||'').replace(/\r?\n[ \t]+/g,' ');
  const header=name=>headers.match(new RegExp('^'+name+':\\s*([^\\r\\n]*)','im'))?.[1]?.trim()||'';
  const addresses=(name,fallback)=>{
    const value=header(name);
    return value ? require('nodemailer/lib/addressparser')(value,{flatten:true}).map(p=>({name:p.name,email:p.address})) : fallback;
  };
  return {subject:mail.subject, from:{name:mail.senderName,email:mail.senderEmail}, to:addresses('To',mail.to), cc:addresses('Cc',mail.cc), messageId:header('Message-ID'),
    receivedAt:mail.sentAt, body:mail.body, attachments:mail.attachments};
}

function mailHtml(mail) {
  if (!mail.body?.trim()) throw Error('Diese Mail enthält keinen lesbaren Nachrichtentext. Bitte den zugehörigen Anhang ablegen.');
  if (mail.body.length > 1000000) throw Error('Der Mailtext ist zu lang für einen PDF-Beleg.');
  const body = mail.body.replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000b-\u001f\u200b-\u200d\ufeff]/g,'')
    .replace(/<https?:\/\/[^<>\s]+\.(?:jpg|jpeg|png|gif|webp)>/gi,'');
  // Preserve mail paragraphs and keep the item's description with its price on printed pages.
  const lines = body.split('\n').map(line => line.trim());
  const content = [];
  for (let i=0; i<lines.length; i++) {
    const line = lines[i];
    if (!line) { if (content.length && content.at(-1)!=='<div class="space"></div>') content.push('<div class="space"></div>'); continue; }
    if (/^Anzahl\s*:/i.test(lines[i+1]||'') && /^Artikelnummer\s*:/i.test(lines[i+2]||'')) {
      let price=i+3; while (price<lines.length && !lines[price]) price++;
      if (/^Stückpreis\s*:/i.test(lines[price]||'')) {
        content.push('<div class="item"><strong>'+escape(line)+'</strong><div>'+escape(lines[i+1])+' · '+escape(lines[i+2])+'</div><div>'+escape(lines[price])+'</div></div>');
        i=price; continue;
      }
    }
    content.push('<div class="line">'+escape(line)+'</div>');
  }
  const date=new Date(mail.receivedAt);
  const when=mail.receivedAt && Number.isFinite(date.getTime()) ? date.toLocaleString('de-AT',{timeZone:'Europe/Vienna',dateStyle:'long',timeStyle:'short'}) : mail.receivedAt;
  const meta=[['Von',address(mail.from)],['An',(mail.to||[]).map(address).join(', ')],['Cc',(mail.cc||[]).map(address).join(', ')],['Datum',when]];
  const attachments=(mail.attachments||[]).map(a=>a.name).filter(Boolean);
  return '<!doctype html><html lang="de"><meta charset="utf-8"><title>'+escape(mail.subject)+'</title><style>'+
    '@page{size:A4;margin:16mm 19mm 18mm}*{box-sizing:border-box}body{font:10pt/1.4 Arial,sans-serif;color:#172822;margin:0;overflow-wrap:anywhere}h1{font-size:17pt;line-height:1.2;margin:0 0 9pt}header{border-bottom:1pt solid #426251;padding-bottom:8pt;margin-bottom:12pt}dl{display:grid;grid-template-columns:42pt 1fr;margin:0;font-size:9pt}dt{font-weight:bold}dd{margin:0}.line,.item{white-space:pre-wrap;tab-size:4}.item{border-top:.5pt solid #dce3df;padding:3pt 0;break-inside:avoid}.item div{font-size:9pt}.space{height:4pt}aside{margin-top:10pt;font-size:9pt}</style>'+
    '<header><h1>'+escape(mail.subject||'E-Mail')+'</h1><dl>'+meta.filter(([,v])=>v).map(([k,v])=>'<dt>'+k+'</dt><dd>'+escape(v)+'</dd>').join('')+'</dl></header>'+
    content.join('')+(attachments.length?'<aside><strong>Anhänge der Originalmail</strong><br>'+attachments.map(escape).join('<br>')+'</aside>':'')+'</html>';
}

let printing=false;
async function mailPdf(mail) {
  const html=mailHtml(mail);
  if (printing) throw Object.assign(Error('Ein Mailbeleg wird umgewandelt. Bitte kurz erneut versuchen.'),{status:429});
  printing=true;
  let browser;
  try {
    const chromium = require('@sparticuz/chromium').default;
    const puppeteer = require('puppeteer-core');
    const windows = process.platform==='win32';
    const candidates=[process.env.PUPPETEER_EXECUTABLE_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
    const executablePath=windows ? candidates.find(p=>p && require('node:fs').existsSync(p)) : await chromium.executablePath();
    browser=await puppeteer.launch({executablePath,args:windows?[]:chromium.args,headless:true});
    const page=await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request',r=>r.abort());
    await page.setContent(html,{waitUntil:'domcontentloaded'});
    return Buffer.from(await page.pdf({format:'A4',preferCSSPageSize:true,printBackground:true}));
  } finally { try { if(browser)await browser.close(); } finally { printing=false; } }
}

module.exports={receiptName,fromMsg,mailHtml,mailPdf};
