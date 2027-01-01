/**
 * ATLAS SF-T3b worker — synchronized OS-process stale-takeover participant.
 * Env: RACE_MODULE, RACE_ROOT, RACE_ID; optional RACE_SYNC_DIR, RACE_CRASH_AFTER_MS
 */
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

const mod = process.env.RACE_MODULE;
const root = process.env.RACE_ROOT;
const id = process.env.RACE_ID || "w";
const syncDir = process.env.RACE_SYNC_DIR || "";
const crashAfterMs = Number(process.env.RACE_CRASH_AFTER_MS || 0);

if (!mod || !root) {
  process.stderr.write("missing RACE_MODULE/RACE_ROOT\n");
  process.exit(2);
}

process.env.LP_QUOTA_GOVERNOR_DIR = join(root, "quota-governor");

if (syncDir) {
  mkdirSync(syncDir, { recursive: true });
  writeFileSync(join(syncDir, `ready-${id}`), `${process.pid}:${Date.now()}`);
  const go = join(syncDir, "go");
  const deadline = Date.now() + 10_000;
  while (!existsSync(go) && Date.now() < deadline) {
    /* spin — synchronized start */
  }
  if (!existsSync(go)) {
    process.stdout.write(JSON.stringify({ id, ok: false, detail: "sync_timeout" }));
    process.exit(3);
  }
}

const m = await import(pathToFileURL(mod).href);
const r = m.acquireLiveSingleFlight(id, 60_000);
process.stdout.write(
  JSON.stringify({
    id,
    ok: r.ok,
    detail: r.detail,
    untilMs: r.untilMs,
    fence: r.fence || null,
    pid: process.pid
  })
);

if (r.ok && crashAfterMs > 0) {
  const waitUntil = Date.now() + crashAfterMs;
  while (Date.now() < waitUntil) {
    /* spin */
  }
  process.exit(99);
}

// Stay alive briefly after a successful acquire so a synchronized peer observes a live
// holder (not immediate dead-PID takeover after clean exit), matching SF-T3b winners===1.
if (r.ok) {
  const holdMs = Math.max(0, Number(process.env.RACE_HOLD_MS || 400));
  const waitUntil = Date.now() + holdMs;
  while (Date.now() < waitUntil) {
    /* spin */
  }
}
