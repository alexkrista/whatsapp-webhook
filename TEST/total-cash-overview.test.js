const assert = require('assert');
const fs = require('fs');

const page = fs.readFileSync('public/konfipay.html', 'utf8');
const revolut = fs.readFileSync('brain_revolut_connection.py', 'utf8');

assert(page.includes("title.textContent='Gesamter Cash'"));
assert(page.includes("complete?'Bankkonten · erwartet':'Bankkonten · nach Umsätzen'"));
assert(page.includes("line('Revolut Business'"));
assert(page.includes("line('Revolut'"));
assert(page.includes("line('Kassastand'"));
assert(page.includes("line('Gesamt-Cash'"));
assert(page.includes("await renderLiquidity(data)"));
assert(page.includes('Promise.allSettled'));
assert(page.includes("line('Bekannter Cash · unvollständig'"));
assert(page.includes("timed('/incoming/revolut-personal/status',25000)"));
assert(page.includes("link('Revolut','/incoming/revolut-personal'"));
assert(page.includes("link('Revolut Business','/incoming/revolut'"));
assert(page.includes('revolut-transfer-prepare'));
assert(revolut.includes('@app.get("/revolut/balances")'));
assert(revolut.includes('totals={key: format(value, ".2f")'));
assert(revolut.includes('stale=True'));

const vm = require('node:vm');
const start = page.indexOf(" if(businessResult.status==='fulfilled'){");
const end = page.indexOf(" link('Revolut Business'",start);
const evaluateBusiness = new vm.Script(page.slice(start,end));
function businessRow(accounts, stale=false) {
 const result={complete:true,totals:{EUR:100},rows:[]};
 evaluateBusiness.runInNewContext({
   businessResult:{status:'fulfilled',value:{accounts,stale,totals:{EUR:'99999.00'}}},
   totals:result.totals,
   get complete(){return result.complete;},
   set complete(value){result.complete=value;},
   cents:value=>Math.round(Number(value)*100),
   decimal:value=>(value/100).toFixed(2),
   money:(value,currency)=>value+' '+currency,
   line:(label,value)=>result.rows.push([label,value])
 });
 return result;
}
const main={name:'Main',currency:'EUR',state:'active',balance:'42.60'};
const other=[
 {name:'MAN TGE WOMO',currency:'EUR',state:'active',balance:'23456.00'},
 {name:'Main',currency:'GBP',state:'active',balance:'20.00'},
 {name:'Revolut Business',currency:'EUR',state:'active',balance:'30.00'},
 {...main,state:'closed'}
];
assert.deepStrictEqual(businessRow([main,...other]),{complete:true,totals:{EUR:4360},rows:[['Revolut Business','42.60 EUR']]});
assert.equal(businessRow([main,...other],true).complete,false);
assert.equal(businessRow(other).totals.EUR,100);
assert.equal(businessRow([main,main]).complete,false);

console.log('OK: Gesamter Cash enthält Bank, Revolut, Revolut Business und Kassa.');
