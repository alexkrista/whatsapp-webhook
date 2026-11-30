'use strict';

// Microsoft Graph v1.0: user-list-calendarview, calendar-post-events,
// event-update, event-delete, singlevaluelegacyextendedproperty APIs.
// Use the existing delegated kristineOutlook.accessToken() provider; no new login.
const GRAPH='https://graph.microsoft.com/v1.0';
const MARKER='String {27f2b840-75ce-4c06-b60a-7d10b3426e9f} Name KristerminAppointmentId';
const EXPAND=`singleValueExtendedProperties($filter=id eq '${MARKER}')`;
const fail=(message,status=400,code='OUTLOOK_INPUT')=>Object.assign(new Error(message),{status,code});
function id(value){if(typeof value!=='string'||!value.trim()||value.length>2048)throw fail('Ungültige Termin-ID');return value;}
function iso(value){if(typeof value!=='string'||!/(Z|[+-]\d{2}:\d{2})$/.test(value)||!Number.isFinite(Date.parse(value)))throw fail('Zeitpunkt mit Zeitzone erforderlich');return new Date(value).toISOString();}
function interval(start,end){const s=iso(start),e=iso(end);if(s>=e)throw fail('Terminende muss nach Beginn liegen');return {start:s,end:e};}
function utcField(field){if(!field||field.timeZone!=='UTC'||typeof field.dateTime!=='string')throw fail('Outlook lieferte keine UTC-Zeit',502,'OUTLOOK_RESPONSE');return iso(/(?:Z|[+-]\d{2}:\d{2})$/.test(field.dateTime)?field.dateTime:field.dateTime+'Z');}
function marker(event){return event.singleValueExtendedProperties?.find(p=>p.id===MARKER)?.value || null;}
function normalizeEvent(event){if(!event||typeof event.id!=='string')throw fail('Ungültiger Outlook-Termin',502,'OUTLOOK_RESPONSE');const times=interval(utcField(event.start),utcField(event.end));return {id:event.id,...times,showAs:event.showAs,isAllDay:!!event.isAllDay,isCancelled:!!event.isCancelled,appointmentId:marker(event),etag:event['@odata.etag']||null,transactionId:event.transactionId||null};}
function createOutlookClient({accessToken,fetchImpl=globalThis.fetch,allowWrites=false,allowInvitations=false,timeoutMs=15000,blockAllDay=true}={}) {
  if(typeof accessToken!=='function')throw fail('Outlook-Anbindung fehlt',503,'OUTLOOK_CONFIG');
  async function request(method,url,body,etag) {
    const u=new URL(url,GRAPH+'/');
    if(u.origin!=='https://graph.microsoft.com'||!u.pathname.startsWith('/v1.0/me/')||u.username||u.password)throw fail('Ungültige Outlook-Fortsetzungsadresse',502,'OUTLOOK_RESPONSE');
    if(method!=='GET'&&!allowWrites)throw fail('Outlook-Schreibzugriff ist deaktiviert',503,'OUTLOOK_READ_ONLY');
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);timer.unref?.();
    try {
      let token;try{token=await accessToken();}catch{throw fail('Outlook-Anmeldung nicht verfügbar',503,'OUTLOOK_AUTH');}
      if(typeof token!=='string'||!token)throw fail('Outlook-Anmeldung nicht verfügbar',503,'OUTLOOK_AUTH');
      const headers={Authorization:`Bearer ${token}`,Prefer:'outlook.timezone="UTC", IdType="ImmutableId"',Accept:'application/json'};
      if(body!==undefined)headers['Content-Type']='application/json';if(etag)headers['If-Match']=etag;
      let r;try{r=await fetchImpl(u.toString(),{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:controller.signal,redirect:'error'});}catch{throw fail('Outlook-Anfrage fehlgeschlagen; Ergebnis vor Wiederholung abgleichen',502,'OUTLOOK_TRANSPORT');}
      if(!r.ok)throw fail(`Outlook antwortete mit HTTP ${r.status}`,r.status===404?404:r.status===412?409:502,'OUTLOOK_HTTP');
      if(r.status===204)return null;
      try{return JSON.parse(await r.text());}catch{throw fail('Ungültige Outlook-Antwort; Ergebnis abgleichen',502,'OUTLOOK_RESPONSE');}
    }finally{clearTimeout(timer);}
  }
  const eventUrl=eventId=>`${GRAPH}/me/events/${encodeURIComponent(id(eventId))}`;
  async function owned(eventId,appointmentId) {
    const u=new URL(eventUrl(eventId));u.searchParams.set('$expand',EXPAND);
    const event=await request('GET',u.toString());
    if(marker(event)!==id(appointmentId))throw fail('Dieser Outlook-Termin gehört nicht zu KRISTERMIN',409,'OUTLOOK_OWNERSHIP');
    if(!allowInvitations&&event.attendees?.length)throw fail('Termin hat Teilnehmer; automatische Einladungen sind nicht freigegeben',409,'OUTLOOK_INVITATIONS');
    return event;
  }
  function payload(input) {
    const times=interval(input.start,input.end),out={start:{dateTime:times.start.replace(/Z$/,''),timeZone:'UTC'},end:{dateTime:times.end.replace(/Z$/,''),timeZone:'UTC'},showAs:'busy'};
    if(input.subject!==undefined){if(typeof input.subject!=='string'||!input.subject.trim()||input.subject.length>255)throw fail('Ungültiger Betreff');out.subject=input.subject;}
    if(input.body!==undefined){if(typeof input.body!=='string'||input.body.length>10000)throw fail('Ungültige Termininformation');out.body={contentType:'text',content:input.body};}
    if(input.location!==undefined)out.location={displayName:String(input.location).slice(0,255)};
    if(input.attendees?.length){if(!allowInvitations)throw fail('Kalendereinladungen sind nicht freigegeben',409,'OUTLOOK_INVITATIONS');if(!Array.isArray(input.attendees)||input.attendees.length>20)throw fail('Ungültige Teilnehmer');out.attendees=input.attendees.map(a=>{if(typeof a.email!=='string'||! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email))throw fail('Ungültige Teilnehmeradresse');return {emailAddress:{address:a.email,name:String(a.name||'').slice(0,150)},type:'required'};});}
    return out;
  }
  return {
    async listBusy({from,to,excludeEventId}={}) {
      const times=interval(from,to);if(Date.parse(times.end)-Date.parse(times.start)>190*86400000)throw fail('Kalenderzeitraum ist zu groß');
      const first=new URL(GRAPH+'/me/calendarView');first.searchParams.set('startDateTime',times.start);first.searchParams.set('endDateTime',times.end);first.searchParams.set('$top','100');first.searchParams.set('$select','id,start,end,showAs,isAllDay,isCancelled,transactionId');first.searchParams.set('$expand',EXPAND);
      let next=first.toString();const seen=new Set(),events=[];
      while(next){if(seen.has(next)||seen.size>=100)throw fail('Outlook-Paginierung unvollständig',502,'OUTLOOK_RESPONSE');seen.add(next);const page=await request('GET',next);if(!Array.isArray(page.value))throw fail('Outlook lieferte keine Terminliste',502,'OUTLOOK_RESPONSE');
        for(const event of page.value){if(event.isCancelled||event.id===excludeEventId||event.showAs==='free'&&!(blockAllDay&&event.isAllDay))continue;events.push(normalizeEvent(event));}
        next=page['@odata.nextLink']||null;
        if(next){let continuation;try{continuation=new URL(next);}catch{throw fail('Ungültige Outlook-Paginierung',502,'OUTLOOK_RESPONSE');}if(continuation.origin!=='https://graph.microsoft.com'||continuation.pathname!=='/v1.0/me/calendarView')throw fail('Ungültige Outlook-Paginierung',502,'OUTLOOK_RESPONSE');}
      }
      return events;
    },
    async getManagedEvent({eventId,appointmentId}){return normalizeEvent(await owned(eventId,appointmentId));},
    async createEvent(input) {
      const appointmentId=id(input.appointmentId),transactionId=id(input.transactionId);if(transactionId.length>255)throw fail('Ungültige Transaktions-ID');
      const body=payload(input);if(!body.subject)throw fail('Betreff erforderlich');
      Object.assign(body,{transactionId,sensitivity:'private',isReminderOn:false,singleValueExtendedProperties:[{id:MARKER,value:appointmentId}]});
      const event=await request('POST',GRAPH+'/me/calendar/events',body);if(!event?.id)throw fail('Outlook-Buchung nicht bestätigt',502,'OUTLOOK_RESPONSE');return {...normalizeEvent(event),appointmentId};
    },
    async updateEvent(input) {
      const existing=await owned(input.eventId,input.appointmentId);const event=await request('PATCH',eventUrl(input.eventId),payload(input),existing['@odata.etag']);return {...normalizeEvent(event),appointmentId:input.appointmentId};
    },
    async deleteEvent({eventId,appointmentId}) {
      const existing=await owned(eventId,appointmentId);await request('DELETE',eventUrl(eventId),undefined,existing['@odata.etag']);return {id:eventId,deleted:true};
    }
  };
}
module.exports={createOutlookClient,normalizeEvent,MARKER};
