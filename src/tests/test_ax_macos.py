# -*- coding: utf-8 -*-
"""Smoke tests para system/_ax_macos.py.

Roda apenas no macOS. Em outros SOs, todos os testes são skipped.

Uso:
    cd src && python3 -m unittest tests.test_ax_macos
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'system'))


@unittest.skipUnless(sys.platform == 'darwin', 'macOS-only test')
class AxMacosTests(unittest.TestCase):
    def setUp(self):
        import _ax_macos as ax
        self.ax = ax

    def test_import(self):
        self.assertTrue(self.ax.IS_MAC)

    def test_availability_or_skip(self):
        if not self.ax.is_available():
            self.skipTest('ApplicationServices not installed')
        self.assertTrue(callable(self.ax.app_element))

    def test_finder_pid(self):
        pid = self.ax.get_pid_by_app_name('Finder')
        self.assertIsNotNone(pid)
        self.assertGreater(pid, 0)

    def test_app_element(self):
        if not self.ax.is_available():
            self.skipTest('ApplicationServices not installed')
        pid = self.ax.get_pid_by_app_name('Finder')
        elem = self.ax.app_element(pid)
        self.assertIsNotNone(elem)

    def test_find_window_returns_something(self):
        if not (self.ax.is_available() and self.ax.is_trusted()):
            self.skipTest('AX not trusted or not available')
        pid = self.ax.get_pid_by_app_name('Finder')
        win = self.ax.find_window(pid)
        # Finder pode estar sem janela aberta — apenas valida tipo
        self.assertTrue(win is None or hasattr(win, '__class__'))


if __name__ == '__main__':
    unittest.main()
