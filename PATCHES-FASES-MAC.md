# JARVIS · Playbook de Patches para macOS

Quatro prompts auto-contidos para o Claude Code aplicar **na ordem**, de
dentro da pasta `jarvis-main/`. Cada fase deixa o sistema em estado
testável — não pula, não combina. Tempo total estimado: 2 dias de
trabalho de IA distribuído (~6h reais de patches + testes).

> **Como usar:** abra o Claude Code (Claude Desktop → ⌘+3) **dentro da
> pasta `jarvis-main/`**, cole o prompt da fase que está atacando, e
> deixe rodar. Quando terminar, teste antes de avançar pra próxima.

---

## ✅ FASE A — Sobe o servidor (1–2h)

**Objetivo:** `node server.js` roda sem crash, HUD abre em `localhost:3000`,
texto funciona. Voz funciona se `.env` tiver `sk-...`. Features avançadas
(clipboard intel, gravador de macros) ficam stubbed.

```
Claude, este JARVIS foi escrito pra Windows e eu preciso rodar no macOS
(arquitetura $(uname -m); Apple Silicon = arm64). Aplique APENAS estes 4
patches, NA ORDEM. Use Edit/Bash direto, sem perguntar. Confirme cada um
com grep depois de aplicar.

PATCH A1 — Paths do Claude CLI em server.js (~linha 121–136)
Localize o array de candidatos com 'claude.exe' e 'claude.cmd'. Substitua
por código que detecta SO:

  const CLAUDE_CANDIDATES = process.platform === 'darwin' ? [
    path.join(os.homedir(), '.local/bin/claude'),
    path.join(os.homedir(), '.claude/bin/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(os.homedir(), 'Library/Application Support/Claude Code/claude'),
  ] : process.platform === 'win32' ? [
    path.join(os.homedir(), '.local/bin/claude.exe'),
    path.join(os.homedir(), '.local/bin/claude.cmd'),
    'C:\\Program Files\\Claude Code\\claude.exe',
    'C:\\Program Files\\Claude\\claude.exe',
    'C:\\Program Files\\Anthropic\\Claude Code\\claude.exe',
    'C:\\Program Files\\nodejs\\claude.cmd',
  ] : [
    path.join(os.homedir(), '.local/bin/claude'),
    '/usr/local/bin/claude',
  ];

Mantenha o resto da lógica (find o primeiro que existe).

PATCH A2 — Paths do Python em server.js (~linha 183–189)
Mesma estrutura, troque o array de paths Python por:

  const PYTHON_CANDIDATES = process.platform === 'darwin' ? [
    '/opt/homebrew/bin/python3.12',
    '/usr/local/bin/python3.12',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    'python3.12',
    'python3',
  ] : process.platform === 'win32' ? [
    'C:\\Program Files\\Python312\\python.exe',
    'C:\\Program Files\\Python311\\python.exe',
    'C:\\Program Files\\Python310\\python.exe',
    'C:\\Program Files (x86)\\Python311\\python.exe',
  ] : [
    '/usr/bin/python3',
    'python3',
  ];

Em ~linha 196, troque execSync('where python') por:
  const detectCmd = process.platform === 'win32' ? 'where python' : 'which python3';

PATCH A3 — Electron path em server.js (~linha 4577–4583)
Troque 'electron.exe' hardcoded por path cross-platform. Localize o trecho
que monta electronExe. Substitua por:

  const electronBinRel = process.platform === 'darwin'
    ? 'electron/dist/Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32'
      ? 'electron/dist/electron.exe'
      : 'electron/dist/electron';
  const electronExe = path.join(petDir, 'node_modules', electronBinRel);

Remova { windowsHide: true } se aparecer (no Mac é no-op, no Win era pra
esconder janela do cmd).

PATCH A4 — Stub Mac em 5 scripts Python que usam ctypes.wintypes
Em cada um destes arquivos:
  system/clipboard-intel.py
  system/screen-state.py
  system/screenshot-cursor.py
  system/ui-automation.py
  system/workflow-recorder.py

Adicione no topo do arquivo, IMEDIATAMENTE após o shebang/coding (se
existir) e ANTES de qualquer 'import ctypes.wintypes' ou 'from ctypes':

  import sys, json
  if sys.platform == 'darwin':
      print(json.dumps({
          "error": "not_supported_on_macos_yet",
          "platform": "darwin",
          "feature": __file__.split('/')[-1].replace('.py', '')
      }))
      sys.exit(0)

Isso impede o ImportError de wintypes e devolve erro estruturado pro
server.js sem quebrar nada.

VALIDAÇÃO FINAL
1) node --check server.js  (deve passar sem erro)
2) python3 -c "exec(open('system/clipboard-intel.py').read())" >/dev/null
   (deve sair sem ImportError)
3) grep -c "process.platform === 'darwin'" server.js
   (deve ser >= 3)

Me entrega resumo: linhas alteradas, grep do antes/depois de cada patch.
PT-BR, tom de amigo técnico, zero hesitação. Comece.
```

**Teste manual depois:**
```bash
cd jarvis-main
npm install --production --no-audit
echo "OPENAI_API_KEY=sk-..." > .env  # se ainda não tiver
echo "PORT=3000" >> .env
node server.js
# em outra aba:
curl http://localhost:3000/api/health
open http://localhost:3000
```

---

## 🔄 FASE B — Features básicas voltam (3–5h)

**Objetivo:** abrir apps (Chrome, Excel, Obsidian), URLs, pastas, controle
de volume, timer. Tudo via comando de texto/voz.

```
Claude, continue o port do JARVIS pra macOS. Pré-condição: Fase A já foi
aplicada (server.js roda sem crash). Aplique estes 6 patches NA ORDEM.

PATCH B1 — Helper genérico pra abrir apps/URLs
No início de server.js (após os requires, antes dos endpoints), adicione:

  const IS_MAC = process.platform === 'darwin';
  const IS_WIN = process.platform === 'win32';

  function openExternal(target, asApp = false) {
    // target: URL, path de arquivo, ou nome de app
    // asApp: true se 'target' é um nome de app (ex: "Microsoft Excel")
    if (IS_MAC) {
      const args = asApp ? ['-a', target] : [target];
      return require('child_process').spawn('open', args, { detached: true, stdio: 'ignore' });
    } else if (IS_WIN) {
      return require('child_process').exec(`start "" "${target}"`, { windowsHide: true });
    } else {
      return require('child_process').spawn('xdg-open', [target], { detached: true });
    }
  }

PATCH B2 — Substituir todos os 'start ""' em server.js
Faça grep -n 'start ""' server.js e em CADA ocorrência:

  - Se for URL (https://, http://, obsidian:, discord:, etc.):
      execSync(`start "" "${url}"`)  →  openExternal(url)
  - Se for path absoluto Windows (C:\Program Files\...):
      Identifique o app pelo path e troque pelo nome no Mac:
        OBS Studio    → openExternal('OBS', true)
        Telegram      → openExternal('Telegram', true)
        Chrome        → openExternal('Google Chrome', true)
        Brave         → openExternal('Brave Browser', true)
        Discord       → openExternal('Discord', true)
        Spotify       → openExternal('Spotify', true)
        VS Code       → openExternal('Visual Studio Code', true)
  - Se for app de sistema Windows:
        notepad       → openExternal('TextEdit', true)
        calc          → openExternal('Calculator', true)
        explorer      → openExternal('Finder', true)
        mspaint       → openExternal('Preview', true)
        cmd           → openExternal('Terminal', true)
        excel         → openExternal('Microsoft Excel', true)
        winword       → openExternal('Microsoft Word', true)
        powerpnt      → openExternal('Microsoft PowerPoint', true)
  - Se for pasta (linhas ~1261-1278):
      execSync(`start "" "${p}"`)  →  openExternal(p)
      (open de pasta no Mac abre no Finder, comportamento esperado)

IMPORTANTE: mantenha a versão Windows num branch `if (IS_WIN)` quando o
trecho original já tinha lógica complexa — não delete, ramifique.

PATCH B3 — Timer com PowerShell em server.js (~linha 1164-1166)
Localize o bloco que monta psCmd com Start-Sleep + SystemSounds +
MessageBox. Substitua por código cross-platform:

  const timerSeconds = ms / 1000;
  if (IS_MAC) {
    const macCmd = `sleep ${timerSeconds} && afplay /System/Library/Sounds/Glass.aiff && osascript -e 'display notification "Timer de ${val} ${timerMatch[2]} finalizado!" with title "JARVIS - Timer"'`;
    require('child_process').spawn('bash', ['-c', macCmd], { detached: true, stdio: 'ignore' });
  } else if (IS_WIN) {
    const psCmd = /* ... bloco original ... */;
    require('child_process').spawn('cmd', ['/c', psCmd], { detached: true, stdio: 'ignore' });
  }

PATCH B4 — Volume com PowerShell em server.js (~linha 1192-1199)
Localize o switch/if que monta volCmd com SendKeys. Substitua o bloco
inteiro por:

  let cmd;
  if (IS_MAC) {
    if (action === 'mute')      cmd = 'osascript -e "set volume output muted true"';
    else if (action === 'unmute') cmd = 'osascript -e "set volume output muted false"';
    else if (action === 'up')   cmd = 'osascript -e "set volume output volume ((output volume of (get volume settings)) + 10)"';
    else if (action === 'down') cmd = 'osascript -e "set volume output volume ((output volume of (get volume settings)) - 10)"';
    else if (action === 'set')  cmd = `osascript -e "set volume output volume ${vol}"`;
  } else if (IS_WIN) {
    // ... bloco original com SendKeys ...
  }
  require('child_process').exec(cmd);

(Adapte os nomes das variáveis se forem diferentes no código real —
busque pelo trecho 'SendKeys([char]17' pra localizar.)

PATCH B5 — Excel: tasklist/taskkill em código Python embedded (~linhas 2942-3014)
O server.js tem strings de código Python embarcado pra mexer com Excel.
Em cada bloco que tem subprocess.run(['tasklist'], ...) ou
subprocess.run(['taskkill', '/F', '/IM', 'EXCEL.EXE']):

Adicione no início da string Python embedded:

  import sys
  IS_MAC = sys.platform == 'darwin'

E substitua:

  ['tasklist']              →  ['pgrep', '-x', 'Microsoft Excel'] if IS_MAC else ['tasklist']
  'EXCEL.EXE' in stdout     →  bool(stdout.strip()) if IS_MAC else 'EXCEL.EXE' in result.stdout

  ['taskkill', '/F', '/IM', 'EXCEL.EXE']  →
    ['osascript', '-e', 'tell application "Microsoft Excel" to quit'] if IS_MAC
    else ['taskkill', '/F', '/IM', 'EXCEL.EXE']

Para o reg delete/add em linhas ~3014 e ~4720:

  ['reg', 'delete', 'HKCU\\Software\\Microsoft\\Office\\...\\Resiliency', ...]  →
    ['defaults', 'delete', 'com.microsoft.Excel', 'Resiliency'] if IS_MAC
    else ['reg', 'delete', ...]

  ['reg', 'add', '...\\Excel\\Options', ...]  →
    ['defaults', 'write', 'com.microsoft.Excel', 'AutoRecoverEnabled', '-bool', 'false'] if IS_MAC
    else ['reg', 'add', ...]

PATCH B6 — Prompt do GPT que gera comandos (~linha 1368-1375)
Localize o system prompt que começa com "You are a Windows command
generator" ou similar. Substitua por algo dinâmico:

  const platformName = IS_MAC ? 'macOS' : IS_WIN ? 'Windows' : 'Linux';
  const openSyntax = IS_MAC
    ? 'use `open URL` for URLs, `open -a "App Name"` for apps, `open PATH` for folders'
    : IS_WIN
      ? 'use `start "" "URL"` for URLs and apps'
      : 'use `xdg-open` for URLs/files';

  const sysPrompt = `You are a ${platformName} command generator. ${openSyntax}. ...resto do prompt original...`;

Atualize TODOS os exemplos no prompt pra usar o openSyntax correto.

VALIDAÇÃO
1) node --check server.js
2) grep -c "openExternal\|IS_MAC\|osascript" server.js  (esperado >= 15)
3) grep -c "start \"\"" server.js  (esperado: 0 ou só dentro de if IS_WIN)

Me entrega: lista de TODOS os 'start ""' substituídos com linha original,
e diff dos blocos de timer/volume/Excel. PT-BR, zero hesitação.
```

**Teste manual depois:**
```
# No HUD do JARVIS (localhost:3000), teste comandos:
abre o chrome
abre o google.com
toca timer de 10 segundos
sobe o volume
abre obsidian
```

---

## 🐍 FASE C — Porting Python pesado (1–2 dias)

**Objetivo:** descomenta os 5 scripts Python que estavam stubbed. Cada um
exige reescrita usando APIs Mac nativas. **Aplique um por vez**, na ordem
crescente de dificuldade. Cada subseção é um prompt independente.

### C.1 — `screenshot-cursor.py` (mais fácil, 1h)

```
Claude, port system/screenshot-cursor.py de Windows pra macOS. O script
original (53 linhas) tira screenshot e desenha o cursor em cima. Usa
ctypes.windll.user32.GetCursorPos pra pegar posição do mouse.

No Mac, substitua a chamada Win32 por pyautogui ou Quartz:

OPÇÃO A (pyautogui, simples mas exige pip install pyautogui):
  import pyautogui
  cursor_x, cursor_y = pyautogui.position()

OPÇÃO B (Quartz/pyobjc nativo, já vem no Mac):
  from Quartz import NSEvent
  pos = NSEvent.mouseLocation()
  cursor_x, cursor_y = int(pos.x), int(pos.y)
  # ATENÇÃO: NSEvent.mouseLocation tem origem bottom-left (Cocoa),
  # converter pra top-left que é o padrão de screenshot:
  from Quartz import CGMainDisplayID, CGDisplayPixelsHigh
  screen_h = CGDisplayPixelsHigh(CGMainDisplayID())
  cursor_y = screen_h - cursor_y

Use Opção B (sem deps extras). Remova o early-exit Mac que foi adicionado
na Fase A. Mantenha branch Windows com ctypes intacto via:

  import sys
  if sys.platform == 'darwin':
      # código Mac novo
  else:
      # código Windows original

Teste: python3 system/screenshot-cursor.py — deve gerar PNG válido com
cursor visível na posição certa. PT-BR.
```

### C.2 — `screen-state.py` (médio, 4h)

```
Claude, port system/screen-state.py de Windows pra macOS. O script (280
linhas) lista janelas abertas, foreground window, monitores. Usa
EnumWindows, GetForegroundWindow, GetWindowText, EnumDisplayMonitors do
Win32.

Equivalentes Mac (Quartz/pyobjc, já vem instalado no macOS):

  from Quartz import (
      CGWindowListCopyWindowInfo,
      kCGWindowListOptionOnScreenOnly,
      kCGNullWindowID,
      CGMainDisplayID,
      CGDisplayPixelsWide,
      CGDisplayPixelsHigh,
      CGDisplayBounds,
  )
  from AppKit import NSWorkspace

  # Listar janelas abertas:
  windows = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly, kCGNullWindowID
  )
  # cada window é um dict com: kCGWindowName, kCGWindowOwnerName,
  # kCGWindowOwnerPID, kCGWindowBounds, kCGWindowLayer

  # Foreground app:
  active = NSWorkspace.sharedWorkspace().frontmostApplication()
  active_name = active.localizedName()
  active_pid = active.processIdentifier()

  # Monitores:
  from Quartz import CGGetActiveDisplayList
  import ctypes
  max_displays = 16
  display_ids = (ctypes.c_uint32 * max_displays)()
  count = ctypes.c_uint32(0)
  CGGetActiveDisplayList(max_displays, display_ids, ctypes.byref(count))
  monitors = []
  for i in range(count.value):
      did = display_ids[i]
      b = CGDisplayBounds(did)
      monitors.append({
          'id': did,
          'x': int(b.origin.x), 'y': int(b.origin.y),
          'w': int(b.size.width), 'h': int(b.size.height),
      })

Mantenha a interface JSON do script idêntica (server.js consome). Use
branch sys.platform == 'darwin' / win32. Remova o stub da Fase A.

Teste: python3 system/screen-state.py windows | jq '.[0]' — deve listar
window real com title e PID. PT-BR.
```

### C.3 — `clipboard-intel.py` (médio, 4h)

```
Claude, port system/clipboard-intel.py de Windows pra macOS. O script
(254 linhas) monitora clipboard e detecta mudanças via
GetClipboardSequenceNumber + GetClipboardData. Lê texto e detecta tipo
(URL, código, etc.).

Equivalente Mac usando NSPasteboard via pyobjc:

  from AppKit import NSPasteboard, NSStringPboardType
  pb = NSPasteboard.generalPasteboard()

  # Sequence number (incrementa a cada mudança):
  def get_change_count():
      return pb.changeCount()

  # Ler texto:
  def read_text():
      types = pb.types()
      if NSStringPboardType in types or 'public.utf8-plain-text' in types:
          return pb.stringForType_('public.utf8-plain-text') or pb.stringForType_(NSStringPboardType)
      return None

Mantenha o loop principal (poll a cada N ms) e a lógica de detecção de
tipo (URL/código/email). Use branch sys.platform.

ATENÇÃO macOS: usuário precisa autorizar acesso ao clipboard? NÃO, leitura
é livre. Mas se quiser ler imagens, precisa do PIL e tipo
'public.png'/'public.tiff'.

Remova stub da Fase A. Teste: copie um texto e rode
python3 system/clipboard-intel.py once — deve imprimir o texto. PT-BR.
```

### C.4 — `ui-automation.py` (difícil, 1 dia)

```
Claude, port system/ui-automation.py de Windows pra macOS. O script (648
linhas) faz: encontrar janela por título, focar, redimensionar, enviar
input (cliques/teclas). Usa EnumWindows, FindWindow, SetForegroundWindow,
SendInput do Win32.

Equivalentes Mac:

1. Encontrar janela por título → AppleScript via osascript:
   osascript -e 'tell application "System Events" to set names to name of every window of every process'

2. Focar janela:
   osascript -e 'tell application "AppName" to activate'
   ou
   osascript -e 'tell application "System Events" to tell process "AppName" to set frontmost to true'

3. Redimensionar:
   osascript -e 'tell application "System Events" to tell process "AppName" to set size of window 1 to {800, 600}'

4. Enviar teclas/cliques: usar Quartz CGEventCreateKeyboardEvent ou
   pyautogui. pyautogui é mais simples:
     import pyautogui
     pyautogui.click(x, y)
     pyautogui.typewrite('texto')
     pyautogui.hotkey('cmd', 'c')

PERMISSÃO macOS: pyautogui exige Acessibilidade. Adicione check no início:
  import subprocess
  if sys.platform == 'darwin':
      try:
          # tenta uma op que exige acessibilidade
          pyautogui.position()
      except Exception:
          print(json.dumps({"error": "accessibility_permission_required",
              "hint": "Abra Ajustes → Privacidade e Segurança → Acessibilidade, adicione Terminal e Python"}))
          sys.exit(1)

Mantenha interface JSON. Remova stub. PT-BR.
```

### C.5 — `workflow-recorder.py` (mais difícil, 1 dia)

```
Claude, port system/workflow-recorder.py de Windows pra macOS. O script
(588 linhas) grava eventos de mouse/teclado via SetWindowsHookEx
(low-level hook). É um "gravador de macros".

Equivalente Mac: Quartz CGEventTap. É bem mais cuidadoso porque exige
runloop e permissão de Acessibilidade.

  from Quartz import (
      CGEventTapCreate, CGEventTapEnable, CFRunLoopAddSource,
      CFRunLoopGetCurrent, CFMachPortCreateRunLoopSource,
      kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault,
      CGEventMaskBit, kCGEventKeyDown, kCGEventKeyUp,
      kCGEventLeftMouseDown, kCGEventRightMouseDown,
      CGEventGetIntegerValueField, kCGKeyboardEventKeycode,
      CGEventGetLocation,
  )
  from CoreFoundation import CFRunLoopRun, kCFRunLoopCommonModes

  def on_event(proxy, event_type, event, refcon):
      if event_type in (kCGEventKeyDown, kCGEventKeyUp):
          keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode)
          # mapear keycode pra char (CGKeyboardLayout)
          log_event({'type': 'key', 'code': keycode})
      elif event_type in (kCGEventLeftMouseDown, kCGEventRightMouseDown):
          loc = CGEventGetLocation(event)
          log_event({'type': 'click', 'x': loc.x, 'y': loc.y})
      return event

  event_mask = (CGEventMaskBit(kCGEventKeyDown) |
                CGEventMaskBit(kCGEventKeyUp) |
                CGEventMaskBit(kCGEventLeftMouseDown) |
                CGEventMaskBit(kCGEventRightMouseDown))
  tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap,
                         kCGEventTapOptionDefault, event_mask, on_event, None)
  if not tap:
      print(json.dumps({"error": "accessibility_permission_required"}))
      sys.exit(1)

  source = CFMachPortCreateRunLoopSource(None, tap, 0)
  CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes)
  CGEventTapEnable(tap, True)
  CFRunLoopRun()

PERMISSÃO: macOS pede Input Monitoring + Accessibility. Adicione
mensagem clara antes do CFRunLoopRun.

REPLAY: pyautogui pode tocar os eventos gravados.

Mantenha interface JSON do server.js. Remova stub. Teste manualmente:
grava 5 segundos, salva JSON, replay. PT-BR.
```

---

## 🧹 FASE D — Polimento e opcionais (1–3h)

**Objetivo:** features secundárias, builds, cosméticos.

```
Claude, últimos polimentos do port macOS do JARVIS. Aplique estes 4
patches:

PATCH D1 — LibreHardwareMonitor → system_profiler (server.js ~3280-3302)
LHM é Windows-only. No Mac não dá pra ler temperatura/clock de CPU sem
ferramenta externa. Substitua o bloco por fallback Mac que retorna o que
dá:

  if (IS_MAC) {
    // Mac não tem leitura de temp/clock CPU em tempo real sem driver kext.
    // Retorna dados estáticos via system_profiler + dinâmicos via top/vm_stat.
    return {
      cpu: { name: execSync('sysctl -n machdep.cpu.brand_string').toString().trim() },
      memory: {
        total_gb: Number(execSync('sysctl -n hw.memsize').toString()) / (1024**3),
        free_mb: /* parse vm_stat */ 0,
      },
      battery: parseBatteryPmset(execSync('pmset -g batt').toString()),
      temp_cpu: null,  // não disponível no Mac sem kext
      clock_cpu: null, // idem
      note: 'macOS: leitura limitada (sem LibreHardwareMonitor)',
    };
  }

Implemente parseBatteryPmset (regex em 'pmset -g batt' pega %, status).

PATCH D2 — Adapta system/browser-control.py pro Mac
O arquivo (539 linhas) tem paths Chrome Windows e tasklist. Substitua:

  CHROME_PATHS = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                  '/Applications/Chromium.app/Contents/MacOS/Chromium'] if sys.platform == 'darwin'
                  else [/* paths Windows existentes */]

  def is_chrome_running():
      if sys.platform == 'darwin':
          r = subprocess.run(['pgrep', '-x', 'Google Chrome'], capture_output=True, text=True)
          return bool(r.stdout.strip())
      else:
          r = subprocess.run(['tasklist', '/FI', 'IMAGENAME eq chrome.exe'], capture_output=True, text=True)
          return 'chrome.exe' in r.stdout.lower()

O argumento --remote-debugging-port funciona igual no Mac (Chrome aceita
flag cross-platform).

PATCH D3 — Adapta system/computer-action.py e system/youtube-play.py
computer-action.py linha 24:
  subprocess.run(['clip'], input=text.encode('utf-16-le'))
  →
  if sys.platform == 'darwin':
      subprocess.run(['pbcopy'], input=text.encode('utf-8'))
  else:
      subprocess.run(['clip'], input=text.encode('utf-16-le'))

youtube-play.py linhas 41, 46, 52:
  subprocess.run(['cmd', '/c', 'start', '', url], shell=True)
  →
  if sys.platform == 'darwin':
      subprocess.run(['open', url])
  else:
      subprocess.run(['cmd', '/c', 'start', '', url], shell=True)

PATCH D4 — pet/package.json: build target macOS
Adicione no bloco "build" do pet/package.json:

  "mac": {
    "target": "dmg",
    "category": "public.app-category.utilities",
    "icon": "icon.icns"
  }

E mude o script:
  "build": "electron-builder --win"  →  "build": "electron-builder"
  (sem --win, builda pra plataforma atual)

PATCH D5 — launcher/main.js: paths Mac no findNodeExe e getFullPath
Linhas ~16-22 (findNodeExe):
  const candidates = process.platform === 'darwin' ? [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    path.join(os.homedir(), '.nvm/versions/node/current/bin/node'),
  ] : [ /* Windows existentes */ ];

Linhas ~32-42 (getFullPath):
  const extras = process.platform === 'darwin' ? [
    '/opt/homebrew/bin', '/usr/local/bin',
    path.join(os.homedir(), '.local/bin'),
    path.join(os.homedir(), '.claude/bin'),
  ] : [ /* Windows existentes */ ];
  const sep = process.platform === 'win32' ? ';' : ':';
  return extras.join(sep) + sep + (process.env.PATH || '');

Linhas ~65-77 (findJarvisDir candidates): adicione paths Mac:
  path.join(HOME, 'Desktop', 'Instalador Jarvis'),
  path.join(HOME, 'Documents', 'Estudos', 'Jarvis'),

VALIDAÇÃO FINAL
1) node --check server.js launcher/main.js
2) cd pet && npx electron-builder --mac --dir  (dry-run, só monta sem
   gerar dmg — só pra checar config)
3) cd .. && python3 system/computer-action.py '{"text":"teste"}' e
   pbpaste deve mostrar "teste"

Me entrega resumo. PT-BR.
```

---

## 📋 Checklist consolidado

Quando terminar tudo, esses comandos devem passar:

```bash
cd jarvis-main

# Sintaxe
node --check server.js
node --check launcher/main.js
python3 -m py_compile system/*.py

# Server sobe
node server.js &
sleep 3
curl -s http://localhost:3000/api/health | jq

# HUD abre
open http://localhost:3000

# Comandos via API (texto)
curl -X POST http://localhost:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"message":"cria um arquivo teste-mac.txt com a hora atual"}'

ls "Documents and Projects/teste-mac.txt"  # deve existir

# Voz: testar manualmente no HUD do navegador (precisa do .env com sk-)

# Patches features básicas
# No HUD: "abre o chrome", "toca timer de 5 segundos", "sobe o volume"

# Cleanup
lsof -ti:3000 | xargs kill -9
```

---

## ⚠️ Permissões macOS que vão pipocar

| Quando aparece | O que pedir ao usuário |
|---|---|
| Primeira vez que `pyautogui` roda | Ajustes → Privacidade e Segurança → **Acessibilidade** → adicionar Terminal (ou iTerm) e Python |
| Primeira vez que abre `localhost:3000` no Chrome/Safari | Botão de microfone → "Permitir" |
| Workflow recorder | Ajustes → Privacidade e Segurança → **Monitoramento de Entrada** + **Acessibilidade** |
| Screenshot scripts | Ajustes → Privacidade e Segurança → **Gravação de Tela** |

Sem essas permissões os scripts retornam erro estruturado (já tratado nos
patches) — o JARVIS continua respondendo, só não faz a feature específica.

---

## 🎯 Estado esperado após cada fase

| Fase | Texto via HUD | Voz | Abrir apps | Clipboard intel | Macro recorder |
|---|---|---|---|---|---|
| A | ✅ | ✅ | ❌ (cmd não traduz) | ❌ (stubbed) | ❌ (stubbed) |
| B | ✅ | ✅ | ✅ | ❌ (stubbed) | ❌ (stubbed) |
| C.1 | ✅ | ✅ | ✅ | ✅ | depende sub-fase |
| C.5 | ✅ | ✅ | ✅ | ✅ | ✅ |
| D | ✅ + temperatura CPU básica + build .dmg | ✅ | ✅ | ✅ | ✅ |
