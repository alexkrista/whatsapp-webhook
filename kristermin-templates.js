'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {writeVehicleJsonAtomic}=require('./vehicle-json-atomic');
const queues=new Map();
const fail=(message,status=400)=>Object.assign(Error(message),{status});
const PLACEHOLDERS=Object.freeze([
  {name:'vorname',label:'Vorname des Kunden'}, {name:'nachname',label:'Nachname des Kunden'},
  {name:'kunde',label:'Name des Kunden'}, {name:'leistung',label:'Beratungsart'},
  {name:'datum',label:'Termindatum'}, {name:'uhrzeit',label:'Terminbeginn'}, {name:'terminnummer',label:'Terminnummer'}
]);
const EVENT_LABELS={booked:'Buchungsbestätigung',reminder:'Erinnerung zwei Stunden vorher',documents:'Unterlagen am Vortag',rescheduled:'Termin verschoben',cancelled_customer:'Absage durch Kunden',cancelled_provider:'Absage durch Anbieter'};
const WHATSAPP_NOTICE='WhatsApp-Texte sind lokale Entwürfe bzw. Textparameter. Speichern erstellt keine Meta-Vorlage und erteilt keine WhatsApp-Freigabe. Versand erfolgt nur über einen freigegebenen Versandadapter.';
function defaults() {
  return Object.entries(EVENT_LABELS).flatMap(([event,label])=>['customer','provider'].map(recipient=>{
    let text='',subject='Ihr Beratungstermin bei Farben Krista';
    if(event==='reminder')text=recipient==='customer'?'Wir freuen uns auf unseren Termin in zwei Stunden.':'Terminerinnerung in zwei Stunden.';
    if(event==='documents'){subject='Fotos und Pläne für unseren morgigen Termin';text='Falls Sie Fotos oder Pläne haben, laden Sie diese gerne vor unserem morgigen Termin im Kundenportal hoch. Sie können dort auch „Ich habe keine Unterlagen“ auswählen.';}
    if(event==='rescheduled')text='Der Termin wurde verschoben.';
    if(event==='cancelled_customer'){subject='Termin abgesagt · Farben Krista';text=recipient==='customer'?'Ihre Stornierung ist bei uns eingegangen.':'Der Kunde hat seinen Termin storniert.';}
    if(event==='cancelled_provider'){subject='Termin abgesagt · Farben Krista';text='Es tut uns leid: Leider müssen wir unseren vereinbarten Termin absagen.';}
    return {key:`${event}.${recipient}`,event,recipient,label:`${label} · ${recipient==='customer'?'Kunde':'Anbieter'}`,subject,email:text,whatsapp:text};
  }));
}
const DEFAULTS=defaults();
function templateKey(job){const event=job.kind==='cancelled'?(job.actor==='provider'?'cancelled_provider':'cancelled_customer'):job.kind;const key=`${event}.${job.recipient}`;if(!DEFAULTS.some(t=>t.key===key))throw fail('Unbekannter Nachrichtentyp');return key;}
function validate(input) {
  const base=DEFAULTS.find(t=>t.key===input?.key);if(!base)throw fail('Unbekannte Vorlage');
  const result={key:base.key};
  for(const field of ['subject','email','whatsapp']) {
    const value=input[field],max=field==='subject'?200:6000;
    if(typeof value!=='string'||value.length>max||(field==='subject'&&(!value.trim()||/[\r\n]/.test(value))))throw fail(`Ungültiges Feld: ${field}`);
    if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)||/<\/?[a-z][^>]*>/i.test(value))throw fail('Bitte ausschließlich normalen Text verwenden');
    const remainder=value.replace(/\{\{\s*([a-z]+)\s*\}\}/g,(_all,name)=>{if(!PLACEHOLDERS.some(p=>p.name===name))throw fail(`Unbekannter Platzhalter: ${name}`);return '';});
    if(/[{}]/.test(remainder))throw fail('Platzhalter bitte in der Form {{vorname}} eingeben');
    result[field]=value;
  }
  return result;
}
function render(value,values){return value.replace(/\{\{\s*([a-z]+)\s*\}\}/g,(_all,name)=>String(values[name]??''));}
const format=(start,options)=>new Intl.DateTimeFormat('de-AT',{timeZone:'Europe/Vienna',...options}).format(new Date(start));
function renderMessage({template,job,appointment:a,credentials,alternatives=[]}) {
  validate(template);
  const values={vorname:a.customer?.firstName||'',nachname:a.customer?.lastName||'',kunde:a.customer?.name||[a.customer?.firstName,a.customer?.lastName].filter(Boolean).join(' '),leistung:a.serviceName||'',datum:format(a.start,{dateStyle:'full'}),uhrzeit:format(a.start,{timeStyle:'short'}),terminnummer:a.number||''};
  const subject=render(template.subject,values).replace(/[\r\n]/g,' ');
  const intro=render(job.channel==='whatsapp'?template.whatsapp:template.email,values);
  // These operational details cannot be accidentally deleted in the editor.
  let text=(intro?intro+'\n\n':'')+`${a.serviceName}\n${format(a.start,{dateStyle:'full',timeStyle:'short'})}\nTerminnummer: ${a.number}`;
  if(job.kind==='cancelled'&&job.actor==='provider') {
    if(job.reason)text+='\n\n'+String(job.reason);
    if(job.recipient==='customer')text+=alternatives.length?'\n\nMögliche Ersatztermine (noch nicht reserviert):\n'+alternatives.slice(0,3).map(s=>format(s.start,{dateStyle:'full',timeStyle:'short'})).join('\n'):'\n\nBitte kontaktieren Sie uns für einen Ersatztermin.';
  }
  if(job.recipient==='customer'&&job.channel==='email'&&['booked','documents','reminder'].includes(job.kind)) {
    if(!credentials?.number||!credentials?.password)throw fail('Terminzugang für Nachricht fehlt',503);
    text+=`\n\nKundenportal: Öffnen Sie unsere Website und wählen Sie „Kundenportal“, dann „Mein Beratungstermin“.\nTerminnummer: ${credentials.number}\nPasswort: ${credentials.password}\nDort können Sie Unterlagen hochladen und Ihren Termin jederzeit verschieben oder stornieren.`;
  }
  return {subject,text};
}
function createTemplateStore({file}={}) {
  if(typeof file!=='string'||!file)throw fail('Vorlagenspeicher fehlt',503);
  const key=path.resolve(file);
  async function read(){try{const data=JSON.parse(await fs.readFile(key,'utf8'));if(data.version!==1||!Number.isSafeInteger(data.revision)||data.revision<0||!data.templates||typeof data.templates!=='object'||Array.isArray(data.templates))throw fail('Vorlagenspeicher ist ungültig',503);for(const [k,v] of Object.entries(data.templates)){if(k!==v.key)throw fail('Vorlagenspeicher ist ungültig',503);validate(v);}return data;}catch(e){if(e.code==='ENOENT')return {version:1,revision:0,templates:{}};throw e;}}
  function snapshot(data){return {version:1,revision:data.revision,templates:DEFAULTS.map(t=>({...t,...data.templates[t.key],revision:data.revision})),placeholders:PLACEHOLDERS.map(p=>({...p})),whatsappNotice:WHATSAPP_NOTICE};}
  return {
    async list(){return snapshot(await read());},
    async save(input){const item=validate(input);if(!Number.isSafeInteger(input.revision)||input.revision<0)throw fail('Versionsnummer fehlt');const job=(queues.get(key)||Promise.resolve()).catch(()=>{}).then(async()=>{const data=await read();if(input.revision!==data.revision)throw fail('Die Vorlagen wurden inzwischen geändert. Bitte neu laden.',409);data.templates[item.key]=item;data.revision++;await fs.mkdir(path.dirname(key),{recursive:true});await writeVehicleJsonAtomic(key,data);await fs.chmod(key,0o600);return snapshot(data);});queues.set(key,job);void job.finally(()=>{if(queues.get(key)===job)queues.delete(key);}).catch(()=>{});return job;},
    async preview(input){const item=validate(input),base=DEFAULTS.find(t=>t.key===item.key);const job={recipient:base.recipient,kind:base.event.startsWith('cancelled_')?'cancelled':base.event,actor:base.event==='cancelled_provider'?'provider':'customer'};const appointment={number:'KT-DEMO-1234',serviceName:'Fachberatung im Schauraum',start:'2026-12-07T10:00:00Z',customer:{firstName:'Erika',lastName:'Beispiel',name:'Erika Beispiel'}};const ctx={template:item,job,appointment,credentials:{number:'KT-DEMO-1234',password:'DEMO-NICHT-GUELTIG'},alternatives:[{start:'2026-12-09T10:00:00Z'}]};const email=renderMessage({...ctx,job:{...job,channel:'email'}}),whatsapp=renderMessage({...ctx,job:{...job,channel:'whatsapp'}});return {subject:email.subject,email:email.text,whatsapp:whatsapp.text};}
  };
}
module.exports={createTemplateStore,templateKey,renderMessage,DEFAULTS,PLACEHOLDERS,WHATSAPP_NOTICE};
