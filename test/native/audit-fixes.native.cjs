"use strict";

// Native regressions for the bugs and security audit: malformed requests
// (S1), encryption downgrade (S2), special folders and Trash (S3), null
// arguments (B1), waiting calls (B2), replaced drafts (B3), direct reply
// recipients (B4), filter runs (B5) and status conditions (B6). Run: THUNDERBIRD_BIN=... node --test test/native/audit-fixes.native.cjs

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const net = require("node:net");
const h = require("./harness.cjs");
const f = require("./fixtures.cjs");

const ALICE = "mailbox://alice@127.0.0.1";
const LOCAL = "mailbox://nobody@Local%20Folders";
const subjectIs = (value) => [{ attrib: "subject", op: "is", value }];

describe("audit fixes (native)", { skip: !h.thunderbirdBinary() && "THUNDERBIRD_BIN not set" }, () => {
  let tb;
  const setPrefs = (prefs) => tb.marionette.run(`
    for (const [name, value] of Object.entries(args.prefs)) {
      if (value === null) Services.prefs.clearUserPref(name);
      else if (typeof value === "boolean") Services.prefs.setBoolPref(name, value);
      else Services.prefs.setIntPref(name, value);
    }
    return true;
  `, { prefs });
  const count = async (uri) => (await tb.call("searchMessages", { query: "", folderPath: uri, maxResults: 200 })).result.length;
  // Sends raw bytes and returns the first line of the answer.
  const raw = (request) => new Promise((resolve, reject) => {
    const socket = net.connect(tb.connection.port, "127.0.0.1", () => socket.write(request));
    let data = "";
    socket.setTimeout(10000, () => { socket.destroy(); resolve(data || "timeout"); });
    socket.on("data", (d) => { data += d; });
    socket.on("close", () => resolve(data.split("\r\n")[0]));
    socket.on("error", reject);
  });

  const headersOf = (uri) => tb.marionette.run(`
    const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
    const folder = MailServices.folderLookup.getFolderForURL(args.uri);
    return [...folder.msgDatabase.enumerateMessages()].map(m => ({
      key: m.messageKey, id: m.messageId, subject: m.mime2DecodedSubject, to: m.mime2DecodedRecipients, cc: m.ccList,
    }));
  `, { uri });
  // The addresses of a header value, whatever the names and quoting.
  const addresses = (value) => ((value || "").match(/[^\s<>,;:"]+@[^\s<>,;:"]+/g) || []).map((a) => a.toLowerCase());
  const REPLIES = [
    ["plain", ["Cc: Dan <dan@a.test>"]],
    ["reply-to", ["Cc: Dan <dan@a.test>", "Reply-To: Kunde <kunde@a.test>"]],
    ["several-encoded", ["Reply-To: \"Muster, Max\" <max@a.test>,\r\n =?UTF-8?Q?J=C3=B6rg?= <joerg@a.test>"]],
    ["in-cc", ["Cc: Kunde <kunde@a.test>", "Reply-To: Kunde <KUNDE@a.test>"]],
    ["list", ["Reply-To: L <liste@a.test>", "List-Post: <mailto:liste@a.test>"]],
    ["empty", ["Reply-To: "]],
    ["group", ["Reply-To: Team: t1@a.test, t2@a.test;"]],
    ["mail-reply-to", ["Reply-To: r@a.test", "Mail-Reply-To: single@a.test"]],
    ["mail-followup-to", ["Cc: Dan <dan@a.test>", "Reply-To: r@a.test", `Mail-Followup-To: L <liste@a.test>, ${f.ALLOWED_EMAIL}, x@a.test`]],
  ];

  before(async () => {
    const mail = (id, subject) => f.simple({ id, from: "Carol <carol@sender.test>", to: f.ALLOWED_EMAIL, subject, text: subject });
    tb = await h.startThunderbird({
      mailboxes: { alice: {
        Inbox: mail("one@sender.test", "One") + mail("two@sender.test", "Two") + mail("keep@sender.test", "Keep"),
        Replies: REPLIES.map(([id, headers]) => f.simple({
          id: `${id}@case.test`, from: "Carol <carol@a.test>", to: `${f.ALLOWED_EMAIL}, Bob <bob@a.test>`, subject: id, text: "Hello",
        }).replace(/^Subject:/m, `${headers.join("\r\n")}\r\nSubject:`)).join(""),
      } },
      clients: [
        { name: "harness" },
        { name: "mover", capabilities: ["accounts.read", "mail.metadata", "mail.flag", "mail.move", "folders.write", "filters.read", "filters.manage", "filters.run", "filters.foreign"] },
      ],
    });
    await tb.waitForMessages(`${ALICE}/Inbox`, 3);
    await tb.waitForMessages(`${ALICE}/Replies`, REPLIES.length);
  });
  after(async () => { await tb?.stop(); });

  it("S1: malformed requests get an answer and never stop the server", async () => {
    const requests = [
      "POST / HTTP/1.1\r\nHost: localhost:99999\r\nContent-Length: 0\r\n\r\n",
      "POST / HTTP/1.1\r\nHost: localhost:4294967296\r\nContent-Length: 0\r\n\r\n",
      "CONNECT localhost:99999 HTTP/1.1\r\nHost: localhost\r\n\r\n",
      "CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n",
      "GET http://localhost:99999/ HTTP/1.1\r\nHost: localhost\r\n\r\n",
      "GET http://other.test/ HTTP/1.1\r\nHost: other.test\r\n\r\n",
    ];
    for (const request of requests) {
      assert.match(await raw(request), /^HTTP\/1\.\d [45]\d\d /, request.split("\r\n").slice(0, 2).join(" | "));
      const alive = await tb.rpc("tools/list", {});
      assert.equal(alive.status, 200, `server alive after ${request.split("\r\n")[0]}`);
    }
  });

  it("S2: refuses direct sending where the identity encrypts or signs", async () => {
    const mail = { to: "x@sink.test", subject: "secret", body: "b", from: f.ALLOWED_EMAIL };
    const sent = tb.smtp.messages.length;
    for (const [prefs, pattern] of [
      [{ "mail.identity.id1.encryptionpolicy": 2 }, /encrypts its messages/],
      [{ "mail.identity.id1.sign_mail": true }, /digitally signs its messages/],
    ]) {
      await setPrefs(prefs);
      try {
        const r = await tb.call("sendMail", { ...mail, skipReview: true });
        assert.match(r.result.error, pattern);
        assert.equal(r.result.operationState, "failed");
        const draft = await tb.call("saveDraft", mail);
        if (prefs["mail.identity.id1.encryptionpolicy"]) assert.match(draft.result.error, /Not saved: this identity encrypts/);
        else assert.equal(draft.result.success, true, draft.result.error);
      } finally {
        await setPrefs(Object.fromEntries(Object.keys(prefs).map((name) => [name, null])));
      }
    }
    assert.equal(tb.smtp.messages.length, sent);
    const ok = await tb.call("sendMail", { ...mail, skipReview: true });
    assert.equal(ok.result.success, true, ok.result.error);
    assert.equal(tb.smtp.messages.length, sent + 1);
  });

  it("S3: special folders cannot be renamed, moved or deleted", async () => {
    for (const name of ["Inbox", "Drafts", "Sent", "Templates", "Trash"]) {
      const folderPath = `${ALICE}/${name}`;
      for (const [tool, args] of [["renameFolder", { newName: "Hijacked" }], ["deleteFolder", {}], ["moveFolder", { newParentPath: `${ALICE}/Inbox` }]]) {
        const r = await tb.call(tool, { folderPath, ...args });
        assert.ok(r.result.error, `${tool} ${name}: ${JSON.stringify(r.result)}`);
      }
    }
    assert.match((await tb.call("renameFolder", { folderPath: `${ALICE}/Inbox`, newName: "Hijacked" })).result.error, /Special folders/);
    assert.equal(await count(`${ALICE}/Inbox`), 3);
  });

  it("S3: ordinary folders still work, only within their account, and Trash needs mail.delete", async () => {
    for (const name of ["Work", "Parent"]) {
      assert.equal((await tb.call("createFolder", { parentFolderPath: ALICE, name })).result.success, true);
    }
    const renamed = await tb.call("renameFolder", { folderPath: `${ALICE}/Work`, newName: "Project" });
    assert.equal(renamed.result.success, true, renamed.result.error);
    const across = await tb.call("moveFolder", { folderPath: `${ALICE}/Project`, newParentPath: LOCAL });
    assert.match(across.result.error, /within the same account/);
    const trashed = await tb.call("moveFolder", { folderPath: `${ALICE}/Project`, newParentPath: `${ALICE}/Trash` }, { client: "mover" });
    assert.match(trashed.result.error, /requires mail\.delete/);
    const moved = await tb.call("moveFolder", { folderPath: `${ALICE}/Project`, newParentPath: `${ALICE}/Parent` }, { client: "mover" });
    assert.equal(moved.result.success, true, moved.result.error);
    const message = await tb.call("updateMessage", { messageId: "one@sender.test", folderPath: `${ALICE}/Inbox`, moveTo: `${ALICE}/Trash` }, { client: "mover" });
    assert.match(message.result.error, /requires mail\.delete/);
    const rule = await tb.call("createFilter", {
      accountId: "account1", name: "To Trash", type: 16, conditions: subjectIs("One"), actions: [{ type: "moveToFolder", value: `${ALICE}/Trash` }],
    }, { client: "mover" });
    assert.match(rule.result.error, /require mail\.delete\./);
    assert.equal(await count(`${ALICE}/Inbox`), 3);
  });

  it("B1: null leaves event fields unchanged", async () => {
    const created = await tb.call("createEvent", { title: "Plan", location: "Room 1", description: "Agenda", startDate: "2030-05-01T10:00:00Z", endDate: "2030-05-01T11:00:00Z", calendarId: "testcal", skipReview: true });
    assert.equal(created.result.success, true, created.result.error);
    const find = async () => (await tb.call("listEvents", { calendarId: "testcal", startDate: "2030-05-01", endDate: "2030-05-02" })).result[0];
    const event = await find();
    const r = await tb.call("updateEvent", { eventId: event.id, calendarId: "testcal", title: "Plan B", startDate: null, endDate: null, location: null, description: null, status: null, categories: null, onlineMeeting: null, attendees: null, recurrenceId: null });
    assert.equal(r.result.success, true, r.result.error);
    assert.deepEqual(r.result.updated, ["title"]);
    const after = await find();
    assert.equal(after.title, "Plan B");
    for (const field of ["location", "description", "startDate", "endDate", "status"]) assert.deepEqual(after[field], event[field], field);
  });

  it("B2: a call waiting for another client gives up before the bridge does and never runs", async () => {
    const before = tb.smtp.messages.length;
    tb.smtp.mode = "hold-after-data";
    let long;
    try {
      long = tb.call("sendMail", { to: "x@sink.test", subject: "slow", body: "b", from: f.ALLOWED_EMAIL, skipReview: true });
      await h.waitFor(() => tb.smtp.messages.length > before, { timeoutMs: 15000, label: "message at the SMTP server" });
      const started = Date.now();
      const waiting = await tb.call("updateMessage", { messageId: "two@sender.test", folderPath: `${ALICE}/Inbox`, flagged: true }, { client: "mover" });
      const waited = Date.now() - started;
      assert.match(waiting.result.error, /another client's call; nothing was done/);
      assert.ok(waited > 15000 && waited < 28000, `waited ${waited} ms`);
    } finally {
      tb.smtp.mode = "accept";
      tb.smtp.release();
    }
    assert.equal((await long).result.success, true);
    await h.sleep(1000);
    const flagged = await tb.call("searchMessages", { query: "", folderPath: `${ALICE}/Inbox`, flaggedOnly: true });
    assert.deepEqual(flagged.result, []);
    // Once the other client is done, the same call works.
    const again = await tb.call("updateMessage", { messageId: "two@sender.test", folderPath: `${ALICE}/Inbox`, flagged: true }, { client: "mover" });
    assert.equal(again.result.success, true, again.result.error);
  });

  it("B3: replacing a draft leaves only the new one, also repeatedly", async () => {
    const drafts = `${ALICE}/Drafts`;
    const others = (await headersOf(drafts)).map((m) => m.key);
    const own = async () => (await headersOf(drafts)).filter((m) => !others.includes(m.key));
    const draft = { to: "x@sink.test", from: f.ALLOWED_EMAIL };
    assert.equal((await tb.call("saveDraft", { ...draft, subject: "Version 1", body: "one" })).result.success, true);
    const trash = await count(`${ALICE}/Trash`);
    const ids = new Set();
    for (const version of [2, 3, 4]) {
      const [old] = await own();
      ids.add(old.id);
      const r = await tb.call("saveDraft", { ...draft, subject: `Version ${version}`, body: `text ${version}`, replaceMessageId: old.id, replaceFolderPath: drafts });
      assert.equal(r.result.message, "Draft replaced", JSON.stringify(r.result));
      const left = await own();
      assert.deepEqual(left.map((m) => m.subject), [`Version ${version}`]);
      assert.ok(!ids.has(left[0].id), "the new draft has its own ID");
      const read = await tb.call("getMessage", { messageId: left[0].id, folderPath: drafts });
      assert.match(read.result.body, new RegExp(`text ${version}`));
    }
    assert.equal(await count(`${ALICE}/Trash`), trash);
  });

  it("B4: a direct reply goes to the recipients Thunderbird's own reply chooses", async () => {
    const drafts = `${ALICE}/Drafts`;
    for (const [id] of REPLIES) {
      for (const replyAll of [false, true]) {
        const label = `${id}, replyAll=${replyAll}`;
        const reply = { messageId: `${id}@case.test`, folderPath: `${ALICE}/Replies`, body: "Answer", replyAll };
        const known = (await headersOf(drafts)).map((m) => m.key);
        const native = await tb.call("replyToMessage", { ...reply, saveAsDraft: true });
        assert.equal(native.result.success, true, `${label}: ${native.result.error}`);
        const [draft] = (await headersOf(drafts)).filter((m) => !known.includes(m.key));
        const sent = tb.smtp.messages.length;
        const direct = await tb.call("replyToMessage", { ...reply, skipReview: true });
        assert.equal(direct.result.success, true, `${label}: ${direct.result.error}`);
        assert.equal(tb.smtp.messages.length, sent + 1, label);
        const envelope = tb.smtp.messages[sent].to.flatMap(addresses);
        assert.deepEqual(envelope.sort(), [...new Set([...addresses(draft.to), ...addresses(draft.cc)])].sort(), label);
      }
    }
  });

  it("B5: does not run later rules when the client may not run an earlier one", async () => {
    const rules = [
      { name: "Protect", conditions: subjectIs("Keep"), actions: [{ type: "forward", value: "x@sink.test" }, { type: "stopExecution" }] },
      { name: "Sort", conditions: subjectIs("Keep"), actions: [{ type: "moveToFolder", value: `${ALICE}/Parent` }] },
    ];
    await setPrefs({ [`${h.prefNamespace()}allowFilterSendActions`]: true });
    for (const rule of rules) {
      const created = await tb.call("createFilter", { accountId: "account1", type: 16, ...rule });
      assert.equal(created.result.success, true, created.result.error);
    }
    const applied = await tb.call("applyFilters", { accountId: "account1", folderPath: `${ALICE}/Inbox` }, { client: "mover" });
    assert.match(applied.result.error, /^No filter was run/);
    assert.deepEqual(applied.result.blocked, [{ name: "Protect", reason: "missing-capability" }]);
    await h.sleep(1500);
    assert.equal(await count(`${ALICE}/Inbox`), 3);
  });

  it("B6: every accepted status condition is the same after Thunderbird reads the rules again", async () => {
    for (const status of [1, 2, 4, 4096, 65536]) {
      const r = await tb.call("createFilter", { accountId: "account1", name: `Status ${status}`, type: 16, conditions: [{ attrib: "status", op: "is", value: String(status) }], actions: [{ type: "markFlagged" }] });
      assert.equal(r.result.success, true, r.result.error);
    }
    for (const status of [3, 5, 16]) {
      const r = await tb.call("createFilter", { accountId: "account1", name: "Bad", type: 16, conditions: [{ attrib: "status", op: "is", value: String(status) }], actions: [{ type: "markFlagged" }] });
      assert.match(r.result.error, /must be one of 1=read/);
    }
    const reread = await tb.marionette.run(`
      const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
      const server = MailServices.accounts.getAccount("account1").incomingServer;
      const file = server.getFilterList(null).defaultFile;
      const list = MailServices.filters.OpenFilterList(file, server.rootFolder, null);
      const found = {};
      for (let i = 0; i < list.filterCount; i++) {
        const rule = list.getFilterAt(i);
        if (rule.filterName.startsWith("Status ")) found[rule.filterName] = rule.searchTerms[0].value.status;
      }
      return found;
    `, {});
    assert.deepEqual(reread, Object.fromEntries([1, 2, 4, 4096, 65536].map((status) => [`Status ${status}`, status])));
  });
});
