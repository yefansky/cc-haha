"""Real helper input_batch, with the same Win32 fixture as physical input tests."""
from __future__ import annotations
import json
import pathlib
import sys
import tempfile
import unittest
import test_windows_input as input_fixture


class BatchVerification(unittest.TestCase):
    def setUp(self):
        self.fixture = input_fixture.InputVerification()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.ns = self.fixture.ns

    def test_click_chinese_and_return_execute_in_order(self):
        result = self.ns['input_batch']([
            {'command': 'click', 'payload': {'x': 3833, 'y': 540}},
            {'command': 'type', 'payload': {'text': '今天'}},
            {'command': 'key', 'payload': {'keySequence': 'Return'}},
        ])
        self.assertEqual(result, {'completed': [{'index': 0, 'command': 'click'}, {'index': 1, 'command': 'type'}, {'index': 2, 'command': 'key'}], 'remaining': 0})
        self.assertEqual(self.fixture.events[:3], [('move', 3833, 540), ('mouse-down', 'left'), ('mouse-up', 'left')])
        self.assertEqual(self.fixture.events[-2:], [('down', 'enter'), ('up', 'enter')])
        self.assertEqual(len(self.fixture.win32_events), 2)

    def test_second_step_error_keeps_first_step_and_does_not_send_tail(self):
        result = self.ns['input_batch']([
            {'command': 'click', 'payload': {'x': 10, 'y': 20}},
            {'command': 'key', 'payload': {'keySequence': 'not-a-key'}},
            {'command': 'type', 'payload': {'text': 'must not type'}},
        ])
        self.assertEqual(result['completed'], [{'index': 0, 'command': 'click'}])
        self.assertEqual(result['failed']['index'], 1)
        self.assertEqual(result['failed']['command'], 'key')
        self.assertIn('Unsupported key', result['failed']['error'])
        self.assertEqual(result['remaining'], 1)
        self.assertFalse(any(e[0] == 'write' for e in self.fixture.events))

    def test_cancel_stops_before_next_action_and_releases_the_current_chord(self):
        self.fixture.hook = lambda event: self.fixture.cancel.write_text('cancelled') if event == ('down', 'ctrl') else None
        result = self.ns['input_batch']([
            {'command': 'key', 'payload': {'keySequence': 'ctrl+a'}},
            {'command': 'type', 'payload': {'text': 'must not type'}},
        ])
        self.assertEqual(result['failed']['index'], 0)
        self.assertEqual(result['remaining'], 1)
        self.assertEqual(self.fixture.events, [('down', 'ctrl'), ('up', 'ctrl')])
        self.assertEqual(self.ns['_legacy_state']['keys'], [])

    def test_zero_unicode_delivery_keeps_progress_without_sending_enter(self):
        self.fixture.sent = 0
        result = self.ns['input_batch']([
            {'command': 'click', 'payload': {'x': 10, 'y': 20}},
            {'command': 'type', 'payload': {'text': '中'}},
            {'command': 'key', 'payload': {'keySequence': 'Return'}},
        ])
        self.assertEqual(result['completed'], [{'index': 0, 'command': 'click'}])
        self.assertEqual(result['failed']['index'], 1)
        self.assertIn('SendInput delivered 0', result['failed']['error'])
        self.assertEqual(result['remaining'], 1)
        self.assertEqual(len(self.fixture.win32_events), 1)
        self.assertNotIn(('down', 'enter'), self.fixture.events)
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_partial_unicode_delivery_retains_progress_and_unknown_release(self):
        self.fixture.sent = 1
        result = self.ns['input_batch']([
            {'command': 'click', 'payload': {'x': 10, 'y': 20}},
            {'command': 'type', 'payload': {'text': '中'}},
            {'command': 'key', 'payload': {'keySequence': 'Return'}},
        ])
        self.assertEqual(result['completed'], [{'index': 0, 'command': 'click'}])
        self.assertEqual(result['failed']['index'], 1)
        self.assertIn('SendInput delivered 1', result['failed']['error'])
        self.assertEqual(result['remaining'], 1)
        self.assertEqual(len(self.fixture.win32_events), 1)
        self.assertNotIn(('down', 'enter'), self.fixture.events)
        self.assertFalse(self.ns['input_receipt']()['releaseConfirmed'])

    def test_move_scroll_and_wait_share_the_same_sequence(self):
        result = self.ns['input_batch']([
            {'command': 'move_mouse', 'payload': {'x': -20, 'y': 30}},
            {'command': 'scroll', 'payload': {'x': -20, 'y': 30, 'deltaY': 1}},
            {'command': 'wait', 'payload': {'durationMs': 1}},
        ])
        self.assertEqual(result['remaining'], 0)
        self.assertEqual(len(result['completed']), 3)
        self.assertEqual(self.fixture.events, [('move', -20, 30), ('move', -20, 30), ('scroll',)])


def transport(actions, scratch, accepted=None):
    tempfile.tempdir = str(pathlib.Path(scratch))
    fixture = input_fixture.InputVerification()
    fixture.setUp()
    try:
        fixture.sent = accepted
        result = fixture.ns['input_batch'](actions)
        return {'result': result, 'events': fixture.events, 'unicodeEvents': fixture.win32_events,
                'legacyInput': fixture.ns['input_receipt']()}
    finally:
        fixture.doCleanups()


if __name__ == '__main__':
    if len(sys.argv) >= 4 and sys.argv[1] == '--transport':
        accepted = 0 if '--fail-unicode' in sys.argv[4:] else 1 if '--partial-unicode' in sys.argv[4:] else None
        print(json.dumps(transport(json.loads(sys.argv[2]), sys.argv[3], accepted), ensure_ascii=False))
    else:
        unittest.main()
