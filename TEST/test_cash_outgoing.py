from pathlib import Path
import tempfile, sqlite3, unittest
from datetime import date
from types import SimpleNamespace
from brain_cash_book import Book
from brain_outgoing_store import OutgoingStore

class CashOutgoingTest(unittest.TestCase):
    def test_partial_and_duplicate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            store=OutgoingStore(root/'out.db',root/'pdf')
            def conn(area):
                c=sqlite3.connect(root/(area+'.db'));c.row_factory=sqlite3.Row;return c
            book=Book({'_capture_area_connection':conn,'app':SimpleNamespace(extensions={'kristine_outgoing_store':store})})
            run=store.create_run(dict(projectIndex=1,projectNumber='1',label='Test',customerName='Testkunde',street='Testweg',postalCode='6800',city='Testort'))
            day=date.today().isoformat()
            draft=store.save_draft(dict(runId=run['id'],kind='RE',issueDate=day,dueDate=day,serviceFrom=day,serviceTo=day,lines=[dict(description='Arbeit',quantity=1,unitPrice=100)]))
            inv=store.prepare_issue(draft['id'])
            row=book.manual_incoming('live',day,'30','Barzahlung')
            book.link_outgoing('live',row['nr'],inv['id'])
            self.assertEqual(store.debtor_open_items()[0]['openGross'],90)
            self.assertEqual(book.load('live',date.today().year)['net'],3000)
            with self.assertRaises(ValueError):book.link_outgoing('live',row['nr'],inv['id'])
            self.assertEqual(store.debtor_open_items()[0]['openGross'],90)
            other=book.manual_incoming('live',day,'100','Barzahlung')
            with self.assertRaises(ValueError):book.link_outgoing('live',other['nr'],inv['id'])
            with self.assertRaises(ValueError):book.link_outgoing('test',row['nr'],inv['id'])
            self.assertEqual(store.debtor_open_items()[0]['openGross'],90)

