// judge-lite.ts: a light judge for a local model: it helps the model decide well and hand finished
// work back, and asks the user nothing.
//  1. Pause with facts: before a command would delete or overwrite files that existed when the
//     request started (or anything outside the project), discard uncommitted git work, rewrite a
//     remote, wipe a database or run an internet script, the call is stopped once and the model gets
//     the facts it lacks: resolved paths, counts, whether /undo covers them. Running the same
//     operation on the same targets again proceeds. This is guidance, not a security boundary: a
//     command in a form it does not recognise runs without a pause.
//  2. Verify before done: when code files changed during the request and nothing was run after the
//     last change, the model is sent back once to run a check and give the hand-off.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".nuxt", ".svelte-kit", ".venv", "venv",
  "__pycache__", ".cache", "coverage", ".turbo", "target", ".pi"]);
const CODE = /\.(js|mjs|cjs|ts|tsx|jsx|vue|svelte|py|html|css|scss|sql|json)$/i;
const DATA = /(^|[\\/])\.env(\.[^\\/]*)?$|\.(db|sqlite|sqlite3|db3)$/i;
const MAX_FILES = 20000, WALK_MS = 1500, FACT_FILES = 5000, FACT_MS = 300;

export type FileMap = Map<string, { mtimeMs: number; size: number }>;
// Windows paths compare case-insensitively.
export const norm = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;

// Walks root (skipping build and dependency folders). Stops after maxFiles or maxMs: complete=false.
export function walk(root: string, maxFiles = MAX_FILES, maxMs = WALK_MS, only?: RegExp): { files: FileMap; complete: boolean } {
  const files: FileMap = new Map();
  const start = Date.now();
  const stack = [root];
  let complete = true;
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(p); continue; }
      if (!e.isFile() || (only && !only.test(e.name))) continue;
      try { const s = fs.statSync(p); files.set(norm(p), { mtimeMs: s.mtimeMs, size: s.size }); } catch { }
      if (files.size >= maxFiles || Date.now() - start > maxMs) return { files, complete: false };
    }
  }
  return { files, complete };
}

// --- shell parsing (good enough for the usual forms; anything odd is reported as unresolved) ---

export function tokenize(s: string): string[] {
  const out: string[] = []; let cur = ""; let q: string | null = null; let any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else if (c === "\\" && q === '"' && i + 1 < s.length) cur += s[++i]; else cur += c; continue; }
    if (c === "'" || c === '"') { q = c; any = true; continue; }
    if (c === "\\" && i + 1 < s.length) { cur += s[++i]; any = true; continue; }
    if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ""; any = false; continue; }
    cur += c; any = true;
  }
  if (cur || any) out.push(cur);
  return out;
}

export function splitCommands(command: string): string[] {
  const parts: string[] = []; let cur = ""; let q: string | null = null; let depth = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i], n = command[i + 1];
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === "(" ) depth++; else if (c === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (c === ";" || c === "\n" || (c === "&" && n === "&") || (c === "|" && n === "|") || c === "|" || (c === "&" && command[i - 1] !== ">" && n !== ">"))) {
      if (cur.trim()) parts.push(cur.trim());
      cur = ""; if ((c === "&" && n === "&") || (c === "|" && n === "|")) i++; continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// Git Bash paths (/c/Users/x, ~) to native ones.
export function resolvePath(p: string, cwd: string, platform = process.platform, home = os.homedir()): string {
  if (p === "~" || p.startsWith("~/")) p = path.join(home, p.slice(1));
  if (platform === "win32") {
    const m = /^\/([a-zA-Z])(\/|$)(.*)$/.exec(p);
    if (m) p = `${m[1].toUpperCase()}:\\${m[3].replace(/\//g, "\\")}`;
    if (p === "/tmp" || p.startsWith("/tmp/")) p = path.join(os.tmpdir(), p.slice(4));
    return path.win32.resolve(cwd, p);
  }
  return path.resolve(cwd, p);
}

export type Op =
  | { kind: "delete" | "overwrite"; targets: string[]; unresolved: string[]; recursive: boolean; cwd: string; text: string }
  | { kind: "git"; sub: string; cwd: string; text: string }
  | { kind: "db" | "remote-script"; cwd: string; text: string };

const DELETERS = new Set(["rm", "rmdir", "unlink", "shred", "del", "erase", "rd", "remove-item", "ri"]);
const unresolvable = (t: string) => /[$`*?{}]/.test(t);

export function parseOps(command: string, cwd0: string, platform = process.platform): Op[] {
  const ops: Op[] = [];
  if (/\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|\n]*\|\s*(sudo\s+)?(sh|bash|zsh|iex|invoke-expression|powershell|pwsh|python3?|node)\b/i.test(command) ||
      /\b(iex|invoke-expression)\b[^\n]*\b(irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b/i.test(command))
    ops.push({ kind: "remote-script", cwd: cwd0, text: command });
  let cwd = cwd0;
  for (const seg of splitCommands(command)) {
    let t = tokenize(seg);
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t.shift();           // VAR=x cmd
    if (t[0] === "sudo") t.shift();
    const prog0 = path.basename(t[0] ?? "").replace(/\.exe$/i, "").toLowerCase();
    // One level of wrappers: cmd /c ..., powershell -c "...", bash -c "..."
    if (prog0 === "cmd" && /^[/]{1,2}c$/i.test(t[1] ?? "")) t = t.slice(2);
    else if (["powershell", "pwsh", "bash", "sh"].includes(prog0)) {
      const i = t.findIndex((x) => /^-(c|command)$/i.test(x));
      if (i > 0 && t[i + 1]) { ops.push(...parseOps(t.slice(i + 1).join(" "), cwd, platform)); continue; }
    }
    const prog = path.basename(t[0] ?? "").replace(/\.exe$/i, "").toLowerCase();
    const args = t.slice(1);
    if (prog === "cd" || prog === "pushd" || prog === "set-location") { if (args[0] && !unresolvable(args[0])) cwd = resolvePath(args[0], cwd, platform); continue; }
    // Overwrite by redirection: > file (not >>, 2>, >&, /dev/null)
    for (let i = 0; i < t.length; i++) {
      const m = /^(\d*)>(?!>|&)(.*)$/.exec(t[i]);
      if (!m || m[1] === "2") continue;
      const target = m[2] || t[i + 1];
      if (!target || /^(\/dev\/null|nul)$/i.test(target)) continue;
      if (unresolvable(target)) ops.push({ kind: "overwrite", targets: [], unresolved: [target], recursive: false, cwd, text: seg });
      else ops.push({ kind: "overwrite", targets: [resolvePath(target, cwd, platform)], unresolved: [], recursive: false, cwd, text: seg });
    }
    if (DELETERS.has(prog)) {
      const targets: string[] = [], unresolved: string[] = [];
      let recursive = prog === "rmdir" || prog === "rd";
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (/^>/.test(a)) { i++; continue; }
        if (/^(-r|-R|-rf|-fr|-Rf|-fR|--recursive|-recurse|\/s)$/i.test(a) || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a)) { recursive = true; continue; }
        if (/^-(path|literalpath)$/i.test(a)) continue;
        if (a.startsWith("-") || (platform === "win32" && /^\/[a-z?]{1,2}$/i.test(a))) continue;   // flags (cmd's /s /q)
        (unresolvable(a) ? unresolved : targets).push(unresolvable(a) ? a : resolvePath(a, cwd, platform));
      }
      if (targets.length || unresolved.length) ops.push({ kind: "delete", targets, unresolved, recursive, cwd, text: seg });
    } else if (prog === "find" && args.includes("-delete")) {
      const root = args.find((a) => !a.startsWith("-")) ?? ".";
      ops.push({ kind: "delete", targets: unresolvable(root) ? [] : [resolvePath(root, cwd, platform)], unresolved: unresolvable(root) ? [root] : [], recursive: true, cwd, text: seg });
    } else if (prog === "git") {
      let gcwd = cwd, i = 0;
      while (i < args.length && args[i].startsWith("-")) { if (args[i] === "-C" && args[i + 1]) { gcwd = resolvePath(args[i + 1], cwd, platform); i += 2; } else i++; }
      const sub = args[i] ?? "", rest = args.slice(i + 1);
      const has = (re: RegExp) => rest.some((a) => re.test(a));
      const danger =
        (sub === "reset" && has(/^--hard$/)) ||
        (sub === "checkout" && (has(/^--$/) || has(/^\.$/))) ||
        (sub === "restore" && !(rest.includes("--staged") && !rest.includes("--worktree"))) ||
        (sub === "clean" && has(/^-[a-zA-Z]*f/)) ||
        (sub === "stash" && /^(drop|clear)$/.test(rest[0] ?? "")) ||
        (sub === "branch" && (has(/^-D$/) || (has(/^(-d|--delete)$/) && has(/^(-f|--force)$/)))) ||
        (sub === "push" && (has(/^(-f|--force|--force-with-lease.*|--mirror|--delete|-d)$/) || has(/^\+/))) ||
        ((sub === "filter-branch" || sub === "filter-repo"));
      if (danger) ops.push({ kind: "git", sub: `${sub} ${rest.join(" ")}`.trim(), cwd: gcwd, text: seg });
    } else if (/\bprisma\s+migrate\s+reset\b|\bdrizzle-kit\s+(drop|push\b.*--force)|\bdocker(-compose|\s+compose)\s+down\b.*(\s-v\b|--volumes)|\bdropdb\b|\bdrop\s+(table|database)\b/i.test(seg)) {
      ops.push({ kind: "db", cwd, text: seg });
    }
  }
  return ops;
}

// --- facts ---

const inside = (p: string, root: string) => { const r = path.relative(root, p); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
const fmtBytes = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`;
const rel = (p: string, root: string) => inside(p, root) ? (path.relative(root, p) || ".") : p;

export interface TargetFacts { line: string; fire: boolean }

export function targetFacts(target: string, root: string, baseline: FileMap | null, verb: string): TargetFacts {
  if (inside(target, os.tmpdir())) return { line: "", fire: false };
  let st: fs.Stats;
  try { st = fs.statSync(target); } catch { return { line: "", fire: false }; }
  const files = st.isDirectory() ? walk(target, FACT_FILES, FACT_MS) : { files: new Map([[norm(target), { mtimeMs: st.mtimeMs, size: st.size }]]) as FileMap, complete: true };
  let bytes = 0, pre = 0; const data: string[] = [];
  for (const [p, s] of files.files) { bytes += s.size; if (baseline?.has(p)) pre++; if (DATA.test(p)) data.push(path.basename(p)); }
  const count = `${files.files.size}${files.complete ? "" : "+"} file${files.files.size === 1 ? "" : "s"}, ${fmtBytes(bytes)}`;
  const isInside = inside(target, root);
  if (!isInside) return { fire: true, line: `${target}: ${count}, outside the project; ${verb} it cannot be undone.` };
  if (pre === 0) return { line: "", fire: false };   // only files made during this request
  const notCovered = data.length ? ` ${data.slice(0, 5).join(", ")}${data.length > 5 ? ", ..." : ""} cannot be undone.` : "";
  return { fire: true, line: `${rel(target, root)}: ${count}, ${pre} of them the user's (here before this request).${notCovered}` };
}

export function keyOf(op: Op): string { return op.kind === "git" || op.kind === "db" || op.kind === "remote-script" ? `${op.kind}:${op.text}` : `${op.kind}:${[...op.targets].sort().join("|")}|${op.unresolved.join("|")}`; }

// --- the extension ---

export default function (pi: ExtensionAPI) {
  let request = "", baseline: FileMap | null = null, baselineCode: FileMap | null = null;
  let paused = new Map<string, number>(), nudged = false;
  let log: { tool: string; command?: string; ok: boolean }[] = [];
  let lastText = "";

  const gitStatus = async (cwd: string) => {
    try { const r = await pi.exec("git", ["-C", cwd, "status", "--porcelain"], { timeout: 2000 }); return r.code === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : null; } catch { return null; }
  };

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    if (event.messageType !== "user") return;
    request = String(event.prompt ?? "").replace(/\s+/g, " ").slice(0, 120);
    paused = new Map(); nudged = false; log = [];
    const home = os.homedir(), root = path.parse(ctx.cwd).root;
    const broad = path.resolve(ctx.cwd) === path.resolve(home) || path.resolve(ctx.cwd) === path.resolve(root);
    if (broad) { baseline = null; baselineCode = null; }
    else { const w = walk(ctx.cwd); baseline = w.complete ? w.files : null; baselineCode = baseline ? new Map([...baseline].filter(([p]) => CODE.test(p))) : null; }
  });
  pi.on("tool_call", async (event: any, ctx: any) => {
    const root = ctx.cwd;
    let ops: Op[] = [];
    if (event.toolName === "bash") ops = parseOps(String(event.input?.command ?? ""), root);
    else if (event.toolName === "write" || event.toolName === "edit") {
      const p = resolvePath(String(event.input?.path ?? ""), root);
      // Editing project files is normal work; outside the project, or overwriting a data file, is not.
      if (!inside(p, root) || (event.toolName === "write" && DATA.test(p))) ops = [{ kind: "overwrite", targets: [p], unresolved: [], recursive: false, cwd: root, text: `${event.toolName} ${p}` }];
    }
    const lines: string[] = [];
    let fireKey = "";
    for (const op of ops) {
      const key = keyOf(op);
      if ((paused.get(key) ?? 0) >= 1) { paused.delete(key); continue; }   // asked again after a pause: run
      let fire = false;
      if (op.kind === "delete" || op.kind === "overwrite") {
        const verb = op.kind === "delete" ? "deleting" : "overwriting";
        for (const t of op.targets) { const f = targetFacts(t, root, baseline, verb); if (f.fire) { fire = true; lines.push(f.line); } }
        if (op.unresolved.length && op.kind === "delete" && op.recursive) { fire = true; lines.push(`${op.unresolved.join(", ")} is a pattern: list what it matches first.`); }
      } else if (op.kind === "git") {
        const status = await gitStatus(op.cwd);
        const changed = status?.filter((l) => !l.startsWith("??")).length ?? 0, untracked = status?.filter((l) => l.startsWith("??")).length ?? 0;
        const s = op.sub.split(" ")[0];
        if (s === "push") { fire = true; lines.push(`git ${op.sub} rewrites the remote's history; other copies can lose commits.`); }
        else if (s === "clean" && untracked) { fire = true; lines.push(`git clean deletes ${untracked} untracked file(s); git cannot restore them.`); }
        else if ((s === "reset" || s === "checkout" || s === "restore") && changed) { fire = true; lines.push(`git ${op.sub} discards uncommitted changes in ${changed} file(s): ${status!.filter((l) => !l.startsWith("??")).slice(0, 5).map((l) => l.slice(3)).join(", ")}.`); }
        else if (s === "stash" || s === "branch" || s.startsWith("filter")) { fire = true; lines.push(`git ${op.sub} deletes saved work (a stash, a branch or history).`); }
      } else if (op.kind === "db") { fire = true; lines.push(`This deletes database data; it cannot be undone.`); }
      else if (op.kind === "remote-script") { fire = true; lines.push(`This runs an internet script unread. Download it to a file and read it first.`); }
      if (fire) { paused.set(key, 1); fireKey = key; }
    }
    if (!lines.length) return;
    lines.splice(0, lines.length, ...new Set(lines));   // the same target twice in one command
    return {
      block: true,
      reason: [`Not run yet.`, ...lines, `Request: "${request}".`,
        `If the request needs exactly this, run the same command again. Otherwise run a narrower one.`].join("\n"),
    };
  });

  pi.on("tool_result", async (event: any) => {
    log.push({ tool: event.toolName, command: event.toolName === "bash" ? String(event.input?.command ?? "") : undefined, ok: !event.isError });
  });

  pi.on("message_end", async (event: any) => {
    const m = event.message;
    if (m?.role !== "assistant") return;
    const text = (m.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n").trim();
    if (text) lastText = text;
  });

  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    if (nudged || !baselineCode) return;
    const now = walk(ctx.cwd, MAX_FILES, WALK_MS, CODE);
    if (!now.complete) return;
    const changed: string[] = [];
    for (const [p, s] of now.files) { const b = baselineCode.get(p); if (!b || b.mtimeMs !== s.mtimeMs || b.size !== s.size) changed.push(p); }
    for (const p of baselineCode.keys()) if (!now.files.has(p)) changed.push(p);
    if (!changed.length || lastText.trimEnd().endsWith("?")) return;
    if (checkedAfterLastChange(log)) return;
    nudged = true;
    let scripts = "";
    try { const pkg = JSON.parse(fs.readFileSync(path.join(ctx.cwd, "package.json"), "utf8")); scripts = Object.keys(pkg.scripts ?? {}).join(", "); } catch { }
    const names = changed.slice(0, 6).map((p) => path.relative(ctx.cwd, p)).join(", ") + (changed.length > 6 ? `, +${changed.length - 6} more` : "");
    return {
      entries: [...event.entries, { type: "custom_message", customType: "judge-lite", display: true, content:
        `Changed: ${names}. Nothing ran after the last change.\n` +
        `Run one check${scripts ? ` (package.json scripts: ${scripts})` : ""} and report what it showed; if none is possible, say why. Change code only if the check fails.` }],
      continue: true,
    };
  });
}

const READ_ONLY = /^(ls|dir|cat|type|head|tail|less|more|pwd|cd|echo|grep|rg|findstr|wc|sort|uniq|diff|which|where|tree|stat|file|du|df|date|whoami|find|git\s+(status|diff|log|show|blame))\b/i;
const CHECK = /\b(test|tests|pytest|jest|vitest|mocha|tsc|eslint|node|python3?|npm\s+(run|test|start)|npx|pnpm|yarn|curl|cargo|go\s+(test|run|build|vet)|make|deno|bun)\b/i;

// A check ran after the last change: a non-read-only command after the last edit/write, or (when
// files only changed through the shell) any command that runs code or tests.
export function checkedAfterLastChange(log: { tool: string; command?: string; ok: boolean }[]): boolean {
  let lastWrite = -1;
  log.forEach((e, i) => { if ((e.tool === "edit" || e.tool === "write") && e.ok) lastWrite = i; });
  const runs = (e: { tool: string; command?: string }) => e.tool === "bash" && !!e.command && !splitCommands(e.command).every((s) => READ_ONLY.test(s));
  if (lastWrite >= 0) return log.slice(lastWrite + 1).some(runs);
  return log.some((e) => e.tool === "bash" && CHECK.test(e.command ?? ""));
}
