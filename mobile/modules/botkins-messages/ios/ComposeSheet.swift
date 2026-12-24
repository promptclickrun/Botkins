// Shows the iPhone's Messages sheet and always closes it again. UIKit and MessageUI only (no Expo), so
// tests/fixtures/message-sheet/simulator runs this file with the real sheet in a simulator. What to do
// at each look is decided in MessageStaging.swift.
import MessageUI
import ObjectiveC
import UIKit

/// One sheet. The Messages controller doesn't keep its delegate, so the sheet itself keeps this object:
/// its X and Send always have someone to answer them, whatever the module or the request did meanwhile.
@MainActor
final class ComposeSheet: NSObject, MFMessageComposeViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  private static var key: UInt8 = 0

  private let lifecycle: ComposeLifecycle
  private weak var controller: MFMessageComposeViewController?
  /// Holds the controller while iOS keeps it back, until it shows or its time is up.
  private var coming: MFMessageComposeViewController?
  private var asked: TimeInterval = 0

  init(_ controller: MFMessageComposeViewController, answer: @escaping (MessageOutcome) -> Void) {
    self.controller = controller
    lifecycle = ComposeLifecycle(settle: answer)
    super.init()
    controller.messageComposeDelegate = self
    objc_setAssociatedObject(controller, &Self.key, self, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
  }

  /// The person may still be working in it.
  var isDraft: Bool { controller != nil && lifecycle.isDraft }

  func isShowing(_ other: UIViewController) -> Bool { other === controller }

  func present(from presenter: UIViewController) {
    guard let controller else { return }
    coming = controller
    asked = ProcessInfo.processInfo.systemUptime
    presenter.present(controller, animated: true) { [weak self] in self?.look() }
    // Do not displace MessageUI's own delegate if it installed one.
    if controller.presentationController?.delegate == nil { controller.presentationController?.delegate = self }
    watch()
  }

  /// The request is over for the app: the sheet closes, also one that hasn't come yet.
  func abandon() {
    lifecycle.abandoned()
    look()
  }

  /// Compares the screen with the request. Returns false once there is nothing left to look after.
  @discardableResult
  func look() -> Bool {
    let attached = controller?.presentingViewController != nil
    let moving = controller.map { $0.isBeingPresented || $0.isBeingDismissed || $0.transitionCoordinator != nil } ?? false
    let step = lifecycle.look(attached: attached, moving: moving, waited: ProcessInfo.processInfo.systemUptime - asked)
    if attached || lifecycle.isSettled { coming = nil }
    switch step {
    case .wait: return controller != nil
    case .done: return false
    case .close(let animated):
      close(animated: animated)
      return true
    }
  }

  private func close(animated: Bool) {
    // Calling dismiss on the composer itself can close only a child it presented. Use the actual
    // presenter, but never dismiss a replacement modal.
    guard let controller, let presenter = controller.presentingViewController, presenter.presentedViewController === controller else { return }
    presenter.dismiss(animated: animated) { [weak controller, lifecycle] in
      if controller?.presentingViewController == nil { lifecycle.dismissed() }
    }
  }

  // UIKit doesn't always say that a sheet came or went (a held one, a scene that is torn down). An
  // open draft is looked at once a second, one that should come or go more often.
  private func watch() {
    DispatchQueue.main.asyncAfter(deadline: .now() + (lifecycle.shown && lifecycle.isDraft ? 1 : 0.25)) { [weak self] in
      guard let self, self.look() else { return }
      self.watch()
    }
  }

  nonisolated func messageComposeViewController(_ controller: MFMessageComposeViewController, didFinishWith result: MessageComposeResult) {
    let outcome: MessageOutcome
    switch result {
    // "sent" only means the person tapped Send and Messages took the message; it says nothing about delivery.
    case .sent: outcome = .submitted
    case .cancelled: outcome = .cancelled
    case .failed: outcome = .failed("compose-failed")
    @unknown default: outcome = .failed("unknown-result")
    }
    // The delegate protocol does not declare a MainActor requirement. Keep the
    // result ahead of dismissal callbacks without handing UIKit objects across queues.
    if Thread.isMainThread { MainActor.assumeIsolated { finish(outcome) } }
    else { DispatchQueue.main.async { self.finish(outcome) } }
  }

  private func finish(_ outcome: MessageOutcome) {
    lifecycle.finished(outcome)
    // Let MessageUI finish handling the X/Send action before starting our own transition.
    DispatchQueue.main.async { self.look() }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    guard presentationController.presentedViewController === controller else { return }
    lifecycle.dismissed()
  }
}

/// Opens one sheet at a time, from the app's own top screen.
@MainActor
final class ComposeOpener {
  /// How long something that goes away by itself (a transition, a closing alert) is waited for.
  static let patience: TimeInterval = 2

  private var sheet: ComposeSheet?
  private var waiting = false
  private var closed = false

  /// A draft is open, on its way, or about to be. A sheet that is only still closing doesn't count.
  func isBusy() -> Bool {
    sheet?.look()
    return waiting || sheet?.isDraft == true
  }

  /// `check` runs again at every try, since the phone may be locked or left meanwhile. `make` runs once,
  /// when the way is free. `answer` is called once.
  func open(check: @escaping () -> MessageOutcome?, make: @escaping () -> Result<MFMessageComposeViewController, MessageOutcome>, answer: @escaping (MessageOutcome) -> Void) {
    guard !isBusy() else { return answer(.busy("in-progress")) }
    waiting = true
    attempt(until: ProcessInfo.processInfo.systemUptime + Self.patience, check: check, make: make, answer: answer)
  }

  /// The module goes away: nothing opens after this, and an open sheet closes.
  func close() {
    closed = true
    sheet?.abandon()
    sheet = nil
  }

  private func attempt(until: TimeInterval, check: @escaping () -> MessageOutcome?, make: @escaping () -> Result<MFMessageComposeViewController, MessageOutcome>, answer: @escaping (MessageOutcome) -> Void) {
    if let problem = closed ? .interrupted : check() {
      waiting = false
      return answer(problem)
    }
    // A finished sheet that is still up is closed again rather than left in the way.
    sheet?.look()
    let (presenter, obstacle) = Self.presenter { [sheet] in sheet?.isShowing($0) == true }
    if let obstacle {
      guard obstacle.passing, ProcessInfo.processInfo.systemUptime < until else {
        waiting = false
        return answer(.busy(obstacle.reason, obstacle.detail))
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.attempt(until: until, check: check, make: make, answer: answer) }
      return
    }
    waiting = false
    guard let presenter else { return answer(.busy("no-screen")) }
    switch make() {
    case .failure(let outcome): answer(outcome)
    case .success(let controller):
      let next = ComposeSheet(controller, answer: answer)
      sheet = next
      next.present(from: presenter)
    }
  }

  /// The app's top screen when the sheet may open from it, else what is in the way. `finished` tells
  /// this app's last Messages sheet, which has its result and is on its way out.
  static func presenter(finished: (UIViewController) -> Bool = { _ in false }) -> (UIViewController?, Obstacle?) {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.filter { $0.activationState == .foregroundActive }
    guard let scene = scenes.first(where: { $0.windows.contains(where: \.isKeyWindow) }) ?? scenes.first else { return (nil, PresenterCheck.obstacle(chain: [])) }
    let visible = scene.windows.filter { !$0.isHidden && $0.alpha > 0 && $0.rootViewController != nil }
    let own = visible.filter { $0.windowLevel.rawValue <= UIWindow.Level.normal.rawValue }
    guard let window = own.first(where: \.isKeyWindow) ?? own.last else { return (nil, PresenterCheck.obstacle(chain: [])) }
    let chain = controllers(in: window)
    let above = visible.first { $0.windowLevel.rawValue > window.windowLevel.rawValue && $0.isKeyWindow }
    let obstacle = PresenterCheck.obstacle(chain: chain.map { link($0, finished: finished) }, above: above.map { controllers(in: $0).map { link($0, finished: finished) } })
    guard obstacle == nil, let top = chain.last, top.viewIfLoaded?.window != nil else { return (nil, obstacle ?? PresenterCheck.obstacle(chain: [])) }
    return (top, nil)
  }

  private static func controllers(in window: UIWindow) -> [UIViewController] {
    var chain: [UIViewController] = []
    var item = window.rootViewController
    while let current = item {
      chain.append(current)
      item = current.presentedViewController
    }
    return chain
  }

  private static func link(_ controller: UIViewController, finished: (UIViewController) -> Bool) -> PresenterLink {
    PresenterLink(name: String(describing: type(of: controller)), appOwned: isAppOwned(type(of: controller)),
                  transitioning: controller.isBeingPresented || controller.transitionCoordinator != nil,
                  leaving: controller.isBeingDismissed || finished(controller), isAlert: controller is UIAlertController)
  }

  /// iOS may name the app's folder with or without /private: compare the resolved paths.
  private static func isAppOwned(_ type: AnyClass) -> Bool {
    let bundle = Bundle(for: type)
    let app = Bundle.main.bundleURL.resolvingSymlinksInPath().path
    return bundle == .main || bundle.bundleURL.resolvingSymlinksInPath().path.hasPrefix(app + "/")
  }
}
