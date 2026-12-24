// The rules for the bot's sound between iPhone and Watch. Run by tests/watch-audio.test.ts, or by hand:
// swiftc modules/botkins-watch/ios/WatchAudioOutbox.swift targets/watch/WatchAudioInbox.swift tests/fixtures/watch-audio/main.swift -o /tmp/watch-audio && /tmp/watch-audio
import Foundation

func check(_ ok: Bool, _ what: String) {
  guard ok else { print("FAILED: " + what); exit(1) }
}
func pcm(_ byte: UInt8, _ count: Int) -> Data { Data(repeating: byte, count: count) }
let size = WatchAudioOutbox.packetBytes

// Order: cut into packets, no more than the window on the way, each byte once.
var box = WatchAudioOutbox(sessionId: "a", rate: 24_000)
let sound = Data((0..<(size * 4 + 10)).map { UInt8($0 % 251) })
check(box.add(sound), "takes sound")
var way: [WatchAudioOutbox.Packet] = []
while let packet = box.next() { way.append(packet) }
check(way.map(\.sequence) == [1, 2, 3], "window")
var inbox = WatchAudioInbox(strict: true)
var heard = Data()
func arrive(_ packet: WatchAudioOutbox.Packet) -> UInt32? {
  if inbox.take(sequence: packet.sequence, isFlush: packet.isFlush) == .play { heard.append(packet.pcm) }
  return WatchAudioOutbox.lastTaken(in: inbox.reply)
}
box.delivered(through: arrive(way[0])!)
// The second is lost, so the third must wait: a gap never plays.
check(arrive(way[2]) == 1, "gap is not taken")
check(box.failed(2), "the lost one matters")
check(box.failed(3), "and what came after it")
while let packet = box.next() { box.delivered(through: arrive(packet)!) }
check(heard == sound && box.isEmpty, "all of it, once, in order")
check(!box.failed(2), "a late failure of a delivered packet is nothing")

// An answer that got lost on its way back: the packet comes again and is not played twice.
check(box.add(pcm(1, 100)), "more")
let again = box.next()!
_ = arrive(again)
let length = heard.count
check(box.failed(again.sequence), "its answer was lost")
box.delivered(through: arrive(box.next()!)!)
check(heard.count == length && box.isEmpty, "not twice")

// Out of reach with three on their way: all come again, and only the missing ones play.
box = WatchAudioOutbox(sessionId: "r", rate: 24_000)
inbox = WatchAudioInbox(strict: true)
heard = Data()
_ = box.add(sound)
_ = arrive(box.next()!); _ = box.next(); _ = box.next()
check(box.next() == nil, "nothing more until an answer comes")
box.resend()
while let packet = box.next() { box.delivered(through: arrive(packet)!) }
check(heard == sound && box.isEmpty, "back in reach: whole and once")

// Limit: the beginning stays, the end is refused and counted.
var small = WatchAudioOutbox(sessionId: "b", rate: 100, limitSeconds: 1)
check(small.add(pcm(7, 200)) && !small.add(pcm(8, 2)) && small.refused == 2 && small.bytes == 200, "limit")
check(small.next()!.pcm == pcm(7, 200), "keeps the beginning")
check(small.add(Data([1])) && small.bytes == 200, "half a sample is nothing")

// Out of reach for a while, then interrupted: nothing old is left, and the Watch drops what it has.
box = WatchAudioOutbox(sessionId: "c", rate: 24_000)
inbox = WatchAudioInbox(strict: true)
_ = box.add(pcm(1, size * 5))
_ = box.next(); _ = box.next()
box.flush()
check(box.add(pcm(2, 10)), "a new answer after it")
let flush = box.next()!
check(flush.isFlush && inbox.take(sequence: flush.sequence, isFlush: true) == .flush, "flush first, over the gap")
let fresh = box.next()!
check(fresh.pcm == pcm(2, 10) && inbox.take(sequence: fresh.sequence, isFlush: false) == .play, "then only the new sound")

// An older iPhone sends each packet once: a gap must not silence the rest.
var old = WatchAudioInbox(strict: false)
check(old.take(sequence: 1, isFlush: false) == .play && old.take(sequence: 5, isFlush: false) == .play && old.take(sequence: 4, isFlush: false) == .ignore, "older iPhone")
check(WatchAudioOutbox.lastTaken(in: Data()) == nil, "an old session's packet gets an empty answer")

for waiting in [false, true] {
  check(WatchAudioOutbox.patience(waiting: waiting) == WatchAudioInbox.patience(waiting: waiting), "both ends wait as long")
}
print("ok")
