import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { findChromeExecutable, readNamedDestinationPages } from "../dist/policy-primer.js";

const root = process.cwd();
const chrome = findChromeExecutable();

const paragraph = "Consumers deserve infrastructure that is permitted, built, and operated under predictable rules. ".repeat(14);
const body = [
  "## Why permitting certainty matters",
  `${paragraph}[^1]`,
  "### The cost of delay",
  `${paragraph}[^2][^1]`,
  "![A small chart.](chart.svg \"Delay costs by project, 2020–2025.\")",
  "## Recommendations",
  `${paragraph}[^3]`,
].join("\n\n");

test("create_policy_primer renders a paginated PDF with contents page numbers and endnotes", { skip: chrome ? false : "No Chrome or Chromium found" }, async () => {
  const workspace = mkdtempSync(resolve(tmpdir(), "ccc-primer-"));
  mkdirSync(resolve(workspace, "copy"));
  writeFileSync(resolve(workspace, "copy/body.md"), body);
  writeFileSync(resolve(workspace, "copy/chart.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="#E7ECF4"/><rect x="40" y="60" width="80" height="140" fill="#E95C1F"/></svg>');
  const client = new Client({ name: "ccc-primer-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    cwd: root,
    env: { ...process.env, CCC_BRAND_WORKSPACE_DIR: workspace, CCC_BRAND_OUTPUT_DIR: resolve(workspace, "out") },
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.some((tool) => tool.name === "create_policy_primer"), true);
    const result = await client.callTool({
      name: "create_policy_primer",
      arguments: {
        title: "Build It Here: Why Permitting Certainty Protects Consumers",
        subtitle: "A test primer",
        author: "Test Author",
        authorTitle: "Policy Analyst",
        date: "January 2027",
        keyFindings: ["Delays raise costs for **every** ratepayer.", "Predictable rules attract investment."],
        bodyPath: "copy/body.md",
        endnotes: [
          "First source, https://example.org/one",
          "Second source, https://example.org/two",
          "Third source, https://example.org/three",
        ],
        outputFileName: "test-primer.pdf",
        mode: "final",
      },
    }, undefined, { timeout: 180_000 });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.ok, true, JSON.stringify(payload.violations));
    assert.equal(payload.endnotes, 3);
    assert.deepEqual(payload.uncitedEndnotes, []);
    assert.equal(payload.figures[0].number, 1);
    assert.deepEqual(payload.contents.map((entry) => entry.number), ["", "1", "1.1", "2", ""]);
    for (const entry of payload.contents) assert.ok(entry.page >= 3, `${entry.id} has page ${entry.page}`);

    const pdf = readFileSync(payload.outputPath);
    const located = await readNamedDestinationPages(new Uint8Array(pdf));
    assert.equal(located.pageCount, payload.pageCount);
    assert.equal(located.pages["en-1"], payload.contents.at(-1).page);
  } finally {
    await client.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("create_policy_primer refuses files outside the CCC workspace", { skip: chrome ? false : "No Chrome or Chromium found" }, async () => {
  const workspace = mkdtempSync(resolve(tmpdir(), "ccc-primer-"));
  const client = new Client({ name: "ccc-primer-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    cwd: root,
    env: { ...process.env, CCC_BRAND_WORKSPACE_DIR: workspace, CCC_BRAND_OUTPUT_DIR: resolve(workspace, "out") },
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({
      name: "create_policy_primer",
      arguments: { title: "Escape", author: "Test", bodyPath: "../../etc/passwd", mode: "draft" },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /inside the configured CCC workspace/);
  } finally {
    await client.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
