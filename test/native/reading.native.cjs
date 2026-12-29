"use strict";

// Native checks of the reading tools against real folders and databases:
// Inbox scope and order of getRecentMessages, table output, body limits, tags,
// deleting tasks, attachment export and its deletion in the options page.
// Run: THUNDERBIRD_BIN=... node --test test/native/reading.native.cjs

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const h = require("./harness.cjs");
const f = require("./fixtures.cjs");

const ALICE = "mailbox://alice@127.0.0.1";
const INBOX = `${ALICE}/Inbox`;
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toUTCString();

describe("reading tools (native)", { skip: !h.thunderbirdBinary() && "THUNDERBIRD_BIN not set" }, () => {
  let tb;
  before(async () => {
    const mail = (id, days, text = id) => f.simple({ id: `${id}@x.test`, from: "Carol <carol@sender.test>", to: f.ALLOWED_EMAIL, subject: id, text, date: daysAgo(days) });
    tb = await h.startThunderbird({
      mailboxes: { alice: {
        Inbox: mail("older", 3) + mail("newest", 1, "0123456789") + mail("ancient", 90) + f.plainWithAttachment(),
        Sent: mail("sent", 1),
        Lists: mail("list", 1),
      } },
      extraPrefs: { "extensions.webextensions.remote": false },
    });
    await tb.waitForMessages(INBOX, 4);
    await tb.waitForMessages(`${ALICE}/Lists`, 1);
  });
  after(async () => { await tb?.stop(); });

  it("getRecentMessages reads the Inboxes, newest first", async () => {
    const recent = await tb.call("getRecentMessages", { daysBack: 7 });
    assert.deepEqual(recent.result.map((m) => m.subject), ["newest", "older"], JSON.stringify(recent));
    const list = await tb.call("getRecentMessages", { daysBack: 7, folderPath: `${ALICE}/Lists` });
    assert.deepEqual(list.result.map((m) => m.subject), ["list"]);
  });

  it("returns the same rows as a table and refuses unreadable dates", async () => {
    const args = { query: "", folderPath: INBOX, startDate: daysAgo(7) };
    const objects = (await tb.call("searchMessages", args)).result;
    const table = (await tb.call("searchMessages", { ...args, format: "table" })).result;
    assert.deepEqual(table.rows.map((row) => row[table.columns.indexOf("id")]), objects.map((m) => m.id));
    const invalid = await tb.call("searchMessages", { ...args, startDate: "gestern" });
    assert.equal(invalid.isError, true);
    assert.match(invalid.result.error, /Invalid startDate/);
  });

  it("limits the body and continues where it stopped", async () => {
    const args = { messageId: "newest@x.test", folderPath: INBOX, bodyFormat: "text" };
    const whole = (await tb.call("getMessage", args)).result.body;
    const first = (await tb.call("getMessage", { ...args, maxBodyChars: 4 })).result;
    assert.deepEqual([first.body, first.bodyTruncated, first.nextBodyOffset], [whole.slice(0, 4), true, 4]);
    const rest = (await tb.call("getMessage", { ...args, bodyOffset: 4 })).result;
    assert.equal(first.body + rest.body, whole);
  });

  it("lists the tags updateMessage and searchMessages accept", async () => {
    const { result } = await tb.call("listTags");
    assert.ok(result.some((tag) => tag.key === "$label1" && tag.label), JSON.stringify(result));
    assert.equal((await tb.call("updateMessage", { messageId: "older@x.test", folderPath: INBOX, addTags: ["$label1"] })).result.success, true);
    const tagged = await tb.call("searchMessages", { query: "", folderPath: INBOX, tag: "$label1" });
    assert.deepEqual(tagged.result.map((m) => m.subject), ["older"]);
  });

  it("deletes a task but no event", async () => {
    const calendarId = (await tb.call("listCalendars")).result[0].id;
    const tasks = async () => (await tb.call("listTasks", { calendarId })).result.map((t) => t.id);
    assert.equal((await tb.call("createTask", { title: "Obsolete", calendarId, skipReview: true })).isError, false);
    const [taskId] = await h.waitFor(async () => { const ids = await tasks(); return ids.length ? ids : null; }, { label: "task" });
    assert.equal((await tb.call("createEvent", { title: "Keep", calendarId, startDate: "2031-01-01T10:00:00Z", skipReview: true })).isError, false);
    const [event] = (await tb.call("listEvents", { calendarId, startDate: "2031-01-01", endDate: "2031-01-02" })).result;
    const refused = await tb.call("deleteTask", { taskId: event.id, calendarId });
    assert.match(refused.result.error, /not a task/);
    const deleted = await tb.call("deleteTask", { taskId, calendarId });
    assert.deepEqual([deleted.result.success, deleted.result.operationState], [true, "submitted"], JSON.stringify(deleted));
    assert.deepEqual(await tasks(), []);
  });

  it("exports an attachment and deletes the export in the options page", async () => {
    const { result } = await tb.call("getMessage", { messageId: "plain-attach@allowed.test", folderPath: INBOX, saveAttachments: true });
    const file = result.attachments[0].filePath;
    assert.ok(path.resolve(file).startsWith(path.resolve(tb.tmpDir)), "exported below the isolated temporary directory");
    assert.ok(fs.statSync(file).size > 0);
    // Directory links next to and inside an export: the links go, their target stays.
    const target = path.join(tb.root, "linked");
    fs.mkdirSync(path.join(target, "sub"), { recursive: true });
    fs.writeFileSync(path.join(target, "sub", "keep.txt"), "keep");
    fs.writeFileSync(path.join(target, "keep.txt"), "keep");
    const messageDir = path.dirname(file);
    for (const parent of [path.dirname(messageDir), messageDir]) fs.symlinkSync(target, path.join(parent, "link"), "junction");
    const status = await tb.marionette.run(`
      const url = WebExtensionPolicy.getByID(args.id).getURL("options.html");
      const win = Services.wm.getMostRecentWindow("mail:3pane");
      const tab = win.document.getElementById("tabmail").openTab("contentTab", { url, background: false });
      const until = async (fn, label) => {
        for (let i = 0; i < 200; i++) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
        throw new Error("timeout: " + label);
      };
      const button = await until(() => {
        const b = tab.browser?.contentDocument?.getElementById("deleteAttachmentExportsBtn");
        return b && !b.disabled && b;
      }, "enabled button");
      button.click();
      button.click();
      return until(() => tab.browser.contentDocument.getElementById("attachmentExportStatus").textContent, "status");
    `, { id: h.addonId() }, { timeoutMs: 60000 });
    assert.equal(status, "Deleted.");
    assert.equal(fs.existsSync(path.dirname(messageDir)), false);
    assert.deepEqual([path.join(target, "keep.txt"), path.join(target, "sub", "keep.txt")].map((p) => fs.existsSync(p)), [true, true]);
  });
});
