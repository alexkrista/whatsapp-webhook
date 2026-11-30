'use strict';

const {possibleAccountName}=require('./camper-public/finance');
const lengths={AD:24,AL:28,AT:20,BE:16,BG:22,CH:21,CY:28,CZ:24,DE:22,DK:18,EE:20,ES:24,FI:18,FR:27,GB:22,GI:23,GR:27,HR:21,HU:28,IE:22,IS:26,IT:27,LI:21,LT:20,LU:20,LV:21,MC:27,MD:24,ME:22,MK:19,MT:31,NL:18,NO:15,PL:28,PT:25,RO:24,RS:22,SE:24,SI:19,SK:24,SM:27,VA:22};
const nonEEA=new Set('AD AL CH GB GI MC MD ME MK RS SM VA'.split(' '));
function normalizeIban(raw){
 const iban=String(raw||'').replace(/\s/g,'').toUpperCase();
 if(!iban)return '';
 if(!/^[A-Z]{2}\d{2}[A-Z\d]+$/.test(iban)||lengths[iban.slice(0,2)]!==iban.length)throw Error('Bitte eine gültige SEPA-IBAN des Lieferanten eingeben.');
 const digits=(iban.slice(4)+iban.slice(0,4)).replace(/[A-Z]/g,c=>String(c.charCodeAt(0)-55));
 let mod=0;
 for(const digit of digits)mod=(mod*10+Number(digit))%97;
 if(mod!==1)throw Error('Die Prüfziffer der Empfänger-IBAN stimmt nicht.');
 return iban;
}
function field(value,max){
 if(value!=null&&typeof value!=='string')throw Error('Ungültige Zahlungsdaten.');
 const s=(value||'').trim();
 if(s.length>max||/[\x00-\x1f\x7f]/.test(s))throw Error('Bitte die Zahlungsdaten einzeilig und vollständig eingeben.');
 return s;
}
function invoiceTerms(input){
 const {totalMinor}=input;
 if(!Number.isSafeInteger(totalMinor)||totalMinor<=0||totalMinor>99999999999)throw Error('Bitte den vollständigen EUR-Rechnungsbetrag in Cent prüfen.');
 const bic=field(input.bic,11).toUpperCase();
 if(bic&&!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/.test(bic))throw Error('Bitte den BIC der Empfängerbank prüfen.');
 const payable=input.payableMinor;
 if(payable!=null&&(!Number.isSafeInteger(payable)||payable<=0||payable>totalMinor))throw Error('Der ausgewiesene Zahlbetrag ist ungültig.');
 const payee=field(input.payee,70);
 if(payee&&!possibleAccountName(payee))throw Error('Bitte den Namen des Empfängers vom Originalbeleg übernehmen.');
 return {totalMinor,...(payable==null?{}:{payableMinor:payable}),currency:'EUR',payee,iban:normalizeIban(input.iban),bic,reference:field(input.reference,140)};
}
function paymentPayload(terms,due){
 if(!terms||terms.currency!=='EUR')throw Error('Für den Zahlungs-QR wird eine EUR-Rechnung benötigt.');
 const missing=[['payee','Empfänger'],['iban','IBAN'],['reference','Zahlungsreferenz oder Belegnummer']].filter(([key])=>!terms[key]).map(([,label])=>label);
 if(missing.length)throw Error('Bitte ergänzen: '+missing.join(', ')+'.');
 if(!possibleAccountName(terms.payee))throw Error('Bitte den Namen des Empfängers vom Originalbeleg übernehmen.');
 if(nonEEA.has(terms.iban.slice(0,2))&&!terms.bic)throw Error('Für diese Empfängerbank bitte den BIC ergänzen.');
 if(!Number.isSafeInteger(due)||due<=0||due>terms.totalMinor)throw Error('Für diese Rechnung ist kein gültiger Restbetrag offen.');
 // A valid RF creditor reference is transmitted in the structured EPC field.
 const ref=terms.reference.replace(/\s/g,'').toUpperCase();
 let structured='';
 if(/^RF\d{2}[A-Z\d]{1,21}$/.test(ref)){
  const numeric=(ref.slice(4)+ref.slice(0,4)).replace(/[A-Z]/g,c=>String(c.charCodeAt(0)-55));
  if(BigInt(numeric)%97n===1n)structured=ref;
 }
 const lines=['BCD','002','1','SCT',terms.bic,terms.payee,terms.iban,'EUR'+(due/100).toFixed(2),'',structured];
 if(!structured)lines.push(terms.reference);
 const payload=lines.join('\n');
 if(Buffer.byteLength(payload)>331)throw Error('Der Zahlungszweck ist für einen SEPA-QR zu lang.');
 return payload;
}
module.exports={invoiceTerms,paymentPayload,normalizeIban,possibleAccountName};
