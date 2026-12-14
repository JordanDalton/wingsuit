import { signal } from "nsh";
import process, { spawn, type ChildProcess } from "process";
import { createDesktop, type Invoke, type Launch } from "./desktop";
import { functions, prompt } from "./agent";

const env = process.env;
const helper = (name: string) => env.WINGSUIT_DEV === "1" ? name : "asset:/@wingsuit/" + name;
const adapter = !!(env.WINGSUIT_VOICE_DIR || env.WINGSUIT_TRANSCRIPTION_URL);
const accessAction = "Fix Accessibility ↗";
const needsAccess = "Accessibility denied";
type Call = { id: string; name: string; arguments: string; client_side: boolean; thought_signature?: string };

// Check from the same app, binary and session that attempted the action.
// A grant for a different terminal or another build doesn't prove access here.
async function permissionError(args: string[], reason: string) {
  const scope = args[0] === "--session" ? args.slice(0, 4) : [];
  const command = args[scope.length];
  try {
    const { stdout } = await process.run(helper("agent-desktop"), [...scope, "permissions"], { timeoutMs: 5000 });
    const state = JSON.parse(stdout).data?.accessibility?.state;
    console.warn("Agent Desktop", command, reason, "Accessibility", state ?? "unknown");
    if (state === "denied" || state === "not_determined") return new Error(needsAccess);
    if (state === "granted") return new Error("Access on. " + command + " failed");
  } catch {
    console.warn("Agent Desktop", command, reason, "permission check failed");
  }
  return new Error("Check access for " + command);
}

export function createSession() {
  const voice = signal("");
  const status = signal("");
  const working = signal(false);
  const error = signal(false);
  let agent: ChildProcess | undefined;
  let mic: ChildProcess | undefined;
  let active: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let ending: Promise<void> = Promise.resolve();
  let closed = false;
  let desktop = createDesktop();
  let ready = false;
  let pending: string[] = [];

  function show(label: string, failed = false, duration = 0) {
    clearTimeout(timer);
    status.set(label);
    error.set(failed);
    if (duration) timer = setTimeout(() => show(""), duration);
  }

  // Keep replies legible in the single-line panel, including clarifications
  // where the important word may be at the end of the sentence.
  function reply(text: string) {
    const words = text.trim().split(/\s+/);
    const pages: string[] = [];
    let page = "";
    for (let word of words) {
      if (page && page.length + word.length >= 24) {
        pages.push(page);
        page = "";
      }
      while (word.length > 24) {
        pages.push(word.slice(0, 24));
        word = word.slice(24);
      }
      page += (page ? " " : "") + word;
    }
    if (page) pages.push(page);
    function advance() {
      show(pages.shift() ?? "", false, 3200);
      if (pages.length) {
        clearTimeout(timer);
        timer = setTimeout(advance, 1550);
      }
    }
    advance();
  }

  const invoke: Invoke = (args) => new Promise((resolve, reject) => {
    const cleanup = args[0] === "session" && args[1] === "end";
    const child = spawn(helper("agent-desktop"), args, { timeoutMs: cleanup ? 2500 : 18000 });
    if (!cleanup) active = child;
    let output = "";
    child.on("stdout", chunk => { output += chunk; });
    child.on("exit", ({ code, errorCode }) => {
      if (!cleanup && child !== active) return reject(new Error("Cancelled"));
      if (!cleanup) active = undefined;
      if (errorCode === "ETIMEDOUT") return reject(new Error("Desktop timed out. Check before retry"));
      try {
        const result = JSON.parse(output);
        if (code === 0 && result.ok) {
          return resolve(Array.isArray(result.data) ? { windows: result.data } : result.data ?? {});
        }
        const reason = result.error?.code ?? "";
        if (/PERMISSION|PERM_DENIED|ACCESSIBILITY|UNAUTHORIZED/.test(reason)) {
          void permissionError(args, reason).then(reject);
          return;
        }
        if (reason === "STALE_REF") return reject(new Error("Stale ID. Inspect again"));
        if (reason === "AMBIGUOUS_TARGET") return reject(new Error("Choose a specific window"));
        if (result.error?.message?.includes("Command host")) return reject(new Error("Agent Desktop unavailable"));
        const retry = result.error?.disposition?.retry;
        reject(new Error((reason || "Action failed") + (retry === "safe" ? "" : ". Verify before retry")));
      } catch {
        reject(new Error("Agent Desktop unavailable"));
      }
    });
  });

  function openTarget({ app, site }: Launch): Promise<void> {
    const args = app ? ["-a", app] : [];
    if (site) args.push(site.href);
    show(site ? site.host : "Opening " + app + "…");
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/open", args, { timeoutMs: 10000 });
      active = child;
      child.on("exit", ({ code }) => {
        if (active !== child) return reject(new Error("Cancelled"));
        active = undefined;
        if (code === 0) resolve();
        else reject(new Error("Can’t open " + (site?.host ?? app)));
      });
    });
  }

  function interrupt() {
    const child = active;
    active = undefined;
    child?.kill();
    desktop.invalidate();
  }

  function cancel() {
    clearTimeout(deadline);
    const children = [agent, mic];
    agent = mic = undefined;
    ready = false;
    pending = [];
    interrupt();
    for (const child of children) child?.kill();
    const old = desktop;
    desktop = createDesktop();
    ending = Promise.all([ending, old.end(invoke).catch(() => {
      console.warn("Could not end the Agent Desktop session");
    })]).then(() => {});
    working.set(false);
    voice.set("");
    show("");
  }

  function fail(message: string) {
    cancel();
    show(message, true, 4000);
  }

  function busyTurn() {
    clearTimeout(deadline);
    working.set(true);
    deadline = setTimeout(() => fail("Agent timed out"), 45000);
  }

  function send(message: object) {
    try { agent?.write(JSON.stringify(message) + "\n"); }
    catch { fail("Agent disconnected"); }
  }

  function pump() {
    if (!ready || working() || !pending.length) return;
    busyTurn();
    show("Thinking…");
    send({ type: "InjectUserMessage", content: pending.shift() });
  }

  function finish() {
    clearTimeout(deadline);
    working.set(false);
    if (!voice()) deadline = setTimeout(cancel, 60000);
    pump();
  }

  function enqueue(text: string) {
    if (!text.trim()) return;
    if (pending.length >= 4) return show("Command queue full", true, 1800);
    pending.push(text.trim());
    pump();
  }

  function startAdapter() {
    const child = env.WINGSUIT_VOICE_DIR
      ? spawn("wingsuit-voice", [], { lines: true, stdin: "pipe" })
      : spawn(helper("wingsuit-core"), ["--transcribe"], { lines: true, stdin: "pipe" });
    mic = child;
    let continuous = false;
    let submitted = false;
    let issue = "Voice unavailable";
    child.on("stdout", line => {
      if (mic !== child) return;
      try {
        const event = JSON.parse(line);
        if (event.ready) {
          continuous = event.continuous === true;
          voice.set("Listening…");
        }
        if (event.speech) {
          if (!working()) show("");
          voice.set("Hearing you…");
        }
        if (event.transcribing) voice.set("Transcribing…");
        if (!continuous && !submitted && event.endpoint) {
          submitted = true;
          voice.set("Transcribing…");
          child.write("submit\n");
          child.end();
        }
        if (typeof event.text === "string") {
          voice.set("Listening…");
          enqueue(event.text);
        }
        if (event.retry || event.silent) {
          voice.set("Listening…");
          if (event.retry) show(event.retry, true, 2400);
        }
        if (typeof event.error === "string") issue = event.error;
      } catch { fail("Invalid voice response"); }
    });
    child.on("exit", ({ code }) => {
      if (mic !== child) return;
      mic = undefined;
      if (!continuous && submitted && code === 0) {
        try { startAdapter(); } catch { fail("Voice adapter unavailable"); }
      } else fail(issue);
    });
  }

  function start(listen: boolean) {
    if (listen) voice.set("Connecting…");
    else working.set(true);
    show("Connecting…");
    clearTimeout(deadline);
    deadline = setTimeout(() => fail("Connection timed out"), 45000);
    const child = spawn(helper("wingsuit-core"), ["--agent"], { lines: true, stdin: "pipe" });
    agent = child;
    const seen = new Set<string>();
    const cancelled = new Set<string>();
    let running: string | undefined;
    let queue = Promise.resolve();
    let steps = 0;
    let replied = false;

    async function perform(call: Call) {
      const valid = () => agent === child && !cancelled.has(call.id);
      if (!valid()) return;
      if (++steps > 16) return fail("Step limit reached");
      running = call.id;
      busyTurn();
      let result: unknown;
      try {
        const args = JSON.parse(call.arguments);
        show((args.cursor > 1 ? "Cursor " + args.cursor + " · " : "") +
          (call.name === "inspect" ? "Looking…" : "Working…"));
        result = await desktop.execute(call.name, args, args => {
          if (!valid()) throw new Error("Cancelled");
          return invoke(args);
        }, target => {
          if (!valid()) throw new Error("Cancelled");
          return openTarget(target);
        });
      } catch (cause) {
        if (!valid()) return;
        const message = cause instanceof Error ? cause.message : "Action failed";
        if (message === needsAccess) {
          // End the blocked turn locally. The model cannot grant access or
          // safely replay the user's command after a settings change.
          cancel();
          show(accessAction, true, 12000);
          return;
        }
        show(message, true, 3000);
        result = { error: message };
      } finally {
        running = undefined;
      }
      if (valid()) send({
        type: "FunctionCallResponse", id: call.id, name: call.name,
        content: JSON.stringify(result), thought_signature: call.thought_signature,
      });
    }

    child.on("exit", () => { if (agent === child) fail("Agent disconnected"); });
    child.on("stdout", line => {
      if (agent !== child) return;
      try {
        const event = JSON.parse(line);
        if (event.error) return fail(event.error);
        if (event.ready) {
          ready = true;
          show("");
          if (listen && adapter) {
            voice.set("Starting microphone…");
            startAdapter();
          } else if (listen) voice.set("Listening…");
          return finish();
        }
        switch (event.type) {
          case "UserStartedSpeaking":
            show("");
            if (listen) voice.set("Hearing you…");
            break;
          case "ConversationText":
            if (event.role === "user") {
              steps = 0;
              replied = false;
              desktop.invalidate();
              if (listen) voice.set("Listening…");
              busyTurn();
              show(event.content);
            } else if (event.role === "assistant" && event.content) {
              replied = true;
              reply(event.content);
            }
            break;
          case "AgentThinking":
            busyTurn();
            if (!status()) show("Thinking…");
            break;
          case "FunctionCallRequest":
            for (const call of event.functions as Call[]) {
              if (!call.client_side || !call.id || seen.has(call.id)) continue;
              seen.add(call.id);
              queue = queue.then(() => perform(call)).catch(() => {
                if (agent === child) fail("Tool response failed");
              });
            }
            break;
          case "FunctionCallCancelled":
            for (const call of event.functions) {
              cancelled.add(call.id);
              if (running === call.id) interrupt();
            }
            break;
          case "InjectionRefused":
            show("Busy. Please repeat", true, 2200);
            finish();
            break;
          case "AgentAudioDone":
            if (!running) {
              if (!replied && !error()) show("");
              finish();
            }
            break;
        }
      } catch { fail("Invalid agent response"); }
    });
    send({ mic: listen && !adapter, functions, prompt });
  }

  function execute(text: string) {
    if (closed || !text.trim()) return;
    try {
      if (!agent) start(false);
      enqueue(text);
    } catch { fail("Agent unavailable"); }
  }

  function press() {
    if (closed) return;
    if (voice() || working()) return cancel();
    if (agent) cancel();
    try { start(true); } catch { fail("Agent unavailable"); }
  }

  function close() {
    if (!closed) { closed = true; cancel(); }
    return ending;
  }

  const needsSetup = () => status() === accessAction && error() && !agent;
  async function setupAccess() {
    if (!needsSetup()) return;
    show("");
    try {
      if (env.WINGSUIT_DEV === "1") {
        await process.run(helper("agent-desktop"), ["permissions", "--guide"]);
      } else {
        await process.run(helper("wingsuit-core"), ["--accessibility"]);
      }
    } catch { show("Open Privacy Settings", true, 3500); }
  }

  const busy = () => !!voice() || working();
  const message = () => status() || voice();
  const buttonLabel = () => voice() ? "Stop listening" : working() ? "Cancel" : "Start voice session";
  return { message, error, busy, buttonLabel, press, cancel, execute, close, needsSetup, setupAccess };
}
