import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))

import tempfile, unittest
from unittest.mock import patch
from flask import Flask, jsonify
from brain_outgoing_store import OutgoingStore
from brain_bank_assignment import install, cents

class AssignmentTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); root=Path(self.temp.name)
        self.store=OutgoingStore(root/'outgoing.db',root/'pdf')
        self.app=Flask(__name__);self.app.extensions['kristine_outgoing_store']=self.store
        self.ns={'app':self.app,'MOBILE_ALLOWED_PATHS':set()}
        self.s=install(self.ns,lambda:True)
        self.invoice=self.new_invoice()
        self.tx=dict(rId='tx-1',amount='100.00',currency='EUR',creditDebitIndicator='CRDT',
            bookingDate='2026-09-11',bankReference='REF1',bankAccount={'iban':'TEST'},name='Muster',purpose='Test')
        self.s.observe([self.tx])
        def issue(ident): return jsonify(ok=True,invoice=self.store.prepare_issue(ident))
        self.app.view_functions['outgoing_invoice_issue']=issue

    def new_invoice(self):
        run=self.store.create_run(dict(label='Test',customerName='Muster',street='Straße 1',postalCode='1234',city='Test'))
        draft=self.store.save_draft(dict(runId=run['id'],kind='RE',issueDate='2026-09-01',dueDate='2026-09-11',
            serviceFrom='2026-09-01',serviceTo='2026-09-01',taxMode='AT20',lines=[dict(description='Test',quantity=1,unitPrice='100')]))
        return self.store.prepare_issue(draft['id'])

    def body(self, **changes):
        line=dict(category='invoice',source='OUTGOING',target=str(self.invoice['id']),amount='100.00',mode='partial',reason='')
        line.update(changes);return dict(rid='tx-1',lines=[line])

    def tearDown(self): self.temp.cleanup()

    def test_supplier_foreign_currency_keeps_bank_and_invoice_amounts_separate(self):
        tx=dict(self.tx,rId='fx',amount='-175.00',creditDebitIndicator='DBIT',bankReference='FX')
        self.s.observe([tx])
        rows=[dict(source='KRISTINE',id='kristine:135',supplier='ZIS',invoiceNumber='26.1034',currency='CHF',amount=164.75,paymentStatus='open',invoiceDate='2026-12-01')]
        line=dict(category='invoice',source='KRISTINE',target='kristine:135',amount='175.00',invoiceAmount='164.75',mode='partial',reason='CHF laut Zahlungsbeleg')
        with patch('brain_finance_source_v2.FinanceStore.items',return_value=rows), patch('brain_finance_source_v2.FinanceStore.settle_pending_supplier_payment') as settle:
            self.assertEqual(self.s.candidates(tx)[0]['currency'],'CHF')
            for invalid in [dict(line,invoiceAmount='175'),dict(line,reason=''),dict(line,invoiceAmount='')]:
                with self.assertRaises(ValueError):self.s.assign(dict(rid='fx',lines=[invalid]))
            result=self.s.assign(dict(rid='fx',lines=[line]))
            self.assertTrue(result['assigned'])
            self.assertEqual(result['lines'][0]['paid'],'175.00')
            self.assertEqual(result['lines'][0]['invoice_paid'],'164.75')
            self.assertEqual(self.s.supplier_overlay(rows,True)[0]['paymentStatus'],'paid')
            self.assertEqual(self.s.supplier_overlay(rows,True)[0]['bankPaid'],'164.75')
            settle.assert_called_once_with('KRISTINE','kristine:135',164.75)
            self.s.reopen(dict(rid='fx',confirmed=True,revision=result['revision']))
            self.assertEqual(self.s.supplier_overlay(rows,True)[0]['amount'],164.75)

    def test_reopen_then_reassign_does_not_double_count_payment(self):
        first=self.s.assign(self.body())
        result=self.s.reopen(dict(rid='tx-1',confirmed=True,revision=first['revision']))
        self.assertFalse(result['assigned'])
        self.assertEqual(result['remaining'],'100.00')
        self.assertEqual(result['previousLines'][0]['paid'],'100.00')
        second=self.s.assign(self.body(mode='discount'))
        self.assertEqual(second['lines'][0]['difference'],'20.00')
        self.assertNotEqual(first['lines'][0]['id'],second['lines'][0]['id'])
        with self.s.db() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM outgoing_payments WHERE reversed_at IS NULL').fetchone()[0],1)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM bank_assignment_line_history').fetchone()[0],1)

    def test_correction_live_preview_preserves_negative_fixed_amount(self):
        correction=self.store.create_correction_draft(self.invoice['id'],{'kind':'GS','gross':'20.00','reason':'Skonto'})
        live=self.store.invoice(correction['id'],live=True)
        self.assertEqual(float(live['increment_gross']),-20.0)
        issued=self.store.prepare_issue(correction['id'])
        self.assertEqual(issued['status'],'issued')

    def test_reopen_legacy_bank_payment_reference(self):
        first=self.s.assign(self.body())
        with self.s.db() as c:
            c.execute("UPDATE outgoing_payments SET source_id='tx-1:'||invoice_id")
            c.commit()
        result=self.s.reopen(dict(rid='tx-1',confirmed=True,revision=first['revision']))
        self.assertFalse(result['assigned'])
        with self.s.db() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM outgoing_payments WHERE reversed_at IS NULL').fetchone()[0],0)

    def test_reopen_requires_confirmation_and_fresh_revision(self):
        first=self.s.assign(self.body())
        for body in [dict(rid='tx-1',revision=first['revision']),dict(rid='tx-1',confirmed=True,revision='old')]:
            with self.assertRaises(ValueError):self.s.reopen(body)
        self.assertTrue(self.s.detail('tx-1')['assigned'])

    def test_reopen_blocks_issued_correction(self):
        first=self.s.assign(self.body(mode='discount'))
        with self.app.test_request_context():self.s.decide(first['lines'][0]['id'],True)
        data=self.s.detail('tx-1')
        with self.assertRaises(ValueError):self.s.reopen(dict(rid='tx-1',confirmed=True,revision=data['revision']))
        self.assertEqual(self.s.detail('tx-1')['lines'][0]['decision'],'approved')

    def test_reopen_route_checks_write_permission(self):
        first=self.s.assign(self.body())
        response=self.app.test_client().post('/konfipay/api/assignment-reopen',json=dict(rid='tx-1',confirmed=True,revision=first['revision']))
        self.assertEqual(response.status_code,200)
        self.assertFalse(response.json['assigned'])

    def test_partial_green_op_open_and_retry_idempotent(self):
        data=self.s.assign(self.body());self.assertTrue(data['assigned']);self.assertEqual(data['lines'][0]['open'],'20.00')
        self.s.assign(self.body())
        with self.s.db() as c:self.assertEqual(c.execute("SELECT COUNT(*) FROM outgoing_payments WHERE source='KONFIPAY'").fetchone()[0],1)

    def test_bank_movement_can_be_partially_allocated_then_completed(self):
        first=self.s.assign(self.body(amount='40.00'))
        self.assertFalse(first['assigned']);self.assertTrue(first['partial'])
        self.assertEqual(first['remaining'],'60.00')
        self.assertFalse(self.s.statuses(['tx-1'])['tx-1'])
        with self.assertRaises(ValueError):self.s.assign(self.body(amount='40.00'))
        body=self.body(amount='60.00');body['expectedAllocated']='40.00'
        final=self.s.assign(body)
        self.assertTrue(final['assigned']);self.assertEqual(final['remaining'],'0.00')
        self.assertEqual(len(final['lines']),2)
        self.s.assign(body)
        with self.s.db() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM outgoing_payments').fetchone()[0],2)
            self.assertEqual(c.execute('SELECT SUM(paid) FROM bank_assignment_lines').fetchone()[0],10000)

    def test_partial_allocation_cannot_exceed_bank_remainder(self):
        self.s.assign(self.body(amount='40.00'))
        body=self.body(amount='61.00');body['expectedAllocated']='40.00'
        with self.assertRaises(ValueError):self.s.assign(body)
        self.assertEqual(self.s.detail('tx-1')['remaining'],'60.00')

    def test_deduction_task_failure_retains_assignment_and_balance(self):
        data=self.s.assign(self.body(mode='deduction',reason='Abzug prüfen'))
        self.assertTrue(data['assigned']);self.assertEqual(data['lines'][0]['decision'],'pending')
        self.assertTrue(data['lines'][0]['task_error']);self.assertEqual(data['lines'][0]['open'],'20.00')

    def test_approved_credit_is_linked_and_retry_safe(self):
        data=self.s.assign(self.body(mode='deduction',reason='Mangel anerkannt'));ident=data['lines'][0]['id']
        with self.app.test_request_context():
            out=self.s.decide(ident,True);self.s.decide(ident,True)
        self.assertEqual(out['lines'][0]['open'],'0.00');self.assertEqual(out['lines'][0]['decision'],'approved')
        with self.s.db() as c:
            rows=c.execute("SELECT * FROM outgoing_invoices WHERE kind='GS'").fetchall()
            self.assertEqual(len(rows),1);self.assertEqual(rows[0]['corrects_invoice_id'],self.invoice['id'])

    def test_rejected_keeps_op(self):
        data=self.s.assign(self.body(mode='discount',reason='Frist überschritten'))
        out=self.s.decide(data['lines'][0]['id'],False)
        self.assertEqual(out['lines'][0]['open'],'20.00');self.assertEqual(out['lines'][0]['decision'],'rejected')

    def test_failed_pdf_retry_keeps_single_credit(self):
        data=self.s.assign(self.body(mode='deduction',reason='Mangel'));ident=data['lines'][0]['id']
        original=self.app.view_functions['outgoing_invoice_issue']
        self.app.view_functions['outgoing_invoice_issue']=lambda ident:(jsonify(ok=False),500)
        with self.app.test_request_context():
            with self.assertRaises(ValueError):self.s.decide(ident,True)
            self.app.view_functions['outgoing_invoice_issue']=original
            out=self.s.decide(ident,True)
        self.assertEqual(out['lines'][0]['decision'],'approved')
        with self.s.db() as c:self.assertEqual(c.execute("SELECT count(*) FROM outgoing_invoices WHERE kind='GS'").fetchone()[0],1)

    def test_changed_remainder_blocks_credit(self):
        data=self.s.assign(self.body(mode='deduction',reason='Prüfen'))
        self.store.add_payment(self.invoice['run_id'],dict(invoiceId=self.invoice['id'],gross='20',paymentDate='2026-09-11'))
        with self.assertRaisesRegex(ValueError,'geändert'):self.s.decide(data['lines'][0]['id'],True)

    def test_task_creation_and_completion(self):
        tasks=[]
        def api(path,method='GET',payload=None):
            if method=='PUT': tasks[:]=payload['tasks'];return {'ok':True}
            return {'tasks':tasks.copy(),'employees':[{'id':'alex','name':'Alexander Krista'}]}
        self.ns['kristine_api_request']=api
        data=self.s.assign(self.body(mode='deduction',reason='Prüfen'))
        self.s.sync_tasks('tx-1');self.assertEqual(len(tasks),1);self.assertEqual(tasks[0]['assigneeId'],'alex')
        self.s.decide(data['lines'][0]['id'],False);self.assertEqual(tasks[0]['status'],'done')

    def test_split_and_mismatch_rollback(self):
        second=self.new_invoice();body=self.body(amount='50.00')
        body['lines'].append(dict(body['lines'][0],target=str(second['id']),amount='50.01'))
        with self.assertRaises(ValueError):self.s.assign(body)
        with self.s.db() as c:self.assertEqual(c.execute('SELECT COUNT(*) FROM outgoing_payments').fetchone()[0],0)
        body['lines'][1]['amount']='50.00';data=self.s.assign(body)
        self.assertEqual(len(data['lines']),2)

    def test_overpay_and_invalid_decimals(self):
        self.tx['amount']='130.00';self.s.observe([self.tx])
        with self.assertRaises(ValueError):self.s.assign(self.body(amount='130.00'))
        for v in ('NaN','Infinity','1.001'):
            with self.assertRaises(ValueError):cents(v)

    def test_duplicate_bank_reference_blocked(self):
        self.s.assign(self.body());self.s.observe([dict(self.tx,rId='tx-2')])
        body=self.body();body['rid']='tx-2'
        with self.assertRaisesRegex(ValueError,'Bankreferenz'):self.s.assign(body)

    def test_pending_unobserved_and_csrf(self):
        body=self.body();body['rid']='pending-only'
        with self.assertRaises(ValueError):self.s.assign(body)
        app=Flask('guard');app.extensions['kristine_outgoing_store']=self.store
        install({'app':app,'MOBILE_ALLOWED_PATHS':set()},lambda:False)
        self.assertEqual(app.test_client().post('/konfipay/api/assignment-save',json=self.body()).status_code,403)

    def test_supplier_partial_overlay_and_full(self):
        original=dict(source='KRISTINE',id='kristine:1',supplier='Test',amount=120,currency='EUR',paymentStatus='sepa_submitted')
        with self.s.db() as c:
            c.execute("INSERT INTO bank_assignments(rid,fingerprint,payload,note,recurring,created) VALUES('s','s','{}','',0,'now')")
            c.execute("INSERT INTO bank_assignment_lines(rid,category,source,target,label,paid,difference,mode,reason,decision) VALUES('s','invoice','KRISTINE','kristine:1','Test',10000,2000,'partial','','none')");c.commit()
        row=self.s.supplier_overlay([original])[0]
        self.assertEqual(row['amount'],20);self.assertEqual(row['paymentStatus'],'open')
        with self.s.db() as c:c.execute('UPDATE bank_assignment_lines SET paid=12000');c.commit()
        self.assertEqual(self.s.supplier_overlay([original]),[])

    def test_supplier_discount_closes_invoice_at_actual_bank_amount(self):
        original=dict(source='KRISTINE',id='kristine:1',supplier='Lieferant',amount=100,
                      currency='EUR',paymentStatus='sepa_submitted')
        with patch('brain_finance_source_v2.FinanceStore.items', return_value=[original]):
            self.tx.update(amount='98.00',creditDebitIndicator='DBIT',purpose='Rechnung mit Skonto')
            self.s.observe([self.tx])
            data=self.s.assign({'rid':'tx-1','lines':[dict(category='invoice',source='KRISTINE',
                target='kristine:1',amount='98.00',mode='discount',reason='')]})
        self.assertEqual(data['lines'][0]['decision'],'accepted')
        self.assertEqual(data['lines'][0]['difference'],'2.00')
        self.assertEqual(self.s.supplier_overlay([original]),[])

    def test_cost_category_and_frequency_are_saved_without_invoice(self):
        data=self.s.assign({'rid':'tx-1','frequency':'quarterly','lines':[
            {'category':'electricity','amount':'100.00','reason':''}
        ]})
        self.assertEqual(data['lines'][0]['label'],'Strom')
        self.assertEqual(data['frequency'],'quarterly')
        self.assertEqual(data['frequencyLabel'],'Vierteljährlich')

    def test_renovation_installment_uses_fixed_schedule(self):
        data=self.s.assign({'rid':'tx-1','frequency':'monthly','lines':[
            {'category':'renovation_installment','amount':'100.00','reason':''}
        ]})
        self.assertEqual(data['frequency'],'fixed')
        self.assertEqual(data['scheduleDates'],['2026-08-31','2027-08-26','2027-08-31','2028-02-26'])


    def test_supplier_credit_refund_partial_full_and_reopen(self):
        credit=dict(source='KRISTINE',id='kristine:credit',supplier='Wirth',invoiceNumber='GS-123',currency='EUR',amount=-240,paymentStatus='open',invoiceDate='2026-12-01',paymentMethod='transfer')
        bill=dict(credit,id='kristine:bill',amount=240,invoiceNumber='R-123')
        tx=dict(self.tx,rId='refund1',amount='100.00',bankReference='REFUND1',purpose='GS-123')
        tx2=dict(tx,rId='refund2',amount='140.00',bankReference='REFUND2')
        self.s.observe([tx,tx2])
        line=dict(category='invoice',source='KRISTINE',target=credit['id'],amount='100.00',mode='partial')
        with patch('brain_finance_source_v2.FinanceStore.items',return_value=[credit,bill]), patch('brain_finance_source_v2.FinanceStore.settle_pending_supplier_payment') as settle:
            choices=self.s.candidates(tx)
            self.assertTrue(any(x['source']=='OUTGOING' for x in choices))
            self.assertFalse(any(x['target']==bill['id'] for x in choices))
            candidate=next(x for x in choices if x['target']==credit['id'])
            self.assertEqual(candidate['open'],'240.00')
            self.assertTrue(candidate['supplierCredit'])
            self.assertTrue(candidate['suggested'])
            debit=dict(tx,creditDebitIndicator='DBIT')
            self.assertFalse(any(x['target']==credit['id'] for x in self.s.candidates(debit)))
            with self.assertRaises(ValueError):
                self.s.assign(dict(rid='refund1',lines=[dict(line,mode='deduction',reason='test')]))
            result=self.s.assign(dict(rid='refund1',lines=[line]))
            self.assertTrue(result['assigned'])
            self.assertEqual(self.s.supplier_overlay([credit])[0]['amount'],-140)
            self.assertEqual(next(x for x in self.s.candidates(tx2) if x['target']==credit['id'])['open'],'140.00')
            final=self.s.assign(dict(rid='refund2',lines=[dict(line,amount='140.00')]))
            self.assertEqual(self.s.supplier_overlay([credit],True)[0]['paymentStatus'],'paid')
            self.assertEqual(self.s.supplier_overlay([credit]),[])
            self.assertFalse(any(x['target']==credit['id'] for x in self.s.candidates(tx2)))
            settle.assert_not_called()
            self.s.reopen(dict(rid='refund2',confirmed=True,revision=final['revision']))
            self.assertEqual(self.s.supplier_overlay([credit])[0]['amount'],-140)
            first=self.s.detail('refund1')
            self.s.reopen(dict(rid='refund1',confirmed=True,revision=first['revision']))
            self.assertEqual(self.s.supplier_overlay([credit])[0]['amount'],-240)

    def test_closed_supplier_credit_not_selectable(self):
        row=dict(source='KRISTINE',id='kristine:credit',supplier='Wirth',invoiceNumber='GS-123',currency='EUR',amount=-240,paymentStatus='paid',invoiceDate='2026-12-01')
        with patch('brain_finance_source_v2.FinanceStore.items',return_value=[row]):
            self.assertFalse(any(x['target']==row['id'] for x in self.s.candidates(self.tx)))

if __name__=='__main__':unittest.main()

