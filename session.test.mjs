import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";

// Exercise the real session and tool dispatch with fake Native Shell bindings.
// No credentials, network requests, microphone access or desktop input.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "nsh" || specifier === "process") return { url: "mock:" + specifier, shortCircuit: true };
    if (["./agent", "./desktop"].includes(specifier)) specifier += ".ts";
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("mock:")) return next(url, context);
    const source = url === "mock:nsh"
      ? "export function signal(v) { const f = () => v; f.set = x => { v = x }; return f }"
      : "export default { env: {}, run: (...args) => globalThis.fakeRun(...args) }; export const spawn = (...args) => globalThis.fakeSpawn(...args)";
    return { source, format: "module", shortCircuit: true };
  },
});
const { createSession } = await import("./session.ts");
hooks.deregister();

function setup(t, access) {
  const children = [];
  const output = [];
  let hold;
  globalThis.fakeRun = async (name, args) => {
    children.push({ name, args });
    return { stdout: JSON.stringify({ data: { accessibility: { state: access } } }) };
  };
  globalThis.fakeSpawn = (name, args) => {
    const child = Object.assign(new EventEmitter(), {
      name, args, write: text => output.push(JSON.parse(text)),
      kill() { this.killed = true; this.emit("exit", { code: null }); },
      event(event) { this.emit("stdout", JSON.stringify(event)); },
    });
    children.push(child);
    if (args[0] !== "--agent" && !args.includes(hold)) queueMicrotask(() => {
      if (access && args.includes("list-windows")) {
        child.event({ ok: false, error: { code: "PERMISSION_DENIED" } });
        child.emit("exit", { code: 1 });
        return;
      }
      let data = {};
      if (args.includes("start")) data = { session_id: "session-1" };
      if (args.includes("list-windows")) data = [{ id: "w-7", app_name: "Google Chrome", is_focused: true }];
      if (args.includes("snapshot")) data = { tree: { children: [
        { role: "button", name: "Open Jordan profile", ref_id: "@s123:e4", available_actions: ["Click"] },
        { role: "button", name: "More actions for Jordan", ref_id: "@s123:e5", available_actions: ["Click"] },
        { role: "SecureTextField", name: "Secret", ref_id: "@s123:e6" },
      ] } };
      child.event({ ok: true, data });
      child.emit("exit", { code: 0 });
    });
    return child;
  };
  const session = createSession();
  t.after(() => session.close());
  let counter = 0;
  const event = payload => children[0].event(payload);
  async function call(name, args = {}, id = String(++counter)) {
    event({ type: "FunctionCallRequest", functions: [{ id, name, arguments: JSON.stringify(args), client_side: true }] });
    await setImmediate();
    const reply = output.find(x => x.id === id);
    return reply && JSON.parse(reply.content);
  }
  return { session, children, event, call, output, hold: arg => { hold = arg; } };
}

test("voice stays connected across launches, profile selection and spoken domain navigation", async t => {
  const { session, children, event, call, output } = setup(t);
  session.press();
  assert.equal(output[0].mic, true);
  assert.ok(output[0].functions.every(f => f.defer_until_eot));
  event({ ready: true });
  await call("open_app", { app: "Google Chrome" });
  event({ type: "AgentAudioDone" });
  assert.equal(session.message(), "Listening…");
  event({ type: "ConversationText", role: "user", content: "Click on Jordan" });
  const view = await call("inspect");
  assert.equal(view.controls.length, 2);
  const id = view.controls.find(c => c[2] === "Open Jordan profile")[0];
  await call("control", { action: "click", id }, "click-1");
  await call("control", { action: "click", id }, "click-1");
  const clicks = children.filter(c => c.args.includes("click"));
  assert.equal(clicks.length, 1);
  assert.deepEqual(clicks[0].args, ["--session", "session-1", "--agent-id", "cursor-1", "click", "--", "@s123:e4"]);
  assert.ok((await call("control", { action: "click", id })).error);
  await call("open_site", { url: "https://jordandalton.com" });
  assert.deepEqual(children.at(-1).args, ["-a", "Google Chrome", "https://jordandalton.com/"]);
  assert.equal(children[0].killed, undefined);
  session.press();
  assert.equal(children[0].killed, true);
  assert.equal(session.busy(), false);
  assert.deepEqual(children.at(-1).args, ["session", "end", "session-1"]);
});

test("typed input waits for settings and never requests a microphone", async t => {
  const { session, event, output, children } = setup(t);
  session.execute("Bring up my browser");
  assert.equal(output[0].mic, false);
  assert.equal(output.length, 1);
  event({ ready: true });
  assert.deepEqual(output[1], { type: "InjectUserMessage", content: "Bring up my browser" });
  event({ type: "AgentAudioDone" });
  session.execute("And now Safari");
  assert.equal(children.length, 1);
  assert.equal(output[2].content, "And now Safari");
});

test("cursor references are isolated, invalid tools and unsafe targets never execute", async t => {
  const { session, event, call, children } = setup(t);
  session.press();
  event({ ready: true });
  const view = await call("inspect", { cursor: 2 });
  const id = view.controls[0][0];
  assert.ok((await call("control", { id, action: "click", cursor: 1 })).error);
  const count = children.length;
  for (const [name, args] of [
    ["open_app", { app: "-a" }], ["open_app", { app: "/bin/sh" }],
    ["open_site", { url: "file:///etc/passwd" }], ["open_site", { url: "https://user:password@example.org" }],
    ["control", { action: "shell", id }], ["inspect", { cursor: 9 }], ["run", { cmd: "exit" }],
  ]) assert.ok((await call(name, args)).error);
  assert.equal(children.length, count);
  await call("control", { id, action: "click", cursor: 2 });
  assert.equal(children.at(-1).args[3], "cursor-2");
});

test("barge-in kills in-flight work and suppresses cancelled replies", async t => {
  const { session, event, call, output, hold, children } = setup(t);
  session.press();
  event({ ready: true });
  hold("snapshot");
  await call("inspect", {}, "a");
  event({ type: "FunctionCallCancelled", functions: [{ id: "a" }] });
  await setImmediate();
  assert.equal(children.at(-1).killed, true);
  assert.equal(output.length, 1);
});

test("menus, window management, key combos and text use scoped arguments", async t => {
  const { session, event, call, children } = setup(t);
  session.press();
  event({ ready: true });
  assert.ok((await call("window_action", { action: "maximize", windowId: "w-7" })).error);
  const [window] = await call("list_windows");
  const windowId = window.windowId;
  await call("window_action", { action: "maximize", windowId });
  assert.deepEqual(children.at(-1).args.slice(-2), ["maximize", "--window-id=w-7"]);
  await call("inspect", { windowId, surface: "menubar" });
  assert.ok(children.at(-1).args.includes("menubar"));
  await call("press", { windowId, keys: "cmd+l" });
  assert.deepEqual(children.at(-1).args.slice(-4), ["press", "--window-id=w-7", "--", "cmd+l"]);
  const { controls } = await call("inspect", { windowId });
  const text = "--force $(example)";
  await call("control", { id: controls[0][0], action: "type", text });
  assert.deepEqual(children.at(-1).args.slice(-4), ["type", "--", "@s123:e4", text]);
});

test("stopping while connecting drops a delayed response and queued text", async t => {
  const { session, children, event, output } = setup(t);
  session.execute("Open Calendar");
  session.cancel();
  event({ ready: true });
  event({ type: "ConversationText", role: "assistant", content: "Late reply" });
  assert.equal(session.message(), "");
  assert.equal(output.length, 1);
  assert.equal(children[0].killed, true);
});

test("a verified denial stops the session and offers local setup without replay", async t => {
  const { session, children, call, event } = setup(t, "denied");
  session.press();
  event({ ready: true });
  await call("inspect");
  assert.equal(session.needsSetup(), true);
  assert.equal(session.busy(), false);
  assert.deepEqual(children.find(c => c.args.includes("permissions")).args,
    ["--session", "session-1", "--agent-id", "cursor-1", "permissions"]);
  await session.setupAccess();
  assert.deepEqual(children.at(-1).args, ["--accessibility"]);
  assert.equal(children.filter(c => c.args.includes("list-windows")).length, 1);
});

test("a different permission error does not send users back to Accessibility", async t => {
  const { session, call, event } = setup(t, "granted");
  session.press();
  event({ ready: true });
  const result = await call("inspect");
  assert.equal(session.needsSetup(), false);
  assert.match(result.error, /list-windows failed/);
});
