"use strict";

// The export directory lives next to, not inside, the runtime directory, so
// it needs its own fail-closed checks against pre-created directories and
// symlinks on a shared POSIX /tmp.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.resolve(__dirname, "../extension/mcp_server/api.js"), "utf8");
const START = "// BEGIN ATTACHMENT EXPORT DIRECTORY";
const END = "// END ATTACHMENT EXPORT DIRECTORY";
const snippet = source.slice(source.indexOf(START), source.indexOf(END));

function load({ os = "Linux", entries = {} } = {}) {
  const created = [];
  const removed = [];
  function file(p) {
    return {
      path: p,
      append(name) { this.path += `/${name}`; },
      clone() { return file(this.path); },
      create() {
        const entry = entries[this.path];
        if (entry) throw new Error("NS_ERROR_FILE_ALREADY_EXISTS");
        entries[this.path] = { mode: 0o700 };
        created.push(this.path);
      },
      exists() { return !!entries[this.path]; },
      isDirectory() { return !!entries[this.path]; },
      isSymlink() { return !!entries[this.path]?.symlink; },
      get directoryEntries() {
        const children = Object.keys(entries).filter((p) => p.startsWith(`${this.path}/`) && !p.slice(this.path.length + 1).includes("/"));
        return { hasMoreElements: () => children.length > 0, getNext: () => ({ QueryInterface: () => file(children.shift()) }) };
      },
      remove(recursive) {
        if (entries[this.path].locked) throw new Error("NS_ERROR_FILE_IS_LOCKED");
        const inside = Object.keys(entries).filter((p) => p.startsWith(`${this.path}/`));
        if (inside.length && !recursive) throw new Error("NS_ERROR_FILE_DIR_NOT_EMPTY");
        for (const p of [this.path, ...inside]) delete entries[p];
        removed.push([this.path, recursive]);
      },
      get permissions() { return entries[this.path].mode; },
      set permissions(mode) {
        if (entries[this.path].foreign) throw new Error("NS_ERROR_FILE_ACCESS_DENIED");
        entries[this.path].mode = mode;
      },
    };
  }
  const sandbox = {
    Services: { appinfo: { OS: os }, dirsvc: { get: () => file("/tmp") } },
    Ci: { nsIFile: { DIRECTORY_TYPE: 1 } },
    console: { warn() {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${snippet}\nObject.assign(this, { ensureAttachmentDir, getAttachmentExportInfo, deleteAttachmentExports });`, sandbox);
  return { ensureAttachmentDir: sandbox.ensureAttachmentDir, sandbox, entries, created, removed };
}

const ROOT = "/tmp/thunderbird-mcp-hardened-exports";

describe("attachment export directory", () => {
  it("creates a private root and message directory", () => {
    const { ensureAttachmentDir, created } = load();
    assert.equal(ensureAttachmentDir("message_1").path, `${ROOT}/message_1`);
    assert.deepEqual(created, [ROOT, `${ROOT}/message_1`]);
  });

  it("refuses a root pre-created by another user with open permissions", () => {
    const { ensureAttachmentDir } = load({ entries: { [ROOT]: { mode: 0o777, foreign: true } } });
    assert.throws(() => ensureAttachmentDir("message_1"), /group\/world permissions/);
  });

  it("tightens an own root that has open permissions", () => {
    const { ensureAttachmentDir, entries } = load({ entries: { [ROOT]: { mode: 0o755 } } });
    ensureAttachmentDir("message_1");
    assert.equal(entries[ROOT].mode, 0o700);
  });

  for (const target of [ROOT, `${ROOT}/message_1`]) {
    it(`refuses a symlink at ${target}`, () => {
      const entries = { [ROOT]: { mode: 0o700 } };
      entries[target] = { mode: 0o700, symlink: true };
      const { ensureAttachmentDir } = load({ entries });
      assert.throws(() => ensureAttachmentDir("message_1"), /symlink/);
    });
  }

  it("does not apply POSIX modes on Windows but still refuses symlinks", () => {
    const { ensureAttachmentDir } = load({ os: "WINNT", entries: { [ROOT]: { mode: 0o777, foreign: true } } });
    assert.equal(ensureAttachmentDir("message_1").path, `${ROOT}/message_1`);
    const symlinked = load({ os: "WINNT", entries: { [ROOT]: { mode: 0o700, symlink: true } } });
    assert.throws(() => symlinked.ensureAttachmentDir("message_1"), /symlink/);
  });
});

describe("deleting attachment exports", () => {
  const dir = { mode: 0o700 };
  const exportsOf = (extra = {}) => ({ [ROOT]: { ...dir }, [`${ROOT}/a`]: { ...dir }, [`${ROOT}/a/report.pdf`]: { ...dir }, [`${ROOT}/b`]: { ...dir }, ...extra });

  it("counts and deletes the export folders and nothing else", () => {
    const { sandbox, entries } = load({ entries: exportsOf({ "/tmp/other": { ...dir } }) });
    assert.deepEqual({ ...sandbox.getAttachmentExportInfo() }, { path: ROOT, count: 2 });
    assert.deepEqual({ ...sandbox.deleteAttachmentExports() }, { deleted: 2, failed: 0 });
    assert.deepEqual(Object.keys(entries), ["/tmp/other"]);
    assert.deepEqual({ ...sandbox.getAttachmentExportInfo() }, { path: ROOT, count: 0 });
    assert.deepEqual({ ...sandbox.deleteAttachmentExports() }, { deleted: 0, failed: 0 });
  });

  it("removes a link itself without following it", () => {
    const { sandbox, removed } = load({ entries: { [ROOT]: { ...dir }, [`${ROOT}/link`]: { ...dir, symlink: true } } });
    sandbox.deleteAttachmentExports();
    assert.deepEqual(removed[0], [`${ROOT}/link`, false]);
  });

  it("refuses an export root that is a symlink", () => {
    const { sandbox, removed } = load({ entries: exportsOf({ [ROOT]: { ...dir, symlink: true } }) });
    assert.throws(() => sandbox.getAttachmentExportInfo(), /not a plain directory/);
    assert.throws(() => sandbox.deleteAttachmentExports(), /not a plain directory/);
    assert.deepEqual(removed, []);
  });

  it("reports entries that could not be deleted and keeps the root", () => {
    const { sandbox, entries } = load({ entries: exportsOf({ [`${ROOT}/b`]: { ...dir, locked: true } }) });
    assert.deepEqual({ ...sandbox.deleteAttachmentExports() }, { deleted: 1, failed: 1 });
    assert.deepEqual(Object.keys(entries).sort(), [ROOT, `${ROOT}/b`]);
  });
});
