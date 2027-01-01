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

// Same bounded queue as Output. No sound device or private samples needed.
func checkPlaybackCancellation() {
  let queue = NeuPlaybackQueue()
  var callbacks: [@Sendable () -> Void] = []
  // The epoch changed after capacity became available. This used to leak a slot.
  precondition(!queue.submit(valid: { false }) { _ in fatalError("scheduled after cancel") })
  for _ in 0..<5 {
    precondition(queue.submit(valid: { true }) { callbacks.append($0) })
  }
  let started = DispatchGroup(), finished = DispatchGroup()
  started.enter()
  finished.enter()
  DispatchQueue.global().async {
    started.leave()
    precondition(!queue.submit(valid: { true }) { _ in fatalError("scheduled after stop") })
    finished.leave()
  }
  precondition(started.wait(timeout: .now() + 1) == .success)
  Thread.sleep(forTimeInterval: 0.02)
  precondition(finished.wait(timeout: .now()) == .timedOut)
  var flushes = 0
  queue.stop { flushes += 1 }
  queue.stop { flushes += 1 }
  precondition(finished.wait(timeout: .now() + 1) == .success)
  precondition(flushes == 1 && !queue.drain())
  let restart = NeuPlaybackQueue()
  precondition(restart.submit(valid: { true }) { done in done() })
  callbacks.forEach { $0() }
  precondition(restart.drain())
  restart.stop {}
}

checkPlaybackCancellation()
print("NeuTTS playback cancellation, full queue, repeated stop and restart passed")
