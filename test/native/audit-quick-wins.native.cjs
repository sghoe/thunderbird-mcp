"use strict";

// Native regressions for the smaller findings of the bugs and security audit
// (B9–B26, B31, S6, S7, S10). Run: THUNDERBIRD_BIN=... node --test test/native/audit-quick-wins.native.cjs

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./harness.cjs");
const f = require("./fixtures.cjs");

const ALICE = "mailbox://alice@127.0.0.1";
const NEWSLETTER = `<!doctype html><html><body><table><tr><td style="font-size:0px;word-break:break-word">
  <span style="font-size:1px">preheader-secret</span>hidden-secret<div style="font-size:14px">Newsletter text</div></td></tr></table>
  <p style="font-size:1px">tiny-secret</p><p>a&#x200E;&#xFE01;b</p></body></html>`;

describe("audit quick wins (native)", { skip: !h.thunderbirdBinary() && "THUNDERBIRD_BIN not set" }, () => {
  let tb;
  const ok = async (tool, args, options) => {
    const { result } = await tb.call(tool, args, options);
    assert.ok(!result.error, `${tool}: ${result.error}`);
    return result;
  };
  const setPrefs = (prefs) => tb.marionette.run(`
    for (const [name, value] of Object.entries(args.prefs)) {
      if (value === null) Services.prefs.clearUserPref(name);
      else if (typeof value === "boolean") Services.prefs.setBoolPref(name, value);
      else Services.prefs.setStringPref(name, value);
    }
  `, { prefs });
  const list = (folderPath, more) => ok("searchMessages", { query: "", folderPath, maxResults: 200, ...more });
  const events = (startDate, endDate) => ok("listEvents", { calendarId: "testcal", startDate, endDate });
  const event = (args) => ok("createEvent", { calendarId: "testcal", skipReview: true, ...args });
  // The header block of a sent message, unfolded.
  const sentHeaders = (message) => message.data.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
  const sendAndRead = async (tool, args) => {
    const sent = tb.smtp.messages.length;
    await ok(tool, { skipReview: true, ...args });
    assert.equal(tb.smtp.messages.length, sent + 1);
    return tb.smtp.messages[sent];
  };

  before(async () => {
    const mail = (id, subject, headers = []) => f.message({
      id, from: "Carol <carol@sender.test>", to: f.ALLOWED_EMAIL, subject, headers, contentType: "text/plain; charset=utf-8", body: "cobalt text",
    });
    tb = await h.startThunderbird({
      mailboxes: { alice: {
        Inbox: mail("one@sender.test", "One") + mail("two@sender.test", "Two")
          + mail("cc@sender.test", "With Cc", ["Cc: =?UTF-8?Q?J=C3=B6rg_M=C3=BCller?= <joerg@a.test>"])
          + mail("thread@sender.test", "Thread", ["References: <first@sender.test> <second@sender.test>", "In-Reply-To: <second@sender.test>"])
          + mail("quoted@sender.test", "Quoted", [`Cc: "A \\"B, C\\" D" <dan@a.test>, "me <${f.ALLOWED_EMAIL}>" <real@a.test>`]),
        Work: ["work", "sub"].map((id) => f.simple({ id: `${id}@sender.test`, from: "C <c@sender.test>", to: f.ALLOWED_EMAIL, subject: id, text: "zirconium" })).join(""),
        Workshop: f.simple({ id: "shop@sender.test", from: "C <c@sender.test>", to: f.ALLOWED_EMAIL, subject: "shop", text: "zirconium" }),
        News: f.message({ id: "news@sender.test", from: "N <n@sender.test>", to: f.ALLOWED_EMAIL, subject: "News", contentType: "text/html; charset=utf-8", body: NEWSLETTER })
          + f.message({ id: "deep@sender.test", from: "N <n@sender.test>", to: f.ALLOWED_EMAIL, subject: "Deep", contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html><body>${"<blockquote>\n".repeat(300)}${"line<br>\n".repeat(3000)}</body></html>` }),
      } },
      clients: [
        { name: "harness" },
        { name: "runner", capabilities: ["accounts.read", "filters.run", "filters.manage"] },
      ],
      extraPrefs: { "calendar.timezone.useSystemTimezone": false, "calendar.timezone.local": "Europe/Berlin" },
    });
    await tb.waitForMessages(`${ALICE}/Inbox`, 5);
    await tb.waitForMessages(`${ALICE}/News`, 2);
    await tb.waitForMessages(`${ALICE}/Work`, 2);
    await tb.waitForMessages(`${ALICE}/Workshop`, 1);
  });
  after(async () => { await tb?.stop(); });

  it("B9, B21: copies a message listed twice once, and only into folders that hold messages", async () => {
    await ok("createFolder", { parentFolderPath: ALICE, name: "Copies" });
    const change = { messageIds: ["one@sender.test", "one@sender.test"], folderPath: `${ALICE}/Inbox` };
    const { result } = await tb.call("updateMessage", { ...change, copyTo: ALICE });
    assert.match(result.error, /cannot be stored in this folder/);
    await ok("updateMessage", { ...change, copyTo: `${ALICE}/Copies` });
    await tb.waitForMessages(`${ALICE}/Copies`, 1);
    await h.sleep(500);
    assert.equal((await list(`${ALICE}/Copies`)).length, 1);
  });

  it("B10: keeps words apart and the lines of <pre>", async () => {
    const sent = await sendAndRead("sendMail", {
      to: "x@sink.test", subject: "Lines", from: f.ALLOWED_EMAIL, isHtml: true, body: "<p>alpha\nbeta</p>\n<pre>one\ntwo</pre>",
    });
    assert.match(sent.data, /alpha\s+beta/);
    assert.match(sent.data, /one(\r?\n|<br>|&#10;)two/);
  });

  it("B12: direct mail carries what the identity adds, like the compose window", async () => {
    const id = "mail.identity.id1.";
    const prefs = { doCc: true, doCcList: "archive@a.test", doBcc: true, doBccList: "blind@a.test", reply_to: "team@a.test", organization: "Org", fullName: 'Alice "Al" Test' };
    await setPrefs(Object.fromEntries(Object.entries(prefs).map(([name, value]) => [id + name, value])));
    try {
      const sent = await sendAndRead("sendMail", { to: "x@sink.test", cc: "bob@a.test", subject: "Identity", body: "b", from: f.ALLOWED_EMAIL });
      const headers = sentHeaders(sent);
      assert.match(headers, /^Cc: bob@a\.test, archive@a\.test\r?$/m);
      assert.match(headers, /^Reply-To: team@a\.test\r?$/m);
      assert.match(headers, /^Organization: Org\r?$/m);
      assert.match(headers, /^From: "Alice \\"Al\\" Test" <alice@allowed\.test>\r?$/m);
      assert.doesNotMatch(headers, /blind@a\.test/);
      assert.match(sent.to.join(" "), /blind@a\.test/);
      assert.match(sent.to.join(" "), /archive@a\.test/);
    } finally {
      await setPrefs({ ...Object.fromEntries(Object.keys(prefs).map((name) => [id + name, null])), [`${id}fullName`]: "Alice Test" });
    }
  });

  it("B11, B25: replies to all recipients and continues the thread", async () => {
    const quoted = await sendAndRead("replyToMessage", { messageId: "quoted@sender.test", folderPath: `${ALICE}/Inbox`, body: "r", replyAll: true });
    const envelope = quoted.to.join(" ");
    for (const address of ["carol@sender.test", "dan@a.test", "real@a.test"]) assert.ok(envelope.includes(address), envelope);
    assert.ok(!envelope.includes(f.ALLOWED_EMAIL), envelope);
    const reply = await sendAndRead("replyToMessage", { messageId: "thread@sender.test", folderPath: `${ALICE}/Inbox`, body: "r" });
    assert.match(sentHeaders(reply), /^References: <first@sender\.test> <second@sender\.test> <thread@sender\.test>\r?$/m);
    assert.match(sentHeaders(reply), /^In-Reply-To: <thread@sender\.test>\r?$/m);
  });

  it("B14: body search respects folder names and includeSubfolders", async () => {
    await ok("createFolder", { parentFolderPath: `${ALICE}/Work`, name: "Sub" });
    const sub = `${ALICE}/Work/Sub`;
    await ok("updateMessage", { messageId: "sub@sender.test", folderPath: `${ALICE}/Work`, moveTo: sub });
    await tb.waitForMessages(sub, 1);
    // Index now instead of waiting for Thunderbird to be idle.
    await tb.marionette.run(`
      const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
      const { GlodaMsgIndexer } = ChromeUtils.importESModule("resource:///modules/gloda/IndexMsg.sys.mjs");
      for (const uri of args.uris) GlodaMsgIndexer.indexFolder(MailServices.folderLookup.getFolderForURL(uri), { force: true });
    `, { uris: [`${ALICE}/Work`, sub, `${ALICE}/Workshop`] });
    const search = async (folderPath, more) => (await ok("searchMessages", { query: "zirconium", searchBody: true, folderPath, maxResults: 50, ...more })).map((m) => m.id).sort();
    await h.waitFor(async () => (await search(ALICE)).length === 3, { timeoutMs: 60000, intervalMs: 1000, label: "messages in the search index" });
    assert.deepEqual(await search(`${ALICE}/Work`), ["sub@sender.test", "work@sender.test"]);
    assert.deepEqual(await search(`${ALICE}/Work`, { includeSubfolders: false }), ["work@sender.test"]);
  });

  it("B16, B17: an all-day event includes its last day, also when the clocks change", async () => {
    await event({ title: "Trip", allDay: true, startDate: "2026-10-24", endDate: "2026-10-26" });
    await event({ title: "Sunday", allDay: true, startDate: "2026-10-25" });
    const found = await events("2026-10-20", "2026-10-30");
    const dates = Object.fromEntries(found.map((e) => [e.title, [e.startDate.slice(0, 10), e.endDate.slice(0, 10)]]));
    assert.deepEqual(dates, { Trip: ["2026-10-24", "2026-10-26"], Sunday: ["2026-10-25", "2026-10-25"] });
  });

  it("B18: changes one occurrence of a series kept in another time zone", async () => {
    await tb.marionette.run(`
      const { cal } = ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
      const { CalEvent } = ChromeUtils.importESModule("resource:///modules/CalEvent.sys.mjs");
      const event = new CalEvent([
        "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:series-ny", "SUMMARY:Call",
        "DTSTART;TZID=America/New_York:20300107T090000", "DTEND;TZID=America/New_York:20300107T100000",
        "RRULE:FREQ=WEEKLY;COUNT=4", "END:VEVENT", "END:VCALENDAR",
      ].join("\\r\\n"));
      await cal.manager.getCalendars().find(c => c.id === "testcal").addItem(event);
    `);
    const before = await events("2030-01-01", "2030-02-10");
    assert.equal(before.length, 4);
    assert.equal(before[1].startDate, "2030-01-14T14:00:00.000Z");
    const id = { calendarId: "testcal", eventId: "series-ny" };
    await ok("updateEvent", { ...id, recurrenceId: before[1].recurrenceId, title: "Moved call" });
    await ok("deleteEvent", { ...id, recurrenceId: before[2].recurrenceId });
    const after = await events("2030-01-01", "2030-02-10");
    assert.deepEqual(after.map((e) => [e.startDate.slice(0, 10), e.title]), [["2030-01-07", "Call"], ["2030-01-14", "Moved call"], ["2030-01-28", "Call"]]);
  });

  it("B18: keeps times when Thunderbird's time zone is not the system's", async () => {
    const zone = "calendar.timezone.local";
    try {
      for (const name of ["Asia/Tokyo", "America/New_York", "UTC"]) {
        await setPrefs({ [zone]: name });
        const title = `Zone ${name}`;
        const range = ["2030-06-01T00:00:00Z", "2030-07-01T00:00:00Z"];
        const mine = async () => (await events(...range)).filter((e) => e.title.startsWith(title));
        await event({ title, startDate: "2030-06-03T10:00:00Z", endDate: "2030-06-03T13:00:00+02:00", recurrence: "FREQ=WEEKLY;COUNT=3" });
        const [first, second] = await mine();
        assert.deepEqual([first.startDate, first.endDate], ["2030-06-03T10:00:00.000Z", "2030-06-03T11:00:00.000Z"], name);
        await ok("updateEvent", {
          calendarId: "testcal", eventId: first.id, recurrenceId: "2030-06-10T10:00:00Z", title: `${title} later`,
          startDate: "2030-06-10T12:00:00Z", endDate: "2030-06-10T13:00:00Z",
        });
        assert.equal(second.recurrenceId, "2030-06-10T10:00:00.000Z", name);
        await ok("deleteEvent", { calendarId: "testcal", eventId: first.id, recurrenceId: "2030-06-17T10:00:00Z" });
        assert.deepEqual((await mine()).map((e) => e.startDate), ["2030-06-03T10:00:00.000Z", "2030-06-10T12:00:00.000Z"], name);
      }
      // Without an offset, the time is the one on Thunderbird's clock.
      await setPrefs({ [zone]: "Asia/Tokyo" });
      await event({ title: "Local", startDate: "2030-08-01T10:00:00", endDate: "2030-08-01T11:00:00" });
      const [local] = await events("2030-08-01T00:00:00Z", "2030-08-02T00:00:00Z");
      assert.equal(local.startDate, "2030-08-01T01:00:00.000Z");
    } finally {
      await setPrefs({ [zone]: "Europe/Berlin" });
    }
  });

  it("B19: saving twice in the review dialog keeps one event", async () => {
    const opened = await ok("createEvent", { calendarId: "testcal", title: "Review", startDate: "2031-03-03T10:00:00Z", endDate: "2031-03-03T11:00:00Z" });
    assert.equal(opened.operationState, "opened-for-review");
    const saved = await tb.marionette.run(`
      const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
      const until = async (test) => { for (let i = 0; i < 150; i++) { try { const v = test(); if (v) return v; } catch {} await new Promise(r => setTimeout(r, 100)); } throw new Error("timeout: " + test); };
      const win = await until(() => [...Services.wm.getEnumerator("Calendar:EventDialog")][0]);
      const doc = await until(() => { const d = win.document.getElementById("calendar-item-panel-iframe").contentDocument; return d.getElementById("item-title").value === "Review" && d; });
      const titles = [];
      for (const title of ["Review 1", "Review 2"]) {
        doc.getElementById("item-title").value = title;
        win.document.getElementById("cmd_save").doCommand();
        await new Promise(r => setTimeout(r, 1500));
        titles.push(title);
      }
      win.close();
      return titles;
    `);
    assert.equal(saved.length, 2);
    const found = await events("2031-03-01", "2031-03-10");
    assert.deepEqual(found.map((e) => e.title), ["Review 2"]);
  });

  it("B20: a new description replaces the HTML form of the old one", async () => {
    await event({ title: "HTML", startDate: "2031-04-01T10:00:00Z", endDate: "2031-04-01T11:00:00Z" });
    const [{ id }] = await events("2031-04-01", "2031-04-02");
    const edit = (script) => tb.marionette.run(`
      const { cal } = ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
      const calendar = cal.manager.getCalendars().find(c => c.id === "testcal");
      const item = await calendar.getItem(args.id);
      ${script}
    `, { id });
    await edit("const changed = item.clone(); changed.descriptionHTML = '<b>Old agenda</b>'; await calendar.modifyItem(changed, item);");
    assert.match(await edit("return item.descriptionHTML;"), /<b>Old agenda/);
    await ok("updateEvent", { calendarId: "testcal", eventId: id, description: "New agenda" });
    const html = await edit("return item.descriptionHTML;");
    assert.match(html, /New agenda/);
    assert.doesNotMatch(html, /Old agenda/);
  });

  it("B23: finds and returns decoded Cc names", async () => {
    const found = await ok("searchMessages", { query: "jörg müller", folderPath: `${ALICE}/Inbox` });
    assert.deepEqual(found.map((m) => m.ccList), ["Jörg Müller <joerg@a.test>"]);
  });

  it("B24, S10: rules with unusual names can be disabled and are not named without filters.read", async () => {
    await tb.marionette.run(`
      const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
      const list = MailServices.accounts.getAccount("account1").incomingServer.getFilterList(null);
      const rule = list.createFilter("Odd \\\\ rule");
      const term = rule.createTerm();
      term.attrib = Ci.nsMsgSearchAttrib.Subject; term.op = Ci.nsMsgSearchOp.Is;
      const value = term.value; value.attrib = term.attrib; value.str = "One"; term.value = value;
      rule.appendTerm(term);
      const action = rule.createAction(); action.type = Ci.nsMsgFilterAction.MarkFlagged; rule.appendAction(action);
      rule.filterType = Ci.nsMsgFilterType.Manual; rule.enabled = true;
      list.insertFilterAt(0, rule); list.saveToDefaultFile();
    `);
    const run = await tb.call("applyFilters", { accountId: "account1", folderPath: `${ALICE}/Inbox` }, { client: "runner" });
    assert.deepEqual(run.result.blocked, [{ name: "filter 0", reason: "missing-capability" }]);
    assert.ok(!JSON.stringify(run.result).includes("Odd"), JSON.stringify(run.result));
    await ok("updateFilter", { accountId: "account1", filterIndex: 0, enabled: false });
    const rules = await ok("listFilters", { accountId: "account1" });
    assert.equal(JSON.stringify(rules).includes('"enabled":false'), true);
  });

  it("S6, S7: reads newsletters, hides tiny text and limits nested quotes", async () => {
    for (const bodyFormat of ["text", "markdown"]) {
      const news = await ok("getMessage", { messageId: "news@sender.test", folderPath: `${ALICE}/News`, bodyFormat });
      assert.match(news.body, /Newsletter text/, bodyFormat);
      assert.match(news.body, /\bab\b/, bodyFormat);
      assert.doesNotMatch(news.body, /secret/, bodyFormat);
    }
    const deep = await ok("getMessage", { messageId: "deep@sender.test", folderPath: `${ALICE}/News`, bodyFormat: "markdown" });
    assert.ok(deep.body.length < 500000, String(deep.body.length));
    assert.match(deep.body, /line/);
  });
});
