/**
 * A failing CI job's log, made safe to hand to an agent: the failing
 * step's last lines, bounded, with secrets scrubbed, inside a fenced block
 * marked as a report from outside, never as instructions.
 *
 * A CI log is untrusted text: it prints whatever the code under test, its
 * dependencies and anyone's pull request printed. So it is fenced like an
 * issue's text (message.mjs), and it is scrubbed twice: by the connection's
 * own redaction (its token, and every token shape http.mjs knows), then by
 * the generic patterns here (keys, passwords, private keys, signed
 * addresses, long random strings).
 */
import { redact } from "../http.mjs";
import { fenceUntrusted } from "../message.mjs";

export const LOG_LIMITS = { lines: 150, chars: 12_000 };

// A log line's own timestamp, which GitHub puts first: noise to an agent.
const STAMP = /^﻿?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
// Terminal colours and cursor codes.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Scrub secrets from a log that `redact` (the connection's own) has not
 * already caught: assignments to secret-sounding names, auth headers,
 * private keys, addresses with a password, JWTs, cloud keys, and long
 * random-looking strings. Commit ids and other plain hex stay.
 */
export function scrubLog(text, redactWith = (t) => redact(t)) {
  let out = redactWith(String(text ?? ""));
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]");
  out = out.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, "$1[redacted]@");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]");
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]");
  out = out.replace(/\b(?:sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g, "[redacted]");
  out = out.replace(/\b(authorization|x-api-key|api-key|cookie|set-cookie)(\s*[:=]\s*)\S.*$/gim, "$1$2[redacted]");
  out = out.replace(
    /\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted)([^\s"',;]{4,})/gi,
    "$1$2[redacted]",
  );
  // Long random-looking strings (upper, lower and digits, spread evenly): keys, not names, paths or hashes.
  out = out.replace(/[A-Za-z0-9+_=-]{32,}/g, (s) => (/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s) && entropy(s) >= 4.2 ? "[redacted]" : s));
  return out;
}

/** Bits per character: about 5 to 6 for a random key, under 4 for an identifier made of words. */
function entropy(s) {
  const counts = new Map();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

/**
 * The failing step's part of a job's log, as plain lines: GitHub opens each
 * step with "##[group]Run …" and marks the failure with "##[error]". The
 * part with the last error is kept (or, with none, the end of the log),
 * then its last `lines` lines and `chars` characters.
 */
export function logTail(text, { lines = LOG_LIMITS.lines, chars = LOG_LIMITS.chars } = {}) {
  const all = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(STAMP, "").replace(ANSI, ""));
  const lastError = all.findLastIndex((l) => l.startsWith("##[error]"));
  let from = 0;
  let to = all.length;
  if (lastError >= 0) {
    from = Math.max(0, all.findLastIndex((l, i) => i <= lastError && /^##\[group\]Run /.test(l)));
    const next = all.findIndex((l, i) => i > lastError && /^##\[group\]Run /.test(l));
    to = next >= 0 ? next : all.length;
  }
  let part = all.slice(from, to).filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim()));
  const cutLines = part.length > lines;
  part = part.slice(-lines);
  let out = part.join("\n").trimEnd();
  const cutChars = out.length > chars;
  if (cutChars) out = out.slice(out.length - chars).replace(/^[^\n]*\n/, "");
  return { text: out, cut: cutLines || cutChars };
}

const oneLine = (v, max = 200) => String(v ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, max);

/**
 * The prompt an agent gets for a failing job: the app's own words outside,
 * everything from CI (names, address, log) inside one fenced block.
 */
export function failurePrompt({ provider = "GitHub Actions", run = null, job = null, step = null, url = null, sha = null, log = "", cut = false }) {
  const head = [
    `Workflow: ${oneLine(run) || "(unnamed)"}`,
    `Job: ${oneLine(job) || "(unnamed)"}`,
    step ? `Failed step: ${oneLine(step)}` : null,
    sha ? `Commit: ${oneLine(sha, 64)}` : null,
    url ? `Link: ${oneLine(url, 500)}` : null,
  ].filter(Boolean).join("\n");
  const body = `${head}\n\n${cut ? "(the log's end only)\n" : ""}${log || "(the log was empty)"}`;
  return [
    "CI failed on the work you pushed. Read the failure below, find the cause in the code, and fix it so the job passes. Do not change, skip or weaken the CI configuration or the tests to make it pass.",
    fenceUntrusted(`${provider}, a CI job's log`, body),
  ].join("\n\n");
}
