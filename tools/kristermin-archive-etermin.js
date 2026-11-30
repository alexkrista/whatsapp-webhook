#!/usr/bin/env node
'use strict';

// Local archival only. GET operations, no appointment/customer mutations.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {createEterminClient}=require('../kristermin-etermin-client');

function validDate(value) {if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)throw Error('Explicit --from and --to dates must use YYYY-MM-DD');return value;}
function monthWindows(from,to) {
  validDate(from);validDate(to);if(from>to)throw Error('--from must be on or before --to');
  const windows=[];let start=from;
  do {const d=new Date(start+'T00:00:00Z');d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+1);const boundary=d.toISOString().slice(0,10);const end=boundary<to?boundary:to;windows.push({start,end});if(windows.length>600)throw Error('Maximum archive period is 600 months');if(end===to)break;start=end;}while(true);
  // Adjacent queries intentionally share the boundary day: the vendor does not
  // specify inclusive/exclusive date filters. Raw records remain unchanged.
  return windows;
}
async function safeOutput(output) {
  if(typeof output!=='string'||!path.isAbsolute(output))throw Error('--output must be an absolute directory outside Git');
  const resolved=path.resolve(output);
  try {await fs.lstat(resolved);throw Error('Archive output already exists; choose a new directory');}catch(e){if(e.code!=='ENOENT')throw e;}
  let existing=path.dirname(resolved);
  while(true){try{existing=await fs.realpath(existing);break;}catch(e){if(e.code!=='ENOENT')throw e;const parent=path.dirname(existing);if(parent===existing)throw e;existing=parent;}}
  for(let current=existing;;current=path.dirname(current)){
    try {await fs.lstat(path.join(current,'.git'));throw Error('Archive output must be outside any Git checkout');}catch(e){if(e.code!=='ENOENT')throw e;}
    if(path.dirname(current)===current)break;
  }
  return resolved;
}
async function archiveEtermin({client,output,from,to,now=()=>new Date()}={}) {
  const windows=monthWindows(from,to),directory=await safeOutput(output);
  if(!client||typeof client.listCalendars!=='function'||typeof client.listServices!=='function'||typeof client.listAppointments!=='function')throw Error('Read-only archive client is required');
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const manifest={formatVersion:1,source:'eTermin REST API',createdAt:now().toISOString(),requestedPeriod:{from,to},readOnly:true,complete:false,scope:['calendar definitions','service definitions','appointments by calendar and month'],boundaryPolicy:'Monthly ranges overlap on boundary dates; raw files preserve any duplicates.',files:[],failures:[],counts:{calendars:0,services:0,rawAppointmentRows:0,uniqueAppointmentIds:0}};
  const ids=new Set();
  async function save(name,value,count) {
    const content=JSON.stringify(value,null,2)+'\n';await fs.writeFile(path.join(directory,name),content,{encoding:'utf8',mode:0o600,flag:'wx'});
    manifest.files.push({name,records:count,bytes:Buffer.byteLength(content),sha256:crypto.createHash('sha256').update(content).digest('hex')});
  }
  async function operation(name,fn) {
    try{return await fn();}catch(e){manifest.failures.push({operation:name,code:typeof e.code==='string'&&/^[A-Z_]+$/.test(e.code)?e.code:'ARCHIVE_FAILED',status:Number.isInteger(e.status)?e.status:null});return null;}
  }
  try {
    const calendars=await operation('calendars',async()=>{const rows=await client.listCalendars();if(!Array.isArray(rows))throw Error('Invalid calendars');await save('calendars.json',rows,rows.length);manifest.counts.calendars=rows.length;return rows;});
    await operation('services',async()=>{const rows=await client.listServices();if(!Array.isArray(rows))throw Error('Invalid services');await save('services.json',rows,rows.length);manifest.counts.services=rows.length;});
    if(calendars)for(let i=0;i<calendars.length;i++) {
      const calendarId=String(calendars[i].CalendarID||'');
      if(!/^\d+$/.test(calendarId)){manifest.failures.push({operation:`calendar-${i+1}`,code:'INVALID_CALENDAR_ID',status:null});continue;}
      for(let m=0;m<windows.length;m++) {
        const window=windows[m],name=`appointments-calendar-${i+1}-${window.start}-${window.end}.json`;
        await operation(name,async()=>{const rows=await client.listAppointments({...window,calendarId});if(!Array.isArray(rows))throw Error('Invalid appointments');await save(name,rows,rows.length);manifest.counts.rawAppointmentRows+=rows.length;for(const row of rows){const identity=row.ExternalID||row.ID;if(identity!==undefined&&identity!==null)ids.add(calendarId+':'+identity);else manifest.failures.push({operation:name,code:'APPOINTMENT_ID_MISSING',status:null});}});
      }
    }
    manifest.counts.uniqueAppointmentIds=ids.size;manifest.complete=manifest.failures.length===0;
  }finally {
    await fs.writeFile(path.join(directory,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{encoding:'utf8',mode:0o600,flag:'wx'});
  }
  return {directory,manifest};
}
async function main(args=process.argv.slice(2),env=process.env) {
  const input={};for(let i=0;i<args.length;i+=2){const flag=args[i];if(!['--output','--from','--to'].includes(flag)||!args[i+1]||Object.hasOwn(input,flag.slice(2)))throw Error('Usage: --output ABSOLUTE_DIRECTORY --from YYYY-MM-DD --to YYYY-MM-DD');input[flag.slice(2)]=args[i+1];}
  monthWindows(input.from,input.to);await safeOutput(input.output);
  const client=createEterminClient({publicKey:env.ETERMIN_PUBLIC_KEY,privateKey:env.ETERMIN_READ_ONLY_PRIVATE_KEY||env.ETERMIN_PRIVATE_KEY,allowWrites:false});
  const result=await archiveEtermin({...input,client});
  process.stdout.write(JSON.stringify({complete:result.manifest.complete,files:result.manifest.files.length,counts:result.manifest.counts,failures:result.manifest.failures.length})+'\n');
  if(!result.manifest.complete)process.exitCode=1;
  return result;
}
if(require.main===module)main().catch(()=>{process.stderr.write('Archivierung fehlgeschlagen. Parameter und API-Zugang prüfen; gegebenenfalls manifest.json im Ausgabeverzeichnis prüfen.\n');process.exitCode=1;});
module.exports={archiveEtermin,monthWindows,safeOutput,main};
