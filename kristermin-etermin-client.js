'use strict';

// Official resources: https://api.swaggerhub.com/apis/etermin.net/eTermin-API/1.0.0
// Authentication: https://www.etermin.net/online-terminplaner-api
// The OpenAPI server URL is a mock server. The vendor authentication page gives
// the real origin below. Never redirect authenticated requests or log their URLs.
const crypto = require('node:crypto');
const ORIGIN = 'https://www.etermin.net';
const bad = (message, status=400, code='ETERMIN_INPUT') => Object.assign(new Error(message),{status,code});
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
function date(value,withTime=false) {
  if(typeof value!=='string'||!(withTime?DATETIME:DATE).test(value)) throw bad('eTermin erwartet ein lokales Datum im dokumentierten Format');
  const stamp=Date.parse(value.replace(' ','T')+(withTime?':00Z':'T00:00:00Z'));
  if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,withTime?16:10).replace('T',' ')!==value) throw bad('Ungültiges Datum');
  return value;
}
function identifier(value,label='ID') { if(!['string','number'].includes(typeof value)||!String(value).trim()||String(value).length>160) throw bad(`Ungültige ${label}`);return String(value); }
function numericId(value) {const id=identifier(value);if(!/^\d+$/.test(id)||Number(id)<=0)throw bad('Ungültige Kalender-ID');return id;}
function utc(value) {if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value))throw bad('eTermin lieferte keinen UTC-Zeitpunkt',502,'ETERMIN_RESPONSE');const n=Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/.test(value)?value:value+'Z');if(!Number.isFinite(n))throw bad('Ungültiger eTermin UTC-Zeitpunkt',502,'ETERMIN_RESPONSE');return new Date(n).toISOString();}
function normalizeAppointment(row) {
  if(!row||typeof row!=='object'||!row.ExternalID||!row.CalendarID)throw bad('Ungültiger eTermin-Termin',502,'ETERMIN_RESPONSE');
  return {
    externalId:String(row.ExternalID),internalId:row.ID,calendarId:String(row.CalendarID),
    start:utc(row.StartDateTimeUTC),end:utc(row.EndDateTimeUTC),
    // SelectedAnswers is inconsistent across vendor examples (IDs versus text).
    // Do not infer a service ID from it when ServiceIDs is absent.
    serviceIds:typeof row.ServiceIDs==='string'?row.ServiceIDs.split(',').filter(Boolean):[],
    serviceText:row.ServicesText||row.SelectedAnswers||'',
    customer:{salutation:row.Salutation||'',firstName:row.FirstName||'',lastName:row.LastName||'',name:[row.FirstName,row.LastName].filter(Boolean).join(' '),email:row.Email||'',whatsapp:row.Phone||'',street:row.Street||'',postalCode:row.ZIP||'',city:row.Town||''},
    metadata:{source:'etermin',externalId:String(row.ExternalID),internalId:row.ID,calendarId:String(row.CalendarID),reference:row.Reference||'',readOnly:!!row.IsReadOnly,blocked:!!row.BlockedApp,preTimeMin:row.PreTimeMin,postTimeMin:row.PostTimeMin},
    raw:row
  };
}
const commonFields=new Set(['calendarname','services','servicestext','servicesinclsgtext','servicesabb','capacity','location','manualconfirmed','appointmentreminderhours','appointmentreminderhours2','canceldeadline','pricegross','pricenet','vat','salutation','title','lastname','firstname','email','phone','company','notes','street','zip','city','customernumber',...Array.from({length:20},(_,i)=>'additional'+(i+1))]);
function fields(input,extra=[]) {const allowed=new Set([...commonFields,...extra]),out={};for(const [k,v] of Object.entries(input||{})){if(!allowed.has(k))throw bad(`Nicht unterstütztes eTermin-Feld: ${k}`);if(v!==undefined&&v!==null){if(!['string','number','boolean'].includes(typeof v))throw bad(`Ungültiges eTermin-Feld: ${k}`);out[k]=v;}}return out;}
function createEterminClient({publicKey,privateKey,fetchImpl=globalThis.fetch,allowWrites=false,timeoutMs=15000}={}) {
  if(typeof publicKey!=='string'||!publicKey||typeof privateKey!=='string'||!privateKey) throw bad('eTermin API-Zugang fehlt',503,'ETERMIN_CONFIG');
  if(typeof fetchImpl!=='function')throw bad('HTTP-Transport fehlt',503,'ETERMIN_CONFIG');
  async function request(method,resource,params) {
    if(method!=='GET'&&!allowWrites)throw bad('eTermin-Schreibzugriff ist deaktiviert',503,'ETERMIN_READ_ONLY');
    const url=new URL('/api/'+resource,ORIGIN);
    for(const [name,value] of Object.entries(params))if(value!==undefined&&value!==null)url.searchParams.set(name,String(value));
    const salt=crypto.randomUUID();const signature=crypto.createHmac('sha256',privateKey).update(salt,'utf8').digest('base64');
    const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMs);timer.unref?.();
    try {
      // Vendor documents parameters in the query, including POST/PUT. No retry:
      // a timeout after a write has an unknown outcome and needs reconciliation.
      let response;
      try {response=await fetchImpl(url.toString(),{method,redirect:'error',headers:{publickey:publicKey,salt,signature,Accept:'application/json'},signal:controller.signal});}
      catch {throw bad('eTermin-Anfrage fehlgeschlagen; Ergebnis gegebenenfalls abgleichen',502,'ETERMIN_TRANSPORT');}
      if(!response.ok)throw bad(`eTermin antwortete mit HTTP ${response.status}`,502,'ETERMIN_HTTP');
      let text;
      try {text=await response.text();}catch{throw bad('eTermin-Antwort konnte nicht gelesen werden; Ergebnis abgleichen',502,'ETERMIN_TRANSPORT');}
      if(text.length>8*1024*1024)throw bad('eTermin-Antwort ist zu groß',502,'ETERMIN_RESPONSE');
      try{return JSON.parse(text);}catch{return text;}
    }finally{clearTimeout(timer);}
  }
  function array(result) {if(!Array.isArray(result))throw bad('eTermin lieferte keine Liste',502,'ETERMIN_RESPONSE');return result;}
  return {
    async listCalendars() {return array(await request('GET','calendar',{}));},
    async listServices() {return array(await request('GET','service',{languageid:'DE',addimage:0}));},
    async listAppointments({start,end,calendarId}) {
      date(start);date(end);if(start>end)throw bad('Ungültiger Zeitraum');
      return array(await request('GET','appointment',{start,end,calendarid:numericId(calendarId)}));
    },
    async getAppointment(externalId) {return array(await request('GET','appointment',{id:identifier(externalId)}));},
    async listSlots({date:day,end,serviceId,calendarId,rangeSearch=false}) {
      date(day);if(end)date(end);
      return array(await request('GET','timeslots',{date:day,end,serviceid:identifier(serviceId,'Leistungs-ID'),calendarid:numericId(calendarId),rangesearch:rangeSearch?1:0}));
    },
    async createAppointment({start,end,calendarId,fields:input={}}) {
      date(start,true);date(end,true);if(start>=end)throw bad('Terminende muss nach Beginn liegen');
      const extra=fields(input,['bookingtype','bookingurl','language','capused','capmaxused','emailm','lnm','blacklist']);
      const result=await request('POST','appointment',{...extra,start,end,calendarid:numericId(calendarId),checkexist:1,sync:1,sendemail:0,sms:0,notificationmsg:0});
      if(!result||typeof result!=='object'||result.Status!==200||typeof result.ID!=='string'||!result.ID)throw bad('eTermin-Buchung nicht bestätigt; Ergebnis vor Wiederholung abgleichen',502,'ETERMIN_WRITE_UNCONFIRMED');
      return {externalId:result.ID,internalId:result.IID,reference:result.AdditionalInformation||'',raw:result};
    },
    async updateAppointment({externalId,start,end,calendarId,fields:input={}}) {
      date(start,true);date(end,true);if(start>=end)throw bad('Terminende muss nach Beginn liegen');
      // PUT has no documented atomic availability check. The coordinator must
      // serialize changes and reconcile with authoritative eTermin afterwards.
      const result=await request('PUT','appointment',{...fields(input),id:identifier(externalId),start,end,calendarid:numericId(calendarId),sync:1,sendemail:0,sendsms:0,notificationmsg:0});
      if(typeof result!=='string'||!/^1 record\(s\) updated!?\s*$/i.test(result))throw bad('eTermin-Änderung nicht bestätigt; Ergebnis abgleichen',502,'ETERMIN_WRITE_UNCONFIRMED');
      return {externalId:String(externalId),confirmed:true};
    },
    async deleteAppointment(externalId) {
      // The DELETE parameter description explicitly requires externalid instead
      // of id with sync=1, although externalid is missing from its parameter list.
      const result=await request('DELETE','appointment',{externalid:identifier(externalId),sync:1,sendemail:0});
      if(typeof result!=='string'||!/^1 record\(s\) deleted!?\s*$/i.test(result))throw bad('eTermin-Stornierung nicht bestätigt; Ergebnis abgleichen',502,'ETERMIN_WRITE_UNCONFIRMED');
      return {externalId:String(externalId),confirmed:true};
    }
  };
}
module.exports={createEterminClient,normalizeAppointment};
