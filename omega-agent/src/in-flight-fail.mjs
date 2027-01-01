#!/usr/bin/env node
/**
 * Prove indeterminate in-flight tool failure does not journal a completed side effect.
 * Fail once before recon side effect → zero execute records → retry succeeds exactly once.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countToolExecutes } from './callLog.ts';
import { runRecon } from './tools.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(ROOT, '..');
const DIR = join(ROOT, '.omega', `inflight-${Date.now()}`);
const CALL_LOG = join(DIR, 'tool-executes.jsonl');

await rm(DIR, { recursive: true, force: true });
await mkdir(DIR, { recursive: true });
process.env.LP_CALL_LOG = CALL_LOG;
process.env.LP_MOCK = process.env.LP_MOCK || '1';
process.env.LP_INDETERMINATE_FAIL_ON = 'run_recon';

let failed = false;
try {
  await runRecon.execute({
    checkName: 'LMRECIRSS_MONTH_END',
    envMode: 'DEMO_REPLAY',
    dryRun: true
  });
} catch (err) {
  failed = String(err?.message || err || '').includes('INDETERMINATE_IN_FLIGHT');
  if (!failed) throw err;
}

const afterFail = await countToolExecutes(CALL_LOG, 'run_recon');
if (afterFail !== 0) {
  throw new Error(`In-flight failure must not record execute (got ${afterFail})`);
}

const ok = await runRecon.execute({
  checkName: 'LMRECIRSS_MONTH_END',
  envMode: 'DEMO_REPLAY',
  dryRun: true
});
const body = ok.content ?? ok;
const afterOk = await countToolExecutes(CALL_LOG, 'run_recon');
if (afterOk !== 1) {
  throw new Error(`Expected exactly 1 completed run_recon after retry (got ${afterOk})`);
}

const proof = {
  ok: true,
  indeterminateFailedOnce: failed,
  executeCountAfterFail: afterFail,
  executeCountAfterRetry: afterOk,
  retrySeverity: body.severity ?? null,
  note: 'Blind retry after indeterminate failure is gated by execute journal (no completed record until success).',
  provenAt: new Date().toISOString()
};

const proofDir = join(REPO, 'docs', 'proof');
await mkdir(proofDir, { recursive: true });
await writeFile(join(proofDir, 'in-flight-fail.json'), JSON.stringify(proof, null, 2));
console.log(JSON.stringify(proof, null, 2));
