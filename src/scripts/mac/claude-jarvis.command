#!/usr/bin/env bash
# Abre o Claude Code CLI ja na raiz do projeto JARVIS.
# Equivalente ao claude-jarvis.bat.

IDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$IDIR" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.claude/bin:$PATH"
exec claude
