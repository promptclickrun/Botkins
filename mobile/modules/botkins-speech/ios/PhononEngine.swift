// Phonon (Gradium's ptts 0.8.0, PhononCore on the Neural Engine) for reading aloud on this iPhone.
// One model stays loaded between replies (loading takes about half a second; the first load after
// an install compiles the Core ML models for this phone, about 10 s). Each part is written to a WAV
// file that the app plays in order, the way it plays parts from the computer.
import Foundation
import PhononTTS

actor PhononEngine {
  static let shared = PhononEngine()

  private var loaded: (id: String, phonon: Phonon)?

  func unload() {
    loaded = nil
  }

  /// Writes `text` in `voice` to a 16-bit mono WAV at `output`. A voice the model doesn't have reads in its default.
  func synthesize(model id: String, directory: URL, text: String, voice: String?, fallbackVoice: String, output: URL) async throws -> Int {
    let phonon = try await load(id, directory)
    let wanted = (voice?.isEmpty == false ? voice! : fallbackVoice)
    if phonon.voice != wanted {
      do { try await phonon.setVoice(wanted) } catch { try await phonon.setVoice(fallbackVoice) }
    }
    let samples = try await phonon.synthesize(text)
    try Task.checkCancellation()
    try Wav.encode(samples, sampleRate: Int(Phonon.sampleRate)).write(to: output, options: .atomic)
    return samples.count
  }

  /// The voices the installed model has, its default first.
  func voices(model id: String, directory: URL, fallbackVoice: String) async throws -> [String] {
    let phonon = try await load(id, directory)
    return phonon.voices.sorted { lhs, rhs in
      if (lhs == fallbackVoice) != (rhs == fallbackVoice) { return lhs == fallbackVoice }
      return lhs.localizedStandardCompare(rhs) == .orderedAscending
    }
  }

  private func load(_ id: String, _ directory: URL) async throws -> Phonon {
    if let loaded, loaded.id == id { return loaded.phonon }
    loaded = nil
    let phonon = try await Phonon.load(models: directory, language: .english)
    loaded = (id, phonon)
    return phonon
  }
}

enum Wav {
  /// Mono 16-bit PCM WAV. A NaN from a model plays as silence instead of trapping.
  static func encode(_ samples: [Float], sampleRate: Int) -> Data {
    var data = Data()
    func append<T: FixedWidthInteger>(_ value: T) { withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) } }
    let payload = UInt32(samples.count * 2)
    data.append(contentsOf: Array("RIFF".utf8)); append(UInt32(36) + payload)
    data.append(contentsOf: Array("WAVEfmt ".utf8)); append(UInt32(16))
    append(UInt16(1)); append(UInt16(1)); append(UInt32(sampleRate)); append(UInt32(sampleRate * 2))
    append(UInt16(2)); append(UInt16(16))
    data.append(contentsOf: Array("data".utf8)); append(payload)
    data.reserveCapacity(data.count + samples.count * 2)
    for sample in samples {
      let clamped = sample.isFinite ? min(max(sample, -1), 1) : 0
      append(Int16((clamped * Float(Int16.max)).rounded()))
    }
    return data
  }
}
