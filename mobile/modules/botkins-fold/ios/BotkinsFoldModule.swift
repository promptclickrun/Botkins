import ExpoModulesCore
import UIKit

// The pose of a folding iPhone (iPhone Duo, iOS 27.1) for the app's layout: the hinge (closed,
// partly open, open, with its angle), the band the fold takes on the inner display (the "division"
// reserved region, in window points), and which edge holds the vertical bar (the side rail the
// system moves the status bar, toolbar and tab bar into). A phone without a hinge reports
// `hinge: nil` and no fold; before iOS 27.1 nothing is reported at all.
//
// Read once with `state()`; while JavaScript listens, "changed" carries every change.
public final class BotkinsFoldModule: Module {
  private var watcher: AnyObject?

  /** The hardware models that fold (iPhone Duo). A simulator says its model in the environment. */
  private static let foldingModels: Set<String> = ["iPhone19,4"]
  private static let folds: Bool = {
    if let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return foldingModels.contains(simulated) }
    var info = utsname()
    uname(&info)
    let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
    return foldingModels.contains(model)
  }()

  public func definition() -> ModuleDefinition {
    Name("BotkinsFold")
    Events("changed")
    Function("hasWorkBar") { () -> Bool in
      if #available(iOS 27.1, *) { return Self.folds }
      return false
    }
    View(ChatWorkAnchor.self) {
      Events("onWorkPress", "onWorkReady")
      Prop("items") { (view: ChatWorkAnchor, items: [[String: String]]) in
        view.update(items)
      }
    }

    // Only a folding iPhone is watched. On every other iPhone nothing here runs at all: build 14
    // attached the hinge interaction on all phones with iOS 27.1, which could not be tried on a
    // real one, and that build lost its connection on real iPhones.
    Function("available") { () -> Bool in
      if #available(iOS 27.1, *) { return Self.folds }
      return false
    }

    AsyncFunction("state") { () -> [String: Any] in
      // Runs on the main queue (runOnQueue below); the windows and the watcher are the main actor's.
      MainActor.assumeIsolated {
        if #available(iOS 27.1, *), Self.folds {
          return (self.watcher as? FoldWatcher)?.last ?? FoldWatcher.read(FoldWatcher.keyWindow(), hinge: nil)
        }
        return ["hinge": NSNull(), "edge": NSNull(), "fold": NSNull()]
      }
    }.runOnQueue(.main)

    OnStartObserving {
      Task { @MainActor in
        guard #available(iOS 27.1, *), Self.folds, self.watcher == nil else { return }
        let watcher = FoldWatcher { [weak self] state in self?.sendEvent("changed", state) }
        self.watcher = watcher
        watcher.start()
      }
    }

    OnStopObserving {
      Task { @MainActor in
        if #available(iOS 27.1, *) { (self.watcher as? FoldWatcher)?.stop() }
        self.watcher = nil
      }
    }
  }
}

@available(iOS 27.1, *)
@MainActor
final class FoldWatcher {
  private let send: ([String: Any]) -> Void
  private weak var window: UIWindow?
  private var interaction: UIHingeInteraction?
  private var traits: UITraitChangeRegistration?
  private var observers: [NSObjectProtocol] = []
  private var hinge: UIHinge?
  private var boundsObservation: NSKeyValueObservation?
  var last: [String: Any]?

  init(send: @escaping ([String: Any]) -> Void) {
    self.send = send
  }

  static func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let windows = scenes.flatMap(\.windows)
    return windows.first(where: \.isKeyWindow) ?? windows.first
  }

  static func read(_ window: UIWindow?, hinge: UIHinge?) -> [String: Any] {
    guard let window else { return ["hinge": NSNull(), "edge": NSNull(), "fold": NSNull()] }
    // The bar's edge is resolved for the content, so read it from the root view controller.
    let traits = window.rootViewController?.traitCollection ?? window.traitCollection
    let edge: Any = switch traits.verticalBarEdge {
    case .leading: "leading"
    case .trailing: "trailing"
    default: NSNull()
    }
    var state: [String: Any] = ["edge": edge]
    if let hinge {
      let status = switch hinge.status {
      case .closed: "closed"
      case .partiallyOpen: "partial"
      case .fullyOpen: "open"
      default: "unknown"
      }
      state["hinge"] = status
      state["angle"] = Double(hinge.angle)
    } else {
      state["hinge"] = NSNull()
    }
    state["window"] = ["width": Double(window.bounds.width), "height": Double(window.bounds.height)]
    // Frames are in window points and already contain UIKit's interactive margins.
    var regions: [[String: Any]] = []
    for (kind, samples) in [("division", window.reservedRegions(kind: .division, options: [.includeInactive])),
                            ("occlusion", window.reservedRegions(kind: .occlusion, options: [.includeInactive]))] {
      for region in samples {
        let r = region.frame, m = region.margins
        let frame = ["x": Double(r.minX), "y": Double(r.minY), "width": Double(r.width), "height": Double(r.height)]
        let margins = ["left": Double(m.left), "top": Double(m.top), "right": Double(m.right), "bottom": Double(m.bottom)]
        regions.append(["kind": kind, "active": region.isActive, "frame": frame, "margins": margins])
        if kind == "division", region.isActive, state["fold"] == nil { state["fold"] = frame }
      }
    }
    state["regions"] = regions
    if state["fold"] == nil { state["fold"] = NSNull() }
    return state
  }

  func start() {
    attach()
    // The scene may connect after JavaScript starts listening, and a fold can swap windows.
    for name in [UIWindow.didBecomeKeyNotification, UIScene.didActivateNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.attach() }
      })
    }
  }

  func stop() {
    boundsObservation = nil
    if let interaction, let window { window.removeInteraction(interaction) }
    if let traits, let window { window.unregisterForTraitChanges(traits) }
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    interaction = nil
    traits = nil
    window = nil
    hinge = nil
  }

  private func attach() {
    guard let next = Self.keyWindow() else { return }
    if next !== window {
      if let interaction, let window { window.removeInteraction(interaction) }
      if let traits, let window { window.unregisterForTraitChanges(traits) }
      window = next
      hinge = nil
      // A quarter turn on the inner display can leave both size classes unchanged.
      boundsObservation = next.observe(\.bounds, options: [.old, .new]) { [weak self] _, change in
        guard change.oldValue?.size != change.newValue?.size else { return }
        DispatchQueue.main.async { self?.report() }
      }
      let interaction = UIHingeInteraction { [weak self, weak next] _, update in
        MainActor.assumeIsolated {
          guard let next, self?.window === next else { return }
          self?.hinge = update.hinge
          self?.report()
        }
      }
      next.addInteraction(interaction)
      self.interaction = interaction
      let watched = UITraitCollection.systemTraitsAffectingVerticalBarEdge + [UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]
      traits = next.registerForTraitChanges(watched) { [weak self] (_: UIWindow, _: UITraitCollection) in
        // The fold's region follows the new layout a moment later.
        DispatchQueue.main.async { self?.report() }
      }
    }
    report()
  }

  private func report() {
    guard let window else { return }
    let state = Self.read(window, hinge: hinge)
    if let last, (last as NSDictionary).isEqual(to: state) { return }
    last = state
    send(state)
  }
}
