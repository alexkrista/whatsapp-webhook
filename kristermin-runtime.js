'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
function credentialKey(dataDir,configured){
 if(configured)return configured;
 const file=path.join(dataDir,'_system','kristermin','credential.key');
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 try{fs.writeFileSync(file,crypto.randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}
 const key=fs.readFileSync(file,'utf8').trim();
 if(!/^[a-f0-9]{64}$/.test(key))throw Error('KRISTERMIN-Zugangsschlüssel ungültig');
 return key;
}
function whatsappReady(templates){return ['booked','reminder','cancelled','rescheduled'].every(kind=>templates[kind]?.status==='APPROVED'&&templates[kind]?.name&&templates[kind]?.language);}
module.exports={credentialKey,whatsappReady};
