#!/usr/bin/env node
// JARVIS — Seed inicial de memory-embeddings.json a partir do vault Obsidian
//
// Indexa todas as notas .md do vault como conhecimento RAG, dando ao JARVIS
// "consciência de si" desde a primeira conversa.
//
// Uso:
//   node scripts/seed-memory-from-vault.mjs            # ingest tudo
//   node scripts/seed-memory-from-vault.mjs --dry-run  # mostra o que faria
//   node scripts/seed-memory-from-vault.mjs --reset    # apaga embeddings antes
//
// Requer: OPENAI_API_KEY no .env

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VAULT = process.env.OBSIDIAN_VAULT || path.join(ROOT, 'obsidian');
const EMBEDDINGS_FILE = path.join(ROOT, 'system', 'memory-embeddings.json');

// load .env into process.env
function loadEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const flags = new Set(process.argv.slice(2));
const DRY = flags.has('--dry-run');
const RESET = flags.has('--reset');

if (!process.env.OPENAI_API_KEY) {
  console.error('[seed] OPENAI_API_KEY não encontrado em .env');
  process.exit(2);
}

if (!fs.existsSync(VAULT)) {
  console.error(`[seed] vault não encontrado: ${VAULT}`);
  process.exit(2);
}

const OpenAI = (await import('openai')).default;
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

function walkMd(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walkMd(full, out);
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

function chunkText(text, max = 800) {
  if (text.length <= max) return [text];
  const out = [];
  let current = '';
  for (const s of text.split(/[.!?\n]+/)) {
    if ((current + s).length > max && current) {
      out.push(current.trim());
      current = s;
    } else {
      current += (current ? '. ' : '') + s;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function categorizeFromPath(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.includes('agentes')) return 'agent';
  if (lower.includes('skill')) return 'skill';
  if (lower.includes('workflow')) return 'workflow';
  if (lower.includes('decisoes') || lower.includes('decisões')) return 'decision';
  if (lower.includes('sistemas')) return 'system';
  if (lower.includes('tecnologias')) return 'tech';
  return 'knowledge';
}

const files = walkMd(VAULT);
console.log(`[seed] vault: ${VAULT}`);
console.log(`[seed] arquivos .md encontrados: ${files.length}`);

if (DRY) {
  console.log('[seed] DRY RUN — listando primeiros 10:');
  for (const f of files.slice(0, 10)) {
    const rel = path.relative(VAULT, f);
    const size = fs.statSync(f).size;
    console.log(`  ${rel} (${size}B)`);
  }
  console.log(`  ... e mais ${Math.max(0, files.length - 10)} arquivos`);
  process.exit(0);
}

let entries = [];
if (!RESET && fs.existsSync(EMBEDDINGS_FILE)) {
  try {
    entries = JSON.parse(fs.readFileSync(EMBEDDINGS_FILE, 'utf8'));
    console.log(`[seed] mantendo ${entries.length} embeddings existentes`);
  } catch {}
}

// rastrear sources já indexados para evitar duplicate
const indexed = new Set(entries.filter(e => e.source).map(e => e.source));

let added = 0;
let skipped = 0;
let failed = 0;

for (const file of files) {
  const rel = path.relative(VAULT, file);
  if (indexed.has(rel)) { skipped++; continue; }

  const content = fs.readFileSync(file, 'utf8').trim();
  if (!content) { skipped++; continue; }

  const category = categorizeFromPath(rel);
  const title = path.basename(file, '.md');
  const header = `Note: ${title} (${rel})`;
  const full = `${header}\n\n${content}`;
  const chunks = chunkText(full, 800);

  process.stdout.write(`[seed] ${rel} (${chunks.length} chunks)... `);

  let chunksDone = 0;
  for (const chunk of chunks) {
    try {
      const res = await openai.embeddings.create({
        model: 'text-embedding-3-small',
        input: chunk.slice(0, 5000),
      });
      entries.push({
        text: chunk.slice(0, 1200),
        category,
        source: rel,
        embedding: res.data[0].embedding,
        ts: new Date().toISOString(),
        tokens: Math.ceil(chunk.length / 4),
      });
      chunksDone++;
      added++;
      // rate limit gentil
      await new Promise(r => setTimeout(r, 50));
    } catch (e) {
      failed++;
      console.error(`\n[seed] falha em chunk: ${e.message}`);
    }
  }
  console.log(`OK (${chunksDone}/${chunks.length})`);

  // checkpoint a cada 10 arquivos
  if (added % 50 === 0) {
    fs.mkdirSync(path.dirname(EMBEDDINGS_FILE), { recursive: true });
    fs.writeFileSync(EMBEDDINGS_FILE, JSON.stringify(entries));
  }
}

fs.mkdirSync(path.dirname(EMBEDDINGS_FILE), { recursive: true });
fs.writeFileSync(EMBEDDINGS_FILE, JSON.stringify(entries));

console.log(`\n[seed] ✓ DONE`);
console.log(`[seed]   adicionados: ${added}`);
console.log(`[seed]   pulados (já indexados): ${skipped}`);
console.log(`[seed]   falhas: ${failed}`);
console.log(`[seed]   total no índice: ${entries.length}`);
console.log(`[seed]   arquivo: ${EMBEDDINGS_FILE}`);
