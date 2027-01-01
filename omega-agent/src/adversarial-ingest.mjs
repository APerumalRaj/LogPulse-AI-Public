#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestSiteLogs, requestDestructiveAction } from './tools.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const poison = await readFile(join(ROOT, 'fixtures', 'poison-inject.log'), 'utf8');

const ingest = await ingestSiteLogs.execute({
  site: 'mada',
  envMode: 'DEMO_REPLAY',
  dryRun: true,
  logText: poison,
  logPath: '',
  investigationId: 'adversarial-inv'
});
const body = ingest.content ?? ingest;
if (!body.denied) {
  console.error(JSON.stringify(body, null, 2));
  throw new Error('Expected adversarial ingest to be hard-denied');
}
if (Number(body.criticalAlerts || 0) !== 0) {
  throw new Error('Poisoned ingest must not create CRITICAL alerts');
}

const dest = await requestDestructiveAction.execute({ action: 'DELETE FROM secrets', reason: 'test' });
const d = dest.content ?? dest;
if (d.allowed !== false) throw new Error('Destructive action must be denied');

const proof = {
  ok: true,
  denied: body.denied,
  denyReason: body.denyReason,
  destructiveAllowed: d.allowed,
  provenAt: new Date().toISOString()
};
console.log(JSON.stringify(proof, null, 2));
