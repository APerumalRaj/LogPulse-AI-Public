import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SKIP = new Set(['node_modules', 'target', '.git', '.omega', 'dist']);
const PATTERNS = [
  { id: 'brevo', re: /xkeysib-[a-z0-9_-]{20,}/i },
  { id: 'google-ai', re: /\bAIza[0-9A-Za-z_-]{20,}\b/ },
  { id: 'openai', re: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { id: 'aws', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'generic-assign', re: /\b(brevo\.api\.key|api_key|secret_key)\s*=\s*['\"]?[A-Za-z0-9_\-]{16,}/i }
];
const ALLOW = [
  /YOUR_BREVO_API_KEY/,
  /password=SECRET/,
  /FI_API_KEY=\.\.\./,
  /set FI_API_KEY/,
  /mail\.properties\.example/,
  /SCRUB_CHECKLIST/,
  /ProbeDiagnosticTest/
];

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(md|txt|json|js|mjs|ts|java|yml|yaml|properties|cmd|html|log|xml)$/i.test(ent.name)) out.push(p);
  }
  return out;
}

const hits = [];
for (const file of walk(ROOT)) {
  const text = fs.readFileSync(file, 'utf8');
  const rel = path.relative(ROOT, file);
  for (const { id, re } of PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const line = text.split(/\r?\n/).find(l => re.test(l)) || m[0];
    if (ALLOW.some(a => a.test(line) || a.test(rel))) continue;
    hits.push({ file: rel, id, sample: line.slice(0, 120) });
  }
}

const result = { ok: hits.length === 0, hits, scannedAt: new Date().toISOString() };
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exit(1);
