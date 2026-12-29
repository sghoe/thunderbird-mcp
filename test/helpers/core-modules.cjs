"use strict";

// The shipped core modules, in the registry shape api.js builds (`Core`).
// Snippet sandboxes receive this object. Core modules are leaf modules (no
// imports, see core-boundary.test.cjs, which also imports each one natively),
// so evaluating their text without the `export` keywords runs the same code,
// synchronously and on every supported Node version.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const CORE_DIR = path.resolve(__dirname, "../../extension/mcp_server/core");
const MODULES = {
  attachmentSource: "attachment-source",
  replyTemplate: "reply-template",
  calendarKind: "calendar-kind",
  policy: "policy",
  clientRegistry: "client-registry",
  filterRegistry: "filter-registry",
  operationState: "operation-state",
  diagnosticLog: "diagnostic-log",
  searchOptions: "search-options",
  contacts: "contacts",
  rawMime: "raw-mime",
  toolSchemas: "tool-schemas",
  bodyWindow: "body-window",
};

// An expression that evaluates to the module's exports. Line numbers match
// the file. Also usable inside a real Thunderbird sandbox.
function coreModuleExpression(file) {
  const source = fs.readFileSync(path.join(CORE_DIR, `${file}.sys.mjs`), "utf8");
  const names = [];
  const body = source.replace(/^export ((?:async )?function|const|let|class) (\w+)/gm, (_, kind, name) => {
    names.push(name);
    return `${kind} ${name}`;
  });
  if (!names.length || /^export\b/m.test(body)) throw new Error(`Unsupported export syntax in ${file}.sys.mjs`);
  return `(() => { "use strict"; ${body}\nreturn { ${names.join(", ")} }; })()`;
}

function loadCoreModule(file) {
  return Object.freeze(vm.runInThisContext(coreModuleExpression(file), { filename: path.join(CORE_DIR, `${file}.sys.mjs`) }));
}

const Core = Object.freeze(Object.fromEntries(
  Object.entries(MODULES).map(([key, file]) => [key, loadCoreModule(file)])
));

module.exports = { Core, coreReady: Promise.resolve(Core), coreModuleExpression, CORE_MODULES: MODULES };
