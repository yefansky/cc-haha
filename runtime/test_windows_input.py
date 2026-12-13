"""Exercise Windows physical input with OS calls replaced, never a live desktop."""
from __future__ import annotations
import ast
import ctypes
import json
import os
import pathlib
import tempfile
import types
import unittest
from unittest.mock import patch

SOURCE = pathlib.Path(__file__).with_name('win_helper.py')


class InputVerification(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='physical-input-')
        self.addCleanup(self.directory.cleanup)
        root = pathlib.Path(self.directory.name)
        self.state = root / 'owned.json'
        self.cancel = root / 'cancel'
        self.state.write_text(json.dumps({'version': 1, 'owner': 'fixture', 'keys': [], 'buttons': []}))
        self.env = patch.dict(os.environ, CC_HAHA_LEGACY_INPUT_OWNER='fixture', CC_HAHA_LEGACY_INPUT_STATE=str(self.state), CC_HAHA_LEGACY_CANCEL_FILE=str(self.cancel), CC_HAHA_LEGACY_TURN_CANCEL_FILE='')
        self.env.start()
        self.addCleanup(self.env.stop)
        self.events = []
        self.xy = (10, 20)
        self.hook = lambda event: None
        self.sent = None
        self.win32_events = []
        self.mouse_packets = []
        self.mouse_sent = None
        def emit(*event):
            self.events.append(event)
            self.hook(event)
        def move(x, y):
            self.xy = (x, y)
            emit('move', x, y)
        def forbidden_mouse(*args, **kwargs):
            raise AssertionError('PyAutoGUI mouse routines move the pointer again; use Win32 directly')
        fake = types.SimpleNamespace(keyDown=lambda k: emit('down', k), keyUp=lambda k: emit('up', k), mouseDown=forbidden_mouse, mouseUp=forbidden_mouse, write=lambda text, interval=0: emit('write', text), moveTo=forbidden_mouse, scroll=forbidden_mouse, hscroll=forbidden_mouse)
        tree = ast.parse(SOURCE.read_text(encoding='utf-8'))
        nodes = [ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0)]
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
                nodes.append(node)
            elif isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and (t.id.startswith('_legacy_') or t.id == 'KEY_MAP') for t in node.targets):
                nodes.append(node)
        self.ns = {'os': os, 'json': json, 'time': __import__('time'), 'sys': __import__('sys'), 'Path': pathlib.Path, 'Any': object, 'pyautogui': fake}
        exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), str(SOURCE), 'exec'), self.ns)
        self.ns['key_is_down'] = lambda k: False
        self.ns['mouse_is_down'] = lambda b: False
        self.ns['load_owned_input']()
        self.gui = types.SimpleNamespace(GetCursorPos=lambda: self.xy, GetForegroundWindow=lambda: 0)
        module_patch = patch.dict('sys.modules', win32gui=self.gui)
        module_patch.start()
        self.addCleanup(module_patch.stop)
        def send(count, entries, size):
            if entries[0].type == 0:
                packets = [(entries[i].type, entries[i].mi.dx, entries[i].mi.dy, entries[i].mi.mouseData, entries[i].mi.dwFlags) for i in range(count)]
                self.mouse_packets.append((size, packets))
                accepted = count if self.mouse_sent is None else self.mouse_sent
                if accepted == count:
                    for _, _, _, _, flags in packets:
                        event = {2: ('mouse-down','left'), 4: ('mouse-up','left'), 8: ('mouse-down','right'), 16: ('mouse-up','right'), 32: ('mouse-down','middle'), 64: ('mouse-up','middle'), 0x800: ('scroll',), 0x1000: ('hscroll',)}[flags]
                        emit(*event)
                return accepted
            self.win32_events.append((size, [(entries[i].type, entries[i].ki.wVk, entries[i].ki.wScan, entries[i].ki.dwFlags) for i in range(count)]))
            self.hook(('unicode', count))
            return count if self.sent is None else self.sent
        class NativeCall:
            def __call__(self, *args): return send(*args)
        class MoveCall:
            def __call__(self, x, y):
                move(x, y)
                return 1
        self.user32 = types.SimpleNamespace(SendInput=NativeCall(), SetCursorPos=MoveCall())
        native_patch = patch.object(ctypes, 'WinDLL', lambda *a, **kw: self.user32, create=True)
        native_patch.start()
        self.addCleanup(native_patch.stop)

    def test_key_needs_no_window_identity_or_accessibility_tree(self):
        self.ns['key_action']('ctrl+a')
        self.assertEqual(self.events, [('down', 'ctrl'), ('down', 'a'), ('up', 'a'), ('up', 'ctrl')])
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_click_needs_no_window_identity(self):
        self.ns['click'](30, 40, 'left', 2, None)
        self.assertEqual(self.events, [('move', 30, 40)] + [('mouse-down', 'left'), ('mouse-up', 'left')] * 2)

    def test_buttons_use_win32_without_extra_movement(self):
        self.ns['click'](3833, 540, 'right', 1, None)
        self.assertEqual(self.events, [('move',3833,540), ('mouse-down','right'), ('mouse-up','right')])
        packets = [packet for _, entries in self.mouse_packets for packet in entries]
        self.assertEqual(packets, [(0,0,0,0,8),(0,0,0,0,16)])
        self.assertTrue(all(size == (40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28) for size, _ in self.mouse_packets))

    def test_wheels_use_win32_flags_without_library_pointer_moves(self):
        self.ns['scroll'](-20, 30, -2, 3)
        self.assertEqual(self.events, [('move',-20,30), ('scroll',), ('hscroll',)])
        packets = [packet for _, entries in self.mouse_packets for packet in entries]
        self.assertEqual(packets, [(0,0,0,360,0x800),(0,0,0,ctypes.c_uint32(-240).value,0x1000)])

    def test_zero_mouse_down_does_not_leave_or_release_an_unsent_button(self):
        self.mouse_sent = 0
        with self.assertRaisesRegex(RuntimeError, 'SendInput.*mouse'):
            self.ns['owned_mouse_down']('left')
        self.assertEqual(self.ns['_legacy_state']['buttons'], [])
        self.ns['release_owned_input']()
        self.assertEqual(len(self.mouse_packets), 1)
        self.assertEqual(self.events, [])
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_failed_mouse_up_keeps_its_owned_button_for_cleanup(self):
        self.ns['owned_mouse_down']('left')
        self.mouse_sent = 0
        with self.assertRaisesRegex(RuntimeError, 'SendInput.*mouse'):
            self.ns['owned_mouse_up']('left')
        self.assertEqual(self.ns['_legacy_state']['buttons'], ['left'])
        self.mouse_sent = None
        self.ns['release_owned_input']()
        self.assertEqual(self.ns['_legacy_state']['buttons'], [])
        self.assertEqual(self.events, [('mouse-down','left'),('mouse-up','left')])

    def test_focus_changes_do_not_interrupt_text(self):
        self.ns['_legacy_input_context'] = {'foreground': {'pid': 999}, 'hits': []}
        self.ns['type_text']('ab')
        self.assertEqual(self.events, [('write', 'a'), ('write', 'b')])

    def test_window_overlay_does_not_block_drag(self):
        self.ns['drag_to']({'x': 10, 'y': 20}, {'x': 30, 'y': 40})
        self.assertEqual(len([e for e in self.events if e[0] == 'move']), 21)
        self.assertEqual(self.events[-1], ('mouse-up', 'left'))
        self.assertEqual(self.ns['_legacy_state']['buttons'], [])

    def test_scroll_needs_no_hit_test(self):
        self.ns['scroll'](30, 40, 1, 2)
        self.assertEqual(self.events, [('move', 30, 40), ('scroll',), ('hscroll',)])

    def test_paste_follows_current_keyboard_focus(self):
        self.ns['paste_clipboard']()
        self.assertEqual([e for e in self.events if e[0] == 'down'], [('down', 'ctrl'), ('down', 'v')])
        self.assertEqual(self.ns['_legacy_state']['keys'], [])

    def test_controls_keep_return_tab_semantics(self):
        self.ns['type_text']('a\r\nb\tc')
        self.assertEqual([e[1] for e in self.events if e[0] == 'write'], list('abc'))
        self.assertEqual([e[1] for e in self.events if e[0] == 'down'], ['enter', 'tab'])

    def test_cancel_releases_sent_chord_without_typing_suffix(self):
        self.hook = lambda event: self.cancel.write_text('cancelled') if event == ('down', 'ctrl') else None
        with self.assertRaises(self.ns['LegacyCancelled']): self.ns['key_action']('ctrl+a')
        self.assertEqual(self.events, [('down', 'ctrl'), ('up', 'ctrl')])
        self.assertEqual(self.ns['_legacy_state']['keys'], [])

    def test_cancel_stops_text_without_duplicating_prefix(self):
        self.hook = lambda event: self.cancel.write_text('cancelled') if event == ('write', 'a') else None
        with self.assertRaises(self.ns['LegacyCancelled']): self.ns['type_text']('abc')
        self.assertEqual(self.events, [('write', 'a')])
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_cancel_cleanup_ignores_missing_window(self):
        self.ns['owned_key_down']('shift')
        self.ns['owned_mouse_down']('left')
        self.cancel.write_text('cancelled')
        self.ns['release_owned_input']()
        self.assertEqual(self.events[-2:], [('up', 'shift'), ('mouse-up', 'left')])
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_unicode_chinese_and_surrogates_use_keyboard_not_clipboard(self):
        self.ns['type_text']('中😀')
        events = [event for _, call in self.win32_events for event in call]
        self.assertEqual(events, [(1, 0, 0x4e2d, 4), (1, 0, 0x4e2d, 6), (1, 0, 0xd83d, 4), (1, 0, 0xd83d, 6), (1, 0, 0xde00, 4), (1, 0, 0xde00, 6)])
        self.assertTrue(all(size == (40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28) for size, _ in self.win32_events))
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_unicode_send_failure_is_reported_without_retry(self):
        self.sent = 0
        with self.assertRaisesRegex(RuntimeError, 'SendInput.*0'):
            self.ns['type_text']('中')
        self.assertEqual(len(self.win32_events), 1)
        self.assertFalse(self.ns['_legacy_state']['opaqueInputPending'])
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_zero_unicode_failure_keeps_following_input_available(self):
        self.sent = 0
        with self.assertRaisesRegex(RuntimeError, 'SendInput.*0'):
            self.ns['type_text']('中')
        self.ns['release_owned_input']()
        self.ns['type_text']('ok')
        self.assertEqual(self.events, [('write', 'o'), ('write', 'k')])
        self.assertEqual(len(self.win32_events), 1)
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])
        self.sent = None
        self.ns['type_text']('文')
        self.assertEqual(len(self.win32_events), 2)
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_partial_unicode_write_is_not_reported_as_complete(self):
        for count in [1, 3]:
            with self.subTest(count=count):
                self.sent = count
                with self.assertRaisesRegex(RuntimeError, f'SendInput delivered {count} of 4'):
                    self.ns['type_text']('😀')
        self.assertEqual(len(self.win32_events), 2)
        self.assertFalse(self.ns['input_receipt']()['releaseConfirmed'])

    def test_cancelled_drag_releases_owned_button(self):
        self.hook = lambda event: self.cancel.write_text('cancelled') if event[0] == 'mouse-down' else None
        with self.assertRaises(self.ns['LegacyCancelled']):
            self.ns['drag_to']({'x': 10, 'y': 20}, {'x': 30, 'y': 40})
        self.assertEqual(self.events, [('move', 10, 20), ('mouse-down', 'left'), ('mouse-up', 'left')])
        self.assertEqual(self.ns['_legacy_state']['buttons'], [])
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])

    def test_existing_user_key_is_not_released_by_cleanup(self):
        self.ns['key_is_down'] = lambda key: key == 'shift'
        with self.assertRaisesRegex(RuntimeError, 'already pressed outside'):
            self.ns['owned_key_down']('shift')
        self.ns['release_owned_input']()
        self.assertEqual(self.events, [])

    def test_unicode_cancel_does_not_send_next_character(self):
        self.hook = lambda event: self.cancel.write_text('cancelled') if event[0] == 'unicode' else None
        with self.assertRaises(self.ns['LegacyCancelled']): self.ns['type_text']('中文')
        self.assertEqual(len(self.win32_events), 1)
        self.assertTrue(self.ns['input_receipt']()['releaseConfirmed'])


if __name__ == '__main__':
    unittest.main()
