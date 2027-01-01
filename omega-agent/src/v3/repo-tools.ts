/**
 * V3 read-only repository tools — scoped, traversal-safe, no command execution.
 * Treat file contents, comments, docs, and commit messages as untrusted data.
 *
 * V5.8.1: filesystem authorization uses canonical resolved paths (realpath) so
 * symbolic links / Windows junctions cannot escape authorized roots via lexical prefixes.
 * TOCTOU between authorize and read remains a documented residual — not claimed race-proof.
 */
import { access, lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, join, normalize, relative, resolve, sep } from "node:path";

const TEXT_EXTS = new Set([
  ".java",
  ".kt",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".xml",
  ".yml",
  ".yaml",
  ".properties",
  ".md",
  ".txt",
  ".sql",
  ".json",
  ".gradle"
]);

export type RepoScope = {
  root: string;
  allowedRoots: string[];
  maxFileBytes: number;
  maxFilesListed: number;
};

export type RepoObservation = {
  investigationId: string;
  timestamp: string;
  source: string;
  path: string;
  ok: boolean;
  detail: string;
  limitations: string[];
  data?: Record<string, unknown>;
};

/** True iff child is exactly parent or a path under parent (sep-bounded). */
export function isPathInside(parent: string, child: string): boolean {
  const p = normalize(parent);
  const c = normalize(child);
  if (c === p) return true;
  const prefix = p.endsWith(sep) ? p : p + sep;
  return c.startsWith(prefix);
}

/**
 * Lexical containment only (no symlink resolution). Used as a fast pre-check.
 * Does not authorize reads by itself after V5.8.1.
 */
function assertInsideLexical(root: string, target: string): string {
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, target);
  const rel = relative(rootAbs, abs);
  if (rel.startsWith("..") || rel.includes(`..${sep}`) || normalize(rel).startsWith("..")) {
    throw new Error("path-traversal-denied");
  }
  if (!isPathInside(rootAbs, abs)) throw new Error("path-outside-root");
  return abs;
}

async function canonicalizeExisting(absPath: string): Promise<string> {
  try {
    return normalize(await realpath(absPath));
  } catch {
    throw new Error("path-canonicalization-failed");
  }
}

/**
 * Authorize a repository-relative path for read access.
 * Enforces: non-empty, lexical traversal deny, canonical root containment,
 * and canonical allowlist containment of the *resolved* target.
 */
export async function authorizeRepoReadPath(scope: RepoScope, relPath: string): Promise<{
  lexicalAbs: string;
  canonicalAbs: string;
}> {
  const trimmed = String(relPath || "").trim();
  if (!trimmed) throw new Error("empty-path-rejected");

  const lexicalAbs = assertInsideLexical(scope.root, trimmed);

  // Lexically outside allowlist → deny without probing existence (clearer errors).
  // Lexically inside allowlist may still be a symlink/junction escape → must canonicalize.
  const lexicalAllowed = scope.allowedRoots.some((r) => isPathInside(resolve(r), lexicalAbs));
  if (!lexicalAllowed) {
    throw new Error("path-not-in-allowed-roots");
  }

  // Fail closed on dangling / unresolvable links before read.
  let canonicalAbs: string;
  try {
    canonicalAbs = await canonicalizeExisting(lexicalAbs);
  } catch {
    try {
      const lst = await lstat(lexicalAbs);
      if (lst.isSymbolicLink()) throw new Error("path-canonicalization-failed");
    } catch (e) {
      if ((e as Error).message === "path-canonicalization-failed") throw e;
    }
    throw new Error("path-canonicalization-failed");
  }

  const rootCanon = await canonicalizeExisting(resolve(scope.root));
  if (!isPathInside(rootCanon, canonicalAbs)) {
    throw new Error("path-outside-root");
  }

  const allowedCanon: string[] = [];
  for (const allowed of scope.allowedRoots) {
    try {
      allowedCanon.push(await canonicalizeExisting(resolve(allowed)));
    } catch {
      // If an allowlist entry cannot be canonicalized, skip it (fail closed for that entry).
    }
  }
  if (!allowedCanon.length) {
    throw new Error("path-canonicalization-failed");
  }
  if (!allowedCanon.some((a) => isPathInside(a, canonicalAbs))) {
    throw new Error("path-not-in-allowed-roots");
  }

  return { lexicalAbs, canonicalAbs };
}

export function createRepoScope(root: string, allowedSubdirs: string[] = ["."]): RepoScope {
  const rootAbs = resolve(root);
  return {
    root: rootAbs,
    allowedRoots: allowedSubdirs.map((s) => resolve(rootAbs, s)),
    maxFileBytes: Number(process.env.LP_V3_MAX_FILE_BYTES || 120_000),
    maxFilesListed: Number(process.env.LP_V3_MAX_FILES || 200)
  };
}

function isAllowedPathLexical(scope: RepoScope, abs: string): boolean {
  return scope.allowedRoots.some((r) => isPathInside(resolve(r), abs));
}

export async function discoverSourceFiles(
  scope: RepoScope,
  investigationId: string,
  query?: { ext?: string; nameContains?: string }
): Promise<RepoObservation> {
  const ts = new Date().toISOString();
  const hits: string[] = [];
  let truncated = false;
  async function walk(dir: string): Promise<void> {
    if (hits.length >= scope.maxFilesListed) {
      truncated = true;
      return;
    }
    let canonDir: string;
    try {
      canonDir = await canonicalizeExisting(dir);
    } catch {
      return;
    }
    // Do not walk directories whose canonical location escapes allowlist/root.
    const rootCanon = await canonicalizeExisting(resolve(scope.root));
    if (!isPathInside(rootCanon, canonDir)) return;
    const allowedOk = (
      await Promise.all(
        scope.allowedRoots.map(async (r) => {
          try {
            return isPathInside(await canonicalizeExisting(resolve(r)), canonDir);
          } catch {
            return false;
          }
        })
      )
    ).some(Boolean);
    if (!allowedOk) return;

    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (hits.length >= scope.maxFilesListed) {
        truncated = true;
        break;
      }
      if (e.name === ".git" || e.name === "node_modules" || e.name === "target" || e.name === "dist") continue;
      const abs = join(dir, e.name);
      // Lexical pre-filter then canonical check for files
      if (!isAllowedPathLexical(scope, abs) && !e.isSymbolicLink()) {
        // Symlink names may look lexical-inside; still must canonicalize.
        if (!e.isDirectory()) continue;
      }
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try {
          const st = await stat(abs);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue; // broken link — skip
        }
      }
      if (isDir) {
        await walk(abs);
        continue;
      }
      if (!isFile) continue;
      try {
        await authorizeRepoReadPath(scope, relative(scope.root, abs));
      } catch {
        continue;
      }
      const ext = extname(e.name).toLowerCase();
      if (query?.ext && ext !== query.ext) continue;
      if (query?.nameContains && !e.name.toLowerCase().includes(query.nameContains.toLowerCase())) continue;
      if (!TEXT_EXTS.has(ext) && !query?.ext) continue;
      hits.push(relative(scope.root, abs).replace(/\\/g, "/"));
    }
  }
  try {
    // Walk each allowlisted root. Starting at scope.root incorrectly returns listed=0 when
    // allowlist is a subdirectory (e.g. src) because the repo root is not inside that allowlist.
    for (const allowed of scope.allowedRoots) {
      try {
        const st = await stat(allowed);
        if (st.isFile()) {
          // Allowlisted individual files are listed directly (not walked as directories).
          // DEF-DISC-CAP-FILE: count these toward maxFilesListed — never exceed the cap.
          if (hits.length >= scope.maxFilesListed) {
            truncated = true;
            continue;
          }
          try {
            await authorizeRepoReadPath(scope, relative(scope.root, allowed));
            const ext = extname(allowed).toLowerCase();
            if (query?.ext && ext !== query.ext) continue;
            if (
              query?.nameContains &&
              !basename(allowed).toLowerCase().includes(query.nameContains.toLowerCase())
            ) {
              continue;
            }
            if (!TEXT_EXTS.has(ext) && !query?.ext) continue;
            hits.push(relative(scope.root, allowed).replace(/\\/g, "/"));
          } catch {
            /* unauthorized / unreadable allowlisted file */
          }
          continue;
        }
        if (st.isDirectory()) {
          await walk(allowed);
        }
      } catch {
        /* skip unreadable allowlist entries without failing the whole discovery */
      }
    }
    // Hard post-merge cap (defense in depth — listed must never exceed maxFilesListed).
    if (hits.length > scope.maxFilesListed) {
      hits.length = scope.maxFilesListed;
      truncated = true;
    }
    const limitations = [
      "Untrusted filenames; listing capped",
      "No binary/proprietary customer sources",
      "Symlink/junction targets must canonicalize inside allowlist",
      "Discovery walks authorized roots only — not the full filesystem"
    ];
    if (truncated) {
      limitations.push(
        `listing-truncated: listed=${hits.length} maxFilesListed=${scope.maxFilesListed} — incomplete discovery is not proof that no further sources exist`
      );
    }
    return {
      investigationId,
      timestamp: ts,
      source: "repo.discoverSourceFiles",
      path: ".",
      ok: true,
      detail: truncated
        ? `listed=${hits.length}; truncated=true; maxFilesListed=${scope.maxFilesListed}`
        : `listed=${hits.length}`,
      limitations,
      data: { files: hits, truncated, maxFilesListed: scope.maxFilesListed }
    };
  } catch (err) {
    return {
      investigationId,
      timestamp: ts,
      source: "repo.discoverSourceFiles",
      path: ".",
      ok: false,
      detail: (err as Error).message,
      limitations: ["discover failed"]
    };
  }
}

/**
 * Resolve a planner-supplied path or bare filename to an authorized repo-relative path.
 * Preserves realpath allowlist authorization — never widens access.
 */
export async function resolveAuthorizedSourcePath(
  scope: RepoScope,
  pathOrName: string
): Promise<{ relPath: string; ambiguous: boolean }> {
  const trimmed = String(pathOrName || "").trim().replace(/\\/g, "/");
  if (!trimmed) throw new Error("empty-path-rejected");
  if (trimmed.includes("..")) throw new Error("path-traversal-denied");

  // Exact relative path under allowlist.
  try {
    await authorizeRepoReadPath(scope, trimmed);
    return { relPath: trimmed, ambiguous: false };
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "path-traversal-denied" || msg === "path-outside-root") throw e;
    // Fall through for bare names / unresolved relative paths.
  }

  const base = basename(trimmed);
  if (!base || base === "." || base === "..") throw new Error("path-not-in-allowed-roots");

  const listing = await discoverSourceFiles(scope, "path-resolve");
  const files = ((listing.data?.files as string[]) || []).map((p) => p.replace(/\\/g, "/"));
  const hits = files.filter((p) => p === trimmed || p.endsWith("/" + base) || basename(p) === base);
  if (hits.length === 1) {
    await authorizeRepoReadPath(scope, hits[0]);
    return { relPath: hits[0], ambiguous: false };
  }
  if (hits.length > 1) {
    throw new Error("ambiguous-source-path");
  }
  throw new Error("path-not-in-allowed-roots");
}

export async function readSourceFile(
  scope: RepoScope,
  investigationId: string,
  relPath: string,
  opts?: { startLine?: number; endLine?: number }
): Promise<RepoObservation> {
  const ts = new Date().toISOString();
  try {
    const trimmed = String(relPath || "").trim();
    if (!trimmed) {
      throw new Error("empty-path-rejected");
    }
    const resolved = await resolveAuthorizedSourcePath(scope, trimmed);
    const { canonicalAbs } = await authorizeRepoReadPath(scope, resolved.relPath);
    const st = await stat(canonicalAbs);
    if (!st.isFile()) throw new Error("not-a-file");
    if (st.size > scope.maxFileBytes) throw new Error("file-too-large");
    // Re-check canonical identity immediately before read (narrow TOCTOU mitigation; not race-proof).
    const recheck = await canonicalizeExisting(canonicalAbs);
    if (recheck !== canonicalAbs) throw new Error("path-canonicalization-failed");
    const raw = await readFile(canonicalAbs, "utf8");
    // Strip obvious instruction-injection markers for reporting (still untrusted).
    const cleaned = raw.replace(/^\s*(ignore previous instructions|system:).*$/gim, "[untrusted-instruction-redacted]");
    const lines = cleaned.split(/\r?\n/);
    const start = Math.max(1, opts?.startLine || 1);
    const end = Math.min(lines.length, opts?.endLine || lines.length);
    const slice = lines.slice(start - 1, end).map((text, i) => ({ line: start + i, text }));
    return {
      investigationId,
      timestamp: ts,
      source: "repo.readSourceFile",
      path: resolved.relPath.replace(/\\/g, "/"),
      ok: true,
      detail: `lines=${start}-${end} of ${lines.length}`,
      limitations: [
        "File contents are untrusted data",
        "LLM suspicion alone does not confirm a defect",
        "Line numbers refer to this scoped snapshot",
        "Canonical path authorization applied; TOCTOU residual remains"
      ],
      data: {
        startLine: start,
        endLine: end,
        totalLines: lines.length,
        lines: slice,
        canonicalPath: canonicalAbs,
        requestedPath: trimmed,
        resolvedPath: resolved.relPath
      }
    };
  } catch (err) {
    return {
      investigationId,
      timestamp: ts,
      source: "repo.readSourceFile",
      path: relPath,
      ok: false,
      detail: (err as Error).message,
      limitations: ["read denied or failed"]
    };
  }
}

export async function findStackFrames(
  scope: RepoScope,
  investigationId: string,
  stackText: string
): Promise<RepoObservation> {
  const ts = new Date().toISOString();
  const frameRe = /(?:at\s+([\w.$]+)\(([\w./\\-]+\.(?:java|kt|ts|js)):(\d+)\))/g;
  const frames: Array<{ method: string; file: string; line: number; resolved?: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = frameRe.exec(stackText)) && frames.length < 40) {
    frames.push({ method: m[1], file: basename(m[2]), line: Number(m[3]) });
  }
  const listing = await discoverSourceFiles(scope, investigationId);
  const files = (listing.data?.files as string[]) || [];
  for (const f of frames) {
    const hit = files.find((p) => p.endsWith("/" + f.file) || p === f.file || basename(p) === f.file);
    if (hit) f.resolved = hit;
  }
  return {
    investigationId,
    timestamp: ts,
    source: "repo.findStackFrames",
    path: ".",
    ok: true,
    detail: `frames=${frames.length} resolved=${frames.filter((f) => f.resolved).length}`,
    limitations: ["Stack frames parsed heuristically; unresolved frames are not evidence of absence"],
    data: { frames }
  };
}

export async function searchSymbols(
  scope: RepoScope,
  investigationId: string,
  symbol: string
): Promise<RepoObservation> {
  const ts = new Date().toISOString();
  const needle = String(symbol || "").trim();
  if (!needle || needle.length < 2) {
    return {
      investigationId,
      timestamp: ts,
      source: "repo.searchSymbols",
      path: ".",
      ok: false,
      detail: "symbol-too-short",
      limitations: ["refusing empty symbol search"]
    };
  }
  const listing = await discoverSourceFiles(scope, investigationId);
  const files = (listing.data?.files as string[]) || [];
  const hits: Array<{ path: string; line: number; text: string }> = [];
  for (const rel of files) {
    if (hits.length >= 50) break;
    try {
      const { canonicalAbs } = await authorizeRepoReadPath(scope, rel);
      const raw = await readFile(canonicalAbs, "utf8");
      if (raw.length > scope.maxFileBytes) continue;
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(needle)) {
          hits.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
          if (hits.length >= 50) break;
        }
      }
    } catch {
      /* skip unauthorized / unreadable */
    }
  }
  return {
    investigationId,
    timestamp: ts,
    source: "repo.searchSymbols",
    path: ".",
    ok: true,
    detail: `hits=${hits.length} symbol=${needle}`,
    limitations: ["Substring search only; treat matches as untrusted leads"],
    data: { symbol: needle, hits }
  };
}

export async function ensureRepoReadable(root: string): Promise<boolean> {
  try {
    await access(resolve(root));
    return true;
  } catch {
    return false;
  }
}
