# coding: utf-8
from __future__ import annotations
import hashlib
import json
from datetime import datetime

METHODS={"unknown","transfer","direct_debit","revolut_business","revolut","revolut_any","cash","alex_private"}
STATUSES={"open","sepa_submitted","paid"}
OPEN_ITEMS_CUTOFF="2025-11-26"

def norm_method(v):
    r=str(v or "").strip().lower().replace("-","_").replace(" ","_")
    return {"":"unknown","zahlung":"transfer","ueberweisung":"transfer","überweisung":"transfer","sepa":"transfer","bank":"transfer","einzug":"direct_debit","lastschrift":"direct_debit","abbucher":"direct_debit","revolut_any":"revolut_any","revolut_beide":"revolut_any","revolut_business":"revolut_business","revolut_business_api":"revolut_business","business":"revolut_business","kreditkarte":"revolut","karte":"revolut","barzahlung":"cash","bar":"cash","kassa":"cash"}.get(r,r if r in METHODS else "unknown")

def winworker_method(explicit, source_label):
    """Keep an explicit Brain choice; otherwise recognize WinWorker direct-debit labels."""
    method=norm_method(explicit)
    if method!="unknown": return method
    label=str(source_label or "").strip().casefold()
    if any(token in label for token in ("lastschrift","einzug","abbucher")):
        return "direct_debit"
    return method

def norm_status(v):
    r=str(v or "").strip().lower().replace("-","_").replace(" ","_")
    return {"":"open","offen":"open","sepa":"sepa_submitted","sepa_uebergeben":"sepa_submitted","sepa_übergeben":"sepa_submitted","uebergeben":"sepa_submitted","übergeben":"sepa_submitted","bezahlt":"paid","closed":"paid","geschlossen":"paid"}.get(r,r if r in STATUSES else "open")

def payment_id(source,source_id):
    h=hashlib.sha256(f"{source}:{source_id}".encode("utf-8","ignore")).hexdigest()[:20].upper()
    return f"KRI-{h}"

class FinanceStore:
    def __init__(self,ns): self.ns=ns
    def con(self):
        f=self.ns.get("_capture_connection"); db=self.ns.get("CAPTURE_DB")
        if not callable(f): raise RuntimeError("KRISTINE-Datenbank nicht verfügbar.")
        c=f(db)
        c.execute("CREATE TABLE IF NOT EXISTS brain_op_overrides(source TEXT NOT NULL,source_id TEXT NOT NULL,status TEXT NOT NULL,note TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(source,source_id))")
        c.execute("CREATE TABLE IF NOT EXISTS brain_payment_meta(source TEXT NOT NULL,source_id TEXT NOT NULL,payment_method TEXT NOT NULL DEFAULT 'unknown',payment_status TEXT NOT NULL DEFAULT 'open',payment_id TEXT NOT NULL DEFAULT '',note TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(source,source_id))")
        c.execute("CREATE TABLE IF NOT EXISTS brain_invoice_status_overrides(source TEXT NOT NULL,source_id TEXT NOT NULL,status TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(source,source_id))")
        c.execute("CREATE TABLE IF NOT EXISTS brain_creditor_details(source TEXT NOT NULL,source_id TEXT NOT NULL,dunning_level INTEGER NOT NULL DEFAULT 0,fees_amount REAL NOT NULL DEFAULT 0,note TEXT NOT NULL DEFAULT '',updated_by TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL,PRIMARY KEY(source,source_id))")
        c.execute("CREATE TABLE IF NOT EXISTS brain_supplier_pending_payments(id INTEGER PRIMARY KEY AUTOINCREMENT,source TEXT NOT NULL,source_id TEXT NOT NULL,batch_ref TEXT NOT NULL,amount REAL NOT NULL,remaining REAL NOT NULL,currency TEXT NOT NULL DEFAULT 'EUR',status TEXT NOT NULL DEFAULT 'submitted',created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(source,source_id,batch_ref))")
        c.execute("CREATE INDEX IF NOT EXISTS idx_brain_supplier_pending ON brain_supplier_pending_payments(source,source_id,status)")
        c.execute("CREATE TABLE IF NOT EXISTS brain_sepa_batches(id INTEGER PRIMARY KEY AUTOINCREMENT,created_at TEXT NOT NULL,filename TEXT NOT NULL,transaction_count INTEGER NOT NULL,total_amount REAL NOT NULL,currency TEXT NOT NULL DEFAULT 'EUR',summary TEXT NOT NULL DEFAULT '',items_json TEXT NOT NULL DEFAULT '[]',xml_text TEXT NOT NULL)")
        c.execute("CREATE TABLE IF NOT EXISTS brain_supplier_credit_links(credit_id TEXT PRIMARY KEY,invoice_id TEXT NOT NULL UNIQUE,credit_number TEXT NOT NULL,amount_cents INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")
        c.commit(); return c
    def credit_overlay(self, rows):
        c=self.con()
        try:
            links=c.execute("SELECT * FROM brain_supplier_credit_links").fetchall()
        finally:c.close()
        invoices={r["invoice_id"]:r for r in links}
        credits={r["credit_id"]:r for r in links}
        for row in rows:
            if row.get("source")!="KRISTINE":continue
            link=invoices.get(str(row["id"]))
            if link:
                value=link["amount_cents"]/100
                remaining=max(0,round(float(row.get("openAmount",row["amount"]) if row.get("openAmount") is not None else row["amount"])-value,2))
                row.update(creditOffset=value,creditNumber=link["credit_number"],openAmount=remaining,amount=remaining)
                if not remaining:row.update(paymentStatus="paid",paymentState="paid")
            elif str(row["id"]) in credits:
                row.update(paymentStatus="paid",paymentState="paid",openAmount=0)
        return rows

    def link_supplier_credit(self, invoice, credit):
        from brain_bank_assignment import LOCK
        with LOCK:
            overlay=self.ns.get('bank_supplier_overlay')
            if callable(overlay):
                checked=overlay([credit], True)[0]
                if float(checked.get('bankPaid') or 0)>0:
                    raise ValueError('Diese Gutschrift wurde bereits ganz oder teilweise per Bank erstattet.')
            return self._link_supplier_credit(invoice, credit)

    def _link_supplier_credit(self, invoice, credit):
        cents=round(-float(credit["amount"])*100)
        c=self.con()
        try:
            c.execute("BEGIN IMMEDIATE")
            if c.execute("SELECT 1 FROM brain_supplier_pending_payments WHERE source='KRISTINE' AND source_id=? AND status='submitted' AND remaining>0",(invoice["id"],)).fetchone():
                raise ValueError("Die Rechnung wurde bereits zur Zahlung übergeben.")
            exists=c.execute("SELECT invoice_id,credit_id FROM brain_supplier_credit_links WHERE credit_id=? OR invoice_id=?",(credit["id"],invoice["id"])).fetchone()
            if exists:raise ValueError("Für einen der Belege besteht bereits eine Gegenverrechnung.")
            c.execute("INSERT INTO brain_supplier_credit_links(credit_id,invoice_id,credit_number,amount_cents) VALUES(?,?,?,?)",(credit["id"],invoice["id"],credit["invoiceNumber"],cents))
            c.commit()
        finally:c.close()
    def creditor_details(self):
        c=self.con()
        try:
            rows=c.execute("SELECT source,source_id,dunning_level,fees_amount,note,updated_by,updated_at FROM brain_creditor_details").fetchall()
            return {(str(r["source"]),str(r["source_id"])):{"dunningLevel":int(r["dunning_level"] or 0),"feesAmount":round(float(r["fees_amount"] or 0),2),"creditorNote":str(r["note"] or ""),"creditorUpdatedBy":str(r["updated_by"] or ""),"creditorUpdatedAt":str(r["updated_at"] or "")} for r in rows}
        finally:c.close()
    def set_creditor_details(self,source,source_id,dunning_level=0,fees_amount=0,note="",updated_by=""):
        source=str(source or "").strip();source_id=str(source_id or "").strip()
        if source not in {"WinWorker","KRISTINE"} or not source_id:raise ValueError("Ungültige Rechnung.")
        level=int(dunning_level or 0);fees=round(float(fees_amount or 0),2)
        if level<0 or level>9:raise ValueError("Mahnstufe muss zwischen 0 und 9 liegen.")
        if fees<0 or fees>10000:raise ValueError("Spesen müssen zwischen 0,00 und 10.000,00 EUR liegen.")
        actor=str(updated_by or "").strip()
        if not actor or actor.casefold() in {"unbekannt","unknown","system"}:
            raise ValueError("Bitte die tatsächliche Bearbeiterin oder den Bearbeiter angeben.")
        if len(actor)>100:
            raise ValueError("Bearbeitername ist zu lang.")
        saved={"dunningLevel":level,"feesAmount":fees,"creditorNote":str(note or "").strip()[:1000],"creditorUpdatedBy":actor,"creditorUpdatedAt":datetime.now().isoformat(timespec="seconds")}
        c=self.con()
        try:
            c.execute("INSERT INTO brain_creditor_details(source,source_id,dunning_level,fees_amount,note,updated_by,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source,source_id) DO UPDATE SET dunning_level=excluded.dunning_level,fees_amount=excluded.fees_amount,note=excluded.note,updated_by=excluded.updated_by,updated_at=excluded.updated_at",(source,source_id,level,fees,saved["creditorNote"],saved["creditorUpdatedBy"],saved["creditorUpdatedAt"]))
            c.commit();return saved
        finally:c.close()
    def meta(self):
        c=self.con()
        try:
            rows=c.execute("SELECT source,source_id,payment_method,payment_status,payment_id,note,updated_at FROM brain_payment_meta").fetchall()
            return {(str(r["source"]),str(r["source_id"])):{"paymentMethod":norm_method(r["payment_method"]),"paymentStatus":norm_status(r["payment_status"]),"paymentId":str(r["payment_id"] or ""),"paymentNote":str(r["note"] or ""),"paymentUpdatedAt":str(r["updated_at"] or "")} for r in rows}
        finally:c.close()
    def status_overrides(self):
        c=self.con()
        try:return {(str(r["source"]),str(r["source_id"])):norm_status(r["status"]) for r in c.execute("SELECT source,source_id,status FROM brain_invoice_status_overrides").fetchall()}
        finally:c.close()
    def set_status_override(self,source,source_id,status=None):
        source=str(source or "").strip();source_id=str(source_id or "").strip()
        if source not in {"WinWorker","KRISTINE"} or not source_id:raise ValueError("Ungültige Rechnung.")
        c=self.con()
        try:
            if status is None:c.execute("DELETE FROM brain_invoice_status_overrides WHERE source=? AND source_id=?",(source,source_id))
            else:c.execute("INSERT INTO brain_invoice_status_overrides(source,source_id,status,updated_at) VALUES(?,?,?,?) ON CONFLICT(source,source_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at",(source,source_id,norm_status(status),datetime.now().isoformat(timespec="seconds")))
            c.commit()
        finally:c.close()
    def set_meta(self,source,source_id,method=None,status=None,note=None,connection=None):
        source=str(source or "").strip(); source_id=str(source_id or "").strip()
        if source not in {"WinWorker","KRISTINE"} or not source_id: raise ValueError("Ungültige Rechnung.")
        c=connection if connection is not None else self.con()
        try:
            old=c.execute("SELECT payment_method,payment_status,payment_id,note FROM brain_payment_meta WHERE source=? AND source_id=?",(source,source_id)).fetchone()
            m=norm_method(method if method is not None else (old["payment_method"] if old else "unknown")); s=norm_status(status if status is not None else (old["payment_status"] if old else "open"))
            n=str(note if note is not None else (old["note"] if old else "") or "").strip()[:1000]; pid=str(old["payment_id"] or "") if old else ""
            if m=="alex_private": s="paid"
            if m=="transfer" and not pid: pid=payment_id(source,source_id)
            if m!="transfer" and s=="sepa_submitted": s="open"
            c.execute("INSERT INTO brain_payment_meta(source,source_id,payment_method,payment_status,payment_id,note,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source,source_id) DO UPDATE SET payment_method=excluded.payment_method,payment_status=excluded.payment_status,payment_id=excluded.payment_id,note=excluded.note,updated_at=excluded.updated_at",(source,source_id,m,s,pid,n,datetime.now().isoformat(timespec="seconds")))
            if connection is None:c.commit()
            return {"paymentMethod":m,"paymentStatus":s,"paymentId":pid,"paymentNote":n}
        finally:
            if connection is None:c.close()
    def pending_supplier_totals(self):
        c=self.con()
        try:
            rows=c.execute("SELECT source,source_id,SUM(remaining) AS amount FROM brain_supplier_pending_payments WHERE status='submitted' AND remaining>0.004 GROUP BY source,source_id").fetchall()
            return {(str(r["source"]),str(r["source_id"])):round(float(r["amount"] or 0),2) for r in rows}
        finally:c.close()
    def record_pending_supplier_payment(self,source,source_id,batch_ref,amount,currency="EUR"):
        source=str(source or "").strip();source_id=str(source_id or "").strip();batch_ref=str(batch_ref or "").strip()
        if source not in {"WinWorker","KRISTINE"} or not source_id or not batch_ref:raise ValueError("Ungültige Teilzahlung.")
        value=round(float(amount or 0),2)
        if value<=0:raise ValueError("Teilzahlung muss größer als 0,00 EUR sein.")
        now=datetime.now().isoformat(timespec="seconds");c=self.con()
        try:
            c.execute("INSERT INTO brain_supplier_pending_payments(source,source_id,batch_ref,amount,remaining,currency,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'submitted',?,?) ON CONFLICT(source,source_id,batch_ref) DO NOTHING",(source,source_id,batch_ref,value,value,str(currency or "EUR").upper(),now,now));c.commit()
        finally:c.close()
    def settle_pending_supplier_payment(self,source,source_id,amount):
        source=str(source or "").strip();source_id=str(source_id or "").strip();rest=round(float(amount or 0),2)
        if rest<=0:return {"settled":0.0,"unmatched":max(0.0,rest)}
        c=self.con();settled=0.0;now=datetime.now().isoformat(timespec="seconds")
        try:
            c.execute("BEGIN IMMEDIATE")
            rows=c.execute("SELECT id,remaining FROM brain_supplier_pending_payments WHERE source=? AND source_id=? AND status='submitted' AND remaining>0.004 ORDER BY id",(source,source_id)).fetchall()
            for row in rows:
                if rest<=0.004:break
                current=round(float(row["remaining"] or 0),2);used=min(current,rest);left=round(current-used,2);rest=round(rest-used,2);settled=round(settled+used,2)
                c.execute("UPDATE brain_supplier_pending_payments SET remaining=?,status=?,updated_at=? WHERE id=?",(left,"confirmed" if left<=0.004 else "submitted",now,int(row["id"])))
            c.commit();return {"settled":settled,"unmatched":max(0.0,rest)}
        except Exception:c.rollback();raise
        finally:c.close()
    def save_sepa_batch(self,filename,xml_text,items,total=None,created_at=None):
        created_at=str(created_at or datetime.now().isoformat(timespec="seconds"))
        rows=[]
        for item in items or []:
            amount=round(float(item.get("paymentAmount") if item.get("paymentAmount") is not None else item.get("amount") or 0),2)
            rows.append({"source":str(item.get("source") or ""),"id":str(item.get("id") or ""),"supplier":str(item.get("supplier") or item.get("accountHolder") or "Empfänger").strip(),"invoiceNumber":str(item.get("invoiceNumber") or "").strip(),"amount":amount,"currency":str(item.get("currency") or "EUR").upper()})
        if not rows: raise ValueError("Keine Zahlungen für das SEPA-Archiv vorhanden.")
        total=round(float(total if total is not None else sum(x["amount"] for x in rows)),2)
        summary=" · ".join(f'{x["supplier"]} {x["amount"]:.2f} {x["currency"]}' for x in rows)
        c=self.con()
        try:
            cur=c.execute("INSERT INTO brain_sepa_batches(created_at,filename,transaction_count,total_amount,currency,summary,items_json,xml_text) VALUES(?,?,?,?,?,?,?,?)",(created_at,str(filename or "SEPA.xml"),len(rows),total,"EUR",summary,json.dumps(rows,ensure_ascii=False),str(xml_text or "")))
            c.commit(); batch_id=int(cur.lastrowid)
        finally:c.close()
        return self.sepa_batch(batch_id)
    def _sepa_public(self,row,include_xml=False):
        if not row:return None
        try:items=json.loads(str(row["items_json"] or "[]"))
        except Exception:items=[]
        out={"id":int(row["id"]),"createdAt":str(row["created_at"] or ""),"filename":str(row["filename"] or "SEPA.xml"),"count":int(row["transaction_count"] or 0),"total":float(row["total_amount"] or 0),"currency":str(row["currency"] or "EUR"),"summary":str(row["summary"] or ""),"items":items}
        if include_xml:out["xml"]=str(row["xml_text"] or "")
        return out
    def sepa_batches(self,limit=100):
        c=self.con()
        try:return [self._sepa_public(row) for row in c.execute("SELECT * FROM brain_sepa_batches ORDER BY created_at DESC,id DESC LIMIT ?",(max(1,min(500,int(limit or 100))),)).fetchall()]
        finally:c.close()
    def sepa_batch(self,batch_id):
        c=self.con()
        try:return self._sepa_public(c.execute("SELECT * FROM brain_sepa_batches WHERE id=?",(int(batch_id),)).fetchone(),include_xml=True)
        finally:c.close()
    def legacy(self):
        c=self.con()
        try:return {str(r["source_id"]):dict(status=str(r["status"] or ""),note=str(r["note"] or ""),updatedAt=str(r["updated_at"] or "")) for r in c.execute("SELECT source_id,status,note,updated_at FROM brain_op_overrides WHERE source='WinWorker'").fetchall()}
        finally:c.close()
    def set_legacy(self,source_id,paid=True,note=""):
        source_id=str(source_id or "").strip()
        if not source_id.startswith("ww:"): raise ValueError("Ungültige WinWorker-OP.")
        c=self.con()
        try:
            if paid:c.execute("INSERT INTO brain_op_overrides(source,source_id,status,note,updated_at) VALUES('WinWorker',?,'paid',?,?) ON CONFLICT(source,source_id) DO UPDATE SET status='paid',note=excluded.note,updated_at=excluded.updated_at",(source_id,str(note or "")[:500],datetime.now().isoformat(timespec="seconds")))
            else:c.execute("DELETE FROM brain_op_overrides WHERE source='WinWorker' AND source_id=?",(source_id,))
            c.commit()
        finally:c.close()
    def ww(self,include_resolved=False):
        sql=self.ns.get("sql_connection"); pay=self.ns.get("_payment_state"); iso=self.ns.get("_iso_date"); lookup=self.ns.get("_pdf_paths_by_docids")
        if not callable(sql) or not callable(pay): return []
        legacy=self.legacy(); meta=self.meta(); overrides=self.status_overrides(); c=sql("WinWorker_Projekte_Standard")
        try: rows=c.cursor().execute("SELECT e.cID,e.sBelegnummer,e.dzBelegdatum,e.dblBruttoBetrag,e.lVonAdrIndex,e.sZahlungsStatus,e.sIban,e.sSwift,e.sBankkontoInhaber,dm.sDocID,k.sFirma,k.sName,k.sVorname FROM dbo.Eingangsbelege e LEFT JOIN dbo.DokumentenManagement dm ON dm.gID=e.gDMID LEFT JOIN WinWorker_Adressen_Standard.dbo.Kunden k ON k.StammIndex=e.lVonAdrIndex ORDER BY e.dzBelegdatum,e.cID").fetchall()
        finally:c.close()
        keep=[]; docs=[]
        for r in rows:
            sid=f"ww:{int(r.cID)}"; lg=legacy.get(sid); key=("WinWorker",sid); ex=meta.get(key,{}); source_state=norm_status(pay(r.sZahlungsStatus)); explicit=overrides.get(key)
            meta_state=norm_status(ex.get("paymentStatus")) if key in meta else "open"
            # Nur eine von KRISTINE protokollierte neue Uebergabe ist wartend.
            # Historische WinWorker-"SEPA uebergeben"-Zeilen bleiben erledigt.
            if meta_state=="sepa_submitted":effective_state="sepa_submitted"
            elif explicit:effective_state=explicit
            elif source_state!="open":effective_state=source_state
            elif bool(lg and lg.get("status")=="paid"):effective_state="paid"
            else:effective_state=meta_state
            # An SEPA uebergebene Rechnungen bleiben bis zum CAMT-Abgleich sichtbar,
            # werden aber von der Laufzeit-API getrennt von den offenen Rechnungen
            # ausgegeben. Nur wirklich bezahlte Zeilen verschwinden hier.
            if effective_state=="paid" and not include_resolved: continue
            doc=str(r.sDocID or "").strip(); docs.append(doc) if doc else None; keep.append((r,sid,doc,lg,ex,source_state,effective_state,explicit))
        paths={}
        if callable(lookup) and docs:
            try:paths=lookup(docs,include_text=False)
            except Exception:pass
        out=[]
        for r,sid,doc,lg,ex,source_state,st,explicit in keep:
            company=str(r.sFirma or "").strip(); person=" ".join(x for x in [str(r.sVorname or "").strip(),str(r.sName or "").strip()] if x); found=paths.get(doc,{}) if doc else {}; m=winworker_method(ex.get("paymentMethod"),r.sZahlungsStatus); dt=iso(r.dzBelegdatum) if callable(iso) else str(r.dzBelegdatum or "")[:10]
            out.append(dict(id=sid,docId=doc,supplier=company or person or f"WW-Adresse {r.lVonAdrIndex or ''}".strip(),invoiceNumber=str(r.sBelegnummer or "").strip(),invoiceDate=dt or "",dueDate=dt or "",amount=float(r.dblBruttoBetrag or 0),currency="EUR",iban=str(r.sIban or "").strip(),bic=str(r.sSwift or "").strip(),accountHolder=str(r.sBankkontoInhaber or "").strip(),paymentState=st,paymentStatus=st,sourcePaymentStatus=source_state,sourcePaymentLabel=str(r.sZahlungsStatus or "").strip(),paymentMethod=m,paymentId=str(ex.get("paymentId") or (payment_id("WinWorker",sid) if m=="transfer" else "")),workflowStatus="WinWorker",path=str(found.get("pdfPath") or found.get("originalPath") or ""),source="WinWorker",brainOverride=st if explicit and st!=source_state else ""))
        return out
    def kristine(self,include_resolved=False):
        f=self.ns.get("_capture_connection"); db=self.ns.get("CAPTURE_DB")
        if not callable(f): return []
        meta=self.meta(); c=f(db)
        try:
            where="" if include_resolved else "WHERE LOWER(COALESCE(payment_state,'open')) NOT IN ('paid','bezahlt','closed','geschlossen')"
            rows=c.execute(f"SELECT id,doc_id,supplier_name,supplier_invoice_number,invoice_date,COALESCE(NULLIF(net_due_date,''),NULLIF(due_date,''),invoice_date) due_date_effective,gross_amount,currency,iban,swift,account_holder,payment_state,workflow_status,pdf_path FROM incoming_invoices {where} ORDER BY due_date_effective,supplier_name COLLATE NOCASE,gross_amount").fetchall()
        finally:c.close()
        out=[]
        for r in rows:
            sid=f"kristine:{int(r['id'])}"; ex=meta.get(("KRISTINE",sid),{}); m=norm_method(ex.get("paymentMethod")); src=norm_status(r["payment_state"]); st="paid" if src=="paid" else norm_status(ex.get("paymentStatus"))
            if st=="paid" and not include_resolved: continue
            out.append(dict(id=sid,docId=str(r["doc_id"] or ""),supplier=str(r["supplier_name"] or ""),invoiceNumber=str(r["supplier_invoice_number"] or ""),invoiceDate=str(r["invoice_date"] or ""),dueDate=str(r["due_date_effective"] or ""),amount=float(r["gross_amount"] or 0),currency=str(r["currency"] or "EUR"),iban=str(r["iban"] or ""),bic=str(r["swift"] or ""),accountHolder=str(r["account_holder"] or ""),paymentState=st,paymentStatus=st,paymentMethod=m,paymentId=str(ex.get("paymentId") or (payment_id("KRISTINE",sid) if m=="transfer" else "")),workflowStatus=str(r["workflow_status"] or ""),path=str(r["pdf_path"] or ""),source="KRISTINE",brainOverride=""))
        return out
    def allocation_overlay(self, rows):
        """Apply existing statement allocations to the selectable invoice remainder."""
        factory=self.ns.get('_capture_connection')
        if not callable(factory):return rows
        c=factory(self.ns['CAPTURE_DB'])
        try:
            exists=c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='brain_statement_allocations'").fetchone()
            has_skonto=exists and 'skonto_amount' in {x['name'] for x in c.execute('PRAGMA table_info(brain_statement_allocations)')}
            has_fx=exists and 'invoice_currency_amount' in {x['name'] for x in c.execute('PRAGMA table_info(brain_statement_allocations)')}
            sum_expr=('COALESCE(invoice_currency_amount,ABS(amount)+skonto_amount)' if has_fx else 'ABS(amount)+skonto_amount') if has_skonto else 'ABS(amount)'
            totals={} if not exists else {(str(x['target_source']),str(x['target_id'])):round(float(x['allocated'] or 0),2) for x in c.execute("SELECT target_source,target_id,SUM("+sum_expr+") AS allocated FROM brain_statement_allocations WHERE category IN ('supplier_payment','direct_debit') GROUP BY target_source,target_id")}
        finally:c.close()
        for row in rows:
            original=round(float(row.get('amount') or 0),2)
            allocated=totals.get((str(row.get('source') or ''),str(row.get('id') or '')),0)
            row['invoiceAmount']=round(float(row.get('invoiceAmount') or original),2)
            row['allocatedAmount']=allocated
            if allocated:
                row['amount']=round((-1 if original<0 else 1)*max(0,abs(original)-allocated),2)
                row['paymentStatus']=row['paymentState']='paid' if abs(row['amount'])<=.005 else 'open'
        return rows

    def items(self,include_resolved=False):
        ww=self.ww(include_resolved); local=self.kristine(include_resolved); docs={str(x.get("docId") or "").strip() for x in local if str(x.get("docId") or "").strip()}; rows=[x for x in ww if str(x.get("docId") or "").strip() not in docs]+local
        if not include_resolved:
            # Stichtag fuer die operative OP-Liste. Die Originalbelege bleiben
            # erhalten und sind mit include_resolved weiterhin abrufbar.
            rows=[x for x in rows if not str(x.get("invoiceDate") or "").strip() or str(x.get("invoiceDate") or "")[:10]>=OPEN_ITEMS_CUTOFF]
        details=self.creditor_details()
        for row in rows:
            row["invoiceAmount"]=round(float(row.get("amount") or 0),2)
            row.update(details.get((str(row.get("source") or ""),str(row.get("id") or "")),{"dunningLevel":0,"feesAmount":0.0,"creditorNote":"","creditorUpdatedBy":"","creditorUpdatedAt":""}))
        rows=self.credit_overlay(self.allocation_overlay(rows))
        if not include_resolved:rows=[x for x in rows if norm_status(x.get('paymentStatus'))!='paid' and float(x.get('amount') or 0)>.005]
        rows.sort(key=lambda x:(str(x.get("dueDate") or x.get("invoiceDate") or ""),str(x.get("supplier") or "").lower(),float(x.get("amount") or 0))); return rows
