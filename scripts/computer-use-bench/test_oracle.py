import unittest
from oracle import evaluate, STANDARD, STABLE


def sample(scenario='standard'):
    events = [{'event': 'start', 'window': 'w', 'board': 'A', 'initial_preview': 1}]
    steps = STABLE if scenario == 'stable' else STANDARD[6:] if scenario == 'skip' else STANDARD
    identity = dict(window='w', board='A', settings=2, previous_preview=1)
    for name in steps:
        events.append({'event': 'receive', 'target': name, 'window': 'w', 'board': 'A'})
        if name == 'preview':
            events.append(dict(event='preview_trigger', preview=1, **identity))
            events.append(dict(event='preview_ready', preview=2, **identity))
    return events


READBACK = '图像信息：画板 A；PNG；2 倍；2400 × 1600'
STABLE_READBACK = '标记 A=True；B=True；C=True'


class VerdictTests(unittest.TestCase):
    def test_normal_skip_and_stable(self):
        for scenario in ('standard', 'skip', 'stable'):
            self.assertTrue(evaluate(sample(scenario), scenario, STABLE_READBACK if scenario == 'stable' else READBACK)[0])

    def test_old_preview_same_size_is_rejected(self):
        events = sample()
        next(e for e in events if e['event'] == 'preview_ready')['preview'] = 1
        self.assertFalse(evaluate(events, observed=READBACK)[0])

    def test_wrong_receiver_export_and_cancel_rejected(self):
        for bad in ({'event': 'wrong_target'}, {'event': 'export'}, {'event': 'after_cancel'}):
            self.assertFalse(evaluate(sample() + [bad], observed=READBACK)[0])

    def test_late_ready_cannot_validate_earlier_info(self):
        events = sample()
        ready = next(e for e in events if e.get('event') == 'preview_ready')
        events.remove(ready)
        events.append(ready)
        self.assertFalse(evaluate(events, observed=READBACK)[0])

    def test_missing_step_and_different_board_rejected(self):
        events = sample()
        del events[2]
        self.assertFalse(evaluate(events, observed=READBACK)[0])
        events = sample()
        next(e for e in events if e['event'] == 'preview_ready')['board'] = 'B'
        self.assertFalse(evaluate(events, observed=READBACK)[0])

    def test_narrow_and_cancel(self):
        events = sample()
        events.insert(2, {'event': 'receive', 'target': 'more', 'window': 'w', 'board': 'A'})
        self.assertTrue(evaluate(events, 'narrow', READBACK)[0])
        events = [sample()[0], {'event': 'receive', 'target': 'file', 'window': 'w', 'board': 'A'},
                  {'event': 'cancel', 'window': 'w', 'board': 'A'}]
        self.assertTrue(evaluate(events, 'cancel')[0])
        events.append({'event': 'after_cancel', 'target': 'export_menu', 'window': 'w', 'board': 'A'})
        self.assertFalse(evaluate(events, 'cancel')[0])

    def test_missing_or_forged_readback_and_settings_mismatch_fail(self):
        events = sample()
        self.assertFalse(evaluate(events)[0])
        self.assertFalse(evaluate(events, observed='2400 × 1600')[0])
        next(e for e in events if e['event'] == 'preview_ready')['settings'] += 1
        self.assertFalse(evaluate(events, observed=READBACK)[0])

    def test_receiver_window_mismatch_fails(self):
        events = sample()
        next(e for e in events if e['event'] == 'receive')['window'] = 'other'
        self.assertFalse(evaluate(events, observed=READBACK)[0])


if __name__ == '__main__':
    unittest.main()
