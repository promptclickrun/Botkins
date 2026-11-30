// Floating Picture-in-Picture animated avatar window for background live voice on iOS.
//
// Uses AVPictureInPictureController with an AVSampleBufferDisplayLayer (iOS 15+, requires only
// UIBackgroundModes: ["audio"] — no CallKit or VoIP entitlements). While a live voice session is
// active, a 1x1 invisible host view feeds crisp 360x360 animated CoreGraphics frames of the bot's
// Bloub character with audio-reactive glow rings, natural eye blinks, and live status pill.
// Swiping home or switching apps automatically pops the floating square avatar window into PiP.
//
//   isSupported() -> Bool
//   start({ name, status, muted, dark, colors })
//   update({ status, muted, level })
//   enter()
//   stop()
//   events: action { type: "toggleMute" | "closed" | "restored" | "started", muted?: Bool }
import AVFoundation
import AVKit
import CoreGraphics
import CoreMedia
import CoreVideo
import ExpoModulesCore
import UIKit

struct PiPStartOptions: Record {
  @Field var name: String = "Botkin"
  @Field var status: String = "connecting"
  @Field var muted: Bool = false
  @Field var dark: Bool = false
  @Field var colors: [String] = []
}

struct PiPUpdateOptions: Record {
  @Field var status: String = "listening"
  @Field var muted: Bool = false
  @Field var level: Double = 0
}

public final class BotkinsVoicePiPModule: Module {
  private var controller: AnyObject?

  public func definition() -> ModuleDefinition {
    Name("BotkinsVoicePiP")

    Events("action")

    Function("isSupported") { () -> Bool in
      if #available(iOS 15.0, *) {
        return AVPictureInPictureController.isPictureInPictureSupported()
      }
      return false
    }

    AsyncFunction("start") { (options: PiPStartOptions, promise: Promise) in
      DispatchQueue.main.async { [weak self] in
        guard let self else {
          promise.resolve(nil)
          return
        }
        guard #available(iOS 15.0, *), AVPictureInPictureController.isPictureInPictureSupported() else {
          promise.resolve(nil)
          return
        }
        let pip = (self.controller as? VoicePiPController) ?? {
          let created = VoicePiPController { [weak self] payload in
            self?.sendEvent("action", payload)
          }
          self.controller = created
          return created
        }()
        pip.start(options: options)
        promise.resolve(nil)
      }
    }

    Function("update") { (options: PiPUpdateOptions) in
      if #available(iOS 15.0, *) {
        (self.controller as? VoicePiPController)?.update(options: options)
      }
    }

    AsyncFunction("enter") { (promise: Promise) in
      DispatchQueue.main.async { [weak self] in
        if #available(iOS 15.0, *) {
          (self?.controller as? VoicePiPController)?.enter()
        }
        promise.resolve(nil)
      }
    }

    AsyncFunction("stop") { (promise: Promise) in
      DispatchQueue.main.async { [weak self] in
        if #available(iOS 15.0, *) {
          (self?.controller as? VoicePiPController)?.stop()
        }
        self?.controller = nil
        promise.resolve(nil)
      }
    }

    OnDestroy {
      let existing = self.controller
      self.controller = nil
      DispatchQueue.main.async {
        if #available(iOS 15.0, *) {
          (existing as? VoicePiPController)?.stop()
        }
      }
    }
  }
}

private final class SampleBufferHostView: UIView {
  override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
  var displayLayer: AVSampleBufferDisplayLayer { layer as! AVSampleBufferDisplayLayer }
}

private struct RGBA {
  let r: CGFloat
  let g: CGFloat
  let b: CGFloat
  let a: CGFloat

  init(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) {
    self.r = r
    self.g = g
    self.b = b
    self.a = a
  }

  func alpha(_ a: CGFloat) -> RGBA { RGBA(r, g, b, a) }

  func cgColor(_ space: CGColorSpace) -> CGColor {
    CGColor(colorSpace: space, components: [r, g, b, a]) ?? UIColor(red: r, green: g, blue: b, alpha: a).cgColor
  }

  func uiColor() -> UIColor {
    UIColor(red: r, green: g, blue: b, alpha: a)
  }

  func mixed(with other: RGBA, amount: CGFloat) -> RGBA {
    let t = max(0, min(1, amount))
    return RGBA(
      r + (other.r - r) * t,
      g + (other.g - g) * t,
      b + (other.b - b) * t,
      a + (other.a - a) * t
    )
  }

  static func hex(_ value: String, fallback: RGBA) -> RGBA {
    var raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.hasPrefix("#") { raw.removeFirst() }
    guard raw.count == 6, let parsed = UInt32(raw, radix: 16) else { return fallback }
    return RGBA(
      CGFloat((parsed >> 16) & 0xFF) / 255.0,
      CGFloat((parsed >> 8) & 0xFF) / 255.0,
      CGFloat(parsed & 0xFF) / 255.0
    )
  }
}

private struct PiPRenderState {
  var name: String = "Botkin"
  var status: String = "connecting"
  var muted: Bool = false
  var dark: Bool = false
  var shell: RGBA = RGBA(0.78, 0.37, 0.21)      // #c75e35
  var accent: RGBA = RGBA(0.47, 0.52, 0.29)     // #788449
  var faceplate: RGBA = RGBA(1.0, 0.90, 0.72)   // #ffe5b7
  var eyes: RGBA = RGBA(0.31, 0.18, 0.12)       // #502e1e
  var targetLevel: Double = 0
}

@available(iOS 15.0, *)
private final class VoicePiPController: NSObject, AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate {
  private static let frameSize = 360
  private static let fps = 15

  private let onAction: ([String: Any]) -> Void
  private let renderQueue = DispatchQueue(label: "app.botkins.voice.pip.render", qos: .userInteractive)
  private let colorSpace = CGColorSpaceCreateDeviceRGB()
  private let stateLock = NSLock()

  private var state = PiPRenderState()
  // Main-thread owned UIKit/PiP objects
  private var hostView: SampleBufferHostView?
  private var pipController: AVPictureInPictureController?
  private var timer: DispatchSourceTimer?
  private var isRunning = false
  private var isPiPActive = false
  private var restoring = false

  // renderQueue-owned rendering state (never touched from main thread directly)
  private var renderLayer: AVSampleBufferDisplayLayer?
  private var renderTimebase: CMTimebase?
  private var pixelBufferPool: CVPixelBufferPool?
  private var startTime: CFAbsoluteTime = 0
  private var smoothedLevel: Double = 0

  init(onAction: @escaping ([String: Any]) -> Void) {
    self.onAction = onAction
    super.init()
  }

  // Called on main thread.
  func start(options: PiPStartOptions) {
    stop()
    guard let window = Self.keyWindow() else { return }

    let palette = Self.parsePalette(options.colors)
    stateLock.lock()
    state = PiPRenderState(
      name: options.name.isEmpty ? "Botkin" : options.name,
      status: options.status,
      muted: options.muted,
      dark: options.dark,
      shell: palette.0,
      accent: palette.1,
      faceplate: palette.2,
      eyes: palette.3,
      targetLevel: 0
    )
    stateLock.unlock()

    // Keep alpha slightly above zero and not hidden so iOS considers the inline layer visible
    // and allows automatic PiP entry when backgrounded.
    let host = SampleBufferHostView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
    host.backgroundColor = .clear
    host.alpha = 0.01
    host.isUserInteractionEnabled = false
    host.clipsToBounds = true
    window.addSubview(host)

    let displayLayer = host.displayLayer
    displayLayer.videoGravity = .resizeAspect
    displayLayer.isOpaque = true

    var tb: CMTimebase?
    if CMTimebaseCreateWithSourceClock(
      allocator: kCFAllocatorDefault,
      sourceClock: CMClockGetHostTimeClock(),
      timebaseOut: &tb
    ) == noErr, let tb {
      CMTimebaseSetTime(tb, time: .zero)
      CMTimebaseSetRate(tb, rate: 1.0)
      displayLayer.controlTimebase = tb
    }

    let contentSource = AVPictureInPictureController.ContentSource(
      sampleBufferDisplayLayer: displayLayer,
      playbackDelegate: self
    )
    let pip = AVPictureInPictureController(contentSource: contentSource)
    pip.delegate = self
    pip.canStartPictureInPictureAutomaticallyFromInline = true
    pip.requiresLinearPlayback = true

    self.hostView = host
    self.pipController = pip
    self.isRunning = true
    self.isPiPActive = false
    self.restoring = false

    let createdTimebase = tb
    // Establish 1:1 aspect ratio immediately before backgrounding.
    renderQueue.async { [weak self] in
      guard let self else { return }
      self.renderLayer = displayLayer
      self.renderTimebase = createdTimebase
      self.startTime = CFAbsoluteTimeGetCurrent()
      self.smoothedLevel = 0
      self.ensurePixelBufferPool()
      self.renderFrame()
    }
    startRenderTimer()
  }

  func update(options: PiPUpdateOptions) {
    stateLock.lock()
    let mutedChanged = state.muted != options.muted
    state.status = options.status
    state.muted = options.muted
    state.targetLevel = max(0, min(1, options.level))
    stateLock.unlock()

    if mutedChanged {
      DispatchQueue.main.async { [weak self] in
        self?.pipController?.invalidatePlaybackState()
      }
      renderQueue.async { [weak self] in
        self?.renderFrame()
      }
    }
  }

  // Called on main thread.
  func enter() {
    guard isRunning, let pip = pipController, !pip.isPictureInPictureActive else { return }
    pip.startPictureInPicture()
  }

  // Called on main thread.
  func stop() {
    isRunning = false
    restoring = false
    isPiPActive = false

    stopRenderTimer()

    if let pip = pipController {
      pip.canStartPictureInPictureAutomaticallyFromInline = false
      if pip.isPictureInPictureActive {
        pip.stopPictureInPicture()
      }
      pip.delegate = nil
    }
    pipController = nil

    if let host = hostView {
      let layer = host.displayLayer
      if #available(iOS 17.0, *) {
        layer.sampleBufferRenderer.flush()
      } else {
        layer.flushAndRemoveImage()
      }
      host.removeFromSuperview()
    }
    hostView = nil

    renderQueue.async { [weak self] in
      self?.renderLayer = nil
      self?.renderTimebase = nil
      self?.pixelBufferPool = nil
      self?.smoothedLevel = 0
    }
  }

  private func startRenderTimer() {
    stopRenderTimer()
    let source = DispatchSource.makeTimerSource(queue: renderQueue)
    let intervalMs = 1000 / Self.fps
    source.schedule(deadline: .now() + .milliseconds(intervalMs), repeating: .milliseconds(intervalMs), leeway: .milliseconds(16))
    source.setEventHandler { [weak self] in
      self?.renderFrame()
    }
    timer = source
    source.resume()
  }

  private func stopRenderTimer() {
    timer?.cancel()
    timer = nil
  }

  // MARK: - AVPictureInPictureControllerDelegate

  func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
    isPiPActive = true
    restoring = false
    onAction(["type": "started"])
    renderQueue.async { [weak self] in
      self?.renderFrame()
    }
  }

  func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
  ) {
    restoring = true
    onAction(["type": "restored"])
    completionHandler(true)
  }

  func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
    let wasRestoring = restoring
    restoring = false
    isPiPActive = false
    if !wasRestoring && isRunning {
      onAction(["type": "closed"])
    }
  }

  func pictureInPictureController(
    _ pictureInPictureController: AVPictureInPictureController,
    failedToStartPictureInPictureWithError error: Error
  ) {
    isPiPActive = false
  }

  // MARK: - AVPictureInPictureSampleBufferPlaybackDelegate

  func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, setPlaying playing: Bool) {
    let nextMuted = !playing
    stateLock.lock()
    state.muted = nextMuted
    stateLock.unlock()
    pictureInPictureController.invalidatePlaybackState()
    onAction(["type": "toggleMute", "muted": nextMuted])
    renderQueue.async { [weak self] in
      self?.renderFrame()
    }
  }

  func pictureInPictureControllerTimeRangeForPlayback(_ pictureInPictureController: AVPictureInPictureController) -> CMTimeRange {
    CMTimeRange(start: .zero, duration: .positiveInfinity)
  }

  func pictureInPictureControllerIsPlaybackPaused(_ pictureInPictureController: AVPictureInPictureController) -> Bool {
    stateLock.lock()
    let muted = state.muted
    stateLock.unlock()
    return muted
  }

  func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, didTransitionToRenderSize newRenderSize: CMVideoDimensions) {}

  func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, skipByInterval skipInterval: CMTime, completion completionHandler: @escaping () -> Void) {
    completionHandler()
  }

  // MARK: - Frame Rendering (renderQueue)

  private func ensurePixelBufferPool() {
    guard pixelBufferPool == nil else { return }
    let attributes: [CFString: Any] = [
      kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey: Self.frameSize,
      kCVPixelBufferHeightKey: Self.frameSize,
      kCVPixelBufferCGImageCompatibilityKey: true,
      kCVPixelBufferCGBitmapContextCompatibilityKey: true,
      kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
    ]
    var pool: CVPixelBufferPool?
    CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attributes as CFDictionary, &pool)
    pixelBufferPool = pool
  }

  private func renderFrame() {
    guard let displayLayer = renderLayer, let pool = pixelBufferPool else { return }

    if #available(iOS 17.0, *) {
      if displayLayer.sampleBufferRenderer.status == .failed {
        displayLayer.sampleBufferRenderer.flush()
      }
      guard displayLayer.sampleBufferRenderer.isReadyForMoreMediaData else { return }
    } else {
      if displayLayer.status == .failed {
        displayLayer.flush()
      }
      guard displayLayer.isReadyForMoreMediaData else { return }
    }

    var pixelBuffer: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pixelBuffer) == kCVReturnSuccess,
          let buffer = pixelBuffer else { return }

    stateLock.lock()
    let snapshot = state
    stateLock.unlock()

    let elapsed = max(0, CFAbsoluteTimeGetCurrent() - startTime)
    let activeTarget = snapshot.muted ? 0 : snapshot.targetLevel
    smoothedLevel += (activeTarget - smoothedLevel) * 0.35

    drawAvatarFrame(into: buffer, state: snapshot, elapsed: elapsed, level: smoothedLevel)

    guard let sampleBuffer = makeSampleBuffer(from: buffer, elapsed: elapsed) else { return }
    if #available(iOS 17.0, *) {
      displayLayer.sampleBufferRenderer.enqueue(sampleBuffer)
    } else {
      displayLayer.enqueue(sampleBuffer)
    }
  }

  private func makeSampleBuffer(from pixelBuffer: CVPixelBuffer, elapsed: Double) -> CMSampleBuffer? {
    var formatDescription: CMVideoFormatDescription?
    guard CMVideoFormatDescriptionCreateForImageBuffer(
      allocator: kCFAllocatorDefault,
      imageBuffer: pixelBuffer,
      formatDescriptionOut: &formatDescription
    ) == noErr, let format = formatDescription else { return nil }

    let pts = renderTimebase.map { CMTimebaseGetTime($0) } ?? CMTime(seconds: elapsed, preferredTimescale: 600)
    var timing = CMSampleTimingInfo(
      duration: CMTime(value: 1, timescale: CMTimeScale(Self.fps)),
      presentationTimeStamp: pts,
      decodeTimeStamp: .invalid
    )
    var sampleBuffer: CMSampleBuffer?
    guard CMSampleBufferCreateForImageBuffer(
      allocator: kCFAllocatorDefault,
      imageBuffer: pixelBuffer,
      dataReady: true,
      makeDataReadyCallback: nil,
      refcon: nil,
      formatDescription: format,
      sampleTiming: &timing,
      sampleBufferOut: &sampleBuffer
    ) == noErr, let sample = sampleBuffer else { return nil }

    if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
       CFArrayGetCount(attachments) > 0,
       let raw = CFArrayGetValueAtIndex(attachments, 0) {
      let dict = unsafeBitCast(raw, to: CFMutableDictionary.self)
      CFDictionarySetValue(
        dict,
        Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
        Unmanaged.passUnretained(kCFBooleanTrue).toOpaque()
      )
    }
    return sample
  }

  private func drawAvatarFrame(into pixelBuffer: CVPixelBuffer, state: PiPRenderState, elapsed: Double, level: Double) {
    CVPixelBufferLockBaseAddress(pixelBuffer, [])
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, []) }

    guard let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) else { return }
    let size = Self.frameSize
    let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    guard let ctx = CGContext(
      data: baseAddress,
      width: size,
      height: size,
      bitsPerComponent: 8,
      bytesPerRow: bytesPerRow,
      space: colorSpace,
      bitmapInfo: bitmapInfo
    ) else { return }

    // Flip to top-left origin so geometry and UIKit text drawing share the same coordinate space.
    ctx.translateBy(x: 0, y: CGFloat(size))
    ctx.scaleBy(x: 1, y: -1)
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    let rect = CGRect(x: 0, y: 0, width: size, height: size)
    let center = CGPoint(x: 180, y: 150)
    let t = CGFloat(elapsed)
    let lvl = CGFloat(max(0, min(1, level)))
    let effectiveStatus = state.muted ? "muted" : state.status

    // 1. Background gradient card
    let bgTop = state.dark ? RGBA(0.125, 0.106, 0.094) : RGBA(0.984, 0.945, 0.871)
    let bgBottom = state.dark ? RGBA(0.078, 0.067, 0.059) : RGBA(0.945, 0.890, 0.796)
    if let bgGradient = CGGradient(
      colorsSpace: colorSpace,
      colors: [bgTop.cgColor(colorSpace), bgBottom.cgColor(colorSpace)] as CFArray,
      locations: [0, 1]
    ) {
      ctx.drawLinearGradient(bgGradient, start: CGPoint(x: 180, y: 0), end: CGPoint(x: 180, y: 360), options: [])
    }

    // Soft radial aura behind the Bloub character
    let auraColor = effectiveStatus == "listening" ? state.accent : state.shell
    let auraAlpha: CGFloat = effectiveStatus == "muted" ? 0.08 : (state.dark ? 0.24 + lvl * 0.14 : 0.15 + lvl * 0.12)
    if let aura = CGGradient(
      colorsSpace: colorSpace,
      colors: [auraColor.alpha(auraAlpha).cgColor(colorSpace), auraColor.alpha(0).cgColor(colorSpace)] as CFArray,
      locations: [0, 1]
    ) {
      ctx.drawRadialGradient(
        aura,
        startCenter: center,
        startRadius: 20,
        endCenter: center,
        endRadius: 155,
        options: []
      )
    }

    // 2. State-driven glow rings
    drawStatusRings(ctx: ctx, center: center, state: state, effectiveStatus: effectiveStatus, t: t, level: lvl)

    // 3. Animated Bloub character
    let bobAmp: CGFloat = effectiveStatus == "talking" ? 4.5 + lvl * 4.5 : (effectiveStatus == "listening" ? 3.2 : 2.0)
    let bobY = sin(t * (effectiveStatus == "talking" ? 4.2 : 2.2)) * bobAmp
    let headCenter = CGPoint(x: center.x, y: center.y + bobY)
    let scalePulse: CGFloat = effectiveStatus == "talking" ? 1.0 + lvl * 0.045 : 1.0 + sin(t * 2.2) * 0.012

    drawBloubCharacter(
      ctx: ctx,
      center: headCenter,
      scale: scalePulse,
      state: state,
      effectiveStatus: effectiveStatus,
      t: t,
      level: lvl
    )

    // 4. Muted microphone pill badge in top-right corner
    if state.muted {
      drawMutedBadge(ctx: ctx, dark: state.dark)
    }

    // 5. Bottom name + live status pill
    drawStatusPill(ctx: ctx, state: state, effectiveStatus: effectiveStatus, t: t, level: lvl)

    // Subtle inner frame border
    ctx.setStrokeColor((state.dark ? RGBA(1, 1, 1, 0.08) : RGBA(0.26, 0.16, 0.12, 0.08)).cgColor(colorSpace))
    ctx.setLineWidth(2)
    ctx.stroke(rect.insetBy(dx: 1, dy: 1))
  }

  private func drawStatusRings(
    ctx: CGContext,
    center: CGPoint,
    state: PiPRenderState,
    effectiveStatus: String,
    t: CGFloat,
    level: CGFloat
  ) {
    ctx.saveGState()
    defer { ctx.restoreGState() }

    let listenGreen = RGBA(0.30, 0.69, 0.44)
    switch effectiveStatus {
    case "talking":
      let r1 = 92 + level * 22 + sin(t * 5.0) * 3
      let r2 = 108 + level * 32 + cos(t * 4.0) * 3
      ctx.setStrokeColor(state.shell.alpha(0.55 + level * 0.30).cgColor(colorSpace))
      ctx.setLineWidth(4.5)
      ctx.strokeEllipse(in: CGRect(x: center.x - r1, y: center.y - r1, width: r1 * 2, height: r1 * 2))

      ctx.setStrokeColor(state.accent.alpha(0.26 + level * 0.28).cgColor(colorSpace))
      ctx.setLineWidth(3.0)
      ctx.strokeEllipse(in: CGRect(x: center.x - r2, y: center.y - r2, width: r2 * 2, height: r2 * 2))

    case "listening":
      let breath = (sin(t * 2.5) + 1) * 0.5
      let r1 = 93 + breath * 6 + level * 18
      let r2 = 109 + breath * 8 + level * 24
      ctx.setStrokeColor(listenGreen.alpha(0.42 + level * 0.35).cgColor(colorSpace))
      ctx.setLineWidth(4.0)
      ctx.strokeEllipse(in: CGRect(x: center.x - r1, y: center.y - r1, width: r1 * 2, height: r1 * 2))

      ctx.setStrokeColor(state.accent.alpha(0.18 + breath * 0.16 + level * 0.22).cgColor(colorSpace))
      ctx.setLineWidth(2.5)
      ctx.strokeEllipse(in: CGRect(x: center.x - r2, y: center.y - r2, width: r2 * 2, height: r2 * 2))

    case "connecting", "thinking":
      let orbitR: CGFloat = 100
      ctx.translateBy(x: center.x, y: center.y)
      ctx.rotate(by: t * 1.45)
      ctx.setStrokeColor(state.accent.alpha(0.45).cgColor(colorSpace))
      ctx.setLineWidth(3.5)
      ctx.setLineCap(.round)
      ctx.setLineDash(phase: 0, lengths: [16, 14])
      ctx.strokeEllipse(in: CGRect(x: -orbitR, y: -orbitR, width: orbitR * 2, height: orbitR * 2))
      ctx.setLineDash(phase: 0, lengths: [])

      // Two orbiting sparkles
      ctx.setFillColor(state.shell.alpha(0.9).cgColor(colorSpace))
      ctx.fillEllipse(in: CGRect(x: orbitR - 6, y: -6, width: 12, height: 12))
      ctx.setFillColor(state.accent.alpha(0.85).cgColor(colorSpace))
      ctx.fillEllipse(in: CGRect(x: -orbitR - 5, y: -5, width: 10, height: 10))

    default:
      // Muted: calm dimmed ring
      let r: CGFloat = 92
      let mutedRing = state.dark ? RGBA(0.65, 0.60, 0.56, 0.22) : RGBA(0.40, 0.32, 0.28, 0.18)
      ctx.setStrokeColor(mutedRing.cgColor(colorSpace))
      ctx.setLineWidth(3.0)
      ctx.strokeEllipse(in: CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2))
    }
  }

  private func drawBloubCharacter(
    ctx: CGContext,
    center: CGPoint,
    scale: CGFloat,
    state: PiPRenderState,
    effectiveStatus: String,
    t: CGFloat,
    level: CGFloat
  ) {
    ctx.saveGState()
    defer { ctx.restoreGState() }

    ctx.translateBy(x: center.x, y: center.y)
    ctx.scaleBy(x: scale, y: scale)

    // Soft ground shadow
    ctx.setFillColor((state.dark ? RGBA(0, 0, 0, 0.38) : RGBA(0.26, 0.16, 0.12, 0.14)).cgColor(colorSpace))
    ctx.fillEllipse(in: CGRect(x: -60, y: 66, width: 120, height: 22))

    // Top-side Bloub ear / sprout accents
    ctx.saveGState()
    ctx.setFillColor(state.accent.cgColor(colorSpace))
    ctx.fillEllipse(in: CGRect(x: -66, y: -68, width: 32, height: 32))
    ctx.fillEllipse(in: CGRect(x: 34, y: -68, width: 32, height: 32))
    // Top crest nub
    let nubTilt = sin(t * 2.6) * 0.10
    ctx.rotate(by: nubTilt)
    ctx.fillEllipse(in: CGRect(x: -14, y: -88, width: 28, height: 26))
    ctx.restoreGState()

    // Main rounded Bloub shell body
    let shellRect = CGRect(x: -74, y: -68, width: 148, height: 138)
    let shellPath = UIBezierPath(roundedRect: shellRect, cornerRadius: 62).cgPath
    ctx.saveGState()
    ctx.addPath(shellPath)
    ctx.clip()

    let shellLight = state.shell.mixed(with: RGBA(1, 1, 1), amount: 0.18)
    let shellDark = state.shell.mixed(with: RGBA(0.12, 0.07, 0.05), amount: 0.22)
    if let shellGrad = CGGradient(
      colorsSpace: colorSpace,
      colors: [shellLight.cgColor(colorSpace), state.shell.cgColor(colorSpace), shellDark.cgColor(colorSpace)] as CFArray,
      locations: [0, 0.55, 1]
    ) {
      ctx.drawLinearGradient(shellGrad, start: CGPoint(x: -20, y: -74), end: CGPoint(x: 24, y: 74), options: [])
    }

    // Subtle specular sheen on upper-left of shell
    ctx.setFillColor(RGBA(1, 1, 1, 0.16).cgColor(colorSpace))
    ctx.fillEllipse(in: CGRect(x: -54, y: -56, width: 52, height: 24))
    ctx.restoreGState()

    // Warm faceplate oval
    let faceRect = CGRect(x: -54, y: -38, width: 108, height: 84)
    let facePath = UIBezierPath(roundedRect: faceRect, cornerRadius: 40).cgPath
    ctx.saveGState()
    ctx.addPath(facePath)
    ctx.setFillColor(state.faceplate.cgColor(colorSpace))
    ctx.fillPath()
    ctx.addPath(facePath)
    ctx.setStrokeColor(state.eyes.alpha(0.12).cgColor(colorSpace))
    ctx.setLineWidth(2.0)
    ctx.strokePath()
    ctx.restoreGState()

    // Natural periodic blink (~every 3.5 seconds, lasting ~160ms)
    let blinkCycle = t.truncatingRemainder(dividingBy: 3.5)
    let blinkAmount: CGFloat
    if blinkCycle > 3.34 {
      let progress = (blinkCycle - 3.34) / 0.16
      blinkAmount = sin(progress * .pi)
    } else {
      blinkAmount = 0
    }

    // Subtle horizontal gaze shift when thinking/connecting
    let gazeX: CGFloat = (effectiveStatus == "thinking" || effectiveStatus == "connecting") ? sin(t * 1.8) * 5.0 : 0
    let gazeY: CGFloat = (effectiveStatus == "thinking" || effectiveStatus == "connecting") ? -3.0 : 0

    // Eyes
    let eyeBaseW: CGFloat = 14
    let eyeBaseH: CGFloat = effectiveStatus == "muted" ? 11 : 18
    let eyeH = max(2.5, eyeBaseH * (1 - blinkAmount * 0.88))
    let eyeY: CGFloat = -6 + gazeY
    let leftX: CGFloat = -22 + gazeX
    let rightX: CGFloat = 22 + gazeX

    ctx.setFillColor(state.eyes.cgColor(colorSpace))
    if effectiveStatus == "talking" && level > 0.45 && blinkAmount < 0.2 {
      // Expressive happy talking eyes (curved arcs)
      ctx.setStrokeColor(state.eyes.cgColor(colorSpace))
      ctx.setLineWidth(4.5)
      ctx.setLineCap(.round)
      for ex in [leftX, rightX] {
        ctx.beginPath()
        ctx.move(to: CGPoint(x: ex - 8, y: eyeY + 2))
        ctx.addQuadCurve(to: CGPoint(x: ex + 8, y: eyeY + 2), control: CGPoint(x: ex, y: eyeY - 9))
        ctx.strokePath()
      }
    } else {
      for ex in [leftX, rightX] {
        ctx.fillEllipse(in: CGRect(x: ex - eyeBaseW / 2, y: eyeY - eyeH / 2, width: eyeBaseW, height: eyeH))
        if eyeH > 8 {
          // Tiny highlight glint
          ctx.setFillColor(RGBA(1, 1, 1, 0.72).cgColor(colorSpace))
          ctx.fillEllipse(in: CGRect(x: ex - 3.5, y: eyeY - eyeH / 2 + 2.5, width: 4.5, height: 4.5))
          ctx.setFillColor(state.eyes.cgColor(colorSpace))
        }
      }
    }

    // Soft rosy cheek dots
    let cheekColor = state.shell.alpha(0.22)
    ctx.setFillColor(cheekColor.cgColor(colorSpace))
    ctx.fillEllipse(in: CGRect(x: -44, y: 6, width: 14, height: 9))
    ctx.fillEllipse(in: CGRect(x: 30, y: 6, width: 14, height: 9))

    // Expressive mouth
    let mouthY: CGFloat = 20
    ctx.setStrokeColor(state.eyes.cgColor(colorSpace))
    ctx.setFillColor(state.eyes.cgColor(colorSpace))
    ctx.setLineWidth(3.8)
    ctx.setLineCap(.round)

    switch effectiveStatus {
    case "talking":
      let openH = 6 + level * 15 + abs(sin(t * 11.0)) * (2 + level * 5)
      let openW = 14 + level * 10
      let mouthRect = CGRect(x: -openW / 2, y: mouthY - openH / 2 + 1, width: openW, height: openH)
      let path = UIBezierPath(roundedRect: mouthRect, cornerRadius: openH / 2).cgPath
      ctx.addPath(path)
      ctx.fillPath()
      // Warm accent tongue hint when wide open
      if openH > 12 {
        ctx.setFillColor(state.shell.mixed(with: RGBA(1, 0.65, 0.6), amount: 0.45).cgColor(colorSpace))
        ctx.fillEllipse(in: CGRect(x: -openW * 0.28, y: mouthY + openH * 0.08, width: openW * 0.56, height: openH * 0.34))
      }

    case "connecting", "thinking":
      let shift = sin(t * 2.4) * 2.0
      ctx.fillEllipse(in: CGRect(x: -5.5 + shift, y: mouthY - 4, width: 11, height: 8))

    case "muted":
      ctx.beginPath()
      ctx.move(to: CGPoint(x: -10, y: mouthY + 1))
      ctx.addLine(to: CGPoint(x: 10, y: mouthY + 1))
      ctx.strokePath()

    default:
      // Listening: friendly warm smile
      ctx.beginPath()
      ctx.move(to: CGPoint(x: -13, y: mouthY - 1))
      ctx.addQuadCurve(to: CGPoint(x: 13, y: mouthY - 1), control: CGPoint(x: 0, y: mouthY + 10))
      ctx.strokePath()
    }
  }

  private func drawMutedBadge(ctx: CGContext, dark: Bool) {
    ctx.saveGState()
    defer { ctx.restoreGState() }

    let badgeRect = CGRect(x: 292, y: 20, width: 48, height: 48)
    let bg = dark ? RGBA(0.82, 0.27, 0.25, 0.92) : RGBA(0.78, 0.24, 0.22, 0.95)
    ctx.setFillColor(bg.cgColor(colorSpace))
    ctx.fillEllipse(in: badgeRect)

    // Minimal mic + diagonal slash glyph in white
    let cx = badgeRect.midX
    let cy = badgeRect.midY
    ctx.setStrokeColor(RGBA(1, 1, 1, 0.96).cgColor(colorSpace))
    ctx.setFillColor(RGBA(1, 1, 1, 0.96).cgColor(colorSpace))
    ctx.setLineWidth(2.8)
    ctx.setLineCap(.round)

    let micBody = UIBezierPath(roundedRect: CGRect(x: cx - 5, y: cy - 11, width: 10, height: 15), cornerRadius: 5).cgPath
    ctx.addPath(micBody)
    ctx.fillPath()

    ctx.beginPath()
    ctx.addArc(center: CGPoint(x: cx, y: cy - 1), radius: 9.5, startAngle: 0.15, endAngle: .pi - 0.15, clockwise: false)
    ctx.strokePath()

    ctx.beginPath()
    ctx.move(to: CGPoint(x: cx, y: cy + 8.5))
    ctx.addLine(to: CGPoint(x: cx, y: cy + 13))
    ctx.strokePath()

    // Diagonal slash
    ctx.setLineWidth(3.2)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: cx - 12, y: cy - 12))
    ctx.addLine(to: CGPoint(x: cx + 12, y: cy + 12))
    ctx.strokePath()
  }

  private func drawStatusPill(
    ctx: CGContext,
    state: PiPRenderState,
    effectiveStatus: String,
    t: CGFloat,
    level: CGFloat
  ) {
    let statusLabel: String
    let dotColor: RGBA
    switch effectiveStatus {
    case "listening":
      statusLabel = "Listening"
      dotColor = RGBA(0.30, 0.72, 0.45)
    case "talking":
      statusLabel = "Speaking"
      dotColor = state.shell
    case "thinking":
      statusLabel = "Thinking"
      dotColor = RGBA(0.91, 0.66, 0.27)
    case "connecting":
      statusLabel = "Connecting"
      dotColor = RGBA(0.91, 0.66, 0.27)
    case "muted":
      statusLabel = "Muted"
      dotColor = RGBA(0.84, 0.31, 0.29)
    default:
      statusLabel = "Live"
      dotColor = state.accent
    }

    let trimmedName = state.name.count > 14 ? String(state.name.prefix(13)) + "…" : state.name
    let title = "\(trimmedName) · \(statusLabel)"
    let textColor = state.dark ? RGBA(0.96, 0.94, 0.90).uiColor() : RGBA(0.24, 0.16, 0.12).uiColor()
    let font = UIFont.systemFont(ofSize: 18, weight: .semibold)
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: textColor]
    let attributed = NSAttributedString(string: title, attributes: attrs)
    let textSize = attributed.size()

    let dotDiameter: CGFloat = 10
    let padX: CGFloat = 18
    let gap: CGFloat = 9
    let pillHeight: CGFloat = 42
    let pillWidth = min(332, ceil(textSize.width) + padX * 2 + dotDiameter + gap)
    let pillRect = CGRect(x: (360 - pillWidth) / 2, y: 294, width: pillWidth, height: pillHeight)
    let pillPath = UIBezierPath(roundedRect: pillRect, cornerRadius: pillHeight / 2).cgPath

    ctx.saveGState()
    let pillBg = state.dark ? RGBA(0.18, 0.16, 0.14, 0.90) : RGBA(1.0, 0.985, 0.955, 0.92)
    let pillBorder = state.dark ? RGBA(1, 1, 1, 0.12) : RGBA(0.26, 0.16, 0.12, 0.12)
    ctx.addPath(pillPath)
    ctx.setFillColor(pillBg.cgColor(colorSpace))
    ctx.fillPath()
    ctx.addPath(pillPath)
    ctx.setStrokeColor(pillBorder.cgColor(colorSpace))
    ctx.setLineWidth(1.5)
    ctx.strokePath()

    // Live status dot
    let dotPulse: CGFloat = effectiveStatus == "muted" ? 0.9 : (0.65 + 0.35 * ((sin(t * 3.5) + 1) * 0.5) + level * 0.15)
    ctx.setFillColor(dotColor.alpha(min(1, dotPulse)).cgColor(colorSpace))
    let dotX = pillRect.minX + padX
    let dotY = pillRect.midY - dotDiameter / 2
    ctx.fillEllipse(in: CGRect(x: dotX, y: dotY, width: dotDiameter, height: dotDiameter))
    ctx.restoreGState()

    // Draw label text
    UIGraphicsPushContext(ctx)
    defer { UIGraphicsPopContext() }
    let textX = dotX + dotDiameter + gap
    let maxTextWidth = max(40, pillRect.maxX - padX - textX)
    let textRect = CGRect(
      x: textX,
      y: pillRect.midY - textSize.height / 2,
      width: maxTextWidth,
      height: textSize.height
    )
    attributed.draw(in: textRect)
  }

  private static func parsePalette(_ colors: [String]) -> (RGBA, RGBA, RGBA, RGBA) {
    let defaultShell = RGBA(0.78, 0.37, 0.21)      // #c75e35
    let defaultAccent = RGBA(0.47, 0.52, 0.29)     // #788449
    let defaultFace = RGBA(1.0, 0.90, 0.72)        // #ffe5b7
    let defaultEyes = RGBA(0.31, 0.18, 0.12)       // #502e1e
    guard colors.count >= 4 else {
      return (defaultShell, defaultAccent, defaultFace, defaultEyes)
    }
    return (
      RGBA.hex(colors[0], fallback: defaultShell),
      RGBA.hex(colors[1], fallback: defaultAccent),
      RGBA.hex(colors[2], fallback: defaultFace),
      RGBA.hex(colors[3], fallback: defaultEyes)
    )
  }

  private static func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let foreground = scenes.filter {
      $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive
    }
    return foreground.flatMap(\.windows).first(where: \.isKeyWindow)
      ?? foreground.flatMap(\.windows).first
      ?? scenes.flatMap(\.windows).first
  }
}
