// The iPhone's own Messages sheet (MFMessageComposeViewController), filled in for the person to edit
// and send. Nothing here sends, reads messages or opens Messages by a URL: the system sheet is the only
// way out, and the person taps Send in it. MessageStaging.swift holds the rules and the staging folder.
import ExpoModulesCore
import Foundation
import MessageUI
import UIKit

struct MessageRequestRecord: Record {
  @Field var recipients: [String] = []
  @Field var body: String = ""
  @Field var attachments: [String] = []
}

/// The sheet's delegate and its presentation's. Holds the one request until it settles. UIKit calls it
/// on the main thread only.
@MainActor
private final class ComposeSession: NSObject, MFMessageComposeViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  let lifecycle: ComposeLifecycle
  weak var controller: MFMessageComposeViewController?

  init(lifecycle: ComposeLifecycle) { self.lifecycle = lifecycle }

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
    guard lifecycle.outcome == nil, !lifecycle.isSettled else { return }
    lifecycle.finished(outcome)
    // Let MessageUI finish handling the X/Send action before starting our own transition.
    DispatchQueue.main.async { [weak self] in self?.checkPresentation() }
  }

  func checkPresentation() {
    guard let sheet = controller else { return lifecycle.interrupted() }
    let presenter = sheet.presentingViewController
    let moving = sheet.isBeingPresented || sheet.isBeingDismissed || sheet.transitionCoordinator != nil
    lifecycle.check(stillThere: presenter != nil || moving, transitioning: moving) { animated in
      // Calling dismiss on the composer itself can close only a child it presented.
      // Use the actual presenter, but never dismiss a replacement modal.
      guard let presenter, presenter.presentedViewController === sheet else { return }
      presenter.dismiss(animated: animated) { [weak sheet, lifecycle] in
        if sheet?.presentingViewController == nil { lifecycle.dismissed() }
      }
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    guard presentationController.presentedViewController === controller else { return }
    lifecycle.dismissed()
  }
}

public final class BotkinsMessagesModule: Module {
  private var session: ComposeSession?
  private let staging = MessageStaging(root: BotkinsMessagesModule.stagingRoot(), options: [.atomic, .completeFileProtection])

  public func definition() -> ModuleDefinition {
    Name("BotkinsMessages")

    OnCreate {
      // A sheet's attachments live no longer than the app process that staged them.
      self.staging.purgeAll()
    }

    OnDestroy {
      DispatchQueue.main.async { MainActor.assumeIsolated { self.endSession(dismiss: true) } }
      self.staging.purgeAll()
    }

    AsyncFunction("capabilities") { () -> [String: Any] in
      MainActor.assumeIsolated { self.capabilities() }
    }.runOnQueue(.main)

    AsyncFunction("stageData") { (data: Data, name: String, mime: String) -> [String: Any] in
      do {
        return try self.staging.stage(data: data, name: name, mime: mime).record
      } catch let failure as StageFailure {
        return failure.record
      }
    }

    AsyncFunction("discard") { (ids: [String]) in
      self.staging.discard(ids)
    }

    AsyncFunction("compose") { (request: MessageRequestRecord, promise: Promise) in
      MainActor.assumeIsolated { self.compose(request, promise: promise) }
    }.runOnQueue(.main)
  }

  @MainActor
  private func capabilities() -> [String: Any] {
    [
      "text": MFMessageComposeViewController.canSendText(),
      "attachments": MFMessageComposeViewController.canSendAttachments(),
      "types": MessageRules.types.map(\.mime).filter {
        guard let uti = MessageRules.uti(mime: $0) else { return false }
        return MFMessageComposeViewController.isSupportedAttachmentUTI(uti)
      },
      "protectedData": UIApplication.shared.isProtectedDataAvailable,
      "active": UIApplication.shared.applicationState == .active,
      "busy": liveSession() != nil,
    ]
  }

  @MainActor
  private func compose(_ request: MessageRequestRecord, promise: Promise) {
    let answer = { (outcome: MessageOutcome) in promise.resolve(outcome.record) }
    // Every early return also drops the staged files the request named: each is used once.
    let refuse = { (outcome: MessageOutcome) in
      self.staging.discard(request.attachments)
      answer(outcome)
    }
    guard liveSession() == nil else { return refuse(.busy("in-progress")) }
    guard UIApplication.shared.applicationState == .active else { return refuse(.unavailable("inactive")) }
    guard UIApplication.shared.isProtectedDataAvailable else { return refuse(.unavailable("locked")) }
    guard MFMessageComposeViewController.canSendText() else { return refuse(.unavailable("cannot-send-text")) }
    if let problem = MessageRules.requestProblem(recipients: request.recipients, body: request.body) {
      return refuse(.invalid(problem))
    }
    if !request.attachments.isEmpty, !MFMessageComposeViewController.canSendAttachments() {
      return refuse(.unavailable("attachments-unsupported"))
    }
    guard let presenter = Self.presenter(appContext) else { return refuse(.busy("presenter")) }

    let files: [(StagedMessage, Data)]
    do {
      files = try staging.take(ids: request.attachments)
    } catch let outcome as MessageOutcome {
      return answer(outcome)
    } catch {
      return answer(.invalid("attachments"))
    }

    let controller = MFMessageComposeViewController()
    if !request.recipients.isEmpty { controller.recipients = request.recipients }
    if !request.body.isEmpty { controller.body = request.body }
    for (index, (item, data)) in files.enumerated() {
      // A file the sheet won't take ends the whole request: nothing is left out quietly.
      guard MFMessageComposeViewController.isSupportedAttachmentUTI(item.uti),
            controller.addAttachmentData(data, typeIdentifier: item.uti, filename: item.name) else {
        return answer(.invalid("attachment-unsupported", index))
      }
    }

    // Every way a sheet ends (its delegate, its dismissal, presentation, endSession) runs on the main thread.
    let lifecycle = ComposeLifecycle { [weak self] outcome in
      // Frees the module for the next request, unless a newer one already holds it.
      if let self, let current = self.session, current.lifecycle.isSettled { self.session = nil }
      answer(outcome)
    }
    let session = ComposeSession(lifecycle: lifecycle)
    session.controller = controller
    controller.messageComposeDelegate = session
    self.session = session
    presenter.present(controller, animated: true) {
      // The presenter left the window while the sheet was on its way, so it never showed.
      if controller.presentingViewController == nil, lifecycle.outcome == nil { lifecycle.notPresented() }
    }
    // The presentation controller may be replaced when UIKit adapts the sheet.
    // Do not displace MessageUI's own delegate if it installed one.
    if controller.presentationController?.delegate == nil { controller.presentationController?.delegate = session }
    // UIKit refuses a presentation it can't make without calling the completion.
    if controller.presentingViewController == nil, !controller.isBeingPresented { lifecycle.notPresented() }
    else { watchPresentation(session) }
  }

  // UIKit doesn't always deliver a dismissal callback when the scene is torn down.
  @MainActor
  private func watchPresentation(_ expected: ComposeSession) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self, weak expected] in
      guard let self, let expected, self.session === expected else { return }
      expected.checkPresentation()
      if self.session === expected { self.watchPresentation(expected) }
    }
  }

  /// The open request, if its sheet is still on screen or on its way. A sheet that went away without a
  /// word from its delegate (its scene or presenter was torn down) ends its request here, so it can't
  /// hold every later one.
  @MainActor
  private func liveSession() -> ComposeSession? {
    guard let current = session else { return nil }
    if let controller = current.controller, controller.presentingViewController != nil || controller.isBeingPresented {
      return current
    }
    endSession(dismiss: false)
    return nil
  }

  @MainActor
  private func endSession(dismiss: Bool) {
    guard let session else { return }
    self.session = nil
    if dismiss, let controller = session.controller, let presenter = controller.presentingViewController,
       presenter.presentedViewController === controller {
      presenter.dismiss(animated: false)
    }
    session.lifecycle.interrupted()
  }

  /// The top view controller of the foreground scene, when it is free to present.
  @MainActor
  private static func presenter(_ appContext: AppContext?) -> UIViewController? {
    guard let top = appContext?.utilities?.currentViewController(),
          let window = top.viewIfLoaded?.window,
          let scene = window.windowScene, scene.activationState == .foregroundActive,
          top.presentedViewController == nil, !top.isBeingPresented, !top.isBeingDismissed,
          !(top is MFMessageComposeViewController) else { return nil }
    var chain: [PresenterLink] = []
    var item = window.rootViewController
    while let current = item {
      let bundle = Bundle(for: type(of: current))
      chain.append(PresenterLink(appOwned: bundle == .main || bundle.bundlePath.hasPrefix(Bundle.main.bundlePath + "/"),
                                 transitioning: current.isBeingPresented || current.isBeingDismissed || current.transitionCoordinator != nil,
                                 isAlert: current is UIAlertController))
      item = current.presentedViewController
    }
    let overlay = scene.windows.contains { $0 !== window && !$0.isHidden && $0.alpha > 0 && $0.windowLevel > window.windowLevel && $0.isKeyWindow }
    return PresenterCheck.problem(foreground: true, chain: chain, overlayBusy: overlay) == nil ? top : nil
  }

  private static func stagingRoot() -> URL {
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return caches.appendingPathComponent("botkins-message-staging", isDirectory: true)
  }
}
