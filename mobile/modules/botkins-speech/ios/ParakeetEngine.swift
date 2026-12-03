// Parakeet TDT 0.6B v3 (FluidAudio 0.18.5, Core ML with the int4 encoder) for dictation on this
// iPhone. The model stays loaded between recordings while memory allows; a memory warning lets it go.
import AVFoundation
import FluidAudio
import Foundation

actor ParakeetEngine {
  static let shared = ParakeetEngine()

  private var loaded: (id: String, manager: AsrManager)?

  func unload() {
    loaded = nil
  }

  /// The text of a recording (any format AVAudioFile reads; the app records 16 kHz mono WAV).
  /// `language` ("en", "de", …) only steers which script a word may be in; nil lets the model decide.
  func transcribe(model id: String, directory: URL, file: URL, language: String?) async throws -> String {
    let manager = try await load(id, directory)
    var state = TdtDecoderState.make(decoderLayers: AsrModelVersion.v3.decoderLayers)
    let hint = language.flatMap { Language(rawValue: String($0.prefix(2)).lowercased()) }
    let result = try await manager.transcribe(file, decoderState: &state, language: hint)
    return result.text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func load(_ id: String, _ directory: URL) async throws -> AsrManager {
    if let loaded, loaded.id == id { return loaded.manager }
    loaded = nil
    let models = try AsrModels.loadLocal(from: directory, version: .v3, encoderPrecision: .int4)
    let manager = AsrManager(config: .default, models: models)
    loaded = (id, manager)
    return manager
  }
}
