"""Owned process/window boundaries only; never launches or activates a real app."""
from __future__ import annotations
import ast
import ctypes
import os
import pathlib
import subprocess
import types
import unittest
from unittest.mock import patch

SOURCE = pathlib.Path(__file__).with_name('win_helper.py')


class OpenAppVerification(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.visible = False
        self.foreground = 999
        self.activate = True
        self.running = True
        self.iconic = False
        self.restore = True
        self.restore_pending = False
        class Process:
            info = {'pid': 42, 'name': 'WPSComate.exe', 'exe': 'G:/apps/WPSComate.exe'}
        def windows(callback, parameter):
            if self.running: callback(123, parameter)
        def activate(hwnd):
            self.events.append(('foreground', hwnd))
            if self.activate: self.foreground = hwnd
            else: raise OSError('focus refused')
        gui = types.SimpleNamespace(EnumWindows=windows, GetWindowRect=lambda h:(0,0,800,600), GetWindowText=lambda h:'WPS Comate', IsWindowVisible=lambda h:self.visible, IsIconic=lambda h:self.iconic, GetForegroundWindow=lambda:self.foreground, SetForegroundWindow=activate)
        class ShowCall:
            def __call__(call, hwnd, state):
                self.events.append(('restore', hwnd, state))
                self.visible = self.restore
                if not self.restore_pending:
                    self.iconic = False
                return 1 if self.restore else 0
        user32 = types.SimpleNamespace(ShowWindowAsync=ShowCall())
        registry = types.SimpleNamespace(HKEY_LOCAL_MACHINE=1, HKEY_CURRENT_USER=2)
        registry.OpenKey = lambda *a: (_ for _ in ()).throw(OSError('no registry entry'))
        process_module = types.SimpleNamespace(process_iter=lambda attrs:[Process()] if self.running else [], NoSuchProcess=ProcessLookupError, AccessDenied=PermissionError)
        modules = patch.dict('sys.modules', win32gui=gui, win32process=types.SimpleNamespace(GetWindowThreadProcessId=lambda h:(1,42)), psutil=process_module, winreg=registry)
        modules.start(); self.addCleanup(modules.stop)
        native = patch.object(ctypes,'WinDLL',lambda *a,**kw:user32,create=True)
        native.start(); self.addCleanup(native.stop)
        start = patch.object(os,'startfile',lambda name:self.events.append(('start',name)),create=True)
        start.start(); self.addCleanup(start.stop)
        spawn = patch.object(subprocess,'Popen',lambda *a,**kw:self.events.append(('spawn',a)))
        spawn.start(); self.addCleanup(spawn.stop)
        tree = ast.parse(SOURCE.read_text(encoding='utf8'))
        nodes = [ast.ImportFrom(module='__future__',names=[ast.alias(name='annotations')],level=0)]
        nodes.extend(n for n in tree.body if isinstance(n,(ast.FunctionDef,ast.ClassDef)))
        self.ns = {'os':os,'sys':__import__('sys'),'subprocess':subprocess,'Path':pathlib.Path,'Any':object}
        exec(compile(ast.fix_missing_locations(ast.Module(body=nodes,type_ignores=[])),str(SOURCE),'exec'),self.ns)

    def test_hidden_existing_window_is_restored_without_launching_again(self):
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result, {'status':'restored','windowHwnd':'123','foreground':True})
        self.assertEqual(self.events,[('restore',123,9),('foreground',123)])

    def test_visible_foreground_window_is_not_unmaximized_or_activated_again(self):
        self.visible = True
        self.foreground = 123
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result, {'status':'restored','windowHwnd':'123','foreground':True})
        self.assertEqual(self.events, [])

    def test_visible_background_window_only_requests_foreground(self):
        self.visible = True
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result['status'], 'restored')
        self.assertEqual(self.events, [('foreground',123)])

    def test_minimized_existing_window_is_restored_without_relaunch(self):
        self.visible = True
        self.iconic = True
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result['status'], 'restored')
        self.assertEqual(self.events, [('restore',123,9),('foreground',123)])

    def test_queued_restore_with_still_minimized_window_is_unconfirmed(self):
        self.visible = True
        self.iconic = True
        self.restore_pending = True
        self.foreground = 123
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result['status'], 'activation_unconfirmed')
        self.assertTrue(result['foreground'])
        self.assertEqual(self.events, [('restore',123,9),('foreground',123)])

    def test_failed_restore_request_does_not_claim_a_visible_window(self):
        self.restore = False
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result['status'], 'activation_unconfirmed')
        self.assertFalse(any(e[0] in {'start','spawn'} for e in self.events))

    def test_existing_window_without_confirmed_focus_is_not_reported_as_restored(self):
        self.activate = False
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result['status'],'activation_unconfirmed')
        self.assertFalse(result['foreground'])
        self.assertFalse(any(e[0] in {'start','spawn'} for e in self.events))

    def test_new_application_returns_launch_request_without_claiming_focus(self):
        self.running = False
        result = self.ns['open_app']('WPSComate')
        self.assertEqual(result, {'status':'launched'})
        self.assertEqual(len(self.events),1)
        self.assertEqual(self.events[0][0],'spawn')


if __name__ == '__main__': unittest.main()
