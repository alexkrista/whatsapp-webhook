'use strict';

const {templateKey,renderMessage,DEFAULTS}=require('./kristermin-templates');
async function messageFor(job,{store,slots,templates}) {
  const a=await store.get(job.appointmentId);
  if(job.revision!==undefined&&a.revision!==job.revision)throw Object.assign(Error('Nachricht wurde durch Terminänderung überholt'),{status:409});
  const key=templateKey(job),template=(templates?(await templates.list()).templates:DEFAULTS).find(t=>t.key===key);
  if(!template)throw Error('Nachrichtenvorlage fehlt');
  const credentials=job.recipient==='customer'&&job.channel==='email'&&['booked','documents','reminder'].includes(job.kind)?await store.credentials(a.id):undefined;
  // An unavailable calendar must not prevent the cancellation acknowledgement.
  const alternatives=job.recipient==='customer'&&job.kind==='cancelled'&&job.actor==='provider'&&slots?await slots(a.id).catch(()=>[]):[];
  return renderMessage({template,job,appointment:a,credentials,alternatives});
}
function createSender({sendMail,sendWhatsApp}) {
  return async(job,context)=>{
    let message;
    const snapshots=typeof context.store.getMessageSnapshot==='function'&&typeof context.store.saveMessageSnapshot==='function';
    if(snapshots)message=await context.store.getMessageSnapshot(job.id);
    if(message){const current=await context.store.get(job.appointmentId);if(job.revision!==undefined&&current.revision!==job.revision)throw Object.assign(Error('Nachricht wurde durch Terminänderung überholt'),{status:409});}
    else {message=await messageFor(job,context);if(snapshots)message=await context.store.saveMessageSnapshot(job.id,message,job.leaseToken);}
    if(job.channel==='email') {
      if(!sendMail)throw Error('E-Mail nicht eingerichtet');
      const result=await sendMail({to:job.contact,...message,idempotencyKey:job.id,messageId:`<${Buffer.from(job.id).toString('base64url')}@kristermin.krista.at>`});
      if(!result?.accepted?.length)throw Error('E-Mail nicht angenommen');
      return result;
    }else if(job.channel==='whatsapp') {
      if(!sendWhatsApp)throw Error('WhatsApp-Terminerinnerung nicht eingerichtet');
      // The adapter must use an approved template where required and reject non-delivery.
      return sendWhatsApp({to:job.contact,text:message.text,kind:job.kind,idempotencyKey:job.id});
    }else throw Error('Unbekannter Versandkanal');
  };
}
module.exports={messageFor,createSender};
