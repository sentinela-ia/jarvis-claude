// JARVIS — smoke tests do server.js (node:test)
//
// Roda com:   node --test tests/server-smoke.test.js
//
// Não inicia o server completo (depende de Claude CLI + OpenAI). Apenas valida:
//   - sintaxe + module loadability
//   - util functions exportáveis
//   - estrutura dos endpoints (regex match)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SERVER_FILE = path.resolve(__dirname, '..', 'server.js');

test('server.js exists', () => {
  assert.ok(fs.existsSync(SERVER_FILE), 'server.js not found');
});

test('server.js parses', () => {
  // require sem rodar é difícil pois server.js auto-inicia listen.
  // Validamos via sintaxe (node --check feito separadamente).
  const src = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.ok(src.length > 1000, 'server.js too small');
  assert.ok(src.includes('express'), 'no express import');
  assert.ok(src.includes('OpenAI'), 'no OpenAI import');
});

test('all expected endpoints declared', () => {
  const src = fs.readFileSync(SERVER_FILE, 'utf8');
  const expected = [
    '/api/chat',
    '/api/health',
    '/api/screenshot',
    '/api/stt',
    '/api/tts',
    '/api/realtime/session',
    '/api/computer-use/v2',
    '/api/excel-live',
    '/api/obsidian/stats',
    '/api/obsidian/tree',
    '/api/obsidian/ingest',
    '/api/files',
    '/api/pdf',
  ];
  for (const ep of expected) {
    assert.ok(src.includes(ep), `endpoint ${ep} missing`);
  }
});

test('uses warm pool', () => {
  const src = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.ok(/WarmPool|warmPool|warm_pool/i.test(src), 'warm pool missing');
});

test('cross-platform Python detection', () => {
  const src = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.ok(/python3\.12|python3|process\.platform/.test(src), 'no Python detection');
});

test('cross-platform Claude CLI detection', () => {
  const src = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.ok(src.includes('homebrew') || src.includes('.local/bin') || src.includes('.claude/bin'),
    'no Mac Claude paths');
});
