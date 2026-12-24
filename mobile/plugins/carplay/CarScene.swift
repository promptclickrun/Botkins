import AVFAudio
internal import BotkinsCar
import CallKit
import CarPlay
internal import Expo
import React
import UIKit

/// Botkins on the car's screen. It draws what src/features/car shows and reports what happens there.
/// It decides nothing about a call, except whether the person opened the app or CarPlay did.
@available(iOS 26.4, *)
final class CarScene: UIResponder, CPTemplateApplicationSceneDelegate {
  private struct Screen: Decodable {
    struct Bot: Decodable {
      let id: String
      let titles: [String]
      let look: CarLook
    }
    struct State: Decodable, Hashable {
      let id: String
      let titles: [String]
    }
    let kind: String
    var title: String?
    var subtitle: String?
    var busy: Bool?
    var bots: [Bot]?
    var alert: String?
    var bot: String?
    var state: String?
    var states: [State]?
    var look: CarLook?
  }

  private var car: CPInterfaceController?
  private var watching: [NSObjectProtocol] = []

  // MARK: - Connecting, opening and leaving

  func templateApplicationScene(_ scene: CPTemplateApplicationScene, didConnect controller: CPInterfaceController) {
    car = controller
    drawing += 1
    controller.setRootTemplate(list(title: "Connecting", subtitle: nil, busy: true), animated: false) { _, _ in }
    cameBack = Self.wasInFront
    watching.append(NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { note in
      guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
      MainActor.assumeIsolated { CarBridge.tell(.init("interrupted", on: type == .began)) }
    })
    CarBridge.draw = { [weak self] in self?.draw($0) }
    Self.startReact()
  }

  func templateApplicationScene(_ scene: CPTemplateApplicationScene, didDisconnectInterfaceController controller: CPInterfaceController) {
    // Unplugging sends the app to the background first. In front until then: CarPlay shows it again next time.
    if let left, -left.timeIntervalSinceNow < 3 { Self.wasInFront = true }
    for observer in watching { NotificationCenter.default.removeObserver(observer) }
    watching = []
    CarBridge.forget()
    CarBridge.tell(.init("closed"))
    car = nil
    voice = nil
    alerting = false
    shown = false
    drawing += 1
  }

  /// CarPlay opens what was in front when the car was last unplugged, and goes back to the app after a
  /// phone call. Neither is the person opening Botkins, so neither may start the microphone.
  private var cameBack = false
  private var shown = false
  private var left: Date?
  private let calls = CXCallObserver()
  private static var wasInFront: Bool {
    get { UserDefaults.standard.bool(forKey: "botkins.car.inFront") }
    set { UserDefaults.standard.set(newValue, forKey: "botkins.car.inFront") }
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    guard !shown else { return }
    shown = true
    Self.wasInFront = true
    CarBridge.tell(.init("opened", on: cameBack))
    cameBack = false
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    guard shown else { return }
    shown = false
    left = Date()
    Self.wasInFront = false
    cameBack = calls.calls.contains { !$0.hasEnded }
    CarBridge.tell(.init("away"))
  }

  /// A car can start the app with no window. This is the same React host a window uses later.
  private static func startReact() {
    guard let factory = (UIApplication.shared.delegate as? ExpoReactNativeFactoryProvider)?.reactNativeFactory else { return }
    // Nil in a release build, which has no developer menu (see plugins/shortcuts/ChatShortcuts.swift).
    let menu: RCTDevMenuConfiguration = factory.devMenuConfiguration ?? (RCTDevMenuConfiguration.default() as RCTDevMenuConfiguration?) ?? RCTDevMenuConfiguration()
    factory.rootViewFactory.initializeReactHost(launchOptions: nil, bundleConfiguration: factory.bundleConfiguration, devMenuConfiguration: menu)
  }

  // MARK: - Drawing

  private static let pictures = DispatchQueue(label: "app.botkins.car.pictures", qos: .userInitiated)
  private var drawing = 0
  private var alerting = false
  private var voice: (template: CPVoiceControlTemplate, key: Int)?
  private var wanted = ""
  private var settling = false

  private func draw(_ json: String) {
    guard let car, let screen = try? JSONDecoder().decode(Screen.self, from: Data(json.utf8)) else { return }
    drawing += 1
    let mine = drawing
    let scale = max(car.carTraitCollection.displayScale, 2)
    if screen.kind == "voice" {
      wanted = screen.state ?? "connecting"
      var hash = Hasher()
      hash.combine(screen.bot)
      hash.combine(screen.states)
      hash.combine(screen.look)
      let key = hash.finalize()
      if voice?.key == key { return settle() }
      paint({ Self.states(screen, scale: scale) }, of: mine) { [weak self] states in self?.showVoice(states, key: key) }
    } else if let bots = screen.bots {
      let side = min(CPGridTemplate.maximumGridButtonImageSize.width, CPGridTemplate.maximumGridButtonImageSize.height)
      paint({ bots.map { CarFace.draw($0.look, points: side, scale: scale) } }, of: mine) { [weak self] faces in
        let buttons = zip(bots, faces).map { bot, face in
          CPGridButton(titleVariants: bot.titles, image: face) { _ in CarBridge.tell(.init("tap", id: bot.id)) }
        }
        self?.show(CPGridTemplate(title: "Talk to", gridButtons: buttons), alert: screen.alert)
      }
    } else {
      show(list(title: screen.title ?? "", subtitle: screen.subtitle, busy: screen.busy == true), alert: nil)
    }
  }

  /// Pictures are made off the main thread. A screen that was replaced meanwhile is dropped.
  private func paint<T>(_ make: @escaping () -> T, of mine: Int, then apply: @escaping (T) -> Void) {
    Self.pictures.async { [weak self] in
      let made = make()
      DispatchQueue.main.async { [weak self] in if self?.drawing == mine { apply(made) } }
    }
  }

  private func list(title: String, subtitle: String?, busy: Bool) -> CPListTemplate {
    let list = CPListTemplate(title: "Botkins", sections: [])
    list.emptyViewTitleVariants = [title]
    if let subtitle, !subtitle.isEmpty { list.emptyViewSubtitleVariants = [subtitle] }
    list.showsSpinnerWhileEmpty = busy
    return list
  }

  /// Each screen is the root, so there is never a second one below it or a Back button beside the team's.
  private func show(_ template: CPTemplate, alert: String?) {
    voice = nil
    let present = { [weak self] in
      guard let self, let alert, self.car?.rootTemplate === template else { return }
      let actions = [
        CPAlertAction(title: "Try again", style: .default) { [weak self] _ in self?.answer("retry") },
        CPAlertAction(title: "Your team", style: .cancel) { [weak self] _ in self?.answer("dismiss") },
      ]
      self.alerting = true
      self.car?.presentTemplate(CPAlertTemplate(titleVariants: [alert], actions: actions), animated: true) { [weak self] shown, _ in if !shown { self?.alerting = false } }
    }
    replace(with: template, then: present)
  }

  private func replace(with template: CPTemplate, then next: @escaping () -> Void) {
    let set = { [weak self] in
      _ = self?.car?.setRootTemplate(template, animated: false) { done, _ in if done { next() } }
    }
    guard alerting else { return set() }
    alerting = false
    car?.dismissTemplate(animated: false) { _, _ in set() }
  }

  private func answer(_ event: String) {
    guard alerting else { return }
    alerting = false
    car?.dismissTemplate(animated: true) { _, _ in CarBridge.tell(.init(event)) }
  }

  // MARK: - The voice screen

  private func showVoice(_ states: [CPVoiceControlState], key: Int) {
    let template = CPVoiceControlTemplate(voiceControlStates: states)
    let team = CPBarButton(image: Self.symbol("square.grid.2x2.fill", "Your team")) { _ in CarBridge.tell(.init("end")) }
    // The header hides this conformance from an app that also runs on older versions; from iOS 26.4 it is there.
    (template as NSObject as? any CPBarButtonProviding)?.leadingNavigationBarButtons = [team]
    voice = (template, key)
    replace(with: template) { [weak self] in self?.settle() }
  }

  /// CarPlay ignores changes that come too fast, so this asks again until the screen says what is true.
  private func settle() {
    guard let voice, car?.rootTemplate === voice.template, voice.template.activeStateIdentifier != wanted else { return }
    voice.template.activateVoiceControlState(withIdentifier: wanted)
    guard !settling else { return }
    settling = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
      self?.settling = false
      self?.settle()
    }
  }

  private static func states(_ screen: Screen, scale: CGFloat) -> [CPVoiceControlState] {
    let background = screen.look.flatMap(CarFace.background)
    return (screen.states ?? []).map { state in
      let face = screen.look.map { picture($0, state.id, scale) }
      let made: CPVoiceControlState
      if #available(iOS 27.0, *) {
        made = CPVoiceControlState(identifier: state.id, titleVariants: state.titles, image: face, backgroundImage: background, repeats: true)
      } else {
        made = CPVoiceControlState(identifier: state.id, titleVariants: state.titles, image: face, repeats: true)
      }
      let muted = state.id == "muted"
      let mute = CPButton(image: symbol(muted ? "mic.fill" : "mic.slash.fill", muted ? "Unmute" : "Mute")) { _ in CarBridge.tell(.init("mute")) }
      mute.title = muted ? "Unmute" : "Mute"
      let end = CPButton(image: symbol("xmark", "End")) { _ in CarBridge.tell(.init("end")) }
      end.title = "End"
      made.actionButtons = [mute, end]
      return made
    }
  }

  /// CarPlay shows at most 150 points here. Only the working dots move.
  private static func picture(_ look: CarLook, _ state: String, _ scale: CGFloat) -> UIImage {
    func face(_ eyes: String? = nil, dots: Int? = nil) -> UIImage { CarFace.draw(look, points: 150, scale: scale, eyes: eyes, dots: dots) }
    switch state {
    case "working": return UIImage.animatedImage(with: (1...3).map { face("curious", dots: $0) }, duration: 1.8) ?? face("curious", dots: 3)
    case "speaking": return face("smile")
    case "muted": return face("sleepy")
    default: return face()
    }
  }

  private static func symbol(_ name: String, _ label: String) -> UIImage {
    let image = UIImage(systemName: name) ?? UIImage()
    image.accessibilityLabel = label
    return image
  }
}
