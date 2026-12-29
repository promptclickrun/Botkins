import ExpoModulesCore
import UIKit

// Send layout changes on iPhone Duo. The fold and camera can change without a size-class
// change, and turning the hinge by a degree need not change the layout at all.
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
    // Protocol support only. hasWorkBar still decides whether this device can host items.
    Function("hasWorkMenus") { () -> Bool in true }
    View(ChatWorkAnchor.self) {
      Events("onWorkPress", "onWorkReady")
      Prop("items") { (view: ChatWorkAnchor, items: [[String: String]]) in
        view.update(items)
      }
    }

    // Only a folding iPhone is watched. On every other iPhone nothing here runs at all: build 14
    // attached a hinge interaction on all phones with iOS 27.1, which could not be tried on a
    // real one, and that build lost its connection on real iPhones.
    Function("available") { () -> Bool in
      if #available(iOS 27.1, *) { return Self.folds }
      return false
    }

    AsyncFunction("state") { () -> [String: Any] in
      // Runs on the main queue (runOnQueue below); the windows and the watcher are the main actor's.
      MainActor.assumeIsolated {
        if #available(iOS 27.1, *), Self.folds {
          return (self.watcher as? FoldWatcher)?.last ?? FoldWatcher.read(FoldWatcher.keyWindow())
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
final class FoldWatcher: UIView {
  private let send: ([String: Any]) -> Void
  private var observers: [NSObjectProtocol] = []
  private(set) var last: [String: Any]?

  init(send: @escaping ([String: Any]) -> Void) {
    self.send = send
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    accessibilityElementsHidden = true
    autoresizingMask = [.flexibleWidth, .flexibleHeight]
    let watched = UITraitCollection.systemTraitsAffectingVerticalBarEdge + [UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]
    registerForTraitChanges(watched) { (view: FoldWatcher, _: UITraitCollection) in
      view.setNeedsUpdateConstraints()
    }
  }

  required init?(coder: NSCoder) { fatalError("Use init(send:)") }

  static func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let active = scenes.filter { $0.activationState == .foregroundActive }
    return (active.isEmpty ? scenes : active).compactMap(\.keyWindow).first
  }

  static func read(_ view: UIView?) -> [String: Any] {
    guard let view else { return ["hinge": NSNull(), "edge": NSNull(), "fold": NSNull()] }
    let traits = view.window?.rootViewController?.traitCollection ?? view.traitCollection
    let edge: Any = switch traits.verticalBarEdge {
    case .leading: "leading"
    case .trailing: "trailing"
    default: NSNull()
    }
    var state: [String: Any] = ["edge": edge, "hinge": NSNull()]
    state["window"] = ["width": Double(view.bounds.width), "height": Double(view.bounds.height)]
    // Only active regions affect layout. Frames already include UIKit's interactive margins.
    var regions: [[String: Any]] = []
    for (kind, samples) in [("division", view.reservedRegions(kind: .division)),
                            ("occlusion", view.reservedRegions(kind: .occlusion))] {
      for region in samples {
        let r = region.frame, m = region.margins
        let frame = ["x": Double(r.minX), "y": Double(r.minY), "width": Double(r.width), "height": Double(r.height)]
        let margins = ["left": Double(m.left), "top": Double(m.top), "right": Double(m.right), "bottom": Double(m.bottom)]
        regions.append(["kind": kind, "active": true, "frame": frame, "margins": margins])
        if kind == "division", state["fold"] == nil {
          state["fold"] = frame
          state["hinge"] = "partial" // Compatibility with bundles that read the legacy fold field.
        }
      }
    }
    state["regions"] = regions
    if state["fold"] == nil { state["fold"] = NSNull() }
    return state
  }

  func start() {
    for name in [UIWindow.didBecomeKeyNotification, UIScene.didActivateNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.attach() }
      })
    }
    attach()
  }

  func stop() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers = []
    removeFromSuperview()
  }

  private func attach() {
    guard let next = Self.keyWindow() else { return }
    if next !== window {
      removeFromSuperview()
      frame = next.bounds
      next.insertSubview(self, at: 0)
    }
    setNeedsUpdateConstraints()
  }

  override var bounds: CGRect {
    didSet {
      if bounds.size != oldValue.size { setNeedsUpdateConstraints() }
    }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    setNeedsUpdateConstraints()
  }

  // UIKit tracks reservedRegions reads in this pass and calls it again when a region changes,
  // including a half turn that swaps sides without changing the bounds.
  override func updateConstraints() {
    defer { super.updateConstraints() }
    guard let window, bounds.size == window.bounds.size else { return }
    let state = Self.read(self)
    if let last, (last as NSDictionary).isEqual(to: state) { return }
    last = state
    send(state)
  }
}
