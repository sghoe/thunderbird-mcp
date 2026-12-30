"use strict";

// Smaller findings of the bugs and security audit. The helpers are the real
// ones from api.js; test/native/audit-quick-wins.native.cjs covers what needs a
// real Thunderbird.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const bridge = require("./helpers/bridge.cjs");

const source = fs.readFileSync(path.resolve(__dirname, "../extension/mcp_server/api.js"), "utf8").replace(/\r\n/g, "\n");

function between(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `Missing in api.js: ${startMarker} … ${endMarker}`);
  return source.slice(start, end);
}

function load(snippets, globals = {}) {
  const sandbox = vm.createContext({ console: { warn() {}, error() {} }, ...globals });
  vm.runInContext(snippets.join("\n"), sandbox);
  return sandbox;
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const REPLY = () => between("// BEGIN REPLY RECIPIENTS", "// END REPLY RECIPIENTS");

describe("address headers (B11)", () => {
  const api = load([REPLY()]);

  it("splits at commas outside quoted names, also with escaped quotes", () => {
    assert.deepEqual(plain(api.splitAddressHeader('"A \\"B, C\\" D" <x@a.test>, y@a.test')),
      ['"A \\"B, C\\" D" <x@a.test>', " y@a.test"]);
    assert.deepEqual(plain(api.splitAddressHeader('"Muster, Max" <m@a.test>')), ['"Muster, Max" <m@a.test>']);
    assert.deepEqual(plain(api.splitAddressHeader("")), []);
  });

  it("takes the address, not an address the name shows", () => {
    assert.equal(api.extractAddressEmail('"boss <boss@a.test>" <Other@b.test>'), "other@b.test");
    assert.equal(api.extractAddressEmail(" Plain@a.test "), "plain@a.test");
  });
});

describe("headers from the identity in direct mail (B12, B25)", () => {
  function apply(identity, fields = {}) {
    const api = load([between("function applyIdentityHeaders(", "\n            }\n") + "\n}"], {
      MailServices: { headerParser: { makeMimeAddress: (name, email) => `[${name}|${email}]` } },
      getIdentityAutoRecipientHeader: (from, kind) => from[kind] || "",
      mergeAddressHeaders: (...parts) => parts.filter(Boolean).join(", "),
    });
    api.applyIdentityHeaders(fields, identity);
    return fields;
  }

  it("sets sender, organization, Reply-To and the automatic Cc and Bcc", () => {
    assert.deepEqual(apply({
      email: "me@a.test", fullName: 'Max "M" Muster', organization: "Org", replyTo: "team@a.test", cc: "archive@a.test", bcc: "me@a.test",
    }, { cc: "bob@a.test" }), {
      from: '[Max "M" Muster|me@a.test]', organization: "Org", replyTo: "team@a.test",
      cc: "bob@a.test, archive@a.test", bcc: "me@a.test",
    });
  });

  it("leaves everything else alone", () => {
    assert.deepEqual(apply({ email: "me@a.test" }, { cc: "bob@a.test" }), { from: "[|me@a.test]", cc: "bob@a.test" });
  });
});

describe("HTML bodies of the caller (B10)", () => {
  const { joinHtmlLines } = load([between("function joinHtmlLines(", "function formatBodyHtml(")]);

  it("keeps words apart at line breaks", () => {
    assert.equal(joinHtmlLines("<p>one\ntwo</p>\r\n<a\nhref='x'>three</a>"), "<p>one two</p> <a href='x'>three</a>");
  });

  it("keeps the lines of <pre>, also when it is never closed", () => {
    assert.equal(joinHtmlLines("a\n<PRE class='c'\n>1\n<b\nid=x>2</b>\r\n3</PRE>\nb"),
      "a <PRE class='c' >1&#10;<b id=x>2</b>&#10;3</PRE> b");
    assert.equal(joinHtmlLines("<pre>1\n2"), "<pre>1&#10;2");
    assert.equal(joinHtmlLines("<preview>1\n2</preview>"), "<preview>1 2</preview>");
  });

  it("stays linear for hostile markup", () => {
    const started = process.hrtime.bigint();
    joinHtmlLines("<pre ".repeat(200000));
    joinHtmlLines(`<pre>${"<".repeat(1000000)}`);
    assert.ok(process.hrtime.bigint() - started < 2_000_000_000n);
  });
});

describe("Cc header (B23)", () => {
  it("is decoded, and stays as it is if that fails", () => {
    const helper = between("function decodedCcList(", "\n            }\n") + "\n}";
    const cc = "=?UTF-8?Q?J=C3=B6rg?= <j@a.test>";
    const decoded = load([helper], { MailServices: { mimeConverter: { decodeMimeHeader: () => "Jörg <j@a.test>" } } });
    assert.equal(decoded.decodedCcList({ ccList: cc }), "Jörg <j@a.test>");
    assert.equal(decoded.decodedCcList({ ccList: "Bob <b@a.test>" }), "Bob <b@a.test>");
    assert.equal(decoded.decodedCcList({}), "");
    assert.equal(load([helper], { MailServices: {} }).decodedCcList({ ccList: cc }), cc);
  });
});

describe("task descriptions (B31)", () => {
  const { descriptionToHTML } = load([between("function descriptionToHTML(", "async function createTask(")]);
  const html = (inner) => `<html><body><div>${inner}</div></body></html>`;

  it("escapes links once and ends them before a bracket", () => {
    assert.equal(descriptionToHTML("see <https://a.test/?x=1&y=2> & more"),
      html('see &lt;<a href="https://a.test/?x=1&amp;y=2">https://a.test/?x=1&amp;y=2</a>&gt; &amp; more'));
  });

  it("reads the entities of a supplied link before escaping them", () => {
    assert.equal(descriptionToHTML('<a href="https://a.test/?x=1&amp;y=2">A &amp; B</a>'),
      html('<a href="https://a.test/?x=1&amp;y=2">A &amp; B</a>'));
  });

  it("keeps unsafe links and markup as text", () => {
    assert.equal(descriptionToHTML('<a href="java&amp;script:x">&lt;img src=x&gt;</a>'), html("&lt;img src=x&gt;"));
    assert.equal(descriptionToHTML('<a href="javascript:x">A</a>'), html("A"));
  });
});

describe("invisible characters (S7)", () => {
  const { stripInvisibleCharacters } = load([between("function stripInvisibleCharacters(", "\n}\n") + "\n}"]);

  it("removes characters that can carry hidden text", () => {
    for (const char of ["\u00AD", "\u180E", "\u200E", "\u200F", "\u2061", "\u2064", "\uFE00", "\uFE0D", "\uFE0E", "\uFE0F", "\u{E0100}", "\u{E01EF}"]) {
      assert.equal(stripInvisibleCharacters(`a${char}b`), "ab", char.codePointAt(0).toString(16));
    }
    assert.equal(stripInvisibleCharacters("😀\uFE0F\uFE0F\uFE0E"), "😀\uFE0F", "one selector per emoji");
  });

  it("keeps those that change what is shown", () => {
    for (const text of ["❤\uFE0F", "1\uFE0F\u20E3", "👩\u200D💻", "葛\u{E0100}", "ا\u200Cب", "Grüße"]) {
      assert.equal(stripInvisibleCharacters(text), text);
    }
  });
});

describe("attachment paths (S4)", () => {
  const isSensitiveFilePath = load([
    source.match(/const SENSITIVE_ATTACHMENT_PATTERNS = \[[\s\S]*?\n\];/)[0],
    source.match(/function getAttachmentExportPathInfo[\s\S]*?function isSensitiveFilePath[\s\S]*?\n}/)[0],
  ]).isSensitiveFilePath;

  it("refuses key files and mail stores in both runtimes", () => {
    for (const file of [
      "/data/putty.ppk", "/data/apns.p8", "/data/store.pkcs12", "/data/release.jks", "/data/a.keystore", "/data/old.kdb",
      "/data/office.ovpn", "/data/terraform.tfstate", "/data/terraform.tfstate.backup",
      "D:\\Mailprofil\\ab12cd34.default-release\\calendar-data\\local.sqlite", "D:\\Profil\\ImapMail\\mail.test\\INBOX",
      "/data/p/Mail/Local Folders/Sent", "/data/p/Mail/pop.a.test/Inbox", "/data/p/Mail/pop.a.test/Inbox.sbd/Work",
      "/data/p/Mail/pop.a.test/Inbox/cur/1.eml", "/data/INBOX.msf", "/data/abook.sqlite", "/data/abook-2.sqlite", "/data/history.mab",
      "/data/global-messages-db.sqlite",
    ]) {
      assert.equal(isSensitiveFilePath(file), true, file);
      assert.equal(bridge.isSensitiveFilePath(file), true, file);
    }
  });

  it("allows ordinary files with similar names", () => {
    for (const file of [
      "/data/Mail/2026/sent/invoice.pdf", "/data/Mail/2026/Inbox report.pdf", "/data/keystore.pdf", "/data/history.pdf",
      "/data/my.default/report.pdf", "/data/terraform.tf", "/data/notes.sqlite", "/data/mail/report.pdf",
    ]) {
      assert.equal(isSensitiveFilePath(file), false, file);
      assert.equal(bridge.isSensitiveFilePath(file), false, file);
    }
  });
});

describe("emptying Junk (B21)", () => {
  const make = (name, { fails = false, subFolders = [] } = {}) => ({
    URI: `mailbox://a/${name}`, hasSubFolders: subFolders.length > 0, subFolders, deleted: 0,
    msgDatabase: { enumerateMessages: () => [{ messageKey: 1 }] },
    deleteMessages() { if (fails) throw new Error("locked"); this.deleted++; },
  });
  function emptyJunk(junk) {
    const account = { key: "account1", incomingServer: { rootFolder: {} } };
    return plain(load([
      between("function deleteAllMessagesRecursive(", "function emptyTrash("), between("function emptyJunk(", "function moveFolder("),
    ], {
      MailServices: { accounts: { getAccount: () => account } }, isAccountAllowed: () => true, findSpecialFolder: () => junk,
    }).emptyJunk("account1"));
  }

  it("reports folders that could not be emptied and goes on with the others", () => {
    const good = make("Good");
    const result = emptyJunk(make("Junk", { subFolders: [make("Bad", { fails: true }), good] }));
    assert.equal(result.error, "Some folders could not be emptied");
    assert.equal(result.success, undefined);
    assert.deepEqual(result.failed, ["mailbox://a/Bad"]);
    assert.equal(result.results[0].deleted, 2);
    assert.equal(good.deleted, 1);
  });

  it("reports success when everything was deleted", () => {
    assert.equal(emptyJunk(make("Junk")).success, true);
  });
});
