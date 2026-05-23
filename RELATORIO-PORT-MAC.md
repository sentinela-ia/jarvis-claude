# JARVIS · Relatório de Portabilidade para macOS

**Repo analisado:** `jarvis-main/` (clone de `gaahzx/jarvis`, abril/2026)
**Total de pontos identificados:** ~60 (server.js: 37 · python: 8 · electron: 5 · misc: 10)
**Veredito:** **Portável com esforço médio.** Cerca de 80% do código já é cross-platform.
O launcher Electron já tem branches `IS_MAC`. O ponto mais doloroso é o backend
(`server.js`) com PowerShell embarcado e os scripts Python que usam `ctypes.wintypes`
(Win32 API direta).

## Severidade

| Símbolo | Significado |
|---|---|
| 🔴 **BLOQUEIA** | Feature quebra completamente no Mac. Patch obrigatório. |
| 🟡 **DEGRADA** | Roda mas com bug visível ou silent fail. Patch recomendado. |
| 🟢 **COSMÉTICO** | Strings/docs/exemplos. Patch opcional. |
| ⚫ **PERDIDO** | Sem equivalente Mac viável. Feature removida ou substituída. |

---

## 1. `server.js` (4789 linhas) — 37 pontos

### 1.1 Detecção de binários (cross-platform parcial)

| Linha | Severidade | O que está lá | Patch Mac |
|---|---|---|---|
| 103 | 🟢 | `process.platform === 'win32' ? 'where' : 'which'` | Já OK |
| 121–136 | 🔴 | Lista de paths `claude.exe`, `claude.cmd`, `C:\Program Files\Claude Code\...` | Substituir por: `~/.local/bin/claude`, `~/.claude/bin/claude`, `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`, `~/Library/Application Support/Claude Code/claude` |
| 183–189 | 🔴 | `C:\Program Files\Python31[0–2]\python.exe` + `AppData/.../Python` | Substituir por: `/opt/homebrew/bin/python3.12`, `/usr/local/bin/python3.12`, `python3.12`, `python3` |
| 196 | 🔴 | `execSync('where python')` | Trocar por `which python3` |
| 560–570 | 🟡 | Paths Chrome só pra Linux+Mac no fallback (Win first) | Já tem Mac, mas reordenar pra Mac primeiro |

### 1.2 PowerShell embarcado (4 blocos críticos)

| Linha | Severidade | Feature | Patch Mac |
|---|---|---|---|
| 1164–1166 | 🔴 | **Timer com beep + MessageBox** via PS | `osascript -e 'display notification "..." with title "JARVIS"' && afplay /System/Library/Sounds/Glass.aiff` |
| 1192 | 🔴 | **Volume mute** (SendKeys char 173) | `osascript -e 'set volume output muted true'` |
| 1194 | 🔴 | **Volume up** (5× char 175) | `osascript -e 'set volume output volume ((output volume of (get volume settings)) + 10)'` |
| 1196 | 🔴 | **Volume down** | `osascript -e 'set volume output volume ((output volume of (get volume settings)) - 10)'` |
| 1199 | 🔴 | **Volume absoluto** | `osascript -e "set volume output volume ${vol}"` |
| 1165 | 🔴 | `spawn('cmd', ['/c', psCmd])` | `spawn('bash', ['-c', cmd])` ou `spawn('osascript', [...])` |

### 1.3 Abrir apps GUI (`start`, `start ""`)

Todos os 🔴 — substituir `start "" "X"` por `open -a "X"` (para apps) ou `open "X"` (para URLs/pastas).

| Linha | Comando atual | Patch Mac |
|---|---|---|
| 1073, 1087, 1127, 1292 | `start "" "${url}"` | `open "${url}"` |
| 1238 | `start notepad`, `start calc` | `open -a TextEdit`, `open -a Calculator` |
| 1244 | `start "" "C:\Program Files\obs-studio\bin\64bit\obs64.exe"` | `open -a OBS` |
| 1248 | `start "" "%LOCALAPPDATA%\Telegram Desktop\Telegram.exe"` | `open -a Telegram` |
| 1261–1278 | `execSync('start "" "${p}"')` (pastas) | `open "${p}"` ou `open -R "${p}"` (reveal in Finder) |

**Padrão mapa Win→Mac para apps comuns:**
```
start excel       → open -a "Microsoft Excel"
start winword     → open -a "Microsoft Word"
start powerpnt    → open -a "Microsoft PowerPoint"
start notepad     → open -a TextEdit
start calc        → open -a Calculator
start explorer    → open -a Finder
start cmd         → open -a Terminal
start mspaint     → open -a Preview
start brave       → open -a "Brave Browser"
start obsidian:   → open -a Obsidian
start discord:    → open -a Discord
```

### 1.4 Prompt do GPT que gera comandos Windows

| Linha | Severidade | O que está lá |
|---|---|---|
| 1368–1375 | 🔴 | System prompt "You are a Windows command generator" com exemplos `start "" URL`, etc. |
| 1369–1373 | 🟢 | Documentação interna com exemplos `start` |

**Patch:** detectar SO em runtime e mandar prompt diferente:
```js
const platformName = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
const openCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open';
// usar essas vars no prompt
```

### 1.5 Excel — Registry + tasklist/taskkill

| Linha | Severidade | Feature | Patch Mac |
|---|---|---|---|
| 2942, 2974, 2990, 3001 | 🔴 | Python embedded: `subprocess.run(['tasklist'])` para checar se Excel está aberto | `subprocess.run(['pgrep', '-x', 'Microsoft Excel'])` |
| 3006 | 🔴 | `subprocess.run(['taskkill', '/F', '/IM', 'EXCEL.EXE'])` | `subprocess.run(['killall', 'Microsoft Excel'])` ou AppleScript `tell application "Microsoft Excel" to quit` |
| 3014 | 🔴 | `reg delete "HKCU\Software\Microsoft\Office\Excel\Resiliency"` | `defaults delete com.microsoft.Excel Resiliency 2>/dev/null` |
| 4720 | 🔴 | `reg add ... Excel\Options ...` | `defaults write com.microsoft.Excel AutoRecoverEnabled -bool false` |

### 1.6 Hardware Monitor — ⚫ PERDIDO

| Linha | Severidade | Feature |
|---|---|---|
| 3280–3302 | ⚫ | `LibreHardwareMonitor.exe` — Windows-only, sem porta Mac |

**Substituir por** `system_profiler SPHardwareDataType` + `iostat` + `pmset -g batt` + `vm_stat` (todos nativos no Mac, dados parciais). Se a feature de "temperatura da CPU" for crítica, recomendar plugin de pago (Macs Fan Control não tem API pública decente). Pragmatismo: **comentar a feature e exibir um aviso "indisponível no macOS"**.

### 1.7 Outros

| Linha | Severidade | Feature | Patch Mac |
|---|---|---|---|
| 3801 | 🟢 | `OBSIDIAN_VAULT = ~/Documents/Felipe` hardcoded | `process.env.OBSIDIAN_VAULT \|\| path.join(os.homedir(), 'Documents', 'Felipe')` |
| 4577–4583 | 🔴 | `electron.exe` direto | Cross-platform: `path.join(..., 'electron', 'dist', process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron.exe')` ou usar `require('electron')` que já retorna o path certo |
| 1118, 1211, 1875, 2132, 4188, 4615 | depende | Chama scripts Python da pasta `system/` | Funciona se os scripts Python forem portados (ver seção 2) |

---

## 2. Scripts Python (`system/*.py`) — 8 pontos

### 2.1 Funcionam no Mac com ajustes triviais (3 arquivos)

| Arquivo | Severidade | Mudança |
|---|---|---|
| `screenshot.py` | 🟢 | Zero ajuste — `mss` + `PIL` são cross-platform |
| `computer-action.py` | 🟡 | Linha 24: `subprocess.run(['clip'], ...)` → no Mac usar `subprocess.run(['pbcopy'], input=text.encode())` |
| `file-index.py` | 🟢 | Só docstring (linhas 7, 11) tem path `C:\Users\Gamer` — substituir por `~/Downloads` no exemplo. Código é OS-agnóstico. |

### 2.2 Funcionam com tradução média (2 arquivos)

| Arquivo | Severidade | Mudança |
|---|---|---|
| `youtube-play.py` | 🔴 | Linhas 41, 46, 52: `subprocess.run(['cmd', '/c', 'start', '', url], shell=True)` → `subprocess.run(['open', url])` |
| `browser-control.py` | 🔴 | Linhas 85–87: paths Chrome Windows → `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`. Linhas 100–104: `tasklist /FI "IMAGENAME eq chrome.exe"` → `pgrep -x "Google Chrome"`. Linha 128: argumento `--remote-debugging-port` funciona igual no Mac. Linha 132: `subprocess.Popen` OK. |

### 2.3 Reescrita pesada — usam Win32 API direta (5 arquivos)

Todos esses **importam `ctypes.wintypes`** e/ou `ctypes.windll.user32` — não rodam nem importam no Mac.

| Arquivo | Severidade | Win32 API usada | Equivalente Mac |
|---|---|---|---|
| `clipboard-intel.py` | 🔴 | `OpenClipboard`, `GetClipboardData`, `GlobalLock`, `GetClipboardSequenceNumber` | `pbpaste` via subprocess (polling) ou `pyobjc` + `NSPasteboard.generalPasteboard().changeCount()` |
| `screen-state.py` | 🔴 | `EnumWindows`, `GetForegroundWindow`, `GetWindowText`, `EnumDisplayMonitors`, `RECT`/`POINT` | `pyobjc` + `Quartz.CGWindowListCopyWindowInfo` |
| `screenshot-cursor.py` | 🔴 | `GetCursorPos` | `pyobjc` + `Quartz.NSEvent.mouseLocation()` ou `pyautogui.position()` |
| `ui-automation.py` | 🔴 | `EnumWindows`, `FindWindow`, `SendInput`, `SetForegroundWindow` | AppleScript via `osascript` + Quartz Accessibility API |
| `workflow-recorder.py` | 🔴 | `SetWindowsHookEx` (low-level mouse/keyboard hooks) | `pyobjc` + `Quartz.CGEventTap` (precisa permissão de Acessibilidade) |

**Decisão prática:** esses 5 scripts cobrem features avançadas (clipboard inteligente, leitura de janelas ativas, gravação de macros). Não tenta portar tudo de uma vez. **Recomendo:**
1. Stub eles com `if sys.platform == 'darwin': print(json.dumps({"error": "not_supported_on_macos"})); sys.exit(0)` para o `server.js` continuar funcionando.
2. Portar um por um, na ordem: `screenshot-cursor.py` (1h) → `screen-state.py` (4h) → `clipboard-intel.py` (4h) → `ui-automation.py` (1d) → `workflow-recorder.py` (1d).

---

## 3. Electron — `launcher/` e `pet/` — 5 pontos

### 3.1 `launcher/main.js` (596 linhas) — quase pronto

Já tem `IS_WIN`/`IS_MAC`/`IS_LINUX` e branches `osascript` para Terminal. **Mas tem 3 buracos:**

| Linha | Severidade | O que está lá |
|---|---|---|
| 17–22 | 🟡 | `findNodeExe()` só tem candidatos Windows (`C:\Program Files\nodejs\node.exe`, `AppData/...`). Cai no fallback `which node` que funciona, mas é mais lento. |
| 32–42 | 🟡 | `getFullPath()` só monta extras Windows. No Mac, o `process.env.PATH` já costuma incluir `/opt/homebrew/bin` e `/usr/local/bin`, então o fallback funciona, mas pode quebrar se Electron pegou PATH reduzido. |
| 65–77 | 🟢 | `findJarvisDir()` candidatos incluem `OneDrive`, `C:\Jarvis` (Windows). No Mac, o branch que funciona é `path.resolve(__dirname, '..')` e `process.cwd()` — então funciona, mas adicione `path.join(HOME, 'Desktop', 'Instalador Jarvis')` pro caminho do guia. |

**Patches sugeridos:**
```js
// findNodeExe (linha 16):
const candidates = process.platform === 'darwin' ? [
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
  path.join(os.homedir(), '.nvm/versions/node/*/bin/node'),  // glob, precisaria expandir
] : [ /* Windows existentes */ ];

// getFullPath (linha 32):
const extras = process.platform === 'darwin'
  ? ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), '.claude/bin')]
  : [ /* Windows existentes */ ];
const sep = process.platform === 'win32' ? ';' : ':';
return extras.join(sep) + sep + (process.env.PATH || '');
```

### 3.2 `pet/main.js` — funciona

App Electron padrão. `alwaysOnTop`, `transparent`, `skipTaskbar` funcionam no Mac (skipTaskbar = não aparece no Dock se app for "accessory" — pode precisar de `app.dock?.hide()` no Mac, opcional).

### 3.3 `pet/package.json` — build target

| Linha | Severidade | O que está lá | Patch |
|---|---|---|---|
| `"build": "electron-builder --win"` | 🟡 | Só builda Windows | Trocar por `"build": "electron-builder"` e adicionar `mac: { target: 'dmg' }` no bloco `build` |
| `"win": { "target": "portable" }` | 🟡 | Só config Windows | Adicionar `"mac": { "target": "dmg", "category": "public.app-category.utilities" }` |

Para **rodar em dev** no Mac: `npm install && npm start` na pasta `pet/` — funciona sem build.

---

## 4. Scripts `.bat` da raiz — 4 arquivos

| Arquivo | Severidade | Função | Equivalente Mac |
|---|---|---|---|
| `INSTALAR-JARVIS-v8.bat` | 🔴 | Instala tudo | Já portei → [INSTALAR-JARVIS-mac.command](INSTALAR-JARVIS-mac.command) |
| `Ligar JARVIS.bat` | 🔴 | Liga server + browser | Criar `Ligar JARVIS.command` (instalador já faz) |
| `Desligar JARVIS.bat` | 🔴 | Mata processo na 3000 | `Desligar JARVIS.command`: `lsof -ti:3000 \| xargs kill -9` |
| `ATUALIZAR-JARVIS.bat` | 🔴 | git pull + npm install | `ATUALIZAR-JARVIS.command`: `cd "$(dirname "$0")" && git pull && npm install --production --no-audit` |
| `claude-jarvis.bat` | 🟢 | Atalho de 1 linha pro claude | Não precisa — usa `claude` direto |

---

## 5. Resumo executivo

### Quantos patches?

| Severidade | Server.js | Python | Electron | Total |
|---|---|---|---|---|
| 🔴 BLOQUEIA | 23 | 5 | 1 | 29 |
| 🟡 DEGRADA | 5 | 1 | 4 | 10 |
| 🟢 COSMÉTICO | 8 | 1 | 1 | 10 |
| ⚫ PERDIDO | 1 (LibreHardwareMonitor) | 0 | 0 | 1 |

### O que NÃO funciona no Mac mesmo com patches?

1. **LibreHardwareMonitor** — temperatura/clock da CPU em tempo real. Substituir por `system_profiler` (dados estáticos) ou comentar a feature.
2. **Registry direto** — Excel auto-recovery, IE settings, etc. Substituir por `defaults write` quando aplicável; algumas configs simplesmente não existem no Mac.
3. **Workflow recorder com hooks low-level** — funciona, mas exige permissão de Acessibilidade no macOS. Usuário tem que aceitar manualmente em Ajustes → Privacidade & Segurança → Acessibilidade.

### Ordem de ataque sugerida

**Fase A (1–2h) — instalação roda e server sobe:**
1. server.js linhas 121–136 (Claude paths) ✓
2. server.js linhas 183–189 (Python paths) ✓
3. server.js linha 4577 (electron.exe) ✓
4. Python `clipboard-intel.py`, `screen-state.py`, `screenshot-cursor.py`, `ui-automation.py`, `workflow-recorder.py` — stub com early-exit Mac

**Fase B (3–5h) — features básicas voltam:**
5. Substituir todos os `start ""` por `open` (8+ ocorrências)
6. Substituir `taskkill`/`tasklist` no Excel python por `pgrep`/`killall`
7. Adaptar prompt do GPT (linha 1368–1375)
8. PowerShell timer + volume → `osascript`

**Fase C (1–2 dias) — features avançadas:**
9. Portar `screenshot-cursor.py` (pyautogui)
10. Portar `clipboard-intel.py` (NSPasteboard via pyobjc)
11. Portar `screen-state.py` (Quartz CGWindowList)
12. Portar `ui-automation.py` (AppleScript + Accessibility)
13. Portar `workflow-recorder.py` (Quartz CGEventTap)

**Fase D — opcional:**
14. Substituir LibreHardwareMonitor por `system_profiler` + parsing
15. `pet/package.json` build target Mac

---

## 6. Prompt pro Claude Code aplicar a Fase A

Cole no Claude Code (na pasta `jarvis-main/`):

```
Claude, este JARVIS foi escrito pra Windows e eu preciso rodar no macOS
(arquitetura $(uname -m)). Leia RELATORIO-PORT-MAC.md na pasta acima
("Material para Aula") para contexto. Aplique APENAS a Fase A do relatório:

1. server.js linhas ~121-136: substitua a lista de paths Claude pelos
   paths Mac: ~/.local/bin/claude, ~/.claude/bin/claude,
   /opt/homebrew/bin/claude, /usr/local/bin/claude,
   ~/Library/Application Support/Claude Code/claude. Mantenha os
   Windows num branch process.platform==='win32' para retrocompat.

2. server.js linhas ~183-189: substitua paths Python por
   /opt/homebrew/bin/python3.12, /usr/local/bin/python3.12, python3.12,
   python3. Mesmo padrão de branch por SO.

3. server.js linha ~4577: troque electron.exe hardcoded por
   process.platform === 'darwin' ? path.join(..., 'Electron.app/Contents/MacOS/Electron')
   : path.join(..., 'electron.exe').

4. Em system/clipboard-intel.py, system/screen-state.py,
   system/screenshot-cursor.py, system/ui-automation.py,
   system/workflow-recorder.py: adicione no topo (logo após shebang):

       import sys, json
       if sys.platform == 'darwin':
           print(json.dumps({"error": "not_supported_on_macos_yet", "platform": "darwin"}))
           sys.exit(0)

   Isso impede ImportError de ctypes.wintypes e devolve erro estruturado
   pro server.js sem quebrar.

Confirme cada patch com grep depois de aplicar. Quando terminar, rode
node --check server.js e python3 -c "import system.screenshot" pra
validar sintaxe. Me entrega resumo do que mudou. PT-BR, zero hesitação.
```

---

**Pronto.** Esse relatório + o `INSTALAR-JARVIS-mac.command` + os prompts em `PROMPTS-JARVIS-mac.md` te dão tudo pra rodar. Comece pela Fase A — em ~1h o JARVIS sobe e responde texto. Voz funciona logo na sequência (depende só do `.env` com `sk-...`). Features avançadas (clipboard intel, gravador de macros) ficam pra Fase C.
