import AppKit
import AVFoundation
import Foundation
import Security

struct VoiceError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

func emit(_ event: [String: Any]) throws {
    var line = try JSONSerialization.data(withJSONObject: event)
    line.append(10)
    try FileHandle.standardOutput.write(contentsOf: line)
}

// Credentials are scoped to the destination URL. Switching hosts never forwards
// the Deepgram key or a previous provider's token.
struct Provider {
    let endpoint: URL
    let model: String
    let deepgram: Bool

    init(agent: Bool = false) throws {
        let env = ProcessInfo.processInfo.environment
        let custom = agent ? nil : env["WINGSUIT_TRANSCRIPTION_URL"]
        guard let url = URL(string: custom ?? "https://api.deepgram.com/v1/listen"),
              let host = url.host, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(host))
        else { throw VoiceError("Invalid speech URL") }
        endpoint = url
        deepgram = custom == nil
        model = env["WINGSUIT_MODEL"] ?? (custom == nil ? "nova-3" : "whisper-1")
        guard !model.contains("\r"), !model.contains("\n") else { throw VoiceError("Invalid model name") }
    }

    private var keyQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "com.jordandalton.wingsuit",
            kSecAttrAccount as String: (deepgram ? "deepgram:" : "custom:") + endpoint.absoluteString
        ]
    }

    func configure() throws {
        guard let key = getpass("API key for \(endpoint.host ?? "speech provider"): "), key[0] != 0
        else { throw VoiceError("No API key entered") }
        let value = [kSecValueData as String: Data(String(cString: key).utf8)]
        let status = SecItemUpdate(keyQuery as CFDictionary, value as CFDictionary)
        if status == errSecItemNotFound {
            let item = keyQuery.merging(value) { _, new in new }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw VoiceError("Keychain write failed") }
        } else if status != errSecSuccess {
            throw VoiceError("Keychain update failed")
        }
        print("Saved in Keychain.")
    }

    func credential() throws -> String? {
        var query = keyQuery
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            if deepgram { throw VoiceError("Use ./run --configure") }
            return nil
        }
        guard status == errSecSuccess, let data = item as? Data, let key = String(data: data, encoding: .utf8)
        else { throw VoiceError("Keychain unavailable") }
        return key
    }

    func transcribe(_ wav: Data, key: String?) async throws -> String {
        var request = URLRequest(url: endpoint, timeoutInterval: 25)
        request.httpMethod = "POST"
        if let key {
            request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        }
        let boundary = UUID().uuidString
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        var body = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n\(model)\r\n".utf8)
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"command.wav\"\r\nContent-Type: audio/wav\r\n\r\n".utf8))
        body.append(wav)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        request.httpBody = body
        let session = URLSession(configuration: .ephemeral, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw VoiceError("Speech service offline") }
        guard (200..<300).contains(http.statusCode) else { throw VoiceError("Speech service \(http.statusCode)") }
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let text = json?["text"] as? String else { throw VoiceError("No transcript returned") }
        return text
    }
}

final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

// Follow the mic's background level in 20 ms windows. Require some sustained
// sound before a pause can finish a command, so a tap alone won't submit.
struct SpeechDetector {
    enum Event { case speech, finished }
    private var noise = 0.0015
    private var voiced = 0
    private var quiet = 0
    private var elapsed = 0
    private(set) var started = false

    mutating func observe(_ rms: Double) -> Event? {
        if started { elapsed += 1 }
        let threshold = max(0.003, noise * (started ? 2 : 3))
        if rms > threshold {
            voiced += 1
            quiet = 0
        } else {
            quiet += 1
            if !started && quiet > 5 { voiced = 0 }
        }
        if !started {
            noise += (rms - noise) * (rms > threshold ? 0.01 : 0.1)
            if voiced >= 7 {
                started = true
                return .speech
            }
        } else if quiet >= 43 || elapsed >= 1500 {
            self = SpeechDetector()
            return .finished
        }
        return nil
    }
}


private func wav(samples: Data, rate: UInt32) throws -> Data {
    guard !samples.isEmpty else { throw VoiceError("No audio captured") }
    var data = Data("RIFF".utf8)
    func number<T: FixedWidthInteger>(_ value: T) {
        withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
    }
    number(UInt32(samples.count + 36))
    data.append(Data("WAVEfmt ".utf8))
    number(UInt32(16))
    number(UInt16(1))
    number(UInt16(1))
    number(rate)
    number(rate * 2)
    number(UInt16(2))
    number(UInt16(16))
    data.append(Data("data".utf8))
    number(UInt32(samples.count))
    data.append(samples)
    return data
}

private enum CaptureEvent {
    case speech
    case command(Data)
}

// Only the audio tap touches this state. Keep half a second of pre-roll so
// onset detection doesn't cut off the first word or retain idle audio.
private final class Recorder: @unchecked Sendable {
    let output: AsyncThrowingStream<CaptureEvent, Error>.Continuation
    private var detector = SpeechDetector()
    private var samples = Data()
    private var power = 0.0
    private var count = 0

    init(_ output: AsyncThrowingStream<CaptureEvent, Error>.Continuation) {
        self.output = output
    }

    private func send(_ event: CaptureEvent) {
        if case .dropped = output.yield(event) {
            output.finish(throwing: VoiceError("Speech service too slow"))
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard let channel = buffer.floatChannelData?[0] else { return }
        let rate = Int(buffer.format.sampleRate)
        let window = rate / 50
        var pcm = [Int16]()
        pcm.reserveCapacity(Int(buffer.frameLength))
        for index in 0..<Int(buffer.frameLength) {
            let value = max(-1, min(1, channel[index * buffer.stride]))
            pcm.append(Int16(value * 32767).littleEndian)
            power += Double(value * value)
            count += 1
            if count == window {
                let event = detector.observe(sqrt(power / Double(count)))
                power = 0
                count = 0
                switch event {
                case .speech:
                    send(.speech)
                case .finished:
                    pcm.withUnsafeBytes { samples.append(contentsOf: $0) }
                    pcm.removeAll(keepingCapacity: true)
                    send(.command(samples))
                    samples = Data()
                case nil:
                    break
                }
            }
        }
        pcm.withUnsafeBytes { samples.append(contentsOf: $0) }
        if !detector.started && samples.count > rate {
            samples = Data(samples.suffix(rate))
        }
    }
}

func listen(_ provider: Provider, key: String?) async throws {
    guard await AVCaptureDevice.requestAccess(for: .audio) else {
        throw VoiceError("Allow microphone access")
    }
    let engine = AVAudioEngine()
    let mic = engine.inputNode
    let format = mic.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0, format.commonFormat == .pcmFormatFloat32
    else { throw VoiceError("Microphone unavailable") }

    let (events, output) = AsyncThrowingStream<CaptureEvent, Error>.makeStream(bufferingPolicy: .bufferingOldest(6))
    let recorder = Recorder(output)
    mic.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
        recorder.append(buffer)
    }
    try engine.start()
    defer {
        engine.stop()
        mic.removeTap(onBus: 0)
    }
    // Stop capture even if the app disappears without sending a stop request.
    DispatchQueue.global().async {
        _ = readLine()
        exit(0)
    }
    try emit(["ready": true, "continuous": true])
    for try await event in events {
        switch event {
        case .speech:
            try emit(["speech": true])
        case .command(let samples):
            try emit(["transcribing": true])
            let audio = try wav(samples: samples, rate: UInt32(format.sampleRate))
            do {
                let text = try await provider.transcribe(audio, key: key)
                try emit(["text": text])
            } catch is URLError {
                try emit(["retry": "Speech service offline"])
            }
        }
    }
}

do {
    switch CommandLine.arguments.dropFirst().first {
    case "--accessibility":
        // Reveal this exact build so a stale entry can be replaced manually.
        // Never change a privacy grant from the helper.
        var bundle = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        while bundle.pathExtension != "app" && bundle.path != "/" {
            bundle.deleteLastPathComponent()
        }
        if bundle.pathExtension == "app" {
            NSWorkspace.shared.activateFileViewerSelecting([bundle])
        }
        let settings = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!
        guard NSWorkspace.shared.open(settings) else { throw VoiceError("Open Privacy Settings") }
    case "--models":
        try await listModels()
    case "--configure":
        try Provider().configure()
    case "--configure-agent":
        try Provider(agent: true).configure()
    case "--agent":
        guard let key = try Provider(agent: true).credential() else { throw VoiceError("Use ./run --configure") }
        try await converse(key: key)
    case "--transcribe":
        let provider = try Provider()
        guard !provider.deepgram else { throw VoiceError("Missing speech URL") }
        try await listen(provider, key: provider.credential())
    default: throw VoiceError("Unknown helper mode")
    }
} catch {
    let fallback = error is URLError ? "Deepgram offline" : "Voice unavailable"
    try? emit(["error": (error as? VoiceError)?.message ?? fallback])
    exit(1)
}
