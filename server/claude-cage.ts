/**
 * Claude Code run through Claude Cage: `claude-cage claude ...` or `claude-cage <account> ...` keeps
 * the pane's pty on this PC while Claude itself, its session records and its transcripts live inside
 * the Cage VM. Commands reach the VM through `claude-cage run`.
 *
 * Each account's Claude config dir in the VM is `$HOME/.local/share/cage/claude-accounts/<id>/config`
 * and every running interactive Claude writes `sessions/<vm pid>.json` there. The record follows
 * /clear and /resume (live-verified), so the record names the session. The record whose start is the
 * first one after the pane's `claude-cage` started, in the pane's folder, is that pane's Claude.
 *
 * The transcript is mirrored into a file on this PC by one `tail -F` in the VM per session: the
 * mirror is a file like any other Claude transcript, so every reader of the chat view works on it
 * unchanged. A mirror nothing has asked for within MIRROR_IDLE_MS is stopped and removed.
 */

import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjectDir } from "./claude-store.ts";
import { ConversationNotStarted, ConversationUnavailable } from "./conversation-shared.ts";
import { processAlive, processStartedAtAsync } from "./process-start.ts";

/** The commands `claude-cage --help` lists, which launch no Claude; any other first word is an account's name. */
const CAGE_COMMANDS = new Set([
  "start", "status", "account", "restart", "update", "update-tools", "install-cli", "desktop", "agent", "serve",
  "server-entry", "container-configure", "init", "check", "guest-os", "proxy-start", "proxy-stop", "setup", "up",
  "login", "access", "shell", "run", "stop", "list", "doctor", "diagnostics", "version", "licenses", "help",
]);

/** A Claude record starts after the `claude-cage` that launches it; the clocks of this PC and the VM differ by far less than this (measured under 0.2 s). */
const CLOCK_SLACK_MS = 2000;
const LISTING_TTL_MS = 1500;
const MIRROR_IDLE_MS = 60_000;
const SWEEP_MS = 10_000;
const STOP_GRACE_MS = 3000;
const FIRST_CHUNK_MS = 2000;

export type CageLauncher = { pid: number; argv: string[] };

type CageRecord = { config: string; sessionId: string; cwd: string; startedAt: number };

/** The `claude-cage` (or `cage`) process among a pane's foreground processes that runs Claude, if any. */
export function cageLauncher(foreground: readonly { pid?: unknown; argv?: unknown }[]): CageLauncher | null {
  for (const entry of foreground) {
    if (typeof entry.pid !== "number" || !Array.isArray(entry.argv)) continue;
    const argv = entry.argv.map(String);
    if (!/(?:^|\/)(?:claude-)?cage$/.test(argv[0] ?? "")) continue;
    const word = argv[1];
    if (word === undefined || word.startsWith("-")) continue;
    // `account run SELECTOR ARGS` runs Claude as that account for one invocation
    if (word === "account" ? argv[2] === "run" : !CAGE_COMMANDS.has(word)) return { pid: entry.pid, argv };
  }
  return null;
}

const mirrors = new Map<string, { proc: Bun.Subprocess<"pipe", "pipe", "ignore">; file: string; used: number; launcher: number }>();
let sweeper: ReturnType<typeof setInterval> | undefined;
let mirrorDir: string | undefined;

function mirrorFolder(): string {
  if (mirrorDir === undefined) {
    mirrorDir = join(tmpdir(), `ovis-claude-cage-${process.getuid?.() ?? 0}`);
    // files of an earlier server hold no running stream: start empty
    rmSync(mirrorDir, { recursive: true, force: true });
    mkdirSync(mirrorDir, { mode: 0o700 });
    process.on("exit", () => { for (const { proc } of mirrors.values()) proc.kill(); });
  }
  return mirrorDir;
}

function retire(session: string): void {
  const mirror = mirrors.get(session);
  if (mirror === undefined) return;
  mirrors.delete(session);
  // the VM side ends its `tail` when its stdin closes; the kill is for a VM that does not answer
  void mirror.proc.stdin.end();
  setTimeout(() => mirror.proc.kill(), STOP_GRACE_MS).unref();
  rmSync(mirror.file, { force: true });
  if (mirrors.size === 0 && sweeper !== undefined) { clearInterval(sweeper); sweeper = undefined; }
}

/** Stops every VM-side `tail` and removes the mirrors. */
export function stopCageMirrors(): void {
  for (const session of [...mirrors.keys()]) retire(session);
}

function sweep(): void {
  const now = Date.now();
  for (const [session, mirror] of mirrors) {
    if (now - mirror.used > MIRROR_IDLE_MS || !processAlive(mirror.launcher)) retire(session);
  }
}

async function run(command: string, args: string[]): Promise<string> {
  const proc = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} exited ${code}: ${err.trim()}`);
  return out;
}

const LIST_RECORDS = `for f in "$HOME"/.local/share/cage/claude-accounts/*/config/sessions/*.json; do
  [ -f "$f" ] || continue
  pid=\${f##*/}; pid=\${pid%.json}
  [ -d "/proc/$pid" ] || continue
  printf '%s\\t' "\${f%/sessions/*}"; cat "$f"; echo
done`;

const listings = new Map<string, { at: number; records: Promise<CageRecord[]> }>();

/** Every live interactive Claude of the VM. A VM that is not running is asked nothing: `run` might start it. */
async function liveRecords(command: string): Promise<CageRecord[]> {
  const cached = listings.get(command);
  if (cached !== undefined && Date.now() - cached.at < LISTING_TTL_MS) return cached.records;
  const records = (async () => {
    const status = JSON.parse(await run(command, ["agent", "call", "status"])) as { data?: { ready?: boolean; vm_running?: boolean } };
    if (status.data?.vm_running !== true || status.data.ready !== true) throw new ConversationUnavailable("transcript_unreadable");
    const found: CageRecord[] = [];
    for (const line of (await run(command, ["run", "sh", "-c", LIST_RECORDS])).split("\n")) {
      if (line === "") continue;
      const tab = line.indexOf("\t");
      const record = JSON.parse(line.slice(tab + 1)) as { sessionId?: unknown; cwd?: unknown; startedAt?: unknown; kind?: unknown };
      if (record.kind === "interactive" && typeof record.sessionId === "string" && typeof record.cwd === "string" && typeof record.startedAt === "number") {
        found.push({ config: line.slice(0, tab), sessionId: record.sessionId, cwd: record.cwd, startedAt: record.startedAt });
      }
    }
    return found;
  })();
  listings.set(command, { at: Date.now(), records });
  records.catch(() => listings.delete(command));
  return records;
}

/** Starts the VM-side `tail` of a transcript from the byte the mirror ends at; the VM side ends when this side closes its stdin. */
function mirror(command: string, record: CageRecord, launcher: number): { file: string; first: Promise<void> | null } {
  const file = join(mirrorFolder(), `${record.sessionId}.jsonl`);
  const held = mirrors.get(record.sessionId);
  if (held !== undefined) { held.used = Date.now(); return { file, first: null }; }
  const from = existsSync(file) ? statSync(file).size : 0;
  const remote = `${record.config}/projects/${claudeProjectDir(record.cwd)}/${record.sessionId}.jsonl`;
  const proc = Bun.spawn([command, "run", "sh", "-c", 'tail -c +"$1" -F "$2" 2>/dev/null & t=$!; cat >/dev/null; kill $t', "sh", String(from + 1), remote], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  mirrors.set(record.sessionId, { proc, file, used: Date.now(), launcher });
  sweeper ??= setInterval(sweep, SWEEP_MS).unref();
  const first = Promise.withResolvers<void>();
  void (async () => {
    // the file appears with the first chunk: until then the session holds nothing
    for await (const chunk of proc.stdout) { appendFileSync(file, chunk); first.resolve(); }
  })().then(() => { if (mirrors.get(record.sessionId)?.proc === proc) mirrors.delete(record.sessionId); }, (error: unknown) => {
    mirrors.delete(record.sessionId);
    console.error(`claude-cage transcript mirror of ${record.sessionId} stopped:`, error);
  }).finally(() => first.resolve());
  return { file, first: first.promise };
}

/** The local mirror of the transcript of the Claude the pane's `claude-cage` runs, and the VM's session it holds. */
export async function cageTranscript(launcher: CageLauncher, cwds: readonly (string | null | undefined)[]): Promise<{ path: string; session: string }> {
  const command = launcher.argv[0]!;
  const started = await processStartedAtAsync(launcher.pid);
  if (started === null) throw new ConversationUnavailable("no_session_id");
  const mine = (await liveRecords(command))
    .filter((record) => cwds.includes(record.cwd) && record.startedAt >= started - CLOCK_SLACK_MS)
    .sort((a, b) => a.startedAt - b.startedAt)[0];
  if (mine === undefined) throw new ConversationUnavailable("no_session_id");
  const { file: path, first } = mirror(command, mine, launcher.pid);
  // a session the VM already holds answers within a moment: wait for that rather than report it unwritten
  if (first !== null) await Promise.race([first, Bun.sleep(FIRST_CHUNK_MS)]);
  if (!existsSync(path)) throw new ConversationNotStarted(mine.sessionId, "claude-transcript");
  return { path, session: mine.sessionId };
}
