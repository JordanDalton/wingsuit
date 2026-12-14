import AVFoundation
import Foundation

private typealias Object = [String: Any]

func listModels() async throws {
    let endpoint = URL(string: "https://agent.deepgram.com/v1/agent/settings/think/models")!
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }
    let (data, response) = try await session.data(for: URLRequest(url: endpoint, timeoutInterval: 12))
    guard (response as? HTTPURLResponse)?.statusCode == 200,
          let body = try JSONSerialization.jsonObject(with: data) as? Object,
          let models = body["models"] as? [Object], !models.isEmpty
    else { throw VoiceError("Model list unavailable") }
    print("WINGSUIT_THINK_PROVIDER\tWINGSUIT_THINK_MODEL")
    for model in models {
        if let provider = model["provider"] as? String, let id = model["id"] as? String {
            print("\(provider)\t\(id)")
        }
    }
}

private func settings(_ config: Object, microphone: Bool) throws -> Object {
    guard let prompt = config["prompt"] as? String, let functions = config["functions"] as? [Object],
          !functions.isEmpty else { throw VoiceError("Invalid agent setup") }
    let env = ProcessInfo.processInfo.environment
    let model = microphone ? (env["WINGSUIT_MODEL"] ?? "flux-general-en") : "flux-general-en"
    let listen = ["type": "deepgram", "version": model.hasPrefix("flux-") ? "v2" : "v1", "model": model]
    let think: Object = [
        "provider": ["type": env["WINGSUIT_THINK_PROVIDER"] ?? "open_ai",
                     "model": env["WINGSUIT_THINK_MODEL"] ?? "gpt-4.1-mini"],
        "prompt": prompt, "functions": functions
    ]
    // Use the standard voice pipeline. Wingsuit renders replies in the bar
    // and discards synthesized audio so the mic never hears its own answer.
    return [
        "type": "Settings",
        "audio": ["input": ["encoding": "linear16", "sample_rate": 16000],
                  "output": ["encoding": "linear16", "sample_rate": 24000, "container": "none"]],
        "agent": ["language": "en", "listen": ["provider": listen], "think": think,
                  "speak": ["provider": ["type": "deepgram", "model": "aura-2-asteria-en"]]]
    ]
}

private enum Event {
    case server(String)
    case client(String)
    case audio(Data)
    case tick
}

private typealias Events = AsyncThrowingStream<Event, Error>

private func enqueue(_ event: Event, _ output: Events.Continuation) {
    if case .dropped = output.yield(event) {
        output.finish(throwing: VoiceError("Connection too slow"))
    }
}

private func startCapture(_ engine: AVAudioEngine, _ output: Events.Continuation) throws {
    let mic = engine.inputNode
    let input = mic.outputFormat(forBus: 0)
    guard input.sampleRate > 0, input.channelCount > 0,
          let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
          let converter = AVAudioConverter(from: input, to: format)
    else { throw VoiceError("Mic unavailable") }
    mic.installTap(onBus: 0, bufferSize: 1024, format: input) { buffer, _ in
        let size = AVAudioFrameCount(ceil(Double(buffer.frameLength) * 16000 / input.sampleRate)) + 32
        guard let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: size) else { return }
        var supplied = false
        var error: NSError?
        let result = converter.convert(to: pcm, error: &error) { _, status in
            if supplied {
                status.pointee = .noDataNow
                return nil
            }
            supplied = true
            status.pointee = .haveData
            return buffer
        }
        guard result != .error, let channel = pcm.int16ChannelData?[0] else {
            output.finish(throwing: VoiceError("Mic format changed"))
            return
        }
        if pcm.frameLength > 0 {
            enqueue(.audio(Data(bytes: channel, count: Int(pcm.frameLength) * 2)), output)
        }
    }
    do { try engine.start() } catch { throw VoiceError("Mic unavailable") }
}

private func decode(_ line: String) throws -> Object {
    guard let json = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object
    else { throw VoiceError("Invalid agent event") }
    return json
}

func converse(key: String) async throws {
    guard let line = readLine() else { return }
    let config = try decode(line)
    let mic = config["mic"] as? Bool == true
    let setup = try settings(config, microphone: mic)
    if mic {
        guard await AVCaptureDevice.requestAccess(for: .audio) else { throw VoiceError("Allow microphone access") }
    }
    let engine = mic ? AVAudioEngine() : nil
    let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)
    var request = URLRequest(url: URL(string: "wss://agent.deepgram.com/v1/agent/converse")!, timeoutInterval: 20)
    request.setValue("Token " + key, forHTTPHeaderField: "Authorization")
    let socket = session.webSocketTask(with: request)
    func send(_ message: Object) async throws {
        let bytes = try JSONSerialization.data(withJSONObject: message)
        try await socket.send(.string(String(decoding: bytes, as: UTF8.self)))
    }

    let (events, output) = Events.makeStream(bufferingPolicy: .bufferingOldest(100))
    DispatchQueue.global().async {
        while let command = readLine() { enqueue(.client(command), output) }
        // Never keep recording if the panel exits unexpectedly.
        exit(0)
    }
    socket.resume()
    let reader = Task {
        do {
            while !Task.isCancelled {
                if case .string(let text) = try await socket.receive() {
                    enqueue(.server(text), output)
                }
            }
        } catch {
            let code = (socket.response as? HTTPURLResponse)?.statusCode
            let issue = [401, 403].contains(code ?? 0) ? "Check Deepgram access" : "Deepgram disconnected"
            output.finish(throwing: VoiceError(issue))
        }
    }
    let timer = Task {
        while !Task.isCancelled {
            try await Task.sleep(nanoseconds: 5_000_000_000)
            enqueue(.tick, output)
        }
    }
    defer {
        engine?.stop()
        timer.cancel()
        reader.cancel()
        socket.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    var ready = false
    var ticks = 0
    for try await event in events {
        switch event {
        case .server(let text):
            let message = try decode(text)
            switch message["type"] as? String {
            case "Welcome":
                try await send(setup)
            case "SettingsApplied":
                guard !ready else { continue }
                if let engine { try startCapture(engine, output) }
                ready = true
                try emit(["ready": true])
            case "Error":
                // Avoid echoing credentials or user data from provider errors.
                let code = message["code"] as? String ?? "Agent error"
                throw VoiceError(ready ? code : "Check agent settings")
            case "FunctionCallRequest", "FunctionCallCancelled", "ConversationText",
                 "UserStartedSpeaking", "AgentThinking", "AgentAudioDone", "InjectionRefused":
                if ready { try emit(message) }
            default: break
            }
        case .client(let line):
            let message = try decode(line)
            guard ready, let type = message["type"] as? String,
                  ["InjectUserMessage", "FunctionCallResponse"].contains(type)
            else { throw VoiceError("Invalid agent request") }
            try await send(message)
        case .audio(let data):
            try await socket.send(.data(data))
        case .tick:
            ticks += 1
            if !ready && ticks >= 4 { throw VoiceError("Agent setup timed out") }
            if ready && !mic { try await send(["type": "KeepAlive"]) }
        }
    }
}
