"use strict";

// The options page's client form, confirmations and attachment-export
// controls. Only the DOM and the browser API are stubbed.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.resolve(__dirname, "../extension/options.js"), "utf8");
const html = fs.readFileSync(path.resolve(__dirname, "../extension/options.html"), "utf8");
const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../extension/mcp_server/schema.json"), "utf8"));

function block(name) {
  const start = source.indexOf(`// BEGIN ${name}`);
  const end = source.indexOf(`// END ${name}`, start);
  assert.ok(start >= 0 && end > start, `${name} markers missing`);
  return source.slice(start, end);
}

class Element {
  constructor(tagName) {
    Object.assign(this, { tagName, children: [], listeners: {}, value: "", textContent: "", className: "", checked: false, disabled: false, hidden: false });
  }
  append(...nodes) { this.children.push(...nodes.filter(node => node instanceof Element)); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  async fire(type, event = {}) { for (const listener of this.listeners[type] || []) await listener({ target: this, ...event }); }
  scrollIntoView() {}
  focus() {}
  querySelectorAll(selector) {
    assert.equal(selector, "input[type=checkbox]");
    return this.children.flatMap(child => [...(child.type === "checkbox" ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  button(label) { return this.children.find(child => child.tagName === "button" && child.textContent === label); }
}

const PROFILES = { none: [], "read-only": ["mail.body", "mail.metadata"] };
const CLIENT = {
  id: "1".repeat(32), name: "Codex", profile: "read-only", capabilities: ["mail.metadata", "mail.body"],
  accounts: ["account1"], calendars: true, addressBooks: false,
};

function load({ clients = [CLIENT], results = {} } = {}) {
  const elements = {};
  const calls = [];
  const document = {
    createElement: tag => new Element(tag),
    getElementById(id) {
      assert.ok(html.includes(`id="${id}"`), `options.html has no #${id}`);
      return (elements[id] ||= new Element("div"));
    },
  };
  const answers = {
    listClients: () => ({
      corrupt: false, clients: structuredClone(clients), profiles: PROFILES,
      capabilities: ["mail.metadata", "mail.body", "mail.move"].map(id => ({ id, description: id })),
      accounts: [{ id: "account1", name: "Work" }, { id: "account2", name: "Home" }],
    }),
    createClient: settings => ({ client: { ...settings, id: "2".repeat(32) }, token: "t".repeat(64) }),
    updateClient: (_id, settings) => ({ client: settings }),
    rotateClientToken: () => ({ token: "n".repeat(64) }),
    deleteClient: () => ({ success: true }),
    removeAllClients: () => ({ success: true }),
    getAttachmentExports: () => ({ path: "/tmp/exports", count: 2 }),
    deleteAttachmentExports: () => ({ deleted: 2, failed: 0 }),
    ...results,
  };
  const known = new Set(schema.flatMap(namespace => (namespace.functions || []).map(fn => fn.name)));
  const mcpServer = Object.fromEntries(Object.entries(answers).map(([name, answer]) => {
    assert.ok(known.has(name), `${name} missing in schema.json`);
    return [name, async (...args) => {
      calls.push([name, ...structuredClone(args)]);
      return answer(...args);
    }];
  }));
  const sandbox = { document, browser: { mcpServer }, navigator: {} };
  vm.runInNewContext([
    block("OPTIONS CLIENT ELEMENTS"), block("OPTIONS CONFIRMATION"), block("OPTIONS CLIENTS"), block("OPTIONS ATTACHMENT EXPORTS"),
    "this.load = loadAuthenticationConfig;",
  ].join("\n"), sandbox);
  const checked = id => elements[id].querySelectorAll("input[type=checkbox]").filter(box => box.checked).map(box => box.value);
  return {
    elements, calls, checked, load: sandbox.load,
    of: name => calls.filter(call => call[0] === name).map(call => call.slice(1)),
    row: (index = 0) => elements.clientList.children[index],
  };
}

const plain = value => JSON.parse(JSON.stringify(value));

describe("options: editing a paired client", () => {
  it("fills the form, saves the change and returns to pairing", async () => {
    const page = load();
    await page.load();
    const { elements } = page;
    await page.row().button("Edit").fire("click");
    assert.equal(elements.clientFormTitle.textContent, 'Change "Codex"');
    assert.equal(elements.createClientBtn.textContent, "Save changes");
    assert.equal(elements.cancelEditClientBtn.hidden, false);
    assert.equal(elements.clientProfile.value, "read-only");
    assert.deepEqual(page.checked("clientCapabilityList").sort(), ["mail.body", "mail.metadata"]);
    assert.deepEqual(page.checked("clientAccountList"), ["account1"]);

    elements.clientProfile.value = "custom";
    await elements.clientProfile.fire("change");
    for (const box of elements.clientCapabilityList.querySelectorAll("input[type=checkbox]")) box.checked = box.value === "mail.metadata";
    await elements.createClientBtn.fire("click");
    assert.deepEqual(plain(page.of("updateClient")), [[CLIENT.id, {
      name: "Codex", profile: "custom", capabilities: ["mail.metadata"], accounts: ["account1"], calendars: true, addressBooks: false,
    }]]);
    assert.deepEqual(page.of("createClient"), []);
    assert.match(elements.clientStatus.textContent, /^Saved "Codex"/);
    assert.equal(elements.clientFormTitle.textContent, "Pair a new client");
    assert.equal(elements.clientName.value, "");
    assert.equal(elements.clientCalendars.checked, false);
    assert.deepEqual(page.checked("clientAccountList"), []);
  });

  it("shows rights that differ from the stored profile as custom", async () => {
    const page = load({ clients: [{ ...CLIENT, capabilities: ["mail.metadata"] }] });
    await page.load();
    await page.row().button("Edit").fire("click");
    assert.equal(page.elements.clientProfile.value, "custom");
    assert.deepEqual(page.checked("clientCapabilityList"), ["mail.metadata"]);
  });

  it("keeps the form after a refused change and reports disabled sending rules", async () => {
    let answer = { error: "Unknown account" };
    const page = load({ results: { updateClient: () => answer } });
    await page.load();
    await page.row().button("Edit").fire("click");
    await page.elements.createClientBtn.fire("click");
    assert.equal(page.elements.clientStatus.textContent, "Unknown account");
    assert.equal(page.elements.createClientBtn.textContent, "Save changes");
    answer = { client: CLIENT, filters: { disabled: [{ name: "Forward", account: "account1" }], conflicts: [] } };
    await page.elements.createClientBtn.fire("click");
    assert.match(page.elements.clientStatus.textContent, /Disabled automatic sending rules: "Forward" \(account1\)/);
  });

  it("keeps the entries when the list reloads, unless the edited client is gone", async () => {
    const clients = [CLIENT, { ...CLIENT, id: "3".repeat(32), name: "Other" }];
    const page = load({ clients });
    await page.load();
    await page.row(0).button("Edit").fire("click");
    page.elements.clientName.value = "Half-typed";
    page.elements.clientCalendars.checked = false;
    clients.splice(1, 1);
    const revoke = page.row(1).button("Revoke");
    await revoke.fire("click");
    await revoke.fire("click");
    assert.deepEqual(page.of("deleteClient"), [["3".repeat(32)]]);
    assert.equal(page.elements.clientName.value, "Half-typed");
    assert.equal(page.elements.clientCalendars.checked, false);
    assert.equal(page.elements.clientProfile.value, "read-only");
    assert.deepEqual(page.checked("clientAccountList"), ["account1"]);
    assert.equal(page.elements.createClientBtn.textContent, "Save changes");
    clients.length = 0;
    await page.load();
    assert.equal(page.elements.createClientBtn.textContent, "Pair client");
    assert.equal(page.elements.clientName.value, "");
  });

  it("pairs a new client after Cancel", async () => {
    const page = load();
    await page.load();
    await page.row().button("Edit").fire("click");
    await page.elements.cancelEditClientBtn.fire("click");
    page.elements.clientName.value = "New";
    await page.elements.createClientBtn.fire("click");
    assert.equal(page.of("createClient").length, 1);
    assert.deepEqual(plain(page.of("createClient")[0][0].capabilities), []);
    assert.equal(page.of("updateClient").length, 0);
    assert.equal(page.elements.clientToken.value, "t".repeat(64));
  });
});

describe("options: confirmations", () => {
  for (const [label, question, method] of [["Revoke", "Really revoke?", "deleteClient"], ["New token", "Replace the token?", "rotateClientToken"]]) {
    it(`${label} needs a second click`, async () => {
      const page = load();
      await page.load();
      const button = page.row().button(label);
      await button.fire("click", { detail: 1 });
      assert.equal(button.textContent, question);
      await button.fire("click", { detail: 2 });
      assert.equal(page.of(method).length, 0, "a double-click does not confirm");
      await button.fire("blur");
      assert.equal(button.textContent, label);
      await button.fire("click", { detail: 1 });
      assert.equal(page.of(method).length, 0, "leaving the button starts over");
      await button.fire("click", { detail: 1 });
      assert.deepEqual(page.of(method), [[CLIENT.id]]);
      assert.equal(button.disabled, false);
    });
  }

  it("reports an exception and stays usable", async () => {
    const page = load({ results: { deleteClient: () => { throw new Error("broken"); } } });
    await page.load();
    const button = page.row().button("Revoke");
    await button.fire("click");
    await button.fire("click");
    assert.equal(page.elements.clientStatus.textContent, "Error: broken");
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "Revoke");
  });
});

describe("options: attachment exports", () => {
  const settle = () => new Promise(resolve => setImmediate(resolve));

  it("shows the folder and deletes only after confirmation", async () => {
    let count = 2;
    const page = load({ results: {
      getAttachmentExports: () => ({ path: "/tmp/exports", count }),
      deleteAttachmentExports: () => { count = 0; return { deleted: 2, failed: 0 }; },
    } });
    await settle();
    const button = page.elements.deleteAttachmentExportsBtn;
    assert.equal(page.elements.attachmentExportInfo.textContent, "/tmp/exports (2 messages)");
    assert.equal(button.disabled, false);
    await button.fire("click");
    assert.equal(page.of("deleteAttachmentExports").length, 0);
    await button.fire("click");
    assert.equal(page.of("deleteAttachmentExports").length, 1);
    assert.equal(page.elements.attachmentExportStatus.textContent, "Deleted.");
    assert.equal(button.disabled, true, "nothing left to delete");
  });

  it("reports what could not be deleted", async () => {
    const page = load({ results: { deleteAttachmentExports: () => ({ deleted: 1, failed: 1 }) } });
    await settle();
    await page.elements.deleteAttachmentExportsBtn.fire("click");
    await page.elements.deleteAttachmentExportsBtn.fire("click");
    assert.match(page.elements.attachmentExportStatus.textContent, /Deleted 1; 1 could not be deleted/);
  });
});
