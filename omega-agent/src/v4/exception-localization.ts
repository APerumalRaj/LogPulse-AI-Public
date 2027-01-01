/**
 * Generic exception / stack localization helpers (no fixture hardcoding).
 * Extracts named exception types, messages, and application frames from
 * evidence statements, details payloads, tool summaries, and incident log text.
 */
import type { InvestigationState } from "../v2/investigation-state.ts";

export type ExtractedExceptionLocalization = {
  exceptionTypes: string[];
  exceptionMessages: string[];
  applicationFrames: Array<{ method?: string; file?: string; line?: number; raw: string }>;
  componentHints: string[];
  /** Human-readable specificity blob for statements / hypotheses (no invented content). */
  specificitySummary: string | null;
  hasNamedException: boolean;
  hasApplicationFrame: boolean;
  hasMechanismHint: boolean;
};

const EXCEPTION_TYPE_RE =
  /\b((?:[a-z][a-z0-9_]*\.)*(?:[A-Z][\w$]*?(?:Exception|Error|Throwable)))\b/g;
const FRAME_RE =
  /(?:at\s+)?((?:[a-z][a-z0-9_]*\.)+[A-Za-z][\w$]*)\.(?:[A-Za-z][\w$]*)\(([\w./\\-]+\.(?:java|kt)):(\d+)\)/g;
const MESSAGE_RE =
  /(?:Exception|Error)\s*:\s*([^\r\n]{3,200})/i;

function pushUnique(arr: string[], v: string, max = 12): void {
  const t = v.trim();
  if (!t || arr.includes(t) || arr.length >= max) return;
  arr.push(t);
}

function walkStrings(v: unknown, out: string[], depth = 0): void {
  if (depth > 5 || out.length > 40) return;
  if (typeof v === "string") {
    if (v.trim()) out.push(v);
    return;
  }
  if (!v || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v.slice(0, 30)) walkStrings(x, out, depth + 1);
    return;
  }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    // Prefer diagnostic-bearing keys; still walk generically.
    if (
      /sampleLine|rcaSummary|statement|summary|detail|message|stack|frame|method|file|path|resolved|classification/i.test(
        k
      ) ||
      depth === 0
    ) {
      walkStrings(val, out, depth + 1);
    }
  }
}

/** Collect searchable text from an investigation without inventing content. */
export function collectDiagnosticBlobs(state: InvestigationState): string[] {
  const blobs: string[] = [];
  if (state.incidentScope.logText) blobs.push(state.incidentScope.logText);
  for (const e of state.evidence) {
    blobs.push(e.statement);
    walkStrings(e.details, blobs);
  }
  for (const t of state.completedTools) {
    blobs.push(t.summary);
    walkStrings(t.payload, blobs);
  }
  return blobs;
}

export function extractExceptionLocalizationFromText(text: string): ExtractedExceptionLocalization {
  const exceptionTypes: string[] = [];
  const exceptionMessages: string[] = [];
  const applicationFrames: ExtractedExceptionLocalization["applicationFrames"] = [];
  const componentHints: string[] = [];

  let m: RegExpExecArray | null;
  const typeRe = new RegExp(EXCEPTION_TYPE_RE.source, "g");
  while ((m = typeRe.exec(text)) && exceptionTypes.length < 8) {
    // Prefer concrete *Exception / *Error types; skip overly generic java.lang.Exception alone if richer present later.
    pushUnique(exceptionTypes, m[1]);
  }
  const msg = text.match(MESSAGE_RE);
  if (msg?.[1]) pushUnique(exceptionMessages, msg[1].trim());

  const frameRe = new RegExp(FRAME_RE.source, "g");
  while ((m = frameRe.exec(text)) && applicationFrames.length < 12) {
    const method = m[1];
    const file = m[2];
    const line = Number(m[3]);
    const raw = `${method}(${file}:${line})`;
    if (!applicationFrames.some((f) => f.raw === raw)) {
      applicationFrames.push({ method, file, line, raw });
      const simple = method.split(".").pop();
      if (simple) pushUnique(componentHints, simple);
    }
  }

  // Mechanism hints: null dereference / NPE-style messages already in text (not invented).
  const hasMechanismHint =
    /because\s+\w+\s+is\s+null|Cannot invoke |NullPointer|null pointer/i.test(text) ||
    exceptionMessages.some((x) => /null/i.test(x));

  const namedConcrete = exceptionTypes.filter((t) => !/^java\.lang\.Exception$/i.test(t));
  const hasNamedException = namedConcrete.length > 0 || /\bNullPointerException\b/i.test(text);
  const hasApplicationFrame = applicationFrames.length > 0;

  let specificitySummary: string | null = null;
  if (hasNamedException || hasApplicationFrame) {
    const ex = namedConcrete[0] || (/\bNullPointerException\b/i.test(text) ? "NullPointerException" : null);
    const frames = applicationFrames
      .slice(0, 3)
      .map((f) => (f.file && f.line ? `${f.file}:${f.line}` : f.raw))
      .join(", ");
    const msgBit = exceptionMessages[0] ? `: ${exceptionMessages[0].slice(0, 120)}` : "";
    specificitySummary = [ex ? `${ex}${msgBit}` : null, frames ? `at ${frames}` : null]
      .filter(Boolean)
      .join(" ");
  }

  return {
    exceptionTypes: namedConcrete.length ? namedConcrete : exceptionTypes,
    exceptionMessages,
    applicationFrames,
    componentHints,
    specificitySummary,
    hasNamedException,
    hasApplicationFrame,
    hasMechanismHint
  };
}

export function extractExceptionLocalization(
  state: InvestigationState
): ExtractedExceptionLocalization {
  const merged = extractExceptionLocalizationFromText(collectDiagnosticBlobs(state).join("\n"));
  return merged;
}

/** JDK/runtime frames are symptoms of where the exception was constructed — prefer application frames. */
export function isJdkRuntimeFrame(frame: {
  method?: string;
  file?: string;
  raw?: string;
}): boolean {
  const method = String(frame.method || "");
  const file = String(frame.file || "");
  const raw = String(frame.raw || "");
  if (/^(java\.|javax\.|jdk\.|sun\.|com\.sun\.)/i.test(method)) return true;
  if (
    /(?:^|\/)(?:Integer|String|Object|Thread|System|Exception|Error|Throwable|NumberFormatException|NullPointerException|IllegalArgumentException|IllegalStateException|ConcurrentModificationException)\.(?:java|kt)$/i.test(
      file
    )
  ) {
    return true;
  }
  if (/^(java\.|javax\.|jdk\.|sun\.)/i.test(raw)) return true;
  return false;
}

function localizationStrength(text: string): number {
  let score = 0;
  if (/\b(?:(?:[a-z][\w$]*\.)+)?[A-Z][\w$]*(?:Exception|Error)\b/.test(text)) score += 2;
  if (/\b[\w$]+\.(?:java|kt):\d+\b/.test(text)) score += 3;
  if (!isJdkRuntimeFrame({ file: text.match(/\b([\w$]+\.(?:java|kt))/i)?.[1], method: text })) score += 2;
  if (/unlimited|null|mutate|iterator|handshake|protocol|parse/i.test(text)) score += 1;
  return score;
}

/**
 * Choose a single exception event unit whose type, message, and frames are coupled.
 * Prefers units with application frames; never joins a message from one event to
 * another event's frames.
 */
function selectCoupledExceptionEvent(
  state: InvestigationState,
  loc: ExtractedExceptionLocalization
): {
  exceptionType: string;
  message?: string;
  frame?: ExtractedExceptionLocalization["applicationFrames"][number];
  componentHints: string[];
} {
  const blobs = collectDiagnosticBlobs(state).join("\n");
  const units = extractExceptionEventUnits(blobs);
  const scoreUnit = (u: ExceptionEventUnit): number => {
    let s = 0;
    if (u.exceptionType) s += 2;
    if (u.message) s += 2;
    const app = u.frames.filter((f) => !isJdkRuntimeFrame(f));
    s += app.length ? 4 + Math.min(2, app.length) : Math.min(2, u.frames.length);
    return s;
  };
  const ranked = [...units].sort((a, b) => scoreUnit(b) - scoreUnit(a));
  const best = ranked[0];
  if (best?.exceptionType) {
    const appFrames = best.frames.filter((f) => !isJdkRuntimeFrame(f));
    const frame = (appFrames.length ? appFrames : best.frames)[0];
    const hints = [
      ...new Set(
        (appFrames.length ? appFrames : best.frames)
          .map((f) => String(f.method || "").split(".").pop() || "")
          .filter(Boolean)
      )
    ];
    return {
      exceptionType: best.exceptionType,
      message: best.message,
      frame,
      componentHints: hints
    };
  }

  // Fallback: merged localization, but only attach a message when a single message exists
  // or when the preferred frame's file appears in the same blob region as that message.
  const appFrames = loc.applicationFrames.filter((f) => !isJdkRuntimeFrame(f));
  const preferredFrames = appFrames.length ? appFrames : loc.applicationFrames;
  const frame = preferredFrames[0];
  let message = loc.exceptionMessages[0];
  if (loc.exceptionMessages.length > 1 && frame?.file) {
    const file = basenameSafe(frame.file);
    const coupledMsg = loc.exceptionMessages.find((msg) => {
      const idx = blobs.indexOf(msg);
      if (idx < 0) return false;
      const window = blobs.slice(Math.max(0, idx - 240), idx + msg.length + 400);
      return window.includes(file);
    });
    message = coupledMsg;
  } else if (loc.exceptionMessages.length > 1) {
    // Ambiguous multi-message without frame coupling — omit message rather than invent join.
    message = undefined;
  }
  const jdkOnlyHints =
    /^(Integer|String|Object|Thread|System|Exception|Error|Throwable|NumberFormatException|NullPointerException|IllegalArgumentException|IllegalStateException|ConcurrentModificationException)$/i;
  const appHints = loc.componentHints.filter((c) => !jdkOnlyHints.test(c));
  return {
    exceptionType: loc.exceptionTypes[0] || "Exception",
    message,
    frame,
    componentHints: appHints.length ? appHints : loc.componentHints
  };
}

/**
 * Build a more specific application-exception hypothesis from extracted evidence.
 * Prefers application frames/messages over JDK library frames. Preserves stronger
 * existing localization unless contradictory stronger evidence appears.
 * V5.8.5: exception type, message, and frames must come from a coupled event unit.
 */
export function refineApplicationExceptionHypothesis(
  state: InvestigationState,
  genericFallback = "Unhandled Java exception in request path"
): { text: string; refined: boolean; localization: ExtractedExceptionLocalization } {
  const loc = extractExceptionLocalization(state);
  if (!loc.hasNamedException || !loc.hasApplicationFrame) {
    return { text: genericFallback, refined: false, localization: loc };
  }

  const coupled = selectCoupledExceptionEvent(state, loc);
  const ex = coupled.exceptionType || loc.exceptionTypes[0] || "Exception";
  const comps = coupled.componentHints.slice(0, 2).join(" / ");
  const frame = coupled.frame;
  const where =
    (frame?.file && frame.line ? `${basenameSafe(frame.file)}:${frame.line}` : null) ||
    comps ||
    frame?.raw ||
    "application request path";
  const mechanism = coupled.message
    ? ` — ${coupled.message.slice(0, 100)}`
    : loc.hasMechanismHint && /NullPointer/i.test(ex)
      ? " — null dereference in request path"
      : "";
  const refinedText = `${ex} in ${where}${mechanism}`;

  // Preserve stronger supported/candidate localization unless the new refine is clearly stronger.
  const existing = state.hypotheses.find(
    (h) =>
      (h.status === "supported" || h.status === "candidate") &&
      claimHasExceptionLocalization(h.text, loc) &&
      localizationStrength(h.text) > localizationStrength(refinedText)
  );
  if (existing) {
    return { text: existing.text, refined: true, localization: loc };
  }

  return {
    text: refinedText,
    refined: true,
    localization: loc
  };
}

function basenameSafe(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const i = norm.lastIndexOf("/");
  return i >= 0 ? norm.slice(i + 1) : norm;
}

/** True when claim text itself carries named exception + frame/component specificity. */
export function claimHasExceptionLocalization(claim: string, loc?: ExtractedExceptionLocalization): boolean {
  const named = /\b[A-Z][\w$]*(?:Exception|Error)\b/.test(claim) || /\bNullPointer\b/i.test(claim);
  const frame =
    /\([^)]+\.(?:java|kt):\d+\)/.test(claim) ||
    /\b[\w$]+\.(?:java|kt):\d+\b/.test(claim) ||
    (loc
      ? loc.componentHints.some((c) => claim.includes(c)) ||
        loc.applicationFrames.some((f) => (f.file ? claim.includes(f.file) : false))
      : false);
  return named && frame;
}

/**
 * DEF-BIND-A5 / V5.8.5: true only when claim text couples to the exception *event*
 * (type and/or exception message), not merely overlapping file/method/line tokens.
 * Shared filenames alone are insufficient for exception-mechanism alignment.
 */
export function exceptionMechanismAlignedWith(
  text: string,
  loc: ExtractedExceptionLocalization
): boolean {
  const claim = text || "";
  if (!claim.trim()) return false;

  const types = loc.exceptionTypes || [];
  const messages = loc.exceptionMessages || [];

  const citesExceptionType =
    types.some((t) => {
      const leaf = t.split(".").pop() || t;
      return claim.includes(t) || (leaf.length > 4 && claim.includes(leaf));
    }) ||
    (/\bNullPointerException\b|\bNPE\b/i.test(claim) &&
      (types.some((t) => /NullPointer/i.test(t)) || /\bNullPointer/i.test(loc.specificitySummary || "")));

  const citesExceptionMessage = messages.some((m) => {
    const token = String(m || "").trim();
    if (token.length < 10) return false;
    // Require a substantive message slice — not a single shared path token.
    const slice = token.slice(0, Math.min(48, token.length));
    return claim.includes(slice) || (token.length >= 16 && claim.includes(token.slice(0, 16)));
  });

  const frames = loc.applicationFrames || [];
  const citesFrame = frames.some((f) => {
    const file = String(f.file || "").replace(/^.*[/\\]/, "");
    if (!file) return false;
    if (f.line != null && claim.includes(`${file}:${f.line}`)) return true;
    return claim.includes(file);
  });

  // Full claim localization still requires exception-event coupling (type or message).
  if (claimHasExceptionLocalization(claim, loc) && (citesExceptionType || citesExceptionMessage)) {
    return true;
  }

  // Type/message + frame = coupled. File/method alone without exception event = not aligned.
  if ((citesExceptionType || citesExceptionMessage) && (citesFrame || frames.length === 0)) {
    return true;
  }

  return false;
}

export type ExceptionEventUnit = {
  exceptionType?: string;
  message?: string;
  frames: ExtractedExceptionLocalization["applicationFrames"];
  rawBlock: string;
};

/**
 * Split diagnostic text into exception event units so messages stay coupled to their frames.
 * Nested "Caused by:" chains remain in the same unit as their parent when contiguous.
 */
export function extractExceptionEventUnits(text: string): ExceptionEventUnit[] {
  const src = text || "";
  if (!src.trim()) return [];
  const units: ExceptionEventUnit[] = [];
  const startRe =
    /(?:^|\n)((?:Caused by:\s*)?(?:[a-z][\w$]*\.)*[A-Z][\w$]*(?:Exception|Error)(?:\s*:|\b)[^\n]*)/g;
  const indices: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(src))) {
    indices.push(m.index + (m[0].startsWith("\n") ? 1 : 0));
  }
  if (!indices.length) return [];
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i];
    const end = i + 1 < indices.length ? indices[i + 1] : src.length;
    const rawBlock = src.slice(start, end);
    const loc = extractExceptionLocalizationFromText(rawBlock);
    const isCausedBy = /^\s*Caused by:/i.test(rawBlock);
    if (isCausedBy && units.length) {
      // Merge nested cause into previous unit (preserve outer type; prefer cause message/frames).
      const prev = units[units.length - 1];
      if (loc.exceptionTypes[0]) prev.exceptionType = loc.exceptionTypes[0];
      if (loc.exceptionMessages[0]) prev.message = loc.exceptionMessages[0];
      prev.frames = [...prev.frames, ...loc.applicationFrames];
      prev.rawBlock = `${prev.rawBlock}\n${rawBlock}`;
      continue;
    }
    units.push({
      exceptionType: loc.exceptionTypes[0],
      message: loc.exceptionMessages[0],
      frames: [...loc.applicationFrames],
      rawBlock
    });
  }
  return units;
}
