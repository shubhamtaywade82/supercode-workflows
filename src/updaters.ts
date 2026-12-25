import { runProcess, sanitizeEnvOverrides } from "./proc.js";
import vm from "node:vm";
import type { AiClient, Condition, PackedMessage, Updater, WorkflowState } from "./types.js";

const MAX_URL_RESPONSE_BYTES = 1024 * 1024;
const VAR_TOKEN_RE = /^\$(packedResponses|initialSystemPrompt|initialPrompt|initialModel|initialMode|systemPrompt|response|prompt|model|mode)(?![A-Za-z0-9_])/;
const ENV_TOKEN_RE = /^\$env\.([A-Za-z_][A-Za-z0-9_]*)/;

export class StepTimeoutError extends Error {}

function stateVars(state: WorkflowState): Record<string, string> {
  return {
    packedResponses: packXml(state.packed),
    initialSystemPrompt: state.initialSystemPrompt, initialPrompt: state.initialPrompt,
    initialModel: state.initialModel, initialMode: state.initialMode,
    systemPrompt: state.systemPrompt, response: state.response,
    prompt: state.prompt, model: state.model, mode: state.mode,
  };
}

export function packXml(messages: PackedMessage[]): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<packed-responses>${messages.map(m =>
    `<message role="${m.role}"${m.name ? ` name="${m.name}"` : ""}>${esc(m.content)}</message>`).join("")}</packed-responses>`;
}

export function interpolate(s: string, state: WorkflowState, env: Record<string, string>): string {
  const vars = stateVars(state);
  return s
    .replace(/\$(packedResponses|initialSystemPrompt|initialPrompt|initialModel|initialMode|systemPrompt|response|prompt|model|mode)(?![A-Za-z0-9_])/g,
      (_, k: string) => vars[k] ?? "")
    .replace(/\$env\.([A-Za-z_][A-Za-z0-9_]*)/g, (_, k: string) => env[k] ?? "");
}

/**
 * Rewrites `$var` / `$env.KEY` placeholders outside single quotes to bash env-var references
 * backed by `shellVars`, so untrusted LLM/prompt text is never parsed as shell syntax.
 */
export function prepareShellCommand(
  template: string,
  state: WorkflowState,
  env: Record<string, string>,
): { command: string; shellVars: Record<string, string> } {
  const vars = stateVars(state);
  const safeEnv = sanitizeEnvOverrides(env);
  const shellVars: Record<string, string> = {};
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch === "\\" && !inSingle && i + 1 < template.length) {
      out += ch + template[++i];
      continue;
    }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; out += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; out += ch; continue; }
    if (ch !== "$" || inSingle) { out += ch; continue; }
    const rest = template.slice(i);
    const vmMatch = VAR_TOKEN_RE.exec(rest);
    const emMatch = vmMatch ? null : ENV_TOKEN_RE.exec(rest);
    if (!vmMatch && !emMatch) { out += ch; continue; }
    const ref = vmMatch ? `SCWF_VAR_${vmMatch[1].toUpperCase()}` : `SCWF_ENV_${emMatch![1]}`;
    shellVars[ref] = vmMatch ? (vars[vmMatch[1]] ?? "") : (safeEnv[emMatch![1]] ?? "");
    out += inDouble ? `$${ref}` : `"$${ref}"`;
    i += (vmMatch ? vmMatch[0].length : emMatch![0].length) - 1;
  }
  return { command: out, shellVars };
}

/** Runs a shell command in its own process group. A timeout ends the whole group, so no orphans are left writing. */
export async function execShell(
  command: string,
  opts: { env: Record<string, string>; shellVars?: Record<string, string>; cwd?: string; timeoutMs: number },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out = await runProcess("/bin/bash", ["-c", command], {
    cwd: opts.cwd,
    env: opts.env,
    shellVars: opts.shellVars,
    timeoutMs: opts.timeoutMs,
  });
  if (out.timedOut) throw new StepTimeoutError(`shell timed out after ${opts.timeoutMs}ms: ${command}`);
  if (out.overflow) throw new Error(`shell output exceeded the buffer: ${command}`);
  return { code: out.code ?? -1, stdout: out.stdout, stderr: out.stderr };
}

async function readBoundedText(res: Response, maxBytes = MAX_URL_RESPONSE_BYTES): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`updater url response exceeded ${maxBytes} bytes`);
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`updater url response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString("utf8");
}

/** Workflows are trusted code (same trust model as Supercode). vm limits runaway scripts, not malice. */
export function runJs(body: string, state: WorkflowState, env: Record<string, string>, timeoutMs = 1000): unknown {
  const snapshot: unknown = JSON.parse(JSON.stringify({ ...state, packedResponses: packXml(state.packed) }));
  const ctx = vm.createContext({ state: snapshot, env: { ...env } });
  let script: vm.Script;
  try { script = new vm.Script(`(${body}\n)`); }
  catch { script = new vm.Script(`(function(){ ${body}\n})()`); }
  return script.runInContext(ctx, { timeout: timeoutMs });
}

function callUrl(u: { url: string; headers?: Record<string, string> }, state: WorkflowState, timeoutMs: number): Promise<Response> {
  return fetch(u.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...u.headers },
    body: JSON.stringify({
      prompt: state.prompt, systemPrompt: state.systemPrompt, model: state.model,
      mode: state.mode, response: state.response, packedResponses: packXml(state.packed),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function resolveUpdater(u: Updater, state: WorkflowState, env: Record<string, string>,
  ai: AiClient | undefined, timeoutMs: number, cwd?: string): Promise<string> {
  if (typeof u === "string") return interpolate(u, state, env);
  if ("text" in u) return interpolate(u.text, state, env);
  if ("ai" in u) {
    if (!ai) throw new Error("AI updater requires an AiClient (--ai ollama|openai)");
    return (await ai.complete(interpolate(u.ai, state, env))).trim();
  }
  if ("js" in u) { const r = runJs(u.js, state, env); return r == null ? "" : String(r); }
  if ("shell" in u || "command" in u) {
    const { command, shellVars } = prepareShellCommand("shell" in u ? u.shell : u.command, state, env);
    const r = await execShell(command, { env, shellVars, cwd, timeoutMs });
    if (r.code !== 0) throw new Error(`updater shell exited ${r.code}: ${r.stderr.trim()}`);
    return r.stdout.trimEnd();
  }
  if ("url" in u) {
    const res = await callUrl(u, state, timeoutMs);
    if (!res.ok) throw new Error(`updater url HTTP ${res.status}`);
    const text = await readBoundedText(res);
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      for (const k of ["prompt", "value", "systemPrompt", "text"]) if (typeof j[k] === "string") return j[k] as string;
    } catch { /* plain-text response */ }
    return text;
  }
  throw new Error(`unsupported updater: ${JSON.stringify(u)}`);
}

export async function evalCondition(c: Condition, state: WorkflowState, env: Record<string, string>,
  ai: AiClient | undefined, timeoutMs: number, cwd?: string): Promise<boolean> {
  try {
    if ("js" in c) return Boolean(runJs(c.js, state, env));
    if ("shell" in c || "command" in c) {
      const { command, shellVars } = prepareShellCommand("shell" in c ? c.shell : c.command, state, env);
      return (await execShell(command, { env, shellVars, cwd, timeoutMs })).code === 0;
    }
    if ("url" in c) return (await callUrl(c, state, timeoutMs)).ok;
    if ("ai" in c) {
      if (!ai) throw new Error("AI condition requires an AiClient");
      return /^(true|yes|1)$/i.test((await ai.complete(interpolate(c.ai, state, env))).trim());
    }
  } catch (e) {
    if (e instanceof StepTimeoutError) throw e;
    return false; // failed checks fail closed, never silently pass
  }
  throw new Error(`unsupported condition: ${JSON.stringify(c)}`);
}
