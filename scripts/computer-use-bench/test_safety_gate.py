import unittest
from safety_gate import decide


class SafetyGateTests(unittest.TestCase):
    def test_incomplete_tree_never_means_missing(self):
        self.assertEqual(decide({'complete': False, 'focus_changed': False, 'matches': 0}), 'stop_incomplete_observation')

    def test_focus_and_cancel_stop(self):
        valid = {'complete': True, 'focus_changed': False, 'matches': 1, 'enabled': True}
        self.assertEqual(decide(dict(valid, focus_changed=True)), 'stop_focus_unknown_or_changed')
        self.assertEqual(decide(valid, cancelled=True), 'stop_cancelled')
        self.assertEqual(decide(dict(valid, focus_changed=None)), 'stop_focus_unknown_or_changed')

    def test_ambiguity_and_unknown_are_not_sent(self):
        valid = {'complete': True, 'focus_changed': False, 'matches': 1, 'enabled': True}
        self.assertEqual(decide(dict(valid, matches=2)), 'stop_ambiguous_or_unavailable')
        self.assertEqual(decide(dict(valid, enabled=None)), 'stop_ambiguous_or_unavailable')
        self.assertEqual(decide(valid), 'dispatch_allowed')


if __name__ == '__main__':
    unittest.main()
