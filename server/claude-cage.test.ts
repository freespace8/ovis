import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cageLauncher, cageTranscript, stopCageMirrors, type CageLauncher } from "./claude-cage.ts";
import { claudeProjectDir } from "./claude-store.ts";
import { ConversationNotStarted, ConversationUnavailable } from "./conversation-shared.ts";

const argv = (...words: string[]) => [{ pid: 7, argv: words }];

describe("cageLauncher", () => {
  it("takes Claude launches, by either name of the command", () => {
    expect(cageLauncher(argv("claude-cage", "claude", "--dangerously-skip-permissions", "--model", "sonnet"))?.pid).toBe(7);
    expect(cageLauncher(argv("cage", "claude"))?.pid).toBe(7);
    expect(cageLauncher(argv("/usr/bin/claude-cage", "sarah", "-p", "hi"))?.pid).toBe(7);
    expect(cageLauncher(argv("claude-cage", "account", "run", "2", "--", "claude"))?.pid).toBe(7);
  });

  it("leaves Cage's own commands and other programs alone", () => {
    for (const word of ["run", "shell", "status", "start", "stop", "login", "account", "--help", "version"]) {
      expect(cageLauncher(argv("claude-cage", word))).toBeNull();
    }
    expect(cageLauncher(argv("claude-cage"))).toBeNull();
    expect(cageLauncher(argv("claude-cage", "account", "list"))).toBeNull();
    expect(cageLauncher(argv("vim", "claude"))).toBeNull();
    expect(cageLauncher([{ pid: 7 }, { argv: ["cage", "claude"] }])).toBeNull();
  });
});

describe("cageTranscript", () => {
  // the VM's $HOME is the fixture's
  const fake = (fixtureHome: string) => `#!/bin/sh
HOME=${fixtureHome}
export HOME
case "$1" in
  agent) if [ -f "$HOME/stopped" ]; then echo '{"data":{"ready":false,"vm_running":false}}'; else echo '{"data":{"ready":true,"vm_running":true}}'; fi ;;
  run) shift; exec "$@" ;;
esac
`;
  const CWD = "/work/project";
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";
  let root: string;
  let home: string;
  let config: string;
  let command: string;
  let launcher: CageLauncher;
  let holder: Bun.Subprocess;
  let started: number;

  const record = (pid: number, sessionId: string, startedAt: number, cwd = CWD, kind = "interactive") =>
    writeFileSync(join(config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, startedAt, kind }));
  const transcript = (id: string) => join(config, "projects", claudeProjectDir(CWD), `${id}.jsonl`);
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const value = await read().catch((error: unknown) => error as T);
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`late: ${String(value)}`);
      await Bun.sleep(50);
    }
  };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ovis-cage-test-"));
    home = join(root, "home");
    config = join(home, ".local/share/cage/claude-accounts/acct/config");
    mkdirSync(join(config, "sessions"), { recursive: true });
    mkdirSync(join(config, "projects", claudeProjectDir(CWD)), { recursive: true });
    command = join(root, "claude-cage");
    writeFileSync(command, fake(home));
    chmodSync(command, 0o755);
    // the pane's `claude-cage` process: any live process with a start time
    holder = Bun.spawn(["sleep", "300"]);
    started = Date.now();
    launcher = { pid: holder.pid, argv: [command, "claude"] };
  });

  afterAll(() => {
    stopCageMirrors();
    holder.kill();
    rmSync(root, { recursive: true, force: true });
  });

  it("picks the live record of the pane's folder that started first after the launcher", async () => {
    record(process.pid, A, started + 1000);
    record(99999991, B, started + 1500); // no such process in the VM
    writeFileSync(join(config, "sessions", `${holder.pid}.json`), JSON.stringify({ pid: holder.pid, sessionId: "33333333-3333-4333-8333-333333333333", cwd: CWD, startedAt: started + 90_000, kind: "interactive" }));
    writeFileSync(join(config, "sessions", `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: "44444444-4444-4444-8444-444444444444", cwd: "/elsewhere", startedAt: started + 1100, kind: "interactive" }));
    writeFileSync(transcript(A), "{\"n\":1}\n");
    const found = await until(() => cageTranscript(launcher, [CWD, undefined]), (value) => !(value instanceof Error));
    expect(found.session).toBe(A);
    expect(readFileSync(found.path, "utf8")).toBe("{\"n\":1}\n");
  });

  it("streams what the VM transcript gains", async () => {
    appendFileSync(transcript(A), "{\"n\":2}\n");
    const path = (await cageTranscript(launcher, [CWD])).path;
    await until(async () => readFileSync(path, "utf8"), (text) => text === "{\"n\":1}\n{\"n\":2}\n");
  });

  it("follows the record to the new session after /clear, and reports a session with no file yet", async () => {
    rmSync(join(config, "sessions", `${holder.pid}.json`));
    rmSync(join(config, "sessions", `${process.ppid}.json`));
    record(process.pid, B, started + 1000);
    const waiting = await until(() => cageTranscript(launcher, [CWD]).then(() => new Error("none yet")), (value) => value instanceof ConversationNotStarted);
    expect((waiting as ConversationNotStarted).sessionId).toBe(B);
    writeFileSync(transcript(B), "{\"b\":1}\n");
    const found = await until(() => cageTranscript(launcher, [CWD]), (value) => !(value instanceof Error));
    expect(found.session).toBe(B);
    await until(async () => readFileSync(found.path, "utf8"), (text) => text === "{\"b\":1}\n");
  });

  it("starts nothing in a VM that is not running, and finds no session of another folder", async () => {
    stopCageMirrors();
    const other: CageLauncher = { pid: holder.pid, argv: [command, "claude"] };
    await until(() => cageTranscript(other, ["/not/the/folder"]), (value) => value instanceof ConversationUnavailable && value.message === "no_session_id");
    writeFileSync(join(home, "stopped"), "");
    const stopped = await until(() => cageTranscript(other, [CWD]), (value) => value instanceof ConversationUnavailable && value.message === "transcript_unreadable");
    expect(stopped).toBeInstanceOf(ConversationUnavailable);
    rmSync(join(home, "stopped"));
  });

  it("leaves no tail running once the mirrors are stopped", async () => {
    await until(() => cageTranscript(launcher, [CWD]), (value) => !(value instanceof Error));
    const alive = () => Bun.spawnSync(["pgrep", "-f", `tail -c .* -F ${transcript(B)}`]).exitCode === 0;
    expect(alive()).toBe(true);
    stopCageMirrors();
    await until(async () => alive(), (running) => !running);
  });
});
