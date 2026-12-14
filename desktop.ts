import { functions } from "./agent";

type Node = {
  name?: string;
  title?: string;
  description?: string;
  role?: string;
  ref_id?: string;
  available_actions?: string[];
  children?: Node[];
};
type DesktopWindow = { id: string; app_name: string; title?: string; is_focused: boolean };
export type Invoke = (args: string[]) => Promise<{
  session_id?: string;
  windows?: DesktopWindow[];
  tree?: Node;
  complete?: boolean;
  disposition?: { delivery?: string; retry?: string };
}>;
export type Launch = { app: string; site?: undefined } | { app?: string; site: URL };
type Args = Record<string, unknown>;
type Cursor = { app?: string; refs: Map<string, string>; windows: Set<string> };

const colors = ["#3276ef", "#df556a", "#08a184", "#a16de5", "#ef942d", "#10a5c5", "#cb4997", "#7b9f2d"];
const browsers = new Map([
  ["chrome", "Google Chrome"], ["google chrome", "Google Chrome"], ["safari", "Safari"],
  ["firefox", "Firefox"], ["arc", "Arc"], ["edge", "Microsoft Edge"], ["microsoft edge", "Microsoft Edge"],
  ["brave", "Brave Browser"], ["brave browser", "Brave Browser"], ["zen", "Zen"], ["vivaldi", "Vivaldi"],
]);
const ownApps = new Set(["wingsuit", "nsh-macos-app", "nsh-macos-host"]);

function field(value: unknown, max = 100) {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw new Error("Invalid tool argument");
  }
  return value;
}

function appName(value: unknown) {
  const name = field(value).trim();
  if (/^-|[\/\\:\x00-\x1f]/.test(name) || ownApps.has(name.toLowerCase())) throw new Error("Invalid app name");
  return browsers.get(name.toLowerCase()) ?? name;
}

function address(value: unknown) {
  const raw = field(value, 2048);
  const site = URL.parse(raw.includes("://") ? raw : "https://" + raw);
  if (!site || !["https:", "http:"].includes(site.protocol) || site.username || site.password ||
      !site.hostname || /[\s\\\x00-\x1f]/.test(raw)) throw new Error("Invalid web address");
  return site;
}

// Validate enum arguments against the very same schema advertised to Think.
// No model output ever selects a binary, CLI flag or raw desktop reference.
function validate(name: string, args: Args) {
  const tool = functions.find(t => t.name === name);
  if (!tool || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("Unknown tool");
  const schema: Record<string, any> = tool.parameters.properties;
  for (const key of tool.parameters.required) if (!Object.hasOwn(args, key)) throw new Error("Missing " + key);
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema, key)) throw new Error("Unexpected argument");
    const spec = schema[key];
    if (spec.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < spec.minimum || value > spec.maximum)
        throw new Error("Invalid " + key);
    } else if (typeof value !== "string" || (spec.enum && !spec.enum.includes(value))) {
      throw new Error("Invalid " + key);
    }
  }
}

export function createDesktop() {
  let sessionId: string | undefined;
  let serial = 0;
  const configured = new Set<number>();
  const contexts = new Map<number, Cursor>();

  function invalidate() {
    for (const context of contexts.values()) context.refs.clear();
  }

  async function execute(name: string, args: Args, invoke: Invoke, open: (launch: Launch) => Promise<void>) {
    validate(name, args);
    const cursor = Number(args.cursor ?? 1);
    const context: Cursor = contexts.get(cursor) ?? { refs: new Map(), windows: new Set() };
    contexts.set(cursor, context);
    const app = args.app ? appName(args.app) : undefined;
    if (name === "open_app" || name === "open_site") {
      context.refs.clear();
      const target: Launch = name === "open_app" ? { app: appName(args.app) } : {
        site: address(args.url), app: browsers.get(String(args.browser || context.app || "").toLowerCase()),
      };
      if (args.browser && !target.app) throw new Error("Unknown browser. Use app shortcuts");
      await open(target);
      context.app = target.app;
      return { requested: target.site?.href ?? target.app, app: target.app ?? "default browser" };
    }

    if (!sessionId) {
      const session = await invoke(["session", "start", "--name", "Wingsuit", "--no-trace", "--cursor", "--multi-agent"]);
      if (!session.session_id) throw new Error("No desktop session");
      sessionId = session.session_id;
    }
    const scope = ["--session", sessionId, "--agent-id", "cursor-" + cursor];
    const run = (args: string[]) => invoke([...scope, ...args]);
    if (!configured.has(cursor)) {
      const color = colors[cursor - 1];
      await run(["cursor-overlay", "enable", "--label", "Cursor " + cursor, "--fill", color, "--accent", color, "--rim", "#ffffff"]);
      configured.add(cursor);
    }

    if (name === "control") {
      const ref = context.refs.get(field(args.id));
      if (!ref) throw new Error("Inspect again for fresh IDs");
      const action = field(args.action);
      const command = [action];
      if (action === "scroll") command.push("--direction", String(args.direction ?? "down"), "--amount", "3");
      command.push("--", ref);
      if (action === "type" || action === "select") command.push(field(args.text, 2000));
      context.refs.clear();
      const result = await run(command);
      return { action, disposition: result?.disposition, next: "Inspect to verify" };
    }

    const { windows = [] } = await run(["list-windows", ...(app ? ["--app=" + app] : [])]);
    const visible = windows.filter(w => w.id && w.app_name && !ownApps.has(w.app_name.toLowerCase()));
    if (name === "list_windows") {
      const page = visible.slice(0, 40);
      context.windows = new Set(page.map(w => w.id));
      return page.map(w => ({ windowId: w.id, app: w.app_name, title: w.title?.slice(0, 80), focused: w.is_focused }));
    }
    const id = args.windowId;
    const match = (w: DesktopWindow, target?: string) => w.app_name.toLowerCase() === target?.toLowerCase();
    const candidates = id ? visible.filter(w => context.windows.has(w.id) && w.id === id) :
      app ? visible.filter(w => match(w, app)) : visible;
    const focused = candidates.find(w => w.is_focused);
    const fallback = candidates.filter(w => match(w, context.app));
    const window = focused ?? (candidates.length === 1 && (app || id) ? candidates[0] :
      fallback.length === 1 ? fallback[0] : undefined);
    if (!window) throw new Error("List windows and choose a windowId");
    context.app = window.app_name;
    const selector = "--window-id=" + window.id;
    context.refs.clear();
    if (name === "window_action") {
      const result = await run([field(args.action), selector]);
      return { app: context.app, action: args.action, disposition: result?.disposition };
    }
    if (name === "press") {
      const keys = field(args.keys).toLowerCase();
      if (!/^(?:(?:cmd|ctrl|shift|alt)\+){0,4}(?:[a-z0-9.,/=\[\]-]|f(?:[1-9]|1[0-2])|space|tab|return|escape|delete|up|down|left|right|home|end|pageup|pagedown)$/.test(keys))
        throw new Error("Invalid shortcut");
      const result = await run(["press", selector, "--", keys]);
      return { app: context.app, keys, disposition: result?.disposition, next: "Inspect to verify" };
    }
    if (name !== "inspect") throw new Error("Unknown action");
    const surface = String(args.surface ?? "window");
    const snapshot = await run(["snapshot", selector, "--surface", surface, "-i", "--compact",
      "--max-depth", "30", "--timeout-ms", "12000"]);
    if (!snapshot.tree) throw new Error("No accessible controls");
    const filter = String(args.filter ?? "").toLowerCase();
    const offset = Number(args.offset ?? 0);
    const controls: unknown[][] = [];
    let count = 0;
    function visit(node: Node) {
      const label = [node.name, node.title, node.description].find(s => typeof s === "string" && s.trim()) ?? "";
      const role = node.role ?? "";
      if (/password|securetext/i.test(role)) return;
      if (node.ref_id && label.toLowerCase().includes(filter) && count++ >= offset && controls.length < 48) {
        const key = "c" + (++serial);
        context.refs.set(key, node.ref_id);
        controls.push([key, role, label.slice(0, 90), node.available_actions?.slice(0, 6)]);
      }
      node.children?.forEach(visit);
    }
    visit(snapshot.tree);
    const next = offset + controls.length;
    return { app: context.app, title: window.title?.slice(0, 90), controls,
      incomplete: snapshot.complete === false, nextOffset: next < count ? next : undefined };
  }

  async function end(invoke: Invoke) {
    const id = sessionId;
    sessionId = undefined;
    configured.clear();
    contexts.clear();
    if (id) await invoke(["session", "end", id]);
  }

  return { execute, end, invalidate };
}
