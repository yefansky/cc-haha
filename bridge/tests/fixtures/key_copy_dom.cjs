/* Node VM + mock DOM contract checks. This is NOT a real browser clipboard test. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { script, scenario } = JSON.parse(fs.readFileSync(0, "utf8"));

async function run() {
  const secret = "cgk_fixtureIdentifier.fixtureFullSecret";
  const forbidden = [];
  const writes = [];
  const messages = [];
  const selections = [];
  const commands = [];
  let selected = false;
  let clicked;
  const deny = (name) => () => { forbidden.push(name); throw new Error("Forbidden capability: " + name); };
  const field = {
    value: secret,
    focus() {},
    select() {
      if (scenario === "selection_fails") throw new Error("selection denied");
      selected = true;
    },
    setSelectionRange(start, end) { selections.push([start, end]); },
  };
  const button = {
    disabled: false,
    addEventListener(event, listener) {
      assert.equal(event, "click");
      assert.equal(clicked, undefined, "Register a single click handler");
      clicked = listener;
    },
  };
  const status = {};
  Object.defineProperty(status, "textContent", {
    get: () => messages.at(-1) || "",
    set: value => messages.push(value),
  });
  for (const element of [field, button, status]) {
    Object.defineProperty(element, "innerHTML", { set: deny("innerHTML") });
  }
  const elements = { "access-key-value": field, "copy-access-key": button, "key-copy-status": status };
  const document = {
    getElementById(id) { assert.ok(id in elements, "Only the agreed DOM controls are used"); return elements[id]; },
    execCommand(command) {
      commands.push(command);
      assert.equal(command, "copy");
      if (scenario === "exec_throws") throw new Error("copy denied");
      // In selection_fails, this deliberately WOULD report success for a stale
      // selection. The implementation must never call it in that scenario.
      return scenario !== "all_fail";
    },
    createElement: deny("createElement"),
  };
  Object.defineProperty(document, "cookie", { get: deny("cookie read"), set: deny("cookie write") });
  const clipboard = {
    async writeText(value) {
      writes.push(value);
      if (scenario !== "api_success") throw new Error("clipboard denied");
    },
    read: deny("clipboard.read"), readText: deny("clipboard.readText"),
  };
  const navigator = {
    clipboard: scenario === "api_missing_fallback" ? undefined : clipboard,
    sendBeacon: deny("sendBeacon"),
  };
  const context = { document, navigator, isSecureContext: scenario !== "http_fallback" };
  context.window = context;
  for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Image", "Worker", "open"]) {
    context[name] = deny(name);
  }
  for (const name of ["localStorage", "sessionStorage", "indexedDB", "caches", "location", "console"]) {
    Object.defineProperty(context, name, { get: deny(name), set: deny(name) });
  }
  vm.createContext(context, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(script, context, { timeout: 1000 });
  assert.equal(typeof clicked, "function");
  assert.deepEqual(writes, [], "No clipboard write until the user clicks");
  assert.deepEqual(commands, [], "No legacy copy until the user clicks");
  assert.deepEqual(messages, [], "No success claim before user action");
  await clicked();
  assert.equal(button.disabled, false, "Allow retry after either success or failure");
  assert.equal(field.value, secret);
  assert.deepEqual(forbidden, [], "No network, storage, clipboard reads, logging or HTML sinks");
  assert.ok(messages.every(message => !message.includes(secret)), "Status must not echo the secret");
  const final = status.textContent;
  if (scenario === "api_success") {
    assert.deepEqual(writes, [secret]);
    assert.deepEqual(commands, []);
    assert.match(final, /已复制/);
  } else {
    assert.deepEqual(writes, ["http_fallback", "api_missing_fallback"].includes(scenario) ? [] : [secret]);
    assert.deepEqual(commands, scenario === "selection_fails" ? [] : ["copy"]);
    if (["all_fail", "exec_throws", "selection_fails"].includes(scenario)) {
      assert.doesNotMatch(final, /已复制/);
      assert.match(final, /Ctrl\+C/);
      assert.match(final, /手机.*长按/);
      if (scenario === "selection_fails") assert.match(final, /请选中/);
    } else {
      assert.match(final, /已复制/);
    }
    if (scenario !== "selection_fails") {
      assert.equal(selected, true);
      assert.deepEqual(selections.at(-1), [0, secret.length], "Select the full Key for legacy/manual copy");
    }
  }
  process.stdout.write(JSON.stringify({ scenario, passed: true, environment: "Node VM with mock DOM" }));
}
run().catch(error => { process.stderr.write(error.stack); process.exitCode = 1; });
