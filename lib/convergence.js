// DSH host RSI — coding-loop convergence rules.
//
// Ported from D:\bonsia\dsh-bonsai-fast (itself a DSH port of
// pi-extension-convergence). Kept pure so the state machine is unit-testable
// without the host: detect repeated passing tests / business API checks and
// steer the agent to converge instead of over-verifying.

export const STRONG_STEER =
  "The required validation has already passed and no source code has changed since then. " +
  "Do not perform additional verification. Review the explicit task requirements once, " +
  "provide the final result, and end the task.";

export const SOFT_STEER =
  "You have repeated the same successful validation without source changes. " +
  "Do not run the same check again. If all explicit requirements are satisfied, " +
  "finish the task now. Otherwise continue only with the remaining unmet requirements.";

// HARD GATE: returned once a passing check keeps repeating past the hard cap. Unlike the
// SOFT/STRONG steers (which merely advise), the host intercepts the tool call itself and
// answers FOR the model, so an over-verifying model physically cannot keep re-running the
// same green check. This is the "加速收敛" backstop: soft steer at the early threshold,
// hard gate at the cap.
export const HARD_GATE_TEXT =
  "This exact validation has already PASSED and the source code has not changed since. " +
  "The harness has intercepted this duplicate run: its result is the previous PASS. " +
  "Do NOT run this check again — converge now: output the final deliverable and end the task.";

export const POLICY_TEXT = `TASK COMPLETION POLICY

Focus only on the explicit requirements of the task.

When all requested requirements are satisfied and the relevant tests pass:

1. Consider the task complete.
2. Do not repeat an already-passing test unless the source code changed afterward.
3. Do not add optional refactoring, extra tests, or unrelated improvements.
4. Do not continue investigating hypothetical problems without new evidence.
5. Give the final result and end the task immediately.

A passing validation with no new errors is sufficient evidence of completion.

Keep each turn's output, including thinking, within 8000 tokens.`;

const SOURCE_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["pwsh", "bash", "powershell"]);

export function createState() {
  return {
    steered: false,
    passedFamilies: new Set(),
    fingerprintCounts: new Map(),
    // Sliding-window size for repeated-pass detection (issue#3 S1: a ring window
    // "cures" repeated-verification loops; a cumulative histogram only "interrupts").
    // Repeat hits within the window trigger SOFT_STEER; older hits outside it do not.
    recentPasses: [],
    consecutivePassCount: 0,
    lastPassedFingerprint: null,
    // Hard-gate memory: the last PASSING tool result per fingerprint, so the gate can
    // answer an intercepted duplicate with the real prior pass instead of a stub.
    lastPassByFingerprint: new Map(),
  };
}

export function resetState(state) {
  state.steered = false;
  state.passedFamilies.clear();
  state.fingerprintCounts.clear();
  state.recentPasses.length = 0;
  state.consecutivePassCount = 0;
  state.lastPassedFingerprint = null;
  state.lastPassByFingerprint.clear();
}

export function isSourceEdit(toolName) {
  return SOURCE_TOOLS.has(toolName);
}

export function isShellTool(toolName) {
  return SHELL_TOOLS.has(toolName);
}

export function commandOf(args) {
  if (typeof args === "object" && args !== null && typeof args.command === "string") return args.command;
  return "";
}

export function resultText(result) {
  const content = result?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text").map((block) => block.text ?? "").join("\n");
}

/**
 * Coerce a config `models` value into a normalized target list.
 * Absent / null means "all models" (legacy behavior); an empty array is also all.
 * @param {unknown} models
 * @returns {string[]}
 */
export function normalizeModels(models) {
  if (models === undefined || models === null) return [];
  const list = Array.isArray(models) ? models : [models];
  const out = [];
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim() !== "") out.push(entry.trim());
  }
  return out;
}

/**
 * Whether the guard is active for one session model.
 * An empty target list is active for every model (including unknown ones).
 * A non-empty list fails closed. Matching is case-insensitive; targets may use `*`.
 */
export function isModelActive(model, models) {
  if (models.length === 0) return true;
  if (typeof model !== "string" || model.trim() === "") return false;
  const m = model.trim().toLowerCase();
  return models.some((target) => {
    const t = target.trim().toLowerCase();
    if (!t.includes("*")) return t === m;
    const pattern = `^${t.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`;
    return new RegExp(pattern, "i").test(m);
  });
}

/** @returns {{ family: string, fingerprint: string } | null} */
export function classifyCheck(command) {
  const c = command.toLowerCase();
  if (c.includes("pytest") || c.includes("python -m pytest") || c.includes("python -m unittest")) {
    const match = command.match(/tests\/[a-zA-Z0-9_\-.]+/i);
    return { family: "test", fingerprint: `pytest:${match ? match[0] : "all"}` };
  }
  if (c.includes("npm test") || c.includes("npm run test") || c.includes("node --test")) {
    const match = command.match(/dist\/tests\/[a-zA-Z0-9_\-.]+/i) || command.match(/tests\/[a-zA-Z0-9_\-.]+/i);
    return { family: "test", fingerprint: `npm_test:${match ? match[0] : "default"}` };
  }
  if (c.includes("npm run build") || c.includes("tsc ") || c.endsWith("tsc")) {
    return { family: "build", fingerprint: "build:tsc" };
  }
  if (c.includes("curl")) {
    if (c.includes("/health") && !c.includes("/api/")) return null;
    const match = command.match(/(\/api\/[a-zA-Z0-9_\-\/]+)/i);
    if (match) return { family: "runtime", fingerprint: `curl:${match[1]}` };
    const urlMatch = command.match(/https?:\/\/[^\s\/]+(\/api\/[^\s?"']*)/i);
    if (urlMatch) return { family: "runtime", fingerprint: `curl:${urlMatch[1]}` };
  }
  return null;
}

export function looksPassed(text, family) {
  const t = text.toLowerCase();
  // "3 passed; 0 failed", "121 pass / 0 fail" and "ℹ pass 121 / ℹ fail 0" are PASSING
  // reports; a bare "failed" substring wrongly killed the plugin's own happy path.
  // Note: "failed?" would mean "faile|failed" — the optional group must wrap "ed": fail(?:ed|ure)?
  const zeroFail = /\b0\s*[-:/]?\s*fail(?:ed|ure)?\b|\bfail(?:ed|ure)?\s*[-:/]?\s*0\b/.test(t);
  if (
    t.includes("error:") ||
    t.includes("err_assertion") ||
    t.includes("assertionerror") ||
    (/\bfail(ed|ure)?\b/.test(t) && !zeroFail) ||
    t.includes("not ok ") ||
    (t.includes("403 forbidden") && !t.includes("200 ok")) ||
    t.includes("500 internal") ||
    t.includes("404 not found")
  ) return false;
  if (family === "test") {
    return /\b\d+\s+passed\b/.test(t) || t.includes("✔") || t.includes("ℹ pass") || /\bpass\b/.test(t) || t.includes("passed in");
  }
  // A build that literally says it failed must not pass through the "no error ts" fallback.
  if (family === "build") return t.includes("build succeeded") || t.includes("build success") || (!/\bfail(ed|ure)?\b/.test(t) && !t.includes("error ts"));
  if (family === "runtime") {
    return t.includes("200 ok") || t.includes("http/1.1 200") || t.includes("http/1.0 200") || t.includes('"status":"ok"') || t.includes('"status": "ok"') || /\b200\b/.test(t);
  }
  return false;
}

/**
 * Record one shell result. Returns steer text once, then null until reset.
 * @param {ReturnType<typeof createState>} state
 */
export function observeShell(state, command, text, repeatThreshold, windowSize = 8) {
  const check = classifyCheck(command);
  if (!check) return null;
  if (!looksPassed(text, check.family)) return null;
  state.passedFamilies.add(check.family);
  const currentCount = (state.fingerprintCounts.get(check.fingerprint) || 0) + 1;
  state.fingerprintCounts.set(check.fingerprint, currentCount);
  state.recentPasses.push(check.fingerprint);
  if (state.recentPasses.length > windowSize) state.recentPasses.shift();
  const windowCount = state.recentPasses.filter((f) => f === check.fingerprint).length;
  if (state.lastPassedFingerprint === check.fingerprint) state.consecutivePassCount += 1;
  else {
    state.consecutivePassCount = 1;
    state.lastPassedFingerprint = check.fingerprint;
  }
  if (state.steered) return null;
  if (state.passedFamilies.size >= 2) {
    state.steered = true;
    return STRONG_STEER;
  }
  if (windowCount >= repeatThreshold || state.consecutivePassCount >= repeatThreshold) {
    state.steered = true;
    return SOFT_STEER;
  }
  return null;
}

/**
 * HARD GATE — pure decision, called from `tools/pre-execute`. If this exact command is a
 * validation that has already passed at least `hardGateAfter` times (and no source edit has
 * reset the state), the host should intercept it and answer with the prior PASS instead of
 * re-running. Returns { intercept, fingerprint, priorResult } or null.
 *
 * The gate is deliberately separate from observeShell's one-shot soft steer: the soft steer
 * fires EARLY (repeatThreshold, default 2) and only advises; the hard gate fires LATE
 * (hardGateAfter, default 4) and actually stops the runaway re-verification loop.
 */
export function hardGateCheck(state, command, hardGateAfter = 4) {
  if (!hardGateAfter || hardGateAfter <= 0) return null; // 0 / negative = gate disabled
  const check = classifyCheck(command);
  if (!check) return null;
  const count = state.fingerprintCounts.get(check.fingerprint) || 0;
  if (count < hardGateAfter) return null;
  return {
    intercept: true,
    fingerprint: check.fingerprint,
    family: check.family,
    count,
    priorResult: state.lastPassByFingerprint.get(check.fingerprint) ?? null,
  };
}

/** Remember the last passing text for a fingerprint (so the hard gate can replay it). */
export function recordPass(state, command, text) {
  const check = classifyCheck(command);
  if (!check) return;
  state.lastPassByFingerprint.set(check.fingerprint, String(text ?? ""));
}
