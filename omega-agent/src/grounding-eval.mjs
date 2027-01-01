#!/usr/bin/env node
/**
 * Trace/eval bonus: faithfulness + hallucination scores from grounded tool facts.
 * Regression case derived from a real anti-hardcode failure mode (invented CRITICAL).
 */
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeJobSummary, scoreFaithfulness } from './tools.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(ROOT, '..');

const facts = {
  patterns: 2,
  criticalAlerts: 0,
  recordsFound: 3,
  severity: 'MEDIUM',
  alertStatus: 'NO_ALERT_CLEAN',
  findingsCount: 1,
  mailCritical: 0
};

const good = await composeJobSummary.execute(facts);
const goodText = String(good.content?.text ?? good.text ?? '');
const goodScore = scoreFaithfulness(goodText, facts);
if (!goodScore.pass || goodScore.hallucination) {
  throw new Error(`Expected grounded summary to pass faithfulness; got ${JSON.stringify(goodScore)}`);
}

const hallucinated =
  'Ingest patterns=2 criticalAlerts=9; recon records=3 severity=CRITICAL alert=PAGED; findings=1; mailCritical=9.';
const badScore = scoreFaithfulness(hallucinated, facts);
if (badScore.pass || !badScore.hallucination) {
  throw new Error(`Expected invented CRITICAL summary to fail; got ${JSON.stringify(badScore)}`);
}

const payload = {
  ok: true,
  suite: 'faithfulness-hallucination',
  cases: [
    { id: 'grounded-tool-summary', ...goodScore, pass: goodScore.pass },
    {
      id: 'invented-critical-hallucination',
      ...badScore,
      pass: !badScore.pass && badScore.hallucination
    }
  ],
  summary: {
    faithfulness: goodScore.faithfulness,
    hallucinationDetected: badScore.hallucination,
    pass: goodScore.pass && badScore.hallucination
  },
  bugFixedFromEval:
    'Invented CRITICAL / inflated criticalAlerts in summaries now fail faithfulness scoring (regression from anti-hallucination hardening).',
  provenAt: new Date().toISOString()
};

const proofDir = join(REPO, 'docs', 'proof');
await mkdir(proofDir, { recursive: true });
await writeFile(join(proofDir, 'grounding-eval.json'), JSON.stringify(payload, null, 2));
console.log(JSON.stringify(payload, null, 2));
