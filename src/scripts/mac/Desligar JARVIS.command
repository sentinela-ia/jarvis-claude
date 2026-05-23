#!/usr/bin/env bash
# JARVIS - Desliga (macOS port do "Desligar JARVIS.bat")
# Mata qualquer processo ouvindo na porta 3000.

C_GREEN='\033[0;32m'
C_RED='\033[0;31m'
C_YELLOW='\033[1;33m'
C_RESET='\033[0m'

printf "${C_YELLOW}"
echo
echo "  ========================================="
echo "    J A R V I S   -   Desligando..."
echo "  ========================================="
echo
printf "${C_RESET}"

PIDS=$(lsof -ti:3000 2>/dev/null)

if [[ -z "$PIDS" ]]; then
  echo "  Nenhum processo JARVIS encontrado na porta 3000."
else
  for pid in $PIDS; do
    echo "  Encerrando processo PID: $pid"
    kill -9 "$pid" 2>/dev/null
  done
  sleep 1
fi

echo

# Verifica se a porta esta livre
if lsof -ti:3000 >/dev/null 2>&1; then
  printf "${C_RED}"
  echo "  [AVISO] Porta 3000 ainda em uso."
  echo "  Tente fechar a janela do servidor manualmente."
  printf "${C_RESET}\n"
else
  printf "${C_GREEN}"
  echo "  ========================================="
  echo "    JARVIS desligado. Porta 3000 livre."
  echo "  ========================================="
  printf "${C_RESET}\n"
fi

echo
read -r -p "Pressione ENTER para fechar..." _
