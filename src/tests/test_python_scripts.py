# -*- coding: utf-8 -*-
"""Smoke tests para os scripts Python em system/.

Compila cada script e checa propriedades básicas (interface CLI, JSON output).

Uso:
    cd src && python3 -m unittest tests.test_python_scripts
"""

import json
import os
import py_compile
import subprocess
import sys
import unittest

SYSTEM_DIR = os.path.join(os.path.dirname(__file__), '..', 'system')
PYTHON = sys.executable


class ScriptCompileTests(unittest.TestCase):
    """Garante que todos os scripts Python compilam sem erros de sintaxe."""

    def _compile(self, name):
        path = os.path.join(SYSTEM_DIR, name)
        if not os.path.exists(path):
            self.skipTest(f'{name} não existe')
        py_compile.compile(path, doraise=True)

    def test_compile_screenshot(self):
        self._compile('screenshot.py')

    def test_compile_screenshot_cursor(self):
        self._compile('screenshot-cursor.py')

    def test_compile_screen_state(self):
        self._compile('screen-state.py')

    def test_compile_ui_automation(self):
        self._compile('ui-automation.py')

    def test_compile_clipboard_intel(self):
        self._compile('clipboard-intel.py')

    def test_compile_computer_action(self):
        self._compile('computer-action.py')

    def test_compile_browser_control(self):
        self._compile('browser-control.py')

    def test_compile_file_index(self):
        self._compile('file-index.py')

    def test_compile_workflow_recorder(self):
        self._compile('workflow-recorder.py')

    def test_compile_youtube_play(self):
        self._compile('youtube-play.py')

    def test_compile_ax_macos(self):
        self._compile('_ax_macos.py')


class ScreenshotTests(unittest.TestCase):
    """Testa screenshot.py — captura básica."""

    def test_screenshot_info(self):
        r = subprocess.run(
            [PYTHON, os.path.join(SYSTEM_DIR, 'screenshot.py'), 'info'],
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(r.returncode, 0)
        data = json.loads(r.stdout.strip())
        self.assertIn('monitors', data)
        self.assertIsInstance(data['monitors'], list)


class UIAutomationTests(unittest.TestCase):
    """Testa ui-automation.py com stdin JSON batch."""

    def test_shell_action(self):
        payload = json.dumps({'actions': [{'type': 'wait', 'ms': 50}]})
        r = subprocess.run(
            [PYTHON, os.path.join(SYSTEM_DIR, 'ui-automation.py')],
            input=payload, capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(r.returncode, 0)
        lines = [ln for ln in r.stdout.strip().split('\n') if ln.strip()]
        self.assertGreater(len(lines), 0)
        # Última linha é resumo
        summary = json.loads(lines[-1])
        self.assertTrue(summary.get('done'))
        self.assertEqual(summary.get('failed'), 0)


class FileIndexTests(unittest.TestCase):
    """Testa file-index.py — sem dependências externas."""

    def test_index_small(self):
        r = subprocess.run(
            [PYTHON, os.path.join(SYSTEM_DIR, 'file-index.py'), 'index', SYSTEM_DIR],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(r.returncode, 0)
        data = json.loads(r.stdout.strip().split('\n')[-1])
        self.assertIn('cmd', data)
        self.assertEqual(data['cmd'], 'index')


@unittest.skipUnless(sys.platform == 'darwin', 'macOS-only')
class AxMacosUiAutomationIntegration(unittest.TestCase):
    """Integração ui-automation.py + AXUIElement no macOS."""

    def test_uia_tree_finder(self):
        payload = json.dumps({'actions': [{
            'type': 'uia_tree', 'window': 'Finder', 'depth': 1,
        }]})
        r = subprocess.run(
            [PYTHON, os.path.join(SYSTEM_DIR, 'ui-automation.py')],
            input=payload, capture_output=True, text=True, timeout=15,
        )
        self.assertEqual(r.returncode, 0)
        lines = [ln for ln in r.stdout.strip().split('\n') if ln.strip()]
        # Procura linha com result do uia_tree
        result = None
        for ln in lines:
            try:
                obj = json.loads(ln)
                if obj.get('type') == 'uia_tree':
                    result = obj
                    break
            except json.JSONDecodeError:
                continue
        self.assertIsNotNone(result, f'uia_tree result not in output: {r.stdout}')
        # Se Finder está rodando, deve dar ok=True ou erro de permissão claro
        if not result.get('ok'):
            self.assertIn(result.get('error', ''), [
                'ax_unavailable', 'ax_not_trusted', 'ax_import_failed',
            ], f'Unexpected error: {result.get("error")}')


if __name__ == '__main__':
    unittest.main()
