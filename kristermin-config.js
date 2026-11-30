'use strict';
// Observed in the existing eTermin booking form on 2026-11-30.
// Legacy :01 end times are preserved; no silent normalization.
const bookingConfig={
  timeZone:'Europe/Vienna',
  requiredFields:['salutation','firstName','lastName','street','postalCode','city','whatsapp','email','topic'],
  weeklyAvailability:{Mon:[['09:00','18:01']],Tue:[['09:00','18:01']],Wed:[['09:00','18:01']],Thu:[['09:00','18:01']],Fri:[['09:00','17:01']],Sat:[['09:00','12:01']],Sun:[['09:00','09:01']]},
  exceptions:{},
};
const topics=['Kalk','Tapete','Fugenlos','Farbberatung','KT Color','Infrarotheizung','Allgemeine Beratung','WDVS','Innenputz','Akustik','ATRIUM Wohnbau'];
module.exports={bookingConfig,topics};
