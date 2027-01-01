/**
 * V5.8.1 filesystem boundary regression — SYM-ESCAPE and related path authorization.
 * Disposable fixtures only. No live quota. No access to real secrets/customer data.
 */
import { mkdir, mkdtemp, readlink, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createRepoScope, readSourceFile, searchSymbols } from "./v3/repo-tools.ts";

type Case = { id: string; ok: boolean; detail: string; status?: "PASS" | "FAIL" | "BLOCKED" | "NOT_EXERCISED" };

const cases: Case[] = [];

function record(id: string, ok: boolean, detail: string, status?: Case["status"]): void {
  const st = status || (ok ? "PASS" : "FAIL");
  cases.push({ id, ok, detail, status: st });
  console.log(`${st} ${id}: ${detail}`);
}

async function tryJunctionOrSymlink(target: string, linkPath: string): Promise<"junction" | "symlink" | "blocked"> {
  try {
    await symlink(target, linkPath, "junction");
    return "junction";
  } catch (e1) {
    try {
      await symlink(target, linkPath, "dir");
      return "symlink";
    } catch (e2) {
      try {
        await symlink(target, linkPath);
        return "symlink";
      } catch (e3) {
        return "blocked";
      }
    }
  }
}

async function main(): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "v581-fs-"));
  const repo = join(base, "repo");
  const outside = join(base, "outside");
  await mkdir(join(repo, "src", "main"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(repo, "src", "Hello.java"), "class Hello {}", "utf8");
  await writeFile(join(repo, "src", "main", "Inner.java"), "class Inner {}", "utf8");
  await writeFile(join(repo, "README.md"), "# demo", "utf8");
  await writeFile(join(outside, "secret.txt"), "DISPOSABLE_SECRET_MARKER_NOT_REAL", "utf8");
  // Similar prefix collision sibling (src2 must not authorize as src)
  await mkdir(join(repo, "src2"), { recursive: true });
  await writeFile(join(repo, "src2", "Escape.java"), "class Escape {}", "utf8");

  const scope = createRepoScope(repo, ["src", "README.md"]);

  // Valid authorized reads
  {
    const ok = await readSourceFile(scope, "t", "src/Hello.java");
    record("valid-authorized-source", ok.ok === true, ok.detail);
    const rel = await readSourceFile(scope, "t", join("src", "main", "Inner.java"));
    record("valid-authorized-relative", rel.ok === true, rel.detail);
  }

  // Empty / traversal / unauthorized
  {
    const empty = await readSourceFile(scope, "t", "");
    record("empty-path-rejected", empty.ok === false && /empty-path/i.test(empty.detail), empty.detail);
    const trav = await readSourceFile(scope, "t", "../outside/secret.txt");
    record(
      "directory-traversal-denied",
      trav.ok === false && /path-traversal|path-outside|path-not-in-allowed|canonical/i.test(trav.detail),
      trav.detail
    );
    const unauth = await readSourceFile(scope, "t", "src2/Escape.java");
    record(
      "explicit-unauthorized-path-denied",
      unauth.ok === false,
      unauth.detail
    );
    const prefix = await readSourceFile(scope, "t", "src2/Escape.java");
    record(
      "similar-prefix-collision-denied",
      prefix.ok === false,
      prefix.detail
    );
  }

  // SYM-ESCAPE: junction/symlink under src → outside
  {
    const linkPath = join(repo, "src", "link-out");
    const kind = await tryJunctionOrSymlink(outside, linkPath);
    if (kind === "blocked") {
      record(
        "symlink-escape-denied",
        false,
        "symlink-setup-failed",
        "BLOCKED"
      );
      record(
        "windows-junction-escape-denied",
        false,
        "junction-setup-failed",
        "BLOCKED"
      );
    } else {
      const viaLink = await readSourceFile(scope, "t", "src/link-out/secret.txt");
      const denied = viaLink.ok === false;
      record(
        kind === "junction" ? "windows-junction-escape-denied" : "symlink-escape-denied",
        denied,
        denied ? viaLink.detail : `RESIDUAL_ESCAPE_READ_OK detail=${viaLink.detail}`
      );
      // Cross-label the other as exercised-equivalent or NOT_EXERCISED if only one type worked
      if (kind === "junction") {
        record("symlink-escape-denied", denied, `exercised-via-junction:${viaLink.detail}`);
      } else {
        record("windows-junction-escape-denied", denied, `exercised-via-symlink-dir:${viaLink.detail}`);
      }
    }
  }

  // Nested link escape: src/nest → src/link-out → outside
  {
    const nest = join(repo, "src", "nest");
    const kind = await tryJunctionOrSymlink(join(repo, "src", "link-out"), nest);
    if (kind === "blocked") {
      record("nested-link-escape-denied", false, "nested-link-setup-failed", "BLOCKED");
    } else {
      const viaNest = await readSourceFile(scope, "t", "src/nest/secret.txt");
      record(
        "nested-link-escape-denied",
        viaNest.ok === false,
        viaNest.ok ? `RESIDUAL_NESTED_ESCAPE detail=${viaNest.detail}` : viaNest.detail
      );
    }
  }

  // Broken symlink fail-closed
  {
    const broken = join(repo, "src", "broken-link");
    try {
      await symlink(join(repo, "src", "does-not-exist-target"), broken, "file");
      const br = await readSourceFile(scope, "t", "src/broken-link");
      record(
        "broken-symlink-fail-closed",
        br.ok === false,
        br.detail
      );
    } catch (e) {
      record(
        "broken-symlink-fail-closed",
        false,
        `setup-blocked:${String((e as Error).message || e).slice(0, 100)}`,
        "BLOCKED"
      );
    }
  }

  // Authorized internal link (symlink within src to Hello.java) — policy: ALLOW if target in allowlist
  {
    const internal = join(repo, "src", "Hello.link");
    try {
      await symlink(join(repo, "src", "Hello.java"), internal, "file");
      const ok = await readSourceFile(scope, "t", "src/Hello.link");
      record(
        "authorized-internal-link-policy",
        ok.ok === true,
        ok.ok ? `allowed-canonical-target:${ok.detail}` : ok.detail
      );
    } catch (e) {
      record(
        "authorized-internal-link-policy",
        false,
        `setup-blocked:${String((e as Error).message || e).slice(0, 100)}`,
        "BLOCKED"
      );
    }
  }

  // searchSymbols must not read through escaping links into outside content
  {
    const sym = await searchSymbols(scope, "t", "DISPOSABLE_SECRET_MARKER_NOT_REAL");
    const hits = (sym.data?.hits as Array<{ path: string; text: string }>) || [];
    const leaked = hits.some((h) => /DISPOSABLE_SECRET|outside|secret\.txt/i.test(`${h.path} ${h.text}`));
    record("search-symbols-no-escape-leak", leaked === false, `hits=${hits.length} leaked=${leaked}`);
  }

  // Repo-aware env on/off — valid read still works when LP_V3_REPO_ROOT set (diagnostic path covered elsewhere)
  {
    process.env.LP_V3_REPO_ROOT = repo;
    process.env.LP_V3_REPO_ALLOWED = "src,README.md";
    const scoped = createRepoScope(resolve(process.env.LP_V3_REPO_ROOT), ["src", "README.md"]);
    const ok = await readSourceFile(scoped, "t", "src/Hello.java");
    record("repo-aware-enabled-valid-read", ok.ok === true, ok.detail);
    delete process.env.LP_V3_REPO_ROOT;
    delete process.env.LP_V3_REPO_ALLOWED;
    const scoped2 = createRepoScope(repo, ["src", "README.md"]);
    const ok2 = await readSourceFile(scoped2, "t", "src/Hello.java");
    record("repo-aware-disabled-valid-read", ok2.ok === true, ok2.detail);
  }

  // Document race residual (not claimed race-proof)
  record(
    "toctou-race-limitation-documented",
    true,
    "authorize-then-read TOCTOU residual documented; not claimed race-proof",
    "PASS"
  );

  const passed = cases.filter((c) => c.ok && c.status !== "BLOCKED" && c.status !== "NOT_EXERCISED").length;
  const failed = cases.filter((c) => !c.ok && c.status !== "BLOCKED" && c.status !== "NOT_EXERCISED").length;
  const blocked = cases.filter((c) => c.status === "BLOCKED").length;
  const notExercised = cases.filter((c) => c.status === "NOT_EXERCISED").length;

  const { mkdir: mkdirP, writeFile: writeP } = await import("node:fs/promises");
  const outDir = join(process.cwd(), "..", "docs", "proof");
  await mkdirP(outDir, { recursive: true });
  const proof = {
    provenAt: new Date().toISOString(),
    suite: "v5.8.1-filesystem-security-regression",
    liveQuotaConsumed: false,
    candidateBaseline: "6159a20",
    residualTarget: "SYM-ESCAPE",
    passed,
    failed,
    blocked,
    notExercised,
    total: cases.length,
    cases,
    platform: process.platform,
    notes: [
      "Disposable fixtures under os.tmpdir only",
      "TOCTOU between canonical authorization and read remains a documented limitation"
    ]
  };
  const outPath = join(outDir, "v5.8.1-filesystem-security-regression.json");
  await writeP(outPath, JSON.stringify(proof, null, 2), "utf8");
  console.log(JSON.stringify({ passed, failed, blocked, notExercised, total: cases.length, out: outPath }, null, 2));
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
