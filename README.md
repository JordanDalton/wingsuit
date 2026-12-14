![Wingsuit — An open-source alternative to Skydive](docs/assets/wingsuit.png)

**Wingsuit is an unofficial OpenAI SkyDive clone for macOS.** Control apps by voice or text from a single floating bar. Click the microphone once, speak naturally, and pause to let Wingsuit act. The mic stays on for your next instruction.

<p align="center">
  <a href="#start-from-source">Get started</a> ·
  <a href="#use-the-bar">Try a command</a> ·
  <a href="#change-the-model">Choose a model</a>
</p>

<p align="center">
  <a href="https://github.com/JordanDalton/wingsuit/raw/main/docs/assets/wingsuit-demo.mp4">
    <img src="docs/assets/demo.gif" width="672" alt="Animated demo of Wingsuit opening Calculator, clicking seven, then following “Now click eight” to display 78.">
  </a>
  <br>
  <a href="https://github.com/JordanDalton/wingsuit/raw/main/docs/assets/wingsuit-demo.mp4"><strong>Full demo with sound</strong></a> · 18 seconds · 1080p MP4
</p>

Wingsuit uses [Native Shell](https://nsh.dev/) for the panel, [Deepgram Voice Agent](https://developers.deepgram.com/reference/voice-agent/voice-agent) for conversation and tool selection, and [Agent Desktop](https://github.com/vercel-labs/agent-desktop) for macOS controls. This is an early macOS build. Stay present while it operates your apps.

## Start from source

You’ll need macOS 14 or later, [Native Shell](https://nsh.dev/docs/getting-started/) (`nsh`), Apple Command Line Tools (`swiftc`), Node.js with npm, and a Deepgram key with Voice Agent access. The development build uses Native Shell 0.8.1 and Agent Desktop 1.0.2.

```sh
git clone https://github.com/JordanDalton/wingsuit.git
cd wingsuit
npm install -g agent-desktop@1.0.2
./run --configure-agent
./run
```

Enter the Deepgram key at the hidden prompt. Wingsuit stores it in macOS Keychain. If you've already used `./run --configure` with Deepgram, the same key works.

- **Accessibility** lets Agent Desktop inspect and operate controls. In System Settings → Privacy & Security → Accessibility, enable the app launching Agent Desktop. For `./run` that's typically your terminal. For the Finder build it's Wingsuit. Run `agent-desktop permissions --guide` for the terminal setup. Relaunch after changing access.
- **Microphone** is requested when you start a voice session. Typed commands work without it.
- **Screen Recording** isn't needed for the accessibility tools in this build.

### If a click fails

When Agent Desktop reports an access error, Wingsuit checks the permission for the current session. A confirmed denial stops the session. Click **Fix Accessibility ↗** to open setup. The packaged build also selects the running copy of Wingsuit in Finder.

If Wingsuit is already enabled but still denied after a rebuild, quit Wingsuit, select the old entry in **Privacy & Security → Accessibility**, and remove it with the **−** button. Drag the selected `Wingsuit.app` from Finder into that list and enable it. Reopen the same copy and retry your command. Wingsuit never replays the blocked click. For `./run`, follow the guide for your terminal instead.

## Use the bar

Click the mic and wait for **Listening…**. Deepgram detects the end of each turn. The mic stays on when another app comes forward. Replies appear in the bar. Click the red square or press **Esc** with the bar focused to stop. A stop cancels pending work and cannot undo input already delivered.

For keyboard control, type in **Control computer** and press Return. Typed follow-ups share the same conversation until 60 seconds of inactivity. Starting voice begins a fresh conversation. Drag the blank area to move the bar. The × closes it.

Try requests like these in any app that exposes the necessary macOS controls.

| Goal | Example |
| --- | --- |
| Work across apps | “Open Finder, then bring Notes to the front.” |
| Select a control | “In Calculator click seven.” |
| Navigate an app | “Show the View menu in Finder.” |
| Enter text | “Type summer plans in the search field.” |
| Use a shortcut | “Open a new tab in Safari.” |
| Choose a browser | “Take me to example dot org in Chrome.” |
| Manage windows | “Minimize the Calculator window.” |

The agent can list windows, inspect controls and menus, operate a control, scroll, send shortcuts, and check the result. It uses the current window or an app you name. Some apps expose little accessibility information. Try the app's menu or a keyboard shortcut. Custom canvases, games, secure fields and other inaccessible targets may require manual input.

### Multiple cursors

<img src="docs/assets/gliding.png" align="right" width="128" alt="Wingsuit’s flying squirrel mascot">

Start with one task and Wingsuit defaults to cursor 1. You don't need to say a number. To keep two tasks separate, try “On cursor one, show Downloads in Finder. On cursor two, open a new tab in Safari.”

Wingsuit supports up to eight labeled Agent Desktop cursors in one session. Each keeps its own app context and control references. Actions run in order. The overlays share the Mac's actual windows and focus.

## Change the model

```sh
./run --models
WINGSUIT_THINK_PROVIDER=open_ai WINGSUIT_THINK_MODEL=gpt-4.1-mini ./run
```

The first command queries Deepgram's [Think Models catalog](https://developers.deepgram.com/reference/voice-agent/think-models). Use a provider and model ID from the same row that support function calling. The example shows the defaults. [Deepgram manages the model](https://developers.deepgram.com/docs/voice-agent-llm-models) using your Deepgram key. Both typed and spoken commands need Voice Agent access.

The default speech recognizer is Flux English. Use `WINGSUIT_MODEL=nova-3 ./run` to select another compatible Deepgram recognizer.

### Other speech providers

For an OpenAI-compatible transcription server, set the full endpoint and model name.

```sh
export WINGSUIT_TRANSCRIPTION_URL=http://127.0.0.1:8000/v1/audio/transcriptions
export WINGSUIT_MODEL=whisper-1
./run
```

If your endpoint needs a bearer token, run `./run --configure` after setting these variables. Custom keys are stored separately per URL. Remote services require HTTPS. The helper detects pauses locally, posts each utterance as multipart WAV `file` and `model`, and expects `{"text":"Open Notes"}`. The resulting text goes to Deepgram Voice Agent for reasoning. Run `unset WINGSUIT_TRANSCRIPTION_URL WINGSUIT_MODEL` to restore the defaults.

For another protocol, place a trusted executable named `wingsuit-voice` in its own directory and run `WINGSUIT_VOICE_DIR=/absolute/path/to/directory ./run`. The adapter controls the mic. Flush one JSON object per line to stdout.

1. Emit `{"ready":true,"continuous":true}` when ready.
2. Optionally emit `{"speech":true}` and `{"transcribing":true}` as speech starts and ends.
3. Emit `{"text":"Open Notes"}` for each utterance. Emit `{"retry":"Short message"}` for recoverable errors.
4. Stop on stdin EOF or SIGTERM. Emit `{"error":"Short message"}` and exit on failure.

Single-turn adapters can emit `{"ready":true}`, then `{"endpoint":true}` on a pause. Read `submit` and a newline on stdin, emit the transcript and exit successfully. Wingsuit restarts the adapter.

## Privacy and limits

By default the [Swift helper](voice/Agent.swift) streams microphone audio to Deepgram for the entire listening session, including pauses. A custom adapter changes where audio goes. Commands and tool results, including relevant window titles, accessibility labels and URLs, can reach Deepgram and its selected model provider. Labels themselves may contain private information. Avoid sensitive apps and stop listening when finished. Voice Agent usage can incur charges while connected.

Wingsuit requests Agent Desktop sessions with tracing disabled. There is no screenshot tool or arbitrary shell tool. Local code checks tool arguments and resolves control IDs against the latest snapshot for each cursor. The model can still misinterpret speech or on-screen content and send real input. Review consequential actions yourself.

## Build and check

```sh
./run --dev
./run --package
open target/Wingsuit.app
```

Use `--dev` for hot reload. Packaging bundles Native Shell, the Swift helper and Agent Desktop for the build machine's architecture. The app and ZIP in `target/` are ad hoc signed for local testing. Public distribution still needs Developer ID signing and notarization. Rebuilding can require granting Accessibility again. A standalone copy can configure its key with `Wingsuit.app/Contents/Resources/nsh/assets/@wingsuit/wingsuit-core --configure-agent`.

Run `node --test session.test.mjs` with Node 22.18+ for offline checks with simulated agent and desktop events. For a live check, type “Open Calculator and click seven.” Verify the digit in Calculator. Then start voice, ask for another digit, pause and give a follow-up without touching the bar. Stop and verify the mic indicator goes away.
