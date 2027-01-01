import Foundation

for path in CommandLine.arguments.dropFirst() {
  let source = URL(fileURLWithPath: path)
  if path.hasSuffix("short.wav") {
    precondition((try? VoiceSample.decode(source)) == nil)
  } else {
    let data = try VoiceSample.decode(source)
    try data.write(to: source.appendingPathExtension("pcm"))
  }
}
