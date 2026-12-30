"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadFolderTools } = require("./helpers/folder-tools.cjs");

const OUTBOX_FLAG = 0x800; // nsMsgFolderFlags.Queue

function makeHarness({ crossAccount = false, denied = [], copyError = false, filterTargetRestriction, capabilities = null } = {}) {
  const mutations = [];
  const copies = [];
  const folderMoves = [];
  const periodicBlocked = [];
  const server = { type: "imap" };
  const otherServer = { type: "imap" };
  const headers = [{ messageId: "one", messageKey: 1 }, { messageId: "two", messageKey: 2 }];
  const folder = {
    server, URI: "imap://one/Sent", hasSubFolders: false,
    updateFolder() {},
    msgDatabase: {
      getMsgHdrForMessageID: id => headers.find(header => header.messageId === id),
      enumerateMessages: () => headers,
    },
    markMessagesRead: (hdrs, value) => mutations.push(["read", hdrs, value]),
    markMessagesFlagged: (hdrs, value) => mutations.push(["flagged", hdrs, value]),
    addKeywordsToMessages: (hdrs, value) => mutations.push(["addTags", hdrs, value]),
    removeKeywordsFromMessages: (hdrs, value) => mutations.push(["removeTags", hdrs, value]),
  };
  const target = { server: crossAccount ? otherServer : server, URI: "imap://target/Project", hasSubFolders: false, canFileMessages: true };
  const trash = { server, URI: "imap://one/Trash", hasSubFolders: false, canFileMessages: true, getFlag: flag => flag === 0x100 };
  const outbox = { server, URI: "mailbox://one/Unsent%20Messages", hasSubFolders: false, isSpecialFolder: flag => flag === OUTBOX_FLAG };
  const nestedOutbox = {
    server, URI: "mailbox://one/Unsent%20Messages/Nested", hasSubFolders: false,
    isSpecialFolder: (flag, ancestors) => ancestors === true && flag === OUTBOX_FLAG,
  };
  const root = { server, URI: "imap://one", isServer: true, hasSubFolders: true, subFolders: [folder, trash, outbox] };
  server.rootFolder = root;
  const accounts = [{ key: "one", incomingServer: server }, { key: "two", incomingServer: otherServer }];
  const runtime = loadFolderTools({
    accounts, folders: [root, folder, target, trash, outbox, nestedOutbox], isAccountAllowed: key => !denied.includes(key),
    copyMessages(...args) {
      if (copyError) throw new Error("Copy refused");
      copies.push(args);
    },
    copyFolder(...args) { folderMoves.push(args); },
    capabilities,
    ...(filterTargetRestriction ? { filterTargetRestriction } : {}),
    periodicFolderRestriction: (target) => (periodicBlocked.includes(target?.server) ? { error: "periodic filter refused" } : null),
  });
  async function update(args) {
    return runtime.callTool("updateMessage", { messageId: "one", folderPath: folder.URI, ...args });
  }
  return { runtime, update, mutations, copies, folderMoves, periodicBlocked, root, folder, target, trash, outbox, nestedOutbox, headers };
}

describe("periodic filters see changed state and moved messages", () => {
  it("refuses state changes in an account whose periodic filters the client may not run", async () => {
    const h = makeHarness();
    h.periodicBlocked.push(h.folder.server);
    for (const change of [{ read: true }, { flagged: true }, { addTags: ["$label1"] }, { removeTags: ["$label1"] }]) {
      const result = await h.update(change);
      assert.equal(result.error, "periodic filter refused", JSON.stringify(change));
    }
    assert.equal(h.mutations.length, 0);
  });

  it("refuses moving or copying into such an account", async () => {
    const h = makeHarness();
    h.periodicBlocked.push(h.target.server);
    assert.equal((await h.update({ copyTo: h.target.URI })).error, "periodic filter refused");
    assert.equal(h.copies.length, 0);
  });
});

describe("updateMessage selection and target", () => {
  it("changes a message listed twice only once", async () => {
    const h = makeHarness();
    const result = await h.update({ messageId: undefined, messageIds: ["one", "two", "one"], copyTo: h.target.URI });
    assert.equal(result.success, true, result.error);
    assert.equal(result.updated, 2);
    assert.equal(h.copies[0][1].length, 2);
  });

  it("refuses accounts and search folders as target", async () => {
    for (const change of ["copyTo", "moveTo"]) {
      const h = makeHarness();
      h.target.canFileMessages = false;
      const result = await h.update({ read: true, [change]: h.target.URI });
      assert.match(result.error, /cannot be stored in this folder/);
      assert.equal(h.copies.length + h.mutations.length, 0);
    }
  });
});

describe("production updateMessage tag keys", () => {
  it("passes Thunderbird escape keys and the other permitted ASCII symbols unchanged", async () => {
    const h = makeHarness();
    const keys = ["my=20project", "=c3=a9", "$label1", "&AOQ-", "a:b/c@d+e!f'g,h?i#j$k^l_m`n|o~p.q-r"];
    const result = await h.update({ addTags: keys, removeTags: ["old=20tag"] });
    assert.equal(result.success, true);
    assert.equal(result.updated, 1);
    assert.equal(h.mutations[0][2], keys.join(" "));
    assert.equal(h.mutations[1][2], "old=20tag");
    assert.deepEqual(Array.from(result.actions[0].value), keys);
  });

  it("checks every ASCII character against Thunderbird's keyword contract", async () => {
    const blocked = '()[]{}%*"\\<>;';
    for (let code = 0; code < 128; code++) {
      const h = makeHarness();
      const char = String.fromCharCode(code);
      const result = await h.update({ addTags: [`a${char}b`] });
      const allowed = code > 32 && code < 127 && !blocked.includes(char);
      assert.equal(result.success === true, allowed, `ASCII ${code}`);
      assert.equal(h.mutations.length, allowed ? 1 : 0, `ASCII ${code}`);
    }
  });

  it("rejects mixed valid/invalid arrays before read, flags, tags, or copy mutate anything", async () => {
    for (const field of ["addTags", "removeTags"]) {
      for (const tag of ["", "has space", "tag%bad", "tag]bad", "tag\n", "tag\0", "é", "\u200B", "😀", 42, null, {}, []]) {
        const h = makeHarness();
        const result = await h.update({ read: true, flagged: true, addTags: ["valid"], [field]: ["valid", tag], copyTo: h.target.URI });
        assert.match(result.error, new RegExp(`${field} contains invalid Thunderbird tag keys`));
        assert.ok(result.error.includes(h.runtime.stripInvisibleCharacters(JSON.stringify(tag))), `Rejected value must be named: ${JSON.stringify(tag)}`);
        assert.equal(result.success, undefined);
        assert.equal(h.mutations.length, 0);
        assert.equal(h.copies.length, 0);
      }
    }
  });

  it("supports JSON-encoded arrays and reports invalid array inputs", async () => {
    const h = makeHarness();
    assert.equal((await h.update({ addTags: '["my=20project"]', removeTags: '[]' })).success, true);
    for (const field of ["addTags", "removeTags"]) {
      for (const value of ["not-json", "{}", null, 42]) {
        assert.match((await h.update({ [field]: value })).error, /must be an array/);
      }
    }
  });

  it("handles empty tag arrays without inventing a tag action", async () => {
    const h = makeHarness();
    const result = await h.update({ addTags: [], removeTags: [], read: true });
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].type, "read");
  });
});

describe("production updateMessage copyTo", () => {
  for (const crossAccount of [false, true]) {
    it(`submits a non-moving ${crossAccount ? "cross-account" : "same-account"} bulk copy`, async () => {
      const h = makeHarness({ crossAccount });
      const result = await h.update({ messageId: undefined, messageIds: ["one", "two", "missing"], copyTo: h.target.URI });
      assert.equal(result.success, true);
      assert.equal(result.updated, 2);
      assert.deepEqual(Array.from(result.notFound), ["missing"]);
      assert.equal(result.actions[0].type, "copy");
      assert.equal(result.actions[0].to, h.target.URI);
      assert.equal(h.copies.length, 1);
      assert.equal(h.copies[0][0], h.folder);
      assert.deepEqual(Array.from(h.copies[0][1]), h.headers);
      assert.equal(h.copies[0][2], h.target);
      assert.deepEqual(h.copies[0].slice(3), [false, null, null, false]);
    });
  }

  it("keeps existing move and trash calls moving", async () => {
    for (const action of ["moveTo", "trash"]) {
      const h = makeHarness();
      const result = await h.update(action === "moveTo" ? { moveTo: h.target.URI } : { trash: true });
      assert.equal(result.success, true);
      assert.equal(result.actions[0].type, "move");
      assert.equal(h.copies[0][3], true);
      assert.equal(h.copies[0][2], action === "moveTo" ? h.target : h.trash);
    }
  });

  it("refuses source or destination account restrictions before any mutation", async () => {
    for (const denied of [["one"], ["two"]]) {
      const h = makeHarness({ crossAccount: true, denied });
      const result = await h.update({ copyTo: h.target.URI, read: true, addTags: ["valid"] });
      assert.match(result.error, /not accessible/);
      assert.equal(h.copies.length, 0);
      assert.equal(h.mutations.length, 0);
    }
  });

  it("refuses a missing destination for both copy and move before changing tags", async () => {
    for (const field of ["copyTo", "moveTo"]) {
      const h = makeHarness();
      assert.match((await h.update({ [field]: "missing", addTags: ["valid"] })).error, /not found/);
      assert.equal(h.mutations.length, 0);
      assert.equal(h.copies.length, 0);
    }
  });

  it("rejects conflicting operations and malformed copy destinations", async () => {
    for (const args of [
      { copyTo: "target", moveTo: "target" }, { copyTo: "target", trash: true },
      { copyTo: "target", trash: "true" }, { moveTo: "target", trash: true },
      { copyTo: "" }, { copyTo: null }, { copyTo: 3 },
    ]) {
      const h = makeHarness();
      assert.ok((await h.update({ read: true, ...args })).error);
      assert.equal(h.mutations.length, 0);
      assert.equal(h.copies.length, 0);
    }
  });

  it("does not copy when no messages match and returns copy service errors", async () => {
    const h = makeHarness();
    assert.match((await h.update({ messageId: "missing", copyTo: h.target.URI })).error, /No matching messages/);
    assert.equal(h.copies.length, 0);
    const failing = makeHarness({ copyError: true });
    assert.match((await failing.update({ copyTo: failing.target.URI })).error, /Copy refused/);
  });

  it("allows read/tag changes with copying and reports the IMAP tag caveat", async () => {
    const h = makeHarness();
    const result = await h.update({ read: true, addTags: ["my=20project"], copyTo: h.target.URI, trash: false });
    assert.deepEqual(Array.from(result.actions, action => action.type), ["read", "addTags", "copy"]);
    assert.match(result.warning, /destination copy/);
    assert.equal(h.copies[0][3], false);
  });
});

describe("the Outbox is never a destination", () => {
  for (const action of ["moveTo", "copyTo"]) {
    it(`refuses ${action} into the Outbox or a folder below it before any change`, async () => {
      for (const key of ["outbox", "nestedOutbox"]) {
        const h = makeHarness();
        const result = await h.update({ [action]: h[key].URI, read: true, flagged: true, addTags: ["valid"] });
        assert.match(result.error, /Outbox \(Unsent Messages\) cannot be used as a move or copy destination/);
        assert.equal(result.success, undefined);
        assert.equal(h.mutations.length, 0);
        assert.equal(h.copies.length, 0);
      }
    });
  }

  it("refuses creating a folder inside the Outbox", () => {
    for (const key of ["outbox", "nestedOutbox"]) {
      const h = makeHarness();
      let created = 0;
      h[key].createSubfolder = () => { created++; };
      const result = h.runtime.createFolder(h[key].URI, "Queued");
      assert.match(result.error, /Cannot create a folder inside the Outbox/);
      assert.equal(created, 0);
    }
    const h = makeHarness();
    let created = 0;
    h.target.createSubfolder = () => { created++; };
    assert.equal(h.runtime.createFolder(h.target.URI, "Project B").success, true);
    assert.equal(created, 1);
  });

  it("refuses moving a folder into the Outbox", () => {
    for (const key of ["outbox", "nestedOutbox"]) {
      const h = makeHarness();
      const result = h.runtime.moveFolder(h.target.URI, h[key].URI);
      assert.match(result.error, /Cannot move a folder into the Outbox/);
      assert.equal(h.folderMoves.length, 0);
    }
    const h = makeHarness();
    assert.equal(h.runtime.moveFolder(h.target.URI, h.folder.URI).success, true);
    assert.equal(h.folderMoves.length, 1);
  });
});

describe("folders never take the Outbox role by name", () => {
  const outboxNames = ["Unsent Messages", "unsent messages", "Outbox", "OUTBOX", " Outbox "];

  it("refuses creating a top-level folder with an Outbox name", () => {
    for (const name of outboxNames) {
      const h = makeHarness();
      let created = 0;
      h.root.createSubfolder = () => { created++; };
      assert.match(h.runtime.createFolder(h.root.URI, name).error, /would become the Outbox/, name);
      assert.equal(created, 0);
    }
  });

  it("refuses renaming a top-level folder to an Outbox name", () => {
    for (const name of outboxNames) {
      const h = makeHarness();
      let renamed = 0;
      h.target.parent = h.root;
      h.target.rename = () => { renamed++; };
      assert.match(h.runtime.renameFolder(h.target.URI, name).error, /would become the Outbox/, name);
      assert.equal(renamed, 0);
    }
  });

  it("refuses moving a folder with an Outbox name to the top level", () => {
    for (const name of ["Unsent Messages", "outbox"]) {
      const h = makeHarness();
      h.target.name = name;
      h.target.prettyName = name;
      assert.match(h.runtime.moveFolder(h.target.URI, h.root.URI).error, /would become the Outbox/, name);
      assert.equal(h.folderMoves.length, 0);
    }
  });

  it("allows the same names below the top level and other names at the top level", () => {
    const h = makeHarness();
    let created = 0;
    let renamed = 0;
    h.folder.createSubfolder = () => { created++; };
    h.root.createSubfolder = () => { created++; };
    h.target.parent = h.folder;
    h.target.rename = () => { renamed++; };
    h.target.name = "Outbox";
    assert.equal(h.runtime.createFolder(h.folder.URI, "Outbox").success, true);
    assert.equal(h.runtime.createFolder(h.root.URI, "Outbox archive").success, true);
    assert.equal(h.runtime.renameFolder(h.target.URI, "Unsent Messages").success, true);
    assert.equal(h.runtime.moveFolder(h.target.URI, h.trash.URI).success, true);
    assert.equal(created, 2);
    assert.equal(renamed, 1);
    assert.equal(h.folderMoves.length, 1);
  });
});

describe("folder changes that would rewrite user filter rules (Stage 5 review round 9)", () => {
  it("rename, move and delete ask the filter-target check first and stop when it refuses", () => {
    const checked = [];
    const h = makeHarness({ filterTargetRestriction(folder) { checked.push(folder.URI); return { error: "Not permitted for this client: a filter rule (not created through MCP) moves or copies mail into this folder" }; } });
    let renamed = 0;
    let deleted = 0;
    h.target.parent = h.folder;
    h.target.rename = () => { renamed++; };
    h.target.deleteSelf = () => { deleted++; };
    assert.match(h.runtime.renameFolder(h.target.URI, "New name").error, /filter rule/);
    assert.match(h.runtime.moveFolder(h.target.URI, h.trash.URI).error, /filter rule/);
    assert.match(h.runtime.deleteFolder(h.target.URI).error, /filter rule/);
    assert.deepEqual(checked, [h.target.URI, h.target.URI, h.target.URI]);
    assert.equal(renamed, 0);
    assert.equal(deleted, 0);
    assert.equal(h.folderMoves.length, 0);
  });
});
describe("special folders and Trash", () => {
  const withActions = (options) => {
    const h = makeHarness(options);
    h.done = [];
    for (const folder of [h.root, h.folder, h.target, h.trash]) {
      folder.parent = folder === h.root ? null : h.root;
      folder.rename = () => h.done.push("rename");
      folder.deleteSelf = () => h.done.push("delete");
    }
    h.target.parent = h.folder;
    return h;
  };
  const refused = (h, folder, pattern) => {
    assert.match(h.runtime.renameFolder(folder.URI, "New name").error, pattern);
    assert.match(h.runtime.deleteFolder(folder.URI).error, pattern);
    assert.match(h.runtime.moveFolder(folder.URI, h.outside.URI).error, pattern);
    assert.deepEqual(h.done, []);
    assert.equal(h.folderMoves.length, 0);
  };

  it("never renames, deletes or moves special folders", () => {
    for (const change of [{ flags: 0x1000 }, { flags: 0x200 }, { flags: 0x100 }, { canRename: false }, { deletable: false }]) {
      const h = withActions();
      h.outside = h.trash;
      Object.assign(h.target, change);
      refused(h, h.target, /Special folders/);
    }
  });

  it("refuses when the folder's role cannot be read", () => {
    const h = withActions();
    h.outside = h.trash;
    Object.defineProperty(h.target, "canRename", { get() { throw new Error("unreadable"); } });
    refused(h, h.target, /Special folders/);
  });

  it("does not delete or move a folder that contains a special folder, but renames it", () => {
    const h = withActions();
    h.target.descendants = [{ flags: 0 }, { flags: 0x4000 }];
    assert.match(h.runtime.deleteFolder(h.target.URI).error, /contains a special folder/);
    assert.match(h.runtime.moveFolder(h.target.URI, h.root.URI).error, /contains a special folder/);
    assert.deepEqual(h.done, []);
    assert.equal(h.folderMoves.length, 0);
    assert.equal(h.runtime.renameFolder(h.target.URI, "New name").success, true);
  });

  it("moves folders only within their account", () => {
    const h = withActions({ crossAccount: true });
    h.target.server.key = "server2";
    h.folder.server.key = "server1";
    assert.match(h.runtime.moveFolder(h.target.URI, h.root.URI).error, /within the same account/);
    assert.equal(h.folderMoves.length, 0);
  });

  it("needs mail.delete to move a folder or message into Trash, not to copy there", async () => {
    const limited = withActions({ capabilities: ["mail.move", "folders.write"] });
    assert.match(limited.runtime.moveFolder(limited.target.URI, limited.trash.URI).error, /requires mail\.delete/);
    assert.equal(limited.folderMoves.length, 0);
    const moved = await limited.update({ read: true, moveTo: limited.trash.URI });
    assert.match(moved.error, /requires mail\.delete/);
    assert.equal(limited.mutations.length, 0, "refused before any change");
    assert.equal(limited.copies.length, 0);
    assert.equal((await limited.update({ copyTo: limited.trash.URI })).success, true);
    assert.equal((await limited.update({ moveTo: limited.target.URI })).success, true);
    const full = withActions({ capabilities: ["mail.move", "folders.write", "mail.delete"] });
    assert.equal(full.runtime.moveFolder(full.target.URI, full.trash.URI).success, true);
    assert.equal((await full.update({ moveTo: full.trash.URI })).success, true);
  });
});
