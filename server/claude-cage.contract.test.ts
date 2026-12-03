import { afterAll, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAGE_AGENT, herdrSocketPath, paneGet, paneReleaseAgent, paneReportAgent, paneSendText, sessionSnapshot, workspaceClose, workspaceCreate } from "./herdr/client.ts";

const SOURCE = "ovis:claude-cage";
const socketPath = herdrSocketPath();
const home = mkdtempSync(join(tmpdir(), "ovis-cage-contract-"));
const workspaces: string[] = [];

afterAll(async () => {
  for (const workspace of workspaces) await workspaceClose(workspace, socketPath);
  rmSync(home, { recursive: true, force: true });
});

async function until<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`${label}: last ${JSON.stringify(value)}`);
    await Bun.sleep(100);
  }
}

it("labels a Cage pane as Claude even after a Claude process ended in that pane", async () => {
  // a program herdr takes for Claude by its name: the Claude run on this PC before Claude Cage started in the pane
  const claude = join(home, "claude");
  copyFileSync("/usr/bin/sleep", claude);
  const created = await workspaceCreate({ cwd: home, label: "ovis-test-claude-cage" }, socketPath);
  workspaces.push(created.workspace.workspace_id);
  const paneId = created.root_pane.pane_id;
  await paneSendText(paneId, `${claude} 3\n`, socketPath);
  await until(() => paneGet(paneId, socketPath), (pane) => pane.agent === "claude", "the Claude process was not detected");
  await until(() => paneGet(paneId, socketPath), (pane) => !pane.agent, "the Claude process did not end");

  // herdr drops a report named Claude now
  const session = randomUUID();
  await paneReportAgent({ pane_id: paneId, source: SOURCE, agent: "claude", state: "idle", seq: Date.now(), agent_session_id: session }, socketPath);
  expect((await paneGet(paneId, socketPath)).agent ?? null).toBeNull();

  await paneReportAgent({ pane_id: paneId, source: SOURCE, agent: CAGE_AGENT, state: "working", seq: Date.now() + 1, agent_session_id: session }, socketPath);
  const pane = await paneGet(paneId, socketPath);
  expect(pane).toMatchObject({ agent: "claude", agent_status: "working" });
  const row = (await sessionSnapshot(socketPath)).panes.find((entry) => entry.pane_id === paneId);
  expect(row).toMatchObject({ agent: "claude", agent_status: "working" });

  await paneReleaseAgent({ pane_id: paneId, source: SOURCE, agent: CAGE_AGENT, seq: Date.now() + 2 }, socketPath);
  expect((await paneGet(paneId, socketPath)).agent ?? null).toBeNull();
});
