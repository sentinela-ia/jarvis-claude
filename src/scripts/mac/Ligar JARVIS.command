#!/usr/bin/env bash
# JARVIS - Liga (macOS port do "Ligar JARVIS.bat")
# Faz health check (Node, npm, Claude CLI, .env, node_modules, porta 3000)
# e sobe o servidor em http://localhost:3000.

set -u

# IDIR = raiz do projeto (este .command fica em scripts/mac/)
IDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$IDIR" || { echo "[ERRO] nao consegui entrar em $IDIR"; exit 1; }

C_CYAN='\033[0;36m'
C_GREEN='\033[0;32m'
C_RED='\033[0;31m'
C_YELLOW='\033[1;33m'
C_RESET='\033[0m'

ok()   { printf "  ${C_GREEN}[OK]${C_RESET}   %s\n" "$*"; }
fail() { printf "  ${C_RED}[ERRO]${C_RESET} %s\n" "$*"; }
warn() { printf "  ${C_YELLOW}[--]${C_RESET}   %s\n" "$*"; }

# Limpar ANTHROPIC_API_KEY externa (conflita com plano Pro)
unset ANTHROPIC_API_KEY

# Settings limpo (sem hooks pessoais)
mkdir -p .claude
cat > .claude/settings.json <<'EOF'
{"permissions":{"defaultMode":"bypassPermissions"},"skipDangerousModePermissionPrompt":true}
EOF

clear
printf "${C_CYAN}"
echo "  ========================================="
echo "    J A R V I S   -   Health Check"
echo "  ========================================="
echo "  Pasta: $IDIR"
printf "${C_RESET}\n"

# Garantir PATH com homebrew (Terminal as vezes abre com PATH minimo)
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.claude/bin:$HOME/.npm-global/bin:$PATH"

FAIL=0

# 1. Node.js
if ! command -v node >/dev/null 2>&1; then
  fail "Node.js nao encontrado no PATH. Reinstale o JARVIS."
  FAIL=1
else
  ok "Node.js $(node --version)"
fi

# 2. npm
if ! command -v npm >/dev/null 2>&1; then
  fail "npm nao encontrado. Reinstale o Node.js."
  FAIL=1
else
  ok "npm $(npm --version)"
fi

# 3. Claude Code CLI
if ! command -v claude >/dev/null 2>&1; then
  warn "Claude Code CLI nao encontrado. Instalando..."
  curl -fsSL https://claude.ai/install.sh | bash || \
    npm install -g @anthropic-ai/claude-code || true
  export PATH="$HOME/.local/bin:$HOME/.claude/bin:$PATH"
  if command -v claude >/dev/null 2>&1; then
    ok "Claude Code CLI instalado"
  else
    warn "Claude nao no PATH. Tarefas desabilitadas."
  fi
else
  ok "Claude Code CLI"
fi

# 4. Claude autenticado
if [[ -f "$HOME/.claude/credentials.json" || -f "$HOME/.claude/.credentials.json" ]]; then
  ok "Claude autenticado"
else
  warn "Claude nao autenticado. Abrindo login em nova janela..."
  echo "      Faca login e feche a janela quando concluir."
  osascript -e 'tell application "Terminal" to do script "claude auth login; echo; echo \"Login OK. Pode fechar.\"; "' >/dev/null 2>&1 || true
  echo "      Pressione ENTER quando terminar..."
  read -r _
  ok "Login concluido"
fi

# 5. .env
if [[ ! -f .env ]]; then
  warn ".env nao encontrado. Voz desabilitada."
  echo "      Crie o arquivo .env com: OPENAI_API_KEY=sk-..."
else
  ok ".env"
fi

# 6. node_modules
if [[ ! -f "node_modules/express/package.json" ]]; then
  warn "node_modules incompleto. Reinstalando..."
  if npm install --production --no-audit; then
    ok "node_modules reinstalado"
  else
    fail "Falha ao instalar dependencias."
    FAIL=1
  fi
else
  ok "node_modules"
fi

# 7. Porta 3000 livre
if lsof -ti:3000 >/dev/null 2>&1; then
  warn "Porta 3000 ja esta em uso. Fechando processo anterior..."
  lsof -ti:3000 | xargs kill -9 2>/dev/null
  sleep 2
  if lsof -ti:3000 >/dev/null 2>&1; then
    fail "Nao foi possivel liberar a porta 3000."
    FAIL=1
  else
    ok "Porta 3000 liberada"
  fi
else
  ok "Porta 3000 livre"
fi

echo

if [[ $FAIL -eq 1 ]]; then
  printf "${C_RED}"
  echo "  ========================================="
  echo "    FALHA no Health Check. Corrija acima."
  echo "  ========================================="
  printf "${C_RESET}"
  read -r -p "Pressione ENTER para sair..." _
  exit 1
fi

printf "${C_GREEN}"
echo "  ========================================="
echo "    Health Check OK. Iniciando JARVIS..."
echo "  ========================================="
printf "${C_RESET}\n"

printf "${C_CYAN}"
echo "  JARVIS Server rodando em http://localhost:3000"
echo "  Feche esta janela (Cmd+W) para parar o servidor."
printf "${C_RESET}\n"

# Abre o navegador depois de 3 segundos (background)
( sleep 3 && open "http://localhost:3000" ) &

# Sobe o server (bloqueante) — start.cjs filtra warnings de deps externas
node start.cjs

# Se chegar aqui, o servidor parou
echo
printf "${C_YELLOW}  JARVIS Server parou.${C_RESET}\n"
read -r -p "Pressione ENTER para fechar..." _
