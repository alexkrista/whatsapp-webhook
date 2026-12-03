"use strict";

const {PDFDocument,StandardFonts,rgb}=require("pdf-lib");
const {groups,categories,ruleLabel}=require("./diet-rules");
const {vacationDebit}=require("./vacation-entitlement");

const green=rgb(.10,.29,.22);
const ink=rgb(.13,.18,.16);
const muted=rgb(.32,.38,.35);
const line=rgb(.81,.87,.82);
const number=(value,maximumFractionDigits=4)=>Number(value).toLocaleString("de-AT",{maximumFractionDigits});
const hours=minutes=>`${Math.floor(minutes/60)}:${String(minutes%60).padStart(2,"0")}`;
const displayDate=date=>date.split("-").reverse().join(".");
const weekdays=["Mo","Di","Mi","Do","Fr","Sa","So"];
const safe=value=>String(value??"").replace(/≥/g,"ab").replace(/[^\x20-\x7e\xa0-\xff×÷–]/g,"?");

async function createRuleSheet({date,people,rules}) {
  const pdf=await PDFDocument.create();
  pdf.setTitle("KRISZEIT - Diäten und Urlaubsberechnung");
  pdf.setAuthor("Farben Krista · KRISZEIT");
  const regular=await pdf.embedFont(StandardFonts.Helvetica);
  const bold=await pdf.embedFont(StandardFonts.HelveticaBold);
  const width=595.28,height=841.89,left=48,right=547;
  for(const [index,person] of people.entries()){
    const page=pdf.addPage([width,height]);
    const text=(value,x,y,size=11,font=regular,color=ink)=>page.drawText(safe(value),{x,y,size,font,color});
    let y=height-58;
    const paragraph=(value,font=regular,size=11)=>{
      let row="";
      for(const token of safe(value).split(/\s+/)){
        const candidate=row?row+" "+token:token;
        if(row&&font.widthOfTextAtSize(candidate,size)>right-left){
          text(row,left,y,size,font);
          row=token;
          y-=16;
        }else row=candidate;
      }
      if(row)text(row,left,y,size,font);
      y-=24;
    };
    const heading=label=>{
      y-=13;
      page.drawLine({start:{x:left,y:y+15},end:{x:right,y:y+15},color:line,thickness:1});
      text(label,left,y-6,14,bold,green);
      y-=30;
    };

    text("FARBEN KRISTA  /  KRISZEIT",left,y,10,bold,green);
    text("Stand "+displayDate(date),right-102,y,10,regular,muted);
    y-=40;
    text("Diäten und Urlaubsberechnung",left,y,22,bold,green);
    y-=30;
    paragraph(person.name,bold,15);
    paragraph([person.number?"Personalnummer "+person.number:"",person.modelName].filter(Boolean).join("  |  "));
    heading("Diäten");
    const rows=rules[person.dietGroup]||[];
    paragraph(groups[person.dietGroup]||"Ohne automatische Diätenregel",bold);
    for(const rule of rows){
      const label=ruleLabel(rule).replace(" > "," mehr als ").replace(" ≥ "," ab ");
      paragraph(`${label} ergibt 1 Diät (${categories[rule.category]}).`);
    }
    if(rows.length>1)paragraph("Bei mehreren passenden Regeln zählt die erste in dieser Reihenfolge.");
    if(rows.length)paragraph("Der Einzelnachweis nennt die erfüllte Regel oder den Grund für 0 Diäten. Manuelle Korrekturen erscheinen gesondert.");

    heading("Urlaub");
    if(person.buak){
      paragraph("Urlaubsanspruch und Verbrauch werden im BUAK-Urlaubsnachweis geführt.",bold);
    }else if(person.entitlement){
      const v=person.entitlement;
      if(v.unit==="eightHourDay"){
        paragraph(`${v.fullTimeDays} Vollzeit-Tage × ${number(v.employmentPercent)} % = ${number(v.annualDays)} 8-Stunden-Tage pro Jahr.`,bold);
        paragraph(`${number(v.annualDays)} ÷ 12 = ${number(v.monthlyDays)} Tage Monatsgutschrift. Die Anzeige ist gerundet.`);
        paragraph("Abzug = gebuchte Urlaubsstunden ÷ 8. Pro Tag zählt höchstens das Tagessoll. An arbeitsfreien Tagen beträgt der Abzug 0.");
        const shifts=person.week.map((minutes,i)=>minutes?`${weekdays[i]} ${hours(minutes)} Std. ergibt ${number(vacationDebit(minutes,minutes,v.unit))} Tage`:"").filter(Boolean);
        if(shifts.length){
          paragraph(shifts.join("   |   "));
          const total=person.week.reduce((sum,minutes)=>sum+vacationDebit(minutes,minutes,v.unit),0);
          paragraph(`Eine volle Urlaubswoche verbraucht ${number(total)} 8-Stunden-Tage.`);
        }
      }else{
        paragraph(`${v.annualDays} Arbeitstage pro Jahr ÷ 12 = ${number(v.monthlyDays)} Tage Monatsgutschrift.`,bold);
        paragraph("Ein vollständig gebuchter Urlaubstag verbraucht 1 Arbeitstag. Bei einem Teilurlaub gilt Urlaubszeit ÷ Tagessoll. An arbeitsfreien Tagen beträgt der Abzug 0.");
      }
    }else{
      paragraph("Der Jahresanspruch konnte aus den hinterlegten Personaldaten nicht berechnet werden.",bold);
    }
    if(y<55)throw Error("Regelblatt überschreitet eine Seite.");
    page.drawLine({start:{x:left,y:52},end:{x:right,y:52},color:line,thickness:1});
    text("Interne Abrechnungsdokumentation",left,36,9,regular,muted);
    text(`${index+1} / ${people.length}`,right-33,36,9,regular,muted);
  }
  return Buffer.from(await pdf.save());
}

module.exports={createRuleSheet};
