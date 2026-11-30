'use strict';

const when = value => new Intl.DateTimeFormat('de-AT',{timeZone:'Europe/Vienna',dateStyle:'full',timeStyle:'short'}).format(new Date(value));
async function messageFor(job,{store,slots}) {
  const a=await store.get(job.appointmentId);
  if(job.revision!==undefined&&a.revision!==job.revision)throw Object.assign(Error('Nachricht wurde durch Terminänderung überholt'),{status:409});
  const customer=job.recipient==='customer';
  let subject='Ihr Beratungstermin bei Farben Krista';
  let text=`${a.serviceName}\n${when(a.start)}\nTerminnummer: ${a.number}`;
  if(job.kind==='reminder')text=(customer?'Wir freuen uns auf unseren Termin in zwei Stunden.':'Terminerinnerung in zwei Stunden.')+'\n\n'+text;
  if(job.kind==='documents') {
    subject='Fotos und Pläne für unseren morgigen Termin';
    text='Falls Sie Fotos oder Pläne haben, laden Sie diese gerne vor unserem morgigen Termin im Kundenportal hoch. Sie können dort auch „Ich habe keine Unterlagen“ auswählen.\n\n'+text;
  }
  if(job.kind==='cancelled') {
    subject='Termin abgesagt · Farben Krista';
    text=(job.actor==='provider'?'Es tut uns leid: Leider müssen wir unseren vereinbarten Termin absagen.':customer?'Ihre Stornierung ist bei uns eingegangen.':'Der Kunde hat seinen Termin storniert.')+'\n\n'+text;
    if(job.actor==='provider'&&job.reason)text+='\n\n'+job.reason;
    if(customer&&job.actor==='provider') {
      // Cancellation acknowledgement must still arrive when calendar lookup fails.
      const alternatives=await slots(a.id).catch(()=>[]);
      text+=alternatives.length?'\n\nMögliche Ersatztermine (noch nicht reserviert):\n'+alternatives.slice(0,3).map(s=>when(s.start)).join('\n'):'\n\nBitte kontaktieren Sie uns für einen Ersatztermin.';
    }
  }
  if(job.kind==='rescheduled')text='Der Termin wurde verschoben.\n\n'+text;
  if(customer&&job.channel==='email'&&['booked','documents','reminder'].includes(job.kind)) {
    const credentials=await store.credentials(a.id);
    text+=`\n\nKundenportal: Öffnen Sie unsere Website und wählen Sie „Kundenportal“, dann „Mein Beratungstermin“.\nTerminnummer: ${credentials.number}\nPasswort: ${credentials.password}\nDort können Sie Unterlagen hochladen und Ihren Termin jederzeit verschieben oder stornieren.`;
  }
  return {subject,text};
}
function createSender({sendMail,sendWhatsApp}) {
  return async(job,context)=>{
    const message=await messageFor(job,context);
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
