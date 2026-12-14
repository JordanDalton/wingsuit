import { Canvas, cleanup, keymap, mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Application, currentWindow, displays, Window } from "nsh/desktop";
import { createSession } from "./session";

const gray = "#8b8b8b";
const size = { width: 250, height: 44 };

function Microphone() {
  return (
    <Canvas
      style={{ width: 16, height: 16, pointerEvents: "none" }}
      draw={(ctx) => {
        ctx.strokeStyle = gray;
        ctx.lineWidth = 1.25;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.roundRect(5.25, 1.5, 5.5, 8, 2.75);
        ctx.moveTo(3, 9.5);
        ctx.bezierCurveTo(4.4, 13.6, 11.6, 13.6, 13, 9.5);
        ctx.moveTo(8, 12.65);
        ctx.lineTo(8, 14.5);
        ctx.stroke();
      }}
    />
  );
}

function CloseButton(props: { close: () => void }) {
  return (
    <View
      role="button"
      accessibilityLabel="Close Wingsuit"
      onPress={props.close}
      style={{
        position: "absolute", top: 1, left: 3.5, width: 20, height: 20,
        borderRadius: 10, borderWidth: 1, borderColor: "#ffffff",
        backgroundColor: "#f5f6f4", alignItems: "center", justifyContent: "center",
        cursor: "pointer",
      }}
      hoverStyle={{ backgroundColor: "#e8e9e7" }}
      activeStyle={{ backgroundColor: "#d9dad8" }}
    >
      <Canvas
        style={{ width: 10, height: 10, pointerEvents: "none" }}
        draw={(ctx) => {
          ctx.strokeStyle = gray;
          ctx.lineWidth = 1.15;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(1.6, 1.6);
          ctx.lineTo(8.4, 8.4);
          ctx.moveTo(1.6, 8.4);
          ctx.lineTo(8.4, 1.6);
          ctx.stroke();
        }}
      />
    </View>
  );
}

function ControlBar() {
  const panel = currentWindow();
  const command = signal("");
  const session = createSession();
  const close = () => {
    panel.hide();
    void session.close().then(() => panel.close());
  };
  cleanup(Application.on("quit", session.close));
  cleanup(() => { void session.close(); });
  keymap.bind("escape", () => {
    if (session.busy()) session.cancel();
    else if (command()) command.set("");
    else close();
  }, { when: "always" });

  const submit = (text: string) => {
    if (!text.trim() || session.busy()) return;
    command.set("");
    session.execute(text);
  };

  return (
    <View style={{ flex: 1 }}>
      <View
        desktop={{ windowDrag: true }}
        style={{
          position: "absolute", top: 6, left: 8.5, height: 36, width: 240,
          borderRadius: 18, backgroundColor: "#ffffff", flexDirection: "row",
          alignItems: "center", paddingLeft: 14, paddingRight: 4,
        }}
      >
        <If when={!session.message()}>
          <Input
            accessibilityLabel="Control computer"
            placeholder="Control computer"
            autoCorrect={false}
            value={command()}
            onChange={({ value }) => command.set(value)}
            onSubmit={({ text }) => submit(text)}
            style={{
              width: command() ? 190 : 134, height: 30, padding: 0,
              fontSize: 13, fontWeight: "500", color: "#252529",
              placeholderColor: gray, textAlignVertical: "center",
            }}
          />
        </If>
        <If when={session.needsSetup()}>
          <View role="button" accessibilityLabel="Open Accessibility settings" onPress={() => void session.setupAccess()}
            style={{ height: 32, justifyContent: "center", cursor: "pointer" }}>
            <Text style={{ fontSize: 13, fontWeight: "500", color: "#ac3d32" }}>{session.message()}</Text>
          </View>
        </If>
        <If when={!!session.message() && !session.needsSetup()}>
          <Text
            accessibilityLiveRegion="polite"
            style={{ maxWidth: 190, numberOfLines: 1, fontSize: 13, fontWeight: "500", color: session.error() ? "#ac3d32" : gray }}
          >{session.message()}</Text>
        </If>
        <View style={{ flex: 1 }} />
        <View
          role="button"
          accessibilityLabel={session.buttonLabel()}
          onPress={session.press}
          style={{
            width: 28, height: 28, borderRadius: 14, alignItems: "center",
            justifyContent: "center", cursor: "pointer",
          }}
          hoverStyle={{ backgroundColor: "#f4f4f5" }}
          activeStyle={{ backgroundColor: "#ebebed" }}
        >
          <If when={!session.busy()}><Microphone /></If>
          <If when={session.busy()}>
            <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: "#d64b41" }} />
          </If>
        </View>
      </View>
      <CloseButton close={close} />
    </View>
  );
}

function App() {
  Application.setQuitMode("lastWindowClosed");
  const screen = displays().find((display) => display.primary)?.visibleBounds;
  const position = screen && {
    x: Math.round(screen.origin.x + (screen.size.width - size.width) / 2),
    y: screen.origin.y + screen.size.height - size.height - 18,
  };
  return (
    <Window
      id="main" title="Wingsuit" kind="panel" frame="none" level="floating"
      transparent shadow workspaces="all" resizable={false}
      defaultSize={size} defaultPosition={position ?? "center"}
    >
      {ControlBar}
    </Window>
  );
}

mount(App);
