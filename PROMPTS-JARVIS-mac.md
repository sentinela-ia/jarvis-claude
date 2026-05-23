# JARVIS · Prompts para Claude Code · versão macOS

Os prompts originais (Guia v8.0 / Roteiro v8.1) assumem Windows. Aqui estão
adaptados para macOS — usam `INSTALAR-JARVIS-mac.command` em vez do `.bat`,
paths `$HOME` em vez de `%USERPROFILE%`, `lsof`/`kill` em vez de `taskkill`,
e marcam patches que precisam de tradução Win→Mac.

Abra o Claude Code (Claude Desktop → ⌘+3) na pasta **Instalador Jarvis**.
Cole um dos prompts abaixo no chat.

---

## ① INSTALAÇÃO INICIAL (cole isto primeiro)

```
Claude, estou no macOS (Apple Silicon ou Intel — detecte com `uname -m`).
Leia o arquivo ROTEIRO-AULA-JARVIS-v8.1.pdf nesta pasta. Ele é um documento
executável escrito para Windows — siga as 7 fases dele na ordem, MAS faça
as seguintes adaptações para macOS sem me perguntar:

AMBIENTE
- Instalador: rode `bash ./INSTALAR-JARVIS-mac.command` (NÃO o .bat).
  Acompanhe o install-log.txt igual ao roteiro original.
- Pré-checks da Fase 01: troque `where winget` por `command -v brew`;
  `ping -n 1` por `ping -c 1`; `net session` (admin) não se aplica.
- Espaço em disco: `df -h .` em vez de cmd Windows.

VALIDAÇÃO (Fase 03)
- Python: use `python3.12 --version` (caminho típico
  /opt/homebrew/bin/python3.12 em Apple Silicon, /usr/local/bin/python3.12
  em Intel) em vez de C:\Program Files\Python312\python.exe.
- node_modules: `ls node_modules/express` em vez de `dir`.
- .env contém OPENAI_API_KEY=sk- (idêntico).
- PATH do Claude CLI: `export PATH="$HOME/.local/bin:$HOME/.claude/bin:$PATH"`
  em vez do PATH Windows.

PATCHES (Fase 04) — aplique TODOS os 14, com estas traduções Win→Mac:
- Patch 5 (findClaudeCliJs): troque os 3 paths Windows pelos paths Mac:
    $HOME/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js
    $HOME/.local/lib/node_modules/@anthropic-ai/claude-code/cli.js
    /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js
    /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js
  Em spawnColdProc, mantenha `shell: false` quando CLAUDE_CLI_JS existir
  (process.execPath funciona igual no Mac). No fallback, `shell: true`
  funciona porque o shell padrão do Node no macOS é /bin/sh.
- Patches 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14: idênticos —
  são edits de JS, não dependem de OS.
- Se encontrar `taskkill`, `cmd.exe`, `start ""`, `netstat -ano`, `findstr`,
  ou paths C:\ no server.js / pet/, corrija ANTES de subir:
    taskkill /F /PID X   → kill -9 X
    netstat -ano | findstr → lsof -ti:3000
    start "" cmd /k       → osascript -e 'tell app "Terminal" to do script ...'
    start "" "URL"        → open "URL"
    %USERPROFILE%         → $HOME ou process.env.HOME
    process.platform === 'win32' guards: faça branch Mac com syscall equivalente

ATIVAÇÃO (Fase 05)
- Matar porta 3000:  lsof -ti:3000 | xargs kill -9
- Subir server:      osascript -e 'tell application "Terminal" to do script "cd \"'$PWD'\" && node server.js"'
- Abrir browser:     open "http://localhost:3000"
- Health check:      curl -s http://localhost:3000/api/health

PROVA DE VIDA (Fase 06)
- Teste 1 (hora): `date "+%H:%M"` em vez de `time /t`.
- Teste 2 (arquivo): caminho `./Documents and Projects/JARVIS-ATIVO.txt`
  (idêntico — a pasta é relativa).
- Testes 3 e 4: idênticos ao roteiro.

VOZ (OpenAI Realtime)
- Confira que a chave sk- está no .env e que o microfone foi liberado no
  Chrome/Safari para localhost:3000.
- Se ao testar voz aparecer "permission denied" para mic, instrua o
  usuário: System Settings → Privacy & Security → Microphone → ativar
  para o browser.
- Se pyautogui falhar: System Settings → Privacy & Security →
  Accessibility → adicionar Terminal (ou iTerm) e Node.

OBSIDIAN
- Vault em ~/Documents/Felipe (path absoluto: $HOME/Documents/Felipe).
- Config do app: ~/Library/Application Support/obsidian/obsidian.json
  (não %APPDATA%\obsidian).

ATALHO NO DESKTOP
- Em vez de .lnk com VBScript, o instalador já criou
  ~/Desktop/Ligar JARVIS.command (executável). Confirme que existe e
  está com chmod +x.

Fale em português BR, tom de amigo técnico, zero hesitação, zero "posso
fazer?". Use as ferramentas Bash/Edit/Write/Read direto. Quando terminar,
entregue o sumário da Fase 07 literal, trocando "Ligar JARVIS no Desktop"
por "Ligar JARVIS.command no Desktop" e "Documentos\Felipe" por
"~/Documents/Felipe". Comece agora.
```

---

## ② SE TRAVOU NO MEIO (contingência)

```
Pausa. Algo travou no macOS. Lê o install-log.txt nesta pasta, identifica
qual fase do INSTALAR-JARVIS-mac.command falhou (S1-S8 ou patch N/14),
conserta o problema específico (use brew/npm/curl conforme o caso), e
retoma de onde parou — entregando o sumário da Fase 07 quando terminar.
Sem perguntar, só faz. PT-BR, zero hesitação.

Lembretes Mac:
- brew em vez de winget
- lsof -ti:3000 | xargs kill -9 em vez de taskkill
- $HOME em vez de %USERPROFILE%
- /opt/homebrew/bin (Apple Silicon) ou /usr/local/bin (Intel)
```

---

## ③ DIAGNÓSTICO COMPLETO (pós-instalação)

```
Claude, faça um diagnóstico completo do meu JARVIS no macOS. Identifique:
- Sistema: `sw_vers`, `uname -m` (arm64 = Apple Silicon, x86_64 = Intel),
  CPU/RAM via `sysctl -n hw.ncpu hw.memsize`, disco via `df -h .`.
- Versões: `node -v`, `git --version`, `python3.12 --version`,
  `claude --version`.
- Arquivos críticos: server.js, node_modules/express, .env com sk-,
  pet/node_modules/electron, ~/Documents/Felipe (vault Obsidian),
  ~/Desktop/Ligar\ JARVIS.command.
- Server: suba com `node server.js` se não estiver de pé. Cheque
  `curl -s http://localhost:3000/api/health`.
- Teste end-to-end real: POST /api/chat criando um arquivo, GET
  /api/files listando, validar sessão Realtime em /api/realtime/session.
- Permissões macOS: confirme se Terminal/Node têm Acessibilidade
  (para pyautogui) e se o browser tem permissão de Microfone para
  localhost:3000.

Para cada problema detectado, conserte AGORA — sem perguntar:
- node_modules vazio → npm install --production --no-audit
- Claude CLI ausente → curl -fsSL https://claude.ai/install.sh | bash
- .env sem chave → peça a chave ao usuário e escreva
- Porta 3000 ocupada → lsof -ti:3000 | xargs kill -9
- Permissão de mic ausente → instrua o usuário (não dá pra programar)

Entregue relatório com status de cada componente, correções aplicadas,
verdict final (VERDE/AMARELO/VERMELHO) e próximo passo. PT-BR, tom de
amigo técnico, zero hesitação. Comece.
```

---

## ④ REINSTALAR DO ZERO

```
No macOS: mata qualquer JARVIS rodando (lsof -ti:3000 | xargs kill -9),
apaga node_modules, pet/node_modules, .env, e roda
`bash ./INSTALAR-JARVIS-mac.command` de novo do zero. Depois aplica os
14 patches da Fase 04 do ROTEIRO-AULA-JARVIS-v8.1.pdf (com as adaptações
Win→Mac descritas no PROMPTS-JARVIS-mac.md). Me entrega o sumário final
quando terminar.
```

---

## Notas de uso

- **Primeira execução do .command**: macOS Gatekeeper vai bloquear. Botão
  direito no arquivo → "Abrir" → "Abrir mesmo assim". Só na primeira vez.
- **Apple Silicon vs Intel**: brew instala em `/opt/homebrew` no Apple
  Silicon e `/usr/local` no Intel. O instalador detecta automático.
- **Mic + Acessibilidade**: o macOS pede permissão na primeira vez que o
  app tenta usar. Se você negar, vai precisar abrir Ajustes manualmente.
- **Custo da voz**: ~US$ 5–10/mês de OpenAI Realtime em uso normal. Sem
  billing ativo a chave `sk-` retorna 401.
