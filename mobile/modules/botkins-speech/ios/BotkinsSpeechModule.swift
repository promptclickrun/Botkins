// Speech models on this iPhone, for JavaScript (modules/botkins-speech/index.ts):
//
//   memoryMB                                 the phone's memory, to hide models it can't hold
//   status(ids) -> { id: { installed, installing, bytes } }
//   install(plan) -> resolves when every file is checked and in place; events "progress" { id, received, total }
//   cancel(id), remove(id) -> Bool
//   speak({ model, text, voice?, defaultVoice, output }) -> { samples }   Phonon, a WAV at the file URL `output`
//   voices({ model, defaultVoice }) -> [String]
//   transcribe({ model, file, language? }) -> String                       Parakeet
//
// Nothing here talks to the computer, and nothing falls back to anything: a failure rejects with
// a plain sentence and the caller decides what happens next.
import ExpoModulesCore
import Foundation
import UIKit

struct SpeakOptions: Record {
  @Field var model: String = ""
  @Field var text: String = ""
  @Field var voice: String? = nil
  @Field var defaultVoice: String = "default"
  @Field var output: String = ""
}

struct VoicesOptions: Record {
  @Field var model: String = ""
  @Field var defaultVoice: String = "default"
}

struct TranscribeOptions: Record {
  @Field var model: String = ""
  @Field var file: String = ""
  @Field var language: String? = nil
}

private struct Refusal: Error, CustomStringConvertible {
  let description: String
}

/** Progress at most four times a second, and always the last. Called from URLSession's queue. */
private final class Pace: @unchecked Sendable {
  private let lock = NSLock()
  private var last = Date.distantPast

  func due(final: Bool) -> Bool {
    lock.withLock {
      let now = Date()
      guard final || now.timeIntervalSince(last) > 0.25 else { return false }
      last = now
      return true
    }
  }
}

public final class BotkinsSpeechModule: Module {
  private let store = ModelStore.shared
  private var memoryObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("BotkinsSpeech")

    Events("progress")

    Constant("memoryMB") { Int(ProcessInfo.processInfo.physicalMemory / 1_048_576) }

    OnCreate {
      self.memoryObserver = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { _ in
        Task {
          await PhononEngine.shared.unload()
          await ParakeetEngine.shared.unload()
        }
      }
    }

    OnDestroy {
      if let observer = self.memoryObserver { NotificationCenter.default.removeObserver(observer) }
    }

    Function("status") { (ids: [String]) -> [String: [String: Any]] in
      var result: [String: [String: Any]] = [:]
      for id in ids {
        result[id] = ["installed": self.store.isInstalled(id), "installing": self.store.installing(id), "bytes": self.store.bytes(id)]
      }
      return result
    }

    AsyncFunction("install") { (plan: [String: Any]) async throws in
      let data = try JSONSerialization.data(withJSONObject: plan)
      guard let decoded = try? JSONDecoder().decode(InstallPlan.self, from: data) else { throw Refusal(description: "That model can't be installed.") }
      let pace = Pace()
      do {
        try await self.store.install(decoded) { received, total in
          guard pace.due(final: received >= total) else { return }
          self.sendEvent("progress", ["id": decoded.id, "received": received, "total": total])
        }
      } catch is CancellationError {
        throw Refusal(description: "canceled")
      } catch let error as URLError where error.code == .cancelled {
        throw Refusal(description: "canceled")
      } catch {
        throw Refusal(description: Self.installMessage(error))
      }
    }

    Function("cancel") { (id: String) in
      self.store.cancel(id)
    }

    Function("remove") { (id: String) -> Bool in
      self.store.remove(id)
    }

    AsyncFunction("speak") { (options: SpeakOptions) async throws -> [String: Any] in
      guard self.store.isInstalled(options.model) else { throw Refusal(description: "That voice isn't on this phone.") }
      guard let output = URL(string: options.output), output.isFileURL else { throw Refusal(description: "That sound can't be saved.") }
      let text = String(options.text.prefix(20_000)).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { throw Refusal(description: "There is nothing to read.") }
      do {
        let samples = try await PhononEngine.shared.synthesize(model: options.model, directory: self.store.directory(options.model), text: text, voice: options.voice, fallbackVoice: options.defaultVoice, output: output)
        return ["samples": samples]
      } catch is CancellationError {
        throw Refusal(description: "canceled")
      } catch {
        throw Refusal(description: "This phone couldn't read that aloud.")
      }
    }

    AsyncFunction("voices") { (options: VoicesOptions) async throws -> [String] in
      guard self.store.isInstalled(options.model) else { return [] }
      return (try? await PhononEngine.shared.voices(model: options.model, directory: self.store.directory(options.model), fallbackVoice: options.defaultVoice)) ?? []
    }

    AsyncFunction("transcribe") { (options: TranscribeOptions) async throws -> String in
      guard self.store.isInstalled(options.model) else { throw Refusal(description: "That dictation model isn't on this phone.") }
      guard let file = URL(string: options.file), file.isFileURL else { throw Refusal(description: "Nothing was recorded.") }
      do {
        return try await ParakeetEngine.shared.transcribe(model: options.model, directory: self.store.directory(options.model), file: file, language: options.language)
      } catch {
        throw Refusal(description: "This phone couldn't read that.")
      }
    }
  }

  private static func installMessage(_ error: Error) -> String {
    switch error {
    case let error as URLError where error.code == .notConnectedToInternet || error.code == .networkConnectionLost:
      return "The download stopped because the internet connection was lost. Try again when you're online."
    case let error as CocoaError where error.code == .fileWriteOutOfSpace:
      return "There isn't enough free space on this phone. Free some space, then try again."
    case StoreError.checksum, StoreError.incomplete, is ZipFolder.Failure:
      return "The download was damaged. Try again."
    default:
      return "The model couldn't be downloaded. Try again."
    }
  }
}
