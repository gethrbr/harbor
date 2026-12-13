// harbor-dictation: turns speech into text for the reply box on the Threads page.
//
// The desktop app (src/dictation.ts) starts this program once and keeps it while
// it runs. They talk in JSON, one object per line.
//
//   The app writes          {"cmd":"start","locale":"he-IL"} | {"cmd":"stop"} | {"cmd":"cancel"}
//                           ("locale" is optional: without it, the first language below)
//   This program writes     {"type":"ready","available":true,"locale":"en-US","language":"English",
//                            "onDevice":true,"keyboard":"he","languages":[{"locale":"he-IL",
//                            "name":"Hebrew","native":"עברית","onDevice":false}, ...]}
//                           {"type":"keyboard","language":"he"}   the keyboard's input source changed
//                           {"type":"listening"}
//                           {"type":"level","level":0.42}
//                           {"type":"partial","text":"..."}
//                           {"type":"final","text":"..."}
//                           {"type":"error","code":"microphone-denied","message":"..."}
//                           {"type":"end"}
//
// "ready" comes first and asks for nothing. Only "start" can make macOS show its
// microphone and speech recognition prompts. When the app closes its end of the
// pipe, any listening stops and the program exits.
//
// Built on Apple's Speech and AVFoundation frameworks: AVAudioEngine taps the
// microphone, SFSpeechAudioBufferRecognitionRequest streams the audio, and
// SFSpeechRecognizer reports the words as they firm up. Recognition stays on
// this Mac whenever the language has an on-device model.

import AVFoundation
import Carbon
import Foundation
import Speech

// MARK: Wire format

enum Command {
  case start(locale: String?)
  case stop
  case cancel

  init?(name: String, fields: [String: Any]) {
    switch name {
    case "start": self = .start(locale: fields["locale"] as? String)
    case "stop": self = .stop
    case "cancel": self = .cancel
    default: return nil
    }
  }
}

/// One language the recognizer offers here.
struct Language: Encodable {
  let locale: String
  /// In the person's own language: "Hebrew".
  let name: String
  /// In itself: "עברית".
  let native: String
  let onDevice: Bool
}

struct Reply: Encodable {
  let type: String
  var available: Bool?
  var locale: String?
  var language: String?
  var onDevice: Bool?
  var level: Double?
  var text: String?
  var code: String?
  var message: String?
  var keyboard: String?
  var languages: [Language]?

  static func plain(_ type: String) -> Reply { Reply(type: type) }
  static func words(_ type: String, _ text: String) -> Reply { Reply(type: type, text: text) }
  static func failure(_ code: String, _ message: String) -> Reply {
    Reply(type: "error", code: code, message: message)
  }
}

final class Wire {
  private let encoder = JSONEncoder()
  private let queue = DispatchQueue(label: "harbor.dictation.wire")

  func post(_ reply: Reply) {
    guard let body = try? encoder.encode(reply) else { return }
    queue.sync {
      FileHandle.standardOutput.write(body + Data([0x0A]))
    }
  }

  /// Reads commands on a background thread and hands each to `handle` on the main queue.
  func readCommands(_ handle: @escaping (Command) -> Void, closed: @escaping () -> Void) {
    Thread.detachNewThread {
      while let line = readLine() {
        let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
        guard let fields = object, let name = fields["cmd"] as? String else { continue }
        guard let command = Command(name: name, fields: fields) else {
          self.post(.failure("unknown-command", "Unknown command: \(name)"))
          continue
        }
        DispatchQueue.main.async { handle(command) }
      }
      DispatchQueue.main.async(execute: closed)
    }
  }
}

// MARK: Language

/// The languages to offer, the person's own first, and the recognizer for each.
enum Languages {
  /// The region a language's main model is for, used when the person's region has none.
  private static let mainRegion = ["en": "US", "es": "ES", "pt": "BR", "zh": "CN", "ar": "SA", "he": "IL"]

  static func parts(_ identifier: String) -> (language: String, region: String?) {
    let pieces = identifier.replacingOccurrences(of: "_", with: "-").split(separator: "-").map(String.init)
    var language = pieces.first?.lowercased() ?? ""
    if language == "iw" { language = "he" }
    let region = pieces.count > 1 ? pieces.last?.uppercased() : nil
    return (language, region)
  }

  static func tag(_ locale: Locale) -> String {
    locale.identifier.replacingOccurrences(of: "_", with: "-")
  }

  /// The language of the keyboard's input source now: "he" for the Hebrew keyboard.
  static func keyboard() -> String? {
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else { return nil }
    return languagesOf(source).first
  }

  /// The languages of every keyboard the person can switch to, in the menu's order.
  private static func keyboards() -> [String] {
    let filter = [
      kTISPropertyInputSourceCategory as String: kTISCategoryKeyboardInputSource as String,
      kTISPropertyInputSourceIsSelectCapable as String: true,
    ] as CFDictionary
    guard let list = TISCreateInputSourceList(filter, false)?.takeRetainedValue() as? [TISInputSource] else {
      return []
    }
    return list.flatMap(languagesOf)
  }

  private static func languagesOf(_ source: TISInputSource) -> [String] {
    guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceLanguages) else { return [] }
    let codes = Unmanaged<CFArray>.fromOpaque(raw).takeUnretainedValue() as? [String] ?? []
    return codes.map { parts($0).language }
  }

  /// The person's languages, most wanted first: the keyboard in use, the system's, the other keyboards.
  private static func wanted() -> [(language: String, region: String?)] {
    let home = parts(Locale.current.identifier).region
    var seen = Set<String>()
    var order: [(language: String, region: String?)] = []
    let ids = [keyboard()].compactMap { $0 } + Locale.preferredLanguages + [Locale.current.identifier] + keyboards()
    for id in ids {
      let want = parts(id)
      if want.language.isEmpty || !seen.insert(want.language).inserted { continue }
      order.append((want.language, want.region ?? home))
    }
    return order
  }

  /// One recognizer per language: on this Mac first, then the person's region, then the main one.
  private static func best(_ language: String, region: String?, among offered: [Locale]) -> SFSpeechRecognizer? {
    let ranked = offered.compactMap { locale -> (SFSpeechRecognizer, Int)? in
      let have = parts(locale.identifier)
      guard have.language == language, let recognizer = SFSpeechRecognizer(locale: locale) else { return nil }
      var rank = recognizer.supportsOnDeviceRecognition ? 4 : 0
      if have.region == region { rank += 2 }
      if have.region == (mainRegion[language] ?? language.uppercased()) { rank += 1 }
      return (recognizer, rank)
    }
    return ranked.max { $0.1 < $1.1 }?.0
  }

  /// Every language offered here, one recognizer each: the person's own first, then by name.
  static func catalog() -> [SFSpeechRecognizer] {
    let offered = Array(SFSpeechRecognizer.supportedLocales())
    let mine = wanted()
    var chosen: [SFSpeechRecognizer] = []
    var done = Set<String>()
    for want in mine {
      guard let recognizer = best(want.language, region: want.region, among: offered) else { continue }
      chosen.append(recognizer)
      done.insert(want.language)
    }
    let home = parts(Locale.current.identifier).region
    let rest = Set(offered.map { parts($0.identifier).language }).subtracting(done)
      .compactMap { best($0, region: home, among: offered) }
      .sorted { describe($0).name.localizedCompare(describe($1).name) == .orderedAscending }
    return chosen + rest
  }

  static func describe(_ recognizer: SFSpeechRecognizer) -> Language {
    let code = parts(recognizer.locale.identifier).language
    return Language(
      locale: tag(recognizer.locale),
      name: Locale.current.localizedString(forLanguageCode: code) ?? code,
      native: Locale(identifier: code).localizedString(forLanguageCode: code) ?? code,
      onDevice: recognizer.supportsOnDeviceRecognition)
  }
}

/// Tells the app when the person switches keyboards, so dictation can follow.
final class KeyboardWatch {
  private var last: String?

  init(wire: Wire) {
    last = Languages.keyboard()
    DistributedNotificationCenter.default().addObserver(
      forName: NSNotification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String),
      object: nil, queue: .main
    ) { [weak self] _ in
      guard let self, let now = Languages.keyboard(), now != self.last else { return }
      self.last = now
      wire.post(Reply(type: "keyboard", language: now))
    }
  }
}

// MARK: Permissions

enum Permissions {
  enum Refusal {
    case speech, microphone

    var reply: Reply {
      switch self {
      case .speech:
        return .failure(
          "speech-denied",
          "Speech recognition is off for Harbor. Turn it on in System Settings, Privacy & Security, Speech Recognition.")
      case .microphone:
        return .failure(
          "microphone-denied",
          "Harbor cannot use the microphone. Turn it on in System Settings, Privacy & Security, Microphone.")
      }
    }
  }

  /// Asks for speech recognition, then the microphone, only where macOS has not been told yet.
  static func request(_ done: @escaping (Refusal?) -> Void) {
    speech { speechAllowed in
      guard speechAllowed else { return done(.speech) }
      microphone { micAllowed in done(micAllowed ? nil : .microphone) }
    }
  }

  private static func speech(_ answer: @escaping (Bool) -> Void) {
    let status = SFSpeechRecognizer.authorizationStatus()
    if status != .notDetermined { return answer(status == .authorized) }
    SFSpeechRecognizer.requestAuthorization { given in
      DispatchQueue.main.async { answer(given == .authorized) }
    }
  }

  private static func microphone(_ answer: @escaping (Bool) -> Void) {
    let status = AVCaptureDevice.authorizationStatus(for: .audio)
    if status != .notDetermined { return answer(status == .authorized) }
    AVCaptureDevice.requestAccess(for: .audio) { given in
      DispatchQueue.main.async { answer(given) }
    }
  }
}

// MARK: Listening

/// One stretch of listening, from start to its end.
final class Take {
  let request = SFSpeechAudioBufferRecognitionRequest()
  var task: SFSpeechRecognitionTask?
  var heard = ""
  /// The words of the stretches before the recognizer started over (see `Take.joined`).
  var kept = ""
  /// The recognizer's own text for the stretch it is on now.
  var stretch = ""
  var lastLevelAt = Date.distantPast

  /**
   * Takes the recognizer's newest text and answers everything heard so far.
   * After a pause, macOS's recognizer can start its text over with the next
   * words and drop what came before, so three sentences ended as the last two
   * words. A new text that is shorter and opens differently is such a fresh
   * start: what was there is kept, and the new words follow it. A revision of
   * the same stretch opens the same way and simply replaces it. An empty text
   * (the recognizer clearing itself after a pause) changes nothing: taken as
   * the stretch, it dropped every word before it.
   */
  func joined(_ text: String) -> String {
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return heard }
    if Take.startsOver(from: stretch, to: text) {
      kept = [kept, stretch].filter { !$0.isEmpty }.joined(separator: " ")
    }
    stretch = text
    heard = [kept, stretch].filter { !$0.isEmpty }.joined(separator: " ")
    return heard
  }

  /**
   * Whether `now` is a fresh stretch rather than a revision of `before`: it is
   * shorter and opens differently, or it is under half as long as a stretch of
   * a sentence or more. A revision grows or changes a word or two; it never
   * loses half of what was heard. The length test catches a fresh stretch that
   * opens like the last one ("It's ..." after "It ..."), which the opening alone
   * took for a revision, so four sentences ended as the last one.
   */
  static func startsOver(from before: String, to now: String) -> Bool {
    guard !before.isEmpty, !now.isEmpty, now.count < before.count else { return false }
    if before.count >= 20 && now.count * 2 < before.count { return true }
    let opening = { (text: String) in String(text.lowercased().filter { $0.isLetter || $0.isNumber }.prefix(6)) }
    let was = opening(before), new = opening(now)
    return !was.hasPrefix(new) && !new.hasPrefix(was)
  }
  var deadline: DispatchWorkItem?
}

final class Listener {
  private enum Stage {
    case idle
    /// Waiting on macOS's permission answers.
    case asking
    case hearing(Take)
    /// The microphone is off; the last words are on their way.
    case closing(Take)
  }

  private let wire: Wire
  /// Every language offered, the person's own first.
  private let catalog: [SFSpeechRecognizer]
  /// The recognizer of the stretch being heard.
  private var recognizer: SFSpeechRecognizer?
  private let engine = AVAudioEngine()
  private var stage = Stage.idle
  /// Whether the microphone tap is installed, so stopping never touches an unused input.
  private var tapped = false

  init(wire: Wire) {
    self.wire = wire
    catalog = Languages.catalog()
  }

  func introduce() {
    let keyboard = Languages.keyboard()
    // "locale" is the catalog's first, the default when "start" names none; the app
    // picks from "languages" and "keyboard" itself.
    guard let first = catalog.first.map(Languages.describe) else {
      wire.post(Reply(type: "ready", available: false, locale: "", language: "", onDevice: false, languages: []))
      return
    }
    wire.post(Reply(
      type: "ready",
      available: true,
      locale: first.locale,
      language: first.name,
      onDevice: first.onDevice,
      keyboard: keyboard,
      languages: catalog.map(Languages.describe)))
  }

  /// The recognizer for `locale`: the same tag, else the same language, else the first offered.
  private func recognizer(for locale: String?) -> SFSpeechRecognizer? {
    guard let locale else { return catalog.first }
    let want = Languages.parts(locale)
    return catalog.first { Languages.tag($0.locale).caseInsensitiveCompare(locale) == .orderedSame }
      ?? catalog.first { Languages.parts($0.locale.identifier).language == want.language }
  }

  func obey(_ command: Command) {
    switch (command, stage) {
    case (.start(let locale), .idle): begin(locale)
    case (.stop, .hearing(let take)): close(take)
    // Stopped before any word could be heard: nothing to keep.
    case (.stop, .asking), (.cancel, .asking): finish(nil)
    case (.cancel, .hearing), (.cancel, .closing): finish(nil)
    default: break
    }
  }

  private func begin(_ locale: String?) {
    recognizer = recognizer(for: locale)
    guard recognizer != nil else {
      wire.post(.failure("unsupported-language", "Dictation does not support that language on this Mac."))
      wire.post(.plain("end"))
      return
    }
    stage = .asking
    Permissions.request { [weak self] refusal in
      guard let self, case .asking = self.stage else { return }
      if let refusal {
        self.stage = .idle
        self.wire.post(refusal.reply)
        self.wire.post(.plain("end"))
        return
      }
      self.open()
    }
  }

  private func open() {
    guard let recognizer, recognizer.isAvailable else {
      return fail("unavailable", "Speech recognition is not available right now. Try again in a moment.")
    }
    let take = Take()
    take.request.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { take.request.requiresOnDeviceRecognition = true }
    if #available(macOS 13, *) { take.request.addsPunctuation = true }

    let microphone = engine.inputNode
    let format = microphone.outputFormat(forBus: 0)
    guard format.channelCount > 0 else {
      return fail("no-microphone", "Harbor found no microphone on this Mac.")
    }
    microphone.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      take.request.append(buffer)
      let level = Listener.loudness(buffer)
      DispatchQueue.main.async { self?.report(level: level, for: take) }
    }
    tapped = true
    engine.prepare()
    do {
      try engine.start()
    } catch {
      return fail("microphone-failed", "The microphone did not start: \(error.localizedDescription)")
    }
    stage = .hearing(take)
    wire.post(.plain("listening"))
    take.task = recognizer.recognitionTask(with: take.request) { [weak self] result, error in
      DispatchQueue.main.async { self?.recognized(result, error, in: take) }
    }
  }

  /// Mean power of the first channel, on a decibel scale from -50 dB (0) to 0 dB (1).
  private static func loudness(_ buffer: AVAudioPCMBuffer) -> Double {
    guard let channel = buffer.floatChannelData?.pointee, buffer.frameLength > 0 else { return 0 }
    let frames = UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))
    let power = frames.reduce(Float(0)) { $0 + $1 * $1 } / Float(frames.count)
    let decibels = 10 * log10(max(power, 1e-10))
    return Double(min(1, max(0, (decibels + 50) / 50)))
  }

  private func current(_ take: Take) -> Bool {
    switch stage {
    case .hearing(let now), .closing(let now): return now === take
    default: return false
    }
  }

  private func report(level: Double, for take: Take) {
    guard case .hearing(let now) = stage, now === take else { return }
    // About fifteen a second is plenty for a quiet indicator.
    let time = Date()
    guard time.timeIntervalSince(take.lastLevelAt) >= 1.0 / 15 else { return }
    take.lastLevelAt = time
    wire.post(Reply(type: "level", level: (level * 100).rounded() / 100))
  }

  private func recognized(_ result: SFSpeechRecognitionResult?, _ error: Error?, in take: Take) {
    guard current(take) else { return }
    if let result {
      _ = take.joined(result.bestTranscription.formattedString)
      if result.isFinal { return finish(take.heard) }
      if case .hearing = stage { wire.post(.words("partial", take.heard)) }
    }
    guard let error else { return }
    // Ending early often reports "no speech" or a cancel: what was heard so far stands.
    if case .closing = stage { return finish(take.heard) }
    if !take.heard.isEmpty { return finish(take.heard) }
    finish(nil, failure: .failure("failed", "Dictation stopped: \(error.localizedDescription)"))
  }

  private func close(_ take: Take) {
    stage = .closing(take)
    silenceMicrophone()
    take.request.endAudio()
    // The last words usually follow at once; never wait long for them.
    let deadline = DispatchWorkItem { [weak self] in
      guard let self, self.current(take) else { return }
      self.finish(take.heard)
    }
    take.deadline = deadline
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: deadline)
  }

  private func fail(_ code: String, _ message: String) {
    finish(nil, failure: .failure(code, message))
  }

  /// Ends the current stretch: `words` nil drops them, and `failure` says why it stopped.
  private func finish(_ words: String?, failure: Reply? = nil) {
    switch stage {
    case .idle:
      return
    case .asking:
      break
    case .hearing(let take), .closing(let take):
      take.deadline?.cancel()
      take.task?.cancel()
    }
    stage = .idle
    silenceMicrophone()
    if let failure { wire.post(failure) }
    if let words { wire.post(.words("final", words)) }
    wire.post(.plain("end"))
  }

  private func silenceMicrophone() {
    if engine.isRunning { engine.stop() }
    if tapped {
      engine.inputNode.removeTap(onBus: 0)
      tapped = false
    }
  }
}

// MARK: Entry

@main
enum HarborDictation {
  static func main() {
    let wire = Wire()
    let listener = Listener(wire: wire)
    listener.introduce()
    let watch = KeyboardWatch(wire: wire)
    wire.readCommands({ listener.obey($0) }, closed: {
      // The app is gone: never keep the microphone open without it.
      listener.obey(.cancel)
      exit(0)
    })
    // A run loop, not dispatchMain: keyboard changes arrive as distributed notifications.
    withExtendedLifetime(watch) { RunLoop.main.run() }
  }
}
