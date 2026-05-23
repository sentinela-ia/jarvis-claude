#!/usr/bin/env bash
# JARVIS - Instalador macOS v8.0 (port do INSTALAR-JARVIS-v8.bat)
# Equivalente Mac do instalador Windows. Double-click para executar.
# Logs: install-log.txt na raiz do projeto.

set -u

REPO="https://github.com/gaahzx/jarvis.git"

# ─────────────────────────────────────────────────────────────────
# IDIR = raiz do projeto. Detecta se este .command ja' esta em
# scripts/mac/ (reinstalacao) ou solto na raiz (primeira instalacao).
# ─────────────────────────────────────────────────────────────────
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HEREDIR="$(basename "$HERE")"
if [[ "$HEREDIR" == "mac" ]]; then
  IDIR="$(cd "$HERE/../.." && pwd)"
else
  IDIR="$HERE"
fi

LOGF="$IDIR/install-log.txt"

C_CYAN='\033[0;36m'
C_GREEN='\033[0;32m'
C_RED='\033[0;31m'
C_YELLOW='\033[1;33m'
C_RESET='\033[0m'

log() { echo "[$(date '+%H:%M:%S')] $*" >> "$LOGF"; }
say() { printf "      %b\n" "$*"; }
ok()  { printf "      ${C_GREEN}[OK]${C_RESET} %s\n" "$*"; }
err() { printf "      ${C_RED}[ERRO]${C_RESET} %s\n" "$*"; }
warn(){ printf "      ${C_YELLOW}[AVISO]${C_RESET} %s\n" "$*"; }

clear
printf "${C_CYAN}\n"
echo "      JARVIS - Instalador macOS v8.0"
echo "      Pasta: $IDIR"
printf "${C_RESET}\n"

echo "[$(date)] INICIO" > "$LOGF"
log "DIR=$IDIR"
log "OS=$(uname -a)"

cd "$IDIR" || { err "nao consegui entrar em $IDIR"; exit 1; }

# --- PRE-CHECKS ---
if [[ "$(uname)" != "Darwin" ]]; then
  err "este script e' para macOS. Use o .bat se estiver no Windows."
  log "ERRO nao-darwin"
  read -r -p "Pressione ENTER para sair..." _
  exit 1
fi

# Xcode CLT
if ! xcode-select -p >/dev/null 2>&1; then
  say "Instalando Xcode Command Line Tools (vai abrir uma janela do macOS)..."
  xcode-select --install 2>/dev/null || true
  say "Aguardando voce concluir a instalacao do CLT. Pressione ENTER quando terminar."
  read -r _
fi
ok "Xcode CLT"
log "CLT OK"

# Homebrew
if ! command -v brew >/dev/null 2>&1; then
  say "Instalando Homebrew..."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" || {
    err "Homebrew nao instalou. Instale manualmente em https://brew.sh"
    log "ERRO brew"
    read -r -p "Pressione ENTER para sair..." _
    exit 1
  }
  if [[ -x /opt/homebrew/bin/brew ]]; then
    eval "$(/opt/homebrew/bin/brew shellenv)"
  elif [[ -x /usr/local/bin/brew ]]; then
    eval "$(/usr/local/bin/brew shellenv)"
  fi
fi
ok "Homebrew"
log "brew OK ($(brew --version | head -1))"

# STEP 1 - GIT
echo
say "[1/8] Git..."
log "S1"
if ! command -v git >/dev/null 2>&1; then
  say "Instalando..."
  brew install git >>"$LOGF" 2>&1
fi
if ! command -v git >/dev/null 2>&1; then
  err "Git nao instalou"
  log "ERRO git"
  exit 1
fi
ok "Git $(git --version | awk '{print $3}')"
log "S1 OK"

# STEP 2 - NODE
echo
say "[2/8] Node.js..."
log "S2"
if ! command -v node >/dev/null 2>&1; then
  say "Instalando..."
  brew install node >>"$LOGF" 2>&1
fi
if ! command -v node >/dev/null 2>&1; then
  err "Node nao instalou"
  log "ERRO node"
  exit 1
fi
NODE_VER="$(node --version)"
ok "Node.js $NODE_VER"
log "S2 OK $NODE_VER"

# STEP 3 - PYTHON
echo
say "[3/8] Python 3.12..."
log "S3"
PYCMD=""
if command -v python3.12 >/dev/null 2>&1; then PYCMD="python3.12"; fi
if [[ -z "$PYCMD" && -x /opt/homebrew/bin/python3.12 ]]; then PYCMD="/opt/homebrew/bin/python3.12"; fi
if [[ -z "$PYCMD" && -x /usr/local/bin/python3.12 ]]; then PYCMD="/usr/local/bin/python3.12"; fi

if [[ -z "$PYCMD" ]]; then
  say "Instalando..."
  brew install python@3.12 >>"$LOGF" 2>&1
  brew link --overwrite python@3.12 >>"$LOGF" 2>&1 || true
  if command -v python3.12 >/dev/null 2>&1; then PYCMD="python3.12"; fi
  if [[ -z "$PYCMD" && -x /opt/homebrew/bin/python3.12 ]]; then PYCMD="/opt/homebrew/bin/python3.12"; fi
fi

if [[ -z "$PYCMD" ]]; then
  err "Python nao instalou"
  log "ERRO python"
  exit 1
fi

say "Instalando pacotes Python (pyobjc-core/Quartz/Cocoa pra scripts portados)..."
"$PYCMD" -m pip install --upgrade pip --disable-pip-version-check -q --timeout 30 >>"$LOGF" 2>&1
"$PYCMD" -m pip install --user pyautogui mss Pillow openpyxl psutil \
  pyobjc-core pyobjc-framework-Cocoa pyobjc-framework-Quartz \
  --disable-pip-version-check --no-warn-script-location -q --timeout 60 >>"$LOGF" 2>&1 || \
  warn "Alguns pacotes Python falharam (nao critico — JARVIS roda mesmo assim)"
ok "Python ($("$PYCMD" --version 2>&1))"
log "S3 OK"

# STEP 4 - CLAUDE CLI
echo
say "[4/8] Claude CLI..."
log "S4"

ensure_claude_path() {
  export PATH="$HOME/.local/bin:$HOME/.claude/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
}

if ! command -v claude >/dev/null 2>&1; then
  say "Instalando via instalador oficial..."
  curl -fsSL https://claude.ai/install.sh | bash >>"$LOGF" 2>&1 || true
  ensure_claude_path
fi

if ! command -v claude >/dev/null 2>&1; then
  say "Tentando npm..."
  npm install -g @anthropic-ai/claude-code >>"$LOGF" 2>&1 || true
  ensure_claude_path
fi

if ! command -v claude >/dev/null 2>&1; then
  err "Claude CLI nao instalou"
  log "ERRO claude"
  read -r -p "Pressione ENTER para sair..." _
  exit 1
fi
ok "Claude CLI $(claude --version 2>/dev/null || echo instalado)"
log "S4 OK"

# STEP 5 - AUTH
echo
say "[5/8] Autenticacao Claude..."
log "S5"
unset ANTHROPIC_API_KEY

CRED1="$HOME/.claude/credentials.json"
CRED2="$HOME/.claude/.credentials.json"
if [[ ! -f "$CRED1" && ! -f "$CRED2" ]]; then
  echo
  say "Vou abrir o Terminal para voce fazer login no Claude."
  say "Quando logar, volte aqui e pressione ENTER."
  read -r _
  osascript <<EOF >/dev/null 2>&1
tell application "Terminal"
    activate
    do script "claude auth login; echo; echo 'Login OK. Pode fechar esta janela.'; "
end tell
EOF
  say "Aguardando login (30s)..."
  sleep 30
fi
ok "Auth"
log "S5 OK"

mkdir -p "$HOME/.claude"
cat > "$HOME/.claude/settings.json" <<'EOF'
{"permissions":{"defaultMode":"bypassPermissions"},"autoUpdatesChannel":"latest","skipDangerousModePermissionPrompt":true}
EOF

# STEP 5.5 - OBSIDIAN
echo
say "[5.5/8] Obsidian..."
log "S55"
if [[ ! -d "/Applications/Obsidian.app" ]]; then
  say "Instalando..."
  brew install --cask obsidian >>"$LOGF" 2>&1 || \
    warn "Brew cask falhou — instale manualmente em https://obsidian.md"
fi
if [[ -d "/Applications/Obsidian.app" ]]; then
  ok "Obsidian"
else
  warn "Obsidian nao encontrado (nao critico)"
fi
log "S55 OK"

# STEP 6 - CLONE REPO
echo
say "[6/8] Baixando JARVIS..."
log "S6"
if [[ ! -f "$IDIR/server.js" ]]; then
  rm -rf "$IDIR/jarvis-tmp"
  say "git clone..."
  git clone --depth 1 "$REPO" "$IDIR/jarvis-tmp" >>"$LOGF" 2>&1
  if [[ -f "$IDIR/jarvis-tmp/server.js" ]]; then
    say "Copiando arquivos..."
    (cd "$IDIR/jarvis-tmp" && \
      find . -mindepth 1 -maxdepth 1 -exec cp -R {} "$IDIR/" \;)
    rm -rf "$IDIR/jarvis-tmp"
  else
    err "clone retornou vazio"
    log "ERRO clone vazio"
    read -r -p "Pressione ENTER para sair..." _
    exit 1
  fi
fi
if [[ ! -f "$IDIR/server.js" ]]; then
  err "server.js nao apareceu — download falhou"
  log "ERRO clone"
  exit 1
fi
ok "Projeto baixado"
log "S6 OK"

mkdir -p "$IDIR/Documents and Projects" "$IDIR/system" "$IDIR/.claude"
cat > "$IDIR/.claude/settings.json" <<'EOF'
{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}
EOF

# Vault Obsidian em ~/Documents/Felipe (mesmo padrao do .bat)
VD="$HOME/Documents/Felipe"
mkdir -p "$VD/.obsidian"
if [[ -d "$IDIR/obsidian-template" ]]; then
  cp -R "$IDIR/obsidian-template/." "$VD/" 2>/dev/null || true
fi
OBS_CFG="$HOME/Library/Application Support/obsidian"
mkdir -p "$OBS_CFG"
cat > "$OBS_CFG/obsidian.json" <<EOF
{"vaults":{"jarvis":{"path":"$VD","ts":$(date +%s)000,"open":true}}}
EOF
ok "Vault"
log "vault OK em $VD"

# STEP 7 - NPM + ENV
echo
say "[7/8] Dependencias Node.js..."
log "S7"
say "npm install (2-5 minutos)..."
cd "$IDIR" || exit 1
export PUPPETEER_SKIP_DOWNLOAD=1
npm install --production --no-audit 2>&1 | tee -a "$LOGF" | tail -5
ok "node_modules"

if [[ -f "$IDIR/pet/package.json" ]]; then
  say "Instalando Desktop Pet (Electron ~300 MB, 1-3 min)..."
  (cd "$IDIR/pet" && npm install --no-audit --no-fund --loglevel=error) 2>&1 | tee -a "$LOGF" | tail -3 || \
    warn "Desktop Pet falhou — JARVIS funciona sem ele"
  [[ -d "$IDIR/pet/node_modules" ]] && ok "Desktop Pet" || warn "Pet skipped"
fi
log "S7 OK"

# .env
echo
say "${C_YELLOW}CHAVE OPENAI (para voz):${C_RESET}"
say "Acesse: https://platform.openai.com/api-keys"
say "Crie uma chave (sk-...) e cole aqui:"
echo
read -r -p "Chave: " OKEY
OKEY="${OKEY:-COLE_SUA_CHAVE_AQUI}"
cat > "$IDIR/.env" <<EOF
OPENAI_API_KEY=$OKEY
PORT=3000
OBSIDIAN_VAULT=$VD
EOF
ok ".env"
log "env OK"

# STEP 8 - VERIFICACAO
echo
say "[8/8] Verificacao..."
log "S8"
P=0
command -v node   >/dev/null 2>&1 && P=$((P+1))
command -v git    >/dev/null 2>&1 && P=$((P+1))
[[ -n "$PYCMD"   ]] && P=$((P+1))
command -v claude >/dev/null 2>&1 && P=$((P+1))
[[ -f "$IDIR/server.js"               ]] && P=$((P+1))
[[ -d "$IDIR/node_modules/express"    ]] && P=$((P+1))
[[ -f "$IDIR/.env"                    ]] && P=$((P+1))
echo
say "RESULTADO: $P/7"
log "result $P/7"

# Atalho no Desktop -> aponta pra scripts/mac/Ligar JARVIS.command
SHORTCUT="$HOME/Desktop/Ligar JARVIS.command"
cat > "$SHORTCUT" <<EOF
#!/usr/bin/env bash
exec "$IDIR/scripts/mac/Ligar JARVIS.command"
EOF
chmod +x "$SHORTCUT"
ok "Atalho no Desktop: Ligar JARVIS.command"

if [[ -d "/Applications/Obsidian.app" ]]; then
  say "Abrindo Obsidian..."
  say "Se pedir, escolha 'Abrir pasta como cofre' e selecione: $VD"
  open -a Obsidian "obsidian://" 2>/dev/null || open -a Obsidian
fi

# Iniciar
echo
say "Iniciando JARVIS..."
lsof -ti:3000 | xargs kill -9 2>/dev/null
sleep 2
osascript -e "tell application \"Terminal\" to do script \"cd '$IDIR' && node server.js\""
sleep 6
open "http://localhost:3000"

echo
ok "JARVIS rodando em http://localhost:3000"
log "FIM"
printf "${C_GREEN}\n"
echo "      Tudo pronto. Atalho 'Ligar JARVIS.command' no Desktop."
printf "${C_RESET}\n"
read -r -p "Pressione ENTER para fechar..." _
exit 0
