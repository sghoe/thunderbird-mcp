"use strict";

// Loading a message has a time limit, since calls of other clients wait
// meanwhile (audit B7).

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Core } = require("./helpers/core-modules.cjs");

const source = fs.readFileSync(path.resolve(__dirname, "../extension/mcp_server/api.js"), "utf8");
function snippet(name) {
  const start = source.indexOf(`// BEGIN ${name}`);
  const end = source.indexOf(`// END ${name}`, start);
  assert.ok(start >= 0 && end > start, `Missing production marker: ${name}`);
  return source.slice(start, end);
}

function load({ stalls = [], throws = false } = {}) {
  const calls = { loads: [], limits: [], cleared: 0 };
  const sandbox = {
    Core, console,
    ChromeUtils: { importESModule: () => ({
      MsgHdrToMimeMessage(hdr, _listener, callback) {
        calls.loads.push(hdr.messageId);
        if (throws) throw new Error("no message service");
        // A tree that could not be built; enough to end getMessage early.
        if (!stalls.includes(hdr.messageId)) callback(hdr, null);
      },
      setTimeout(callback, ms) { calls.limits.push(ms); return setTimeout(callback, 5); },
      clearTimeout(timer) { calls.cleared++; clearTimeout(timer); },
    }) },
    findMessage: (messageId) => ({ msgHdr: { messageId } }),
    getConfiguredGetMessagesLimit: () => 10,
    isPrivacyOptInEnabled: () => false,
    PREF_ALLOW_ENCRYPTED_MESSAGES: "encrypted",
  };
  vm.createContext(sandbox);
  vm.runInContext(`${snippet("MIME MESSAGE LOADING")}\n${snippet("MESSAGE READ TOOLS")}`, sandbox);
  return { api: sandbox, calls };
}

describe("message loading limit", () => {
  it("gives up on a message that never loads, before the bridge does", async () => {
    const { api, calls } = load({ stalls: ["a"] });
    assert.match((await api.getMessage("a", "folder")).error, /did not finish loading the message in time/);
    assert.ok(calls.limits[0] < 30000);
    assert.equal(calls.cleared, 1);
  });

  it("clears the timer after an answer and after an error", async () => {
    for (const options of [{}, { throws: true }]) {
      const { api, calls } = load(options);
      assert.ok((await api.getMessage("a", "folder")).error);
      assert.equal(calls.cleared, 1);
    }
  });

  it("does not wait for the remaining messages of a call", async () => {
    const { api, calls } = load({ stalls: ["b"] });
    const result = await api.getMessages(["a", "b", "c", "d"].map((messageId) => ({ messageId, folderPath: "folder" })));
    assert.deepEqual(calls.loads, ["a", "b"]);
    assert.equal(result.failed, 4);
    assert.match(result.messages[1].error, /in time/);
    for (const entry of result.messages.slice(2)) assert.match(entry.error, /^Not read: /);
  });
});
