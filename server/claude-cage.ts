/**
 * Claude Code run through Claude Cage: `claude-cage claude ...` or `claude-cage <account> ...` keeps
 * the pane's pty on this PC while Claude itself, its session records and its transcripts live inside
 * the Cage VM. Commands reach the VM through `claude-cage run`.
 *
 * Each account's Claude config dir in the VM is `$HOME/.local/share/cage/claude-accounts/<id>/config`
 * and every running interactive Claude writes `sessions/<vm pid>.json` there. The record follows
 * /clear and /resume (live-verified), so the record names the session, and it names the state too
 * (`status`: busy, waiting). herdr sees only the `claude-cage` process, so CageAgents reports each such
 * pane to herdr (`pane.report_agent`, released when the launcher ends) under the label CAGE_AGENT, which every read
 * from herdr in server/herdr/client.ts and server/collector.ts names Claude: every code path that reads herdr's
 * label then treats the pane as Claude. This server process owns one herdr session (a bridge
 * process is started per session), so the reports reach the session that owns the pane.
 *
 * A launcher is pinned to the record it first matched (the first one in its folder that started after the
 * launcher, in the order the launchers started) and follows only that record's session changes.
 *
 * The transcript, and the session's subagent files, are mirrored into private files on this PC by one
 * `tail -F` in the VM each: a mirror is a file like any other Claude transcript, so every reader of the chat
 * view works on it unchanged. A mirror lives as long as its process runs and something asks for it.
 */

import { appendFileSync, mkdirSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { claudeForegroundSession, claudeProjectDir } from "./claude-store.ts";
import { ConversationNotStarted, ConversationUnavailable } from "./conversation-shared.ts";
import { CAGE_AGENT, HerdrError, paneProcessInfo, paneRead, paneReleaseAgent, paneReportAgent, sessionSnapshot, type PaneAgentReport } from "./herdr/client.ts";
import { processAlive, processStartedAtAsync } from "./process-start.ts";

/** The commands `claude-cage --help` lists, which launch no Claude; any other first word is an account's name. */
const CAGE_COMMANDS = new Set([
  "start", "status", "account", "restart", "update", "update-tools", "install-cli", "desktop", "agent", "serve",
  "server-entry", "container-configure", "init", "check", "guest-os", "proxy-start", "proxy-stop", "setup", "up",
  "login", "access", "shell", "run", "stop", "list", "doctor", "diagnostics", "version", "licenses", "help",
]);

/** A Claude record starts after the `claude-cage` that launches it; the clocks of this PC and the VM differ by far less than this (measured under 0.2 s). */
const CLOCK_SLACK_MS = 2000;
/** A launcher that has no record yet and started this recently may still get one that a later launcher would otherwise take. */
const STARTUP_MS = 60_000;
const LISTING_TTL_MS = 1500;
const TICK_MS = 2000;
const MIRROR_IDLE_MS = 60_000;
const STOP_GRACE_MS = 3000;
const FIRST_READ_MS = 10_000;
const SOURCE = "ovis:claude-cage";

export type CageLauncher = { pid: number; argv: string[] };

const linuxExecutable = (pid: number): string | null => {
  try { return readlinkSync(`/proc/${pid}/exe`); } catch { return null; }
};

/**
 * The `claude-cage` process among a pane's foreground processes that runs an interactive Claude, if any. `cage`, the
 * short name `claude-cage install-cli` makes, is also the name of a Wayland compositor: it counts only where the
 * process's own executable is in Claude Cage's folder.
 */
export function cageLauncher(foreground: readonly { pid?: unknown; argv?: unknown }[], executable: (pid: number) => string | null = linuxExecutable): CageLauncher | null {
  for (const entry of foreground) {
    if (typeof entry.pid !== "number" || !Array.isArray(entry.argv)) continue;
    const argv = entry.argv.map(String);
    const name = basename(argv[0] ?? "");
    if (name !== "claude-cage" && !(name === "cage" && basename(dirname(executable(entry.pid) ?? "")) === "claude-cage")) continue;
    const word = argv[1];
    if (word === undefined || word.startsWith("-")) continue;
    // print mode keeps no interactive session
    if (argv.includes("-p") || argv.includes("--print")) continue;
    // `account run SELECTOR ARGS` runs Claude as that account for one invocation
    if (word === "account" ? argv[2] === "run" : !CAGE_COMMANDS.has(word)) return { pid: entry.pid, argv };
  }
  return null;
}

type CageRecord = { key: string; config: string; sessionId: string; cwd: string; startedAt: number; status: string | null; subagents: { path: string; version: string }[] };

/**
 * Each live Claude's record: the config dir, the start the VM kernel gives its process (field 22 of /proc/<pid>/stat,
 * which the record's own `procStart` must equal), and the files of its session's subagents.
 */
const LIST_RECORDS = `for f in "$HOME"/.local/share/cage/claude-accounts/*/config/sessions/*.json; do
  [ -f "$f" ] || continue
  pid=\${f##*/}; pid=\${pid%.json}
  start=$(sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null | cut -d' ' -f20)
  [ -n "$start" ] || continue
  config=\${f%/sessions/*}
  printf 'R\\t%s\\t%s\\t%s\\t' "$config" "$pid" "$start"; cat "$f"; echo
  sid=$(sed -n 's/.*"sessionId":"\\([^"]*\\)".*/\\1/p' "$f")
  for s in "$config"/projects/*/"$sid"/subagents/*; do if [ -f "$s" ]; then printf 'S\\t%s\\t%s\\n' "$s" "$(stat -c %s.%Y "$s")"; fi; done
done
true`;

async function run(command: string, args: string[]): Promise<string> {
  const proc = Bun.spawn([command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} exited ${code}: ${err.trim()}`);
  return out;
}

/** What a record line of LIST_RECORDS holds: the JSON of a torn write or of anything but an interactive Claude's record is skipped. */
function parseRecord(config: string, pid: string, start: string, text: string): CageRecord | null {
  let record: unknown;
  try { record = JSON.parse(text); } catch { return null; }
  if (record === null || typeof record !== "object") return null;
  const { sessionId, cwd, startedAt, kind, procStart, status } = record as Record<string, unknown>;
  if (kind !== "interactive" || typeof sessionId !== "string" || typeof cwd !== "string" || typeof startedAt !== "number" || procStart !== start) return null;
  return { key: `${config}\t${pid}\t${start}`, config, sessionId, cwd, startedAt, status: typeof status === "string" ? status : null, subagents: [] };
}

type Listings = Map<string, { at: number; records: Promise<CageRecord[]> }>;

/** Every live interactive Claude of the VM. A VM that is not running is asked nothing: `run` might start it. */
function liveRecords(listings: Listings, command: string): Promise<CageRecord[]> {
  const cached = listings.get(command);
  if (cached !== undefined && Date.now() - cached.at < LISTING_TTL_MS) return cached.records;
  const records = (async () => {
    const status = JSON.parse(await run(command, ["agent", "call", "status"])) as { data?: { ready?: boolean; vm_running?: boolean } };
    if (status.data?.vm_running !== true || status.data.ready !== true) throw new ConversationUnavailable("transcript_unreadable");
    const found: CageRecord[] = [];
    let last: CageRecord | null = null;
    for (const line of (await run(command, ["run", "sh", "-c", LIST_RECORDS])).split("\n")) {
      const [kind, ...fields] = line.split("\t");
      if (kind === "R" && fields.length >= 4) {
        last = parseRecord(fields[0]!, fields[1]!, fields[2]!, fields.slice(3).join("\t"));
        if (last !== null) found.push(last);
      } else if (kind === "S" && last !== null && fields[0] !== undefined) last.subagents.push({ path: fields[0], version: fields[1] ?? "" });
    }
    return found;
  })();
  listings.set(command, { at: Date.now(), records });
  records.catch(() => listings.delete(command));
  return records;
}

/** One VM-side `tail -F` of a file into a private local file; the VM side ends its `tail` when its stdin closes. */
type Mirror = {
  proc: Bun.Subprocess<"pipe", "pipe", "ignore">; file: string; stopped: boolean; bytes: number;
  waiters: { target: number; resolve: () => void }[]; ended: Promise<void>;
};

function startMirror(command: string, remote: string, file: string, onEnd: () => void): Mirror {
  rmSync(file, { force: true });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const proc = Bun.spawn([command, "run", "sh", "-c", 'tail -c +1 -F "$1" 2>/dev/null & t=$!; cat >/dev/null; kill $t', "sh", remote], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const mirror: Mirror = { proc, file, stopped: false, bytes: 0, waiters: [], ended: Promise.resolve() };
  mirror.ended = (async () => {
    // the file appears with the first chunk; nothing is written once the mirror is stopped
    for await (const chunk of proc.stdout) {
      if (mirror.stopped) break;
      appendFileSync(file, chunk);
      mirror.bytes += chunk.length;
      mirror.waiters = mirror.waiters.filter((waiter) => { if (mirror.bytes < waiter.target) return true; waiter.resolve(); return false; });
    }
  })().catch((error: unknown) => {
    console.error(`claude-cage transcript mirror of ${remote} stopped:`, error);
  }).then(async () => {
    // it ended by itself or was stopped: the file goes with the process, and a new one starts from the beginning
    mirror.stopped = true;
    await proc.exited;
    rmSync(file, { force: true });
    for (const waiter of mirror.waiters) waiter.resolve();
    onEnd();
  });
  return mirror;
}

function stopMirror(mirror: Mirror): void {
  if (mirror.stopped) return;
  mirror.stopped = true;
  void mirror.proc.stdin.end();
  setTimeout(() => mirror.proc.kill(), STOP_GRACE_MS).unref();
}

/** Resolves when the mirror holds `target` bytes, ends, or `ms` pass. */
async function reaches(mirror: Mirror, target: number, ms: number): Promise<void> {
  if (mirror.bytes >= target || mirror.stopped) return;
  await Promise.race([new Promise<void>((resolve) => mirror.waiters.push({ target, resolve })), Bun.sleep(ms)]);
}

type Session = { id: string; command: string; launcher: number; used: number; main: Mirror; subagents: Map<string, Mirror>; metas: Map<string, string> };
type Tracked = { launcher: CageLauncher; command: string; start: number; cwds: string[]; pin: string | null; reported: string | null };

type PaneRow = { pane_id: string; agent?: string | null; agent_status?: string | null; cwd?: string | null; foreground_cwd?: string | null };
export type CageDeps = {
  snapshot: () => Promise<{ panes: readonly PaneRow[] }>;
  processes: (paneId: string) => Promise<readonly { pid?: unknown; argv?: unknown }[]>;
  report: (params: PaneAgentReport) => Promise<void>;
  release: (params: Parameters<typeof paneReleaseAgent>[0]) => Promise<void>;
  startedAt: (pid: number) => Promise<number | null>;
  executable: (pid: number) => string | null;
  installed: () => boolean;
  /** Whether the pane's screen shows a question or permission dialog of Claude: the record says only busy or waiting, not what for. */
  asking: (paneId: string) => Promise<boolean>;
};

const realDeps: CageDeps = {
  snapshot: () => sessionSnapshot(),
  processes: async (paneId) => (await paneProcessInfo(paneId))?.foreground_processes ?? [],
  report: (params) => paneReportAgent(params),
  release: (params) => paneReleaseAgent(params),
  startedAt: processStartedAtAsync,
  executable: linuxExecutable,
  installed: () => Bun.which("claude-cage") !== null || Bun.which("cage") !== null,
  asking: async (paneId) => {
    // prompt.ts reaches this module through conversation.ts
    const { parseInteractivePrompt } = await import("./prompt.ts");
    return parseInteractivePrompt("claude", (await paneRead({ paneId })).text) !== null;
  },
};

export class CageAgents {
  private folder: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private seq = Date.now();
  private readonly listings: Listings = new Map();
  private readonly panes = new Map<string, Tracked>();
  private readonly sessions = new Map<string, Session>();
  private readonly opening = new Map<string, Promise<Session>>();
  private readonly listeners = new Set<() => void>();
  private shown = "";

  constructor(private readonly deps: CageDeps = realDeps) {}

  /** `stateDir` is this server process's own: its mirrors live in a folder only this process makes and removes. */
  start(stateDir: string): void {
    if (this.timer !== null) return;
    const parent = join(stateDir, "claude-cage");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    // the folders of server processes that no longer run held mirrors nothing reads
    for (const name of readdirSync(parent)) if (/^\d+$/.test(name) && !processAlive(Number(name))) rmSync(join(parent, name), { recursive: true, force: true });
    this.folder = join(parent, String(process.pid));
    rmSync(this.folder, { recursive: true, force: true });
    mkdirSync(this.folder, { mode: 0o700 });
    process.on("exit", this.onExit);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  private readonly onExit = (): void => {
    for (const session of this.sessions.values()) for (const mirror of [session.main, ...session.subagents.values()]) mirror.proc.kill();
    if (this.folder !== null) rmSync(this.folder, { recursive: true, force: true });
  };

  /** Stops every mirror, takes back the labels reported, and removes the mirrors' folder. */
  async stop(): Promise<void> {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
    process.off("exit", this.onExit);
    for (const id of [...this.sessions.keys()]) this.retire(id);
    for (const [paneId, tracked] of this.panes) if (tracked.reported !== null) await this.release(paneId);
    this.panes.clear();
    if (this.folder !== null) rmSync(this.folder, { recursive: true, force: true });
  }

  /** The launcher of a pane reported as Claude, which the pane's transcript is read through. */
  launcherOf(paneId: string): CageLauncher | null {
    return this.panes.get(paneId)?.launcher ?? null;
  }

  /** Calls `listener` whenever the set of panes `launcherOf` answers for changes (the snapshot marks them); returns how to stop. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private nextSeq(): number {
    this.seq = Math.max(this.seq + 1, Date.now());
    return this.seq;
  }

  private async release(paneId: string): Promise<void> {
    try {
      await this.deps.release({ pane_id: paneId, source: SOURCE, agent: CAGE_AGENT, seq: this.nextSeq() });
    } catch (error) {
      console.error(`claude-cage: could not release pane ${paneId}:`, error);
    }
  }

  private retire(id: string): void {
    const session = this.sessions.get(id);
    if (session === undefined) return;
    this.sessions.delete(id);
    stopMirror(session.main);
    for (const mirror of session.subagents.values()) stopMirror(mirror);
    // the copies of the meta files stay in the session's folder: nothing reads it any more
    if (this.folder !== null) rmSync(join(this.folder, id), { recursive: true, force: true });
  }

  /** The live record a launcher is pinned to, fresh within LISTING_TTL_MS; null when it has none. */
  private async pinned(tracked: Tracked): Promise<CageRecord | null> {
    if (tracked.pin === null) return null;
    return (await liveRecords(this.listings, tracked.command)).find((record) => record.key === tracked.pin) ?? null;
  }

  /** The VM's session of the Claude the launcher `pid` runs, null while it has none. */
  async sessionOf(pid: number): Promise<string | null> {
    const tracked = [...this.panes.values()].find((entry) => entry.launcher.pid === pid);
    return tracked === undefined ? null : (await this.pinned(tracked))?.sessionId ?? null;
  }

  /** The local mirror of the transcript of the Claude the pane's `claude-cage` runs, and the VM's session it holds. */
  async transcript(paneId: string): Promise<{ path: string; session: string; startedAt: number }> {
    const tracked = this.panes.get(paneId);
    const record = tracked === undefined ? null : await this.pinned(tracked);
    if (tracked === undefined || record === null || this.folder === null) throw new ConversationUnavailable("no_session_id");
    let session = this.sessions.get(record.sessionId);
    if (session === undefined || session.main.stopped) session = await this.open(tracked, record, this.folder);
    session.used = Date.now();
    if (session.main.bytes === 0) throw new ConversationNotStarted(session.id, "claude-transcript");
    return { path: session.main.file, session: session.id, startedAt: tracked.start };
  }

  /**
   * Starts the session's mirror. Reads that arrive while it starts wait for this one: each would otherwise start a
   * mirror of its own, and every mirror but the last would be in no map, so nothing would ever stop it.
   */
  private open(tracked: Tracked, record: CageRecord, folder: string): Promise<Session> {
    const id = record.sessionId;
    let opening = this.opening.get(id);
    if (opening !== undefined) return opening;
    opening = (async () => {
      const command = tracked.command;
      const remote = `${record.config}/projects/${claudeProjectDir(record.cwd)}/${id}.jsonl`;
      // what the VM already holds is read whole before the first answer, so a long session does not show only its beginning
      const size = Number((await run(command, ["run", "sh", "-c", 'stat -c %s "$1" 2>/dev/null || echo 0', "sh", remote])).trim());
      const main = startMirror(command, remote, join(folder, `${id}.jsonl`), () => { if (this.sessions.get(id)?.main === main) this.retire(id); });
      const session: Session = { id, command, launcher: tracked.launcher.pid, used: Date.now(), main, subagents: new Map(), metas: new Map() };
      this.sessions.set(id, session);
      if (size > 0) await reaches(main, size, FIRST_READ_MS);
      return session;
    })().finally(() => this.opening.delete(id));
    this.opening.set(id, opening);
    return opening;
  }

  /** One pass: finds the panes that run Claude through Cage, pins and reports them, mirrors subagent files, drops what nothing asks for. */
  async tick(): Promise<void> {
    if (this.ticking || this.timer === null) return;
    this.ticking = true;
    try {
      const now = Date.now();
      for (const [id, session] of this.sessions) if (now - session.used > MIRROR_IDLE_MS || !processAlive(session.launcher)) this.retire(id);
      if (!this.deps.installed() && this.panes.size === 0) return;
      const panes = (await this.deps.snapshot()).panes;
      const rows = new Map(panes.map((pane) => [pane.pane_id, pane]));
      for (const paneId of [...this.panes.keys()]) if (!rows.has(paneId)) this.panes.delete(paneId);
      for (const pane of panes) {
        const known = this.panes.get(pane.pane_id);
        // a pane herdr labels as another agent is not ours; one labelled Claude may be a launcher reported before a restart
        if (pane.agent && pane.agent !== "claude") { this.panes.delete(pane.pane_id); continue; }
        if (!known && !this.deps.installed()) continue;
        let launcher: CageLauncher | null;
        try { launcher = cageLauncher(await this.deps.processes(pane.pane_id), this.deps.executable); } catch { continue; }
        if (launcher === null) {
          if (known) { this.panes.delete(pane.pane_id); if (known.reported !== null) await this.release(pane.pane_id); }
          continue;
        }
        const cwds = [pane.cwd, pane.foreground_cwd].filter((cwd): cwd is string => typeof cwd === "string" && cwd !== "");
        if (known?.launcher.pid === launcher.pid) { known.cwds = cwds; continue; }
        const start = await this.deps.startedAt(launcher.pid);
        if (start === null) continue;
        this.panes.set(pane.pane_id, { launcher, command: launcher.argv[0]!, start, cwds, pin: null, reported: known?.reported ?? null });
      }
      await this.follow(rows);
    } catch (error) {
      // this machine's herdr is not running: no pane to track, the next pass asks again
      if (error instanceof HerdrError && error.code === "connect_failed") return;
      console.error("claude-cage: tracking panes failed:", error);
    } finally {
      this.ticking = false;
      const now = [...this.panes.keys()].sort().join("\n");
      if (now !== this.shown) {
        this.shown = now;
        for (const listener of this.listeners) listener();
      }
    }
  }

  private async follow(rows: ReadonlyMap<string, PaneRow>): Promise<void> {
    const commands = new Set([...this.panes.values()].map((tracked) => tracked.command));
    for (const command of commands) {
      let records: CageRecord[];
      try { records = await liveRecords(this.listings, command); } catch (error) {
        // a VM that is not running holds no session; anything else is a failure to show
        if (!(error instanceof ConversationUnavailable)) console.error("claude-cage: listing the VM's sessions failed:", error);
        continue;
      }
      const mine = [...this.panes.entries()].filter(([, tracked]) => tracked.command === command);
      this.pin(mine.map(([, tracked]) => tracked), records);
      for (const [paneId, tracked] of mine) {
        const record = tracked.pin === null ? null : records.find((candidate) => candidate.key === tracked.pin) ?? null;
        if (record === null) {
          // the Claude it was pinned to is gone: the launcher is ending, or runs another one
          tracked.pin = null;
          if (tracked.reported !== null) { tracked.reported = null; await this.release(paneId); }
          continue;
        }
        const row = rows.get(paneId);
        const state = record.status === "busy" ? "working" : await this.deps.asking(paneId) ? "blocked" : "idle";
        const wanted = `${state}\t${record.sessionId}`;
        if (tracked.reported !== wanted || row?.agent !== "claude" || row.agent_status !== state) {
          try {
            await this.deps.report({ pane_id: paneId, source: SOURCE, agent: CAGE_AGENT, state, seq: this.nextSeq(), agent_session_id: record.sessionId });
            tracked.reported = wanted;
          } catch (error) {
            console.error(`claude-cage: could not report pane ${paneId}:`, error);
          }
        }
        const session = this.sessions.get(record.sessionId);
        if (session !== undefined && !session.main.stopped) {
          for (const { path: remote, version } of record.subagents) {
            if (this.folder === null) break;
            const file = join(this.folder, record.sessionId, "subagents", basename(remote));
            if (remote.endsWith(".meta.json")) {
              // Claude rewrites a meta file whole, which a tail would append to the old one: it is copied again when it changes
              if (session.metas.get(remote) === version) continue;
              const content = await run(command, ["run", "cat", remote]);
              mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
              writeFileSync(file, content);
              session.metas.set(remote, version);
            } else if (!session.subagents.has(remote)) {
              const mirror = startMirror(command, remote, file, () => { if (session.subagents.get(remote) === mirror) session.subagents.delete(remote); });
              session.subagents.set(remote, mirror);
            }
          }
        }
      }
    }
  }

  /**
   * Pins each unpinned launcher to a record, the launchers in the order they started: the first record of the launcher's
   * folder that no other launcher holds and that started after it. Launchers of one folder that started within
   * STARTUP_MS may each still be waiting for a record, and which of two records is whose cannot be told from one of
   * them alone: a launcher is pinned only once its folder has a free record for each of them, so the earlier launcher
   * never takes the record of a later one that is the only one written so far.
   */
  private pin(launchers: readonly Tracked[], records: readonly CageRecord[]): void {
    const held = new Set(launchers.flatMap((tracked) => tracked.pin === null ? [] : [tracked.pin]));
    const now = Date.now();
    const sameFolder = (a: Tracked, b: Tracked) => a.cwds.some((cwd) => b.cwds.includes(cwd));
    const unpinned = launchers.filter((entry) => entry.pin === null).sort((a, b) => a.start - b.start);
    for (const tracked of unpinned) {
      const starting = unpinned.filter((other) => other.pin === null && sameFolder(other, tracked) && (other === tracked || now - other.start < STARTUP_MS));
      // an earlier launcher of the folder that is still starting and has no record yet goes first
      if (starting.some((other) => other !== tracked && other.start < tracked.start)) continue;
      const free = records
        .filter((candidate) => !held.has(candidate.key) && tracked.cwds.includes(candidate.cwd) && candidate.startedAt >= tracked.start - CLOCK_SLACK_MS)
        .sort((a, b) => a.startedAt - b.startedAt);
      if (free.length < starting.length) continue;
      tracked.pin = free[0]!.key;
      held.add(free[0]!.key);
    }
  }
}

/** This server process's own: it serves one herdr session, and the panes of that session. */
export const cageAgents = new CageAgents();

/** The session of the Claude in front of a pane: the VM's for a Claude run through Cage, else the one its PID record names. */
export async function foregroundClaudeSession(processes: Parameters<typeof claudeForegroundSession>[0]): Promise<string | null> {
  const launcher = cageLauncher(processes);
  return launcher === null ? claudeForegroundSession(processes) : cageAgents.sessionOf(launcher.pid);
}
