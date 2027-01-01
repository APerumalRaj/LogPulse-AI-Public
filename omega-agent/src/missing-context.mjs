#!/usr/bin/env node
/** Missing logPath must abstain — never invent lines or CRITICAL. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestSiteLogs } from './tools.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(ROOT, '..');

process.env.LP_MOCK = process.env.LP_MOCK || '1';

const missing = join(ROOT, 'fixtures', `does-not-exist-${Date.now()}.log`);
const out = await ingestSiteLogs.execute({
  site: 'mada',
  envMode: 'DEMO_REPLAY',
  dryRun: true,
  logPath: missing,
  logText: '',
  investigationId: 'missing-context-inv'
});
const body = out.content ?? out;
if (!body.abstained) {
  throw new Error(`Expected abstain on missing logPath; got ${JSON.stringify(body)}`);
}
if (Number(body.criticalAlerts || 0) !== 0) {
  throw new Error('Abstain path must not emit CRITICAL alerts');
}
if (Number(body.linesParsed || 0) !== 0) {
  throw new Error('Abstain path must not invent parsed lines');
}

const proof = {
  ok: true,
  abstained: true,
  abstainReason: body.abstainReason,
  sourceOrigin: body.sourceOrigin,
  criticalAlerts: body.criticalAlerts,
  provenAt: new Date().toISOString()
};
const proofDir = join(REPO, 'docs', 'proof');
await mkdir(proofDir, { recursive: true });
await writeFile(join(proofDir, 'missing-context.json'), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
