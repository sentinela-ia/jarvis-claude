// JARVIS bootstrap (CommonJS) — registra filtros de warnings ANTES de qualquer
// import do server.js (ESM), depois carrega o server normalmente.
//
// Por quê: o OpenAI SDK depende de `whatwg-url` que ainda usa o módulo nativo
// `punycode` (DEP0040). Esse warning é emitido durante o carregamento da dep,
// antes do server.js conseguir registrar seu próprio handler.
//
// Uso: `node start.cjs` (substitui `node server.js` em scripts de produção).

'use strict';

// Intercepta process.emitWarning antes que qualquer import carregue libs.
const origEmitWarning = process.emitWarning;
process.emitWarning = function (warning, typeOrOpts, code, ctor) {
  // Quando chamado com objeto de opções (forma moderna)
  if (typeOrOpts && typeof typeOrOpts === 'object') {
    if (typeOrOpts.code === 'DEP0040') return;
  } else if (code === 'DEP0040') {
    return;
  }
  // Forma legacy: warning vem como string com nome do código embutido
  if (typeof warning === 'string' && warning.includes('punycode')) return;
  return origEmitWarning.apply(process, arguments);
};

// Bloqueia também via listener (defesa em camadas — se algo emitir sem passar
// pelo emitWarning interceptado)
process.on('warning', (w) => {
  if (w && w.code === 'DEP0040') return; // suprimido
  // Outros warnings vão pro stderr normalmente:
  console.warn(`(node:${process.pid}) [${w.code || 'WARN'}] ${w.name}: ${w.message}`);
});

// Carrega o server real (ESM) — usa pathToFileURL pra compatibilidade Windows
const { pathToFileURL } = require('node:url');
const path = require('node:path');
import(pathToFileURL(path.join(__dirname, 'server.js')).href).catch((err) => {
  console.error('[JARVIS bootstrap] Failed to load server.js:', err);
  process.exit(1);
});
