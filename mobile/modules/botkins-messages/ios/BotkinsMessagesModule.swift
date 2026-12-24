// The iPhone's own Messages sheet (MFMessageComposeViewController), filled in for the person to edit
// and send. Nothing here sends, reads messages or opens Messages by a URL: the system sheet is the only
// way out, and the person taps Send in it. ComposeSheet.swift opens and closes it. MessageStaging.swift
// holds the rules and the staging folder.
import ExpoModulesCore
import Foundation
import MessageUI
import UIKit

struct MessageRequestRecord: Record {
  @Field var recipients: [String] = []
  @Field var body: String = ""
  @Field var attachments: [String] = []
}

public final class BotkinsMessagesModule: Module {
  /// Made and used on the main thread only.
  @MainActor private lazy var opener = ComposeOpener()
  private let staging = MessageStaging(root: BotkinsMessagesModule.stagingRoot(), options: [.atomic, .completeFileProtection])

  public func definition() -> ModuleDefinition {
    Name("BotkinsMessages")

    OnCreate {
      // A sheet's attachments live no longer than the app process that staged them.
      self.staging.purgeAll()
    }

    OnDestroy {
      DispatchQueue.main.async { MainActor.assumeIsolated { self.opener.close() } }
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
      "busy": opener.isBusy(),
    ]
  }

  @MainActor
  private func compose(_ request: MessageRequestRecord, promise: Promise) {
    opener.open(check: { Self.problem(request) }, make: { self.sheet(for: request) }) { outcome in
      // Whatever the outcome, the staged files the request named are gone: each is used once.
      self.staging.discard(request.attachments)
      promise.resolve(outcome.record)
    }
  }

  @MainActor
  private static func problem(_ request: MessageRequestRecord) -> MessageOutcome? {
    if UIApplication.shared.applicationState != .active { return .unavailable("inactive") }
    if !UIApplication.shared.isProtectedDataAvailable { return .unavailable("locked") }
    if !MFMessageComposeViewController.canSendText() { return .unavailable("cannot-send-text") }
    if let problem = MessageRules.requestProblem(recipients: request.recipients, body: request.body) { return .invalid(problem) }
    if !request.attachments.isEmpty, !MFMessageComposeViewController.canSendAttachments() { return .unavailable("attachments-unsupported") }
    return nil
  }

  @MainActor
  private func sheet(for request: MessageRequestRecord) -> Result<MFMessageComposeViewController, MessageOutcome> {
    let files: [(StagedMessage, Data)]
    do {
      files = try staging.take(ids: request.attachments)
    } catch let outcome as MessageOutcome {
      return .failure(outcome)
    } catch {
      return .failure(.invalid("attachments"))
    }
    let controller = MFMessageComposeViewController()
    if !request.recipients.isEmpty { controller.recipients = request.recipients }
    if !request.body.isEmpty { controller.body = request.body }
    for (index, (item, data)) in files.enumerated() {
      // A file the sheet won't take ends the whole request: nothing is left out quietly.
      guard MFMessageComposeViewController.isSupportedAttachmentUTI(item.uti),
            controller.addAttachmentData(data, typeIdentifier: item.uti, filename: item.name) else {
        return .failure(.invalid("attachment-unsupported", index))
      }
    }
    return .success(controller)
  }

  private static func stagingRoot() -> URL {
    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return caches.appendingPathComponent("botkins-message-staging", isDirectory: true)
  }
}
