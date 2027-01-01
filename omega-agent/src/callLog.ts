import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Append-only tool execute log for idempotency proofs across kill + resume processes. */
export async function recordToolExecute(name: string): Promise<void> {
  const file = process.env.LP_CALL_LOG;
  if (!file) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, JSON.stringify({ name, ts: new Date().toISOString(), pid: process.pid }) + "\n");
}

export async function countToolExecutes(file: string, name: string): Promise<number> {
  try {
    const text = await readFile(file, "utf8");
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { name?: string })
      .filter((row) => row.name === name).length;
  } catch {
    return 0;
  }
}
