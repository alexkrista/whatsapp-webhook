import unittest
from brain_finance_reconciliation import _allocation_category

class CustomerAllocationCategory(unittest.TestCase):
    def test_generic_split_lines_become_customer_receipts(self):
        for target in ('132','133'):
            self.assertEqual(_allocation_category({'direction':'in'}, {'category':'supplier_payment','targetSource':'OUTGOING','targetId':target}), 'customer_receipt')
    def test_correct_category_unchanged(self):
        self.assertEqual(_allocation_category({'direction':'in'}, {'category':'customer_receipt','targetSource':'OUTGOING','targetId':'132'}), 'customer_receipt')
    def test_supplier_unchanged(self):
        self.assertEqual(_allocation_category({'direction':'out'}, {'category':'supplier_payment','targetSource':'KRISTINE','targetId':'kristine:1'}), 'supplier_payment')
    def test_bad_target_or_direction_rejected(self):
        for direction, line in [('out',{'category':'supplier_payment','targetSource':'OUTGOING','targetId':'132'}), ('in',{'category':'other_income','targetSource':'OUTGOING','targetId':'132'}), ('in',{'category':'customer_receipt','targetSource':'OUTGOING'}), ('in',{'category':'customer_receipt','targetSource':'KRISTINE','targetId':'1'})]:
            with self.assertRaises(ValueError):
                _allocation_category({'direction':direction}, line)

if __name__ == '__main__':
    unittest.main()
