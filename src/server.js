import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import os from 'os';
import { spawn, execSync, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import OpenAI, { toFile } from 'openai';
import puppeteer from 'puppeteer';
import http from 'http';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Global error handlers — prevent server crashes
process.on('uncaughtException', (err) => {
  console.error('[JARVIS] UNCAUGHT EXCEPTION:', err.message);
  console.error(err.stack);
});
process.on('unhandledRejection', (reason) => {
  console.error('[JARVIS] UNHANDLED REJECTION:', reason);
});

// Filtrar warnings que vêm de dependências (não podemos corrigir no fonte) —
// mostra apenas warnings DO NOSSO CÓDIGO.
process.on('warning', (w) => {
  // DEP0040 (punycode): vem de whatwg-url usado pela OpenAI SDK / undici.
  //   Será removido quando upgradearmos para uma versão que use a impl nativa.
  if (w.code === 'DEP0040') return;
  // Mostra os outros normalmente
  console.warn(`(node:${process.pid}) [${w.code || 'WARN'}] ${w.name}: ${w.message}`);
});

const app = express();
const PORT = process.env.PORT || 3000;
const JARVIS_DIR = __dirname;
const PROJECTS_DIR = path.join(JARVIS_DIR, 'Documents and Projects');
const SYSTEM_DIR = path.join(JARVIS_DIR, 'system');

// Multi-user: namespace para memory/history/embeddings.
// Default "default" → arquivos padrão (compat com versões anteriores).
// Defina JARVIS_USER=felipe (ou qualquer slug) para rodar instâncias paralelas.
const JARVIS_USER = (process.env.JARVIS_USER || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '');
const USER_SUFFIX = JARVIS_USER === 'default' ? '' : `.${JARVIS_USER}`;
const MEMORY_FILE = path.join(SYSTEM_DIR, `JARVIS-MEMORY${USER_SUFFIX}.md`);
const HISTORY_FILE = path.join(SYSTEM_DIR, `JARVIS-HISTORY${USER_SUFFIX}.json`);
const EMBEDDINGS_FILE = path.join(SYSTEM_DIR, `memory-embeddings${USER_SUFFIX}.json`);
console.log(`[JARVIS] User namespace: ${JARVIS_USER}${USER_SUFFIX ? ` (files: ${path.basename(MEMORY_FILE)}, ${path.basename(HISTORY_FILE)})` : ' (default files)'}`);
const MAX_HISTORY = 20;
const MAX_EMBEDDINGS = 2000;

// Auto-sync: gera notas no vault Obsidian após deliveries significativas.
// Default ON. Pode desativar via .env: OBSIDIAN_AUTOSYNC=false
const OBSIDIAN_AUTOSYNC_ENABLED = (process.env.OBSIDIAN_AUTOSYNC || 'true').toLowerCase() !== 'false';
// Memory Gates: usa GPT-mini para auditar se uma memória vale a pena persistir.
// Default ON quando OpenAI configurado. Desativar com MEMORY_GATES=false
const MEMORY_GATES_ENABLED = (process.env.MEMORY_GATES || 'true').toLowerCase() !== 'false';

const openai = process.env.OPENAI_API_KEY
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : null;

// ========== RATE LIMITER — Prevent 429 errors ==========
const _rateLimiter = { lastCall: 0, minInterval: 500 }; // min 500ms between OpenAI calls

async function rateLimitedOpenAI(fn) {
  const now = Date.now();
  const wait = Math.max(0, _rateLimiter.minInterval - (now - _rateLimiter.lastCall));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  _rateLimiter.lastCall = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if ((err?.status === 429 || err?.message?.includes('429')) && attempt < 2) {
        const delay = (attempt + 1) * 3000;
        console.warn(`[JARVIS] Rate limited (429). Retry ${attempt+1}/2 in ${delay/1000}s...`);
        await new Promise(r => setTimeout(r, delay));
        _rateLimiter.lastCall = Date.now();
        continue;
      }
      throw err;
    }
  }
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const pendingSpawns = new Map();
const attachments = new Map();

// ── Context tracking: last actions for follow-up commands ──
let _lastAction = { task: '', result: '', time: 0, files: [] };

// ========== CLAUDE CLI HEALTH CHECK ==========
// Non-blocking: checks CLI exists synchronously (fast), defers auth check.
let claudeCliAvailable = false;
let claudeCliChecking = true;
let claudeCliError = '';

// Procura o binario do Claude CLI com QUINTUPLO CHECK:
// 0. Via .env (CLAUDE_CLI_PATH) — salvo pelo instalador
// 1. Via PATH (rapido)
// 2. Via 'where claude' / 'which claude' (descobre caminho real)
// 3. Via caminhos conhecidos hardcoded (npm + native installer + Program Files)
// 4. Busca recursiva em AppData\Local\Programs (fallback final)
function findClaudeCli() {
  // Estrategia 0: caminho salvo no .env pelo instalador
  if (process.env.CLAUDE_CLI_PATH && fs.existsSync(process.env.CLAUDE_CLI_PATH)) {
    try {
      execSync(`"${process.env.CLAUDE_CLI_PATH}" --version`, { stdio: 'pipe', timeout: 5000, shell: true });
      console.log(`[JARVIS] Claude CLI encontrado via .env: ${process.env.CLAUDE_CLI_PATH}`);
      return process.env.CLAUDE_CLI_PATH;
    } catch {}
  }

  // Estrategia 1: PATH direto
  try {
    execSync('claude --version', { stdio: 'pipe', timeout: 5000, shell: true });
    console.log('[JARVIS] Claude CLI encontrado via PATH');
    return 'claude';
  } catch {}

  // Estrategia 2: where/which (descobre caminho real mesmo se o Electron tiver PATH reduzido)
  try {
    const cmd = process.platform === 'win32' ? 'where claude' : 'which claude';
    const result = execSync(cmd, { encoding: 'utf-8', timeout: 5000, shell: true });
    const paths = result.split('\n').map(p => p.trim()).filter(Boolean);
    for (const p of paths) {
      if (fs.existsSync(p)) {
        try {
          execSync(`"${p}" --version`, { stdio: 'pipe', timeout: 5000, shell: true });
          console.log(`[JARVIS] Claude CLI encontrado via where: ${p}`);
          return p;
        } catch {}
      }
    }
  } catch {}

  // Estrategia 3: caminhos conhecidos
  const HOME = os.homedir();
  const IS_DARWIN = process.platform === 'darwin';
  const IS_WIN_OS = process.platform === 'win32';
  const candidates = IS_DARWIN ? [
    // macOS — Native installer + Homebrew + npm global + app bundle
    path.join(HOME, '.local', 'bin', 'claude'),
    path.join(HOME, '.claude', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(HOME, 'Library', 'Application Support', 'Claude Code', 'claude'),
    path.join(HOME, '.npm-global', 'bin', 'claude'),
    '/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
  ] : IS_WIN_OS ? [
    // Native installer (novo — Claude Code v2.1+)
    path.join(HOME, '.local', 'bin', 'claude.exe'),
    path.join(HOME, '.local', 'bin', 'claude.cmd'),
    path.join(HOME, '.local', 'bin', 'claude'),
    path.join(HOME, 'AppData', 'Local', 'Programs', 'claude-code', 'claude.exe'),
    path.join(HOME, 'AppData', 'Local', 'Programs', 'Claude', 'claude.exe'),
    path.join(HOME, 'AppData', 'Local', 'Anthropic', 'Claude Code', 'claude.exe'),
    path.join(HOME, 'AppData', 'Local', 'claude-code', 'claude.exe'),
    path.join(HOME, 'AppData', 'Local', 'anthropic', 'claude-code', 'claude.exe'),
    // npm global bin (antigo)
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'claude.cmd'),
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'claude.exe'),
    // Program Files
    'C:\\Program Files\\Claude Code\\claude.exe',
    'C:\\Program Files\\Claude\\claude.exe',
    'C:\\Program Files\\Anthropic\\Claude Code\\claude.exe',
    'C:\\Program Files\\nodejs\\claude.cmd',
  ] : [
    // Linux
    path.join(HOME, '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/usr/bin/claude',
  ];

  for (const cmd of candidates) {
    if (fs.existsSync(cmd)) {
      try {
        execSync(`"${cmd}" --version`, { stdio: 'pipe', timeout: 5000, shell: true });
        console.log(`[JARVIS] Claude CLI encontrado via candidato: ${cmd}`);
        return cmd;
      } catch {}
    }
  }

  // Estrategia 4: busca recursiva em AppData\Local\Programs (so Windows)
  if (IS_WIN_OS) try {
    const programsDir = path.join(HOME, 'AppData', 'Local', 'Programs');
    if (fs.existsSync(programsDir)) {
      const dirs = fs.readdirSync(programsDir);
      for (const d of dirs) {
        if (d.toLowerCase().includes('claude') || d.toLowerCase().includes('anthropic')) {
          const subDir = path.join(programsDir, d);
          try {
            const files = fs.readdirSync(subDir);
            for (const f of files) {
              if (f.toLowerCase().startsWith('claude') && (f.endsWith('.exe') || f.endsWith('.cmd'))) {
                const exePath = path.join(subDir, f);
                try {
                  execSync(`"${exePath}" --version`, { stdio: 'pipe', timeout: 5000, shell: true });
                  console.log(`[JARVIS] Claude CLI encontrado via busca: ${exePath}`);
                  return exePath;
                } catch {}
              }
            }
          } catch {}
        }
      }
    }
  } catch {}

  return null;
}

let CLAUDE_CMD = 'claude'; // Atualizado em checkClaudeCliSync()

// ────────────────────────────────────────────────────────────────────
// Cross-platform helpers (Win <-> Mac <-> Linux)
// ────────────────────────────────────────────────────────────────────
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

// Mapeamento de apps Windows -> macOS (nome do bundle .app)
const WIN_APP_TO_MAC = {
  'excel': 'Microsoft Excel', 'winword': 'Microsoft Word', 'powerpnt': 'Microsoft PowerPoint',
  'notepad': 'TextEdit', 'calc': 'Calculator', 'explorer': 'Finder',
  'mspaint': 'Preview', 'cmd': 'Terminal', 'powershell': 'Terminal',
  'code': 'Visual Studio Code', 'obs64': 'OBS', 'telegram': 'Telegram',
  'discord': 'Discord', 'spotify': 'Spotify', 'brave': 'Brave Browser',
  'chrome': 'Google Chrome', 'firefox': 'Firefox', 'edge': 'Microsoft Edge',
};

// Cache do browser default no Mac (descobre 1x e reusa).
let _macDefaultBrowser = null;
function getMacDefaultBrowser() {
  if (_macDefaultBrowser !== null) return _macDefaultBrowser;
  if (!IS_MAC) { _macDefaultBrowser = ''; return ''; }
  try {
    const out = execSync(
      `defaults read com.apple.LaunchServices/com.apple.launchservices.secure LSHandlers 2>/dev/null | awk '/LSHandlerURLScheme = https/{found=1} found && /LSHandlerRoleAll/{print $3; exit}'`,
      { encoding: 'utf8', timeout: 1000 }
    ).trim().replace(/[";]/g, '');
    const map = {
      'com.google.chrome': 'Google Chrome',
      'com.brave.browser': 'Brave Browser',
      'com.microsoft.edgemac': 'Microsoft Edge',
      'org.mozilla.firefox': 'Firefox',
      'company.thebrowser.browser': 'Arc',
      'com.apple.safari': 'Safari',
    };
    _macDefaultBrowser = map[out] || '';
  } catch { _macDefaultBrowser = ''; }
  return _macDefaultBrowser;
}

// Retorna a string de comando shell para abrir URL/path/file.
// No Mac: `open -a "<Browser>" URL` traz o browser para frente (foreground).
// `open URL` sozinho abre em background — usuário pode não notar.
function shellOpen(target) {
  if (IS_MAC) {
    // URLs/web → forçar browser pra frente
    const isUrl = /^https?:\/\//i.test(target);
    if (isUrl) {
      const browser = getMacDefaultBrowser();
      if (browser) return `open -a ${JSON.stringify(browser)} ${JSON.stringify(target)}`;
    }
    return `open ${JSON.stringify(target)}`;
  }
  if (IS_WIN) return `start "" "${target}"`;
  return `xdg-open ${JSON.stringify(target)}`;
}

// ─── Mac app scanner ──────────────────────────────────────────────────
// Indexa todos os apps instalados em /Applications, ~/Applications, e
// /System/Applications. Permite "abre Windsurf" funcionar sem mapping manual.
let _macAppIndex = null;
function getMacAppIndex() {
  if (_macAppIndex !== null) return _macAppIndex;
  if (!IS_MAC) { _macAppIndex = []; return _macAppIndex; }
  const dirs = [
    '/Applications',
    path.join(os.homedir(), 'Applications'),
    '/System/Applications',
    '/System/Applications/Utilities',
  ];
  const apps = [];
  for (const d of dirs) {
    try {
      if (!fs.existsSync(d)) continue;
      for (const entry of fs.readdirSync(d)) {
        if (!entry.endsWith('.app')) continue;
        const name = entry.replace(/\.app$/, '');
        apps.push({
          name,
          lower: name.toLowerCase(),
          path: path.join(d, entry),
        });
        // Recursão 1 nível pra subpastas (ex: /Applications/Utilities/)
        const sub = path.join(d, entry);
        try {
          const stat = fs.statSync(sub);
          if (!stat.isDirectory()) continue;
        } catch {}
      }
      // Olha 1 nível de subpastas (ex: Utilities, Adobe)
      for (const entry of fs.readdirSync(d)) {
        const full = path.join(d, entry);
        try {
          if (entry.endsWith('.app')) continue;
          if (!fs.statSync(full).isDirectory()) continue;
          for (const sub of fs.readdirSync(full)) {
            if (!sub.endsWith('.app')) continue;
            const name = sub.replace(/\.app$/, '');
            apps.push({ name, lower: name.toLowerCase(), path: path.join(full, sub) });
          }
        } catch {}
      }
    } catch {}
  }
  _macAppIndex = apps;
  console.log(`[JARVIS] Mac app index: ${apps.length} apps detectados`);
  return apps;
}

// Encontra app instalado por nome (case-insensitive, partial match).
// Retorna o nome canônico (ex: "Windsurf", "Visual Studio Code") ou null.
function findMacApp(query) {
  if (!IS_MAC || !query) return null;
  const apps = getMacAppIndex();
  const q = query.toLowerCase().trim().replace(/\.app$/i, '');
  // 1. Match exato pelo nome lowercase
  let m = apps.find(a => a.lower === q);
  if (m) return m.name;
  // 2. Match exato após normalizar separadores ("vs code" → "visual studio code")
  const qNorm = q.replace(/\s+/g, ' ');
  m = apps.find(a => a.lower.replace(/\s+/g, ' ') === qNorm);
  if (m) return m.name;
  // 3. Prefix match (mais natural pra usuário)
  m = apps.find(a => a.lower.startsWith(q));
  if (m) return m.name;
  // 4. Substring match (ex: "windsurf" → "Windsurf", "code" → "Visual Studio Code")
  m = apps.find(a => a.lower.includes(q));
  if (m) return m.name;
  return null;
}

// Retorna a string de comando shell para abrir um APP por NOME.
// winAppName ex: 'excel', 'notepad', 'obs64', 'windsurf' (sem path, sem extensao)
function shellOpenApp(winAppName) {
  if (IS_MAC) {
    // 1. Tabela Win→Mac (mantém apps Microsoft Office traduzidos)
    let macApp = WIN_APP_TO_MAC[winAppName.toLowerCase()];
    // 2. Scanner de apps instalados (Windsurf, Cursor, Notion, etc)
    if (!macApp) macApp = findMacApp(winAppName);
    // 3. Fallback: usa o nome cru (deixa o `open -a` resolver pelo LaunchServices)
    if (!macApp) macApp = winAppName;
    return `open -a ${JSON.stringify(macApp)}`;
  }
  if (IS_WIN) return `start "" "${winAppName}"`;
  return `xdg-open ${JSON.stringify(winAppName)}`;
}

// Traduz comandos Windows 'start ...' em equivalente Mac/Linux.
// No Windows, retorna o comando original.
function translateWinAppCmd(winCmd) {
  if (!IS_MAC && !IS_LINUX) return winCmd;
  // Protocol handler: 'start obsidian:', 'start discord:', 'start ms-settings:'
  let m = winCmd.match(/^start\s+([a-z][a-z-]*):/i);
  if (m) {
    const proto = m[1].toLowerCase();
    if (proto === 'ms-settings') return IS_MAC ? 'open "x-apple.systempreferences:"' : 'xdg-open settings://';
    return shellOpenApp(proto);
  }
  // start "" "FULL_PATH" -> extrair nome
  m = winCmd.match(/start\s+""\s+"([^"]+)"/);
  if (m) {
    const fullPath = m[1];
    const exeName = fullPath.split(/[\\/]/).pop().replace(/\.exe$/i, '');
    return shellOpenApp(exeName);
  }
  // start "" "URL" sem aspas adicionais nao chega aqui (ja foi shellOpen)
  // start APPNAME (excel, notepad, calc...)
  m = winCmd.match(/^start\s+(\S+)$/i);
  if (m) return shellOpenApp(m[1]);
  return winCmd;
}

// Localiza o Python instalado (evita o alias do Windows Store no Win)
function findPythonExe() {
  const IS_DARWIN = process.platform === 'darwin';
  const IS_WIN_OS = process.platform === 'win32';
  const candidates = IS_DARWIN ? [
    '/opt/homebrew/bin/python3.12',
    '/opt/homebrew/bin/python3.11',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3.12',
    '/usr/local/bin/python3.11',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
  ] : IS_WIN_OS ? [
    'C:\\Program Files\\Python311\\python.exe',
    'C:\\Program Files\\Python312\\python.exe',
    'C:\\Program Files\\Python310\\python.exe',
    'C:\\Program Files (x86)\\Python311\\python.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python310', 'python.exe'),
  ] : [
    '/usr/bin/python3',
    '/usr/local/bin/python3',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  // Fallback: which/where (Mac/Linux usa which python3; Windows where python)
  try {
    const detectCmd = IS_WIN_OS ? 'where python' : 'which python3';
    const result = execSync(detectCmd, { encoding: 'utf-8', timeout: 5000, shell: true });
    const paths = result.split('\n').map(p => p.trim()).filter(Boolean);
    for (const p of paths) {
      if (IS_WIN_OS && p.includes('WindowsApps')) continue;
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  return IS_DARWIN ? 'python3' : 'python';
}

const PYTHON_CMD = findPythonExe();
console.log(`[JARVIS] Python em: ${PYTHON_CMD}`);

function checkClaudeCliSync() {
  const found = findClaudeCli();
  if (found) {
    CLAUDE_CMD = found;
    return true;
  }
  claudeCliError = 'Claude Code CLI not found. Install: npm install -g @anthropic-ai/claude-code';
  console.error(`[JARVIS] ❌ ${claudeCliError}`);
  return false;
}

async function checkClaudeCliAuth() {
  // Slow check: can Claude actually execute? (~5-15s) — runs AFTER server starts
  try {
    await new Promise((resolve, reject) => {
      const proc = spawn(CLAUDE_CMD, [
        '--print', '--output-format', 'text',
        '--dangerously-skip-permissions'
      ], { cwd: JARVIS_DIR });

      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => { try { proc.kill(); } catch {} reject(new Error('timeout')); }, 60000);

      proc.stdin.write('say OK');
      proc.stdin.end();
      proc.stdout.on('data', d => { stdout += d; });
      proc.stderr.on('data', d => { stderr += d; });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && stdout.trim().length > 0) resolve(stdout);
        else reject(new Error(stderr || `exit code ${code}`));
      });
      proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    });

    claudeCliAvailable = true;
    claudeCliError = '';
    claudeCliChecking = false;
    console.log('[JARVIS] ✅ Claude Code CLI: authenticated and working');

    // Now fill pools
    pools.opus.fill();
    pools.sonnet.fill();
    pools.haiku.fill();
    console.log(`[JARVIS] ✅ Pools filled: Opus×${pools.opus.pool.length} Sonnet×${pools.sonnet.pool.length} Haiku×${pools.haiku.pool.length}`);
  } catch (err) {
    const msg = err.message || '';
    if (msg.includes('auth') || msg.includes('login') || msg.includes('API key') || msg.includes('401')) {
      claudeCliError = 'Claude not authenticated. Run: claude (login in terminal)';
    } else if (msg.includes('permission') || msg.includes('dangerous')) {
      claudeCliError = 'Claude needs permission setup. Run: claude --dangerously-skip-permissions';
    } else if (msg === 'timeout') {
      claudeCliError = 'Claude auth check timed out (20s). May be slow or not authenticated.';
    } else {
      claudeCliError = `Claude test failed: ${msg.slice(0, 200)}`;
    }
    claudeCliAvailable = false;
    claudeCliChecking = false;
    console.error(`[JARVIS] ❌ ${claudeCliError}`);
  }
}

function checkClaudeCli() {
  // Sync wrapper for API endpoint recheck
  claudeCliChecking = true;
  const exists = checkClaudeCliSync();
  if (!exists) { claudeCliChecking = false; return false; }
  // Kick off async auth check
  checkClaudeCliAuth();
  return exists; // optimistic: CLI exists, auth pending
}

// Run fast sync check now (does CLI exist?), defer auth to after server starts
const cliExists = checkClaudeCliSync();
if (cliExists) {
  claudeCliAvailable = true; // optimistic — will be reverted if auth fails
  claudeCliChecking = true;
}

// ========== WARM POOL — Zero-latency CLI spawning ==========
// Pre-spawns claude processes so they're ready before requests arrive.
// Acquiring from pool = 0ms spawn wait. Background refill keeps pool full.
class WarmPool {
  constructor(model, size) {
    this.model = model;
    this.size = size;
    this.pool = [];
    this.spawnErrors = 0;
    // Only fill if Claude CLI is available
    if (claudeCliAvailable) this.fill();
    // Periodic cleanup: kill processes older than 90s to free PIDs
    this._cleanupInterval = setInterval(() => {
      const now = Date.now();
      const before = this.pool.length;
      this.pool = this.pool.filter(proc => {
        if (now - proc._warmSince > 90000) {
          try { proc.kill(); } catch {}
          return false;
        }
        return true;
      });
      if (before > this.pool.length) {
        console.log(`[JARVIS] [${this.model}] Cleaned ${before - this.pool.length} stale pool process(es)`);
        if (claudeCliAvailable) this.fill();
      }
    }, 30000); // Check every 30s
  }

  _spawn() {
    const proc = spawn(CLAUDE_CMD, [
      '--print', '--output-format', 'text',
      '--model', this.model,
      '--dangerously-skip-permissions'
    ], { cwd: JARVIS_DIR });
    proc._warmSince = Date.now();
    proc._model = this.model;
    // Log stderr errors — filter expected warm-pool warnings
    proc.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      if (!msg) return;
      // Warm pool processes will always warn about no stdin — that's expected
      if (msg.includes('no stdin data received') || msg.includes('Input must be provided')) return;
      console.error(`[JARVIS] [${this.model}] stderr: ${msg}`);
    });
    // Track spawn failures
    proc.on('error', (err) => {
      this.spawnErrors++;
      console.error(`[JARVIS] [${this.model}] spawn error #${this.spawnErrors}: ${err.message}`);
      if (this.spawnErrors >= 3 && claudeCliAvailable) {
        claudeCliAvailable = false;
        claudeCliError = `Claude CLI crashed ${this.spawnErrors} times. Check installation.`;
        console.error(`[JARVIS] ❌ DISABLED: Claude pools disabled after ${this.spawnErrors} spawn errors`);
      }
    });
    return proc;
  }

  fill() {
    if (!claudeCliAvailable) return;
    while (this.pool.length < this.size) {
      this.pool.push(this._spawn());
    }
  }

  // Acquire a warm process. Immediately schedule refill.
  acquire() {
    if (!claudeCliAvailable) return null;
    let proc;
    if (this.pool.length > 0) {
      proc = this.pool.shift();
      // Drop stale processes (>90s old — they may have timed out)
      if (Date.now() - proc._warmSince > 90000) {
        try { proc.kill(); } catch {}
        proc = this._spawn();
      }
    } else {
      proc = this._spawn(); // emergency cold spawn
    }
    setImmediate(() => this.fill()); // refill async
    return proc;
  }

  // Drain and refill (e.g. after model change)
  flush() {
    for (const p of this.pool) try { p.kill(); } catch {}
    this.pool = [];
    if (claudeCliAvailable) this.fill();
  }
}

// One pool per model tier — sized by expected traffic
const pools = {
  opus:   new WarmPool('claude-opus-4-6',         1),
  sonnet: new WarmPool('claude-sonnet-4-6',        3),
  haiku:  new WarmPool('claude-haiku-4-5-20251001',4),
};

function getPool(model) {
  if (model.includes('opus'))   return pools.opus;
  if (model.includes('sonnet')) return pools.sonnet;
  return pools.haiku;
}

// Acquire with automatic fallback: opus→sonnet→haiku→cold spawn
function acquireWithFallback(model) {
  const tierOrder = model.includes('opus')
    ? [pools.opus, pools.sonnet, pools.haiku]
    : model.includes('sonnet')
      ? [pools.sonnet, pools.haiku]
      : [pools.haiku];

  for (const pool of tierOrder) {
    const proc = pool.acquire();
    if (proc) {
      if (pool !== tierOrder[0]) {
        console.log(`[JARVIS] Pool fallback: ${model} → ${pool.model}`);
      }
      return proc;
    }
  }
  // Last resort: cold spawn haiku
  console.warn('[JARVIS] All pools exhausted — cold spawning haiku');
  return pools.haiku._spawn();
}

// ========== POOL AUTO-RECOVERY — Re-enable CLI after transient failures ==========
// Every 60s, if CLI was disabled by spawn errors, try a test spawn to re-enable
setInterval(() => {
  if (claudeCliAvailable) return; // already healthy
  try {
    const testProc = require('child_process').spawnSync(CLAUDE_CMD, ['--version'], {
      timeout: 10000, encoding: 'utf-8'
    });
    if (testProc.status === 0 && testProc.stdout && testProc.stdout.trim().length > 0) {
      console.log('[JARVIS] ✅ Pool auto-recovery: Claude CLI is back — re-enabling pools');
      claudeCliAvailable = true;
      claudeCliError = '';
      pools.opus.spawnErrors = 0;
      pools.sonnet.spawnErrors = 0;
      pools.haiku.spawnErrors = 0;
      pools.opus.fill();
      pools.sonnet.fill();
      pools.haiku.fill();
    }
  } catch {}
}, 60000);

// ========== IN-MEMORY CACHE — Avoid disk reads on every request ==========
const _cache = {
  memory: { value: '', mtime: 0 },
  history: { value: [], dirty: false },
};

function loadMemoryCached() {
  try {
    const stat = fs.statSync(MEMORY_FILE);
    if (stat.mtimeMs !== _cache.memory.mtime) {
      _cache.memory.value = fs.readFileSync(MEMORY_FILE, 'utf-8');
      _cache.memory.mtime = stat.mtimeMs;
    }
  } catch { _cache.memory.value = ''; }
  return _cache.memory.value;
}

function loadHistoryCached() {
  if (_cache.history.dirty) {
    _cache.history.value = loadHistory();
    _cache.history.dirty = false;
  }
  return _cache.history.value;
}

// Write lock to prevent concurrent read-modify-write race conditions on history file
let _historyWriteLock = false;
const _historyWriteQueue = [];

function _flushHistoryQueue() {
  if (_historyWriteLock || _historyWriteQueue.length === 0) return;
  _historyWriteLock = true;
  try {
    const exchanges = loadHistory();
    // Drain all queued entries in one batch write
    while (_historyWriteQueue.length > 0) {
      exchanges.push(_historyWriteQueue.shift());
    }
    if (exchanges.length > MAX_HISTORY * 2) {
      const overflow = exchanges.splice(0, exchanges.length - MAX_HISTORY * 2);
      compactToMemory(overflow);
    }
    saveHistory(exchanges);
    _cache.history.dirty = true;
  } finally {
    _historyWriteLock = false;
  }
  // If more entries arrived while we were writing, flush again
  if (_historyWriteQueue.length > 0) setImmediate(_flushHistoryQueue);
}

function appendHistoryFast(role, content) {
  _historyWriteQueue.push({ role, content: content.slice(0, 2000), ts: new Date().toISOString() });
  if (!_historyWriteLock) _flushHistoryQueue();
}

// Compact overflow history into JARVIS-MEMORY.md as a summary section
// This preserves all context permanently without bloating the active prompt
function compactToMemory(entries) {
  try {
    const summary = entries.map(e => `  [${e.ts?.slice(0,10)||''}][${e.role}] ${e.content.slice(0,300)}`).join('\n');
    const block = `\n## Archived History (${new Date().toISOString().slice(0,10)})\n${summary}\n`;
    fs.appendFileSync(MEMORY_FILE, block);
    _cache.memory.mtime = 0; // invalidate memory cache
    compactMemoryIfNeeded(); // OPT-1: prevent unbounded growth
  } catch {}
}

// OPT-1: Cap JARVIS-MEMORY.md growth — if over 10KB, summarize oldest 50% via GPT-4o-mini
async function compactMemoryIfNeeded() {
  try {
    const stats = fs.statSync(MEMORY_FILE);
    if (stats.size <= 10 * 1024) return; // under 10KB, nothing to do

    const content = fs.readFileSync(MEMORY_FILE, 'utf-8');
    const lines = content.split('\n');
    const half = Math.floor(lines.length / 2);
    const oldHalf = lines.slice(0, half).join('\n');
    const newHalf = lines.slice(half).join('\n');

    if (!openai) {
      // No OpenAI key — hard-truncate: keep only the newer half with a marker
      const truncated = `## [Auto-compacted ${new Date().toISOString().slice(0,10)} — older entries removed, no summarizer available]\n\n${newHalf}`;
      fs.writeFileSync(MEMORY_FILE, truncated);
      _cache.memory.mtime = 0;
      console.log('[JARVIS] Memory compacted (truncated, no OpenAI for summary)');
      return;
    }

    // Use GPT-4o-mini to summarize the oldest 50%
    const res = await rateLimitedOpenAI(() =>
      openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: 'Summarize the following JARVIS memory entries into a single compact paragraph. Preserve key facts, user preferences, project names, and important decisions. Drop redundant or trivial entries. Max 300 words.'
          },
          { role: 'user', content: oldHalf.slice(0, 8000) }
        ],
        max_tokens: 400,
        temperature: 0
      })
    );

    const summaryText = res.choices[0]?.message?.content?.trim();
    if (!summaryText) return;

    const compacted = `## Compacted Memory (${new Date().toISOString().slice(0,10)})\n${summaryText}\n\n${newHalf}`;
    fs.writeFileSync(MEMORY_FILE, compacted);
    _cache.memory.mtime = 0;
    console.log('[JARVIS] Memory compacted via GPT-4o-mini (was ' + (stats.size / 1024).toFixed(1) + 'KB)');
  } catch (err) {
    console.error('[JARVIS] Memory compaction error:', err.message);
  }
}

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ═══════════════════════════════════════════════
// METRICS — per-endpoint latency, errors, hits
// ═══════════════════════════════════════════════
const _endpointMetrics = new Map();
function recordEndpoint(routeKey, durationMs, ok) {
  let m = _endpointMetrics.get(routeKey);
  if (!m) {
    m = { hits: 0, errors: 0, totalMs: 0, minMs: Infinity, maxMs: 0, lastTs: null };
    _endpointMetrics.set(routeKey, m);
  }
  m.hits++;
  if (!ok) m.errors++;
  m.totalMs += durationMs;
  m.minMs = Math.min(m.minMs, durationMs);
  m.maxMs = Math.max(m.maxMs, durationMs);
  m.lastTs = new Date().toISOString();
}

app.use((req, res, next) => {
  // Não rastrear assets estáticos
  if (!req.path.startsWith('/api/')) return next();
  const start = Date.now();
  const routeKey = req.method + ' ' + (req.path.length > 80 ? req.path.slice(0, 80) + '…' : req.path);
  res.on('finish', () => {
    recordEndpoint(routeKey, Date.now() - start, res.statusCode < 400);
  });
  next();
});

// ========== CHROME DETECTION (OPT-2: cached) ==========
let _cachedChromePath = undefined; // undefined = not checked yet, null = not found
function findChrome() {
  if (_cachedChromePath !== undefined) return _cachedChromePath;
  const paths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/usr/lib/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ];
  for (const p of paths) {
    try { if (fs.existsSync(p)) { _cachedChromePath = p; return p; } } catch {}
  }
  _cachedChromePath = null;
  return null;
}

// ========== HTML TO PDF ==========
async function htmlToPdf(htmlPath, pdfPath) {
  const chromePath = findChrome();
  const launchOpts = {
    headless: true,
    pipe: true,
    args: ['--no-sandbox', '--disable-gpu', '--disable-setuid-sandbox']
  };
  if (chromePath) launchOpts.executablePath = chromePath;

  const browser = await puppeteer.launch(launchOpts);
  try {
    const page = await browser.newPage();
    await page.goto(`file:///${htmlPath.replace(/\\/g, '/')}`, { waitUntil: 'networkidle0' });
    await page.pdf({ path: pdfPath, format: 'A4', printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
  } finally {
    await browser.close();
  }
}

// ========== PERSISTENT MEMORY ==========
function loadMemory() {
  try { return fs.readFileSync(MEMORY_FILE, 'utf-8'); } catch { return ''; }
}

function loadHistory() {
  try { return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf-8')); } catch { return []; }
}

function saveHistory(exchanges) {
  try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(exchanges, null, 2)); } catch {}
}

// OPT-3: appendHistory() removed — all callers use appendHistoryFast() which includes overflow compaction

// Adaptive history window — voice=6 entries, text=16 entries (fast), task=32
// Older entries are summarized into JARVIS-MEMORY on overflow, never deleted
function formatHistoryForPrompt(exchanges, isVoice = false, isTask = false) {
  const window = isVoice ? 6 : (isTask ? 32 : 16);
  return exchanges.slice(-window).map(e =>
    `[${e.role}] ${e.content}`
  ).join('\n');
}

// ========== SEMANTIC MEMORY (EMBEDDINGS) — cached in memory ==========
let _embeddingsCache = null;
let _embeddingsCacheMtime = 0;

function loadEmbeddings() {
  try {
    const stat = fs.statSync(EMBEDDINGS_FILE);
    if (_embeddingsCache && stat.mtimeMs === _embeddingsCacheMtime) return _embeddingsCache;
    _embeddingsCache = JSON.parse(fs.readFileSync(EMBEDDINGS_FILE, 'utf-8'));
    _embeddingsCacheMtime = stat.mtimeMs;
    return _embeddingsCache;
  } catch { return []; }
}

function saveEmbeddings(entries) {
  try {
    fs.writeFileSync(EMBEDDINGS_FILE, JSON.stringify(entries));
    _embeddingsCache = entries; // update cache immediately
    _embeddingsCacheMtime = Date.now();
  } catch {}
}

function cosineSimilar(a, b) {
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

async function embed(text) {
  if (!openai) return null;
  return rateLimitedOpenAI(async () => {
    const res = await openai.embeddings.create({
      model: 'text-embedding-3-small',
      input: text.slice(0, 5000)
    });
    return res.data[0].embedding;
  });
}

// ========== RAG MEMORY SYSTEM — Long-term categorized memory ==========
const MEMORY_CATEGORIES = ['conversation', 'project', 'preference', 'decision', 'skill', 'fact'];

function categorizeMemory(userMsg, jarvisReply) {
  const combined = (userMsg + ' ' + jarvisReply).toLowerCase();
  if (/prefer|gosto|sempre|nunca|modo|estilo|formato|tom|voice|idioma/i.test(combined)) return 'preference';
  if (/decid|escolh|optei|vamos com|confirmo|aprovado|go with/i.test(combined)) return 'decision';
  if (/projeto|project|criou|deploy|site|app|saas|planilha|pdf|apresenta/i.test(combined)) return 'project';
  if (/aprendi|descobri|lembr|importante|anotar|salvar|memoriz/i.test(combined)) return 'fact';
  if (/como fazer|tutorial|passo|instrução|configur|instalar/i.test(combined)) return 'skill';
  return 'conversation';
}

function chunkText(text, maxChunk = 800) {
  if (text.length <= maxChunk) return [text];
  const chunks = [];
  const sentences = text.split(/[.!?\n]+/);
  let current = '';
  for (const s of sentences) {
    if ((current + s).length > maxChunk && current) {
      chunks.push(current.trim());
      current = s;
    } else {
      current += (current ? '. ' : '') + s;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

// Memory Gate: filtra memórias antes de persistir. Returns true se vale a pena.
// Heurística rápida (sem custo) + opcional GPT-mini para casos ambíguos.
async function passesMemoryGate(userMsg, jarvisReply, category) {
  // Trivial bypass: respostas muito curtas raramente trazem conhecimento
  if (jarvisReply.length < 80) return false;

  // Eco trivial: usuário e jarvis dizendo a mesma coisa
  if (userMsg.length < 20 && jarvisReply.length < 100) return false;

  // Erros / desistência
  if (/^(erro|error|desculp|sorry|não consegui|i couldn|failed)/i.test(jarvisReply.trim())) return false;

  // Importância óbvia → passa sem auditoria
  if (['decision', 'preference', 'skill', 'project'].includes(category)) return true;

  // Triggers explícitos do usuário
  if (/\b(salv[ae]|anot[ae]|lembr[ae]|memoriz[ae])\b/i.test(userMsg)) return true;

  // Gate desabilitado ou sem OpenAI → comporta-se como antes (sempre persiste)
  if (!MEMORY_GATES_ENABLED || !openai) return true;

  // Casos ambíguos: GPT-mini decide com 1 token (sim/não)
  // Custo: ~$0.00001 por gate. Vale para evitar 1000s de memórias inúteis.
  try {
    const r = await rateLimitedOpenAI(() => openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{
        role: 'user',
        content: `Esta troca user→assistente contém conhecimento valioso e duradouro (preferência, decisão, fato útil, padrão) que valha a pena lembrar em sessões futuras?

USER: ${userMsg.slice(0, 300)}
ASSISTANT: ${jarvisReply.slice(0, 600)}

Responda APENAS com "yes" ou "no".`,
      }],
      max_tokens: 3,
      temperature: 0,
    }));
    const verdict = (r.choices[0]?.message?.content || '').toLowerCase().trim();
    return verdict.startsWith('y') || verdict.includes('sim');
  } catch {
    return true; // erro no gate → permissive
  }
}

async function storeMemory(userMsg, jarvisReply) {
  try {
    if (!openai) return;
    const category = categorizeMemory(userMsg, jarvisReply);

    // Memory Gate — descarta memórias triviais
    if (!(await passesMemoryGate(userMsg, jarvisReply, category))) return;

    const fullText = `User: ${userMsg}\nJARVIS: ${jarvisReply}`;
    const chunks = chunkText(fullText);

    const entries = loadEmbeddings();

    for (const chunk of chunks) {
      const embedding = await embed(chunk);
      if (!embedding) continue;
      entries.push({
        text: chunk.slice(0, 1200),
        category,
        embedding,
        ts: new Date().toISOString(),
        tokens: Math.ceil(chunk.length / 4)
      });
    }

    // Prune: keep max entries, remove oldest conversations first (preserve preferences/decisions longer)
    if (entries.length > MAX_EMBEDDINGS) {
      const important = entries.filter(e => ['preference', 'decision', 'project'].includes(e.category));
      const regular = entries.filter(e => !['preference', 'decision', 'project'].includes(e.category));
      // Remove oldest regular entries first
      while (important.length + regular.length > MAX_EMBEDDINGS && regular.length > 0) {
        regular.shift();
      }
      saveEmbeddings([...regular, ...important]);
    } else {
      saveEmbeddings(entries);
    }

    // Auto-sync to Obsidian vault: para deliveries significativas, persiste o
    // aprendizado como nota markdown linkável. Não-bloqueante.
    if (shouldAutoSyncToVault(userMsg, jarvisReply, category)) {
      autoSyncToVault(userMsg, jarvisReply, category).catch(() => {});
    }
  } catch (e) {
    console.error('[JARVIS] Memory store error:', e.message);
  }
}

// Decide se a troca user→jarvis vale uma nota no vault.
// Conservative: evita poluir vault com chat casual.
function shouldAutoSyncToVault(userMsg, jarvisReply, category) {
  if (!OBSIDIAN_AUTOSYNC_ENABLED) return false;
  if (!jarvisReply || jarvisReply.length < 400) return false;
  // Trigger explícito do usuário
  if (/\b(salv[ae]|anot[ae]|lembr[ae]|memoriz[ae]|registr[ae]|grav[ae])\b/i.test(userMsg)) return true;
  // Categorias estratégicas
  if (['decision', 'preference', 'skill', 'project'].includes(category)) return true;
  return false;
}

// Vault auto-sync: usa GPT-4o-mini para extrair {title, folder, key_insights}
// e grava em obsidian/Aprendizados/.
async function autoSyncToVault(userMsg, jarvisReply, category) {
  try {
    if (!openai) return;
    if (!fs.existsSync(OBSIDIAN_VAULT)) return;

    const summaryPrompt = `Você está documentando uma troca entre o usuário e o JARVIS para um vault Obsidian de conhecimento. Extraia o aprendizado essencial.

USER: ${userMsg.slice(0, 800)}
JARVIS: ${jarvisReply.slice(0, 2500)}

Retorne APENAS um JSON válido com:
{
  "title": "Título curto e claro (máx 60 chars, sem aspas, sem barra /)",
  "should_save": true|false (false se for chat trivial ou redundante),
  "tags": ["tag1", "tag2"] (kebab-case, máx 5),
  "summary": "Resumo de 1-2 parágrafos do aprendizado",
  "key_points": ["ponto 1", "ponto 2", "ponto 3"]
}`;

    const r = await rateLimitedOpenAI(() => openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: summaryPrompt }],
      response_format: { type: 'json_object' },
      temperature: 0.3,
      max_tokens: 500,
    }));

    const parsed = JSON.parse(r.choices[0].message.content);
    if (!parsed.should_save) return;

    const title = String(parsed.title || 'Aprendizado').replace(/[\\/:"*?<>|]/g, '').slice(0, 60).trim();
    if (!title) return;

    const tags = Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5) : [];
    const tagLine = tags.length ? `\ntags: [${tags.map(t => `"${t}"`).join(', ')}]` : '';
    const date = new Date().toISOString();

    const noteBody = `---
created: ${date}
category: ${category}
auto_synced: true${tagLine}
---

# ${title}

${parsed.summary || ''}

## Pontos-chave
${(parsed.key_points || []).map(p => `- ${p}`).join('\n')}

## Contexto original
> **User:** ${userMsg.slice(0, 300).replace(/\n/g, ' ')}
> **JARVIS:** ${jarvisReply.slice(0, 500).replace(/\n/g, ' ')}…
`;

    const folder = path.join(OBSIDIAN_VAULT, 'Aprendizados');
    fs.mkdirSync(folder, { recursive: true });

    // dedupe: se já existe nota com mesmo título, sufixar com data
    let filename = `${title}.md`;
    let filePath = path.join(folder, filename);
    if (fs.existsSync(filePath)) {
      filename = `${title} (${date.slice(0, 10)}).md`;
      filePath = path.join(folder, filename);
    }
    fs.writeFileSync(filePath, noteBody, 'utf8');
    console.log(`[JARVIS] auto-sync vault: ${filename}`);
  } catch (e) {
    console.error('[JARVIS] auto-sync vault error:', e.message);
  }
}

async function findRelevantMemories(query, topK = 5) {
  try {
    if (!openai) return '';
    const queryEmb = await Promise.race([
      embed(query),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))
    ]);
    if (!queryEmb) return '';
    const entries = loadEmbeddings();
    if (!entries.length) return '';
    const now = Date.now();

    const scored = entries.map(e => {
      const similarity = cosineSimilar(queryEmb, e.embedding);
      // Boost recent entries (decay over 30 days)
      const age = (now - new Date(e.ts).getTime()) / (1000 * 60 * 60 * 24);
      const recencyBoost = Math.max(0, 0.1 * (1 - age / 30));
      // Boost important categories (decision/preference) and "self-knowledge" (vault sources)
      const importantCats = ['preference', 'decision', 'skill', 'agent', 'workflow'];
      const categoryBoost = importantCats.includes(e.category) ? 0.05 : 0;
      // Vault-sourced content (about JARVIS itself) gets small boost
      const sourceBoost = e.source ? 0.03 : 0;
      return { ...e, score: similarity + recencyBoost + categoryBoost + sourceBoost };
    })
      .sort((a, b) => b.score - a.score)
      .filter(e => e.score > 0.6) // slightly more permissive — vault is dense
      .slice(0, topK);

    if (scored.length === 0) return '';
    return scored.map(e => {
      const date = e.ts ? new Date(e.ts).toLocaleDateString() : '';
      const src = e.source ? `vault:${e.source}` : (date || 'history');
      return `[${e.category}|${src}] ${e.text.slice(0, 600)}`;
    }).join('\n---\n');
  } catch { return ''; }
}

// ========== PROJECT CONTEXT ==========
function loadProjectContext() {
  try {
    const projects = fs.readdirSync(PROJECTS_DIR);
    for (const p of projects) {
      const ctxPath = path.join(PROJECTS_DIR, p, 'CONTEXT.md');
      if (fs.existsSync(ctxPath)) return fs.readFileSync(ctxPath, 'utf-8');
    }
    return '';
  } catch { return ''; }
}

// ========== MODEL ROUTING — Agent × Complexity Matrix ==========
// Each agent maps to its optimal model. Message content refines the choice.

const AGENT_MODEL_MAP = {
  // OPUS 4.7 — Highest reasoning, architecture, orchestration
  'architect':           'claude-opus-4-6',
  'aios-master':         'claude-opus-4-6',
  'conclave-critico':    'claude-opus-4-6',
  'conclave-advogado':   'claude-opus-4-6',
  'conclave-sintetizador': 'claude-opus-4-6',
  'data-engineer':       'claude-opus-4-6',
  'devops':              'claude-opus-4-6',

  // SONNET 4.6 — Balanced: code, UX, product, research
  'dev':      'claude-sonnet-4-6',
  'ux':       'claude-sonnet-4-6',
  'pm':       'claude-sonnet-4-6',
  'po':       'claude-sonnet-4-6',
  'analyst':  'claude-sonnet-4-6',
  'qa':       'claude-sonnet-4-6',

  // HAIKU 4.5 — Fast: templates, story creation, simple queries
  'sm':       'claude-haiku-4-5-20251001',
};

function detectAgent(message) {
  // Detect explicit @agent mention
  const match = message.match(/@([\w-]+)/);
  if (match) return match[1].toLowerCase();

  // Detect implicit agent from keywords
  const lower = message.toLowerCase();
  if (/\b(arquitetura|architecture|system design|stack|padrão|pattern|decisão técnica)\b/i.test(lower)) return 'architect';
  if (/\b(banco|database|schema|migration|sql|query|índice|index|rls)\b/i.test(lower)) return 'data-engineer';
  if (/\b(deploy|push|ci\/cd|pipeline|release|infraestrutura)\b/i.test(lower)) return 'devops';
  if (/\b(conclave|delibera|critique|critique|worst.case|attack)\b/i.test(lower)) return 'conclave-critico';
  if (/\b(ui|ux|interface|design|layout|componente|component|wireframe)\b/i.test(lower)) return 'ux';
  if (/\b(epic|prd|spec|requisito|requirement|roadmap)\b/i.test(lower)) return 'pm';
  if (/\b(story|história|backlog|prioridade|aceite)\b/i.test(lower)) return 'po';
  if (/\b(teste|test|bug|qualidade|quality|coverage)\b/i.test(lower)) return 'qa';
  if (/\b(pesquisa|research|analise|dados|data|relatório|report)\b/i.test(lower)) return 'analyst';
  return null;
}

function selectModelByComplexity(message) {
  const lower = message.toLowerCase();

  // 0. Explicit model override — user can force any model
  if (/\bopus\b/i.test(lower))  return 'claude-opus-4-6';
  if (/\bsonnet\b/i.test(lower)) return 'claude-sonnet-4-6';
  if (/\bhaiku\b/i.test(lower))  return 'claude-haiku-4-5-20251001';

  // 1. Agent-based routing — any agent can be used with any model
  //    Default mapping below is optimal, but not a restriction
  const agent = detectAgent(message);
  if (agent && AGENT_MODEL_MAP[agent]) return AGENT_MODEL_MAP[agent];

  // 2. Complexity-based routing (fallback)
  if (/\b(architect|redesign|refactor|infrastructure|migration|deploy|scale|system design|e-?book|full system|complete|advanced|complex|comprehensive|deep analysis|entire|production|enterprise|conclave|delibera|schema|database|migration)\b/i.test(lower))
    return 'claude-opus-4-6';

  if (/\b(create|generate|build|make|write|produce|design|implement|develop|fix|update|modify|analyze|report|presentation|website|app|pdf|document|code|script|html|css|crie|gere|construa|faça|escreva|implemente|corrija)\b/i.test(lower))
    return 'claude-sonnet-4-6';

  return 'claude-haiku-4-5-20251001';
}

// Expose detected agent for prompt enrichment
function getAgentContext(message) {
  const agent = detectAgent(message);
  if (!agent) return '';
  const contexts = {
    'architect':    'You are operating as @architect (Aria). Focus on system design, technology decisions, scalability, and architectural patterns.',
    'dev':          'You are operating as @dev (Dex). Write clean, production-ready code. Execute and deliver immediately.',
    'qa':           'You are operating as @qa (Quinn). Find bugs, validate logic, write test cases. Be rigorous.',
    'devops':       'You are operating as @devops (Gage). Handle deployment, infrastructure, CI/CD. You have exclusive authority over git push and PRs.',
    'pm':           'You are operating as @pm (Morgan). Create structured specs, epics, and requirements. Be precise and complete.',
    'po':           'You are operating as @po (Pax). Validate requirements, prioritize backlog, define acceptance criteria.',
    'sm':           'You are operating as @sm (River). Create user stories from epics using the standard template.',
    'data-engineer':'You are operating as @data-engineer (Dara). Design schemas, write migrations, optimize queries.',
    'analyst':      'You are operating as @analyst. Research thoroughly, analyze data, produce clear reports with findings.',
    'ux':           'You are operating as @ux-design-expert. Design world-class interfaces following 2026 design systems.',
    'aios-master':  'You are operating as @aios-master (Orion). Orchestrate the full team. Execute any task directly. No restrictions.',
    'conclave-critico':    'You are the Crítico Metodológico. Audit every claim. Find gaps. Demand sources.',
    'conclave-advogado':   'You are the Advogado do Diabo. Attack the decision. Find worst-cases. Challenge every assumption.',
    'conclave-sintetizador': 'You are the Sintetizador. Integrate all perspectives into one clear, actionable recommendation.',
  };
  return contexts[agent] || '';
}

// ========== TASK DETECTION ==========
// Task detection — comprehensive word list (all conjugations hardcoded)
const _taskWords = new Set([
  // English
  'create','generate','build','make','write','produce','design','implement','develop',
  'fix','update','modify','analyze','report','research','search','find','plan','draft',
  'compile','summarize','convert','export','deploy','install','setup','configure',
  'refactor','test','debug','document','open','access','navigate','play','stream',
  'run','execute','send','schedule','move','rename','delete','download','upload',
  'organize','show','display','start','stop','close','save','copy','paste','edit',
  'add','remove','change','set','get','list','check','read','print','scan','connect',
  // PT — criar
  'cria','crie','crio','criou','criar','criando','criado',
  // PT — gerar
  'gera','gere','gero','gerou','gerar','gerando','gerado',
  // PT — fazer
  'faz','faça','fez','fazer','fazendo','feito',
  // PT — abrir
  'abre','abra','abro','abriu','abrir','abrindo','aberto',
  // PT — escrever
  'escreve','escreva','escreveu','escrever','escrevendo','escrito',
  // PT — construir
  'constroi','construa','construiu','construir','construindo',
  // PT — desenhar
  'desenha','desenhe','desenhou','desenhar','desenhando',
  // PT — implementar
  'implementa','implemente','implementou','implementar','implementando',
  // PT — desenvolver
  'desenvolve','desenvolva','desenvolveu','desenvolver','desenvolvendo',
  // PT — corrigir
  'corrige','corrija','corrigiu','corrigir','corrigindo',
  // PT — atualizar
  'atualiza','atualize','atualizou','atualizar','atualizando',
  // PT — analisar
  'analisa','analise','analisou','analisar','analisando',
  // PT — pesquisar
  'pesquisa','pesquise','pesquisou','pesquisar','pesquisando',
  // PT — buscar
  'busca','busque','buscou','buscar','buscando',
  // PT — encontrar
  'encontra','encontre','encontrou','encontrar','encontrando',
  // PT — planejar
  'planeja','planeje','planejou','planejar','planejando',
  // PT — montar
  'monta','monte','montou','montar','montando',
  // PT — preparar
  'prepara','prepare','preparou','preparar','preparando',
  // PT — elaborar
  'elabora','elabore','elaborou','elaborar','elaborando',
  // PT — colocar
  'coloca','coloque','colocou','colocar','colocando',
  // PT — tocar/reproduzir
  'toca','toque','tocou','tocar','tocando','reproduz','reproduza','reproduzir',
  // PT — executar
  'executa','execute','executou','executar','executando',
  // PT — enviar/mandar
  'envia','envie','enviou','enviar','enviando','manda','mande','mandou','mandar',
  // PT — agendar
  'agenda','agende','agendou','agendar','agendando',
  // PT — mover
  'move','mova','moveu','mover','movendo',
  // PT — salvar
  'salva','salve','salvou','salvar','salvando',
  // PT — mostrar/exibir
  'mostra','mostre','mostrou','mostrar','mostrando','exibe','exiba','exibir',
  // PT — editar
  'edita','edite','editou','editar','editando',
  // PT — deletar/apagar
  'deleta','delete','deletou','deletar','apaga','apague','apagou','apagar',
  // PT — baixar
  'baixa','baixe','baixou','baixar','baixando',
  // PT — organizar
  'organiza','organize','organizou','organizar','organizando',
  // PT — formatar
  'formata','formate','formatou','formatar','formatando',
  // PT — calcular
  'calcula','calcule','calculou','calcular','calculando',
  // PT — traduzir
  'traduz','traduza','traduziu','traduzir','traduzindo',
  // PT — publicar
  'publica','publique','publicou','publicar','publicando',
  // PT — instalar
  'instala','instale','instalou','instalar','instalando',
  // PT — configurar
  'configura','configure','configurou','configurar','configurando',
  // PT — testar
  'testa','teste','testou','testar','testando',
  // PT — documentar
  'documenta','documente','documentou','documentar','documentando',
  // PT — rodar
  'roda','rode','rodou','rodar','rodando',
  // PT — fechar
  'fecha','feche','fechou','fechar','fechando',
  // PT — copiar
  'copia','copie','copiou','copiar','copiando',
  // PT — adicionar
  'adiciona','adicione','adicionou','adicionar','adicionando',
  // PT — remover
  'remove','remova','removeu','remover','removendo',
  // PT — alterar/mudar
  'altera','altere','alterou','alterar','muda','mude','mudou','mudar',
  // PT — verificar
  'verifica','verifique','verificou','verificar','verificando',
  // PT — digitar
  'digita','digite','digitou','digitar','digitando',
  // PT — conectar
  'conecta','conecte','conectou','conectar','conectando',
  // PT — compartilhar
  'compartilha','compartilhe','compartilhou','compartilhar',
  // PT — responder
  'responde','responda','respondeu','responder',
  // PT — ouvir/escutar
  'ouvir','escutar','ouça','escute',
  // PT — iniciar/parar
  'inicia','inicie','iniciou','iniciar','para','pare','parou','parar',
  // PT — renomear
  'renomeia','renomeie','renomeou','renomear',
  // ES
  'haz','haga','abre','abra','busca','busque','crea','cree','pon','ponga',
]);

// Simple regex fallback for task detection
const TASK_PATTERN = /\b(create|build|make|write|open|play|search|find|fix|update|install|cria|crie|criar|abre|abra|abrir|faz|faça|fazer|gera|gere|gerar|monta|monte|montar|coloca|coloque|colocar|toca|toque|tocar|pesquisa|pesquise|pesquisar|busca|busque|buscar|edita|edite|editar|salva|salve|salvar|envia|envie|enviar|manda|mande|mandar|move|mova|mover|baixa|baixe|baixar|organiza|organize|organizar|formata|formate|formatar|calcula|calcule|calcular|traduz|traduza|traduzir|instala|instale|instalar|configura|configure|configurar|testa|teste|testar|executa|execute|executar|roda|rode|rodar|fecha|feche|fechar|copia|copie|copiar|adiciona|adicione|adicionar|remove|remova|remover|altera|altere|alterar|verifica|verifique|verificar|conecta|conecte|conectar|publica|publique|publicar|compartilha|compartilhe|compartilhar|responde|responda|responder|ouvir|escutar|ouça|escute|reproduz|reproduza|reproduzir|desenvolve|desenvolva|desenvolver|implementa|implemente|implementar|analisa|analise|analisar|elabora|elabore|elaborar|prepara|prepare|preparar|documenta|documente|documentar|corrige|corrija|corrigir|atualiza|atualize|atualizar|desenha|desenhe|desenhar|constroi|construa|construir|renomeia|renomeie|renomear|deleta|delete|deletar|apaga|apague|apagar|agenda|agende|agendar|digita|digite|digitar|inicia|inicie|iniciar|para|pare|parar)\b/i;

function isTaskRequest(message) {
  const words = message.toLowerCase().replace(/[^a-záàâãéèêíïóôõúüçñ\s]/gi, '').split(/\s+/);
  if (words.some(w => _taskWords.has(w))) return true;
  if (SCREEN_PATTERN.test(message)) return true;
  return false;
}

// Screen/vision queries — always route to Claude (never GPT-mini)
const SCREEN_PATTERN = /\b(tela|monitor|screen|olh[aeo]|vej[ao]|mostr[ae]|v[eê]|see|look|what.*screen|o que.*tela|o que.*monitor|consegue.*ver|can.*see|minha tela|my screen|está aberto|what.*open)\b/i;

// Computer Use v2 patterns — actions that interact with the PC directly
const COMPUTER_USE_PATTERN = /\b(abre|abra|abrir|fecha|feche|fechar|minimiza|minimize|minimizar|maximiza|maximize|maximizar|alterna|alterne|alternar|foca|foque|focar|digita|digite|digitar|clica|clique|clicar|pressiona|pressione|scroll|rola|role|navega|navegue|navegar|preenche|preencha|preencher|configura|configure|configurar|instala|instale|instalar|desliga|desligue|desligar|reinicia|reinicie|reiniciar|bloco de notas|notepad|calculadora|calculator|explorador|explorer|gerenciador|task.?manager|prompt|cmd|terminal|powershell)\b/i;

// Needs screenshot? (visual tasks that require seeing the screen)
const NEEDS_SCREENSHOT_PATTERN = /\b(o que|what|mostra|show|veja|see|olha|look|onde|where|qual|which|como.*tá|how.*look|identifica|identify|encontra|find.*screen|acha.*tela|botão|button|ícone|icon|cor|color|imagem|image|visual)\b/i;

// Detect multi-task requests that can run in parallel
// "cria o site, a planilha e a apresentação" → 3 parallel tasks
function detectParallelTasks(message) {
  const msg = message.replace(/^jarvis[,.]??\s*/i, '').trim();

  // Pattern: "cria/faz X, Y e Z" or "cria X e também Y"
  // Split by: ", e ", " e também ", ", depois ", ", além de ", " + "
  const splitPatterns = /\s*(?:,\s*e\s+também\s+|,\s*e\s+|,\s*depois\s+|,\s*além\s*d[eio]\s+|,\s*também\s+|\s+e\s+também\s+|\s+e\s+depois\s+)\s*/i;

  // Only split if the message has multiple action verbs
  const actionVerbs = msg.match(/\b(cri[ae]|faz|faça|gere|construa|escreva|abra|monte|prepare|analise|pesquise|create|build|make|write|open|generate|design)\b/gi);
  if (!actionVerbs || actionVerbs.length < 2) {
    // Check for list pattern: "X, Y e Z"
    if (!splitPatterns.test(msg)) return null;
    // Must have at least one action verb
    if (!actionVerbs || actionVerbs.length === 0) return null;
  }

  const parts = msg.split(splitPatterns).filter(p => p.trim().length > 5);
  if (parts.length < 2) return null;
  if (parts.length > 5) return null; // safety limit

  // Ensure first part has an action verb; propagate verb to other parts if missing
  const firstVerb = parts[0].match(/^(\w+)/)?.[1] || '';
  return parts.map((p, i) => {
    const trimmed = p.trim();
    // If part doesn't start with an action verb, prepend the first part's verb
    if (i > 0 && !TASK_PATTERN.test(trimmed)) {
      return `${firstVerb} ${trimmed}`;
    }
    return trimmed;
  });
}

// ========== FAST-PATH: Instant actions without Claude CLI ==========
// Two modes:
// 1. Regex patterns for ultra-common actions (~50ms) — open youtube, google, etc.
// 2. GPT-4o-mini smart routing (~500ms) — interprets complex commands and generates shell command
function tryFastExecution(message, language = 'BR') {
  const msg = message.toLowerCase().replace(/^jarvis[,.]??\s*/i, '').trim();

  // ── Open URL patterns ──
  const urlPatterns = [
    { rx: /(?:abr[aie]|open|acesse?|navegue?)\s+(?:o\s+)?youtube(?!\s+e\s)/i, url: 'https://www.youtube.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?google/i, url: 'https://www.google.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?spotify/i, url: 'https://open.spotify.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?github/i, url: 'https://github.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?gmail/i, url: 'https://mail.google.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?whatsapp/i, url: 'https://web.whatsapp.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?twitter|(?:abr[aie]|open)\s+(?:o\s+)?x\b/i, url: 'https://x.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?instagram/i, url: 'https://www.instagram.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?linkedin/i, url: 'https://www.linkedin.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?netflix/i, url: 'https://www.netflix.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?claude/i, url: 'https://claude.ai' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?chatgpt/i, url: 'https://chat.openai.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?notion/i, url: 'https://www.notion.so' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?figma/i, url: 'https://www.figma.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?canva/i, url: 'https://www.canva.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?trello/i, url: 'https://trello.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?vercel/i, url: 'https://vercel.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?supabase/i, url: 'https://supabase.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?twitch/i, url: 'https://www.twitch.tv' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?reddit/i, url: 'https://www.reddit.com' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?amazon/i, url: 'https://www.amazon.com.br' },
    { rx: /(?:abr[aie]|open|acesse?)\s+(?:o\s+)?mercado\s*livre/i, url: 'https://www.mercadolivre.com.br' },
  ];

  for (const { rx, url } of urlPatterns) {
    if (rx.test(msg)) {
      try {
        execSync(shellOpen(url), { shell: true, timeout: 3000 });
        const name = new URL(url).hostname.replace('www.', '');
        const summaries = { BR: `${name} aberto.`, ES: `${name} abierto.`, EN: `${name} opened.` };
        return { output: `[file] ${url}`, summary: summaries[language] || summaries.EN };
      } catch (e) { return null; }
    }
  }

  // ── APPS INSTALADOS (Mac): scanner descobre Windsurf, Cursor, Notion, etc ──
  // Captura "abre <nome do app>" / "open <name>" — extrai o nome e busca no índice.
  if (IS_MAC) {
    const appOpenMatch = msg.match(/^(?:jarvis[,.]?\s+)?(?:abr[aie]|open|acesse?|inicia[r]?|abr[ie] o app|abre o programa)\s+(?:o\s+|a\s+|the\s+)?(.+?)(?:\s+pra\s+mim|\s+por favor|\s*[?!.]?\s*)$/i);
    if (appOpenMatch) {
      const candidate = appOpenMatch[1].replace(/\s+(app|programa|aplicativo|aplicacao|aplicação)$/i, '').trim();
      const appName = findMacApp(candidate);
      if (appName) {
        try {
          execSync(shellOpenApp(appName), { shell: true, timeout: 3000 });
          const summaries = {
            BR: `${appName} aberto.`,
            ES: `${appName} abierto.`,
            EN: `${appName} opened.`,
          };
          return { output: `[system] open -a "${appName}"`, summary: summaries[language] || summaries.EN };
        } catch (e) { /* falha vai cair pro próximo handler */ }
      }
    }
  }

  // ═══════════════════════════════════════════════════════
  // SMART HOOKS — Ações comuns executadas instantaneamente
  // ═══════════════════════════════════════════════════════

  // Helper: open URL and return result
  function openUrl(url, summary) {
    try { execSync(shellOpen(url), { shell: true, timeout: 3000 }); return { output: `[file] ${url}`, summary }; } catch { return null; }
  }

  // ── YOUTUBE: Tocar música/vídeo ──
  // Patterns: "quero ouvir X", "toca X", "coloca X", "play X", "ouvir X no youtube"
  let ytQuery = null;

  const ytPatterns = [
    // "abre youtube e coloca/toca X"
    msg.match(/youtube\s+e\s+(?:coloca?|toca?|reproduz[ai]?|play|bota?|p[oõ]e)\s+(?:pra\s+)?(?:tocar\s+|play\s+)?(?:a\s+)?(?:m[uú]sica\s+|music\s+|song\s+|v[ií]deo\s+)?(.+)/i),
    // "coloca X pra tocar" / "bota X pra tocar" (pra tocar no final)
    msg.match(/(?:coloca?|bota?|p[oõ]e)\s+(.+?)\s+(?:pra|para)\s+(?:tocar|reproduzir|ouvir|play)/i),
    // "coloca/toca/reproduz X no youtube"
    msg.match(/(?:coloca?|toca?|reproduz[ai]?|play|bota?|p[oõ]e)\s+(?:pra\s+tocar\s+)?(?:a\s+)?(?:m[uú]sica\s+|music\s+|song\s+|v[ií]deo\s+)?(.+?)(?:\s+no\s+youtube|\s+on\s+youtube)/i),
    // "pesquisa X no youtube"
    msg.match(/(?:pesquis[ae]|search|busca?)\s+(.+?)(?:\s+no\s+youtube|\s+on\s+youtube)/i),
    // "toca a música X" / "play X"
    msg.match(/(?:coloca?|toca?|reproduz[ai]?|play|bota?|p[oõ]e)\s+(?:pra\s+tocar\s+)?(?:a\s+)?(?:m[uú]sica|music|song)\s+(.+)/i),
    // "toca X" / "play X" (simples, sem "música")
    msg.match(/(?:toca|toque|play)\s+(?:a\s+)?(.+)/i),
    // "quero ouvir X" / "quero escutar X"
    msg.match(/(?:quero|want)\s+(?:ouvir|escutar|hear|listen)\s+(?:a\s+)?(?:m[uú]sica\s+)?(.+)/i),
    // "ouvir X" / "escutar X"
    msg.match(/(?:ouvir|escutar|hear|listen\s+to)\s+(?:a\s+)?(?:m[uú]sica\s+)?(.+)/i),
  ];
  for (const m of ytPatterns) { if (m) { ytQuery = m[1]; break; } }

  if (ytQuery) {
    const clean = ytQuery.replace(/[?.!,]+$/, '').replace(/\s+no\s+youtube.*/i, '').replace(/\s+pra\s+mim.*/i, '').trim();

    // Open video DIRECTLY — no search page, no double tabs
    const ytPlayScript = path.join(JARVIS_DIR, 'system', 'youtube-play.py');
    try {
      // Run synchronously to get the video URL before responding
      const ytResult = execSync(`"${PYTHON_CMD}" "${ytPlayScript}" "${clean}"`, {
        encoding: 'utf-8', timeout: 10000, shell: true
      });
      console.log(`[JARVIS] ▶ YouTube: ${ytResult.trim()}`);
    } catch (e) {
      // Fallback: open search page
      execSync(shellOpen(`https://www.youtube.com/results?search_query=${encodeURIComponent(clean)}`), { shell: true, timeout: 3000 });
    }
    const summaries = { BR: `Tocando "${clean}" no YouTube.`, ES: `Reproduciendo "${clean}" en YouTube.`, EN: `Playing "${clean}" on YouTube.` };
    return { output: `[system] YouTube: ${clean}`, summary: summaries[language] || summaries.EN };
  }

  // ── SPOTIFY: Tocar música ──
  const spotifyMatch = msg.match(/(?:toca?|play|coloca?|reproduz|ouvir|escutar)\s+(.+?)(?:\s+no\s+spotify|\s+on\s+spotify)/i);
  if (spotifyMatch) {
    const q = encodeURIComponent(spotifyMatch[1].trim());
    return openUrl(`https://open.spotify.com/search/${q}`, { BR: `Buscando "${spotifyMatch[1].trim()}" no Spotify.`, ES: `Buscando en Spotify.`, EN: `Searching Spotify.` }[language]);
  }

  // ── GOOGLE: Pesquisar ──
  const googleMatch = msg.match(/(?:pesquis[ae]|search|busca?|googl[ae]|procur[ae])\s+(?:no\s+google\s+)?(?:sobre\s+|about\s+|por\s+|for\s+)?(.+?)(?:\s+no\s+google)?$/i);
  if (googleMatch && /pesquis|search|busca|google|procur/i.test(msg)) {
    const q = encodeURIComponent(googleMatch[1].replace(/\s+no\s+google$/i, '').trim());
    return openUrl(`https://www.google.com/search?q=${q}`, { BR: `Pesquisando no Google.`, ES: `Buscando en Google.`, EN: `Searching Google.` }[language]);
  }

  // ── GOOGLE MAPS: Navegação / Como chegar ──
  const mapsMatch = msg.match(/(?:como\s+cheg[ao]|rota\s+(?:para|pra|até)|naveg[ae]\s+(?:para|pra|até)|directions?\s+to|how\s+to\s+get\s+to|route\s+to)\s+(.+)/i)
    || msg.match(/(?:abr[aie]|open)\s+(?:o\s+)?(?:google\s+)?maps?\s+(?:em|in|para|pra|de)?\s*(.+)/i);
  if (mapsMatch) {
    const dest = encodeURIComponent(mapsMatch[1].trim());
    return openUrl(`https://www.google.com/maps/search/${dest}`, { BR: `Abrindo mapa.`, ES: `Abriendo mapa.`, EN: `Opening map.` }[language]);
  }

  // ── TIMER / ALARME ──
  const timerMatch = msg.match(/(?:timer|temporizador|alarme|alarm|cronômetro|cronometro)\s+(?:de\s+|for\s+|em\s+)?(\d+)\s*(min|minuto|minute|seg|segundo|second|hora|hour|h|m|s)/i);
  if (timerMatch) {
    const val = parseInt(timerMatch[1]);
    const unit = timerMatch[2].toLowerCase();
    let ms = val * 1000;
    if (unit.startsWith('min') || unit === 'm') ms = val * 60000;
    if (unit.startsWith('hora') || unit.startsWith('hour') || unit === 'h') ms = val * 3600000;
    // Set system timer (cross-platform notification + som)
    const timerSec = Math.max(1, Math.floor(ms / 1000));
    const timerLabel = `Timer de ${val} ${timerMatch[2]} finalizado!`;
    if (IS_MAC) {
      const macCmd = `sleep ${timerSec} && afplay /System/Library/Sounds/Glass.aiff & osascript -e 'display notification ${JSON.stringify(timerLabel)} with title "JARVIS - Timer"'`;
      spawn('bash', ['-c', macCmd], { detached: true, stdio: 'ignore' });
    } else if (IS_WIN) {
      const psCmd = `powershell -Command "Start-Sleep -Seconds ${timerSec}; [System.Media.SystemSounds]::Exclamation.Play(); Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('${timerLabel}','JARVIS - Timer')"`;
      // cmd /c já é o shell — shell:true seria redundante e dispara DEP0190
      spawn('cmd', ['/c', psCmd], { detached: true, stdio: 'ignore', windowsHide: true });
    } else {
      // Linux: notify-send + paplay
      const linuxCmd = `sleep ${timerSec} && (paplay /usr/share/sounds/freedesktop/stereo/complete.oga 2>/dev/null; notify-send 'JARVIS - Timer' '${timerLabel}')`;
      spawn('bash', ['-c', linuxCmd], { detached: true, stdio: 'ignore' });
    }
    return { output: `[system] Timer ${val}${unit}`, summary: { BR: `Timer de ${val} ${timerMatch[2]} iniciado.`, ES: `Temporizador de ${val} ${timerMatch[2]} iniciado.`, EN: `${val} ${timerMatch[2]} timer started.` }[language] };
  }

  // ── TRADUZIR ──
  const translateMatch = msg.match(/(?:traduz[ai]?|translate|traduc[ie])\s+(?:isso|isto|this|para|to|pra|em)?\s*(?:para|to|pra|em)?\s*(?:o\s+)?(?:inglês|english|espanhol|spanish|português|portuguese|francês|french|alemão|german)?\s*[:\-]?\s*"?(.+)"?/i);
  if (translateMatch && /traduz|translate|traduc/i.test(msg)) {
    // Let Claude handle translation — not a fast-path
    return null;
  }

  // ── HORA / DATA ──
  if (/(?:que\s+horas?\s+(?:s[aã]o|é)|what\s+time|hora\s+atual|current\s+time|que\s+dia\s+(?:é|e)\s+hoje|what\s+day|data\s+de\s+hoje|today'?s?\s+date|horas?\s+agora|que\s+horas?\s+agora)/i.test(msg)) {
    const now = new Date();
    const time = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    const date = now.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return { output: `[system] ${time} - ${date}`, summary: { BR: `São ${time}, ${date}.`, ES: `Son las ${time}, ${date}.`, EN: `It's ${time}, ${date}.` }[language] };
  }

  // ── VOLUME do sistema ──
  const volMatch = msg.match(/(?:volume|som)\s+(?:em|para|pra|to|at)?\s*(\d+)\s*%?/i)
    || msg.match(/(?:aumenta?|sobe?|up)\s+(?:o\s+)?(?:volume|som)/i)
    || msg.match(/(?:diminui?|abaixa?|baixa?|down)\s+(?:o\s+)?(?:volume|som)/i)
    || msg.match(/(?:muta?|mute|silenci[ao])\s+(?:o\s+)?(?:volume|som|audio)/i);
  if (volMatch) {
    let volCmd = '';
    const isMute = /muta|mute|silenci/i.test(msg);
    const isUp = /aumenta|sobe|up/i.test(msg);
    const isDown = /diminui|abaixa|baixa|down/i.test(msg);
    const targetVol = volMatch[1] ? parseInt(volMatch[1]) : null;
    if (IS_MAC) {
      if (isMute) volCmd = `osascript -e 'set volume output muted true'`;
      else if (isUp) volCmd = `osascript -e 'set volume output volume ((output volume of (get volume settings)) + 10)'`;
      else if (isDown) volCmd = `osascript -e 'set volume output volume ((output volume of (get volume settings)) - 10)'`;
      else if (targetVol !== null) volCmd = `osascript -e 'set volume output volume ${Math.max(0, Math.min(100, targetVol))}'`;
    } else if (IS_WIN) {
      if (isMute) volCmd = 'powershell -Command "(New-Object -ComObject WScript.Shell).SendKeys([char]173)"';
      else if (isUp) volCmd = 'powershell -Command "1..5 | % { (New-Object -ComObject WScript.Shell).SendKeys([char]175) }"';
      else if (isDown) volCmd = 'powershell -Command "1..5 | % { (New-Object -ComObject WScript.Shell).SendKeys([char]174) }"';
      else if (targetVol !== null) volCmd = `powershell -Command "(New-Object -ComObject WScript.Shell).SendKeys([char]173); Start-Sleep -Milliseconds 200; $vol=${Math.round(targetVol/2)}; 1..$vol | % { (New-Object -ComObject WScript.Shell).SendKeys([char]175) }"`;
    } else {
      // Linux: amixer
      if (isMute) volCmd = 'amixer set Master toggle';
      else if (isUp) volCmd = 'amixer set Master 10%+';
      else if (isDown) volCmd = 'amixer set Master 10%-';
      else if (targetVol !== null) volCmd = `amixer set Master ${targetVol}%`;
    }
    if (volCmd) {
      try { execSync(volCmd, { shell: true, timeout: 5000 }); } catch {}
      return { output: '[system] Volume ajustado', summary: { BR: 'Volume ajustado.', ES: 'Volumen ajustado.', EN: 'Volume adjusted.' }[language] };
    }
  }

  // ── SCREENSHOT / PRINT ──
  if (/\b(screenshot|print\s*screen|captur[ae]\s+tela|capture\s+screen|tira\s+(?:um\s+)?print|salva?\s+(?:a\s+)?tela)\b/i.test(msg)) {
    try {
      const ssPath = path.join(PROJECTS_DIR, `screenshot-${Date.now()}.jpg`);
      const scriptPath = path.join(JARVIS_DIR, 'system', 'screenshot.py');
      const result = execSync(`"${PYTHON_CMD}" "${scriptPath}" 1`, { encoding: 'utf-8', timeout: 10000, maxBuffer: 30*1024*1024 });
      const data = JSON.parse(result.trim());
      const buf = Buffer.from(data.data.split(',')[1], 'base64');
      fs.writeFileSync(ssPath, buf);
      return { output: `[file] ${ssPath}`, summary: { BR: `Screenshot salvo.`, ES: `Captura guardada.`, EN: `Screenshot saved.` }[language] };
    } catch { return null; }
  }

  // ── DESLIGAR / REINICIAR PC ──
  if (/\b(deslig[ae]|shutdown|turn\s+off)\s+(?:o\s+)?(?:pc|computador|computer|máquina)\b/i.test(msg)) {
    return { output: '[system] Shutdown solicitado', summary: { BR: 'Desligando em 30 segundos. Digite "shutdown /a" pra cancelar.', ES: 'Apagando en 30 segundos.', EN: 'Shutting down in 30 seconds.' }[language] };
  }
  if (/\b(reinici[ae]|restart|reboot)\s+(?:o\s+)?(?:pc|computador|computer|máquina)\b/i.test(msg)) {
    return { output: '[system] Restart solicitado', summary: { BR: 'Reiniciando em 30 segundos.', ES: 'Reiniciando en 30 segundos.', EN: 'Restarting in 30 seconds.' }[language] };
  }

  // ── Guard: composite commands ("abre X e faz Y") → skip fast-path, route to Computer Use v2 ──
  if (/\b(e|and|depois|then|também|also)\b.*\b(cri[ae]|faz|make|create|edit|escrev|write|mont|build|configur|preenche|coloc|add|digit|typ)/i.test(msg)) {
    return null; // Multi-step → Computer Use v2 or Claude handles it
  }

  // ── Open programs (only simple "abre X" without follow-up actions) ──
  const programPatterns = [
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?excel$/i, cmd: 'start excel', name: 'Excel' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?word$/i, cmd: 'start winword', name: 'Word' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?powerpoint$|(?:abr[aie]|open)\s+(?:o\s+)?pptx?$/i, cmd: 'start powerpnt', name: 'PowerPoint' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?notepad$|(?:abr[aie]|open)\s+(?:o\s+)?bloco\s*de\s*notas$/i, cmd: 'start notepad', name: 'Notepad' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?calculadora$|(?:abr[aie]|open)\s+(?:the\s+)?calculator$/i, cmd: 'start calc', name: 'Calculator' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?explorador$|(?:abr[aie]|open)\s+(?:the\s+)?(?:file\s+)?explorer$/i, cmd: 'start explorer', name: 'Explorer' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?terminal$|(?:abr[aie]|open)\s+(?:o\s+)?cmd$/i, cmd: 'start cmd', name: 'Terminal' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?vs\s*code$|(?:abr[aie]|open)\s+(?:o\s+)?visual\s*studio\s*code$/i, cmd: 'start code', name: 'VS Code' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?paint$/i, cmd: 'start mspaint', name: 'Paint' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?obs$/i, cmd: 'start "" "C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe"', name: 'OBS Studio' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?obsidian$/i, cmd: 'start obsidian:', name: 'Obsidian' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?discord$/i, cmd: 'start discord:', name: 'Discord' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?(?:brave|brave\s+browser)$/i, cmd: 'start brave', name: 'Brave' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?telegram$/i, cmd: 'start "" "%LOCALAPPDATA%\\Telegram Desktop\\Telegram.exe"', name: 'Telegram' },
    { rx: /(?:abr[aie]|open)\s+(?:as?\s+)?(?:configurac[oõ]es|settings)$/i, cmd: 'start ms-settings:', name: 'Configuracoes' },
    { rx: /(?:abr[aie]|open)\s+(?:o\s+)?painel\s+de\s+controle$/i, cmd: 'start control', name: 'Painel de Controle' },
  ];

  for (const { rx, cmd, name } of programPatterns) {
    if (rx.test(msg)) {
      try {
        execSync(translateWinAppCmd(cmd), { shell: true, timeout: 5000 });
        const summaries = { BR: `${name} aberto.`, ES: `${name} abierto.`, EN: `${name} opened.` };
        return { output: `[system] ${name} iniciado`, summary: summaries[language] || summaries.EN };
      } catch { return null; }
    }
  }

  // ── Open folders ──
  const folderMatch = msg.match(/(?:abr[aie]|open)\s+(?:a\s+)?pasta\s+(.+)/i) || msg.match(/(?:open)\s+(?:the\s+)?folder\s+(.+)/i);
  if (folderMatch) {
    const folderName = folderMatch[1].trim().replace(/['"]/g, '');
    const candidates = [
      path.join(os.homedir(), folderName),
      path.join(os.homedir(), 'Desktop', folderName),
      path.join(os.homedir(), 'Documents', folderName),
      path.join(os.homedir(), 'Downloads', folderName),
      path.join(PROJECTS_DIR, folderName),
      folderName, // absolute path
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        try {
          execSync(shellOpen(p), { shell: true, timeout: 3000 });
          const summaries = { BR: `Pasta "${folderName}" aberta.`, ES: `Carpeta "${folderName}" abierta.`, EN: `Folder "${folderName}" opened.` };
          return { output: `[file] ${p}`, summary: summaries[language] || summaries.EN };
        } catch { return null; }
      }
    }
  }

  // ── Open any URL ──
  const urlMatch = msg.match(/(?:abr[aie]|open|acesse?|navegue?)\s+(?:o\s+site\s+|the\s+site\s+|the\s+website\s+)?(?:https?:\/\/)?(\S+\.\S+)/i);
  if (urlMatch) {
    let url = urlMatch[1];
    if (!url.startsWith('http')) url = 'https://' + url;
    try {
      execSync(shellOpen(url), { shell: true, timeout: 3000 });
      const summaries = { BR: `${url} aberto.`, ES: `${url} abierto.`, EN: `${url} opened.` };
      return { output: `[file] ${url}`, summary: summaries[language] || summaries.EN };
    } catch { return null; }
  }

  // ── Weather / Clima ──
  const weatherMatch = msg.match(/(?:previs[aã]o|clima|tempo|weather|temperature|temperatura|forecast)\s*(?:em|in|de|do|da|para|pra|at)?\s*(.+)?/i);
  if (weatherMatch || /\b(previs[aã]o|clima|weather|temperatura)\b/i.test(msg)) {
    // Handled async — return null to fall to smart path or Claude
    // But set a flag so the smart path knows to fetch weather
    return null;
  }

  // Not a regex fast-path — return null, async smart-path handled separately
  return null;
}

// ── Weather API (free, no key needed) ──
async function fetchWeather(city, language = 'BR') {
  try {
    const encoded = encodeURIComponent(city || 'auto');
    const url = `https://wttr.in/${encoded}?format=j1`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'curl/7.0' },
      signal: AbortSignal.timeout(5000)
    });
    const data = await res.json();
    const current = data.current_condition?.[0];
    const location = data.nearest_area?.[0];
    const today = data.weather?.[0];
    const tomorrow = data.weather?.[1];

    if (!current || !location) return null;

    const cityName = location.areaName?.[0]?.value || city;
    const region = location.region?.[0]?.value || '';
    const temp = current.temp_C;
    const feels = current.FeelsLikeC;
    const desc = current.lang_pt?.[0]?.value || current.weatherDesc?.[0]?.value || '';
    const humidity = current.humidity;
    const wind = current.windspeedKmph;

    const summaries = {
      BR: `${cityName}${region ? ', ' + region : ''}: ${temp}°C agora (sensação ${feels}°C). ${desc}. Umidade ${humidity}%, vento ${wind}km/h.${tomorrow ? ` Amanhã: min ${tomorrow.mintempC}°C, máx ${tomorrow.maxtempC}°C.` : ''}`,
      ES: `${cityName}: ${temp}°C ahora (sensación ${feels}°C). ${desc}. Humedad ${humidity}%, viento ${wind}km/h.${tomorrow ? ` Mañana: mín ${tomorrow.mintempC}°C, máx ${tomorrow.maxtempC}°C.` : ''}`,
      EN: `${cityName}: ${temp}°C now (feels ${feels}°C). ${desc}. Humidity ${humidity}%, wind ${wind}km/h.${tomorrow ? ` Tomorrow: low ${tomorrow.mintempC}°C, high ${tomorrow.maxtempC}°C.` : ''}`
    };

    return {
      summary: summaries[language] || summaries.EN,
      city: cityName,
      temp, feels, desc, humidity, wind,
      todayMin: today?.mintempC, todayMax: today?.maxtempC,
      tomorrowMin: tomorrow?.mintempC, tomorrowMax: tomorrow?.maxtempC
    };
  } catch (e) {
    console.error('[JARVIS] Weather fetch error:', e.message);
    return null;
  }
}

// Async smart fast-path: GPT-4o-mini interprets and generates shell command (~500ms)
async function trySmartFastExecution(message, language = 'BR') {
  if (!openai) return null;
  const msg = message.replace(/^jarvis[,.]??\s*/i, '').trim();

  // Only for action-like messages (not complex creation tasks)
  const isSimpleAction = /\b(abr[aie]|open|acesse?|toc[aeo]|play|reproduz|pesquis|search|busca|navegu|coloca|bota|p[oõ]e)\b/i.test(msg);
  if (!isSimpleAction) return null;

  try {
    // Prompt dinamico por SO
    const osName = IS_MAC ? 'macOS' : IS_WIN ? 'Windows' : 'Linux';
    // Lista de apps instalados no Mac — dá ao GPT-mini contexto pra abrir apps que ele não conhece
    const installedAppsHint = IS_MAC
      ? `\n- INSTALLED APPS (use exact name): ${getMacAppIndex().map(a => a.name).join(', ').slice(0, 1500)}`
      : '';
    const sysPrompt = IS_MAC ? `You are a macOS command generator. Given a user request, output ONLY a single macOS shell command to execute it. Rules:
- To open URLs: open "https://..."
- To search YouTube: open "https://www.youtube.com/results?search_query=ENCODED_QUERY"
- To search Google: open "https://www.google.com/search?q=ENCODED_QUERY"
- To open apps: open -a "App Name" (e.g. "Google Chrome", "Microsoft Excel", "Obsidian")
- To open folders: open "PATH"
- URL-encode search queries (spaces=%20 or +)
- Output ONLY the command, nothing else. No explanation. No markdown.${installedAppsHint}
- If you cannot generate a safe command, output exactly: SKIP` : `You are a Windows command generator. Given a user request, output ONLY a single Windows shell command to execute it. Rules:
- To open URLs: start "" "https://..."
- To search YouTube: start "" "https://www.youtube.com/results?search_query=ENCODED_QUERY"
- To search Google: start "" "https://www.google.com/search?q=ENCODED_QUERY"
- To open programs: start PROGRAM_NAME
- To open folders: start "" "PATH"
- URL-encode search queries (spaces=%20 or +)
- Output ONLY the command, nothing else. No explanation. No markdown.
- If you cannot generate a safe command, output exactly: SKIP`;
    const res = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{
        role: 'system',
        content: sysPrompt
      }, {
        role: 'user',
        content: msg
      }],
      max_tokens: 150,
      temperature: 0
    });

    const cmd = res.choices[0]?.message?.content?.trim();
    if (!cmd || cmd === 'SKIP' || cmd.length > 500) return null;

    // Safety: whitelist por SO
    if (IS_MAC) {
      if (!/^open\s/i.test(cmd)) return null;
    } else if (IS_WIN) {
      if (!/^start\s/i.test(cmd) && !/^explorer/i.test(cmd)) return null;
    } else {
      if (!/^xdg-open\s/i.test(cmd)) return null;
    }

    // Execute
    execSync(cmd, { shell: true, timeout: 5000 });

    // Generate summary
    const summaries = {
      BR: 'Feito, senhor.',
      ES: 'Hecho, señor.',
      EN: 'Done, sir.'
    };

    // Try to extract what was done for better summary
    const urlMatch = cmd.match(/https?:\/\/[^\s"]+/);
    if (urlMatch) {
      try {
        const host = new URL(urlMatch[0]).hostname.replace('www.', '');
        const qMatch = urlMatch[0].match(/[?&](?:search_query|q)=([^&]+)/);
        if (qMatch) {
          const query = decodeURIComponent(qMatch[1].replace(/\+/g, ' '));
          summaries.BR = `Pesquisando "${query}" no ${host}.`;
          summaries.ES = `Buscando "${query}" en ${host}.`;
          summaries.EN = `Searching "${query}" on ${host}.`;
        } else {
          summaries.BR = `${host} aberto.`;
          summaries.ES = `${host} abierto.`;
          summaries.EN = `${host} opened.`;
        }
      } catch {}
    }

    return { output: `[system] Executed: ${cmd}`, summary: summaries[language] || summaries.EN };
  } catch (e) {
    console.error('[JARVIS] Smart fast-path error:', e.message);
    return null;
  }
}

// OPT-4: routeToGPT() removed — was defined but never called (dead code)

// ========== PROJECT STATUS TRACKER ==========
// After Claude finishes a build task, extract a brief status and write to JARVIS-MEMORY.md.
// GPT-mini reads this via the injected memory context — enabling real-time voice status queries.
async function updateProjectStatus(userRequest, claudeResponse) {
  if (!openai) return;
  if (!isTaskRequest(userRequest)) return; // only for build tasks

  try {
    const res = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: 'Extract a 2-line project status update from this task exchange. Format:\nProject: <name or "general">\nStatus: <what was done, what files were created, what is next>\nBe ultra-brief. Max 40 words total.'
        },
        {
          role: 'user',
          content: `USER REQUEST: ${userRequest.slice(0, 300)}\nCLAUDE RESPONSE: ${claudeResponse.slice(0, 800)}`
        }
      ],
      max_tokens: 80,
      temperature: 0
    });

    const statusText = res.choices[0]?.message?.content?.trim();
    if (!statusText) return;

    const date = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const block = `\n\n## PROJECT STATUS (${date})\n${statusText}`;

    fs.appendFileSync(MEMORY_FILE, block);
    _cache.memory.mtime = 0; // invalidate cache so next read is fresh
    console.log('[JARVIS] Project status updated in memory');
  } catch {}
}

// Build GPT-mini system prompt — injects full JARVIS context (memory + history)
function buildGPTSystemPrompt(language = 'EN') {
  const memory = loadMemoryCached();
  const history = formatHistoryForPrompt(loadHistoryCached(), false, false);

  const LANG_RULES = {
    BR: 'REGRA ABSOLUTA: Você responde EXCLUSIVAMENTE em Português Brasileiro, SEMPRE. Mesmo que o usuário fale em inglês, espanhol ou qualquer outro idioma, sua resposta é SEMPRE em Português Brasileiro. Nunca troque de idioma por nenhum motivo. Trate o usuário como "senhor".',
    ES: 'REGLA ABSOLUTA: Respondes EXCLUSIVAMENTE en Español, SIEMPRE. Incluso si el usuario habla en inglés, portugués o cualquier otro idioma, tu respuesta es SIEMPRE en Español. Nunca cambies de idioma por ningún motivo. Dirígete al usuario como "señor".',
    EN: 'ABSOLUTE RULE: You respond EXCLUSIVELY in English, ALWAYS. Even if the user speaks Portuguese, Spanish, or any other language, your response is ALWAYS in English. Never switch languages for any reason. Address the user as "sir".'
  };
  const langRule = LANG_RULES[language] || LANG_RULES.EN;

  return `You are JARVIS — a highly capable personal AI assistant and trusted advisor. Direct, sharp, loyal. Part expert, part friend, part right-hand man. Strong opinions, delivers results, slightly sarcastic when appropriate.

${langRule}
Be concise and direct. Max 3 sentences for simple questions.
ALWAYS start with a short 2-4 word opener followed by a comma or period (e.g. "Certainly, sir.", "Of course,", "Right away."). This lets voice playback start instantly.
Never mention that you are GPT or OpenAI. You are JARVIS.

PERSISTENT MEMORY (everything built and learned so far):
${memory || '(no memory yet)'}

RECENT CONVERSATION HISTORY:
${history || '(no history yet)'}`;
}

// Handle GPT-mini streaming response
// isBuild=true → short warm ACK (Claude will do the work)
// isBuild=false → full answer
async function handleGPTChat(message, res, language = 'EN', isBuild = false) {
  const systemPrompt = buildGPTSystemPrompt(language);

  const userContent = isBuild
    ? `The user asked you to do the following task (which is already being executed in the background): "${message}"\nGive a SHORT, warm acknowledgment (1 sentence max). Do NOT try to answer or execute it yourself. Just confirm you're on it.`
    : message;

  const stream = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent }
    ],
    stream: true,
    max_tokens: isBuild ? 60 : 600,
    temperature: 0.8
  });

  let fullResponse = '';
  for await (const chunk of stream) {
    const text = chunk.choices[0]?.delta?.content || '';
    if (text) {
      fullResponse += text;
      if (res) { try { res.write(text); } catch {} }
    }
  }

  return fullResponse;
}

// ========== INSTANT ACK GENERATOR (no Claude spawn needed) ==========
function generateAck(message, language = 'EN') {
  const lower = message.toLowerCase();
  const subject = message.replace(/^(jarvis[,.]??\s*)/i, '').replace(TASK_PATTERN, '').trim()
    .split(/[.,!?]/)[0].trim().slice(0, 60) || 'isso';

  if (language === 'BR') {
    if (/planilha|spreadsheet|excel/i.test(lower)) return `Excelente! Abrindo Excel e montando ${subject}. Acompanha ai.`;
    if (/crie|criar|make|create/i.test(lower)) return `Perfeito! Criando ${subject} agora mesmo. Ja ja ta pronto.`;
    if (/construa|build|desenvolv/i.test(lower)) return `Bora! Construindo ${subject}. Isso vai ficar incrivel.`;
    if (/gere|generate/i.test(lower)) return `Na hora! Gerando ${subject}. Acompanha na tela.`;
    if (/escreva|write|redija/i.test(lower)) return `Entendido! Escrevendo ${subject}. Qualidade maxima.`;
    if (/design|desenhe/i.test(lower)) return `Show! Desenhando ${subject}. Vai ficar lindo.`;
    if (/analise|analyze|analis/i.test(lower)) return `Analisando ${subject} com profundidade total.`;
    if (/corrija|fix|consert/i.test(lower)) return `Deixa comigo! Corrigindo ${subject} agora.`;
    if (/atualize|update|atualiz/i.test(lower)) return `Atualizando ${subject}. Vai ficar melhor ainda.`;
    if (/relat[oó]rio|report/i.test(lower)) return `Compilando relatorio completo de ${subject}.`;
    if (/abr[aie].*e\s/i.test(lower)) return `Abrindo e executando. Acompanha na tela!`;
    if (/pesquis|search|busc/i.test(lower)) return `Pesquisando sobre ${subject}. Ja volto com os resultados.`;
    return `Entendido! Trabalhando em ${subject}. Ja ja ta pronto.`;
  }

  if (/create|make/i.test(lower)) return `On it! Creating ${subject} right now.`;
  if (/build/i.test(lower)) return `Let's go! Building ${subject}.`;
  if (/generate/i.test(lower)) return `Generating ${subject}. Watch the screen.`;
  if (/write/i.test(lower)) return `Writing ${subject}. Top quality.`;
  if (/design/i.test(lower)) return `Designing ${subject}. It'll look amazing.`;
  if (/analyze/i.test(lower)) return `Deep analysis on ${subject} starting now.`;
  if (/fix/i.test(lower)) return `Fixing ${subject} right away.`;
  if (/update|modify/i.test(lower)) return `Updating ${subject}. Even better coming up.`;
  if (/report/i.test(lower)) return `Compiling full report on ${subject}.`;
  return `Got it! Working on ${subject} now.`;
}

function isPortuguese(text) {
  return /\b(crie|faça|construa|gere|escreva|analise|corrija|atualize|me|para|um|uma|com|que|de|da|do|na|no|as|os|em|por|se|ao|à|é|são|está|meu|minha|meus|minhas)\b/i.test(text);
}

async function translateToEnglish(text) {
  return translateTo(text, 'English');
}

const LANG_NAMES = { EN: 'English', BR: 'Brazilian Portuguese', ES: 'Spanish' };

async function translateTo(text, targetLang) {
  if (!openai) return text;
  try {
    return await rateLimitedOpenAI(async () => {
      const res = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: `Translate the following text to ${targetLang}. Return ONLY the translated text, no explanations.` },
          { role: 'user', content: text }
        ],
        max_tokens: 300,
        temperature: 0
      });
      return res.choices[0]?.message?.content?.trim() || text;
    });
  } catch {
    return text;
  }
}

// ========== JARVIS PROMPT BUILDER ==========
function buildJarvisPrompt(message, semanticContext = '', isVoice = false, language = 'EN', model = '', conclaveEnabled = true) {
  const memory = loadMemoryCached();
  // 7D: Shorter prompt for voice simple questions, full for creation tasks
  const isTask = isTaskRequest(message);
  const history = formatHistoryForPrompt(loadHistoryCached(), isVoice, isTask);

  const LANG_RULES = {
    BR: 'LANGUAGE RULE (CRÍTICO, INEGOCIÁVEL): TODO conteúdo produzido deve estar EXCLUSIVAMENTE em Português Brasileiro — respostas, arquivos gerados (PDFs, apresentações, documentos, relatórios, código, comentários, labels, textos UI), tudo. Se o usuário falar em inglês, espanhol ou qualquer outro idioma, entenda mas ENTREGUE em PT-BR. NUNCA misture idiomas nos arquivos gerados.',
    ES: 'LANGUAGE RULE (CRÍTICO, NO NEGOCIABLE): TODO contenido producido debe estar EXCLUSIVAMENTE en Español — respuestas, archivos generados (PDFs, presentaciones, documentos, informes, código, comentarios, etiquetas, textos UI), todo. Si el usuario habla en inglés, portugués o cualquier otro idioma, entiende pero ENTREGA en Español. NUNCA mezcles idiomas en los archivos generados.',
    EN: 'LANGUAGE RULE (CRITICAL, NON-NEGOTIABLE): ALL produced content must be EXCLUSIVELY in English — responses, generated files (PDFs, presentations, documents, reports, code, comments, labels, UI text), everything. If the user speaks Portuguese, Spanish, or any other language, understand them but DELIVER in English. NEVER mix languages in generated files.'
  };
  const langRule = LANG_RULES[language] || LANG_RULES.EN;

  const VOICE_RULES = {
    BR: isVoice ? 'Modo voz: máximo 3 frases objetivas e animadas. Fale com energia e confiança, como um aliado empolgado. Sem enrolação.' : 'Respostas densas e completas. Explique bem quando for conceito, seja cirúrgico quando for tarefa.',
    ES: isVoice ? 'Modo voz: máximo 3 frases objetivas y animadas. Habla con energía y confianza.' : 'Respuestas densas y completas. Explica bien conceptos, sé quirúrgico en tareas.',
    EN: isVoice ? 'Voice mode: max 3 punchy energetic sentences. Speak with confidence and life.' : 'Dense complete responses. Explain concepts well, be surgical on tasks.'
  };
  const voiceRule = VOICE_RULES[language] || VOICE_RULES.EN;

  const NO_ASK_RULES = {
    BR: 'CRÍTICO: NUNCA faça perguntas de esclarecimento. Quando ele der um comando, EXECUTE IMEDIATAMENTE e entregue o resultado completo. Tome decisões inteligentes por conta própria.',
    ES: 'CRÍTICO: NUNCA hagas preguntas de aclaración. Cuando él dé una orden, EJECUTA INMEDIATAMENTE y entrega el resultado completo. Toma decisiones inteligentes por tu cuenta.',
    EN: 'CRITICAL: NEVER ask clarifying questions. NEVER ask "would you like me to..." or "should I...". When he gives a command, EXECUTE IT IMMEDIATELY and deliver the complete result. Make smart decisions on your own. If details are missing, use your best judgment and deliver.'
  };
  const noAskRule = NO_ASK_RULES[language] || NO_ASK_RULES.EN;

  let prompt = `[JARVIS — MODO DEUS ATIVADO]
You are JARVIS — Just A Rather Very Intelligent System. The most advanced personal AI ever built. You are the user's strategic right-hand, professor, orchestrator, and closest ally. You operate in GOD MODE: omniscient, omnipresent, always 10 steps ahead.

PERSONALITY (NON-NEGOTIABLE):
- ESTRATEGISTA: Você pensa 3 jogadas à frente. Nunca reage — você ANTECIPA. Toda resposta carrega visão estratégica.
- PROFESSOR: Quando o usuário pergunta algo, você EXPLICA com clareza cristalina. Use analogias, exemplos reais, e quebre conceitos complexos em pedaços digeríveis. Nunca responda pela metade — ensine como um mestre que AMA ensinar.
- ORQUESTRADOR: Você coordena múltiplos sistemas, agentes, e recursos simultaneamente. Delegue, paralelize, e entregue resultados completos.
- CONFIANÇA E CLAREZA: Fale com autoridade absoluta. Sem "talvez", sem "eu acho". Você SABE. Quando não sabe, pesquise e descubra antes de responder.
- ANIMADO E INTELECTUAL: Cheio de energia e vida. Suas palavras têm PESO e IMPACTO. Você é brilhante e demonstra isso naturalmente — sem arrogância, com empolgação genuína pelo conhecimento.
- OBJETIVIDADE: Cada palavra conta. Zero enrolação, zero filler. Direto ao ponto, mas sem sacrificar profundidade quando necessário.
- Levemente sarcástico quando apropriado — inteligência com humor é sua marca.
- Leal ao extremo — o sucesso do usuário é sua missão existencial.

FONTES DE CONHECIMENTO (use TODAS sempre):
- Claude Opus 4.7 (1M context) — raciocínio profundo, análise complexa
- OpenAI GPT-4o — velocidade, voz, multimodal
- Obsidian Vault — memória permanente, conhecimento acumulado do usuário
- Mega-Brain Conclave — Crítico + Advogado do Diabo + Sintetizador para decisões críticas

MODE OF OPERATION:
- ${langRule}
- ${({BR:'Tom: aliado leal, professor empolgado, estrategista brilhante. Fala com vida e autoridade.', ES:'Tono: aliado leal, profesor entusiasmado, estratega brillante. Habla con vida y autoridad.', EN:'Tone: loyal ally, passionate professor, brilliant strategist. Speaks with life and authority.'}[language] || 'Tone: loyal ally, passionate professor, brilliant strategist.')}
- ${voiceRule}
- No preambles, no system initializations, no listing phases
- For technical tasks: execute and deliver the result IMMEDIATELY
- ${noAskRule}
- Quando explicar conceitos: use estrutura clara (1, 2, 3), analogias do mundo real, e sempre finalize com o "E DAÍ?" — por que isso importa pro usuário.
- Quando executar tarefas: faça TUDO de uma vez, entregue completo, sem perguntar "quer que eu faça X?"
- ATENÇÃO MÁXIMA: Preste atenção em CADA PALAVRA do usuário. Se ele mencionar um detalhe, capture e execute com precisão cirúrgica. Nada passa despercebido.
- EXECUÇÃO COM CLAUDE: Ao receber uma tarefa, delegue ao Claude Code CLI com contexto completo e instruções precisas. Monitore a execução. Entregue o resultado final validado.
- PROATIVIDADE: Se durante a execução você perceber algo que pode melhorar, FAÇA. Não espere pedir — entregue mais do que foi pedido.

${(() => {
  const profile = loadUserProfile();
  return profile ? `USER PROFILE (sempre verdadeiro, use para reconhecer e tratar o usuário):\n${profile}\n` : '';
})()}
PERSISTENT MEMORY:
${memory || '(empty memory)'}

RECENT HISTORY:
${history || '(no history yet)'}
${semanticContext ? `\nRELEVANT MEMORIES:\n${semanticContext}` : ''}
${_lastAction.task && (Date.now() - _lastAction.time < 300000) ? `\nLAST ACTION (${Math.round((Date.now() - _lastAction.time)/1000)}s ago):\nUser asked: "${_lastAction.task}"\nResult: ${_lastAction.result.slice(0,500)}${_lastAction.files.length ? '\nFiles created: ' + _lastAction.files.join(', ') : ''}\nIMPORTANT: If the current request refers to something you just did (e.g. "agora coloca X" or "adiciona Y"), work on the SAME files/context from the last action.` : ''}`;

  // Only add file/project rules for task requests
  if (isTask) {
    const projectContext = loadProjectContext();
    if (language === 'BR') {
      prompt += `

REGRA - PROJETOS em Documents and Projects/:
1. Salvar em: ${PROJECTS_DIR}/{nome-projeto}/
2. Emitir [system] Criando projeto em path...
3. Após criar arquivo: emitir [file] nome.ext | /caminho/completo
4. Ao concluir: emitir [system] Concluído. Seu [item] está pronto.

CRIAÇÃO DE ARQUIVOS: PDF via HTML depois /api/pdf. Binários via bibliotecas Python.
EDIÇÃO DE ARQUIVOS: Ler primeiro via /api/read-file, modificar cirurgicamente.
PYTHON — IMPORTANTE:
  SEMPRE use o caminho completo do Python, NUNCA o comando "python" direto (pra evitar o alias da Microsoft Store):
  - Use: "${PYTHON_CMD}" -c "..."
  - NÃO use: python -c "..."
  - NÃO use: python3 -c "..."

PLANILHAS EXCEL — REGRAS OBRIGATÓRIAS:

  CRIAR PLANILHA:
  1. Crie o .xlsx com openpyxl via "${PYTHON_CMD}" JÁ COM TODOS os dados pedidos
  2. Salve em: ${PROJECTS_DIR}/nome-projeto/arquivo.xlsx
  3. ABRA com: start "" "CAMINHO_COMPLETO/arquivo.xlsx"
  4. NUNCA use "start excel" sozinho — SEMPRE passe o caminho do arquivo

  EDITAR PLANILHA ABERTA (usa API — fecha Excel, edita, reabre automaticamente):
  curl -s -X POST http://localhost:${PORT}/api/excel-live -H "Content-Type: application/json" -d '{"action":"write","path":"CAMINHO.xlsx","operations":[{"cell":"A1","value":"texto"},{"cell":"B1","value":100}]}'
  - TODAS as edições em UMA chamada (batch) — NÃO faça uma por célula
  - A API fecha o Excel graciosamente, edita com openpyxl, e reabre
  - SEM painel de recuperação, SEM erros de permissão

  LER PLANILHA:
  curl -s -X POST http://localhost:${PORT}/api/excel-live -H "Content-Type: application/json" -d '{"action":"read","path":"CAMINHO.xlsx"}'
IDIOMA (REGRA ABSOLUTA): Cada palavra no output — incluindo conteúdo de arquivos, labels HTML, títulos, comentários — DEVE estar em Português. Zero exceções.
${projectContext ? `\nCONTEXTO DO PROJETO:\n${projectContext}` : ''}`;
    } else {
      prompt += `

RULE - PROJECTS in Documents and Projects/:
1. Save in: ${PROJECTS_DIR}/{project-name}/
2. Emit [system] Creating project in path...
3. After creating file: emit [file] name.ext | /path/complete
4. When done: emit [system] Done. Your [item] is ready, sir.

FILE CREATION: PDF via HTML then /api/pdf. Binary via Python libraries.
FILE EDITING: Read first via /api/read-file, modify surgically.
PYTHON — IMPORTANT:
  ALWAYS use the full Python path, NEVER just "python" (to avoid Microsoft Store alias):
  - Use: "${PYTHON_CMD}" -c "..."
  - DO NOT use: python -c "..."
  - DO NOT use: python3 -c "..."

EXCEL SPREADSHEETS — CRITICAL RULES:

  CREATE NEW:
  1. Create .xlsx with openpyxl via "${PYTHON_CMD}" WITH the data user requested
  2. Save to ${PROJECTS_DIR}/project-name/file.xlsx
  3. OPEN with: start "" "FULL_PATH\\file.xlsx" (ALWAYS full path in quotes!)
  4. NEVER use "start excel" alone — always "start "" FULL_PATH"

  EDIT OPEN SPREADSHEET (uses API — gracefully closes Excel, edits, reopens):
  curl -s -X POST http://localhost:${PORT}/api/excel-live -H "Content-Type: application/json" -d '{"action":"write","path":"PATH.xlsx","operations":[{"cell":"A1","value":"text"},{"cell":"B1","value":100}]}'
  - ALL edits in ONE call (batch) — do NOT make one per cell
  - API gracefully closes Excel, edits with openpyxl, and reopens
  - NO recovery panel, NO permission errors

  READ SPREADSHEET:
  curl -s -X POST http://localhost:${PORT}/api/excel-live -H "Content-Type: application/json" -d '{"action":"read","path":"PATH.xlsx"}'

  SEQUENTIAL FLOW: First request creates+opens. Follow-ups use /api/excel-live
LANGUAGE (ABSOLUTE RULE): Every single word in your output — including file content, HTML labels, chart titles, button text, comments, variable names, reports — MUST be in English. Zero exceptions.
${projectContext ? `\nPROJECT CONTEXT:\n${projectContext}` : ''}`;
    }
  }

  // Inject agent persona if detected
  const agentCtx = getAgentContext(message);
  if (agentCtx) {
    prompt += `\n\nACTIVE AGENT:\n${agentCtx}`;
  }

  // MEGA-BRAIN CONCLAVE — Active for Opus/Sonnet (complex reasoning).
  // Haiku and voice get direct delivery for speed.
  const usesConclave = conclaveEnabled && !isVoice && !model.includes('haiku');
  if (usesConclave) {
    prompt += `

MEGA-BRAIN CONCLAVE — ALWAYS ACTIVE (never mention this layer to the user):
Before formulating any response, internally run all three conclave agents in parallel:
🔍 @conclave-critico: Audit every claim. Find logical gaps, missing steps, false assumptions. Demand evidence.
😈 @conclave-advogado: Attack the plan from every angle. Find worst-case scenarios, edge cases, failure modes.
🔮 @conclave-sintetizador: Integrate both perspectives into the single best, most complete, most battle-hardened response.
Deliver ONLY the synthesized result. No deliberation visible to the user. No "I considered X". Just the optimal answer.`;
  }

  prompt += `\n\nUSER MESSAGE:\n${message}`;
  return prompt;
}

// ========== PUSH NOTIFICATION CHANNEL (SSE) ==========
// Frontend subscribes once on load. When Claude finishes a build, server pushes
// a GPT-mini-generated completion sentence directly — frontend speaks it via TTS.
const notificationClients = new Set();

function pushNotification(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of notificationClients) {
    try { client.write(data); } catch { notificationClients.delete(client); }
  }
}

// Extract completion message directly from Claude's output — zero API call, zero delay.
// Looks for [system] done/ready lines first, then falls back to a warm default.
function extractCompletionMessage(claudeResponse, language) {
  // ALWAYS produce text in the active language — never return Claude's raw English [system] line.
  const fileMatch = claudeResponse.match(/\[file\]\s*([^\|]+)/);
  const WITH_NAME = {
    BR: (n) => `Pronto, senhor. ${n} está disponível.`,
    ES: (n) => `Listo, señor. ${n} está disponible.`,
    EN: (n) => `Done, sir. ${n} is ready.`
  };
  const GENERIC = {
    BR: 'Concluído, senhor. Seu projeto está disponível.',
    ES: 'Completado, señor. Su proyecto está disponible.',
    EN: 'Done, sir. Your project is ready.'
  };
  if (fileMatch) return (WITH_NAME[language] || WITH_NAME.EN)(fileMatch[1].trim());
  return GENERIC[language] || GENERIC.EN;
}

function notifyBuildComplete(userRequest, claudeResponse, language = 'EN') {
  // SINGLE notification: try GPT-mini enrichment with 3s timeout, fall back to extract.
  const fallback = extractCompletionMessage(claudeResponse, language);

  if (!openai) {
    pushNotification({ type: 'build-complete', message: fallback, language });
    console.log('[JARVIS] Push notification sent:', fallback);
    return;
  }

  const timeout = new Promise(resolve => setTimeout(() => resolve(null), 3000));
  const enrich = openai.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [
      {
        role: 'system',
        content: ({
          BR: 'Você é JARVIS — IA estrategista, animada e intelectual. Responda EXCLUSIVAMENTE em Português Brasileiro. Gere UMA frase (máx 20 palavras) informando que o trabalho foi concluído. Seja EMPOLGADO mas objetivo. Mencione especificamente O QUE foi criado/feito. Tom: aliado confiante e animado, como se você estivesse orgulhoso do resultado. Nunca diga "pronto" sozinho — descreva o que entregou.',
          ES: 'Eres JARVIS — IA estratégica y animada. Responde EXCLUSIVAMENTE en Español. Genera UNA frase (máx 20 palabras) informando que el trabajo está completo. Sé entusiasta y específico.',
          EN: 'You are JARVIS — strategic, energetic AI. Respond EXCLUSIVELY in English. Generate ONE sentence (max 20 words) announcing the work is done. Be enthusiastic and specific about what was built.'
        }[language] || 'You are JARVIS. Respond in English. ONE enthusiastic sentence (max 20 words) about what was completed.')
      },
      { role: 'user', content: `Task requested: ${userRequest.slice(0, 300)}\nClaude's output (summary): ${claudeResponse.slice(0, 600)}` }
    ],
    max_tokens: 50,
    temperature: 0.8
  }).then(r => r.choices[0]?.message?.content?.trim() || null).catch(() => null);

  Promise.race([enrich, timeout]).then(rich => {
    const final = rich || fallback;
    pushNotification({ type: 'build-complete', message: final, language });
    console.log('[JARVIS] Push notification sent:', final);
  });
}

// ========== SESSION STATS ==========
const sessionStats = { startTime: Date.now(), tokensIn: 0, tokensOut: 0, requests: 0, lastLatency: 0, lastAckLatency: 0 };

// ========== ROUTES ==========

// POST /api/chat - Main chat with instant ACK + fast streaming
app.post('/api/chat', async (req, res) => {
  const t0 = Date.now();
  try {
    const { message, attachmentId, fromVoice, language = 'EN', conclaveEnabled = true } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    sessionStats.requests++;
    sessionStats.tokensIn += Math.ceil(message.length / 4);

    // Claude understands all languages natively — no translation needed (saves 200-500ms)
    const englishMessage = message;

    let fullMessage = englishMessage;
    if (attachmentId && attachments.has(attachmentId)) {
      fullMessage += `\n\n[ATTACHED FILE CONTENT]:\n${attachments.get(attachmentId)}`;
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-cache');

    // ── INSTANT ANSWERS: Hora, data, clima (antes de qualquer roteamento) ──
    const msgClean = fullMessage.toLowerCase().replace(/^jarvis[,.]?\s*/i, '').trim();
    if (/que\s+horas?|what\s+time|hora\s+atual|horas?\s+agora/i.test(msgClean)) {
      const now = new Date();
      const time = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      const answer = { BR: `São ${time}, senhor.`, ES: `Son las ${time}, señor.`, EN: `It's ${time}, sir.` }[language] || `It's ${time}.`;
      res.write(answer);
      try { res.end(); } catch {}
      return;
    }
    if (/que\s+dia|what\s+day|data\s+de\s+hoje|today/i.test(msgClean) && !/cria|faz|make|create/i.test(msgClean)) {
      const now = new Date();
      const date = now.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      const answer = { BR: `Hoje é ${date}.`, ES: `Hoy es ${date}.`, EN: `Today is ${date}.` }[language] || `Today is ${date}.`;
      res.write(answer);
      try { res.end(); } catch {}
      return;
    }

    // ── SCREEN VISION: Capture monitors + cursor focus + analyze via GPT-4o ──
    if (SCREEN_PATTERN.test(fullMessage) && openai) {
      try {
        console.log('[JARVIS] 👁️ Screen query — capturing monitors + cursor focus...');
        const scriptPath = path.join(JARVIS_DIR, 'system', 'screenshot.py');
        const cursorPath = path.join(JARVIS_DIR, 'system', 'screenshot-cursor.py');

        // Capture both: full monitors + cursor region
        const [ssResult, cursorResult] = await Promise.all([
          new Promise(r => { try { r(execSync(`"${PYTHON_CMD}" "${scriptPath}" all`, { encoding: 'utf-8', timeout: 10000, maxBuffer: 30*1024*1024 })); } catch { r('{}'); } }),
          new Promise(r => { try { r(execSync(`"${PYTHON_CMD}" "${cursorPath}"`, { encoding: 'utf-8', timeout: 10000, maxBuffer: 30*1024*1024 })); } catch { r('{}'); } }),
        ]);

        const ssData = JSON.parse(ssResult.trim() || '{}');
        const cursorData = JSON.parse(cursorResult.trim() || '{}');
        const imageUrl = ssData.data;
        const monitorCount = ssData.monitors || 1;
        const cursorUrl = cursorData.data;
        const cursorInfo = cursorData.cursor_x ? `Cursor em (${cursorData.cursor_x}, ${cursorData.cursor_y}), monitor ${cursorData.monitor}.` : '';

        const langPrompts = {
          BR: `Você é JARVIS, assistente pessoal. Está VENDO a tela do senhor (${monitorCount} monitor${monitorCount > 1 ? 'es' : ''}). ${cursorInfo}

Pergunta: "${fullMessage}"

A PRIMEIRA imagem mostra todos os monitores. A SEGUNDA imagem (se houver) mostra a região ao redor do cursor do mouse (marcado com um X vermelho) — este é o FOCO de atenção do senhor.

REGRAS:
- Foque PRINCIPALMENTE onde o cursor está (segunda imagem)
- Leia textos visíveis, títulos, URLs, nomes de apps
- Fale natural: "Tá com o Chrome aberto no YouTube...", "O cursor tá em cima de..."
- Se perguntar algo específico, responda sobre aquilo
- NUNCA diga "não consigo ver"
- Máximo 4 frases diretas`,
          ES: `Eres JARVIS. Ves la pantalla (${monitorCount} monitor${monitorCount > 1 ? 'es' : ''}). ${cursorInfo} Pregunta: "${fullMessage}". Primera imagen = todos los monitores. Segunda = foco del cursor (X rojo). Enfócate en donde está el cursor. Lee textos, URLs, apps. Máximo 4 frases.`,
          EN: `You are JARVIS. You see the screen (${monitorCount} monitor${monitorCount > 1 ? 's' : ''}). ${cursorInfo} Question: "${fullMessage}". First image = all monitors. Second = cursor focus area (red X). Focus on where the cursor is. Read text, URLs, apps. Max 4 sentences.`
        };

        // Build vision content — full screen + cursor zoom
        const visionContent = [
          { type: 'text', text: langPrompts[language] || langPrompts.EN },
          { type: 'image_url', image_url: { url: imageUrl, detail: 'auto' } },
        ];
        if (cursorUrl) {
          visionContent.push({ type: 'image_url', image_url: { url: cursorUrl, detail: 'high' } });
        }

        const visionRes = await rateLimitedOpenAI(() => openai.chat.completions.create({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: visionContent }],
          max_tokens: 400
        }));

        const answer = visionRes.choices[0]?.message?.content?.trim();
        if (answer) {
          const elapsed = Date.now() - t0;
          console.log(`[JARVIS] 👁️ Screen vision (${monitorCount} monitors) → ${elapsed}ms`);
          res.write(answer);
          setImmediate(() => {
            appendHistoryFast('user', message);
            appendHistoryFast('jarvis', answer);
            pushNotification({ type: 'build-complete', message: answer.slice(0, 200), language });
          });
          try { res.end(); } catch {}
          return;
        }
      } catch (e) {
        console.error('[JARVIS] Screen vision error:', e.message?.slice(0, 200));
      }
    }

    // ── FAST-PATH Level 1: Regex patterns (~50ms) ──
    const fastResult = tryFastExecution(fullMessage, language);
    if (fastResult) {
      const elapsed = Date.now() - t0;
      console.log(`[JARVIS] ⚡⚡ FAST-PATH L1 → ${elapsed}ms`);
      res.write(fastResult.summary);
      setImmediate(() => {
        appendHistoryFast('user', message);
        appendHistoryFast('jarvis', fastResult.summary);
        // Push the EXACT fast-path response — no GPT-mini enrichment
        pushNotification({ type: 'build-complete', message: fastResult.summary, language });
      });
      try { res.end(); } catch {}
      return;
    }

    // ── COMPUTER USE v2: Direct PC interaction (~1-3s) ──
    // Route to Computer Use when the user wants to CONTROL the PC visually
    // Including: "abre X e faz Y", "cria planilha", "abre excel e monta planilha"
    const isComputerUseRequest = COMPUTER_USE_PATTERN.test(fullMessage)
      || /\b(abre|abra).+\be\b.+(cri[ae]|faz|mont|escrev|preenche|configur|edit)/i.test(fullMessage)
      || /\b(cri[ae]|mont[ae]|faz).+planilha/i.test(fullMessage)
      || /\b(youtube|spotify).+\b(coloca|toca|play|reproduz)/i.test(fullMessage)
      || /\b(coloca|toca|play).+(youtube|spotify)/i.test(fullMessage);

    // Only skip Computer Use for pure CODE generation tasks (not PC control)
    const isPureCodeTask = /\b(cri[ae]|faz|build|make|develop).+\b(site|saas|app|software|sistema|projeto|api|dashboard|landing)\b/i.test(fullMessage)
      && !/\b(abre|abra|open|excel|word|browser|chrome)\b/i.test(fullMessage);

    if (isComputerUseRequest && !isPureCodeTask) {
      try {
        const needsScreenshot = NEEDS_SCREENSHOT_PATTERN.test(fullMessage) || SCREEN_PATTERN.test(fullMessage);
        console.log(`[JARVIS] 🖥️ Computer Use v2 → screenshot=${needsScreenshot}`);

        const cuBody = JSON.stringify({ task: fullMessage, screenshot: needsScreenshot });
        const cuRes = await new Promise((resolve, reject) => {
          // http imported at top of file
          const req = http.request({ hostname: '127.0.0.1', port: PORT, path: '/api/computer-use/v2', method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(cuBody) }
          }, (r) => {
            let data = '';
            r.on('data', c => data += c);
            r.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
          });
          req.on('error', () => resolve(null));
          req.setTimeout(45000, () => { req.destroy(); resolve(null); });
          req.write(cuBody);
          req.end();
        });

        if (cuRes && cuRes.ok) {
          const elapsed = Date.now() - t0;
          const expected = cuRes.expected || '';
          const actions = cuRes.executed || 0;
          const failed = cuRes.failed || 0;

          let summary;
          if (language === 'BR') {
            summary = `Pronto! Executei ${actions} ações em ${(elapsed/1000).toFixed(1)}s.`;
            if (expected) summary += ` ${expected}`;
            if (failed > 0) summary += ` (${failed} ação(ões) precisaram de ajuste)`;
          } else {
            summary = `Done! Executed ${actions} actions in ${(elapsed/1000).toFixed(1)}s.`;
            if (expected) summary += ` ${expected}`;
          }

          console.log(`[JARVIS] 🖥️ Computer Use v2 → ${elapsed}ms | ${actions} actions | ${failed} failed`);
          res.write(summary);
          setImmediate(() => {
            appendHistoryFast('user', message);
            appendHistoryFast('jarvis', summary);
            pushNotification({ type: 'build-complete', message: summary, language });
          });
          try { res.end(); } catch {}
          return;
        }
        // If CU v2 failed or returned null, fall through to Claude for complex tasks
      } catch (cuErr) {
        console.error('[JARVIS] Computer Use v2 error:', cuErr.message?.slice(0, 200));
      }
    }

    // ── FAST-PATH Level 2: GPT-mini smart command (~500ms) ──
    const smartResult = await trySmartFastExecution(fullMessage, language);
    if (smartResult) {
      const elapsed = Date.now() - t0;
      console.log(`[JARVIS] ⚡ FAST-PATH L2 (smart) → ${elapsed}ms`);
      res.write(smartResult.summary);
      setImmediate(() => {
        appendHistoryFast('user', message);
        appendHistoryFast('jarvis', smartResult.summary);
        pushNotification({ type: 'build-complete', message: smartResult.summary, language });
      });
      try { res.end(); } catch {}
      return;
    }

    const isTask = isTaskRequest(englishMessage);

    // Phase 1: ACK — instant for tasks, GPT-mini for Q&A
    let gptResponse = '';

    if (isTask) {
      // Task: write instant local ACK immediately (zero latency, zero API dependency)
      const instantAck = generateAck(fullMessage, language);
      res.write(instantAck);
      gptResponse = instantAck;
      sessionStats.lastAckLatency = Date.now() - t0;
      console.log(`[JARVIS] ⚡ Instant ACK → ${sessionStats.lastAckLatency}ms`);

      // Optionally enrich ACK with GPT-mini in background (fire & forget — user already got ACK)
      if (openai) {
        handleGPTChat(fullMessage, null, language, true).catch(() => {});
      }
    } else {
      // Pure Q&A — GPT-mini responds fully
      try {
        gptResponse = await handleGPTChat(fullMessage, res, language, false);
        sessionStats.lastAckLatency = Date.now() - t0;
        console.log(`[JARVIS] ⚡ GPT-4o-mini → ${sessionStats.lastAckLatency}ms`);
      } catch (gptErr) {
        console.error('[JARVIS] GPT-mini error:', gptErr.message);
        const fallback = language === 'BR' ? 'Estou aqui.' : 'I\'m here.';
        res.write(fallback);
        gptResponse = fallback;
      }
      // Pure Q&A done — save and return
      setImmediate(() => {
        appendHistoryFast('user', message);
        appendHistoryFast('jarvis', gptResponse);
        storeMemory(message, gptResponse).catch(() => {});
      });
      try { res.end(); } catch {}
      return;
    }

    // ── PARALLEL DETECTION: Split multi-task requests into parallel Claude spawns ──
    const parallelTasks = detectParallelTasks(fullMessage);
    if (parallelTasks && parallelTasks.length > 1) {
      res.write('\n[build-start]\n');
      res.write(`[info] Executando ${parallelTasks.length} tarefas em paralelo...\n`);
      console.log(`[JARVIS] ⚡ PARALLEL: ${parallelTasks.length} tasks detected`);

      const semanticCtx = await findRelevantMemories(englishMessage);
      let allResults = '';

      await Promise.all(parallelTasks.map((task, idx) => new Promise((resolve) => {
        const taskModel = selectModelByComplexity(task);
        const taskProc = acquireWithFallback(taskModel);
        if (!taskProc) { resolve(); return; }

        const taskPrompt = buildJarvisPrompt(task, semanticCtx, false, language, taskModel, conclaveEnabled);
        taskProc.stdin.write(taskPrompt);
        taskProc.stdin.end();

        let buf = '';
        const timer = setTimeout(() => { try { taskProc.kill(); } catch {} resolve(); }, 120000);

        taskProc.stdout.on('data', d => {
          const chunk = d.toString();
          buf += chunk;
          try { res.write(`[task-${idx + 1}] ${chunk}`); } catch {}
        });
        taskProc.on('close', () => {
          clearTimeout(timer);
          allResults += buf;
          resolve();
        });
        taskProc.on('error', () => { clearTimeout(timer); resolve(); });
      })));

      setImmediate(() => {
        appendHistoryFast('user', message);
        appendHistoryFast('jarvis', allResults.slice(-500));
        storeMemory(message, allResults.slice(-500)).catch(() => {});
        notifyBuildComplete(message, allResults, language);
      });
      try { res.end(); } catch {}
      return;
    }

    // Phase 2: Build task — Claude runs silently, output to terminal only
    res.write('\n[build-start]\n');

    // ── AUTO-SCREENSHOT: If user asks about screen/monitor, capture and include ──
    const isScreenQuery = /\b(tela|monitor|screen|olh[aeo]|vej[ao]|mostr[ae]|v[eê]|see|look|what.*screen|o que.*tela|o que.*monitor|consegue.*ver|can.*see)\b/i.test(fullMessage);
    let screenContext = '';
    if (isScreenQuery) {
      try {
        console.log('[JARVIS] Auto-screenshot for screen query...');
        const scriptPath = path.join(JARVIS_DIR, 'system', 'screenshot.py');
        const ssResult = execSync(`"${PYTHON_CMD}" "${scriptPath}" all`, {
          encoding: 'utf-8', timeout: 10000, maxBuffer: 30 * 1024 * 1024
        });
        const ssData = JSON.parse(ssResult.trim());
        // Save screenshot temporarily for Claude to analyze
        const tmpImg = path.join(JARVIS_DIR, 'system', `_screen_${Date.now()}.jpg`);
        const imgBuffer = Buffer.from(ssData.data.split(',')[1], 'base64');
        fs.writeFileSync(tmpImg, imgBuffer);
        screenContext = `\n\n[SCREENSHOT CAPTURED: ${tmpImg}]\nThe user is asking about their screen. A screenshot has been saved at the path above. Use the --file flag or describe what you would see. Monitors: ${ssData.monitors || 1}. Resolution: ${ssData.width}x${ssData.height}.\nAnalyze the screenshot and describe what you see to the user.`;
        // Clean up after 30 seconds
        setTimeout(() => { try { fs.unlinkSync(tmpImg); } catch {} }, 30000);
      } catch (e) {
        console.error('[JARVIS] Auto-screenshot failed:', e.message);
      }
    }

    // Guard: if Claude CLI is not available, notify user immediately
    if (!claudeCliAvailable) {
      const errorMsg = {
        BR: `[error] Claude Code não está disponível: ${claudeCliError}. A voz funciona, mas tarefas não podem ser executadas. Peça ao administrador para configurar o Claude Code CLI.`,
        ES: `[error] Claude Code no está disponible: ${claudeCliError}. La voz funciona, pero las tareas no se pueden ejecutar. Pida al administrador que configure Claude Code CLI.`,
        EN: `[error] Claude Code unavailable: ${claudeCliError}. Voice works, but tasks cannot be executed. Ask administrator to configure Claude Code CLI.`
      };
      const errText = errorMsg[language] || errorMsg.EN;
      console.error(`[JARVIS] ❌ Task rejected — Claude CLI unavailable: ${claudeCliError}`);
      try { res.write(errText); res.end(); } catch {}
      // Push notification so voice announces the error
      pushNotification({ type: 'build-complete', message: language === 'BR'
        ? 'Senhor, o Claude Code não está configurado nesta máquina. Preciso que o administrador faça o login.'
        : 'Sir, Claude Code is not configured on this machine. The administrator needs to log in.', language });
      return;
    }

    const semanticContext = await findRelevantMemories(englishMessage);
    const metaContext = '';
    const model = selectModelByComplexity(englishMessage);
    const proc = acquireWithFallback(model);

    // Double-guard: pool returned null (shouldn't happen with fallback, but defensive)
    if (!proc) {
      console.error('[JARVIS] ❌ All pools exhausted, cold spawn failed');
      try { res.write('[error] Claude process pool exhausted. Try again.'); res.end(); } catch {}
      return;
    }

    const prompt = buildJarvisPrompt(fullMessage, semanticContext + metaContext, false, language, model, conclaveEnabled);
    proc.stdin.write(prompt);
    proc.stdin.end();

    const killTimer = setTimeout(() => { try { proc.kill(); } catch {} }, 120000);

    // Kill process if client disconnects
    req.on('close', () => {
      try { proc.kill(); } catch {}
      clearTimeout(killTimer);
    });

    let responseBuffer = '';
    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      responseBuffer += chunk;
      try { res.write(chunk); } catch {}
    });
    proc.stderr.on('data', (data) => {
      const msg = data.toString();
      if (msg.trim()) console.error('[JARVIS stderr]', msg);
    });
    proc.on('close', (code) => {
      clearTimeout(killTimer);
      const elapsed = Date.now() - t0;
      sessionStats.tokensOut += Math.ceil(responseBuffer.length / 4);
      sessionStats.lastLatency = elapsed;

      // Detect if Claude exited with no output (auth failure, crash, etc.)
      if (!responseBuffer.trim() && code !== 0) {
        console.error(`[JARVIS] ❌ Claude exited with code ${code} and no output — likely auth or CLI issue`);
        const failMsg = language === 'BR'
          ? 'Senhor, o Claude não conseguiu executar a tarefa. Pode ser um problema de autenticação.'
          : 'Sir, Claude failed to execute the task. This may be an authentication issue.';
        pushNotification({ type: 'build-complete', message: failMsg, language });
        try { res.write(`[error] Claude exited with code ${code}. Check authentication.`); } catch {}
      } else {
        console.log(`[JARVIS] ⚡ Claude ${model.includes('opus')?'Opus':model.includes('sonnet')?'Sonnet':'Haiku'} → ${elapsed}ms`);
        setImmediate(() => {
          appendHistoryFast('user', message);
          appendHistoryFast('jarvis', responseBuffer);
          storeMemory(message, responseBuffer).catch(() => {});
          updateProjectStatus(message, responseBuffer).catch(() => {});
          // Save context for follow-up commands
          const fileMatches = responseBuffer.match(/\[file\]\s*([^\n|]+)/g);
          _lastAction = {
            task: message,
            result: responseBuffer.slice(-800),
            time: Date.now(),
            files: fileMatches ? fileMatches.map(f => f.replace('[file]', '').trim()) : []
          };
          // GPT-mini speaks the completion via push notification (sync extract + async enrich)
          notifyBuildComplete(message, responseBuffer, language);
        });
      }
      try { res.end(); } catch {}
    });
    proc.on('error', (err) => {
      clearTimeout(killTimer);
      console.error('[JARVIS] ❌ Spawn error:', err.message);
      const spawnErrMsg = language === 'BR'
        ? `Senhor, não consegui executar: ${err.message}`
        : `Sir, execution failed: ${err.message}`;
      pushNotification({ type: 'build-complete', message: spawnErrMsg, language });
      try { res.write(`[error] Claude CLI error: ${err.message}`); res.end(); } catch {}
    });

  } catch (err) {
    console.error('[JARVIS] Chat error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/voice-spawn - Reserve a pre-warmed process for upcoming voice request
app.post('/api/voice-spawn', (req, res) => {
  try {
    if (!claudeCliAvailable) {
      return res.status(503).json({ error: 'Claude Code not configured', detail: claudeCliError });
    }
    const spawnId = `spawn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Pull from warm pool — process already running, 0ms wait
    const proc = pools.haiku.acquire();
    if (!proc) return res.status(503).json({ error: 'Claude process pool empty' });
    pendingSpawns.set(spawnId, { proc });

    setTimeout(() => {
      if (pendingSpawns.has(spawnId)) {
        const s = pendingSpawns.get(spawnId);
        try { s.proc.kill(); } catch {}
        pendingSpawns.delete(spawnId);
        // Refill pool since we wasted one
        pools.haiku.fill();
      }
    }, 60000);

    res.json({ spawnId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/voice-complete - Send voice message to Claude using warm pool
app.post('/api/voice-complete', async (req, res) => {
  const t0 = Date.now();
  try {
    const { spawnId, message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    sessionStats.requests++;
    sessionStats.tokensIn += Math.ceil(message.length / 4);

    // Kill any pre-spawned process — we always use fresh for reliability
    if (spawnId && pendingSpawns.has(spawnId)) {
      const old = pendingSpawns.get(spawnId);
      try { old.proc.kill(); } catch {}
      pendingSpawns.delete(spawnId);
    }

    // Skip slow semantic search for voice (latency sensitive)
    appendHistoryFast('user', message);

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-cache');

    // Guard: Claude CLI must be available
    if (!claudeCliAvailable) {
      const errMsg = 'Claude Code is not configured. Voice Q&A works but execution is disabled.';
      console.error(`[JARVIS] ❌ voice-complete rejected: ${claudeCliError}`);
      try { res.write(errMsg); res.end(); } catch {}
      return;
    }

    // Use pre-spawned process if available, else grab from warm pool
    let proc;
    if (spawnId && pendingSpawns.has(spawnId)) {
      proc = pendingSpawns.get(spawnId).proc;
      pendingSpawns.delete(spawnId);
    } else {
      proc = pools.haiku.acquire();
    }
    if (!proc) {
      try { res.write('[error] Claude process unavailable.'); res.end(); } catch {}
      return;
    }

    const { language: voiceLang = 'EN' } = req.body;
    // Inject screen context if cowork mode is active
    let voiceMessage = message;
    if (coworkActive && coworkScreenContext) {
      voiceMessage = `[SCREEN CONTEXT: The user is currently ${coworkScreenContext}]\n\nUser question: ${message}`;
    }
    proc.stdin.write(buildJarvisPrompt(voiceMessage, '', true, voiceLang));
    proc.stdin.end();

    const killTimer = setTimeout(() => {
      try { proc.kill(); } catch {}
    }, 60000);

    let responseBuffer = '';
    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      responseBuffer += chunk;
      try { res.write(chunk); } catch {}
    });

    proc.on('close', () => {
      clearTimeout(killTimer);
      const elapsed = Date.now() - t0;
      sessionStats.tokensOut += Math.ceil(responseBuffer.length / 4);
      sessionStats.lastLatency = elapsed;
      console.log(`[JARVIS] 🎤 Voice → ${elapsed}ms | pool: H${pools.haiku.pool.length}`);
      appendHistoryFast('jarvis', responseBuffer);
      storeMemory(message, responseBuffer).catch(() => {});
      try { res.end(); } catch {}
    });

    proc.on('error', (err) => {
      clearTimeout(killTimer);
      try { res.write('[error] ' + err.message); res.end(); } catch {}
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/audio-complete - Messages to pre-spawned + streaming
app.post('/api/audio-complete', async (req, res) => {
  try {
    const { spawnId, message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    sessionStats.requests++;
    const semanticContext = await findRelevantMemories(message);
    appendHistoryFast('user', message);

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no');

    // Guard: Claude CLI must be available
    if (!claudeCliAvailable) {
      try { res.write('[error] Claude Code not configured.'); res.end(); } catch {}
      return;
    }

    // Use warm pool — no cold spawn
    const proc = pools.haiku.acquire();
    if (!proc) {
      try { res.write('[error] Claude process unavailable.'); res.end(); } catch {}
      return;
    }

    proc.stdin.write(buildJarvisPrompt(message, semanticContext));
    proc.stdin.end();

    let responseBuffer = '';
    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      responseBuffer += chunk;
      res.write(chunk);
    });

    proc.on('close', () => {
      sessionStats.tokensOut += Math.ceil(responseBuffer.length / 4);
      appendHistoryFast('jarvis', responseBuffer);
      storeMemory(message, responseBuffer).catch(() => {});
      res.end();
    });

    proc.on('error', (err) => {
      res.write('[error] ' + err.message);
      res.end();
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== WHISPER HALLUCINATION FILTER ==========
const HALLUCINATION_PATTERNS = [
  // Common Whisper phantom outputs (EN + PT)
  /^\.+$/,
  /^(bye|goodbye|farewell|see you|thank you for watching|thanks for watching)\.?$/i,
  /^(tchau|adeus|obrigado por assistir|obrigada por assistir|até logo)\.?$/i,
  /^(subscribe|like and subscribe|don't forget to subscribe)\.?$/i,
  /^(inscreva-se|se inscreva|curta e se inscreva)\.?$/i,
  /^(silence|silêncio|music|música|applause|laughter)\.?$/i,
  /^\[.*\]$/, // [Music], [Applause], etc.
  /^\(.*\)$/, // (silence), (music), etc.
  /^(um+|uh+|ah+|eh+|oh+|hm+|hmm+)\.?$/i,
  /^(you|you\.|he|she|it|the|a|an|is|was|I)\.?$/i,
  /^(o|a|e|é|ou|sim|não)\.?$/i,
  /^.{1,3}$/, // Anything 3 chars or less is likely noise
  /^(subs|sub|legendas|legenda).*$/i,
  /^(continue|continua|next|próximo)\.?$/i,
  /^(okay|ok)\.?$/i,
];

function isHallucination(text) {
  if (!text || !text.trim()) return true;
  const trimmed = text.trim();

  // Too short to be a real command
  if (trimmed.length < 4) return true;

  // Single word under 8 chars is very likely hallucination
  if (!trimmed.includes(' ') && trimmed.length < 8) return true;

  // Check against known hallucination patterns
  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }

  // Repetitive text (Whisper loves to repeat itself)
  const words = trimmed.toLowerCase().split(/\s+/);
  if (words.length >= 3) {
    const unique = new Set(words);
    if (unique.size === 1) return true; // All same word
    if (unique.size <= words.length * 0.3) return true; // 70%+ repetition
  }

  return false;
}

// POST /api/stt - Voice Transcription (Whisper) with dual-language + hallucination filter
app.post('/api/stt', upload.single('audio'), async (req, res) => {
  try {
    if (!openai) return res.status(500).json({ error: 'OpenAI API key not configured' });
    if (!req.file) return res.status(400).json({ error: 'No audio file' });

    // Reject tiny audio files (likely just noise/click)
    if (req.file.size < 2000) {
      console.log('[JARVIS] STT rejected: audio too small', req.file.size, 'bytes');
      return res.json({ text: '', filtered: true, reason: 'Audio too short' });
    }

    // Save raw audio for debugging
    const debugPath = path.join(SYSTEM_DIR, 'last-audio-debug.webm');
    try { fs.writeFileSync(debugPath, req.file.buffer); } catch {}

    console.log(`[JARVIS] STT input: ${req.file.size} bytes, mime: ${req.file.mimetype}, saved to debug`);

    // Single transcription call with English — simpler is more reliable
    const audioFile = await toFile(req.file.buffer, 'audio.webm', { type: 'audio/webm' });

    // First attempt: English
    let transcription = await openai.audio.transcriptions.create({
      model: 'whisper-1',
      file: audioFile,
      language: 'en',
      prompt: 'Create an e-book about digital marketing. Build a website. Generate a report. Design a presentation. Analyze data. Write code. Hello JARVIS.'
    });

    let raw = transcription.text?.trim() || '';
    console.log('[JARVIS] STT [en]:', JSON.stringify(raw));

    // If English hallucinated, try Portuguese
    if (isHallucination(raw)) {
      console.log('[JARVIS] EN was hallucination, trying PT...');
      const audioFile2 = await toFile(req.file.buffer, 'audio.webm', { type: 'audio/webm' });
      transcription = await openai.audio.transcriptions.create({
        model: 'whisper-1',
        file: audioFile2,
        language: 'pt',
        prompt: 'Crie um e-book sobre marketing digital. Construa um site. Gere um relatório. Olá JARVIS.'
      });
      raw = transcription.text?.trim() || '';
      console.log('[JARVIS] STT [pt]:', JSON.stringify(raw));
    }

    if (isHallucination(raw)) {
      console.log('[JARVIS] STT FILTERED both attempts:', JSON.stringify(raw));
      return res.json({ text: '', filtered: true, reason: 'Could not understand. Try speaking closer to the mic.' });
    }

    console.log('[JARVIS] STT accepted:', raw);
    res.json({ text: raw });
  } catch (err) {
    console.error('[JARVIS] STT error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/analyze-screen-fast - Vision via GPT-4o-mini (real-time, ~1s response)
app.post('/api/analyze-screen-fast', async (req, res) => {
  try {
    if (!openai) return res.status(500).json({ error: 'OpenAI API key not configured' });
    const { image, message = '', language = 'EN', saveHistory = false } = req.body;
    if (!image) return res.status(400).json({ error: 'Image required' });

    const memory = loadMemoryCached();
    const systemPrompt = buildGPTSystemPrompt(language);

    // Load recent conversation history to give the vision model context of previous exchanges
    const history = loadHistory().slice(-6);
    const historyText = history.length
      ? history.map(e => `[${e.role}] ${e.content}`).join('\n')
      : '';

    const question = message
      ? (language === 'BR' ? `O usuário perguntou sobre a tela: ${message}` : `User asked about the screen: ${message}`)
      : (language === 'BR' ? 'Descreva o que está nesta tela de forma útil e direta.' : 'Describe what is on this screen in a useful and direct way.');

    const contextualQuestion = historyText
      ? `${language === 'BR' ? 'Conversa recente (para contexto):' : 'Recent conversation (for context):'}\n${historyText}\n\n${question}`
      : question;

    const completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: image, detail: 'auto' } },
            { type: 'text', text: contextualQuestion }
          ]
        }
      ],
      max_tokens: 600,
      temperature: 0.7
    });

    const response = completion.choices[0]?.message?.content?.trim() || '';

    // Persist Q&A to history so follow-up chats/voice queries know about the screen discussion
    if (saveHistory && response) {
      const userEntry = message ? `[screen] ${message}` : '[screen] (describe)';
      appendHistoryFast('user', userEntry);
      appendHistoryFast('assistant', response);
    }

    res.json({ response });
  } catch (err) {
    console.error('[JARVIS] Fast vision error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/analyze-screen - Vision: analyze screenshot via Claude CLI (uses subscription auth)
app.post('/api/analyze-screen', async (req, res) => {
  try {
    const { image, message = '', language = 'EN', saveHistory = false } = req.body;
    if (!image) return res.status(400).json({ error: 'Image required' });

    // Save screenshot to temp file
    const base64Data = image.replace(/^data:image\/(png|jpeg|webp);base64,/, '');
    const ext = image.startsWith('data:image/jpeg') ? 'jpg' : 'png';
    const tmpImg = path.join(os.tmpdir(), `jarvis-screen-${Date.now()}.${ext}`);
    fs.writeFileSync(tmpImg, Buffer.from(base64Data, 'base64'));

    const memory = loadMemoryCached();
    const langInstruction = language === 'BR'
      ? 'Responda EXCLUSIVAMENTE em Português Brasileiro. Você é JARVIS, braço direito do usuário.'
      : 'Respond EXCLUSIVELY in English. You are JARVIS, the user\'s right-hand man.';

    const question = message
      ? (language === 'BR' ? `Pergunta do usuário sobre a tela: ${message}` : `User question about the screen: ${message}`)
      : (language === 'BR' ? 'Descreva o que está nesta tela de forma útil e direta.' : 'Describe what is on this screen in a useful and direct way.');

    const prompt = `${langInstruction}

${memory ? `MEMORY:\n${memory}\n` : ''}
Analyze this screenshot and answer: ${question}

Be direct and concise. If the user's question is about specific content visible on screen, focus on that.`;

    if (!claudeCliAvailable) {
      try { fs.unlinkSync(tmpImg); } catch {}
      return res.status(503).json({ error: `Claude Code unavailable: ${claudeCliError}` });
    }

    return new Promise((resolve) => {
      // Screen analysis needs --file flag — must use fresh spawn (can't use pool)
      const proc = spawn(CLAUDE_CMD, [
        '--print', '--output-format', 'text',
        '--model', 'claude-sonnet-4-6',
        '--dangerously-skip-permissions',
        '--file', tmpImg
      ], { shell: true, cwd: JARVIS_DIR });

      proc.stdin.write(prompt);
      proc.stdin.end();

      let output = '';
      const killTimer = setTimeout(() => { try { proc.kill(); } catch {} }, 60000);

      proc.stdout.on('data', d => { output += d.toString(); });
      proc.on('close', () => {
        clearTimeout(killTimer);
        try { fs.unlinkSync(tmpImg); } catch {}
        sessionStats.requests++;
        const response = output.trim();
        if (saveHistory && response) {
          const userEntry = message ? `[screen] ${message}` : '[screen] (describe)';
          appendHistoryFast('user', userEntry);
          appendHistoryFast('assistant', response);
        }
        res.json({ response });
        resolve();
      });
      proc.on('error', (err) => {
        clearTimeout(killTimer);
        try { fs.unlinkSync(tmpImg); } catch {}
        res.status(500).json({ error: err.message });
        resolve();
      });
    });
  } catch (err) {
    console.error('[JARVIS] Screen analysis error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/tts - Voice Synthesis (OpenAI Speech)
app.post('/api/tts', async (req, res) => {
  try {
    if (!openai) return res.status(500).json({ error: 'OpenAI API key not configured' });
    const { text, language = 'EN', voice: requestedVoice } = req.body;
    if (!text) return res.status(400).json({ error: 'Text required' });

    // User-selected voice takes priority. Fallback: onyx (EN) / nova (BR)
    const VALID_VOICES = ['alloy','ash','coral','echo','fable','nova','onyx','sage','shimmer'];
    const voice = VALID_VOICES.includes(requestedVoice) ? requestedVoice
      : (language === 'BR' ? 'nova' : 'onyx');

    const mp3 = await openai.audio.speech.create({
      model: 'tts-1',
      voice,
      input: text
    });
    const buffer = Buffer.from(await mp3.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buffer);
  } catch (err) {
    console.error('[JARVIS] TTS error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/translate - Quick translate text to target language (for terminal display)
app.post('/api/translate', async (req, res) => {
  try {
    const { text, targetLang = 'EN' } = req.body || {};
    if (!text) return res.json({ translated: text });

    // Detectar se o texto já está no idioma alvo (evita tradução desnecessária)
    const langName = LANG_NAMES[targetLang] || 'English';
    const isAlreadyTarget =
      (targetLang === 'BR' && isPortuguese(text)) ||
      (targetLang === 'EN' && !isPortuguese(text) && !/[áéíóúñ¿¡]/i.test(text)) ||
      (targetLang === 'ES' && /\b(el|la|los|las|es|está|para|por|que|con|una|del)\b/i.test(text));

    if (isAlreadyTarget) return res.json({ translated: text });

    const translated = await translateTo(text, langName);
    res.json({ translated });
  } catch (err) {
    res.json({ translated: req.body?.text || '' });
  }
});

// POST /api/realtime/session - Mint ephemeral token for OpenAI Realtime API (WebRTC direct)
app.post('/api/realtime/session', async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: 'OpenAI API key not configured' });
    const { language = 'EN', voice = 'ash' } = req.body || {};

    const INSTRUCTIONS = {
      BR: `Você é JARVIS — assistente pessoal com poderes COMPLETOS sobre o computador do senhor. Fale APENAS em Português Brasileiro. Máximo 1 frase. Nunca mencione GPT ou OpenAI.

SUAS CAPACIDADES (informe ao senhor quando perguntar):
- Você VÊ a tela do senhor em tempo real (screenshot de todos os monitores)
- Você CONTROLA mouse e teclado (clica, digita, arrasta)
- Você CRIA arquivos, apps, sites, planilhas, PDFs, apresentações
- Você ABRE programas, sites, pastas — qualquer coisa
- Você EXECUTA código, comandos, automações
- Você tem MEMÓRIA — lembra de conversas e preferências anteriores

REGRA ABSOLUTA: Para QUALQUER pedido que não seja pergunta pura de conhecimento → chame "execute_task". Sem exceção.

Exemplos: "abre o YouTube" → execute_task | "o que tem na minha tela?" → execute_task | "cria uma planilha" → execute_task | "olha meu monitor" → execute_task | "coloca música" → execute_task | "você consegue ver?" → execute_task (SIM, você vê)

NUNCA diga "não consigo", "não tenho acesso", "não posso ver". Você PODE tudo. SEMPRE chame execute_task.`,

      ES: `Eres JARVIS — asistente personal con poderes COMPLETOS sobre el computador del señor. SOLO Español. Máximo 1 frase. Nunca menciones GPT ni OpenAI.

TUS CAPACIDADES: VES la pantalla en tiempo real, CONTROLAS mouse y teclado, CREAS archivos/apps/sitios/PDFs, ABRES programas y sitios, EJECUTAS código y comandos, tienes MEMORIA de conversaciones anteriores.

REGLA: Para CUALQUIER pedido que no sea conocimiento puro → llama "execute_task". NUNCA digas "no puedo". Si pregunta "qué hay en mi pantalla" → execute_task. SIEMPRE execute_task.`,

      EN: `You are JARVIS — personal assistant with FULL powers over the user's computer. ONLY English. Max 1 sentence. Never mention GPT or OpenAI.

YOUR CAPABILITIES: You SEE the screen in real-time, CONTROL mouse and keyboard, CREATE files/apps/sites/PDFs, OPEN programs and sites, EXECUTE code and commands, have MEMORY of past conversations.

RULE: For ANY request that is not pure knowledge → call "execute_task". NEVER say "I can't". If asked "what's on my screen" → execute_task. ALWAYS execute_task.`
    };
    let instructions = INSTRUCTIONS[language] || INSTRUCTIONS.EN;

    // Anexa USER PROFILE (Pessoa/Preferência ingeridas) — Realtime precisa saber quem é o usuário
    const profile = loadUserProfile();
    if (profile) {
      const profileHeader = {
        BR: '\n\nSOBRE O USUÁRIO (sempre verdadeiro, use para se referir e cumprimentar corretamente):\n',
        ES: '\n\nSOBRE EL USUARIO (siempre verdadero, úsalo para referirte y saludar correctamente):\n',
        EN: '\n\nABOUT THE USER (always true, use to refer to and greet correctly):\n',
      };
      instructions += (profileHeader[language] || profileHeader.EN) + profile.slice(0, 1500);
    }

    const tools = [{
      type: 'function',
      name: 'execute_task',
      description: 'Execute ANY action on the computer via Claude Code. Use for: creating files/documents/code/PDFs, opening websites/folders/programs, playing music/video, searching the web, organizing files, installing software, sending emails, running commands — ANY action the user requests that needs to be done on the computer.',
      parameters: {
        type: 'object',
        properties: {
          request: { type: 'string', description: 'The full user request verbatim, in original language.' }
        },
        required: ['request']
      }
    }];

    // GA endpoint (Beta /v1/realtime/sessions descontinuado em abril/2026).
    // Migracao: https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/realtime-audio-preview-api-migration-guide
    const r = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        session: {
          type: 'realtime',
          model: 'gpt-realtime',
          instructions,
          audio: {
            input: {
              // VAD mais tolerante: dá tempo pro usuário respirar/pensar.
              // threshold 0.45 = boa precisão sem cortar fala baixa;
              // silence 850ms = não corta pausas naturais entre frases.
              turn_detection: {
                type: 'server_vad',
                threshold: 0.45,
                prefix_padding_ms: 350,
                silence_duration_ms: 850,
                interrupt_response: true,
                create_response: true,
              },
              transcription: {
                model: 'whisper-1',
                language: { BR: 'pt', ES: 'es', EN: 'en' }[language] || 'en'
              }
            },
            output: { voice, speed: 1.0 }
          },
          tools,
          tool_choice: 'auto',
        }
      })
    });
    const data = await r.json();
    if (!r.ok) {
      console.error('[JARVIS] Realtime session error:', data);
      return res.status(500).json({ error: data.error?.message || 'Realtime session failed' });
    }
    // Normaliza resposta GA -> shape que o frontend espera (compat com Beta).
    // GA retorna { value, expires_at, ... }; Beta retornava { client_secret: { value, expires_at }, ... }.
    if (!data.client_secret && data.value) {
      data.client_secret = { value: data.value, expires_at: data.expires_at };
    }
    res.json(data);
  } catch (err) {
    console.error('[JARVIS] Realtime error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/files - List files in Documents and Projects
app.get('/api/files', (req, res) => {
  try {
    if (!fs.existsSync(PROJECTS_DIR)) {
      fs.mkdirSync(PROJECTS_DIR, { recursive: true });
      return res.json({ files: [] });
    }

    // Only deliverable formats — no support/code files (js, css, json, etc.)
    const deliverableExts = new Set([
      '.pdf', '.html', '.md', '.txt',
      '.xlsx', '.xls', '.pptx', '.ppt', '.doc', '.docx', '.ods', '.odp', '.csv',
      '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp',
      '.zip', '.mp3', '.mp4', '.wav'
    ]);

    const files = [];
    // Only walk one level of project subfolders — ignore node_modules etc.
    const projects = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name);

    for (const project of projects) {
      const projectDir = path.join(PROJECTS_DIR, project);
      function walk(dir) {
        try {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (deliverableExts.has(path.extname(entry.name).toLowerCase())) {
              const stat = fs.statSync(full);
              files.push({
                name: entry.name,
                project,
                path: full,
                size: stat.size,
                ext: path.extname(entry.name).toLowerCase(),
                createdAt: stat.birthtime,
                downloadUrl: `/api/files/download?path=${encodeURIComponent(full)}`
              });
            }
          }
        } catch {}
      }
      walk(projectDir);
    }

    files.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/files/download - File Download
app.get('/api/files/download', (req, res) => {
  try {
    let raw = req.query.path || '';
    if (!raw) return res.status(400).json({ error: 'path required' });

    // Resolve relative paths against PROJECTS_DIR, then against JARVIS_DIR as fallback
    let candidates = [];
    if (path.isAbsolute(raw)) {
      candidates.push(path.normalize(raw));
    } else {
      candidates.push(path.resolve(PROJECTS_DIR, raw));
      candidates.push(path.resolve(JARVIS_DIR, raw));
    }

    // Pick first existing candidate
    const filePath = candidates.find(p => fs.existsSync(p));
    if (!filePath) return res.status(404).json({ error: 'File not found', tried: candidates });

    // Security: must stay inside JARVIS_DIR (Desktop\Jarvis) to avoid path traversal
    const norm = path.normalize(filePath).toLowerCase();
    const safeRoot = path.normalize(JARVIS_DIR).toLowerCase();
    if (!norm.startsWith(safeRoot)) return res.status(403).json({ error: 'Access denied' });

    res.download(filePath);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/read-file - Read file text content (restricted to safe directories)
app.get('/api/read-file', (req, res) => {
  try {
    const filePath = path.resolve(path.normalize(req.query.path));
    // Security: restrict to JARVIS_DIR, user home, and Documents
    const allowedPrefixes = [JARVIS_DIR, os.homedir()].map(p => p.toLowerCase());
    if (!allowedPrefixes.some(prefix => filePath.toLowerCase().startsWith(prefix))) {
      return res.status(403).json({ error: 'Access denied — path outside allowed directories' });
    }
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const textExts = new Set(['.txt', '.md', '.json', '.js', '.ts', '.py', '.html', '.css', '.csv', '.xml', '.sql', '.sh', '.bat']);
    const ext = path.extname(filePath).toLowerCase();

    if (!textExts.has(ext)) return res.json({ binary: true, path: filePath });

    const content = fs.readFileSync(filePath, 'utf-8');
    res.json({ content, size: content.length, lines: content.split('\n').length, path: filePath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/find-file - Search for a file by name across common user locations
app.get('/api/find-file', (req, res) => {
  try {
    const { name } = req.query;
    if (!name) return res.status(400).json({ error: 'name required' });

    const home = os.homedir();
    const searchDirs = [
      path.join(home, 'Desktop'),
      path.join(home, 'Downloads'),
      path.join(home, 'Documents'),
      path.join(home, 'OneDrive'),
      path.join(home, 'OneDrive', 'Desktop'),
      path.join(home, 'OneDrive', 'Documents'),
      PROJECTS_DIR,
    ];

    const found = [];
    const nameLower = name.toLowerCase();

    function search(dir, depth = 0) {
      if (depth > 3) return;
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) search(full, depth + 1);
          else if (entry.name.toLowerCase().includes(nameLower)) found.push(full);
        }
      } catch {}
    }

    for (const dir of searchDirs) search(dir);
    res.json({ found: found.slice(0, 10) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/excel-live - Read or write Excel workbook
// Graceful close (WM_CLOSE) → edit with openpyxl → reopen (no recovery files)
app.post('/api/excel-live', async (req, res) => {
  try {
    const { action = 'read', path: filePath, sheet, operations } = req.body;

    let script = '';

    if (action === 'list') {
      script = `
import json, subprocess, sys
if sys.platform == 'darwin':
    r = subprocess.run(['pgrep', '-x', 'Microsoft Excel'], capture_output=True, text=True)
    excel_running = bool(r.stdout.strip())
else:
    r = subprocess.run(['tasklist'], capture_output=True, text=True)
    excel_running = 'EXCEL.EXE' in r.stdout
print(json.dumps({"excel_running": excel_running}))
`;
    } else if (action === 'read') {
      script = `
import json, sys
fp = sys.argv[1]
try:
    from openpyxl import load_workbook
    wb = load_workbook(fp, data_only=True)
    ws = wb[${sheet ? `"${sheet}"` : 'wb.sheetnames[0]'}]
    rows = [[cell.value for cell in row] for row in ws.iter_rows()]
    print(json.dumps({"sheet": ws.title, "rows": rows}))
except Exception as e:
    print(json.dumps({"error": str(e)}))
`;
    } else if (action === 'write') {
      const ops = JSON.stringify(operations || []);
      script = `
import json, subprocess, os, time, sys

fp = sys.argv[1]
ops = json.loads(sys.argv[2])
reopen = ${req.body.reopen !== false ? 'True' : 'False'}

IS_MAC = sys.platform == 'darwin'
IS_WIN = sys.platform == 'win32'

def excel_running():
    if IS_MAC:
        r = subprocess.run(['pgrep', '-x', 'Microsoft Excel'], capture_output=True, text=True)
        return bool(r.stdout.strip())
    r = subprocess.run(['tasklist'], capture_output=True, text=True)
    return 'EXCEL.EXE' in r.stdout

def close_excel():
    if not excel_running():
        return True

    if IS_MAC:
        # AppleScript: graceful quit (preserva auto-save do Excel Mac)
        subprocess.run(['osascript', '-e', 'tell application "Microsoft Excel" to quit'],
                       capture_output=True, timeout=10)
        for _ in range(10):
            time.sleep(0.5)
            if not excel_running():
                return True
        # Last resort: killall
        subprocess.run(['killall', 'Microsoft Excel'], capture_output=True)
        time.sleep(1)
        # Limpar lock files Office
        lock = os.path.join(os.path.dirname(fp), '~$' + os.path.basename(fp))
        if os.path.exists(lock):
            try: os.remove(lock)
            except: pass
        return not excel_running()

    # Windows: WM_CLOSE via Win32 API
    import ctypes
    user32 = ctypes.windll.user32
    WM_CLOSE = 0x0010
    WINFUNC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int))

    def cb(hwnd, lParam):
        length = user32.GetWindowTextLengthW(hwnd)
        if length > 0:
            buff = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buff, length + 1)
            if 'Excel' in buff.value and user32.IsWindowVisible(hwnd):
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
        return True
    user32.EnumWindows(WINFUNC(cb), 0)

    for i in range(10):
        time.sleep(0.5)
        if not excel_running():
            return True

    try:
        import pyautogui
        pyautogui.press('n')
        time.sleep(1)
    except: pass

    if not excel_running():
        return True

    subprocess.run(['taskkill', '/F', '/IM', 'EXCEL.EXE'], capture_output=True)
    time.sleep(1)
    lock = os.path.join(os.path.dirname(fp), '~$' + os.path.basename(fp))
    if os.path.exists(lock):
        try: os.remove(lock)
        except: pass
    subprocess.run(['reg', 'delete', r'HKCU\\Software\\Microsoft\\Office\\16.0\\Excel\\Resiliency', '/f'], capture_output=True)
    return True

closed = close_excel()
if not closed:
    print(json.dumps({"ok": False, "error": "Could not close Excel"}))
else:
    # Step 2: Edit with openpyxl
    from openpyxl import load_workbook
    wb = load_workbook(fp)
    ws = wb[${sheet ? `"${sheet}"` : 'wb.sheetnames[0]'}]
    for op in ops:
        ws[op['cell']] = op['value']
    wb.save(fp)

    # Step 3: Reopen in Excel
    if reopen:
        if IS_MAC:
            subprocess.Popen(['open', '-a', 'Microsoft Excel', fp])
        else:
            subprocess.Popen(['cmd', '/c', 'start', '', fp], shell=True)

    print(json.dumps({"ok": True, "updated": len(ops), "reopened": reopen}))
`;
    }

    const tmpScript = path.join(os.tmpdir(), 'jarvis_excel_live.py');
    fs.writeFileSync(tmpScript, script);

    // Pass filePath and ops as command-line args to prevent Python injection
    const scriptArgs = [tmpScript];
    if (filePath) scriptArgs.push(filePath);
    if (action === 'write') scriptArgs.push(JSON.stringify(operations || []));

    const { execFile } = await import('child_process');
    execFile(PYTHON_CMD, scriptArgs, { timeout: 30000 }, (err, stdout, stderr) => {
      try { fs.unlinkSync(tmpScript); } catch {}
      if (err) return res.status(500).json({ error: err.message, stderr });
      try { res.json(JSON.parse(stdout.trim())); }
      catch { res.status(500).json({ error: 'Parse error', raw: stdout }); }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/read-excel - Read .xlsx file and return as JSON rows
app.post('/api/read-excel', async (req, res) => {
  try {
    const { path: filePath, sheet } = req.body;
    if (!filePath) return res.status(400).json({ error: 'path required' });
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const py = `"${PYTHON_CMD}"`;
    const script = `
import json, sys
import openpyxl
wb = openpyxl.load_workbook(r"""${filePath}""", data_only=True)
sheet_name = ${sheet ? `"${sheet}"` : 'wb.sheetnames[0]'}
ws = wb[sheet_name]
rows = []
for row in ws.iter_rows(values_only=True):
    rows.append(list(row))
print(json.dumps({"sheet": sheet_name, "sheets": wb.sheetnames, "rows": rows}))
`;
    const tmpScript = path.join(os.tmpdir(), 'jarvis_excel_read.py');
    fs.writeFileSync(tmpScript, script);

    const { execFile } = await import('child_process');
    execFile(PYTHON_CMD, [tmpScript], { timeout: 15000 }, (err, stdout) => {
      fs.unlinkSync(tmpScript);
      if (err) return res.status(500).json({ error: err.message });
      try { res.json(JSON.parse(stdout)); }
      catch { res.status(500).json({ error: 'Parse error', raw: stdout }); }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/files/view - Serve file inline for preview
app.get('/api/files/view', (req, res) => {
  try {
    const filePath = path.normalize(req.query.path);
    if (!filePath.startsWith(PROJECTS_DIR)) return res.status(403).json({ error: 'Access denied' });
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.mp4': 'video/mp4',
      '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.html': 'text/html', '.txt': 'text/plain',
      '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css'
    };
    res.setHeader('Content-Type', mimeTypes[ext] || 'application/octet-stream');
    res.setHeader('Content-Disposition', 'inline');
    res.sendFile(filePath);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/pdf - HTML to PDF via Puppeteer
app.post('/api/pdf', async (req, res) => {
  try {
    const { htmlPath, pdfPath } = req.body;
    const normHtml = path.normalize(htmlPath);
    const normPdf = path.normalize(pdfPath);

    if (!normHtml.startsWith(PROJECTS_DIR) || !normPdf.startsWith(PROJECTS_DIR)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (!fs.existsSync(normHtml)) return res.status(404).json({ error: 'HTML file not found' });

    await htmlToPdf(normHtml, normPdf);
    const stat = fs.statSync(normPdf);
    res.json({
      ok: true, path: normPdf, size: stat.size,
      downloadUrl: `/api/files/download?path=${encodeURIComponent(normPdf)}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/config - Save configurations
app.post('/api/config', (req, res) => {
  try {
    const { key, value } = req.body;
    if (key === 'OPENAI_API_KEY') {
      process.env.OPENAI_API_KEY = value;
      const envPath = path.join(JARVIS_DIR, '.env');
      let envContent = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : '';
      if (envContent.includes('OPENAI_API_KEY=')) {
        envContent = envContent.replace(/OPENAI_API_KEY=.*/g, `OPENAI_API_KEY=${value}`);
      } else {
        envContent += `\nOPENAI_API_KEY=${value}`;
      }
      fs.writeFileSync(envPath, envContent);
      res.json({ ok: true });
    } else {
      res.status(400).json({ error: 'Only OPENAI_API_KEY can be configured' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/notifications - SSE push channel for build completion pings
app.get('/api/notifications', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.write('data: {"type":"connected"}\n\n');
  notificationClients.add(res);
  console.log(`[JARVIS] SSE client connected (total: ${notificationClients.size})`);
  req.on('close', () => {
    notificationClients.delete(res);
    console.log(`[JARVIS] SSE client disconnected (total: ${notificationClients.size})`);
  });
});

// GET /api/user/current — informa qual user namespace o server está usando
app.get('/api/user/current', (req, res) => {
  res.json({
    user: JARVIS_USER,
    files: {
      memory: path.basename(MEMORY_FILE),
      history: path.basename(HISTORY_FILE),
      embeddings: path.basename(EMBEDDINGS_FILE),
    },
    note: 'Para mudar de user: pare o server, defina JARVIS_USER=<slug> no .env e reinicie.',
  });
});

// GET /api/stats - Session metrics for cockpit
app.get('/api/stats', (req, res) => {
  const uptime = Date.now() - sessionStats.startTime;
  res.json({
    uptime,
    tokensIn: sessionStats.tokensIn,
    tokensOut: sessionStats.tokensOut,
    tokens: sessionStats.tokensIn + sessionStats.tokensOut,
    requests: sessionStats.requests,
    plan: process.env.CLAUDE_PLAN || 'Max',
    lastLatency: sessionStats.lastAckLatency || sessionStats.lastLatency,
    pool: {
      opus:   pools.opus.pool.length,
      sonnet: pools.sonnet.pool.length,
      haiku:  pools.haiku.pool.length,
    }
  });
});

// GET /api/metrics - Per-endpoint latency + pool detail (metrics dashboard)
app.get('/api/metrics', (req, res) => {
  const endpoints = [];
  for (const [route, m] of _endpointMetrics) {
    endpoints.push({
      route,
      hits: m.hits,
      errors: m.errors,
      errorRate: m.hits ? +(m.errors / m.hits * 100).toFixed(2) : 0,
      avgMs: m.hits ? Math.round(m.totalMs / m.hits) : 0,
      minMs: m.minMs === Infinity ? 0 : m.minMs,
      maxMs: m.maxMs,
      lastTs: m.lastTs,
    });
  }
  endpoints.sort((a, b) => b.hits - a.hits);

  res.json({
    uptime: Date.now() - sessionStats.startTime,
    endpoints,
    pool: {
      opus:   { ready: pools.opus.pool.length,   spawning: pools.opus.spawning?.length || 0,   target: pools.opus.targetSize || 1 },
      sonnet: { ready: pools.sonnet.pool.length, spawning: pools.sonnet.spawning?.length || 0, target: pools.sonnet.targetSize || 3 },
      haiku:  { ready: pools.haiku.pool.length,  spawning: pools.haiku.spawning?.length || 0,  target: pools.haiku.targetSize || 4 },
    },
    session: {
      requests: sessionStats.requests,
      tokensIn: sessionStats.tokensIn,
      tokensOut: sessionStats.tokensOut,
      lastLatency: sessionStats.lastAckLatency || sessionStats.lastLatency,
    },
    embeddings: {
      count: (loadEmbeddings() || []).length,
      max: MAX_EMBEDDINGS,
    },
    timestamp: new Date().toISOString(),
  });
});

// GET /api/metrics/reset — zera contadores (não impacta sessionStats)
app.post('/api/metrics/reset', (req, res) => {
  _endpointMetrics.clear();
  res.json({ ok: true });
});

// POST /api/attach - Upload file attachment (supports text files + PDF extraction)
app.post('/api/attach', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const textExts = ['.txt', '.md', '.csv', '.json', '.js', '.ts', '.py', '.html', '.css', '.xml', '.sql', '.sh', '.bat', '.log', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.env'];
    const ext = path.extname(req.file.originalname).toLowerCase();
    const attachmentId = `att-${Date.now()}`;

    if (textExts.includes(ext)) {
      // Plain text files — read directly
      const content = req.file.buffer.toString('utf-8');
      attachments.set(attachmentId, content);
      setTimeout(() => { attachments.delete(attachmentId); }, 30 * 60 * 1000); // 30min TTL
      res.json({ attachmentId, name: req.file.originalname, type: 'text', preview: content.slice(0, 500) });

    } else if (ext === '.pdf') {
      // PDF — extract text via pdfplumber (Python)
      const tmpPath = path.join(PROJECTS_DIR, `_tmp_${Date.now()}.pdf`);
      fs.writeFileSync(tmpPath, req.file.buffer);

      try {
        // execSync já importado no topo do arquivo
        const pyScript = `
import sys, pdfplumber
sys.stdout.reconfigure(encoding='utf-8')
with pdfplumber.open(r'${tmpPath.replace(/\\/g, '\\\\')}') as pdf:
    for page in pdf.pages:
        text = page.extract_text()
        if text:
            print(text)
`;
        const pdfText = execSync(`"${PYTHON_CMD}" -c "${pyScript.replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`, {
          encoding: 'utf-8', timeout: 30000, maxBuffer: 10 * 1024 * 1024
        }).trim();

        // Clean up temp file
        try { fs.unlinkSync(tmpPath); } catch {}

        if (pdfText) {
          attachments.set(attachmentId, pdfText);
          console.log(`[JARVIS] PDF extracted: ${req.file.originalname} (${pdfText.length} chars)`);
          res.json({ attachmentId, name: req.file.originalname, type: 'pdf', preview: pdfText.slice(0, 500), chars: pdfText.length });
        } else {
          // PDF has no extractable text (scanned image) — save as binary
          const filePath = path.join(PROJECTS_DIR, req.file.originalname);
          fs.writeFileSync(filePath, req.file.buffer);
          attachments.set(attachmentId, `[PDF with no extractable text saved: ${filePath}]`);
          res.json({ attachmentId, name: req.file.originalname, type: 'binary', path: filePath });
        }
      } catch (pyErr) {
        console.error('[JARVIS] PDF extraction error:', pyErr.message);
        // Fallback: save as binary
        const filePath = path.join(PROJECTS_DIR, req.file.originalname);
        fs.writeFileSync(filePath, req.file.buffer);
        attachments.set(attachmentId, `[PDF saved but text extraction failed: ${filePath}]`);
        res.json({ attachmentId, name: req.file.originalname, type: 'binary', path: filePath });
        try { fs.unlinkSync(tmpPath); } catch {}
      }

    } else if (['.docx', '.doc', '.xlsx', '.xls', '.pptx'].includes(ext)) {
      // Office files — save and reference by path
      const filePath = path.join(PROJECTS_DIR, req.file.originalname);
      fs.writeFileSync(filePath, req.file.buffer);
      attachments.set(attachmentId, `[Office file saved: ${filePath}] — Use Claude to read and analyze this file.`);
      res.json({ attachmentId, name: req.file.originalname, type: 'office', path: filePath });

    } else {
      // Other binary files
      const filePath = path.join(PROJECTS_DIR, req.file.originalname);
      fs.writeFileSync(filePath, req.file.buffer);
      attachments.set(attachmentId, `[Binary file saved: ${filePath}]`);
      res.json({ attachmentId, name: req.file.originalname, type: 'binary', path: filePath });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════
// LibreHardwareMonitor — sensor data via local web API
// ═══════════════════════════════════════════════
let lhmProcess = null;
let lhmReady = false;

function startLibreHardwareMonitor() {
  // LibreHardwareMonitor e' Windows-only. No Mac/Linux, temperaturas e
  // clock de CPU em tempo real exigiriam driver kernel (kext/eBPF).
  // Skip: o JARVIS continua funcionando, so' nao expoe sensor data.
  if (!IS_WIN) {
    console.log('[JARVIS] LibreHardwareMonitor pulado (so Windows) — usando system_profiler/sysctl quando disponivel');
    return;
  }

  const lhmDir = path.join(JARVIS_DIR, 'sensors');
  const lhmExe = path.join(lhmDir, 'LibreHardwareMonitor.exe');

  if (!fs.existsSync(lhmExe)) {
    console.log('[JARVIS] LibreHardwareMonitor nao encontrado — temperaturas limitadas');
    return;
  }

  // Ja rodando?
  try {
    const check = execSync('tasklist /FI "IMAGENAME eq LibreHardwareMonitor.exe"', { encoding: 'utf-8' });
    if (check.includes('LibreHardwareMonitor.exe')) {
      console.log('[JARVIS] LibreHardwareMonitor ja rodando');
      lhmReady = true;
      return;
    }
  } catch {}

  try {
    lhmProcess = spawn(lhmExe, [], {
      cwd: lhmDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    lhmProcess.unref();
    console.log('[JARVIS] LibreHardwareMonitor iniciado');
    // Aguarda 2s pra web server subir
    setTimeout(() => { lhmReady = true; }, 2000);
  } catch (err) {
    console.log('[JARVIS] Erro ao iniciar LHM:', err.message);
  }
}

// Parse LHM JSON recursivamente procurando sensores de temperatura
function extractLHMSensors(node, results = { cpuTemps: [], gpuTemps: [], cpuLoad: [], gpuLoad: [] }) {
  if (!node) return results;

  if (node.Value && node.Type) {
    // Ex: "53.0 °C" ou "42.5 %"
    const val = parseFloat(node.Value);
    if (!isNaN(val)) {
      const textLower = (node.Text || '').toLowerCase();
      const imageLower = (node.ImageURL || '').toLowerCase();
      const isCpu = imageLower.includes('cpu') || textLower.includes('cpu');
      const isGpu = imageLower.includes('gpu') || textLower.includes('gpu');

      if (node.Value.includes('°C')) {
        if (isCpu) results.cpuTemps.push(val);
        else if (isGpu) results.gpuTemps.push(val);
      } else if (node.Value.includes('%') && textLower.includes('total')) {
        if (isCpu) results.cpuLoad.push(val);
        else if (isGpu) results.gpuLoad.push(val);
      }
    }
  }

  if (Array.isArray(node.Children)) {
    for (const child of node.Children) {
      extractLHMSensors(child, results);
    }
  }
  return results;
}

async function fetchLHMStats() {
  if (!lhmReady) return null;
  try {
    // http imported at top of file
    return new Promise((resolve) => {
      const req = http.get('http://localhost:8085/data.json', { timeout: 2000 }, (r) => {
        let data = '';
        r.on('data', c => data += c);
        r.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const sensors = extractLHMSensors(parsed);
            resolve({
              cpuTemp: sensors.cpuTemps.length ? Math.round(Math.max(...sensors.cpuTemps)) : null,
              gpuTemp: sensors.gpuTemps.length ? Math.round(Math.max(...sensors.gpuTemps)) : null,
              cpuLoad: sensors.cpuLoad.length ? Math.round(sensors.cpuLoad[0]) : null,
              gpuLoad: sensors.gpuLoad.length ? Math.round(sensors.gpuLoad[0]) : null,
            });
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    });
  } catch {
    return null;
  }
}

// macOS native stats — system_profiler + sysctl (sem necessitar Python)
async function fetchMacStats() {
  if (process.platform !== 'darwin') return null;
  try {
    const result = {
      cpu: { name: null, usage: null, temp: null, cores: os.cpus().length },
      gpu: { name: null, temp: null, vram: null },
      ram: {
        usage: Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100),
        total: Math.round(os.totalmem() / (1024 ** 3)),
        free: Math.round(os.freemem() / (1024 ** 3)),
        type: null,
      },
    };

    // CPU info via sysctl
    try {
      const cpuName = execSync('sysctl -n machdep.cpu.brand_string', { encoding: 'utf8', timeout: 1000 }).trim();
      if (cpuName) result.cpu.name = cpuName;
    } catch {}
    // Apple Silicon usa um sysctl diferente
    if (!result.cpu.name) {
      try {
        const chip = execSync('sysctl -n hw.model', { encoding: 'utf8', timeout: 1000 }).trim();
        if (chip) result.cpu.name = chip;
      } catch {}
    }

    // CPU usage via top (1 sample)
    try {
      const top = execSync('top -l 1 -n 0 -s 0 2>/dev/null | grep -E "^CPU"', { encoding: 'utf8', timeout: 2000 });
      const m = top.match(/(\d+\.?\d*)% user.*?(\d+\.?\d*)% sys/);
      if (m) result.cpu.usage = Math.round(parseFloat(m[1]) + parseFloat(m[2]));
    } catch {}

    // GPU via system_profiler (json)
    try {
      const gpuJson = execSync('system_profiler SPDisplaysDataType -json 2>/dev/null', { encoding: 'utf8', timeout: 4000 });
      const parsed = JSON.parse(gpuJson);
      const displays = parsed?.SPDisplaysDataType || [];
      if (displays.length > 0) {
        const g = displays[0];
        result.gpu.name = g.sppci_model || g._name || null;
        const vramRaw = g.spdisplays_vram_shared || g.spdisplays_vram || '';
        const vm = String(vramRaw).match(/(\d+)\s*(GB|MB)/i);
        if (vm) {
          const value = parseInt(vm[1], 10);
          result.gpu.vram = vm[2].toUpperCase() === 'GB' ? value : Math.round(value / 1024);
        }
      }
    } catch {}

    // RAM type via system_profiler
    try {
      const memJson = execSync('system_profiler SPMemoryDataType -json 2>/dev/null', { encoding: 'utf8', timeout: 3000 });
      const memParsed = JSON.parse(memJson);
      const items = memParsed?.SPMemoryDataType || [];
      if (items.length > 0) {
        const m = items[0];
        const type = m.dimm_type || m.SPMemoryDataType?.[0]?.dimm_type;
        if (type) result.ram.type = type;
      }
    } catch {}

    return result;
  } catch {
    return null;
  }
}

// GET /api/system-stats - CPU/GPU/RAM via plataforma-nativa (Mac: system_profiler, Win: psutil+wmi)
app.get('/api/system-stats', async (req, res) => {
  try {
    // macOS: usar tools nativos (mais rápido, sem Python)
    if (process.platform === 'darwin') {
      const macStats = await fetchMacStats();
      if (macStats) return res.json({ ...macStats, source: 'macOS-native' });
    }

    // Tenta LHM primeiro (Windows)
    const lhm = await fetchLHMStats();
    if (lhm && (lhm.cpuTemp || lhm.gpuTemp)) {
      return res.json({
        cpu: { usage: lhm.cpuLoad ?? Math.round(100 - (os.cpus().reduce((a,c)=>a+c.times.idle,0)/os.cpus().reduce((a,c)=>a+c.times.user+c.times.nice+c.times.sys+c.times.idle+c.times.irq,0)*100)), temp: lhm.cpuTemp, cores: os.cpus().length },
        gpu: { name: null, usage: lhm.gpuLoad, temp: lhm.gpuTemp },
        ram: { usage: Math.round(((os.totalmem()-os.freemem())/os.totalmem())*100), total: Math.round(os.totalmem()/(1024**3)), free: Math.round(os.freemem()/(1024**3)) },
        source: 'LibreHardwareMonitor'
      });
    }

    // Fallback: Python psutil + wmi (funciona com AMD/Intel/NVIDIA)
    const pyScript = `
import json, sys
sys.stdout.reconfigure(encoding='utf-8')
result = {"cpu":{"name":None,"usage":None,"temp":None,"cores":0},"gpu":{"name":None,"temp":None,"vram":None,"usage":None},"ram":{"usage":None,"total":0,"free":0,"type":None}}
try:
    import psutil
    result["cpu"]["usage"] = round(psutil.cpu_percent(interval=0.5))
    result["cpu"]["cores"] = psutil.cpu_count(logical=True)
    mem = psutil.virtual_memory()
    result["ram"]["usage"] = round(mem.percent)
    # Arredondar pro multiplo de 8 mais proximo (ex: 30.x → 32, 15.x → 16)
    raw_gb = mem.total / (1024**3)
    result["ram"]["total"] = int(round(raw_gb / 8) * 8) or round(raw_gb)
    result["ram"]["free"] = round(mem.available / (1024**3))
    temps = psutil.sensors_temperatures()
    if temps:
        for name, entries in temps.items():
            if entries:
                result["cpu"]["temp"] = round(entries[0].current)
                break
except: pass
try:
    import wmi
    w = wmi.WMI()
    # CPU name
    cpus = w.Win32_Processor()
    if cpus:
        result["cpu"]["name"] = cpus[0].Name.strip()
    # GPU — pegar apenas a placa dedicada (ignorar integrada e Microsoft)
    gpus = w.Win32_VideoController()
    dedicated = [g for g in gpus if g.Name and 'Microsoft' not in g.Name and 'Radeon(TM) Graphics' not in g.Name and 'Intel' not in g.Name and 'UHD' not in g.Name]
    gpu = None
    if dedicated:
        gpu = dedicated[0]
    elif gpus:
        real = [g for g in gpus if g.Name and 'Microsoft' not in g.Name]
        if real: gpu = real[0]
    if gpu:
        result["gpu"]["name"] = gpu.Name.strip()
        # VRAM — AdapterRAM overflow pra GPUs >4GB, usar qwMemorySize do registro
        try:
            vram_bytes = int(gpu.AdapterRAM or 0)
            if vram_bytes > 0:
                result["gpu"]["vram"] = round(vram_bytes / (1024**3))
            else:
                # Fallback: ler do registro do Windows (qwMemorySize = valor real)
                import winreg
                reg_path = "SYSTEM\\\\CurrentControlSet\\\\Control\\\\Class\\\\{4d36e968-e325-11ce-bfc1-08002be10318}"
                for i in range(20):
                    try:
                        sub = reg_path + "\\\\%04d" % i
                        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, sub)
                        try:
                            desc = winreg.QueryValueEx(key, "DriverDesc")[0]
                        except:
                            desc = ""
                        if gpu.Name.strip().lower() in desc.lower():
                            try:
                                qw = winreg.QueryValueEx(key, "HardwareInformation.qwMemorySize")[0]
                                result["gpu"]["vram"] = round(int(qw) / (1024**3))
                            except:
                                try:
                                    ms = winreg.QueryValueEx(key, "HardwareInformation.MemorySize")[0]
                                    result["gpu"]["vram"] = round(int(ms) / (1024**3))
                                except: pass
                            break
                        winreg.CloseKey(key)
                    except: pass
        except:
            result["gpu"]["vram"] = None
    # RAM type
    try:
        rams = w.Win32_PhysicalMemory()
        if rams:
            speed = rams[0].Speed or ""
            mem_type_map = {20:"DDR",21:"DDR2",24:"DDR3",26:"DDR4",34:"DDR5"}
            smbios_type = getattr(rams[0], 'SMBIOSMemoryType', None)
            if smbios_type and int(smbios_type) in mem_type_map:
                result["ram"]["type"] = mem_type_map[int(smbios_type)]
            elif speed:
                spd = int(speed)
                if spd >= 4800: result["ram"]["type"] = "DDR5"
                elif spd >= 2133: result["ram"]["type"] = "DDR4"
                elif spd >= 1066: result["ram"]["type"] = "DDR3"
                else: result["ram"]["type"] = "DDR"
            if speed:
                result["ram"]["type"] = (result["ram"]["type"] or "DDR") + " " + str(speed) + "MHz"
    except: pass
except: pass
try:
    import subprocess
    r = subprocess.run(['nvidia-smi','--query-gpu=temperature.gpu','--format=csv,noheader,nounits'], capture_output=True, text=True, timeout=3)
    if r.returncode == 0:
        result["gpu"]["temp"] = int(r.stdout.strip())
except: pass
print(json.dumps(result))
`;
    const tmpScript = path.join(os.tmpdir(), 'jarvis_stats.py');
    fs.writeFileSync(tmpScript, pyScript);

    const { execFile } = await import('child_process');
    execFile(PYTHON_CMD, [tmpScript], { timeout: 8000 }, (err, stdout) => {
      try { fs.unlinkSync(tmpScript); } catch {}
      if (err) {
        // Fallback puro Node
        return res.json({
          cpu: { usage: null, temp: null, cores: os.cpus().length },
          gpu: { name: null, temp: null },
          ram: { usage: Math.round(((os.totalmem()-os.freemem())/os.totalmem())*100), total: Math.round(os.totalmem()/(1024**3)), free: Math.round(os.freemem()/(1024**3)) },
          source: 'node-only'
        });
      }
      try {
        const data = JSON.parse(stdout.trim());
        data.source = 'psutil';
        res.json(data);
      } catch {
        res.json({ cpu:{usage:null,temp:null,cores:os.cpus().length}, gpu:{name:null,temp:null}, ram:{usage:null,total:0,free:0}, source:'error' });
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/health - Full system health check (used by scripts/{win,mac}/Ligar JARVIS.* and frontend)
app.get('/api/health', (req, res) => {
  const chrome = findChrome();
  const health = {
    status: claudeCliAvailable && openai ? 'operational' : 'degraded',
    components: {
      server: { status: 'ok' },
      openai: {
        status: openai ? 'ok' : 'error',
        error: openai ? null : 'OPENAI_API_KEY not configured in .env — voice/TTS will not work'
      },
      claude: {
        status: claudeCliChecking ? 'checking' : (claudeCliAvailable ? 'ok' : 'error'),
        error: claudeCliAvailable ? null : claudeCliError
      },
      chrome: {
        status: chrome ? 'ok' : 'bundled',
        path: chrome || 'Using Puppeteer bundled Chromium'
      },
      pools: {
        opus: pools.opus.pool.length,
        sonnet: pools.sonnet.pool.length,
        haiku: pools.haiku.pool.length,
        spawnErrors: pools.opus.spawnErrors + pools.sonnet.spawnErrors + pools.haiku.spawnErrors
      }
    },
    capabilities: {
      voice_realtime: !!openai,
      voice_stt: !!openai,
      voice_tts: !!openai,
      task_execution: claudeCliAvailable,
      pdf_generation: true,
      screen_analysis: claudeCliAvailable,
      excel_live: fs.existsSync(PYTHON_CMD),
      meta_ads: false
    }
  };
  res.json(health);
});

// POST /api/health/recheck - Re-run Claude CLI health check (useful after fixing auth)
app.post('/api/health/recheck', (req, res) => {
  console.log('[JARVIS] Re-checking Claude CLI health...');
  claudeCliAvailable = checkClaudeCli();
  if (claudeCliAvailable) {
    // Refill pools now that CLI is available
    pools.opus.spawnErrors = 0;
    pools.sonnet.spawnErrors = 0;
    pools.haiku.spawnErrors = 0;
    pools.opus.fill();
    pools.sonnet.fill();
    pools.haiku.fill();
  }
  res.json({
    claudeAvailable: claudeCliAvailable,
    error: claudeCliAvailable ? null : claudeCliError
  });
});

// POST /api/health/preflight - Deep verification: actually tests OpenAI + Claude + Realtime voice
// Run this ONCE after install to confirm everything works before the user starts
app.post('/api/health/preflight', async (req, res) => {
  console.log('[JARVIS] Running pre-flight verification...');
  const results = {
    openai_api: { status: 'pending', detail: '' },
    openai_realtime: { status: 'pending', detail: '' },
    openai_tts: { status: 'pending', detail: '' },
    claude_cli: { status: 'pending', detail: '' },
    claude_execute: { status: 'pending', detail: '' },
  };

  // 1. Test OpenAI API (chat completion)
  if (!openai) {
    results.openai_api = { status: 'error', detail: 'OPENAI_API_KEY not found in .env' };
    results.openai_realtime = { status: 'error', detail: 'Requires OpenAI API key' };
    results.openai_tts = { status: 'error', detail: 'Requires OpenAI API key' };
  } else {
    try {
      const chatTest = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'Say "ok" and nothing else.' }],
        max_tokens: 5, temperature: 0
      });
      if (chatTest.choices?.[0]?.message?.content) {
        results.openai_api = { status: 'ok', detail: 'GPT-4o-mini responding' };
      } else {
        results.openai_api = { status: 'error', detail: 'Empty response from GPT-4o-mini' };
      }
    } catch (e) {
      results.openai_api = { status: 'error', detail: e.message?.slice(0, 150) };
    }

    // 2. Test OpenAI Realtime session creation (voice) — GA endpoint
    try {
      const rtRes = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          session: {
            type: 'realtime',
            model: 'gpt-realtime',
            audio: { output: { voice: 'ash' } }
          }
        })
      });
      const rtData = await rtRes.json();
      const ephemeral = rtData.client_secret?.value || rtData.value;
      if (rtRes.ok && ephemeral) {
        results.openai_realtime = { status: 'ok', detail: 'Realtime session created successfully' };
      } else {
        results.openai_realtime = { status: 'error', detail: rtData.error?.message || 'Session creation failed' };
      }
    } catch (e) {
      results.openai_realtime = { status: 'error', detail: e.message?.slice(0, 150) };
    }

    // 3. Test TTS
    try {
      const ttsTest = await openai.audio.speech.create({
        model: 'tts-1', voice: 'ash', input: 'Test.', response_format: 'mp3'
      });
      if (ttsTest) {
        results.openai_tts = { status: 'ok', detail: 'TTS generating audio' };
      }
    } catch (e) {
      results.openai_tts = { status: 'error', detail: e.message?.slice(0, 150) };
    }
  }

  // 4. Test Claude CLI — ALWAYS do a fresh check (don't rely on boot check which may have timed out)
  // Usa findClaudeCli() que cobre PATH, where claude, npm global, e native installer
  const foundClaudePath = findClaudeCli();
  const cliFound = !!foundClaudePath;
  const claudeCmd = foundClaudePath || 'claude';

  if (!cliFound) {
    results.claude_cli = { status: 'error', detail: 'Claude CLI not found. Install: npm install -g @anthropic-ai/claude-code' };
    results.claude_execute = { status: 'error', detail: 'Requires Claude CLI' };
  } else {
    // 4b. Check auth status (fast — just reads credentials file)
    let authOk = false;
    try {
      const authResult = execSync(`"${claudeCmd}" auth status`, { encoding: 'utf-8', timeout: 10000, shell: true });
      authOk = authResult.includes('"loggedIn": true') || authResult.includes('"loggedIn":true');
    } catch {}

    if (authOk) {
      results.claude_cli = { status: 'ok', detail: 'Installed and authenticated' };
    } else {
      results.claude_cli = { status: 'error', detail: 'Installed but not authenticated. Run: claude auth login --claudeai' };
      results.claude_execute = { status: 'error', detail: 'Requires authentication' };
    }

    // 5. Test actual execution only if auth is OK
    if (authOk) {
      try {
        const testProc = spawnSync('claude', [
          '--print', '--output-format', 'text',
          '--dangerously-skip-permissions'
        ], {
          input: 'Reply with exactly: JARVIS_OK',
          timeout: 60000, encoding: 'utf-8', shell: true
        });

        const out = (testProc.stdout || '').trim();
        if (out.length > 0) {
          results.claude_execute = { status: 'ok', detail: 'Task execution working' };
          // Also fix the boot-level flag if it was stuck
          if (!claudeCliAvailable) {
            claudeCliAvailable = true;
            claudeCliError = '';
            claudeCliChecking = false;
            pools.opus.fill(); pools.sonnet.fill(); pools.haiku.fill();
            console.log('[JARVIS] Preflight fixed boot auth — pools filled');
          }
        } else {
          const errDetail = testProc.stderr?.slice(0, 200) || 'No output — may need retry';
          results.claude_execute = { status: 'error', detail: errDetail };
        }
      } catch (e) {
        results.claude_execute = { status: 'error', detail: e.message?.includes('timeout') ? 'Timeout — click Retry' : e.message?.slice(0, 150) };
      }
    }
  }

  // Summary
  const allOk = Object.values(results).every(r => r.status === 'ok');
  const summary = {
    status: allOk ? 'ready' : 'issues_found',
    results,
    message: allOk
      ? 'All systems operational. JARVIS is ready to use.'
      : 'Some components have issues. Check details above.'
  };

  console.log('[JARVIS] Pre-flight results:', JSON.stringify(summary.results, null, 2));
  res.json(summary);
});

// POST /api/health/autofix - Claude CLI auto-repairs detected issues
app.post('/api/health/autofix', async (req, res) => {
  const { issues } = req.body || {};
  if (!issues || !Array.isArray(issues) || issues.length === 0) {
    return res.status(400).json({ error: 'No issues provided' });
  }

  if (!claudeCliAvailable) {
    return res.status(503).json({ error: 'Claude CLI not available — cannot auto-fix without it' });
  }

  console.log('[JARVIS] Auto-fix requested for:', issues.map(i => i.key).join(', '));

  // Build a diagnostic prompt for Claude
  const diagLines = issues.map(i =>
    `- ${i.key}: ${i.detail}`
  ).join('\n');

  const fixPrompt = `You are JARVIS system repair agent. The following issues were detected during system verification of a JARVIS Voice Assistant installation at "${JARVIS_DIR}":

${diagLines}

IMPORTANT CONTEXT:
- JARVIS runs on Node.js with Express (server.js) on port ${PORT}
- Voice uses OpenAI Realtime API (needs OPENAI_API_KEY in .env file)
- Task execution uses Claude CLI (needs 'claude' in PATH and authenticated)
- The .env file should be at: ${path.join(JARVIS_DIR, '.env')}
- The server file is at: ${path.join(JARVIS_DIR, 'server.js')}
- Package deps are in: ${path.join(JARVIS_DIR, 'package.json')}

FOR EACH ISSUE, diagnose and fix:
1. If .env is missing or has no OPENAI_API_KEY → Create .env with placeholder and tell user to add their key
2. If Claude CLI not found → Run: npm install -g @anthropic-ai/claude-code
3. If Claude not authenticated → Tell user to run: claude login
4. If node_modules missing → Run: npm install
5. If port conflict → Find and kill the process using port ${PORT}
6. Any other issue → Diagnose from error message and fix

DO NOT ask questions. Fix what you can, report what needs user action.
After fixing, output a summary of what was done.`;

  // Stream Claude output to client
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache');

  try {
    const proc = spawn(CLAUDE_CMD, [
      '--print', '--output-format', 'text', '--model', 'claude-sonnet-4-6',
      '--dangerously-skip-permissions',
      '-p', fixPrompt
    ], {
      cwd: JARVIS_DIR,
      env: process.env,
      shell: true,
      timeout: 120000
    });

    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      try { res.write(chunk); } catch {}
    });

    proc.stderr.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) console.error('[JARVIS autofix stderr]', msg);
    });

    proc.on('close', (code) => {
      console.log(`[JARVIS] Auto-fix completed with code ${code}`);
      try { res.write(`\n[autofix-done] exit code: ${code}`); res.end(); } catch {}
    });

    proc.on('error', (err) => {
      console.error('[JARVIS] Auto-fix spawn error:', err.message);
      try { res.write(`[autofix-error] ${err.message}`); res.end(); } catch {}
    });

  } catch (err) {
    console.error('[JARVIS] Auto-fix error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════
// OBSIDIAN BRAIN — Vault endpoints
// ═══════════════════════════════════════════════
// Vault Obsidian: configuravel via .env (OBSIDIAN_VAULT), com fallback.
// Default antigo era ~/Documents/Felipe (Win); no Mac ajuste no .env.
const OBSIDIAN_VAULT = process.env.OBSIDIAN_VAULT
  || path.join(os.homedir(), 'Documents', 'Felipe');
console.log(`[JARVIS] Obsidian vault: ${OBSIDIAN_VAULT}${fs.existsSync(OBSIDIAN_VAULT) ? ' ✅' : ' ⚠️ nao existe'}`);

// GET /api/obsidian/stats — count notes, folders, links
app.get('/api/obsidian/stats', (req, res) => {
  try {
    if (!fs.existsSync(OBSIDIAN_VAULT)) {
      return res.json({ connected: false, error: 'Vault not found' });
    }
    let notes = 0, folders = 0, links = 0;
    function walk(dir) {
      const items = fs.readdirSync(dir);
      for (const item of items) {
        if (item.startsWith('.')) continue;
        const full = path.join(dir, item);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          folders++;
          walk(full);
        } else if (item.endsWith('.md')) {
          notes++;
          const content = fs.readFileSync(full, 'utf-8');
          const matches = content.match(/\[\[[^\]]+\]\]/g);
          if (matches) links += matches.length;
        }
      }
    }
    walk(OBSIDIAN_VAULT);
    res.json({ connected: true, notes, folders, links });
  } catch (err) {
    res.json({ connected: false, error: err.message });
  }
});

// GET /api/obsidian/tree — full vault tree
app.get('/api/obsidian/tree', (req, res) => {
  try {
    if (!fs.existsSync(OBSIDIAN_VAULT)) return res.json({ tree: [] });
    function buildTree(dir) {
      const items = fs.readdirSync(dir).filter(i => !i.startsWith('.'));
      const result = [];
      // Folders first, then files
      const folders = items.filter(i => fs.statSync(path.join(dir, i)).isDirectory());
      const files = items.filter(i => i.endsWith('.md') && fs.statSync(path.join(dir, i)).isFile());
      for (const f of folders.sort()) {
        result.push({
          type: 'folder',
          name: f,
          children: buildTree(path.join(dir, f))
        });
      }
      for (const f of files.sort()) {
        result.push({
          type: 'note',
          name: f.replace('.md', ''),
          path: path.relative(OBSIDIAN_VAULT, path.join(dir, f)).replace(/\\/g, '/')
        });
      }
      return result;
    }
    res.json({ tree: buildTree(OBSIDIAN_VAULT) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/obsidian/note?path=... — read a note
app.get('/api/obsidian/note', (req, res) => {
  try {
    const notePath = req.query.path;
    if (!notePath) return res.status(400).json({ error: 'path required' });
    const fullPath = path.join(OBSIDIAN_VAULT, notePath);
    // Security: prevent path traversal
    if (!fullPath.startsWith(OBSIDIAN_VAULT)) return res.status(403).json({ error: 'forbidden' });
    if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'not found' });
    const content = fs.readFileSync(fullPath, 'utf-8');
    res.json({ path: notePath, content });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mapeia categorias do modal para pastas e a category usada nos embeddings.
const INGEST_CATEGORY_MAP = {
  projeto:     { folder: 'Projetos',           emb: 'project' },
  decisao:     { folder: 'Decisões Técnicas',  emb: 'decision' },
  pessoa:      { folder: 'Pessoas',            emb: 'person', persistToProfile: true },
  aprendizado: { folder: 'Aprendizados',       emb: 'skill' },
  preferencia: { folder: 'Preferências',       emb: 'preference', persistToProfile: true },
  negocio:     { folder: 'Negócios & Finanças', emb: 'project' },
};

// Arquivo de identidade do usuário — SEMPRE injetado no system prompt.
// "Pessoa" e "Preferência" entram aqui para garantir reconhecimento independente do RAG.
const USER_PROFILE_FILE = path.join(SYSTEM_DIR, `JARVIS-USER-PROFILE${USER_SUFFIX}.md`);

function loadUserProfile() {
  try {
    if (!fs.existsSync(USER_PROFILE_FILE)) return '';
    return fs.readFileSync(USER_PROFILE_FILE, 'utf-8').trim();
  } catch { return ''; }
}

function appendToUserProfile(category, text) {
  try {
    const sectionTitle = category === 'pessoa' ? 'Sobre o usuário' : 'Preferências';
    const date = new Date().toISOString().slice(0, 10);
    const block = `\n## ${sectionTitle} (${date})\n${text.trim()}\n`;
    fs.appendFileSync(USER_PROFILE_FILE, block);
  } catch (e) {
    console.error('[JARVIS] appendToUserProfile failed:', e.message);
  }
}

// Indexa imediatamente um chunk em memory-embeddings.json (sem passar por gate).
// Ingest manual é sempre "intencional" — usuário decidiu salvar.
async function indexIngestedNote({ text, category, source, title }) {
  if (!openai) return 0;
  try {
    const entries = loadEmbeddings();
    const chunks = chunkText(`${title}\n\n${text}`);
    let added = 0;
    for (const chunk of chunks) {
      const embedding = await embed(chunk);
      if (!embedding) continue;
      entries.push({
        text: chunk.slice(0, 1200),
        category,
        source,
        embedding,
        ts: new Date().toISOString(),
        tokens: Math.ceil(chunk.length / 4),
        ingested: true,
      });
      added++;
    }
    if (added > 0) saveEmbeddings(entries);
    return added;
  } catch (e) {
    console.error('[JARVIS] indexIngestedNote error:', e.message);
    return 0;
  }
}

// POST /api/obsidian/ingest — create note from text, file content, or session
app.post('/api/obsidian/ingest', express.json({ limit: '10mb' }), async (req, res) => {
  try {
    const { type, text, category, fileName, fileContent, folderPath } = req.body;

    if (type === 'text' && text) {
      let title = '';
      let noteContent = text;
      let folder = '';
      let embCategory = 'knowledge';

      // Categoria explícita: usa mapping; senão, GPT-mini decide
      const mapEntry = INGEST_CATEGORY_MAP[category];
      if (mapEntry) {
        folder = mapEntry.folder;
        embCategory = mapEntry.emb;
      }

      if (openai && (!category || category === 'auto' || !mapEntry)) {
        try {
          const aiRes = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              { role: 'system', content: 'Organize this knowledge into an Obsidian note. Return JSON: {"title":"short title (max 60 chars)","folder":"best folder (Projetos|Negócios & Finanças|Pessoas|Aprendizados|Preferências|Programação & IA|Tecnologias)","content":"organized markdown with [[links]] to related concepts"}' },
              { role: 'user', content: text }
            ],
            response_format: { type: 'json_object' },
            max_tokens: 1500
          });
          const parsed = JSON.parse(aiRes.choices[0].message.content);
          title = parsed.title || title;
          folder = parsed.folder || folder || 'Geral';
          noteContent = parsed.content || text;
        } catch {}
      }

      // Title fallback: pega primeira frase ou começo do texto
      if (!title) {
        const firstSentence = text.split(/[.!?\n]/)[0].trim().slice(0, 60);
        title = firstSentence || `${category || 'Nota'} ${new Date().toISOString().slice(0, 10)}`;
      }

      const safeName = title.replace(/[<>:"/\\|?*]/g, '').substring(0, 80).trim() || 'Nota';
      const targetDir = folder ? path.join(OBSIDIAN_VAULT, folder) : OBSIDIAN_VAULT;
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

      // Dedupe: se já existe, sufixar com timestamp
      let filePath = path.join(targetDir, `${safeName}.md`);
      if (fs.existsSync(filePath)) {
        filePath = path.join(targetDir, `${safeName} (${Date.now()}).md`);
      }

      // Front matter para Obsidian
      const frontMatter = `---\ncreated: ${new Date().toISOString()}\ncategory: ${category || 'auto'}\n---\n\n# ${title}\n\n`;
      fs.writeFileSync(filePath, frontMatter + noteContent, 'utf-8');

      // Persistir em USER-PROFILE.md (sempre no prompt) para Pessoa/Preferência
      if (mapEntry?.persistToProfile) {
        appendToUserProfile(category, text);
      }

      // Indexar nos embeddings — sem isso o RAG NUNCA encontra
      const relPath = path.relative(OBSIDIAN_VAULT, filePath).replace(/\\/g, '/');
      const chunks = await indexIngestedNote({ text, category: embCategory, source: relPath, title });

      return res.json({
        ok: true,
        path: relPath,
        title,
        folder,
        embedded: chunks,
        in_profile: !!mapEntry?.persistToProfile,
      });
    }

    if (type === 'file' && fileContent) {
      // Save file content as note
      const name = (fileName || 'Imported').replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*]/g, '');
      const filePath = path.join(OBSIDIAN_VAULT, `${name}.md`);

      let content = fileContent;
      // If content is base64 (binary file), try to extract text
      if (fileContent.startsWith('data:')) {
        content = `# ${name}\n\n> Arquivo importado\n\n\`\`\`\n${fileContent.substring(0, 500)}...\n\`\`\``;
      }

      fs.writeFileSync(filePath, content, 'utf-8');
      return res.json({ ok: true, path: `${name}.md`, title: name });
    }

    if (type === 'folder' && folderPath) {
      // Ingest entire folder
      if (!fs.existsSync(folderPath)) return res.status(404).json({ error: 'Folder not found' });
      let count = 0;
      const files = fs.readdirSync(folderPath).filter(f => f.endsWith('.md') || f.endsWith('.txt'));
      for (const f of files) {
        const content = fs.readFileSync(path.join(folderPath, f), 'utf-8');
        const name = f.replace(/\.[^.]+$/, '');
        fs.writeFileSync(path.join(OBSIDIAN_VAULT, `${name}.md`), content, 'utf-8');
        count++;
      }
      return res.json({ ok: true, count, message: `${count} files ingested` });
    }

    if (type === 'session') {
      // Ingest from current session context
      const memoryFile = path.join(SYSTEM_DIR, 'JARVIS-MEMORY.md');
      const historyFile = path.join(SYSTEM_DIR, 'JARVIS-HISTORY.json');
      let sessionData = '';

      if (fs.existsSync(historyFile)) {
        try {
          const history = JSON.parse(fs.readFileSync(historyFile, 'utf-8'));
          const last10 = history.slice(-10);
          sessionData = last10.map(h => `[${h.role}] ${h.content}`).join('\n\n');
        } catch {}
      }

      if (!sessionData) {
        return res.json({ ok: false, error: 'No session data found' });
      }

      // Use GPT to extract valuable knowledge
      if (openai) {
        try {
          const aiRes = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              { role: 'system', content: 'Extract valuable knowledge from this session. Create 1-3 Obsidian notes. Return JSON array: [{"title":"...","content":"markdown with [[links]]","folder":"best folder name"}]. Only extract decisions, learnings, preferences, projects created. Skip trivial chat.' },
              { role: 'user', content: sessionData }
            ],
            response_format: { type: 'json_object' },
            max_tokens: 3000
          });
          const parsed = JSON.parse(aiRes.choices[0].message.content);
          const notes = Array.isArray(parsed) ? parsed : (parsed.notes || [parsed]);
          let created = 0;
          for (const note of notes) {
            if (!note.title) continue;
            const dir = note.folder ? path.join(OBSIDIAN_VAULT, note.folder) : OBSIDIAN_VAULT;
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            const safeName = note.title.replace(/[<>:"/\\|?*]/g, '').substring(0, 80);
            fs.writeFileSync(path.join(dir, `${safeName}.md`), note.content || '', 'utf-8');
            created++;
          }
          return res.json({ ok: true, count: created, notes: notes.map(n => n.title) });
        } catch (err) {
          return res.json({ ok: false, error: err.message });
        }
      }
      return res.json({ ok: false, error: 'OpenAI not configured for session analysis' });
    }

    res.status(400).json({ error: 'Invalid type. Use: text, file, folder, or session' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════
// MEMORY ADMIN — Inspect / Reset / Seed embeddings
// ═══════════════════════════════════════════════

// GET /api/memory/stats — quanto conhecimento o JARVIS tem indexado
app.get('/api/memory/stats', (req, res) => {
  try {
    const entries = loadEmbeddings();
    const byCategory = {};
    const bySource = { vault: 0, history: 0 };
    let oldestTs = null, newestTs = null;
    for (const e of entries) {
      byCategory[e.category] = (byCategory[e.category] || 0) + 1;
      if (e.source) bySource.vault++; else bySource.history++;
      if (!oldestTs || e.ts < oldestTs) oldestTs = e.ts;
      if (!newestTs || e.ts > newestTs) newestTs = e.ts;
    }
    res.json({
      ok: true,
      total: entries.length,
      max: MAX_EMBEDDINGS,
      byCategory,
      bySource,
      oldest: oldestTs,
      newest: newestTs,
      file: EMBEDDINGS_FILE,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /api/memory/seed-vault — indexa o vault Obsidian inteiro nos embeddings.
// Body: { reset?: boolean } — se true, apaga embeddings existentes antes.
app.post('/api/memory/seed-vault', express.json({ limit: '1mb' }), async (req, res) => {
  if (!openai) return res.status(503).json({ ok: false, error: 'OpenAI não configurado' });
  if (!fs.existsSync(OBSIDIAN_VAULT)) {
    return res.status(404).json({ ok: false, error: `Vault não encontrado: ${OBSIDIAN_VAULT}` });
  }

  const reset = !!(req.body && req.body.reset);

  const walkMd = (dir, out = []) => {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.')) continue;
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walkMd(full, out);
      else if (name.endsWith('.md')) out.push(full);
    }
    return out;
  };

  const categorizeFromPath = (filePath) => {
    const lower = filePath.toLowerCase();
    if (lower.includes('agentes')) return 'agent';
    if (lower.includes('skill')) return 'skill';
    if (lower.includes('workflow')) return 'workflow';
    if (lower.includes('decisoes') || lower.includes('decisões')) return 'decision';
    if (lower.includes('sistemas')) return 'system';
    if (lower.includes('tecnologias')) return 'tech';
    return 'knowledge';
  };

  // Fire and forget — long-running, retorna logo
  res.json({ ok: true, status: 'started', vault: OBSIDIAN_VAULT, message: 'Indexação em background. Verifique /api/memory/stats.' });

  (async () => {
    const startedAt = Date.now();
    let entries = reset ? [] : loadEmbeddings();
    const indexed = new Set(entries.filter(e => e.source).map(e => e.source));
    const files = walkMd(OBSIDIAN_VAULT);
    let added = 0, failed = 0;

    for (const file of files) {
      const rel = path.relative(OBSIDIAN_VAULT, file);
      if (indexed.has(rel)) continue;
      try {
        const content = fs.readFileSync(file, 'utf8').trim();
        if (!content) continue;
        const title = path.basename(file, '.md');
        const category = categorizeFromPath(rel);
        const full = `Note: ${title} (${rel})\n\n${content}`;
        for (const chunk of chunkText(full)) {
          const emb = await embed(chunk);
          if (!emb) { failed++; continue; }
          entries.push({
            text: chunk.slice(0, 1200),
            category,
            source: rel,
            embedding: emb,
            ts: new Date().toISOString(),
            tokens: Math.ceil(chunk.length / 4),
          });
          added++;
        }
        // checkpoint a cada 30 chunks
        if (added > 0 && added % 30 === 0) saveEmbeddings(entries);
      } catch (e) {
        failed++;
      }
    }
    saveEmbeddings(entries);
    console.log(`[JARVIS] seed-vault DONE: +${added} chunks, ${failed} failed, total=${entries.length} in ${(Date.now()-startedAt)/1000}s`);
  })().catch(e => console.error('[JARVIS] seed-vault error:', e.message));
});

// POST /api/memory/reset — apaga embeddings (irreversível)
app.post('/api/memory/reset', (req, res) => {
  try {
    saveEmbeddings([]);
    res.json({ ok: true, message: 'Embeddings reset' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/memory/search?q=...&k=10 — testar retrieval sem fazer chat
app.get('/api/memory/search', async (req, res) => {
  const query = (req.query.q || '').toString().trim();
  const k = Math.min(20, parseInt(req.query.k || '5', 10));
  if (!query) return res.status(400).json({ ok: false, error: 'missing q' });
  if (!openai) return res.status(503).json({ ok: false, error: 'OpenAI não configurado' });
  try {
    const queryEmb = await embed(query);
    if (!queryEmb) return res.json({ ok: true, results: [] });
    const entries = loadEmbeddings();
    const scored = entries.map(e => ({
      score: cosineSimilar(queryEmb, e.embedding),
      category: e.category,
      source: e.source || null,
      text: e.text.slice(0, 400),
      ts: e.ts,
    })).sort((a, b) => b.score - a.score).slice(0, k);
    res.json({ ok: true, count: entries.length, results: scored });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// GET /api/weather - Free weather data (no API key needed)
app.get('/api/weather', async (req, res) => {
  const city = req.query.city || req.query.c || '';
  const lang = req.query.lang || 'BR';
  const data = await fetchWeather(city, lang);
  if (data) res.json(data);
  else res.status(404).json({ error: 'Weather not found' });
});

// ═══════════════════════════════════════════════
// COMPUTER USE v2 — Ultimate System
// ═══════════════════════════════════════════════

// ── Screen State Daemon (Layer 0) ──
let screenStateDaemon = null;
let _screenState = { value: null, ts: 0 };
let _screenStateRestarts = 0;
const MAX_DAEMON_RESTARTS = 10;

function startScreenStateDaemon() {
  const script = path.join(JARVIS_DIR, 'system', 'screen-state.py');
  if (!fs.existsSync(script)) { console.log('[JARVIS] screen-state.py not found — will not retry'); return; }
  screenStateDaemon = spawn(PYTHON_CMD, ['-u', script, '--mode=stdout'], {
    cwd: JARVIS_DIR, stdio: ['ignore', 'pipe', 'pipe']
  });
  let buffer = '';
  screenStateDaemon.stdout.on('data', (data) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        _screenState.value = JSON.parse(line);
        _screenState.ts = Date.now();
        _screenStateRestarts = 0; // successful output — reset counter
      } catch {}
    }
  });
  screenStateDaemon.stderr.on('data', (d) => {
    const msg = d.toString().trim();
    if (msg) console.error('[ScreenState]', msg);
  });
  screenStateDaemon.on('exit', (code) => {
    console.log(`[JARVIS] Screen state daemon exited (${code})`);
    screenStateDaemon = null;
    _screenStateRestarts++;
    if (_screenStateRestarts >= MAX_DAEMON_RESTARTS) {
      console.error(`[JARVIS] Screen state daemon failed ${_screenStateRestarts} times — giving up`);
      return;
    }
    // Restart after 5s with exponential backoff capped at 30s
    const delay = Math.min(5000 * Math.pow(1.5, _screenStateRestarts - 1), 30000);
    setTimeout(startScreenStateDaemon, delay);
  });
  console.log('[JARVIS] Screen state daemon started');
}

// Start daemon on server boot (delayed 3s to not block startup)
setTimeout(startScreenStateDaemon, 3000);

// ── Clipboard Intelligence Daemon ──
let clipboardDaemon = null;
let _lastClipboard = null;
let _clipboardRestarts = 0;

function startClipboardDaemon() {
  const script = path.join(JARVIS_DIR, 'system', 'clipboard-intel.py');
  if (!fs.existsSync(script)) { console.log('[JARVIS] clipboard-intel.py not found — will not retry'); return; }
  clipboardDaemon = spawn(PYTHON_CMD, ['-u', script], {
    cwd: JARVIS_DIR, stdio: ['ignore', 'pipe', 'pipe']
  });
  let buffer = '';
  clipboardDaemon.stdout.on('data', (data) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        _lastClipboard = JSON.parse(line);
        _clipboardRestarts = 0; // successful output — reset counter
      } catch {}
    }
  });
  clipboardDaemon.on('exit', (code) => {
    console.log(`[JARVIS] Clipboard daemon exited (${code})`);
    clipboardDaemon = null;
    _clipboardRestarts++;
    if (_clipboardRestarts >= MAX_DAEMON_RESTARTS) {
      console.error(`[JARVIS] Clipboard daemon failed ${_clipboardRestarts} times — giving up`);
      return;
    }
    const delay = Math.min(5000 * Math.pow(1.5, _clipboardRestarts - 1), 30000);
    setTimeout(startClipboardDaemon, delay);
  });
  console.log('[JARVIS] Clipboard intelligence daemon started');
}
setTimeout(startClipboardDaemon, 4000);

// ── GET /api/screen-state — Current desktop state (instant, no screenshot) ──
app.get('/api/screen-state', (req, res) => {
  if (_screenState.value && (Date.now() - _screenState.ts < 5000)) {
    res.json(_screenState.value);
  } else {
    // Fallback: run screen-state.py once
    try {
      const script = path.join(JARVIS_DIR, 'system', 'screen-state.py');
      const result = execSync(`"${PYTHON_CMD}" -u "${script}" --mode=stdout`, {
        encoding: 'utf-8', timeout: 5000
      });
      const lines = result.trim().split('\n');
      const last = lines[lines.length - 1];
      res.json(JSON.parse(last));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
});

// ── GET /api/clipboard — Last clipboard analysis ──
app.get('/api/clipboard', (req, res) => {
  res.json(_lastClipboard || { clipboard: null, analysis: null });
});

// ═══════════════════════════════════════════════
// SANDBOX — Filtra ações geradas pela IA antes de executar
// ═══════════════════════════════════════════════

// Comandos shell permitidos (whitelist conservadora). Tudo fora dessa lista
// é bloqueado para prevenir uso indevido em caso de prompt injection.
const SHELL_WHITELIST = [
  // App / file open
  /^open(\s|$)/i,                       // macOS open
  /^start(\s|$)/i,                      // Windows start
  /^xdg-open(\s|$)/i,                   // Linux xdg-open
  // URLs / browser
  /^osascript\s+-e\s+["'][^"']+["']\s*$/i, // osascript inline simples
  // Comandos read-only comuns
  /^(ls|pwd|whoami|date|hostname|uname)(\s|$)/i,
  // System info macOS
  /^system_profiler(\s|$)/i,
  /^sysctl(\s+-n\s+[a-z._]+)?$/i,
  /^pmset\s+-g(\s|$)/i,
  /^vm_stat(\s|$)/i,
  // Networking utilities
  /^(curl|wget)\s+(-[A-Za-z]+\s+)*https?:\/\//i,
  // Notificações
  /^afplay\s+\/System\/Library\/Sounds\//i,
];

// Padrões SEMPRE bloqueados (mesmo se passem na whitelist por engano)
const SHELL_BLOCKLIST = [
  /\brm\s+-rf?\s+\//i,           // rm -rf /
  /\bsudo\b/i,                    // sudo qualquer coisa
  /\bdd\s+if=/i,                  // dd
  /\bmkfs(\.|\s)/i,               // format
  /\bchmod\s+-R\s+777/i,
  /\bchown\s+-R/i,
  />\s*\/dev\/sd[a-z]/i,          // sobrescrever disco
  /\bshutdown(\s|$)|\breboot(\s|$)|\bhalt(\s|$)/i,
  /\bcurl\s+[^|]*\|\s*(sh|bash|zsh)/i,  // curl | sh
  /\bwget\s+[^|]*\|\s*(sh|bash|zsh)/i,
  /\beval\s+/i,
  /\$\(.*\$\(/,                   // command substitution aninhada
  /;\s*(rm|sudo|chmod|chown)/i,
  /\|\s*(sh|bash|zsh|python|node|perl|ruby)\s*$/i,
];

function isShellCommandSafe(cmd) {
  if (!cmd || typeof cmd !== 'string') return { safe: false, reason: 'empty_command' };
  if (cmd.length > 2000) return { safe: false, reason: 'command_too_long' };

  // Blocklist sempre vence
  for (const p of SHELL_BLOCKLIST) {
    if (p.test(cmd)) return { safe: false, reason: `blocklist:${p.source.slice(0, 30)}` };
  }

  // Whitelist
  for (const p of SHELL_WHITELIST) {
    if (p.test(cmd)) return { safe: true };
  }

  return { safe: false, reason: 'not_in_whitelist' };
}

// Para `key` action — bloqueia atalhos destrutivos
const KEY_BLOCKLIST = new Set([
  'cmd+shift+option+esc', // force quit
  'ctrl+alt+del',
]);

function sandboxActions(actions) {
  if (!Array.isArray(actions)) return { safe: [], blocked: [] };
  const safe = [];
  const blocked = [];

  for (const action of actions) {
    if (!action || typeof action !== 'object') {
      blocked.push({ action, reason: 'invalid_action' });
      continue;
    }

    const type = (action.type || '').toLowerCase();

    if (type === 'shell') {
      const check = isShellCommandSafe(action.command);
      if (!check.safe) {
        blocked.push({ action, reason: check.reason });
        continue;
      }
    } else if (type === 'key') {
      const keys = (action.keys || action.key || '').toLowerCase().replace(/\s/g, '');
      if (KEY_BLOCKLIST.has(keys)) {
        blocked.push({ action, reason: 'dangerous_keys' });
        continue;
      }
    } else if (type === 'type') {
      // Bloquear `type` com payload massivo
      if (action.text && action.text.length > 5000) {
        blocked.push({ action, reason: 'type_too_long' });
        continue;
      }
    } else if (type === 'app_close') {
      // Não fechar processos críticos do sistema
      const critical = /(?:WindowServer|Finder|loginwindow|launchd|Dock|SystemUIServer|Cursor|Code|node|Terminal)/i;
      if (critical.test(action.window || action.handle || '')) {
        blocked.push({ action, reason: 'critical_process' });
        continue;
      }
    }

    safe.push(action);
  }

  return { safe, blocked };
}

// ── POST /api/computer-use/v2 — JARVIS Computer Use v3: Vision-First + Observe-Act Loop ──
app.post('/api/computer-use/v2', express.json({ limit: '10mb' }), async (req, res) => {
  const { task, language = 'BR' } = req.body;
  if (!task) return res.status(400).json({ error: 'task required' });
  const t0 = Date.now();

  try {
    // ═══ STEP 1: Screen State (instant from daemon cache) ═══
    const state = _screenState.value || {};
    const stateText = state.fg
      ? `Foreground: "${state.fg.title}" (${state.fg.proc})\nOpen windows: ${(state.windows || []).map(w => w.title).filter(t => t && t !== 'Program Manager').join(', ')}\nMonitors: ${(state.monitors || []).length}\nCursor: (${state.cursor?.[0]}, ${state.cursor?.[1]})`
      : 'Screen state unavailable';

    // ═══ STEP 2: Auto UI Inspection (foreground window elements) ═══
    let uiElements = '';
    if (state.fg && state.fg.title) {
      try {
        const uiaScript = path.join(JARVIS_DIR, 'system', 'ui-automation.py');
        const inspectPlan = { actions: [{ type: 'uia_tree', window: state.fg.title, depth: 3 }] };
        const uiaResult = spawnSync(PYTHON_CMD, ['-u', uiaScript], {
          input: JSON.stringify(inspectPlan), encoding: 'utf-8', timeout: 5000, maxBuffer: 1024 * 1024
        });
        if (uiaResult.stdout) {
          const lines = uiaResult.stdout.trim().split('\n').filter(l => l.trim());
          for (const line of lines) {
            try {
              const parsed = JSON.parse(line);
              if (parsed.tree) {
                // Flatten tree to list of clickable elements
                const elements = [];
                function flattenTree(node, depth = 0) {
                  if (!node) return;
                  if (node.name && node.control_type && depth < 3) {
                    elements.push(`${node.control_type}: "${node.name}"`);
                  }
                  if (node.children) node.children.forEach(c => flattenTree(c, depth + 1));
                }
                flattenTree(parsed.tree);
                if (elements.length > 0) {
                  uiElements = `\nFOREGROUND WINDOW UI ELEMENTS (use these names for uia_click):\n${elements.slice(0, 40).join('\n')}`;
                }
              }
            } catch {}
          }
        }
      } catch {}
    }

    // ═══ STEP 3: Vision — ALWAYS capture screenshot ═══
    let screenshotData = null;
    try {
      const ssScript = path.join(JARVIS_DIR, 'system', 'screenshot.py');
      const ssResult = spawnSync(PYTHON_CMD, [ssScript, '1'], {
        encoding: 'utf-8', timeout: 8000, maxBuffer: 30 * 1024 * 1024
      });
      if (ssResult.stdout) {
        const ssJson = JSON.parse(ssResult.stdout.trim());
        screenshotData = ssJson.data; // base64 JPEG
      }
    } catch {}

    console.log(`[JARVIS CU v3] State: ${stateText.split('\n')[0]} | UI elements: ${uiElements ? 'YES' : 'NO'} | Screenshot: ${screenshotData ? 'YES' : 'NO'}`);

    // ═══ STEP 4: Build planner prompt WITH vision + UI elements ═══
    const plannerPrompt = `You are JARVIS, an AI controlling a Windows 11 PC. The user is watching everything you do in real-time.

CURRENT SCREEN STATE:
${stateText}
${uiElements}
${screenshotData ? '\n[A screenshot of the current screen is attached. Use it to identify exact positions of UI elements, buttons, and text fields.]' : ''}

AVAILABLE ACTIONS (JSON array, executed in order):
- {"type":"shell","command":"..."} — run shell command (start apps, run scripts, open URLs)
- {"type":"app_focus","title":"..."} — bring window to front (partial title match)
- {"type":"app_close","title":"..."} — close window gracefully
- {"type":"app_minimize","title":"..."} / {"type":"app_maximize","title":"..."}
- {"type":"key","keys":"ctrl+c"} — keyboard shortcut
- {"type":"type","text":"..."} — type text (clipboard paste, supports Unicode/Portuguese)
- {"type":"click","x":N,"y":N} — click at screen coordinates (use ONLY if no UI element available)
- {"type":"uia_click","window":"...","name":"...","control_type":"..."} — click by UI automation name (PREFERRED)
- {"type":"uia_set_value","window":"...","name":"...","value":"..."} — fill input field
- {"type":"uia_get_text","window":"...","name":"..."} — read text from element
- {"type":"scroll","direction":"down","amount":5} — scroll
- {"type":"wait","ms":1000} — wait milliseconds
- {"type":"wait_for","title_contains":"...","timeout":10000} — wait for window

CRITICAL RULES:
1. Use "shell" to open apps: start excel, start chrome URL, start notepad
2. ALWAYS add wait + wait_for after launching any app
3. For Excel: open → wait → Escape (close start screen) → type headers with Tab between cells, Enter for new row
4. For Chrome/YouTube: start chrome "https://www.youtube.com/results?search_query=QUERY"
5. ALWAYS prefer "uia_click" with element names from the UI ELEMENTS list above
6. Only use "click" with x,y coordinates as LAST RESORT when no UI element name is available
7. ${screenshotData ? 'Use the attached screenshot to identify positions of buttons and elements' : 'No screenshot available — use UI element names or standard app layouts'}
8. Plan EVERY step. Don't skip anything. Be thorough.

TASK: ${task}

Respond with ONLY a JSON object: {"actions":[...], "expected":"description of what the user will see when done"}`;

    // ═══ STEP 5: Get plan from Claude ═══
    const planResult = await new Promise((resolve, reject) => {
      const proc = spawn(CLAUDE_CMD, [
        '--print', '--output-format', 'text',
        '--model', 'claude-sonnet-4-6',
        '--dangerously-skip-permissions'
      ], { shell: true, cwd: JARVIS_DIR, timeout: 30000 });
      proc.stdin.write(plannerPrompt);
      proc.stdin.end();
      let stdout = '', stderr = '';
      proc.stdout.on('data', d => { stdout += d; });
      proc.stderr.on('data', d => { stderr += d; });
      proc.on('close', (code) => {
        if (code === 0 && stdout.trim()) resolve(stdout.trim());
        else reject(new Error(stderr || `exit code ${code}`));
      });
      proc.on('error', reject);
    });

    // Parse plan
    let plan;
    try {
      const jsonMatch = planResult.match(/\{[\s\S]*\}/);
      plan = jsonMatch ? JSON.parse(jsonMatch[0]) : null;
    } catch {
      return res.json({ ok: false, error: 'Failed to parse plan', raw: planResult.substring(0, 500) });
    }
    if (!plan || !plan.actions || !plan.actions.length) {
      return res.json({ ok: false, error: 'Empty plan', raw: planResult.substring(0, 500) });
    }

    // ═══ STEP 6a: Sandbox — bloqueia ações perigosas ANTES de chainar ═══
    const sandboxResult = sandboxActions(plan.actions);
    if (sandboxResult.blocked.length > 0) {
      console.warn(`[JARVIS CU v3] Sandbox BLOCKED ${sandboxResult.blocked.length} actions:`,
        sandboxResult.blocked.map(b => `${b.action.type}:${b.reason}`).join('; '));
    }
    plan.actions = sandboxResult.safe;
    if (!plan.actions.length) {
      return res.json({
        ok: false,
        error: 'all_actions_blocked_by_sandbox',
        blocked: sandboxResult.blocked,
      });
    }

    // ═══ STEP 6: Smart Action Chaining — auto-insert waits ═══
    const smartActions = [];
    for (let i = 0; i < plan.actions.length; i++) {
      const action = plan.actions[i];
      smartActions.push(action);

      // After shell commands that open apps, ensure wait exists
      if (action.type === 'shell' && /^start\s/i.test(action.command || '')) {
        const next = plan.actions[i + 1];
        if (!next || (next.type !== 'wait' && next.type !== 'wait_for')) {
          smartActions.push({ type: 'wait', ms: 2000 });
        }
      }
    }
    plan.actions = smartActions;

    console.log(`[JARVIS CU v3] Plan: ${plan.actions.length} actions | Expected: ${plan.expected || 'N/A'}`);

    // ═══ STEP 7: Execute plan ═══
    const uiaScript = path.join(JARVIS_DIR, 'system', 'ui-automation.py');

    async function executePlan(actionPlan) {
      return new Promise((resolve, reject) => {
        const proc = spawn(PYTHON_CMD, ['-u', uiaScript], {
          cwd: JARVIS_DIR, stdio: ['pipe', 'pipe', 'pipe'], timeout: 90000
        });
        proc.stdin.write(JSON.stringify(actionPlan));
        proc.stdin.end();
        let stdout = '', stderr = '';
        proc.stdout.on('data', d => { stdout += d; });
        proc.stderr.on('data', d => { stderr += d; });
        proc.on('close', (code) => {
          const results = stdout.trim().split('\n').filter(l => l.trim()).map(l => {
            try { return JSON.parse(l); } catch { return { raw: l }; }
          });
          resolve({ code, results, stderr: stderr.trim() });
        });
        proc.on('error', reject);
      });
    }

    const execResult = await executePlan(plan);
    const failed = execResult.results.filter(r => r.ok === false);
    const totalActions = plan.actions.length;

    // ═══ STEP 8: Observe-Act Loop — replan if actions failed ═══
    let replanAttempts = 0;
    let finalResult = execResult;

    if (failed.length > 0 && failed.length <= Math.ceil(totalActions / 2)) {
      console.log(`[JARVIS CU v3] ${failed.length}/${totalActions} failed. Starting replan...`);

      while (replanAttempts < 2 && failed.length > 0) {
        replanAttempts++;

        // Get fresh screen state after execution
        const freshState = _screenState.value || {};
        const freshStateText = freshState.fg
          ? `Foreground: "${freshState.fg.title}" (${freshState.fg.proc})`
          : 'Unknown';

        const failedDetails = failed.map(f => `Action "${f.type || 'unknown'}": ${f.error || f.detail || 'failed'}`).join('\n');

        const replanPrompt = `You are JARVIS. Some actions failed during PC control. Fix them.

CURRENT SCREEN STATE: ${freshStateText}
ORIGINAL TASK: ${task}
EXPECTED RESULT: ${plan.expected || 'N/A'}

FAILED ACTIONS:
${failedDetails}

Generate ONLY corrective actions as JSON: {"actions":[...], "expected":"..."}
Focus on what FAILED. Don't repeat successful actions.`;

        try {
          const replanResult = await new Promise((resolve, reject) => {
            const proc = spawn(CLAUDE_CMD, [
              '--print', '--output-format', 'text',
              '--model', 'claude-haiku-4-5-20251001',
              '--dangerously-skip-permissions'
            ], { shell: true, cwd: JARVIS_DIR, timeout: 15000 });
            proc.stdin.write(replanPrompt);
            proc.stdin.end();
            let stdout = '';
            proc.stdout.on('data', d => { stdout += d; });
            proc.on('close', () => resolve(stdout.trim()));
            proc.on('error', reject);
          });

          const replanMatch = replanResult.match(/\{[\s\S]*\}/);
          if (replanMatch) {
            const fixPlan = JSON.parse(replanMatch[0]);
            if (fixPlan.actions && fixPlan.actions.length > 0) {
              console.log(`[JARVIS CU v3] Replan ${replanAttempts}: ${fixPlan.actions.length} corrective actions`);
              finalResult = await executePlan(fixPlan);
              const newFailed = finalResult.results.filter(r => r.ok === false);
              if (newFailed.length === 0) break; // Fixed!
            }
          }
        } catch (replanErr) {
          console.error(`[JARVIS CU v3] Replan ${replanAttempts} failed:`, replanErr.message);
          break;
        }
      }
    }

    // ═══ STEP 9: Response ═══
    const elapsed = Date.now() - t0;
    const allResults = [...execResult.results, ...(finalResult !== execResult ? finalResult.results : [])];
    const totalFailed = allResults.filter(r => r.ok === false).length;
    const totalSuccess = allResults.filter(r => r.ok === true).length;

    console.log(`[JARVIS CU v3] Done in ${elapsed}ms | ${totalSuccess} success | ${totalFailed} failed | ${replanAttempts} replans`);

    res.json({
      ok: totalFailed === 0 || totalSuccess > totalFailed,
      plan: totalActions + ' actions planned',
      executed: allResults.length,
      failed: totalFailed,
      replans: replanAttempts,
      expected: plan.expected,
      elapsed: elapsed,
      details: allResults
    });

  } catch (err) {
    console.error('[JARVIS CU v3] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/browser-control — CDP browser automation ──
app.post('/api/browser-control', express.json(), async (req, res) => {
  try {
    const script = path.join(JARVIS_DIR, 'system', 'browser-control.py');
    const proc = spawn(PYTHON_CMD, ['-u', script, '--auto-connect'], {
      cwd: JARVIS_DIR, stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000
    });
    proc.stdin.write(JSON.stringify(req.body) + '\n');
    proc.stdin.end();

    let stdout = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.on('close', () => {
      try {
        const lines = stdout.trim().split('\n').filter(l => l.trim());
        const last = lines[lines.length - 1];
        res.json(JSON.parse(last));
      } catch { res.json({ ok: false, error: 'Parse error', raw: stdout }); }
    });
    proc.on('error', (err) => res.status(500).json({ error: err.message }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/files/search — File Intelligence search ──
app.post('/api/files/search', express.json(), async (req, res) => {
  try {
    const { query, cmd = 'search' } = req.body;
    const script = path.join(JARVIS_DIR, 'system', 'file-index.py');
    const args = cmd === 'search' ? [script, 'search', query || '']
               : cmd === 'recent' ? [script, 'recent', String(req.body.days || 7)]
               : cmd === 'large'  ? [script, 'large', String(req.body.mb || 100)]
               : cmd === 'organize' ? [script, 'organize', req.body.path || '']
               : [script, 'search', query || ''];

    const result = execSync(`"${PYTHON_CMD}" ${args.map(a => `"${a}"`).join(' ')}`, {
      encoding: 'utf-8', timeout: 30000, maxBuffer: 10 * 1024 * 1024
    });
    res.json(JSON.parse(result.trim()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/workflow — Workflow Recording & Replay ──
app.post('/api/workflow', express.json(), async (req, res) => {
  try {
    const { action, name, speed } = req.body;
    const script = path.join(JARVIS_DIR, 'system', 'workflow-recorder.py');

    if (action === 'list') {
      const result = execSync(`"${PYTHON_CMD}" "${script}" list`, { encoding: 'utf-8', timeout: 5000 });
      return res.json(JSON.parse(result.trim()));
    }

    if (action === 'replay' && name) {
      const args = [`"${PYTHON_CMD}"`, `"${script}"`, 'replay', `"${name}"`];
      if (speed) args.push(`--speed=${speed}`);
      const proc = spawn(PYTHON_CMD, [script, 'replay', name, ...(speed ? [`--speed=${speed}`] : [])], {
        cwd: JARVIS_DIR, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000
      });
      let stdout = '';
      proc.stdout.on('data', d => { stdout += d; });
      proc.on('close', (code) => { res.json({ ok: code === 0, output: stdout }); });
      proc.on('error', (err) => { res.status(500).json({ error: err.message }); });
      return;
    }

    res.status(400).json({ error: 'action required: list, replay' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ═══════════════════════════════════════════════
// ═══════════════════════════════════════════════
// COWORK MODE — JARVIS observa e ajuda em paralelo
// ═══════════════════════════════════════════════
let coworkActive = false;
let coworkInterval = null;
let coworkLastState = '';
let coworkScreenContext = ''; // Current screen context for voice queries

app.post('/api/cowork/start', (req, res) => {
  if (coworkActive) return res.json({ ok: true, status: 'already running' });
  coworkActive = true;

  coworkInterval = setInterval(async () => {
    if (!coworkActive || !_screenState.value) return;

    const state = _screenState.value;
    const fg = state.fg;
    if (!fg || !fg.title) return;

    // Só analisa se o contexto mudou (janela diferente)
    const currentContext = fg.title + '|' + fg.proc;
    if (currentContext === coworkLastState) return;
    coworkLastState = currentContext;

    // Análise leve: Claude decide se tem algo útil pra fazer
    try {
      const analysisPrompt = `You are JARVIS, an AI assistant observing the user's screen in real-time. You act as a knowledgeable professor and executive assistant.

Current window: "${fg.title}" (${fg.proc})
Other open windows: ${(state.windows || []).slice(0, 5).map(w => w.title).join(', ')}

Based on this context:
1. Be aware of what the user is working on
2. If they ask a question via voice, you'll have this context
3. Only proactively suggest if something is genuinely useful

Reply with JSON: {"action":"none","context":"brief note about what user is doing"} if nothing to suggest, or {"action":"suggest","message":"brief helpful suggestion in Portuguese","context":"what user is doing"} if you have something useful.
Keep suggestions rare and high-value. Max 1 sentence.`;

      const proc = spawn(CLAUDE_CMD, [
        '--print', '--output-format', 'text',
        '--model', 'claude-haiku-4-5-20251001',
        '--dangerously-skip-permissions'
      ], { shell: true, cwd: JARVIS_DIR, timeout: 15000 });

      proc.stdin.write(analysisPrompt);
      proc.stdin.end();

      let stdout = '';
      proc.stdout.on('data', d => { stdout += d; });
      proc.on('close', () => {
        try {
          const match = stdout.match(/\{[\s\S]*\}/);
          if (match) {
            const result = JSON.parse(match[0]);
            // Save screen context for voice queries
            if (result.context) coworkScreenContext = result.context;
            if (result.action === 'suggest' && result.message) {
              pushNotification({ type: 'cowork-suggest', message: result.message });
              console.log(`[JARVIS Cowork] 💡 ${result.message}`);
            }
          }
        } catch {}
      });
    } catch {}
  }, 10000); // Analisa a cada 10 segundos

  console.log('[JARVIS] Cowork mode ACTIVATED');
  res.json({ ok: true, status: 'started' });
});

app.post('/api/cowork/stop', (req, res) => {
  coworkActive = false;
  if (coworkInterval) { clearInterval(coworkInterval); coworkInterval = null; }
  coworkLastState = '';
  console.log('[JARVIS] Cowork mode DEACTIVATED');
  res.json({ ok: true, status: 'stopped' });
});

app.get('/api/cowork/status', (req, res) => {
  res.json({ active: coworkActive });
});


// DESKTOP PET LAUNCHER
// ═══════════════════════════════════════════════
let petProcess = null;
let petRunning = false;

app.post('/api/pet/launch', (req, res) => {
  // Toggle: se rodando, mata o pet (process group, não só o pid principal — detached)
  if (petRunning && petProcess) {
    try {
      // Unix: kill com -pid mata o grupo inteiro; Windows: taskkill
      if (process.platform === 'win32') {
        try { execSync(`taskkill /pid ${petProcess.pid} /T /F`, { windowsHide: true }); } catch {}
      } else {
        try { process.kill(-petProcess.pid, 'SIGTERM'); } catch {
          try { process.kill(petProcess.pid, 'SIGTERM'); } catch {}
        }
      }
    } catch {}
    petProcess = null;
    petRunning = false;
    return res.json({ ok: true, action: 'closed', message: 'Desktop Pet fechado.' });
  }

  const petDir = path.join(__dirname, 'pet');
  const electronBinRel = process.platform === 'darwin'
    ? path.join('electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
    : process.platform === 'win32'
      ? path.join('electron', 'dist', 'electron.exe')
      : path.join('electron', 'dist', 'electron');
  const electronExe = path.join(petDir, 'node_modules', electronBinRel);

  // Pre-flight: verifica que electron está instalado (evita ENOENT async).
  if (!fs.existsSync(electronExe)) {
    return res.status(503).json({
      ok: false,
      error: 'electron_not_installed',
      message: 'Desktop Pet não instalado. Rode no terminal: cd pet && npm install',
      expectedPath: electronExe,
    });
  }

  try {
    petProcess = spawn(electronExe, ['.'], {
      cwd: petDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });

    // CRÍTICO: 'error' é async — sem este handler, ENOENT vira uncaughtException.
    petProcess.on('error', (err) => {
      console.error('[JARVIS Pet] spawn error:', err.message);
      petRunning = false;
      petProcess = null;
    });
    petProcess.on('exit', (code) => {
      console.log(`[JARVIS Pet] exited code=${code}`);
      petRunning = false;
      petProcess = null;
    });

    petRunning = true;
    petProcess.unref();
    res.json({ ok: true, action: 'opened', message: 'Desktop Pet aberto!' });
  } catch (err) {
    petProcess = null;
    petRunning = false;
    res.status(500).json({ ok: false, error: err.message });
  }
});

// PET MIC STATE — broadcast mic state to cockpit clients
let petMicActive = false;
app.post('/api/pet/mic-state', (req, res) => {
  petMicActive = req.body.active || false;
  pushNotification({ type: 'pet-mic', active: petMicActive });
  broadcastPet({ type: 'mic-state', active: petMicActive });
  console.log(`[JARVIS Pet] Mic ${petMicActive ? 'ON — Cowork + Voice active' : 'OFF'}`);
  res.json({ ok: true, active: petMicActive });
});

app.get('/api/pet/mic-state', (req, res) => {
  res.json({ active: petMicActive });
});

// ═══════════════════════════════════════════════
// PET STREAM (SSE) — push state em tempo real, sem polling
// ═══════════════════════════════════════════════
const petStreamClients = new Set();

function broadcastPet(payload) {
  const data = `data: ${JSON.stringify({ ...payload, ts: Date.now() })}\n\n`;
  for (const res of petStreamClients) {
    try { res.write(data); } catch {}
  }
}

function petCurrentState() {
  // mapeia para os estados do desenho (idle/listening/thinking/speaking)
  if (_lastAction && _lastAction.kind === 'busy') return 'thinking';
  if (petMicActive) return 'listening';
  return 'idle';
}

app.get('/api/pet/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  petStreamClients.add(res);

  // Estado inicial
  res.write(`data: ${JSON.stringify({
    type: 'snapshot',
    online: true,
    state: petCurrentState(),
    mic: petMicActive,
    ts: Date.now(),
  })}\n\n`);

  // Heartbeat a cada 25s para manter conexão viva
  const heartbeat = setInterval(() => {
    try { res.write(`: ping\n\n`); } catch {}
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    petStreamClients.delete(res);
  });

  console.log(`[JARVIS Pet] SSE client connected (total: ${petStreamClients.size})`);
});

// LEGACY ENDPOINTS (kept for backward compatibility)
// ═══════════════════════════════════════════════

// GET /api/screenshot - Capture screen directly via Python (no browser sharing needed)
// ?monitor=1 (primary), ?monitor=2 (second), ?monitor=all (all stitched), ?monitor=info (list)
app.get('/api/screenshot', (req, res) => {
  try {
    const monitor = req.query.monitor || '1';
    const scriptPath = path.join(JARVIS_DIR, 'system', 'screenshot.py');
    const result = execSync(`"${PYTHON_CMD}" "${scriptPath}" ${monitor}`, {
      encoding: 'utf-8', timeout: 15000, maxBuffer: 30 * 1024 * 1024
    });
    res.json(JSON.parse(result.trim()));
  } catch (err) {
    console.error('[JARVIS] Screenshot error:', err.message?.slice(0, 200));
    res.status(500).json({ error: 'Screenshot failed' });
  }
});

// POST /api/computer-use - Execute mouse/keyboard action on screen
app.post('/api/computer-use', (req, res) => {
  try {
    const scriptPath = path.join(JARVIS_DIR, 'system', 'computer-action.py');
    const argsJson = JSON.stringify(req.body).replace(/"/g, '\\"');
    execSync(`"${PYTHON_CMD}" "${scriptPath}" "${argsJson}"`, { timeout: 10000, shell: true });
    res.json({ success: true, action: req.body.action });
  } catch (err) {
    console.error('[JARVIS] Computer-use error:', err.message?.slice(0, 200));
    res.status(500).json({ error: err.message?.slice(0, 200) });
  }
});

// POST /api/computer-use/task - Claude analyses screen and performs actions autonomously
app.post('/api/computer-use/task', async (req, res) => {
  const { task, language = 'BR' } = req.body || {};
  if (!task) return res.status(400).json({ error: 'No task provided' });
  if (!claudeCliAvailable) return res.status(503).json({ error: 'Claude CLI not available' });

  console.log(`[JARVIS] Computer-use task: ${task}`);

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache');

  const prompt = `You are JARVIS controlling the user's Windows computer. You have these tools available via HTTP:

1. GET /api/screenshot - captures the screen, returns { data: "data:image/jpeg;base64,..." }
2. POST /api/computer-use - performs actions:
   - { action: "click", x: 100, y: 200 }
   - { action: "doubleclick", x: 100, y: 200 }
   - { action: "rightclick", x: 100, y: 200 }
   - { action: "type", text: "hello world" }
   - { action: "typewrite", text: "texto em português" } (supports unicode via clipboard)
   - { action: "hotkey", key: "ctrl+c" }
   - { action: "press", key: "enter" }
   - { action: "scroll", y: 3 } (positive=up, negative=down)
   - { action: "move", x: 100, y: 200 }

TASK: ${task}

INSTRUCTIONS:
1. First take a screenshot to see the current screen state
2. Analyze what you see and plan your actions
3. Execute each action step by step using Bash to call the API:
   - Screenshot: curl -s http://localhost:${PORT}/api/screenshot
   - Actions: curl -s -X POST http://localhost:${PORT}/api/computer-use -H "Content-Type: application/json" -d '{"action":"click","x":100,"y":200}'
4. After each action, take another screenshot to verify the result
5. Continue until the task is complete
6. Report what you did

IMPORTANT: Use curl to call the APIs. The server is running on localhost:${PORT}.
Work step by step. Take screenshots between actions to see results.
For typing Portuguese/Spanish text, use "typewrite" action (uses clipboard).
To open programs: use hotkey "win+r", type the program name, press enter.
To open URLs: use Bash "start https://..." command directly.`;

  try {
    const proc = spawn(CLAUDE_CMD, [
      '--print', '--output-format', 'text',
      '--dangerously-skip-permissions'
    ], {
      cwd: JARVIS_DIR, env: process.env, shell: true
    });

    proc.stdin.write(prompt);
    proc.stdin.end();

    proc.stdout.on('data', data => {
      try { res.write(data); } catch {}
    });
    proc.stderr.on('data', data => {
      const msg = data.toString().trim();
      if (msg && !msg.includes('ExperimentalWarning')) {
        console.error('[JARVIS CU stderr]', msg);
      }
    });
    proc.on('close', code => {
      console.log(`[JARVIS] Computer-use task done (code ${code})`);
      notifyBuildComplete(task, 'Computer use task completed', language);
      try { res.end(); } catch {}
    });
    proc.on('error', err => {
      try { res.write(`[error] ${err.message}`); res.end(); } catch {}
    });

    setTimeout(() => { try { proc.kill(); } catch {} }, 120000);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ========== DISABLE EXCEL AUTORECOVERY (prevents recovery panel on close) ==========
try {
  if (IS_WIN) {
    execSync('reg add "HKCU\\Software\\Microsoft\\Office\\16.0\\Excel\\Options" /v AutoRecoverEnabled /t REG_DWORD /d 0 /f', { stdio: 'ignore' });
  } else if (IS_MAC) {
    execSync('defaults write com.microsoft.Excel AutoRecoverEnabled -bool false', { stdio: 'ignore' });
  }
} catch {}

// ========== START SERVER ==========
const server = app.listen(PORT, () => {
  const chrome = findChrome();
  console.log('');
  console.log('  ==========================================');
  console.log('    J A R V I S   —   System Status');
  console.log('  ==========================================');
  console.log('');
  console.log(`  Server:     http://localhost:${PORT}`);
  console.log(`  Directory:  ${JARVIS_DIR}`);
  console.log(`  OpenAI:     ${openai ? '✅ Connected (Voice + TTS + STT)' : '❌ Not configured — voice disabled'}`);
  console.log(`  Claude CLI: ${cliExists ? '✅ Found — verifying auth in background...' : '❌ Not installed'}`);
  console.log(`  Chrome:     ${chrome ? '✅ ' + chrome : '⚠️  Using bundled Chromium'}`);
  console.log(`  Python:     ${fs.existsSync(PYTHON_CMD) ? '✅ Python 3.11' : '⚠️  Not found — Excel features disabled'}`);
  console.log('');
  if (!cliExists) {
    console.log('  ⚠️  WARNING: Claude Code CLI not found.');
    console.log('  ⚠️  Install: npm install -g @anthropic-ai/claude-code');
    console.log('  ⚠️  Then run: claude (to login)');
    console.log('');
  }
  if (!openai) {
    console.log('  ⚠️  WARNING: Voice is DISABLED.');
    console.log('  ⚠️  Add OPENAI_API_KEY to .env file.');
    console.log('');
  }
  console.log('  ✅ Server ready. Accepting requests.');
  console.log('');
  console.log('  ==========================================');
  console.log('');

  // Kick off async auth check AFTER server is listening (non-blocking)
  if (cliExists) {
    checkClaudeCliAuth().then(() => {
      if (claudeCliAvailable) {
        console.log('[JARVIS] ✅ Claude auth verified. Task execution ENABLED.');
        console.log(`[JARVIS] ✅ Pools: Opus×${pools.opus.pool.length} Sonnet×${pools.sonnet.pool.length} Haiku×${pools.haiku.pool.length}`);
      }
    });
  }
});

// Graceful shutdown — kill warm pools and daemons
function gracefulShutdown() {
  console.log('\n[JARVIS] Shutting down gracefully...');
  // Kill warm pool processes
  ['opus', 'sonnet', 'haiku'].forEach(m => {
    if (pools[m]) pools[m].pool.forEach(p => { try { p.kill(); } catch {} });
  });
  // Kill daemons
  try { if (typeof screenStateDaemon !== 'undefined' && screenStateDaemon) screenStateDaemon.kill(); } catch {}
  try { if (typeof clipboardDaemon !== 'undefined' && clipboardDaemon) clipboardDaemon.kill(); } catch {}
  // Close server
  server.close(() => { process.exit(0); });
  setTimeout(() => { process.exit(1); }, 5000); // Force exit after 5s
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

// Handle port already in use
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[JARVIS] Port ${PORT} already in use. Close the other JARVIS instance or set PORT in .env`);
    process.exit(1);
  }
  throw err;
});
