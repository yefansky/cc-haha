"""Production Win32 pointer movement with only OS boundaries replaced."""
from __future__ import annotations
import ast
import ctypes
import pathlib
import types
import unittest
from contextlib import contextmanager
from unittest.mock import patch

SOURCE = pathlib.Path(__file__).with_name('win_helper.py')


def load(move=True, read_error=False, xy=(10, 20), refused=False):
    tree = ast.parse(SOURCE.read_text(encoding='utf-8'))
    names = {'LegacyInputUnavailable', 'cursor_position', 'move_pointer', 'click', 'drag_to'}
    nodes = [ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0)]
    nodes += [n for n in tree.body if isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in names]
    world = {'xy': xy, 'events': [], 'down': False, 'move': move, 'read_error': read_error, 'reads': 0}
    def position():
        world['reads'] += 1
        if world['read_error']:
            raise OSError('input desktop unavailable')
        return world['xy']
    def move_to(x, y):
        world['events'].append(('move', x, y))
        if world['move']:
            world['xy'] = (x, y)
        return 0 if refused else 1
    def down(button):
        world['down'] = True
        world['events'].append(('down', button))
    def up(button):
        world['down'] = False
        world['events'].append(('up', button))
    def sleep(_):
        if world['down']:
            world['move'] = False
    class NativeCall:
        def __call__(self, x, y): return move_to(x, y)
    def forbidden(*a): raise AssertionError('PyAutoGUI movement must not be used')
    world['user32'] = types.SimpleNamespace(SetCursorPos=NativeCall())
    ns = {'pyautogui': types.SimpleNamespace(moveTo=forbidden),
          'check_cancelled': lambda: None,
          'owned_mouse_down': down, 'owned_mouse_up': up, 'owned_key_down': lambda k: None,
          'owned_key_up': lambda k: None, 'cooperative_sleep': sleep, '_legacy_state': {'buttons': [], 'keys': []}}
    exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), str(SOURCE), 'exec'), ns)
    return ns, world, types.SimpleNamespace(GetCursorPos=position)


@contextmanager
def os_boundary(gui, world):
    with patch.dict('sys.modules', win32gui=gui), patch.object(ctypes, 'WinDLL', lambda *a, **k: world['user32'], create=True), patch.object(ctypes, 'get_last_error', lambda: 5, create=True):
        yield


class PointerVerification(unittest.TestCase):
    def test_single_win32_move_and_one_post_move_read(self):
        ns, w, gui = load()
        with os_boundary(gui, w): ns['move_pointer'](3833, 540)
        self.assertEqual(w['events'], [('move', 3833, 540)])
        self.assertEqual(w['reads'], 1)
        self.assertEqual(w['xy'], (3833, 540))

    def test_silent_failed_move_does_not_report_success(self):
        ns, w, gui = load(move=False)
        with os_boundary(gui, w), self.assertRaisesRegex(RuntimeError, 'not verified'):
            ns['move_pointer'](30, 40)
        self.assertEqual(w['events'], [('move', 30, 40)])
        self.assertEqual(w['reads'], 1)

    def test_win32_refusal_is_reported_without_retry(self):
        ns, w, gui = load(refused=True)
        with os_boundary(gui, w), self.assertRaisesRegex(RuntimeError, 'SetCursorPos'):
            ns['move_pointer'](30, 40)
        self.assertEqual(w['events'], [('move', 30, 40)])
        self.assertEqual(w['reads'], 0)

    def test_move_failure_blocks_click_before_button_down(self):
        ns, w, gui = load(move=False)
        with os_boundary(gui, w), self.assertRaises(RuntimeError): ns['click'](30, 40, 'left', 2, None)
        self.assertFalse(w['down'])
        self.assertFalse(any(e[0] == 'down' for e in w['events']))

    def test_unreadable_post_move_position_reports_failure_without_second_attempt(self):
        ns, w, gui = load(read_error=True)
        with os_boundary(gui, w), self.assertRaises(RuntimeError): ns['move_pointer'](30, 40)
        self.assertEqual(w['events'], [('move', 30, 40)])
        self.assertEqual(w['reads'], 1)

    def test_drag_failure_releases_owned_button(self):
        ns, w, gui = load()
        with os_boundary(gui, w), self.assertRaises(RuntimeError):
            ns['drag_to']({'x': 10, 'y': 20}, {'x': 30, 'y': 40})
        self.assertFalse(w['down'])
        self.assertEqual(w['events'][-1], ('up', 'left'))

    def test_valid_origin_negative_and_secondary_display_coordinates(self):
        for xy in [(0, 0), (-500, -20), (3833, 540)]:
            with self.subTest(xy=xy):
                ns, w, gui = load()
                with os_boundary(gui, w): ns['move_pointer'](*xy)
                self.assertEqual(w['xy'], xy)
                self.assertEqual(w['reads'], 1)

    def test_cursor_read_error_is_not_returned_as_origin(self):
        ns, w, gui = load(read_error=True)
        with os_boundary(gui, w), self.assertRaises(RuntimeError): ns['cursor_position']()


if __name__ == '__main__': unittest.main()
