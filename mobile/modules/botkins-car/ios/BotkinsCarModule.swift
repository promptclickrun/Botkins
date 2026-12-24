import AVFAudio
import ExpoModulesCore
import UIKit

/// Between JavaScript and the car's scene (plugins/carplay/CarScene.swift, in the app's own target and
/// only in a build with the CarPlay switch on). It imports no CarPlay, so every build can hold it.
@MainActor
public enum CarBridge {
  public struct Event {
    let fields: [String: Any]
    public init(_ type: String, id: String? = nil, on: Bool? = nil) {
      var fields: [String: Any] = ["type": type]
      if let id { fields["id"] = id }
      if let on { fields["on"] = on }
      self.fields = fields
    }
  }

  /// The scene draws what JavaScript shows. It is set while the car is connected.
  public static var draw: ((String) -> Void)? {
    didSet { if let last { draw?(last) } }
  }
  private static var last: String?
  private static var waiting: [Event] = []
  fileprivate static var send: (([String: Any]) -> Void)? {
    didSet {
      guard let send else { return }
      let held = waiting
      waiting = []
      for event in held { send(event.fields) }
    }
  }

  /// A car can start the app: what happens before JavaScript listens waits here, in order.
  public static func tell(_ event: Event) {
    if let send { send(event.fields) } else { waiting.append(event) }
  }

  fileprivate static func show(_ screen: String) {
    guard let draw else { return }
    last = screen
    draw(screen)
  }

  /// The car is gone: the next one starts with an empty screen.
  public static func forget() {
    draw = nil
    last = nil
  }

  private static var releasing = 0
  /// A call's engine needs a moment to stop, and iOS refuses while it runs. `voice`: a new call has the sound.
  fileprivate static func releaseAudio(attempt: Int = 0, of run: Int? = nil) {
    if run == nil { releasing += 1 }
    let mine = run ?? releasing
    guard mine == releasing, attempt < 6 else { return }
    do { try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } catch {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { MainActor.assumeIsolated { releaseAudio(attempt: attempt + 1, of: mine) } }
    }
  }
  fileprivate static func keepAudio() { releasing += 1 }
}

public final class BotkinsCarModule: Module {
  private var phone: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("BotkinsCar")
    Events("event")

    // The build switch puts the scene in Info.plist (plugins/withCarPlay.js).
    Constant("supported") { () -> Bool in
      guard #available(iOS 26.4, *) else { return false }
      let manifest = Bundle.main.object(forInfoDictionaryKey: "UIApplicationSceneManifest") as? [String: Any]
      let scenes = manifest?["UISceneConfigurations"] as? [String: Any]
      return scenes?["CPTemplateApplicationSceneSessionRoleApplication"] != nil
    }

    Function("show") { (screen: String) in
      DispatchQueue.main.async { MainActor.assumeIsolated {
        // A voice screen means a call has the sound, or is about to.
        if screen.contains("\"kind\":\"voice\"") { CarBridge.keepAudio() }
        CarBridge.show(screen)
      } }
    }
    Function("releaseAudio") {
      DispatchQueue.main.async { MainActor.assumeIsolated { CarBridge.releaseAudio() } }
    }

    // The iPhone's own window, not the car's scene.
    AsyncFunction("phoneInFront") { () -> Bool in
      MainActor.assumeIsolated {
        UIApplication.shared.connectedScenes.contains { $0.session.role == .windowApplication && $0.activationState == .foregroundActive }
      }
    }.runOnQueue(.main)

    OnStartObserving("event") { [weak self] in
      self?.phone = NotificationCenter.default.addObserver(forName: UIScene.didActivateNotification, object: nil, queue: .main) { note in
        MainActor.assumeIsolated {
          guard let scene = note.object as? UIScene, scene.session.role == .windowApplication else { return }
          CarBridge.send?(["type": "phone"])
        }
      }
      DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated {
        CarBridge.send = { fields in self?.sendEvent("event", fields) }
      } }
    }
    OnStopObserving("event") { self.stop() }
    OnDestroy { self.stop() }
  }

  private func stop() {
    if let phone { NotificationCenter.default.removeObserver(phone) }
    phone = nil
    DispatchQueue.main.async { MainActor.assumeIsolated { CarBridge.send = nil } }
  }
}
