# coding: utf-8
"""Banking views and journaled, explicitly confirmed SEPA transfers."""
from __future__ import annotations
import hashlib
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import urllib.parse
import uuid
import xml.etree.ElementTree as ET
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from flask import request, jsonify, Response
from brain_konfipay import ConnectionError, protect


def uid(value):
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        raise ConnectionError('Ungültige Dateikennung.') from None


def day(value):
    try:
        return date.fromisoformat(value).isoformat()
    except (ValueError, TypeError):
        raise ConnectionError('Bitte einen gültigen Zeitraum auswählen.') from None


def normalized(value):
    if isinstance(value, Decimal): return format(value, 'f')
    if isinstance(value, list): return [normalized(x) for x in value]
    if isinstance(value, dict): return {k: normalized(v) for k,v in value.items()}
    return value


def localname(node): return node.tag.rsplit('}',1)[-1]
def child(node,name):
    matches=[x for x in node if localname(x)==name]
    if len(matches)!=1: raise ConnectionError('SEPA-Struktur ungültig: '+name)
    return matches[0]
def value(node,path):
    for name in path.split('/'):
        node=child(node,name)
    return (node.text or '').strip()


def review_xml(xml, *, strict_ids=True, allow_past=False):
    if not isinstance(xml,str) or len(xml)>8_000_000 or '<!DOCTYPE' in xml.upper() or '<!ENTITY' in xml.upper():
        raise ConnectionError('Ungültige oder zu große SEPA-Datei.')
    try: root=ET.fromstring(xml)
    except ET.ParseError: raise ConnectionError('SEPA-XML konnte nicht gelesen werden.') from None
    if not re.fullmatch(r'\{urn:iso:std:iso:20022:tech:xsd:pain\.001\.001\.\d{2}\}Document',root.tag):
        raise ConnectionError('Nur SEPA-Überweisungen pain.001 werden unterstützt.')
    if any(localname(x)=='Signature' for x in root.iter()): raise ConnectionError('Signierte Dateien werden nicht unterstützt.')
    init=child(root,'CstmrCdtTrfInitn');header=child(init,'GrpHdr')
    ids=[value(header,'MsgId')];entries=[];keys=[]
    def verify(node,items):
        for tag,expected in [('NbOfTxs',str(len(items))),('CtrlSum',format(sum((Decimal(x['amount']) for x in items),Decimal(0)),'f'))]:
            elements=[x for x in node if localname(x)==tag]
            if len(elements)>1:raise ConnectionError('Doppelte SEPA-Kontrollangabe.')
            if elements:
                try: correct=Decimal(elements[0].text)==Decimal(expected)
                except Exception:correct=False
                if not correct:raise ConnectionError('Anzahl oder Kontrollsumme der SEPA-Datei stimmt nicht.')
    for block in [x for x in init if localname(x)=='PmtInf']:
        if value(block,'PmtMtd')!='TRF':raise ConnectionError('Nur Überweisungen werden unterstützt.')
        ids.append(value(block,'PmtInfId'));debtor=value(block,'DbtrAcct/Id/IBAN');execution=child(block,'ReqdExctnDt')
        execution=(execution.text or '').strip() if not len(execution) else (execution[0].text or '').strip()
        if not allow_past and day(execution)<date.today().isoformat():raise ConnectionError('Ein Ausführungstermin liegt in der Vergangenheit. Bitte die Quelldatei mit gültigem Termin neu erstellen.')
        items=[]
        for tx in [x for x in block if localname(x)=='CdtTrfTxInf']:
            amount=child(child(tx,'Amt'),'InstdAmt');raw=(amount.text or '').strip()
            if amount.get('Ccy')!='EUR' or not re.fullmatch(r'\d+(?:\.\d{1,2})?',raw) or Decimal(raw)<=0:
                raise ConnectionError('Nur positive EUR-Überweisungsbeträge sind zulässig.')
            item={'name':value(tx,'Cdtr/Nm'),'iban':value(tx,'CdtrAcct/Id/IBAN'),'debtorIban':debtor,'date':execution,
                  'amount':format(Decimal(raw),'.2f'),'endToEndId':value(tx,'PmtId/EndToEndId'),
                  'purpose':' · '.join((x.text or '') for x in tx.iter() if localname(x) in {'Ustrd','Ref'})}
            key=hashlib.sha256(json.dumps(item,sort_keys=True,ensure_ascii=False).encode()).hexdigest()
            keys.append(key);items.append(item)
        if not items:raise ConnectionError('Leerer Zahlungsblock.')
        verify(block,items);entries.extend(items)
    if not entries:raise ConnectionError('Keine Zahlungen gefunden.')
    verify(header,entries)
    if strict_ids and (any(not x or len(x)>35 for x in ids) or len(set(x[:16] for x in ids))!=len(ids)):
        raise ConnectionError('MsgId und PmtInfId müssen innerhalb der ersten 16 Zeichen eindeutig sein. Bitte die Dateien mit dem aktuellen Brain-Aufteiler erstellen.')
    return {'items':entries,'keys':keys,'ids':ids,'total':format(sum((Decimal(x['amount']) for x in entries),Decimal(0)),'.2f')}


def refresh_handover_dates(xml, now=None):
    """Refresh transmission dates without changing payees, amounts or payment IDs."""
    review_xml(xml, allow_past=True)
    if now is None:
        try:
            from zoneinfo import ZoneInfo
            now=datetime.now(ZoneInfo('Europe/Vienna'))
        except (ImportError, KeyError):
            now=datetime.now().astimezone()
    root=ET.fromstring(xml)
    namespace=root.tag.split('}')[0][1:]
    ET.register_namespace('',namespace)
    init=child(root,'CstmrCdtTrfInitn')
    child(child(init,'GrpHdr'),'CreDtTm').text=now.isoformat(timespec='seconds')
    today=now.date().isoformat()
    for block in [x for x in init if localname(x)=='PmtInf']:
        execution=child(block,'ReqdExctnDt')
        node=execution[0] if len(execution) else execution
        original=day((node.text or '').strip()[:10])
        instant=any(localname(node)=='LclInstrm' and any(localname(code)=='Cd' and (code.text or '').strip()=='INST' for code in node) for node in block.iter())
        if instant or original<today:
            node.text=today if localname(node)!='DtTm' else now.isoformat(timespec='seconds')
    return ET.tostring(root,encoding='unicode')


class Payments:
    def __init__(self,client):
        self.client=client;self.lock=threading.RLock();self.drafts={}
        self.path=client.store.folder/'payments.sqlite'

    def db(self):
        # This directory is created and ACL protected when the API key is saved.
        if not self.client.store.exists():raise ConnectionError('Bitte zuerst konfipay verbinden.')
        db=sqlite3.connect(str(self.path),timeout=15)
        db.row_factory=sqlite3.Row
        db.execute('CREATE TABLE IF NOT EXISTS transfers (id TEXT PRIMARY KEY, digest TEXT UNIQUE, name TEXT, total TEXT, count INTEGER, created TEXT, state TEXT, rid TEXT, status TEXT, error TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS payment_keys (fingerprint TEXT PRIMARY KEY, transfer_id TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS contents (transfer_id TEXT PRIMARY KEY, payload BLOB NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS payees (iban TEXT PRIMARY KEY, name TEXT NOT NULL, last_used TEXT NOT NULL)')
        return db

    def payroll_saved_load(self):
        db=self.db()
        try:
            db.execute('CREATE TABLE IF NOT EXISTS payroll_workspace (id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL, revision INTEGER NOT NULL, updated TEXT NOT NULL)')
            row=db.execute('SELECT payload,revision,updated FROM payroll_workspace WHERE id=1').fetchone()
            if not row:return {'revision':0,'updated':None,'files':[],'execution':'','priority':'normal','blocked':False}
            data=json.loads(protect(row['payload'],decrypt=True).decode('utf-8'))
            for item in data['files']:
                keys=review_xml(item['xml'],strict_ids=False,allow_past=True)['keys']
                already={i for i,key in enumerate(keys) if db.execute('SELECT 1 FROM payment_keys WHERE fingerprint=?',(key,)).fetchone()}
                item['processedIndexes']=sorted(set(item.get('processedIndexes',[]))|already)
                item['selectedIndexes']=[i for i in item['selectedIndexes'] if i not in item['processedIndexes']]
            return {**data,'revision':row['revision'],'updated':row['updated']}
        finally:db.close()

    def payroll_saved_save(self,data):
        files=data.get('files')
        if not isinstance(files,list) or len(files)>20 or sum(len(str(x.get('xml',''))) for x in files if isinstance(x,dict))>24_000_000:
            raise ConnectionError('Höchstens 20 XML-Dateien und insgesamt 24 MB speicherbar.')
        if type(data.get('revision')) is not int or data['revision']<0:
            raise ConnectionError('Entwurf bitte neu laden.')
        if data.get('priority') not in {'normal','instant'} or not isinstance(data.get('execution'),str) or len(data['execution'])>10:
            raise ConnectionError('Termin oder Überweisungsart ungültig.')
        clean=[]
        for item in files:
            if not isinstance(item,dict) or not isinstance(item.get('xml'),str) or not isinstance(item.get('name'),str):
                raise ConnectionError('Eine XML-Datei fehlt.')
            if len(item['name'])>180 or not item['name'].lower().endswith('.xml') or len(item['xml'])>8_000_000:
                raise ConnectionError('XML-Datei zu groß oder Dateiname ungültig.')
            reviewed=review_xml(item['xml'],strict_ids=False,allow_past=True)
            selected=item.get('selectedIndexes');processed=item.get('processedIndexes',[])
            for indexes in (selected,processed):
                if (not isinstance(indexes,list) or len(set(map(str,indexes)))!=len(indexes) or
                    any(type(i) is not int or i<0 or i>=len(reviewed['items']) for i in indexes)):
                    raise ConnectionError('Auswahl der Einzelzahlungen ungültig.')
            if item.get('category') not in {'wages','contributions'} or not isinstance(item.get('period'),str) or len(item['period'])>12:
                raise ConnectionError('Lohnmonat oder Abgabentermin ungültig.')
            clean.append({**{k:item[k] for k in ['name','xml','category','period','selectedIndexes']},'processedIndexes':processed})
        payload=protect(json.dumps({'files':clean,'execution':data['execution'],'priority':data['priority'],
                                    'blocked':data.get('blocked') is True},ensure_ascii=False).encode('utf-8'))
        updated=datetime.now(timezone.utc).isoformat()
        db=self.db()
        try:
            db.execute('CREATE TABLE IF NOT EXISTS payroll_workspace (id INTEGER PRIMARY KEY CHECK(id=1), payload BLOB NOT NULL, revision INTEGER NOT NULL, updated TEXT NOT NULL)')
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT revision FROM payroll_workspace WHERE id=1').fetchone()
            revision=row['revision'] if row else 0
            if revision!=data['revision']:
                raise ConnectionError('Der Entwurf wurde in einem anderen Fenster geändert. Bitte dort prüfen und diese Seite neu laden.')
            db.execute('INSERT INTO payroll_workspace VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,updated=excluded.updated',
                       (payload,revision+1,updated))
            db.commit()
            return {'revision':revision+1,'updated':updated}
        finally:db.close()

    def payroll_processed(self,xml):
        keys=review_xml(xml,strict_ids=False,allow_past=True)['keys']
        db=self.db()
        try:return [i for i,key in enumerate(keys) if db.execute('SELECT 1 FROM payment_keys WHERE fingerprint=?',(key,)).fetchone()]
        finally:db.close()

    def payees(self):
        if not self.client.store.exists():return []
        db=self.db()
        try:return [dict(x) for x in db.execute('SELECT name,iban FROM payees ORDER BY last_used DESC, name LIMIT 100')]
        finally:db.close()

    def remember_payees(self,items):
        db=self.db()
        try:
            for item in items:
                db.execute('INSERT INTO payees (iban,name,last_used) VALUES (?,?,?) ON CONFLICT(iban) DO UPDATE SET name=excluded.name,last_used=excluded.last_used',
                           (item['iban'].replace(' ','').upper(),item['name'],datetime.now(timezone.utc).isoformat()))
            db.commit()
        finally:db.close()

    def prepare(self,files):
        if not isinstance(files,list) or not 1<=len(files)<=50:raise ConnectionError('Bitte 1 bis 50 Dateien pro Übergabe auswählen.')
        if sum(len(str(x.get('xml',''))) for x in files if isinstance(x,dict))>8_000_000:raise ConnectionError('Zusammenstellung zu groß (höchstens 8 MB).')
        with self.lock:
            reviewed=[];allkeys=set();allids=set()
            accounts=self.client.accounts(self.client.auth_token())
            debtors={a['iban'].replace(' ','').upper() for a in accounts}
            db=self.db()
            try:
                for f in files:
                    if not isinstance(f,dict):raise ConnectionError('Ungültige Dateiliste.')
                    original=review_xml(f.get('xml'),allow_past=True)
                    outgoing=refresh_handover_dates(f['xml'])
                    r=review_xml(outgoing);r['keys']=list(dict.fromkeys(original['keys']+r['keys']));r.update({'xml':outgoing,'name':str(f.get('name') or 'SEPA.xml')[:150]})
                    for item in r['items']:
                        if item['debtorIban'].replace(' ','').upper() not in debtors:raise ConnectionError('Ein Auftraggeberkonto ist nicht als aktives Konto in konfipay eingerichtet.')
                    for key in r['keys']:
                        if key in allkeys or db.execute('SELECT 1 FROM payment_keys WHERE fingerprint=?',(key,)).fetchone():
                            raise ConnectionError('Eine Zahlung ist doppelt oder wurde bereits über Brain übergeben. Bitte den Zahlungsstatus prüfen.')
                        allkeys.add(key)
                    for ident in r['ids']:
                        if ident[:16] in allids:raise ConnectionError('Doppelte Dateikennung in der Zusammenstellung.')
                        allids.add(ident[:16])
                    r['digest']=hashlib.sha256(outgoing.encode()).hexdigest();reviewed.append(r)
            finally:db.close()
            self.drafts={k:v for k,v in self.drafts.items() if v['expires']>time.time()}
            if len(self.drafts)>=10:raise ConnectionError('Zu viele offene Vorschauen. Bitte in 15 Minuten erneut versuchen.')
            token=secrets.token_urlsafe(32)
            summary={'files':[{'name':r['name'],'total':r['total'],'items':r['items']} for r in reviewed],
                     'count':sum(len(r['items']) for r in reviewed),'total':format(sum((Decimal(r['total']) for r in reviewed),Decimal(0)),'.2f')}
            self.drafts[token]={'expires':time.time()+900,'files':reviewed,'summary':summary}
            return {'draft':token,**summary}

    def prepare_own_revolut(self, xml, filename, source_iban, target_iban, amount):
        """Only server-generated own-account transfers may request per-order VoP opt-out."""
        review=review_xml(xml,allow_past=True)
        normalize=lambda value:re.sub(r'\s+','',str(value)).upper()
        if len(review['items'])!=1:raise ConnectionError('Direkte Umbuchung muss genau eine Zahlung enthalten.')
        item=review['items'][0]
        if (normalize(item['debtorIban'])!=normalize(source_iban) or normalize(item['iban'])!=normalize(target_iban)
            or normalize(source_iban)==normalize(target_iban) or Decimal(item['amount'])!=Decimal(amount)):
            raise ConnectionError('Konten oder Betrag der direkten Umbuchung stimmen nicht überein.')
        prepared=self.prepare([{'name':filename,'xml':xml}])
        with self.lock:
            self.drafts[prepared['draft']]['ownRevolutOptOut']=True
        return prepared

    def submit(self,token,confirmed):
        if confirmed is not True:raise ConnectionError('Die verbindliche Freigabe fehlt.')
        with self.lock:
            draft=self.drafts.pop(str(token),None)
            if not draft or draft['expires']<time.time():raise ConnectionError('Vorschau abgelaufen oder bereits verwendet. Bitte neu prüfen.')
            results=[]
            vop='false' if draft.get('ownRevolutOptOut') is True else 'true'
            for f in draft['files']:
                outgoing=refresh_handover_dates(f['xml'])
                current=review_xml(outgoing)
                f={**f,'xml':outgoing,'items':current['items'],'digest':hashlib.sha256(outgoing.encode()).hexdigest(),'keys':list(dict.fromkeys(f['keys']+current['keys']))}
                transfer=str(uuid.uuid4());db=self.db()
                try:
                    db.execute('BEGIN IMMEDIATE')
                    db.execute('INSERT INTO transfers VALUES (?,?,?,?,?,?,?,?,?,?)',(transfer,f['digest'],f['name'],f['total'],len(f['items']),datetime.now(timezone.utc).isoformat(),'creating',None,None,None))
                    content=protect(json.dumps({'xml':f['xml'],'items':f['items'],'ownRevolutOptOut':draft.get('ownRevolutOptOut') is True},ensure_ascii=False).encode())
                    db.execute('INSERT INTO contents VALUES (?,?)',(transfer,content))
                    for key in f['keys']:db.execute('INSERT INTO payment_keys VALUES (?,?)',(key,transfer))
                    db.commit()
                except sqlite3.IntegrityError:
                    db.rollback();db.close();raise ConnectionError('Doppelte Übergabe blockiert. Bitte die Historie prüfen.') from None
                finally:
                    db.close()
                rid=None;state='unknown';status=None;error=None
                try:
                    created=self.client.authenticated('POST','/payment-files?submit=false&scope=Sepa&verification-of-payee='+vop,body=f['xml'].encode('utf-8'))
                    info=created.get('paymentInfo') or {};rid=uid(info.get('rId'));status=(info.get('status') or {}).get('statusValue')
                    self.record(transfer,'created',rid,status,None)
                    if status=='KON_REJECTED':
                        state='rejected';error='konfipay hat die Datei abgelehnt. Details bitte im Portal prüfen.'
                    else:
                        self.record(transfer,'submitting',rid,status,None)
                        self.client.authenticated('POST','/payment-files/'+rid+'/submit?force=false&verification-of-payee='+vop)
                        state='submitted';self.record(transfer,state,rid,status,None)
                        current=self.client.authenticated('GET','/payment-files/'+rid)
                        status=((current.get('paymentInfo') or {}).get('status') or {}).get('statusValue')
                except ConnectionError as exc:
                    error=str(exc)
                except Exception:
                    error='Ergebnis der Übergabe unklar. Bitte in konfipay prüfen; nicht erneut einreichen.'
                self.record(transfer,state,rid,status,error)
                if state=='submitted' and draft.get('rememberPayee'):
                    try:self.remember_payees(f['items'])
                    except sqlite3.Error:pass  # Submission succeeded; a payee-list failure must not suggest retrying payment.
                results.append({'id':transfer,'name':f['name'],'state':state,'rid':rid,'status':status,'error':error})
                if error or state=='rejected':break
            return {'results':results,'remaining':len(draft['files'])-len(results)}

    def record(self,ident,state,rid,status,error):
        db=self.db()
        try:db.execute('UPDATE transfers SET state=?,rid=?,status=?,error=? WHERE id=?',(state,rid,status,error,ident));db.commit()
        finally:db.close()

    def history(self):
        if not self.client.store.exists():return []
        db=self.db()
        try:return [dict(x) for x in db.execute('SELECT id,name,total,count,created,state,rid,status,error FROM transfers ORDER BY created DESC LIMIT 100')]
        finally:db.close()

    def content(self,ident):
        db=self.db()
        try:
            row=db.execute('SELECT payload FROM contents WHERE transfer_id=?',(uid(ident),)).fetchone()
            if not row:raise ConnectionError('Archivinhalt nicht gefunden.')
            return json.loads(protect(row['payload'],decrypt=True).decode())
        finally:db.close()


def install(ns,client,write_allowed,csrf):
    app=ns['app'];payments=Payments(client)
    client.brain_payments=payments
    ns['brain_bank_payments']={'payments':payments,'client':client,'write_allowed':write_allowed,'csrf':csrf}
    import brain_konfipay_archive
    brain_konfipay_archive.install(ns,client,write_allowed)
    import brain_bank_assignment
    assignments=brain_bank_assignment.install(ns,write_allowed)
    paths=['expected-balances','context','transactions','statements','statement-download','payment-prepare','payment-submit','payment-history','payment-status','payment-content','payment-xml','payment-archive','payment-archive-content','revolut-transfer-context','revolut-transfer-prepare','payroll-prepare','payroll-saved-load','payroll-saved-save','single-transfer-context','single-transfer-prepare']
    ns['MOBILE_ALLOWED_PATHS'].update('/konfipay/api/'+p for p in paths)

    def guard():
        if not write_allowed():raise ConnectionError('Bitte die Seite neu laden und erneut versuchen.')
    def params(kind):
        start=day(request.args.get('from'));end=day(request.args.get('to'))
        if start>end:raise ConnectionError('Das Startdatum liegt nach dem Enddatum.')
        try:page=int(request.args.get('page','1'))
        except ValueError:raise ConnectionError('Ungültige Seitennummer.') from None
        if not 1<=page<=10000:raise ConnectionError('Ungültige Seitennummer.')
        p={'page-number':page,'page-size':100}
        p.update({'min-booking-date':start,'max-booking-date':end} if kind=='transactions' else {'min-date':start,'max-date':end})
        if request.args.get('account'):p['bank-account-rid']=uid(request.args['account'])
        return p
    def safe(fn):
        from functools import wraps
        @wraps(fn)
        def wrapped(*a,**k):
            try:return fn(*a,**k)
            except ConnectionError as exc:return jsonify({'ok':False,'error':str(exc)}),400
            except Exception:return jsonify({'ok':False,'error':'Der Vorgang konnte nicht abgeschlossen werden. Bitte den Status prüfen.'}),500
        return wrapped

    @app.get('/konfipay/api/expected-balances')
    @safe
    def expected():
        from brain_konfipay_expected import expected_balances
        return jsonify({'ok':True,**expected_balances(client)})

    @app.post('/konfipay/api/reconcile-confirm')
    @safe
    def reconcile_confirm():
        guard()
        if request.remote_addr not in {'127.0.0.1','::1'}:
            raise ConnectionError('Manueller Bankabgleich nur direkt am Brain-PC.')
        body=request.get_json(silent=True) or {}
        transfer=uid(body.get('transfer'));booked_rid=uid(body.get('bookedRid'));pending_rid=uid(body.get('pendingRid'))
        if type(body.get('index')) is not int or body['index']<0:
            raise ConnectionError('Ungültige Einzelzahlung.')
        index=body['index']
        item=payments.content(transfer)['items']
        if index>=len(item):raise ConnectionError('Einzelzahlung fehlt.')
        item=item[index]
        account=next((a for a in client.accounts(client.auth_token()) if a['iban'].replace(' ','').upper()==item['debtorIban'].replace(' ','').upper()),None)
        if not account or not account['date']:raise ConnectionError('Konto oder Standdatum fehlt.')
        from brain_konfipay_pending import pending_transactions
        start=item['date']
        booked_data=client.authenticated('GET','/transactions?'+urllib.parse.urlencode({
            'bank-account-rid':account['id'],'booking-status':'booked','min-booking-date':start,
            'max-booking-date':date.today().isoformat(),'page-size':100,'page-number':1}))
        if int(booked_data.get('totalPages',1))>1:
            raise ConnectionError('Zu viele Buchungen für die manuelle Prüfung.')
        booked=next((x for x in (booked_data.get('results') or {}).get('transactions',[]) if x.get('rId')==booked_rid),None)
        pending=next((x for x in pending_transactions(client,{
            'bank-account-rid':account['id'],'booking-status':'pending','min-booking-date':date.today().isoformat(),
            'max-booking-date':date.today().isoformat()}) if x.get('rId')==pending_rid),None)
        def same_debit(tx):
            return (tx and tx.get('creditDebitIndicator')=='DBIT' and tx.get('currency')==account['currency']
                and (tx.get('bankAccount') or {}).get('rId')==account['id']
                and abs(Decimal(str(tx['amount'])))==Decimal(str(item['amount'])))
        if not same_debit(booked) or not same_debit(pending):
            raise ConnectionError('Gebuchter Umsatz und Vormerkung stimmen nicht mit der Zahlung überein.')
        if not (item['date']<=str(booked.get('bookingDate') or '')[:10]<=account['date'][:10]
                and str(booked['bookingDate'])[:10]<=str(pending.get('bookingDate') or '')[:10]):
            raise ConnectionError('Die Buchung ist nicht sicher im Ausgangssaldo enthalten.')
        if item['iban'].replace(' ','').upper() not in str(booked.get('bookingText') or '').replace(' ','').upper():
            raise ConnectionError('Empfängerkonto fehlt im gebuchten Umsatz.')
        db=payments.db()
        try:
            db.execute('CREATE TABLE IF NOT EXISTS bank_seen_payments(transfer_id TEXT,item_index INTEGER,bank_rid TEXT,PRIMARY KEY(transfer_id,item_index))')
            db.execute('CREATE TABLE IF NOT EXISTS bank_duplicate_pending(pending_rid TEXT PRIMARY KEY,booked_rid TEXT NOT NULL)')
            existing=db.execute('SELECT bank_rid FROM bank_seen_payments WHERE transfer_id=? AND item_index=?',(transfer,index)).fetchone()
            duplicate=db.execute('SELECT booked_rid FROM bank_duplicate_pending WHERE pending_rid=?',(pending_rid,)).fetchone()
            if (existing and existing['bank_rid']!=booked_rid) or (duplicate and duplicate['booked_rid']!=booked_rid):
                raise ConnectionError('Die Buchung ist bereits anders zugeordnet.')
            db.execute('INSERT OR IGNORE INTO bank_seen_payments VALUES(?,?,?)',(transfer,index,booked_rid))
            db.execute('INSERT OR IGNORE INTO bank_duplicate_pending VALUES(?,?)',(pending_rid,booked_rid))
            db.commit()
        finally:db.close()
        return jsonify({'ok':True,'matched':format(Decimal(str(item['amount'])),'.2f'),'bookedDate':booked['bookingDate']})

    @app.get('/konfipay/api/context')
    def context():return jsonify({'ok':True,'csrf':csrf,'configured':client.store.exists()})

    @app.get('/konfipay/api/single-transfer-context')
    @safe
    def single_transfer_context():
        accounts=[{'id':a['id'],'name':a.get('name'),'iban':a['iban']} for a in client.accounts(client.auth_token())
                  if a.get('iban') and str(a.get('currency') or '').upper()=='EUR']
        return jsonify({'ok':True,'accounts':accounts,'payees':payments.payees()})

    @app.post('/konfipay/api/single-transfer-prepare')
    @safe
    def single_transfer_prepare():
        guard();body=request.get_json(silent=True) or {}
        from brain_finance_sepa import build_sepa_xml
        name=' '.join(str(body.get('name') or '').split())[:70]
        purpose=' '.join(str(body.get('purpose') or '').split())[:140]
        if not name or not purpose:raise ConnectionError('Name und Verwendungszweck eingeben.')
        instant=body.get('instant',False)
        if not isinstance(instant,bool):raise ConnectionError('Ungültige Überweisungsart.')
        sources=client.accounts(client.auth_token())
        source=next((a for a in sources if a.get('id')==body.get('sourceAccountId') and str(a.get('currency') or '').upper()=='EUR'),None)
        if not source:raise ConnectionError('Ausgangskonto auswählen.')
        amount=str(body.get('amount') or '').replace(',','.')
        if not re.fullmatch(r'\d+(?:\.\d{1,2})?',amount) or Decimal(amount)<=0 or Decimal(amount)>Decimal('9999999.99'):
            raise ConnectionError('Bitte einen gültigen Betrag größer 0 EUR eingeben.')
        if re.sub(r'\s+','',source['iban']).upper()==re.sub(r'\s+','',str(body.get('iban') or '')).upper():
            raise ConnectionError('Ausgangs- und Empfängerkonto müssen verschieden sein.')
        try:
            xml,filename=build_sepa_xml([{'supplier':name,'iban':body.get('iban'),'amount':amount,
                'remittanceText':purpose,'paymentId':'KRISTA-EINZ-'+secrets.token_hex(8).upper()}],
                os.environ.get('KRISTINE_SEPA_DEBTOR_NAME') or 'Farben Krista GmbH & Co KG',source['iban'],instant=instant)
        except ValueError as exc:raise ConnectionError(str(exc)) from None
        reviewed=payments.prepare([{'name':filename,'xml':xml.decode()}])
        with payments.lock:
            payments.drafts[reviewed['draft']]['rememberPayee']=True
        return jsonify({'ok':True,'draft':reviewed['draft'],'files':reviewed['files'],
                        'count':reviewed['count'],'total':reviewed['total'],'instant':instant})

    @app.get('/konfipay/api/revolut-transfer-context')
    @safe
    def revolut_transfer_context():
        revolut=ns.get('revolut_connection')
        sources=[a for a in client.accounts(client.auth_token()) if str(a.get('currency') or '').upper()=='EUR' and a.get('iban')]
        from brain_own_transfer_targets import transfer_targets
        targets,warnings=transfer_targets(revolut)
        return jsonify({'ok':True,'sources':sources,'targets':targets,'warnings':warnings})

    @app.post('/konfipay/api/revolut-transfer-prepare')
    @safe
    def revolut_transfer_prepare():
        guard();body=request.get_json(silent=True) or {}
        try:
            transfer_amount=Decimal(str(body.get('amount') or '')).quantize(Decimal('.01'))
        except Exception:raise ConnectionError('Bitte einen gültigen Betrag eingeben.') from None
        if not transfer_amount.is_finite() or transfer_amount<=0 or transfer_amount>Decimal('9999999.99'):
            raise ConnectionError('Bitte einen gültigen Betrag größer 0 EUR eingeben.')
        sources=client.accounts(client.auth_token())
        source=next((a for a in sources if a.get('id')==body.get('sourceAccountId') and str(a.get('currency') or '').upper()=='EUR'),None)
        revolut=ns.get('revolut_connection')
        if not source:raise ConnectionError('Ausgangskonto nicht gefunden.')
        from brain_own_transfer_targets import transfer_targets
        targets,_warnings=transfer_targets(revolut)
        target=next((a for a in targets if a.get('id')==body.get('revolutAccountId')),None)
        if not target:raise ConnectionError('Das gewählte Revolut-Konto wurde nicht gefunden.')
        if re.sub(r'\s+','',source.get('iban') or '').upper()==re.sub(r'\s+','',target['iban']).upper():
            raise ConnectionError('Ausgangs- und Zielkonto müssen verschieden sein.')
        purpose=' '.join(str(body.get('purpose') or 'Interne Umbuchung Bank an Revolut').split())[:140]
        if target.get('referenceRequired'):purpose=target['referenceRequired']
        e2e=('KRISTA-REV-'+datetime.now().strftime('%y%m%d%H%M%S')+'-'+secrets.token_hex(3).upper())[:35]
        from brain_finance_sepa import build_sepa_xml
        xml,filename=build_sepa_xml([{
            'supplier':target['beneficiary'],'accountHolder':target['beneficiary'],'iban':target['iban'],'bic':target.get('bic'),
            'amount':format(transfer_amount,'.2f'),'currency':'EUR','remittanceText':purpose,'paymentId':e2e,
        }],os.environ.get('KRISTINE_SEPA_DEBTOR_NAME') or 'Farben Krista GmbH & Co KG',source['iban'],'',instant=True)
        assignments.register_internal_revolut(end_to_end=e2e,debtor_iban=source['iban'],creditor_iban=target['iban'],
            amount_cents=int(transfer_amount*100),purpose=purpose)
        direct=body.get('directOwnTransfer') is True
        prepared=payments.prepare_own_revolut(xml.decode('utf-8'),filename,source['iban'],target['iban'],transfer_amount) if direct else {}
        return jsonify({'ok':True,'xml':xml.decode('utf-8'),'filename':filename,'amount':format(transfer_amount,'.2f'),
            'source':{'name':source.get('name'),'iban':source.get('iban')},'target':target,'purpose':purpose,'endToEndId':e2e,
            'instant':True,'directOwnTransfer':direct,**prepared,
            'note':'Direkte eigene Umbuchung ohne Empfängerprüfung angefordert. Bankfreigabe kann trotzdem erforderlich sein.' if direct else 'SEPA Instant/Eilüberweisung vorbereitet. Vor dem Absenden bitte Bankvorschau prüfen.'})

    @app.get('/konfipay/api/transactions')
    @safe
    def transactions():
        p=params('transactions');booking=request.args.get('booking','booked');direction=request.args.get('direction','')
        if booking not in {'booked','pending'} or direction not in {'','CRDT','DBIT'}:raise ConnectionError('Ungültiger Umsatzfilter.')
        if booking=='booked':
            cutoff='2025-11-26'
            if p['max-booking-date'] < cutoff:
                return jsonify({'ok':True,'items':[],'page':1,'pages':1,'total':0,'booking':booking})
            p['min-booking-date']=max(p['min-booking-date'],cutoff)
        p['booking-status']=booking
        if direction:p['credit-or-debit-indicator']=direction
        if booking=='pending':
            from brain_konfipay_pending import pending_transactions
            items=pending_transactions(client,p);page=p['page-number']
            data={'results':{'transactions':items[(page-1)*100:page*100]},'pageNumber':page,'totalPages':max(1,(len(items)+99)//100),'totalItems':len(items)}
        else:
            data=client.authenticated('GET','/transactions?'+urllib.parse.urlencode(p))
        container=data.get('results') or {};items=container.get('transactions',[]) if isinstance(container,dict) else []
        result=[{k:x.get(k) for k in ['rId','amount','currency','creditDebitIndicator','name','iban','bookingDate','valueDate','purpose','bookingText','endToEndId','bankAccount','bankReference','paymentIdentificationId','customerReference','timestamp','transactionFile']} for x in items]
        if booking=='booked':
            result=[x for x in result if str(x.get('bookingDate') or '')[:10] >= cutoff]
            assignments.observe(normalized(result))
        return jsonify(normalized({'ok':True,'items':result,'page':data.get('pageNumber',1),'pages':data.get('totalPages',1),'total':data.get('totalItems',len(result)),'booking':booking}))

    @app.get('/konfipay/api/statements')
    @safe
    def statements():
        p=params('statements');fmt=request.args.get('format','Pdf')
        if fmt not in {'Pdf','53','52','54','940','942'}:raise ConnectionError('Ungültiges Auszugsformat.')
        p['format']=fmt;data=client.authenticated('GET','/transaction-files?'+urllib.parse.urlencode(p))
        result=[{k:x.get(k) for k in ['rId','timestamp','format','fileName','bankAccount']} for x in (data.get('results') or [])]
        return jsonify(normalized({'ok':True,'items':result,'page':data.get('pageNumber',1),'pages':data.get('totalPages',1),'total':data.get('totalItems',len(result))}))

    @app.get('/konfipay/api/statement-download')
    @safe
    def download():
        rid=uid(request.args.get('rid'));data=client.authenticated('GET','/transaction-files/'+rid+'/content?base64-encoded=false',raw=True)
        pdf=data.lstrip().startswith(b'%PDF-');xml=data.lstrip().startswith(b'<');extension='pdf' if pdf else 'xml' if xml else 'txt'
        return Response(data,content_type='application/octet-stream',headers={'Content-Disposition':'attachment; filename="Kontoauszug_'+rid+'.'+extension+'"'})

    @app.post('/konfipay/api/payment-prepare')
    @safe
    def prepare():
        guard()
        if not request.content_length or request.content_length>9_000_000:raise ConnectionError('Dateigröße überschritten.')
        body=request.get_json(silent=True) or {}
        return jsonify({'ok':True,**payments.prepare(body.get('files'))})

    @app.post('/konfipay/api/payroll-saved-load')
    @safe
    def payroll_saved_load():
        guard()
        return jsonify({'ok':True,**payments.payroll_saved_load()})

    @app.post('/konfipay/api/payroll-saved-save')
    @safe
    def payroll_saved_save():
        guard()
        if not request.content_length or request.content_length>26_000_000:
            raise ConnectionError('Gespeicherter Entwurf ist zu groß.')
        return jsonify({'ok':True,**payments.payroll_saved_save(request.get_json(silent=True) or {})})

    @app.post('/konfipay/api/payroll-prepare')
    @safe
    def payroll_prepare():
        guard()
        if not request.content_length or request.content_length>9_000_000:
            raise ConnectionError('Dateigröße überschritten.')
        body=request.get_json(silent=True) or {}
        from brain_payroll_banking import prepare_payroll_file
        payroll=prepare_payroll_file(body.get('xml'),body.get('category'),body.get('period'),body.get('instant',False),body.get('executionDate'),body.get('selectedIndexes'))
        draft=payments.prepare(payroll['files']) if body.get('previewOnly') is not True else {'draft':None}
        return jsonify({'ok':True,'label':payroll['label'],'draft':draft['draft'],
                        'count':payroll['count'],'total':payroll['total'],'items':payroll['items'],
                        'processedIndexes':payments.payroll_processed(body.get('xml')) if body.get('previewOnly') is True else [],
                        'originalDates':payroll['originalDates'],'executionDate':payroll['executionDate'],'taxCount':payroll['taxCount'],
                        'files':[{'name':f['name'],'count':len(review_xml(f['xml'])['items'])} for f in payroll['files']],
                        'instant':body.get('instant',False)})

    @app.post('/konfipay/api/payment-submit')
    @safe
    def submit():
        guard();body=request.get_json(silent=True) or {}
        return jsonify({'ok':True,**payments.submit(body.get('draft'),body.get('confirmed'))})

    @app.get('/konfipay/api/payment-history')
    @safe
    def history():return jsonify({'ok':True,'items':payments.history()})

    @app.get('/konfipay/api/payment-content')
    @safe
    def payment_content():return jsonify({'ok':True,'items':payments.content(request.args.get('id'))['items']})

    @app.get('/konfipay/api/payment-xml')
    @safe
    def payment_xml():
        ident=uid(request.args.get('id'));content=payments.content(ident)
        return Response(content['xml'].encode('utf-8'),content_type='application/octet-stream',headers={'Content-Disposition':'attachment; filename="SEPA_'+ident+'.xml"'})

    @app.get('/konfipay/api/payment-archive')
    @safe
    def archive():
        data=client.authenticated('GET','/payment-files?'+urllib.parse.urlencode(params('statements')))
        return jsonify(normalized({'ok':True,'items':[x.get('paymentInfo') or {} for x in (data.get('results') or [])],'page':data.get('pageNumber',1),'pages':data.get('totalPages',1),'total':data.get('totalItems',0)}))

    @app.get('/konfipay/api/payment-archive-content')
    @safe
    def archive_content():
        rid=uid(request.args.get('rid'));page=int(request.args.get('page','1'))
        if not 1<=page<=10000:raise ConnectionError('Ungültige Seitennummer.')
        data=client.authenticated('GET','/payments?'+urllib.parse.urlencode({'payment-file-rid':rid,'page-number':page,'page-size':100}))
        return jsonify(normalized({'ok':True,'items':data.get('results') or [],'page':data.get('pageNumber',1),'pages':data.get('totalPages',1),'total':data.get('totalItems',0)}))

    @app.post('/konfipay/api/payment-status')
    @safe
    def payment_status():
        guard();body=request.get_json(silent=True) or {};rid=uid(body.get('rid'))
        row=next((r for r in payments.history() if r['rid']==rid),None)
        if not row:raise ConnectionError('Zahlungsdatei nicht in der Brain-Historie gefunden.')
        data=client.authenticated('GET','/payment-files/'+rid);info=data.get('paymentInfo') or {};status=(info.get('status') or {}).get('statusValue')
        payments.record(row['id'],row['state'],rid,status,row['error'])
        return jsonify({'ok':True,'status':status})

