import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CageAgents, cageLauncher, type CageDeps } from "./claude-cage.ts";
import { claudeProjectDir } from "./claude-store.ts";
import { ConversationNotStarted, ConversationUnavailable } from "./conversation-shared.ts";
import { agentLabel, CAGE_AGENT, HerdrError } from "./herdr/client.ts";
import { processStartedAtAsync } from "./process-start.ts";

const argv = (...words: string[]) => [{ pid: 7, argv: words }];

describe("cageLauncher", () => {
  it("takes Claude launches by the name claude-cage", () => {
    expect(cageLauncher(argv("claude-cage", "claude", "--dangerously-skip-permissions", "--model", "sonnet"))?.pid).toBe(7);
    expect(cageLauncher(argv("/usr/bin/claude-cage", "sarah", "hi"))?.pid).toBe(7);
    expect(cageLauncher(argv("claude-cage", "account", "run", "2", "--", "claude"))?.pid).toBe(7);
  });

  it("takes the short name only where it is Claude Cage's own executable, not the Wayland compositor", () => {
    expect(cageLauncher(argv("cage", "claude"), () => "/usr/lib/claude-cage/cage")?.pid).toBe(7);
    expect(cageLauncher(argv("cage", "claude"), () => "/usr/bin/cage")).toBeNull();
    expect(cageLauncher(argv("cage", "firefox"), () => "/usr/bin/cage")).toBeNull();
    expect(cageLauncher(argv("cage", "agent", "call", "status"), () => "/usr/bin/cage")).toBeNull();
    expect(cageLauncher(argv("cage", "claude"), () => null)).toBeNull();
  });

  it("leaves Cage's own commands, print mode and other programs alone", () => {
    for (const word of ["run", "shell", "status", "start", "stop", "login", "account", "--help", "version"]) {
      expect(cageLauncher(argv("claude-cage", word))).toBeNull();
    }
    expect(cageLauncher(argv("claude-cage"))).toBeNull();
    expect(cageLauncher(argv("claude-cage", "account", "list"))).toBeNull();
    expect(cageLauncher(argv("claude-cage", "claude", "-p", "hi"))).toBeNull();
    expect(cageLauncher(argv("vim", "claude"))).toBeNull();
    expect(cageLauncher([{ pid: 7 }, { argv: ["claude-cage", "claude"] }])).toBeNull();
  });
});

describe("CageAgents", () => {
  const FAKE = (home: string) => `#!/bin/sh
HOME=${home}
export HOME
case "$1" in
  agent) if [ -f "$HOME/stopped" ]; then echo '{"data":{"ready":false,"vm_running":false}}'; else echo '{"data":{"ready":true,"vm_running":true}}'; fi ;;
  run) shift; exec "$@" ;;
esac
`;
  const CWD = "/work/project";
  const ID = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
  const SOURCE = "ovis:claude-cage";

  let root: string;
  let home: string;
  let config: string;
  let command: string;
  const processes: Bun.Subprocess[] = [];
  const spawnProcess = (): Bun.Subprocess => { const proc = Bun.spawn(["sleep", "600"]); processes.push(proc); return proc; };
  const procStart = (pid: number): string => { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19]!; };

  type Call = { method: string; params: Record<string, unknown> };
  type Harness = { agents: CageAgents; calls: Call[]; panes: Map<string, { cwd: string; launcher: Bun.Subprocess | null }>; asking: { value: boolean }; stateDir: string; folder: string };
  const harness = (): Harness => {
    const stateDir = mkdtempSync(join(root, "state-"));
    // each test starts with the VM holding no Claude
    rmSync(join(config, "sessions"), { recursive: true, force: true });
    mkdirSync(join(config, "sessions"), { recursive: true });
    rmSync(join(config, "projects"), { recursive: true, force: true });
    mkdirSync(join(config, "projects", claudeProjectDir(CWD)), { recursive: true });
    const calls: Call[] = [];
    const panes = new Map<string, { cwd: string; launcher: Bun.Subprocess | null }>();
    const labels = new Map<string, { agent: string | null; status: string | null }>();
    const asking = { value: false };
    const deps: CageDeps = {
      // as sessionSnapshot reads herdr's labels
      snapshot: async () => ({ panes: [...panes].map(([pane_id, pane]) => ({ pane_id, cwd: pane.cwd, foreground_cwd: pane.cwd, agent: agentLabel(labels.get(pane_id)?.agent ?? null), agent_status: labels.get(pane_id)?.status ?? null })) }),
      processes: async (paneId) => { const launcher = panes.get(paneId)!.launcher; return launcher === null ? [] : [{ pid: launcher.pid, argv: [command, "claude"] }]; },
      report: async (params) => {
        calls.push({ method: "pane.report_agent", params });
        labels.set(params.pane_id, { agent: params.agent, status: params.state });
      },
      release: async (params) => {
        calls.push({ method: "pane.release_agent", params });
        labels.set(params.pane_id, { agent: null, status: null });
      },
      startedAt: processStartedAtAsync,
      executable: () => null,
      installed: () => true,
      asking: async () => asking.value,
    };
    const agents = new CageAgents(deps);
    agents.start(stateDir);
    return { agents, calls, panes, asking, stateDir, folder: join(stateDir, "claude-cage", String(process.pid)) };
  };

  const record = (pid: number, sessionId: string, startedAt: number, extra: Record<string, unknown> = {}) =>
    writeFileSync(join(config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: CWD, startedAt, kind: "interactive", procStart: procStart(pid), status: "idle", ...extra }));
  const transcript = (id: string) => join(config, "projects", claudeProjectDir(CWD), `${id}.jsonl`);
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const value = await read().catch((error: unknown) => error as T);
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`late: ${String(value)}`);
      await Bun.sleep(50);
    }
  };
  const reports = (calls: Call[], paneId: string) => calls.filter((call) => call.method === "pane.report_agent" && call.params["pane_id"] === paneId).map((call) => `${call.params["state"]} ${call.params["agent_session_id"]}`);
  const settle = async (h: Harness, ready: () => boolean) => { await until(async () => { await h.agents.tick(); return ready(); }, Boolean); };
  const launcherStart = async (proc: Bun.Subprocess) => (await processStartedAtAsync(proc.pid))!;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ovis-cage-test-"));
    home = join(root, "home");
    config = join(home, ".local/share/cage/claude-accounts/acct/config");
    mkdirSync(join(config, "sessions"), { recursive: true });
    mkdirSync(join(config, "projects", claudeProjectDir(CWD)), { recursive: true });
    command = join(root, "claude-cage");
    writeFileSync(command, FAKE(home));
    chmodSync(command, 0o755);
  });

  afterAll(() => {
    for (const proc of processes) proc.kill();
    rmSync(root, { recursive: true, force: true });
  });

  it("reports the pane to herdr as Claude with the record's state, session and a question on the screen, and releases it with the launcher", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const vm = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000);
    await settle(h, () => reports(h.calls, "p1").length > 0);
    expect(reports(h.calls, "p1")).toEqual([`idle ${ID(1)}`]);
    expect(h.calls[0]!.params).toMatchObject({ pane_id: "p1", source: SOURCE, agent: CAGE_AGENT });
    expect(h.agents.launcherOf("p1")?.pid).toBe(launcher.pid);

    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000, { status: "busy" });
    await settle(h, () => reports(h.calls, "p1").length === 2);
    expect(reports(h.calls, "p1")[1]).toBe(`working ${ID(1)}`);

    h.asking.value = true;
    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000, { status: "waiting" });
    await settle(h, () => reports(h.calls, "p1").length === 3);
    expect(reports(h.calls, "p1")[2]).toBe(`blocked ${ID(1)}`);

    // /clear: the record names another session
    h.asking.value = false;
    record(vm.pid, ID(2), (await launcherStart(launcher)) + 1000);
    await settle(h, () => reports(h.calls, "p1").at(-1) === `idle ${ID(2)}`);

    h.panes.get("p1")!.launcher = null;
    await settle(h, () => h.calls.some((call) => call.method === "pane.release_agent"));
    expect(h.calls.at(-1)).toMatchObject({ method: "pane.release_agent", params: { pane_id: "p1", source: SOURCE, agent: CAGE_AGENT } });
    expect(h.agents.launcherOf("p1")).toBeNull();
    await h.agents.stop();
    rmSync(join(config, "sessions", `${vm.pid}.json`));
  });

  it("skips a torn or null record, one whose procStart is not its process's, and a record of another kind or folder", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const [torn, nothing, stale, other, wrongKind, good] = [spawnProcess(), spawnProcess(), spawnProcess(), spawnProcess(), spawnProcess(), spawnProcess()];
    h.panes.set("p1", { cwd: CWD, launcher });
    const at = (await launcherStart(launcher)) + 1000;
    writeFileSync(join(config, "sessions", `${torn.pid}.json`), `{"pid":${torn.pid},"sessionId":"`);
    writeFileSync(join(config, "sessions", `${nothing.pid}.json`), "null");
    record(stale.pid, ID(3), at - 500);
    writeFileSync(join(config, "sessions", `${stale.pid}.json`), JSON.stringify({ pid: stale.pid, sessionId: ID(3), cwd: CWD, startedAt: at - 500, kind: "interactive", procStart: "1", status: "idle" }));
    record(other.pid, ID(4), at - 400, { cwd: "/elsewhere" });
    record(wrongKind.pid, ID(5), at - 300, { kind: "bg" });
    record(good.pid, ID(6), at);
    await settle(h, () => reports(h.calls, "p1").length > 0);
    expect(reports(h.calls, "p1")).toEqual([`idle ${ID(6)}`]);
    await h.agents.stop();
    for (const proc of [torn, nothing, stale, other, wrongKind, good]) rmSync(join(config, "sessions", `${proc.pid}.json`));
  });

  it("pins two panes started together in one folder to a record each, and follows each one's own session", async () => {
    const h = harness();
    const [first, second] = [spawnProcess(), spawnProcess()];
    const [vmFirst, vmSecond] = [spawnProcess(), spawnProcess()];
    h.panes.set("a", { cwd: CWD, launcher: first });
    h.panes.set("b", { cwd: CWD, launcher: second });
    const startFirst = await launcherStart(first);
    const startSecond = await launcherStart(second);
    expect(startSecond).toBeGreaterThanOrEqual(startFirst);
    // the later launcher's record exists first: the earlier launcher may still be starting, so nothing is pinned yet
    record(vmSecond.pid, ID(8), startSecond + 3500);
    for (let i = 0; i < 3; i++) await h.agents.tick();
    expect(h.calls.filter((call) => call.method === "pane.report_agent")).toEqual([]);
    record(vmFirst.pid, ID(7), startFirst + 3000);
    await settle(h, () => reports(h.calls, "a").length > 0 && reports(h.calls, "b").length > 0);
    expect(reports(h.calls, "a")).toEqual([`idle ${ID(7)}`]);
    expect(reports(h.calls, "b")).toEqual([`idle ${ID(8)}`]);
    // /clear in the first: only it changes
    record(vmFirst.pid, ID(9), startFirst + 3000);
    await settle(h, () => reports(h.calls, "a").length === 2);
    expect(reports(h.calls, "a")[1]).toBe(`idle ${ID(9)}`);
    expect(reports(h.calls, "b")).toEqual([`idle ${ID(8)}`]);
    await h.agents.stop();
    for (const proc of [vmFirst, vmSecond]) rmSync(join(config, "sessions", `${proc.pid}.json`));
  });

  it("mirrors the transcript whole before it answers, streams what it gains, follows /clear, and reports a session with no file", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const vm = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    const at = (await launcherStart(launcher)) + 1000;
    // far more than one read of the pipe holds
    const big = Array.from({ length: 6000 }, (_, i) => JSON.stringify({ n: i, pad: "x".repeat(80) })).join("\n") + "\n";
    writeFileSync(transcript(ID(1)), big);
    record(vm.pid, ID(1), at);
    await settle(h, () => h.agents.launcherOf("p1") !== null && reports(h.calls, "p1").length > 0);
    const first = await h.agents.transcript("p1");
    expect(first.session).toBe(ID(1));
    expect(statSizeOf(first.path)).toBe(Buffer.byteLength(big));
    expect(first.path.startsWith(h.folder)).toBe(true);

    appendFileSync(transcript(ID(1)), "{\"tail\":1}\n");
    await until(async () => readFileSync(first.path, "utf8"), (text) => text.endsWith("{\"tail\":1}\n"));

    record(vm.pid, ID(2), at);
    const waiting = await until(() => h.agents.transcript("p1").then(() => new Error("none yet")), (value) => value instanceof ConversationNotStarted);
    expect((waiting as ConversationNotStarted).sessionId).toBe(ID(2));
    writeFileSync(transcript(ID(2)), "{\"b\":1}\n");
    const second = await until(() => h.agents.transcript("p1"), (value) => !(value instanceof Error));
    expect(second.session).toBe(ID(2));
    expect(readFileSync(second.path, "utf8")).toBe("{\"b\":1}\n");
    await h.agents.stop();
    rmSync(join(config, "sessions", `${vm.pid}.json`));
  });

  it("mirrors a session's subagent files where the subagent reader looks for them", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const vm = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000);
    writeFileSync(transcript(ID(1)), "{\"n\":1}\n");
    await settle(h, () => reports(h.calls, "p1").length > 0);
    const { path } = await h.agents.transcript("p1");
    const folder = join(config, "projects", claudeProjectDir(CWD), ID(1), "subagents");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "agent-abc.meta.json"), "{\"agentType\":\"x\"}");
    writeFileSync(join(folder, "agent-abc.jsonl"), "{\"sub\":1}\n");
    const local = join(path.replace(/\.jsonl$/, ""), "subagents");
    await until(async () => { await h.agents.tick(); return [existsSync(join(local, "agent-abc.jsonl")) ? readFileSync(join(local, "agent-abc.jsonl"), "utf8") : "", existsSync(join(local, "agent-abc.meta.json")) ? readFileSync(join(local, "agent-abc.meta.json"), "utf8") : ""]; }, (files) => files[0] === "{\"sub\":1}\n" && files[1] === "{\"agentType\":\"x\"}");
    appendFileSync(join(folder, "agent-abc.jsonl"), "{\"sub\":2}\n");
    await until(async () => readFileSync(join(local, "agent-abc.jsonl"), "utf8"), (text) => text === "{\"sub\":1}\n{\"sub\":2}\n");
    // Claude rewrites a meta file whole: the copy is the new content, not the old one with the new after it
    writeFileSync(join(folder, "agent-abc.meta.json"), "{\"agentType\":\"x\",\"finished\":true}");
    await until(async () => { await h.agents.tick(); return readFileSync(join(local, "agent-abc.meta.json"), "utf8"); }, (text) => text === "{\"agentType\":\"x\",\"finished\":true}");
    await h.agents.stop();
    rmSync(join(folder, ".."), { recursive: true, force: true });
    rmSync(join(config, "sessions", `${vm.pid}.json`));
  });

  it("removes a mirror's file only after its process has ended, never recreates it, and removes it when the process ends by itself", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const vm = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000);
    writeFileSync(transcript(ID(1)), "{\"n\":1}\n");
    await settle(h, () => reports(h.calls, "p1").length > 0);
    const { path } = await h.agents.transcript("p1");
    const mirrors = () => (h.agents as unknown as { sessions: Map<string, { main: { proc: Bun.Subprocess<"pipe">; ended: Promise<void> } }> }).sessions;
    // the process ends by itself (the VM side finished): the file goes with it
    const ending = mirrors().get(ID(1))!.main;
    void ending.proc.stdin.end();
    await ending.ended;
    expect(existsSync(path)).toBe(false);
    // and is rebuilt whole by the next read
    const again = await until(() => h.agents.transcript("p1"), (value) => !(value instanceof Error));
    expect(readFileSync(again.path, "utf8")).toBe("{\"n\":1}\n");
    // stopped while the VM keeps writing: nothing is written once it is stopped, and the file is gone when the process is
    const stopping = mirrors().get(ID(1))!.main;
    await h.agents.stop();
    appendFileSync(transcript(ID(1)), "{\"n\":2}\n");
    await stopping.ended;
    expect(existsSync(again.path)).toBe(false);
    rmSync(join(config, "sessions", `${vm.pid}.json`));
  });

  it("starts one mirror for reads that arrive together, so no mirror is left running that nothing stops", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const vm = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000);
    writeFileSync(transcript(ID(1)), "{\"n\":1}\n");
    await settle(h, () => reports(h.calls, "p1").length > 0);
    const tails = () => Bun.spawnSync(["pgrep", "-f", `^tail -c \\+1 -F ${transcript(ID(1))}$`]).stdout.toString().trim().split("\n").filter(Boolean).length;
    const answers = await Promise.all([h.agents.transcript("p1"), h.agents.transcript("p1"), h.agents.transcript("p1")]);
    expect(new Set(answers.map((answer) => answer.path)).size).toBe(1);
    expect(tails()).toBe(1);
    appendFileSync(transcript(ID(1)), "{\"n\":2}\n");
    await until(async () => readFileSync(answers[0]!.path, "utf8"), (text) => text.endsWith("{\"n\":2}\n"));
    expect(readFileSync(answers[0]!.path, "utf8")).toBe("{\"n\":1}\n{\"n\":2}\n");
    await h.agents.stop();
    await until(async () => tails(), (count) => count === 0);
    rmSync(join(config, "sessions", `${vm.pid}.json`));
  });

  it("answers a VM that is not running with ConversationUnavailable and asks it nothing", async () => {
    const h = harness();
    const launcher = spawnProcess();
    const vm = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    record(vm.pid, ID(1), (await launcherStart(launcher)) + 1000);
    await settle(h, () => reports(h.calls, "p1").length > 0);
    writeFileSync(join(home, "stopped"), "");
    const stopped = await until(() => h.agents.transcript("p1"), (value) => value instanceof ConversationUnavailable && value.message === "transcript_unreadable");
    expect(stopped).toBeInstanceOf(ConversationUnavailable);
    rmSync(join(home, "stopped"));
    await h.agents.stop();
    rmSync(join(config, "sessions", `${vm.pid}.json`));
  });

  it("keeps its mirrors in a folder of its own process, and removes only what no running process owns", () => {
    const h = harness();
    const parent = join(h.stateDir, "claude-cage");
    expect(readdirSync(parent)).toEqual([String(process.pid)]);
    expect(statSync(h.folder).mode & 0o777).toBe(0o700);
    // another server process's folder is left alone; a dead one's is removed by the next start
    const alive = spawnProcess();
    mkdirSync(join(parent, String(alive.pid)));
    writeFileSync(join(parent, String(alive.pid), "keep"), "x");
    mkdirSync(join(parent, "2147483000"));
    const next = new CageAgents({ ...({} as CageDeps) });
    next.start(h.stateDir);
    expect(existsSync(join(parent, String(alive.pid), "keep"))).toBe(true);
    expect(existsSync(join(parent, "2147483000"))).toBe(false);
    void next.stop();
    void h.agents.stop();
  });

  it("tells its listeners once when a pane enters or leaves Cage, and not while the panes stay the same", async () => {
    const h = harness();
    let told = 0;
    const stopListening = h.agents.onChange(() => { told++; });
    const launcher = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    await h.agents.tick();
    expect(h.agents.launcherOf("p1")?.pid).toBe(launcher.pid);
    expect(told).toBe(1);
    await h.agents.tick();
    await h.agents.tick();
    expect(told).toBe(1);
    // Claude ends in Cage and a plain Claude runs in the same pane: the launcher is gone
    h.panes.get("p1")!.launcher = null;
    await h.agents.tick();
    expect(h.agents.launcherOf("p1")).toBeNull();
    expect(told).toBe(2);
    await h.agents.tick();
    expect(told).toBe(2);
    // a pane that leaves herdr while in Cage
    h.panes.get("p1")!.launcher = launcher;
    await h.agents.tick();
    expect(told).toBe(3);
    h.panes.delete("p1");
    await h.agents.tick();
    expect(told).toBe(4);
    // a listener that stopped hears nothing
    stopListening();
    h.panes.set("p2", { cwd: CWD, launcher });
    await h.agents.tick();
    expect(h.agents.launcherOf("p2")?.pid).toBe(launcher.pid);
    expect(told).toBe(4);
    await h.agents.stop();
  });

  it("tells a listener of the panes already in Cage when this process starts", async () => {
    const h = harness();
    const launcher = spawnProcess();
    h.panes.set("p1", { cwd: CWD, launcher });
    await h.agents.tick();
    // a restarted server: a new tracker that has told nobody yet
    const restarted = new CageAgents({ snapshot: async () => ({ panes: [{ pane_id: "p1", agent: "claude", agent_status: "idle", cwd: CWD }] }), processes: async () => [{ pid: launcher.pid, argv: [command, "claude"] }], report: async () => undefined, release: async () => undefined, startedAt: processStartedAtAsync, executable: () => null, installed: () => true, asking: async () => false });
    let told = 0;
    restarted.onChange(() => { told++; });
    restarted.start(h.stateDir);
    await restarted.tick();
    expect(restarted.launcherOf("p1")?.pid).toBe(launcher.pid);
    expect(told).toBe(1);
    await restarted.tick();
    expect(told).toBe(1);
    await restarted.stop();
    await h.agents.stop();
  });

  it("logs nothing while this machine's herdr is not running", async () => {
    const stateDir = mkdtempSync(join(root, "state-"));
    const agents = new CageAgents({ snapshot: async () => { throw new HerdrError("connect_failed", "cannot reach herdr"); }, installed: () => true } as unknown as CageDeps);
    agents.start(stateDir);
    const logged = spyOn(console, "error");
    await agents.tick();
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
    await agents.stop();
  });
});

const statSizeOf = (path: string): number => statSync(path).size;
