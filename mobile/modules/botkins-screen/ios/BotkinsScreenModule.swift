import CoreImage
import CoreMedia
import CoreVideo
import ExpoModulesCore
import Foundation
import ImageIO
import UIKit
#if canImport(ScreenCaptureKit)
import ScreenCaptureKit
#endif

// Screen capture on the iPhone (iOS 27 and later, ScreenCaptureKit). The person starts it with an
// explicit tap in Botkins that opens the system picker: Botkins only (`scope: "app"`) or the whole
// screen while they use other apps (`scope: "display"`). Nothing starts without that picker, a
// cancel or a refusal makes no frame, and the system shows its own recording indicator throughout.
//
// Two separate things can run on one session:
// - Frames for live help: a few small JPEGs held in memory (FrameLogic.swift, StillStore), at most
//   two frames a second, each with its session, sequence, capture time, source and how much it changed.
//   Blank and protected views are dropped and clear what came before. Nothing is written to disk.
// - Replay, only when asked for: the system's rolling buffer of the last 15 seconds
//   (SCClipBufferingOutput), exported to a protected file only when the person asks.
//
// No audio, microphone or camera: the picker's controls for them are off and no audio output is added.
// The audio session is never touched, so live voice and Picture in Picture keep theirs.
//
// The iPhone app's minimum is iOS 18. ScreenCaptureKit is linked weakly (BotkinsScreen.podspec) and
// every use is behind `canImport` (an older SDK) and `#available(iOS 27.0, *)` (an older phone).

struct ScreenBeginOptions: Record {
  @Field var scope: String = "app"
  @Field var replay: Bool = false
  @Field var framesPerSecond: Double = 1
  @Field var maxEdge: Int = 960
}

struct ScreenFrameOptions: Record {
  @Field var maxAgeMs: Double = 2000
  @Field var image: Bool = true
}

struct ScreenStopOptions: Record {
  @Field var reason: String = "user"
  @Field var keepExports: Bool = false
}

struct ScreenExportOptions: Record {
  @Field var seconds: Double = 15
}

/// One capture session's operations. Every method answers through its promise on the engine's queue.
protocol ScreenSession: AnyObject {
  func pause(_ promise: Promise)
  func resume(_ promise: Promise)
  func stop(reason: String, keepExports: Bool, _ promise: Promise)
  func snapshot(_ promise: Promise)
  func latest(maxAgeMs: Double, image: Bool, _ promise: Promise)
  func hold(maxAgeMs: Double, image: Bool, _ promise: Promise)
  func still(id: String, _ promise: Promise)
  func mark(id: String, _ promise: Promise)
  func release(id: String, _ promise: Promise)
  func setReplay(_ on: Bool, _ promise: Promise)
  func exportReplay(seconds: Double, _ promise: Promise)
  func close()
}

public final class BotkinsScreenModule: Module {
  // Only touched on the main queue: every function below runs there and hands off to the engine's queue.
  private var engine: ScreenSession?

  public func definition() -> ModuleDefinition {
    Name("BotkinsScreen")
    Events("state", "frame", "returned", "replay")

    // Whatever an earlier run left (a crash, a kill during an export) is removed before anything else.
    OnCreate { ReplayFiles.removeAll() }

    OnDestroy {
      self.engine?.close()
      self.engine = nil
      ReplayFiles.removeAll()
    }

    AsyncFunction("capabilities") { () -> [String: Any] in
      Capabilities.read()
    }.runOnQueue(.main)

    AsyncFunction("begin") { (options: ScreenBeginOptions, promise: Promise) in
      #if canImport(ScreenCaptureKit)
      if #available(iOS 27.0, *) {
        let engine = (self.engine as? ScreenEngine) ?? ScreenEngine { [weak module = self] name, body in module?.sendEvent(name, body) }
        self.engine = engine
        engine.begin(options, promise)
        return
      }
      #endif
      promise.reject("ERR_SCREEN_UNAVAILABLE", "Screen sharing needs iOS 27 or later.")
    }.runOnQueue(.main)

    AsyncFunction("pause") { (promise: Promise) in
      guard let engine = self.live(promise) else { return }
      engine.pause(promise)
    }.runOnQueue(.main)

    AsyncFunction("resume") { (promise: Promise) in
      guard UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable else {
        return promise.reject("ERR_SCREEN_INACTIVE", "Open Botkins to resume sharing.")
      }
      guard let engine = self.live(promise) else { return }
      engine.resume(promise)
    }.runOnQueue(.main)

    AsyncFunction("stop") { (options: ScreenStopOptions, promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(nil) }
      engine.stop(reason: options.reason, keepExports: options.keepExports, promise)
    }.runOnQueue(.main)

    AsyncFunction("state") { (promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(Capabilities.idleState()) }
      engine.snapshot(promise)
    }.runOnQueue(.main)

    AsyncFunction("latestFrame") { (options: ScreenFrameOptions, promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(nil) }
      engine.latest(maxAgeMs: options.maxAgeMs, image: options.image, promise)
    }.runOnQueue(.main)

    AsyncFunction("holdLatest") { (options: ScreenFrameOptions, promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(nil) }
      engine.hold(maxAgeMs: options.maxAgeMs, image: options.image, promise)
    }.runOnQueue(.main)

    AsyncFunction("still") { (id: String, promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(nil) }
      engine.still(id: id, promise)
    }.runOnQueue(.main)

    AsyncFunction("markCandidate") { (id: String, promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(nil) }
      engine.mark(id: id, promise)
    }.runOnQueue(.main)

    AsyncFunction("release") { (id: String, promise: Promise) in
      guard let engine = self.engine else { return promise.resolve(nil) }
      engine.release(id: id, promise)
    }.runOnQueue(.main)

    AsyncFunction("setReplay") { (on: Bool, promise: Promise) in
      guard let engine = self.live(promise) else { return }
      engine.setReplay(on, promise)
    }.runOnQueue(.main)

    AsyncFunction("exportReplay") { (options: ScreenExportOptions, promise: Promise) in
      guard UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable else {
        return promise.reject("ERR_SCREEN_INACTIVE", "Open Botkins to save a replay.")
      }
      guard let engine = self.live(promise) else { return }
      engine.exportReplay(seconds: options.seconds, promise)
    }.runOnQueue(.main)

    AsyncFunction("discardReplay") { (uri: String, promise: Promise) in
      #if canImport(ScreenCaptureKit)
      if #available(iOS 27.0, *), let engine = self.engine as? ScreenEngine { engine.discard(uri, promise); return }
      #endif
      ReplayFiles.remove(uri: uri)
      promise.resolve(nil)
    }.runOnQueue(.main)
  }

  private func live(_ promise: Promise) -> ScreenSession? {
    if let engine { return engine }
    promise.reject("ERR_SCREEN_IDLE", "Nothing is being shared.")
    return nil
  }
}

enum Capabilities {
  /// What this phone and this build can do, asked on the main queue.
  static func read() -> [String: Any] {
    let os = ProcessInfo.processInfo.operatingSystemVersion
    var result: [String: Any] = [
      "platform": "ios",
      "osVersion": "\(os.majorVersion).\(os.minorVersion)",
      "supported": false,
      "picker": false,
      "inApp": false,
      "fullDisplay": false,
      "replay": false,
      "replayMaxSeconds": FrameLogic.replayMaxSeconds,
      "audio": false,
      "camera": false,
      "reason": "os",
    ]
    #if canImport(ScreenCaptureKit)
    if #available(iOS 27.0, *) {
      let available = SCContentSharingPicker.shared.isAvailable
      let background = declaresScreenCaptureBackground()
      result["supported"] = true
      result["picker"] = available
      result["inApp"] = available
      result["fullDisplay"] = available && background
      result["replay"] = available
      result["reason"] = available ? (background ? NSNull() as Any : "build") : "unavailable"
    }
    #else
    result["reason"] = "build"
    #endif
    return result
  }

  /// Full-display capture keeps running in the background only with this mode (SCStreamErrorMissingBackgroundMode otherwise).
  static func declaresScreenCaptureBackground() -> Bool {
    let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
    return modes.contains("screen-capture")
  }

  static func idleState() -> [String: Any] {
    ["status": "idle", "generation": 0, "scope": NSNull(), "replay": "off", "stills": 0, "bytes": 0]
  }
}

/// Replay files: one folder in the app's temporary directory, protected while the phone is locked,
/// never backed up, each removed when it expires, when it is discarded, when the session ends
/// (unless kept), and all of them when the app starts or the module goes away.
enum ReplayFiles {
  static let ttlMs = 10 * 60 * 1000.0

  static var folder: URL { FileManager.default.temporaryDirectory.appendingPathComponent("BotkinsScreenReplay", isDirectory: true) }

  static func newURL() throws -> URL {
    var dir = folder
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try dir.setResourceValues(values)
    return dir.appendingPathComponent(UUID().uuidString + ".mp4")
  }

  static func protect(_ url: URL) throws -> Int {
    try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
    var copy = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try copy.setResourceValues(values)
    let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
    guard attributes[.protectionKey] as? FileProtectionType == .complete,
          try copy.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true,
          let size = attributes[.size] as? Int, size > 0 else { throw CocoaError(.fileWriteUnknown) }
    return size
  }

  /// Removes a file, only inside the replay folder.
  @discardableResult
  static func remove(uri: String) -> Bool {
    guard let url = URL(string: uri), url.isFileURL else { return true }
    let file = url.standardizedFileURL
    guard file.deletingLastPathComponent().path == folder.standardizedFileURL.path,
          file.pathExtension == "mp4", UUID(uuidString: file.deletingPathExtension().lastPathComponent) != nil else { return true }
    do { try FileManager.default.removeItem(at: file); return true }
    catch let error as CocoaError where error.code == .fileNoSuchFile { return true }
    catch { return false }
  }

  static func removeAll() {
    try? FileManager.default.removeItem(at: folder)
  }
}

enum Mono {
  private static let timebase: mach_timebase_info_data_t = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return info
  }()

  static func ms(_ mach: UInt64) -> Double { Double(mach) * Double(timebase.numer) / Double(timebase.denom) / 1_000_000 }
  static func now() -> Double { ms(mach_absolute_time()) }
}

#if canImport(ScreenCaptureKit)
/// The picker is a singleton. Its answer must belong to the attempt that installed this observer.
@available(iOS 27.0, *)
private final class PickerAttempt: NSObject, SCContentSharingPickerObserver {
  let answer: (SCContentFilter?, Error?) -> Void
  init(answer: @escaping (SCContentFilter?, Error?) -> Void) { self.answer = answer }
  func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
    if stream == nil { answer(nil, nil) }
  }
  func contentSharingPickerStartDidFailWithError(_ error: Error) { answer(nil, error) }
  func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
    if stream == nil { answer(filter, nil) }
  }
}

@available(iOS 27.0, *)
final class ScreenEngine: NSObject, ScreenSession, SCStreamDelegate, SCStreamOutput, SCClipBufferingOutputDelegate {
  private struct Pending {
    let generation: Int
    let scope: String
    let replay: Bool
    let framesPerSecond: Double
    let maxEdge: Int
    let promise: Promise
  }

  private let queue = DispatchQueue(label: "app.botkins.screen", qos: .userInitiated)
  private let emit: (String, [String: Any]) -> Void
  private let ci = CIContext(options: [.cacheIntermediates: false, .useSoftwareRenderer: false])
  private var observers: [NSObjectProtocol] = []

  private var generation = 0
  private var status = "idle"
  private var scope: String?
  private var pending: Pending?
  private var pickerAttempt: PickerAttempt?
  private var stream: SCStream?
  private var clip: SCClipBufferingOutput?
  private var replayWanted = false
  private var replayState = "off"
  private var replayStartedAt: Double?
  private var files = ReplayFilesInUse()
  private var retryDeletes = Set<String>()
  private var drain = DispatchGroup()

  private let store = StillStore()
  private let views = ExternalViews()
  private var gate = RateGate(framesPerSecond: 1)
  private var lastGrid: LumaGrid?
  private var parked: (buffer: CVPixelBuffer, displayMs: Double)?
  private var seq = 0
  private var phase = AppPhase.active
  private var phaseSince = Mono.now()
  private var validAfter = Mono.now()
  private var dropped = ["stale": 0, "blank": 0, "transition": 0]

  init(emit: @escaping (String, [String: Any]) -> Void) {
    self.emit = emit
    super.init()
    let center = NotificationCenter.default
    let watch = { [unowned self] (name: Notification.Name, handle: @escaping (ScreenEngine) -> Void) in
      observers.append(center.addObserver(forName: name, object: nil, queue: nil) { [weak engine = self] _ in
        guard let engine else { return }
        engine.queue.async { handle(engine) }
      })
    }
    watch(UIApplication.willResignActiveNotification) { $0.enter(.inactive) }
    watch(UIApplication.didEnterBackgroundNotification) { $0.enter(.background) }
    watch(UIApplication.willEnterForegroundNotification) { $0.enter(.returning) }
    watch(UIApplication.didBecomeActiveNotification) { $0.enter(.active) }
    // The phone locked: the session ends, and its frames with it.
    watch(UIApplication.protectedDataWillBecomeUnavailableNotification) { $0.end(reason: "locked", keepExports: false) }
    watch(UIApplication.protectedDataDidBecomeAvailableNotification) { $0.retryCleanup() }
    let state = UIApplication.shared.applicationState
    phase = state == .active ? .active : state == .background ? .background : .inactive
  }

  func close() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    queue.sync { end(reason: "closed", keepExports: false) }
  }

  // MARK: Starting

  func begin(_ options: ScreenBeginOptions, _ promise: Promise) {
    queue.async {
      guard self.status == "idle" else {
        promise.reject("ERR_SCREEN_BUSY", "Screen sharing is already on.")
        return
      }
      let wanted = options.scope == "display" ? "display" : "app"
      if wanted == "display", !Capabilities.declaresScreenCaptureBackground() {
        promise.reject("ERR_SCREEN_BUILD", "This build can't share the whole screen.")
        return
      }
      self.generation += 1
      self.drain = DispatchGroup()
      self.status = "picking"
      self.pending = Pending(generation: self.generation, scope: wanted, replay: options.replay, framesPerSecond: options.framesPerSecond, maxEdge: options.maxEdge, promise: promise)
      self.sendState()
      let generation = self.generation
      let observer = PickerAttempt { [weak engine = self] filter, error in
        engine?.queue.async { [weak engine] in engine?.pickerAnswer(generation, filter: filter, error: error) }
      }
      self.pickerAttempt = observer
      DispatchQueue.main.async { [weak observer] in
        guard let observer, self.queue.sync(execute: { self.pickerAttempt === observer }) else { return }
        let picker = SCContentSharingPicker.shared
        guard UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable, picker.isAvailable else {
          self.queue.async { self.failPicking(generation, code: "ERR_SCREEN_UNAVAILABLE", message: "Screen sharing isn't available on this iPhone.") }
          return
        }
        var configuration = SCContentSharingPickerConfiguration()
        configuration.showsMicrophoneControl = false
        configuration.showsCameraControl = false
        picker.defaultConfiguration = configuration
        picker.add(observer)
        picker.isActive = true
        if wanted == "app" { picker.presentForCurrentApplication() } else { picker.present() }
      }
    }
  }

  /// The picker answers only the request that opened it; anything else (Control Center, a late answer) is ignored.
  private func settlePicker() {
    guard let observer = pickerAttempt else { return }
    pickerAttempt = nil
    DispatchQueue.main.async {
      let picker = SCContentSharingPicker.shared
      picker.isActive = false
      picker.remove(observer)
    }
  }

  private func failPicking(_ generation: Int, code: String, message: String) {
    guard let pending, pending.generation == generation, status == "picking" else { return }
    self.pending = nil
    status = "idle"
    settlePicker()
    pending.promise.reject(code, message)
    sendState(ended: code == "ERR_SCREEN_CANCELLED" ? "cancelled" : "failed")
  }

  private func pickerAnswer(_ generation: Int, filter: SCContentFilter?, error: Error?) {
    guard let pending, pending.generation == generation, status == "picking" else { return }
    guard let filter else {
      failPicking(generation, code: error.map(Self.code(of:)) ?? "ERR_SCREEN_CANCELLED", message: "Screen sharing didn't start.")
      return
    }
    let chosen = filter.style == .display ? "display" : "app"
    if pending.scope == "app", chosen != "app" {
      failPicking(generation, code: "ERR_SCREEN_SCOPE", message: "Only Botkins can be shared here.")
      return
    }
    if chosen == "display", !Capabilities.declaresScreenCaptureBackground() {
      failPicking(generation, code: "ERR_SCREEN_BUILD", message: "This build can't share the whole screen.")
      return
    }
    self.pending = nil
    settlePicker()
    start(filter: filter, scope: chosen, pending: pending)
  }

  private func start(filter: SCContentFilter, scope chosen: String, pending: Pending) {
    let configuration = SCStreamConfiguration()
    let scale = Double(filter.pointPixelScale)
    let size = FrameLogic.streamSize(width: Int(filter.contentRect.width * scale), height: Int(filter.contentRect.height * scale), maxEdge: FrameLogic.maxEdge(pending.maxEdge))
    if size.width > 0 {
      configuration.width = size.width
      configuration.height = size.height
    }
    configuration.capturesAudio = false
    let made = SCStream(filter: filter, configuration: configuration, delegate: self)
    do {
      try made.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    } catch {
      status = "idle"
      pending.promise.reject(Self.code(of: error), "Screen sharing couldn't start.")
      sendState(ended: "failed")
      return
    }
    stream = made
    scope = chosen
    status = "starting"
    gate = RateGate(framesPerSecond: pending.framesPerSecond)
    replayWanted = pending.replay
    if pending.replay { addClip(to: made) }
    sendState()
    let generation = pending.generation
    let starting = drain
    starting.enter()
    made.startCapture { [weak self] error in
      guard let self else { starting.leave(); return }
      self.queue.async {
        defer { starting.leave() }
        guard generation == self.generation, made === self.stream else {
          // Stopped or replaced while starting: this stream is not the session any more.
          starting.enter()
          made.stopCapture { _ in starting.leave() }
          pending.promise.reject("ERR_SCREEN_STOPPED", "Screen sharing was stopped.")
          return
        }
        if let error {
          let code = Self.code(of: error)
          self.end(reason: code == "ERR_SCREEN_DECLINED" ? "declined" : "failed", keepExports: false)
          pending.promise.reject(code, "Screen sharing couldn't start.")
          return
        }
        self.validAfter = Mono.now()
        self.status = "live"
        self.sendState()
        pending.promise.resolve(self.sessionInfo())
      }
    }
  }

  // MARK: Pausing and ending

  func pause(_ promise: Promise) {
    queue.async {
      guard self.status == "live" else {
        promise.resolve(self.sessionInfo())
        return
      }
      self.status = "paused"
      self.forgetFrames()
      guard self.detachClip() else {
        promise.reject("ERR_REPLAY_STOP", "The recording couldn't pause. Sharing stopped.")
        return
      }
      if self.replayWanted { self.replayState = "paused" }
      self.sendState()
      promise.resolve(self.sessionInfo())
    }
  }

  func resume(_ promise: Promise) {
    queue.async {
      guard self.status == "paused", self.phase == .active, let stream = self.stream else {
        promise.resolve(self.sessionInfo())
        return
      }
      self.validAfter = Mono.now()
      self.status = "live"
      self.gate.reset()
      if self.replayWanted { self.addClip(to: stream) }
      self.sendState()
      promise.resolve(self.sessionInfo())
    }
  }

  func stop(reason: String, keepExports: Bool, _ promise: Promise) {
    queue.async {
      self.end(reason: reason, keepExports: keepExports)
      self.drain.notify(queue: self.queue) { promise.resolve(nil) }
    }
  }

  /// Ends the session at once: the stream stops, every frame and still goes, and so do the exported
  /// clips unless `keepExports`. Late callbacks of the old stream find a different generation.
  private func end(reason: String, keepExports: Bool) {
    if let pending {
      self.pending = nil
      settlePicker()
      pending.promise.reject("ERR_SCREEN_CANCELLED", "Screen sharing was cancelled.")
    }
    let was = status
    let old = stream
    stream = nil
    clip = nil
    scope = nil
    replayWanted = false
    replayState = "off"
    replayStartedAt = nil
    status = "idle"
    forgetFrames()
    // A kept file is now owned by the caller and its expiry deadline, not by the next session.
    for uri in files.end(keepExports: keepExports) { unlink(uri) }
    if let old {
      let stopping = drain
      stopping.enter()
      old.stopCapture { _ in stopping.leave() }
    }
    if was != "idle" { sendState(ended: reason) }
  }

  private func forgetFrames() {
    store.flush()
    views.clear()
    lastGrid = nil
    parked = nil
    gate.reset()
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    queue.async {
      guard stream === self.stream else { return }
      let code = (error as NSError).code
      let reason: String
      switch code {
      case -3817: reason = "user"
      case -3821: reason = "system"
      case -3824: reason = "background-mode"
      case -3804, -3805: reason = "interrupted"
      case -3801: reason = "declined"
      default: reason = "failed"
      }
      self.end(reason: reason, keepExports: false)
    }
  }

  // MARK: The app's phases

  private func enter(_ next: AppPhase) {
    let now = Mono.now()
    if next == .active { retryCleanup() }
    if next == .background && (status == "picking" || status == "starting") {
      end(reason: "interrupted", keepExports: false)
    }
    if next == .returning, scope == "display", status == "live" {
      // Coming back to Botkins: the views seen in other apps are picked now, before Botkins'
      // own screen replaces them in the stream.
      if let parked, phase == .background { process(parked.buffer, displayMs: parked.displayMs, now: now) }
      let pick = views.pick(returnAt: now)
      store.offer(candidates: pick.candidates, marked: pick.marked, now: now)
      views.clear()
      if pick.marked != nil || !pick.candidates.isEmpty {
        emit("returned", [
          "generation": generation,
          "marked": store.marked.map { meta($0) } ?? NSNull(),
          "candidates": store.candidates.map { meta($0) },
        ])
      }
    }
    phase = next
    phaseSince = now
    validAfter = now
    // Frames from before the change never stand for what is on screen after it.
    if status == "live" {
      store.block()
      lastGrid = nil
      parked = nil
      gate.reset()
      if next == .background {
        views.clear()
        store.offer(candidates: [], marked: nil, now: now)
      }
    }
  }

  // MARK: Frames

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    // Runs on `queue`. A frame of an old stream, or while paused, is never read.
    guard type == .screen, stream === self.stream, status == "live" else { return }
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let info = attachments.first,
          let raw = info[.status] as? Int,
          let frameStatus = SCFrameStatus(rawValue: raw) else { blocked(now: Mono.now()); return }
    let now = Mono.now()
    switch frameStatus {
    case .idle:
      if let parked, FrameLogic.source(phase: phase, phaseSince: phaseSince, now: now) != .transition, gate.admit(now) {
        self.parked = nil
        process(parked.buffer, displayMs: parked.displayMs, now: now)
      } else if parked == nil {
        store.seen(at: now)
      }
    case .blank, .suspended, .stopped:
      blocked(now: now)
    case .complete, .started:
      guard let displayMs = (info[.displayTime] as? UInt64).map(Mono.ms),
            let buffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { blocked(now: now); return }
      if now - displayMs > FrameLogic.staleAfterMs {
        dropped["stale", default: 0] += 1
        blocked(now: now)
        return
      }
      if FrameLogic.sampleSource(phase: phase, phaseSince: phaseSince, validAfter: validAfter, capturedAt: displayMs, now: now) == nil {
        dropped["transition", default: 0] += 1
        views.interrupt(at: now)
        parked = nil
        return
      }
      guard gate.admit(now) else {
        // Kept until the next idle frame, so a still screen is never described by an older frame.
        parked = (buffer, displayMs)
        return
      }
      parked = nil
      process(buffer, displayMs: displayMs, now: now)
    @unknown default:
      blocked(now: now)
    }
  }

  private func blocked(now: Double) {
    dropped["blank", default: 0] += 1
    validAfter = now
    forgetFrames()
    store.block()
    emit("frame", ["generation": generation, "valid": false, "reason": "blank", "at": now])
  }

  private func process(_ buffer: CVPixelBuffer, displayMs: Double, now: Double) {
    guard let source = FrameLogic.sampleSource(phase: phase, phaseSince: phaseSince, validAfter: validAfter, capturedAt: displayMs, now: now),
          scope == "display" || source == .app else { blocked(now: now); return }
    let image = CIImage(cvPixelBuffer: buffer)
    guard let grid = lumaGrid(image) else { blocked(now: now); return }
    if FrameLogic.isBlank(grid) {
      blocked(now: now)
      return
    }
    let change = FrameLogic.classify(previous: lastGrid, next: grid)
    lastGrid = grid
    if change == .same, store.newest(maxAgeMs: .infinity, now: now) != nil {
      store.seen(at: now)
      return
    }
    guard let jpeg = ci.jpegRepresentation(of: image, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!, options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.6]) else { blocked(now: now); return }
    seq += 1
    let still = Still(id: store.newId(), session: generation, seq: seq, capturedAt: displayMs, seenAt: now, source: source, change: change, width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer), jpeg: jpeg)
    guard store.addLatest(still) else { blocked(now: now); return }
    if source == .external { views.observe(still, availableBytes: StillStore.byteBudget - store.bytes) }
    var body = meta(still)
    body["valid"] = true
    emit("frame", body)
  }

  private func lumaGrid(_ image: CIImage) -> LumaGrid? {
    let extent = image.extent
    guard extent.width > 0, extent.height > 0 else { return nil }
    let shape = FrameLogic.gridShape(width: Int(extent.width), height: Int(extent.height))
    let small = image.transformed(by: CGAffineTransform(scaleX: CGFloat(shape.columns) / extent.width, y: CGFloat(shape.rows) / extent.height))
    var rgba = [UInt8](repeating: 0, count: shape.columns * shape.rows * 4)
    ci.render(small, toBitmap: &rgba, rowBytes: shape.columns * 4, bounds: CGRect(x: 0, y: 0, width: shape.columns, height: shape.rows), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB))
    var cells = [UInt8](repeating: 0, count: shape.columns * shape.rows)
    for index in cells.indices {
      let red = Double(rgba[index * 4]), green = Double(rgba[index * 4 + 1]), blue = Double(rgba[index * 4 + 2])
      cells[index] = UInt8(min(255, max(0, 0.299 * red + 0.587 * green + 0.114 * blue)))
    }
    return LumaGrid(columns: shape.columns, rows: shape.rows, cells: cells)
  }

  // MARK: Reading frames and stills

  func latest(maxAgeMs: Double, image: Bool, _ promise: Promise) {
    queue.async {
      let now = Mono.now()
      guard self.status == "live", let still = self.store.newest(maxAgeMs: maxAgeMs, now: now) else {
        promise.resolve(nil)
        return
      }
      promise.resolve(self.meta(still, image: image, now: now))
    }
  }

  func hold(maxAgeMs: Double, image: Bool, _ promise: Promise) {
    queue.async {
      let now = Mono.now()
      guard self.status == "live", let still = self.store.hold(now: now, maxAgeMs: maxAgeMs) else {
        promise.resolve(nil)
        return
      }
      promise.resolve(self.meta(still, image: image, now: now))
    }
  }

  func still(id: String, _ promise: Promise) {
    queue.async {
      let now = Mono.now()
      guard self.status == "live", let still = self.store.find(id: id, now: now) else {
        promise.resolve(nil)
        return
      }
      promise.resolve(self.meta(still, image: true, now: now))
    }
  }

  func mark(id: String, _ promise: Promise) {
    queue.async {
      let now = Mono.now()
      guard self.status == "live", let still = self.store.mark(id: id, now: now) else {
        promise.resolve(nil)
        return
      }
      promise.resolve(self.meta(still, image: false, now: now))
    }
  }

  func release(id: String, _ promise: Promise) {
    queue.async {
      self.store.release(id: id)
      promise.resolve(nil)
    }
  }

  private func meta(_ still: Still, image: Bool = false, now: Double = Mono.now()) -> [String: Any] {
    var body: [String: Any] = [
      "id": still.id,
      "generation": still.session,
      "seq": still.seq,
      "capturedAt": still.capturedAt,
      "seenAt": still.seenAt,
      "ageMs": max(0, now - still.capturedAt),
      "source": still.source.rawValue,
      "change": still.change.rawValue,
      "kind": still.kind.rawValue,
      "width": still.width,
      "height": still.height,
      "bytes": still.jpeg.count,
      "expiresInMs": still.expiresAt.map { max(0, $0 - now) } ?? NSNull(),
      "dwellMs": still.dwellMs ?? NSNull(),
    ]
    if image { body["jpeg"] = still.jpeg.base64EncodedString() }
    return body
  }

  // MARK: Replay

  private func unlink(_ uri: String) {
    if ReplayFiles.remove(uri: uri) { retryDeletes.remove(uri) }
    else { retryDeletes.insert(uri) }
  }

  func discard(_ uri: String, _ promise: Promise) {
    queue.async {
      self.files.discard(uri)
      self.unlink(uri)
      promise.resolve(nil)
    }
  }

  private func retryCleanup() {
    for uri in retryDeletes { unlink(uri) }
  }

  /// Invalidate outstanding completions even when the system can't detach. If removal failed,
  /// stop the stream rather than leave an untracked recording behind the paused indicator.
  private func detachClip() -> Bool {
    let old = clip
    clip = nil
    replayStartedAt = nil
    for uri in files.cancelWriters() { unlink(uri) }
    guard let old, let stream else { return true }
    do { try stream.removeClipBufferingOutput(old); return true }
    catch { end(reason: "interrupted", keepExports: false); return false }
  }

  private func addClip(to stream: SCStream) {
    let output = SCClipBufferingOutput(delegate: self)
    do {
      try stream.addClipBufferingOutput(output)
      clip = output
      replayState = "starting"
    } catch {
      clip = nil
      replayState = "failed"
      emit("replay", ["generation": generation, "state": "failed", "error": Self.code(of: error)])
    }
  }

  func setReplay(_ on: Bool, _ promise: Promise) {
    queue.async {
      guard let stream = self.stream, self.status == "live" || self.status == "paused" else {
        promise.reject("ERR_SCREEN_IDLE", "Nothing is being shared.")
        return
      }
      self.replayWanted = on
      if on, self.clip == nil, self.status == "live" { self.addClip(to: stream) }
      if !on {
        guard self.detachClip() else {
          promise.reject("ERR_REPLAY_STOP", "The recording couldn't be detached. Sharing stopped.")
          return
        }
        self.replayState = "off"
      }
      self.sendState()
      promise.resolve(self.sessionInfo())
    }
  }

  func clipBufferingOutputDidStartBuffering(_ output: SCClipBufferingOutput) {
    queue.async {
      guard output === self.clip else { return }
      self.replayState = "buffering"
      self.replayStartedAt = Mono.now()
      self.sendState()
    }
  }

  func clipBufferingOutput(_ output: SCClipBufferingOutput, didFailWithError error: Error) {
    queue.async {
      guard output === self.clip else { return }
      for uri in self.files.cancelWriters() { self.unlink(uri) }
      self.clip = nil
      self.replayState = "failed"
      self.replayStartedAt = nil
      self.emit("replay", ["generation": self.generation, "state": "failed", "error": Self.code(of: error)])
      self.sendState()
    }
  }

  func clipBufferingOutputDidStopBuffering(_ output: SCClipBufferingOutput) {
    queue.async {
      guard output === self.clip else { return }
      for uri in self.files.cancelWriters() { self.unlink(uri) }
      self.clip = nil
      self.replayState = "off"
      self.replayStartedAt = nil
      self.sendState()
    }
  }

  func exportReplay(seconds requested: Double, _ promise: Promise) {
    queue.async {
      guard self.phase == .active, self.status == "live", let clip = self.clip, self.replayState == "buffering" else {
        promise.reject("ERR_REPLAY_OFF", "Replay isn't recording.")
        return
      }
      let url: URL
      do {
        url = try ReplayFiles.newURL()
      } catch {
        promise.reject("ERR_REPLAY_EXPORT", "The replay couldn't be saved.")
        return
      }
      let seconds = FrameLogic.replaySeconds(requested)
      let buffered = self.replayStartedAt.map { min(FrameLogic.replayMaxSeconds, (Mono.now() - $0) / 1000) } ?? 0
      let generation = self.generation
      let uri = url.absoluteString
      let writer = self.drain
      writer.enter()
      self.files.begin(uri)
      clip.exportClip(to: url, duration: seconds) { error in
        self.queue.async {
          defer { writer.leave() }
          guard error == nil, generation == self.generation, self.status == "live",
                clip === self.clip, self.replayState == "buffering" else {
            self.files.discard(uri)
            self.unlink(uri)
            promise.reject(error.map(Self.code(of:)) ?? "ERR_SCREEN_STOPPED", "The replay couldn't be saved.")
            return
          }
          guard let bytes = try? ReplayFiles.protect(url), self.files.finish(uri) else {
            self.files.discard(uri)
            self.unlink(uri)
            promise.reject("ERR_REPLAY_EXPORT", "The replay couldn't be protected.")
            return
          }
          self.queue.asyncAfter(deadline: .now() + ReplayFiles.ttlMs / 1000) { [weak engine = self] in
            guard let engine else { ReplayFiles.remove(uri: uri); return }
            engine.files.discard(uri)
            engine.unlink(uri)
          }
          promise.resolve([
            "uri": uri,
            "generation": generation,
            "seconds": min(seconds, buffered),
            "bytes": bytes,
            "expiresAt": Date().timeIntervalSince1970 * 1000 + ReplayFiles.ttlMs,
          ])
        }
      }
    }
  }

  // MARK: State

  func snapshot(_ promise: Promise) {
    queue.async { promise.resolve(self.stateBody(ended: nil)) }
  }

  private func sessionInfo() -> [String: Any] { stateBody(ended: nil) }

  private func stateBody(ended: String?) -> [String: Any] {
    [
      "status": status,
      "generation": generation,
      "scope": scope ?? NSNull(),
      "validAfter": validAfter,
      "replay": replayState,
      "stills": store.count,
      "bytes": store.bytes,
      "ended": ended ?? NSNull(),
      "dropped": dropped,
    ]
  }

  private func sendState(ended: String? = nil) {
    emit("state", stateBody(ended: ended))
  }

  static func code(of error: Error) -> String {
    let error = error as NSError
    guard error.domain == SCStreamErrorDomain else { return "ERR_SCREEN_FAILED" }
    switch error.code {
    case -3801: return "ERR_SCREEN_DECLINED"
    case -3817: return "ERR_SCREEN_STOPPED"
    case -3823: return "ERR_SCREEN_UNAVAILABLE"
    case -3824: return "ERR_SCREEN_BUILD"
    default: return "ERR_SCREEN_FAILED"
    }
  }
}
#endif
