import sys,tempfile,unittest
from pathlib import Path
from brain_outgoing_store import OutgoingStore
class OPTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);root=Path(self.tmp.name);self.store=OutgoingStore(root/'db',root/'pdf');self.run=self.store.create_run({'label':'Test','customerName':'Test','street':'Test','postalCode':'6800','city':'Feldkirch'});self.inv=self.store.prepare_issue(self.store.save_draft({'runId':self.run['id'],'kind':'RE','issueDate':'2026-08-31','dueDate':'2026-09-14','serviceFrom':'2026-08-01','serviceTo':'2026-08-31','taxMode':'AT20','lines':[{'description':'Test','quantity':1,'unitPrice':1000}]})['id']);self.store.add_payment(self.run['id'],{'invoiceId':self.inv['id'],'paymentDate':'2026-09-01','gross':'1170'})
 def test_partial_full_and_reverse(self):
  self.assertEqual(self.store.debtor_open_items()[0]['openGross'],30)
  args={'kind':'skonto','gross':'10','reason':'vereinbart','expectedOpen':30,'confirmed':True};a=self.store.add_op_adjustment(self.inv['id'],args);self.assertEqual(a['remaining'],20);x=self.store.debtor_open_items()[0];self.assertEqual((x['openGross'],x['paidGross'],x['adjustedGross']),(20,1170,10));
  with self.assertRaises(ValueError):self.store.add_op_adjustment(self.inv['id'],args)
  b=self.store.add_op_adjustment(self.inv['id'],{**args,'kind':'deduction','gross':20,'expectedOpen':20});self.assertEqual(self.store.debtor_open_items(),[]);self.assertEqual(len(self.store.run(self.run['id'])['payments']),1);self.assertEqual(len(self.store.list_op_adjustments()),2);self.store.reverse_op_adjustment(b['id'],{'reason':'test','confirmed':True});self.assertEqual(self.store.debtor_open_items()[0]['openGross'],20)
 def test_validation(self):
  args={'kind':'rounding','gross':'30.01','reason':'test','expectedOpen':30,'confirmed':True}
  for change in ({},{'gross':30,'reason':''},{'gross':30,'confirmed':False},{'gross':-1},{'gross':30,'expectedOpen':29}):
   with self.assertRaises(ValueError):self.store.add_op_adjustment(self.inv['id'],{**args,**change})
  self.assertEqual(self.store.list_op_adjustments(),[])
if __name__ == "__main__":
 unittest.main()
