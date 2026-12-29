"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Core } = require("./core-modules.cjs");

const source = fs.readFileSync(path.resolve(__dirname, "../../extension/mcp_server/api.js"), "utf8");

function snippet(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `Missing api.js marker: ${startMarker}`);
  assert.ok(end > start, `Missing api.js marker: ${endMarker}`);
  return source.slice(start, end);
}

// Inbox, Trash, Sent, Drafts, Queue, Archive, Templates and Junk flags.
const SPECIAL_USE = 0x1000 | 0x100 | 0x200 | 0x400 | 0x800 | 0x4000 | 0x400000 | 0x40000000;

// Load real folder access, handlers, dispatch and sanitization; mock only the
// account preference and native Thunderbird services they call.
function loadFolderTools({ accounts, folders, isAccountAllowed = () => true, copyMessages = () => {}, copyFolder = () => {}, periodicFolderRestriction = () => null, filterTargetRestriction = () => null, capabilities = null }) {
  const runtime = vm.createContext({
    Core,
    trackCallAttachmentFiles: () => ({ stopCollecting() {}, release() {} }),
    // Folder changes that would rewrite targets of user filter rules (Stage 5).
    filterTargetRestriction,
    console,
    Ci: { nsMsgFolderFlags: { Trash: 0x100, SpecialUse: SPECIAL_USE } },
    isAccountAllowed,
    // null: every capability is granted.
    clientHasCapability: name => !capabilities || capabilities.includes(name),
    // Periodic filters of the affected account (Stage 4).
    periodicFolderRestriction,
    buildTools: () => [{ name: "listFolders", group: "system" }, { name: "updateMessage", group: "messages" }],
    MailServices: {
      accounts: {
        accounts,
        findAccountForServer: server => accounts.find(account => account.incomingServer === server),
      },
      folderLookup: { getFolderForURL: uri => folders.find(folder => folder.URI === uri) || null },
      copy: { copyMessages, copyFolder },
    },
  });
  vm.runInContext([
    snippet("// BEGIN OUTBOX DESTINATION GUARD", "// END OUTBOX DESTINATION GUARD"),
    snippet("function isFolderAccessible(", "function toColumnarTable("),
    snippet("function toColumnarTable(", "function listAccounts("),
    snippet("function listFolders(", "function findIdentityIn("),
    snippet("function openFolder(", "function findMessage("),
    snippet("function isTrashOrDescendant(", "// Server types whose regular delete"),
    snippet("// BEGIN UPDATE MESSAGE TOOL", "// END UPDATE MESSAGE TOOL"),
    snippet("function createFolder(", "function deleteFolder("),
    snippet("function deleteFolder(", "function findSpecialFolder("),
    snippet("function moveFolder(", "// BEGIN FILTER TOOL HANDLERS"),
    snippet("// BEGIN MCP TEXT SANITIZATION", "// END MCP TEXT SANITIZATION"),
    snippet("// BEGIN TOOL DISPATCH", "// END TOOL DISPATCH"),
  ].join("\n"), runtime);
  return runtime;
}

module.exports = { loadFolderTools };
