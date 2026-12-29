"use strict";

// Recipients of a direct reply (audit B4). The expected values were recorded
// from Thunderbird 159's own reply; test/native/audit-fixes.native.cjs compares
// the two again in a real Thunderbird.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.resolve(__dirname, "../extension/mcp_server/api.js"), "utf8");
const start = source.indexOf("// BEGIN REPLY RECIPIENTS");
const end = source.indexOf("// END REPLY RECIPIENTS", start);
assert.ok(start >= 0 && end > start, "Missing production marker: REPLY RECIPIENTS");

const ME = "me@a.test";

function recipients(headers, replyAll, { overrideList = true, stored = "" } = {}) {
  const sandbox = {
    MailServices: {
      accounts: { findAccountForServer: () => ({ identities: [{ email: ME }] }) },
      // Simple addresses only; Thunderbird's parser is covered natively.
      headerParser: {
        parseEncodedHeader: (value) => value.split(",").map((part) => {
          const match = /^\s*(.*?)\s*<([^>]*)>\s*$/.exec(part);
          return match ? { name: match[1], email: match[2] } : { name: "", email: part.trim() };
        }),
        makeMimeHeader: (list) => list.map(({ name, email }) => (name ? `${name} <${email}>` : email)).join(", "),
      },
    },
    Services: { prefs: { getBoolPref: (name) => { assert.equal(name, "mail.override_list_reply_to"); return overrideList; } } },
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  const hdr = {
    author: "Carol <carol@a.test>", recipients: `${ME}, Bob <bob@a.test>`, ccList: "Dan <dan@a.test>",
    getStringProperty: (name) => (name === "replyTo" ? stored : ""),
  };
  const mime = headers && { headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])) };
  const { to, cc } = sandbox.getDirectReplyRecipients(hdr, mime, { server: {} }, replyAll);
  return { to, cc };
}

describe("direct reply recipients", () => {
  const ALL_CC = "Bob <bob@a.test>, Dan <dan@a.test>";
  const LIST = { "reply-to": "L <list@a.test>", "list-post": "<mailto:List@a.test>" };

  it("answers the author without other headers", () => {
    assert.deepEqual(recipients({}, false), { to: "Carol <carol@a.test>", cc: "" });
    assert.deepEqual(recipients({}, true), { to: "Carol <carol@a.test>", cc: ALL_CC });
  });

  it("answers Reply-To instead of the author", () => {
    const headers = { "reply-to": "Kunde <kunde@a.test>, x@a.test" };
    assert.deepEqual(recipients(headers, false), { to: "Kunde <kunde@a.test>, x@a.test", cc: "" });
    assert.deepEqual(recipients(headers, true), { to: "Kunde <kunde@a.test>, x@a.test", cc: ALL_CC });
  });

  it("uses the stored Reply-To when the message could not be parsed", () => {
    assert.equal(recipients(null, false, { stored: "kunde@a.test" }).to, "kunde@a.test");
  });

  it("keeps the author when Reply-To names nobody else", () => {
    for (const value of ["", "nobody", ME, "a b@a.test"]) {
      assert.equal(recipients({ "reply-to": value }, false).to, "Carol <carol@a.test>", value);
    }
  });

  it("does not answer a whole list by mistake", () => {
    assert.equal(recipients(LIST, false).to, "Carol <carol@a.test>");
    assert.equal(recipients(LIST, false, { overrideList: false }).to, "L <list@a.test>");
    assert.equal(recipients(LIST, true).to, "L <list@a.test>, Carol <carol@a.test>");
  });

  it("uses Mail-Reply-To for one and Mail-Followup-To for all", () => {
    const headers = { "reply-to": "r@a.test", "mail-reply-to": "single@a.test", "mail-followup-to": `list@a.test, ${ME}` };
    assert.deepEqual(recipients(headers, false), { to: "single@a.test", cc: "" });
    assert.deepEqual(recipients(headers, true), { to: "list@a.test", cc: "" });
  });
});
