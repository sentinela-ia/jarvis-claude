#!/usr/bin/env bash
# JARVIS - Atualizador + AutoFix (macOS port do ATUALIZAR-JARVIS.bat)
# git pull + reinstala deps Node/Python + verifica Claude CLI + reativa vault.

set -u

# JARVIS_DIR = raiz do projeto (este .command fica em scripts/mac/)
JARVIS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

C_CYAN='\033[0;36m'
C_GREEN='\033[0;32m'
C_RED='\033[0;31m'
C_YELLOW='\033[1;33m'
C_RESET='\033[0m'

ok()   { printf "    ${C_GREEN}[OK]${C_RESET} %s\n" "$*"; }
fix()  { printf "    ${C_YELLOW}[X]${C_RESET}  %s\n" "$*"; }
fail() { printf "    ${C_RED}[ERRO]${C_RESET} %s\n" "$*"; }

# PATH completo
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.claude/bin:$HOME/.npm-global/bin:$PATH"

clear
printf "${C_CYAN}\n"
echo "  ====================================================================="
echo "         J A R V I S   -   A T U A L I Z A D O R"
echo "  ====================================================================="
echo "  Pasta: $JARVIS_DIR"
printf "${C_RESET}\n"

if [[ ! -f "$JARVIS_DIR/server.js" ]]; then
  printf "${C_RED}  [ERRO] JARVIS nao encontrado em $JARVIS_DIR${C_RESET}\n"
  echo "  Rode o INSTALAR-JARVIS-v8.command primeiro."
  read -r -p "Pressione ENTER para sair..." _
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  printf "${C_RED}  [ERRO] Git nao encontrado. Rode o instalador novamente.${C_RESET}\n"
  read -r -p "Pressione ENTER para sair..." _
  exit 1
fi

cd "$JARVIS_DIR" || exit 1
OLD_HASH="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
echo "  Versao atual: $OLD_HASH"
echo

# Fechar JARVIS se estiver rodando
echo "  Verificando se JARVIS esta rodando..."
PIDS=$(lsof -ti:3000 2>/dev/null)
if [[ -n "$PIDS" ]]; then
  echo "  [!] JARVIS rodando. Desligando..."
  echo "$PIDS" | xargs kill -9 2>/dev/null
  sleep 2
fi

# Backup do .env
if [[ -f "$JARVIS_DIR/.env" ]]; then
  cp "$JARVIS_DIR/.env" "$JARVIS_DIR/.env.backup"
  echo "  [OK] Backup do .env salvo"
fi

# git pull
echo
echo "  Baixando atualizacoes do GitHub..."
echo
git stash >/dev/null 2>&1 || true
if ! git pull --ff-only origin main 2>&1; then
  echo
  echo "  [!] Conflito detectado. Resetando para versao do servidor..."
  git reset --hard origin/main 2>/dev/null
fi

# Restaurar .env
if [[ -f "$JARVIS_DIR/.env.backup" ]]; then
  cp "$JARVIS_DIR/.env.backup" "$JARVIS_DIR/.env"
  rm "$JARVIS_DIR/.env.backup"
  echo "  [OK] .env restaurado"
fi

NEW_HASH="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

if [[ "$OLD_HASH" == "$NEW_HASH" ]]; then
  printf "${C_GREEN}\n"
  echo "  [OK] JARVIS ja esta na versao mais recente ($NEW_HASH)"
  echo "  Nenhuma atualizacao necessaria."
  printf "${C_RESET}\n"
else
  echo
  echo "  Nova versao: $NEW_HASH"
  echo "  Atualizando dependencias..."
  npm install --production --no-optional --no-audit 2>&1 | tail -5
  echo "  [OK] Dependencias atualizadas"

  # Pip packages (cross-platform — sem pywin32/wmi)
  PYCMD=""
  if command -v python3.12 >/dev/null 2>&1; then PYCMD="python3.12"; fi
  if [[ -z "$PYCMD" ]] && command -v python3 >/dev/null 2>&1; then PYCMD="python3"; fi
  if [[ -n "$PYCMD" ]]; then
    "$PYCMD" -m pip install --user pyautogui mss Pillow openpyxl psutil \
      pyobjc-core pyobjc-framework-Cocoa pyobjc-framework-Quartz \
      --disable-pip-version-check --no-warn-script-location -q --timeout 30 2>/dev/null || true
  fi

  echo
  echo "  ====================================================================="
  printf "${C_GREEN}"
  echo "  ATUALIZADO COM SUCESSO!"
  printf "${C_RESET}"
  echo "  ====================================================================="
  echo
  echo "  Mudancas recentes:"
  git log "$OLD_HASH..$NEW_HASH" --oneline --no-decorate 2>/dev/null
fi

# ============================================================
# AUTO-FIX
# ============================================================
echo
echo "  Verificando dependencias..."

FIXCOUNT=0

# Node
if command -v node >/dev/null 2>&1; then
  ok "Node.js $(node --version)"
else
  fix "Node.js — reinstalando..."
  brew install node 2>/dev/null
  FIXCOUNT=$((FIXCOUNT+1))
fi

# Python
PYCMD=""
if command -v python3.12 >/dev/null 2>&1; then PYCMD="python3.12"; fi
if [[ -z "$PYCMD" ]] && command -v python3 >/dev/null 2>&1; then PYCMD="python3"; fi
if [[ -n "$PYCMD" ]]; then
  ok "Python ($("$PYCMD" --version 2>&1))"
else
  fix "Python — reinstalando..."
  brew install python@3.12 2>/dev/null
  FIXCOUNT=$((FIXCOUNT+1))
fi

# Claude CLI
if command -v claude >/dev/null 2>&1; then
  ok "Claude CLI"
else
  fix "Claude CLI — reinstalando..."
  curl -fsSL https://claude.ai/install.sh | bash 2>/dev/null || \
    npm install -g @anthropic-ai/claude-code 2>/dev/null || true
  export PATH="$HOME/.local/bin:$HOME/.claude/bin:$PATH"
  FIXCOUNT=$((FIXCOUNT+1))
fi

# Claude Auth
if [[ -f "$HOME/.claude/credentials.json" || -f "$HOME/.claude/.credentials.json" ]]; then
  ok "Claude autenticado"
else
  fix "Claude nao autenticado — abrindo login..."
  osascript -e 'tell application "Terminal" to do script "claude auth login"' >/dev/null 2>&1 || true
  echo "    Pressione ENTER quando concluir..."
  read -r _
  FIXCOUNT=$((FIXCOUNT+1))
fi

# node_modules
if [[ -d "$JARVIS_DIR/node_modules/express" ]]; then
  ok "node_modules"
else
  fix "node_modules — reinstalando..."
  cd "$JARVIS_DIR"
  npm install --production --no-optional --no-audit 2>/dev/null
  FIXCOUNT=$((FIXCOUNT+1))
fi

# .env
if [[ -f "$JARVIS_DIR/.env" ]]; then
  ok ".env"
else
  fix ".env ausente — recriando..."
  cat > "$JARVIS_DIR/.env" <<EOF
OPENAI_API_KEY=COLE_SUA_CHAVE_AQUI
PORT=3000
OBSIDIAN_VAULT=$HOME/Documents/Felipe
EOF
  FIXCOUNT=$((FIXCOUNT+1))
fi

# Obsidian vault — le do .env se OBSIDIAN_VAULT estiver setado, senao default
VAULT_DIR="$HOME/Documents/Felipe"
if [[ -f "$JARVIS_DIR/.env" ]]; then
  VAL=$(grep -E '^OBSIDIAN_VAULT=' "$JARVIS_DIR/.env" | sed 's/^OBSIDIAN_VAULT=//')
  [[ -n "$VAL" ]] && VAULT_DIR="$VAL"
fi

if [[ -f "$VAULT_DIR/JARVIS-Personalidade.md" ]]; then
  ok "Vault Obsidian"
else
  fix "Vault Obsidian — recriando..."
  if [[ -d "$JARVIS_DIR/obsidian-template" ]]; then
    mkdir -p "$VAULT_DIR"
    cp -R "$JARVIS_DIR/obsidian-template/." "$VAULT_DIR/" 2>/dev/null || true
  fi
  FIXCOUNT=$((FIXCOUNT+1))
fi

echo
if [[ $FIXCOUNT -eq 0 ]]; then
  printf "${C_GREEN}  [OK] Todas as dependencias OK!${C_RESET}\n"
else
  printf "${C_YELLOW}  [!] $FIXCOUNT item(s) reparados.${C_RESET}\n"
fi

echo
echo "  ====================================================================="
echo
read -r -p "  Deseja iniciar o JARVIS agora? (s/N) " START
if [[ "$START" =~ ^[sSyY]$ ]]; then
  echo
  echo "  Iniciando JARVIS..."
  osascript -e "tell application \"Terminal\" to do script \"cd '$JARVIS_DIR' && node server.js\"" >/dev/null 2>&1
  sleep 6
  open "http://localhost:3000"
fi

echo
echo "  Pode fechar esta janela."
read -r -p "  Pressione ENTER..." _
exit 0
