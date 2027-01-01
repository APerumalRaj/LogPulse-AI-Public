/**
 * V5.8.3 W4 — DISC-CAP-FILE bounded discovery honesty (offline).
 * listed ≤ maxFilesListed; truncation reported; incomplete ≠ proof of absence.
 */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRepoScope, discoverSourceFiles } from "./v3/repo-tools.ts";

type Case = { id: string; ok: boolean; detail: string };
const cases: Case[] = [];

function check(id: string, ok: boolean, detail: string): void {
  cases.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${id}: ${detail}`);
}

async function main(): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "v583-disc-"));
  const repo = join(base, "repo");
  await mkdir(join(repo, "src", "a"), { recursive: true });
  await mkdir(join(repo, "src", "b"), { recursive: true });
  await mkdir(join(repo, "src", "nested", "deep"), { recursive: true });
  for (let i = 0; i < 12; i++) {
    await writeFile(join(repo, "src", "a", `F${i}.java`), `class F${i} {}`, "utf8");
  }
  for (let i = 0; i < 8; i++) {
    await writeFile(join(repo, "src", "b", `G${i}.java`), `class G${i} {}`, "utf8");
  }
  await writeFile(join(repo, "src", "nested", "deep", "Deep.java"), "class Deep {}", "utf8");
  await writeFile(join(repo, "README.md"), "# demo", "utf8");

  // Cap with allowlisted file after filled walk — must not exceed max
  {
    const scope = createRepoScope(repo, ["src", "README.md"]);
    (scope as { maxFilesListed: number }).maxFilesListed = 5;
    const disc = await discoverSourceFiles(scope, "t");
    const files = (disc.data?.files as string[]) || [];
    const truncated = Boolean(disc.data?.truncated);
    check(
      "disc-cap-listed-le-max",
      disc.ok && files.length <= 5 && files.length === 5,
      `listed=${files.length} detail=${disc.detail}`
    );
    check(
      "disc-cap-truncation-reported",
      truncated === true && /truncated/i.test(disc.detail) &&
        (disc.limitations || []).some((l) => /listing-truncated|incomplete discovery/i.test(l)),
      `truncated=${truncated} detail=${disc.detail} lim=${(disc.limitations || []).slice(-1)[0]}`
    );
    check(
      "disc-cap-not-absence-proof",
      (disc.limitations || []).some((l) => /not proof that no further sources exist/i.test(l)),
      "honesty note present"
    );
  }

  // Large nested repo still respects allowlist + cap
  {
    const scope = createRepoScope(repo, ["src"]);
    (scope as { maxFilesListed: number }).maxFilesListed = 10;
    const disc = await discoverSourceFiles(scope, "t");
    const files = (disc.data?.files as string[]) || [];
    check(
      "disc-cap-nested-bounded",
      files.length <= 10 && Boolean(disc.data?.truncated),
      `listed=${files.length} truncated=${disc.data?.truncated}`
    );
    check(
      "disc-cap-canonical-containment",
      files.every((f) => f.replace(/\\/g, "/").startsWith("src/")),
      files.slice(0, 3).join(",")
    );
  }

  // Under-cap complete listing is not truncated
  {
    const small = await mkdtemp(join(tmpdir(), "v583-disc-small-"));
    await mkdir(join(small, "src"), { recursive: true });
    await writeFile(join(small, "src", "Only.java"), "class Only {}", "utf8");
    await writeFile(join(small, "README.md"), "# x", "utf8");
    const scope = createRepoScope(small, ["src", "README.md"]);
    (scope as { maxFilesListed: number }).maxFilesListed = 50;
    const disc = await discoverSourceFiles(scope, "t");
    const files = (disc.data?.files as string[]) || [];
    check(
      "disc-cap-under-max-not-truncated",
      files.length === 2 && disc.data?.truncated !== true && !/truncated=true/i.test(disc.detail),
      `listed=${files.length} truncated=${disc.data?.truncated} detail=${disc.detail}`
    );
  }

  // Ambiguous discovery still non-widening (unauthorized outside)
  {
    const scope = createRepoScope(repo, ["src"]);
    (scope as { maxFilesListed: number }).maxFilesListed = 3;
    const disc = await discoverSourceFiles(scope, "t");
    const files = (disc.data?.files as string[]) || [];
    check(
      "disc-cap-no-escape-outside-allowlist",
      files.every((f) => !f.includes("..") && !/^README/i.test(f)),
      files.join(",")
    );
  }

  const failed = cases.filter((c) => !c.ok);
  const summary = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.3-disc-cap-file-regression",
    defect: "DISC-CAP-FILE",
    passed: cases.filter((c) => c.ok).length,
    failed: failed.length,
    total: cases.length,
    cases,
    liveQuotaConsumed: 0
  };
  const out = join(process.cwd(), "..", "docs", "proof", "v5.8.3-disc-cap-file-regression.json");
  await mkdir(join(process.cwd(), "..", "docs", "proof"), { recursive: true });
  await writeFile(out, JSON.stringify(summary, null, 2), "utf8");
  console.log(
    JSON.stringify({ done: true, passed: summary.passed, failed: summary.failed, out }, null, 2)
  );
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
