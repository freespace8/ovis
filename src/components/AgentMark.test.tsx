import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fallbackHue } from "../lib/agentMark.ts";
import { AgentMark, hasBrandColors } from "./AgentMark.tsx";

describe("agent marks", () => {
  it("tells the marks with brand colors from those riding currentColor, for Mono to grey only the former", () => {
    expect(["claude", "omp", "opencode", "gjc", "omo", "amp", "gemini", "letta"].every(hasBrandColors)).toBe(true);
    expect(["codex", "cursor", "cline", "pi", "unknown-agent"].some(hasBrandColors)).toBe(false);
    expect(renderToStaticMarkup(createElement(AgentMark, { agent: "claude" }))).toContain('class="agent-mark claude is-brand"');
    expect(renderToStaticMarkup(createElement(AgentMark, { agent: "codex" }))).toContain('class="agent-mark codex"');
    expect(renderToStaticMarkup(createElement(AgentMark, { agent: "zed" }))).toContain('class="agent-mark zed"');
  });

  it("draws the Claude mark of a Claude Cage pane in blue, and any other Claude mark in its orange as before", () => {
    const plain = renderToStaticMarkup(createElement(AgentMark, { agent: "claude" }));
    expect(renderToStaticMarkup(createElement(AgentMark, { agent: "claude", cage: false }))).toBe(plain);
    expect(plain).toContain('fill="#D77655"');
    expect(plain).not.toContain("is-cage");
    expect(plain).toContain('aria-label="claude"');
    const caged = renderToStaticMarkup(createElement(AgentMark, { agent: "claude", cage: true }));
    expect(caged).toContain('class="agent-mark claude is-brand is-cage"');
    expect(caged).toContain('class="agent-mark-tile" fill="#2563EB"');
    expect(caged).not.toContain("#D77655");
    expect(caged).toContain('fill="#FCF2EE"');
    expect(caged).toContain('aria-label="Claude Cage"');
    expect(renderToStaticMarkup(createElement(AgentMark, { agent: "codex", cage: true }))).toBe(renderToStaticMarkup(createElement(AgentMark, { agent: "codex" })));
  });

  it("keeps a Claude Cage mark blue under Mono, where the tile is hidden and the glyph takes the text color", () => {
    const css = readFileSync(join(import.meta.dir, "AgentMark.css"), "utf8");
    expect(css).toContain('[data-marks="mono"] .agent-mark.is-cage .agent-mark-glyph {\n  fill: var(--cage-blue);');
    expect(readFileSync(join(import.meta.dir, "..", "styles.css"), "utf8")).toContain("--cage-blue: #2563eb;");
  });

  it("colors a kind without a mark the same however its name is encoded, as its initial is", () => {
    expect(fallbackHue("caf\u00e9")).toBe(fallbackHue("cafe\u0301"));
    expect(fallbackHue(" Zed ")).toBe(fallbackHue("zed"));
  });
});
