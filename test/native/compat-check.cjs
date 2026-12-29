"use strict";

// Compatibility check for CI (scripts/ci-tb-compat.sh), also usable locally:
//   THUNDERBIRD_BIN=... node test/native/compat-check.cjs
// Installs dist/thunderbird-mcp.xpi in a fresh, isolated profile and asks the
// add-on's MCP server for its tools over HTTP. That the add-on is active is
// not enough: its server may still have failed to start.
//
// Unlike the harness it needs no Marionette, so a change there cannot look
// like a broken extension.
//
// Environment: TB_CHANNEL, TB_VERSION, TB_COMPAT_RESULT (JSON result file),
// GITHUB_STEP_SUMMARY, EXIT_ON_FAILURE=false (record a failure, exit 0).
// --infra-failure <message> only records that the environment failed.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const h = require("./harness.cjs");

const XPI = path.join(h.REPO_ROOT, "dist", "thunderbird-mcp.xpi");
const TIMEOUT_MS = 90000;

class CheckError extends Error {
  constructor(kind, message, addon = {}) {
    super(message);
    this.kind = kind;
    this.addon = addon;
  }
}

function report(result) {
  const { TB_COMPAT_RESULT, GITHUB_STEP_SUMMARY, EXIT_ON_FAILURE } = process.env;
  if (TB_COMPAT_RESULT) fs.writeFileSync(TB_COMPAT_RESULT, `${JSON.stringify(result, null, 2)}\n`);
  if (GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(GITHUB_STEP_SUMMARY, [
      `### Thunderbird compatibility (${result.channel})`, "",
      `- Status: ${result.status}`,
      `- Thunderbird: ${result.thunderbirdVersion}`,
      `- appDisabled: ${result.appDisabled}`,
      `- active: ${result.active}`,
      `- Message: ${result.message}`, "",
    ].join("\n"));
  }
  const failed = result.status !== "success";
  console.log(`${failed && process.env.GITHUB_ACTIONS ? "::error::" : ""}${result.status}: ${result.message}`);
  process.exitCode = failed && EXIT_ON_FAILURE !== "false" ? 1 : 0;
}

function addonState(profileDir) {
  let addons;
  try {
    ({ addons } = JSON.parse(fs.readFileSync(path.join(profileDir, "extensions.json"), "utf8")));
  } catch {
    return null; // not written yet
  }
  const addon = addons?.find(({ id }) => id === h.addonId());
  return addon ? { active: addon.active, appDisabled: addon.appDisabled } : {};
}

async function listTools(connection, token) {
  const res = await fetch(`http://127.0.0.1:${connection.port}/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, Connection: "close" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text).result.tools.map(({ name }) => name);
}

async function check(root) {
  const bin = h.thunderbirdBinary();
  if (!bin) throw new CheckError("infra", "THUNDERBIRD_BIN is not set or does not exist");
  const policy = pathToFileURL(path.join(h.EXTENSION_DIR, "mcp_server", "core", "policy.sys.mjs")).href;
  const expected = (await import(policy)).knownTools().sort();

  const tmpDir = path.join(root, "tmp");
  fs.mkdirSync(tmpDir);
  const { pref, tokens } = await h.pairClients([{ name: "compat" }]);
  const profileDir = h.buildProfile({
    root, smtpPort: 1, xpi: XPI,
    extraPrefs: { "extensions.experiments.enabled": true, [`${h.prefNamespace()}clients`]: pref },
  });

  const log = [];
  const child = spawn(bin, ["-profile", profileDir, "-no-remote", "--headless"], {
    env: { ...process.env, TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir, MOZ_CRASHREPORTER_DISABLE: "1" },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => log.push(String(data)));
  let exit = null;
  child.on("error", (e) => { exit = e.message; });
  child.on("exit", (code) => { exit ??= `exit code ${code}`; });

  try {
    let lastError = "connection.json was not written";
    for (const deadline = Date.now() + TIMEOUT_MS; Date.now() < deadline && exit === null; await h.sleep(500)) {
      try {
        const connection = h.readConnection(tmpDir);
        if (!connection) continue;
        const names = (await listTools(connection, tokens.compat)).sort();
        if (names.join() !== expected.join()) lastError = `unexpected tool list (${names.length} of ${expected.length} tools)`;
        else return { message: `MCP server answered with ${names.length} tools`, addon: addonState(profileDir) || {} };
      } catch (e) {
        lastError = e.message;
      }
    }
    const addon = addonState(profileDir);
    console.log(`Thunderbird log:\n${log.join("").slice(-8000)}`);
    if (!addon) throw new CheckError("infra", `extensions.json was never created; Thunderbird may not have started (${exit ?? "still running"})`);
    throw new CheckError("load", addon.active && !addon.appDisabled
      ? `Extension is active, but its MCP server did not answer: ${lastError}`
      : `Extension did not load (appDisabled=${addon.appDisabled}, active=${addon.active})`, addon);
  } finally {
    if (exit === null) {
      child.kill();
      await h.waitFor(() => exit !== null, { timeoutMs: 20000, label: "Thunderbird exit" }).catch(() => {});
    }
  }
}

(async () => {
  const infraFailure = process.argv[2] === "--infra-failure" ? process.argv[3] || "unknown" : null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tbmcp-compat-"));
  let outcome;
  try {
    if (infraFailure) throw new CheckError("infra", infraFailure);
    outcome = { status: "success", failureKind: null, ...await check(root) };
  } catch (e) {
    const kind = e.kind || "infra";
    outcome = { status: `${kind}_failure`, failureKind: kind, message: e.message, addon: e.addon || {} };
  } finally {
    // Windows can hold profile files briefly after the process ended.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch { /* temporary directory */ }
  }
  const { status, failureKind, message, addon } = outcome;
  report({
    channel: process.env.TB_CHANNEL || "local", status, failureKind, message,
    thunderbirdVersion: process.env.TB_VERSION || null,
    active: addon.active ?? null, appDisabled: addon.appDisabled ?? null,
  });
})();
