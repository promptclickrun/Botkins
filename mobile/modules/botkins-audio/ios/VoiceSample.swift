import AVFoundation

// File decoding has no recording session and requires no microphone access.
enum VoiceSample {
  private struct InvalidSample: Error {}

  static func decode(_ uri: URL) throws -> Data {
    let info = try uri.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard info.isRegularFile == true, let size = info.fileSize, size > 0, size <= (8 << 20) else { throw InvalidSample() }
    let file = try AVAudioFile(forReading: uri, commonFormat: .pcmFormatFloat32, interleaved: false)
    let fmt = file.processingFormat
    guard file.length > 0, (1...2).contains(fmt.channelCount), (8000...96000).contains(fmt.sampleRate),
          Double(file.length) <= fmt.sampleRate * 12,
          let input = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 8192),
          let mono = AVAudioFormat(standardFormatWithSampleRate: fmt.sampleRate, channels: 1),
          let mixed = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: input.frameCapacity),
          let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
          let buffer = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: 192000),
          let converter = AVAudioConverter(from: mono, to: output) else { throw InvalidSample() }
    var failure: NSError?
    var failed = false
    let result = converter.convert(to: buffer, error: &failure) { requested, status in
      guard file.framePosition < file.length else { status.pointee = .endOfStream; return nil }
      do {
        try file.read(into: input, frameCount: min(requested, input.frameCapacity))
      } catch { failed = true }
      guard !failed, input.frameLength > 0, let channels = input.floatChannelData, let samples = mixed.floatChannelData else {
        status.pointee = .endOfStream
        return nil
      }
      mixed.frameLength = input.frameLength
      for i in 0..<Int(input.frameLength) {
        samples[0][i] = fmt.channelCount == 2 ? (channels[0][i] + channels[1][i]) * 0.5 : channels[0][i]
      }
      status.pointee = .haveData
      return mixed
    }
    guard !failed, result != .error, failure == nil, let samples = buffer.int16ChannelData?[0],
          buffer.frameLength >= 32000 else { throw InvalidSample() }
    return Data(buffer: UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
  }
}
