"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Core } = require("./helpers/core-modules.cjs");

const { parseSearchOptions } = Core.searchOptions;
const { parseBodyWindow, applyBodyWindow } = Core.bodyWindow;
const micros = (iso) => new Date(iso).getTime() * 1000;

describe("search options", () => {
  it("defaults to no date limits and newest first", () => {
    for (const input of [undefined, {}, { startDate: null, endDate: "", sortOrder: undefined }]) {
      assert.deepEqual({ ...parseSearchOptions(input) }, { startTs: null, endTs: null, sortOrder: "desc" });
    }
  });

  it("includes the whole day for an end date without a time", () => {
    const day = parseSearchOptions({ startDate: "2026-09-01", endDate: "2026-09-01" });
    assert.equal(day.startTs, micros("2026-09-01T00:00:00Z"));
    assert.equal(day.endTs, micros("2026-09-02T00:00:00Z"));
    assert.equal(parseSearchOptions({ endDate: "2026-09-01T12:00:00Z" }).endTs, micros("2026-09-01T12:00:00Z"));
  });

  it("reports unreadable dates and sort orders instead of ignoring them", () => {
    assert.match(parseSearchOptions({ startDate: "gestern" }).error, /^Invalid startDate: gestern/);
    assert.match(parseSearchOptions({ endDate: "2026-13-45" }).error, /^Invalid endDate/);
    assert.match(parseSearchOptions({ sortOrder: "newest" }).error, /^Invalid sortOrder: "newest"/);
    assert.equal(parseSearchOptions({ sortOrder: " ASC " }).sortOrder, "asc");
  });
});

describe("body window", () => {
  const cut = (body, input) => applyBodyWindow({ body }, parseBodyWindow(input));

  it("leaves the response alone without a limit", () => {
    assert.deepEqual(cut("hello", {}), { body: "hello" });
    assert.deepEqual(applyBodyWindow({ rawSource: "x" }, parseBodyWindow({ maxBodyChars: 1 })), { rawSource: "x" });
  });

  it("reports length, position and the next offset", () => {
    assert.deepEqual(cut("hello", { maxBodyChars: 5 }), { body: "hello", bodyLength: 5 });
    assert.deepEqual(cut("hello", { maxBodyChars: 2, bodyOffset: 1 }), { body: "el", bodyLength: 5, bodyOffset: 1, bodyTruncated: true, nextBodyOffset: 3 });
    assert.deepEqual(cut("hello", { bodyOffset: 99 }), { body: "", bodyLength: 5, bodyOffset: 5 });
  });

  it("never splits a surrogate pair and always advances", () => {
    const body = "a\u{1f600}\u{1f601}b";
    for (const maxBodyChars of [1, 2, 3, 4]) {
      let text = "";
      let bodyOffset = 0;
      for (let pages = 0; bodyOffset !== undefined; pages++) {
        assert.ok(pages < 10, "must advance");
        const page = cut(body, { maxBodyChars, bodyOffset });
        assert.equal(page.body.isWellFormed?.() ?? true, true);
        text += page.body;
        bodyOffset = page.nextBodyOffset;
      }
      assert.equal(text, body, String(maxBodyChars));
    }
  });

  it("refuses values that are not usable limits", () => {
    for (const maxBodyChars of [0, -1, 1.5, "10", NaN]) assert.match(parseBodyWindow({ maxBodyChars }).error, /Invalid maxBodyChars/);
    for (const bodyOffset of [-1, 0.5, "1"]) assert.match(parseBodyWindow({ bodyOffset }).error, /Invalid bodyOffset/);
  });
});
