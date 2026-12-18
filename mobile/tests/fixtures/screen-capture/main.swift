import Foundation

// Compiled with modules/botkins-screen/ios/FrameLogic.swift by tests/screen-capture.test.ts.
// Prints "ok", or the first rule that failed.

func check(_ ok: Bool, _ what: String) {
  if !ok {
    print("failed: " + what)
    exit(1)
  }
}

func grid(_ value: (Int, Int) -> UInt8, columns: Int = 18, rows: Int = 32) -> LumaGrid {
  var cells: [UInt8] = []
  for row in 0..<rows { for column in 0..<columns { cells.append(value(column, row)) } }
  return LumaGrid(columns: columns, rows: rows, cells: cells)
}

func still(_ seq: Int, at time: Double, change: FrameChange = .material, source: FrameSource = .external, bytes: Int = 1000) -> Still {
  Still(id: "x" + String(seq), session: 1, seq: seq, capturedAt: time, seenAt: time, source: source, change: change, width: 480, height: 1040, jpeg: Data(count: bytes))
}

// Blank and protected frames.
let page = grid { column, row in UInt8((column * 13 + row * 7) % 200 + 20) }
check(!FrameLogic.isBlank(page), "a page of text is not blank")
check(FrameLogic.isBlank(grid { _, _ in 0 }), "black is blank")
check(FrameLogic.isBlank(grid { _, _ in 128 }), "a uniform gray (a protected view) is blank")
check(FrameLogic.isBlank(grid { column, _ in column == 3 ? 20 : 4 }), "near black with a faint edge is blank")
check(FrameLogic.isBlank(LumaGrid(columns: 0, rows: 0, cells: [])), "no pixels is blank")

// Change kinds.
check(FrameLogic.classify(previous: nil, next: page) == .first, "first")
check(FrameLogic.classify(previous: page, next: page) == .same, "same")
let clock = grid { column, row in row == 0 && column > 14 ? 250 : page.cells[row * 18 + column] }
check(FrameLogic.classify(previous: page, next: clock) == .minor, "a clock ticking is minor")
let keyboard = grid { column, row in row >= 20 ? 235 : page.cells[row * 18 + column] }
check(FrameLogic.classify(previous: page, next: keyboard) == .lower, "the keyboard rising is lower")
let other = grid { column, row in UInt8((column * 31 + row * 3) % 220 + 10) }
check(FrameLogic.classify(previous: page, next: other) == .material, "another page is material")
check(FrameLogic.classify(previous: grid({ _, _ in 1 }, rows: 20), next: page) == .first, "a different grid starts over")

// Sizes and rates.
let size = FrameLogic.streamSize(width: 1206, height: 2622, maxEdge: FrameLogic.maxEdge(4000))
check(size.height == 1280 && size.width % 2 == 0 && size.width < 600, "the long edge is capped at 1280")
check(FrameLogic.streamSize(width: 300, height: 600, maxEdge: 960) == (300, 600), "never scaled up")
check(FrameLogic.framesPerSecond(30) == 2 && FrameLogic.framesPerSecond(0) == 1 && FrameLogic.framesPerSecond(.nan) == 1, "rate is clamped")
check(FrameLogic.replaySeconds(60) == 15 && FrameLogic.replaySeconds(nil) == 15 && FrameLogic.replaySeconds(0.2) == 1, "replay is at most 15 s")
var gate = RateGate(framesPerSecond: 1)
check(gate.admit(0) && !gate.admit(500) && gate.admit(1000), "one frame a second")
gate.reset()
check(gate.admit(1001), "a reset gate admits at once")

// Sources.
check(FrameLogic.source(phase: .active, phaseSince: 0, now: 100) == .transition, "just active is a transition")
check(FrameLogic.source(phase: .active, phaseSince: 0, now: 500) == .app, "settled active is the app")
check(FrameLogic.source(phase: .background, phaseSince: 0, now: 500) == .external, "background is another app")
check(FrameLogic.source(phase: .returning, phaseSince: 0, now: 5000) == .transition, "returning is a transition")
check(FrameLogic.sampleSource(phase: .background, phaseSince: 100, validAfter: 100, capturedAt: 200, now: 900) == nil, "parking cannot turn a switch animation into another app")
check(FrameLogic.sampleSource(phase: .background, phaseSince: 100, validAfter: 800, capturedAt: 750, now: 880) == nil, "pre-resume and pre-blank samples are invalid")
check(FrameLogic.sampleSource(phase: .background, phaseSince: 100, validAfter: 100, capturedAt: 600, now: 2000) == nil, "stale parked frame")
check(FrameLogic.sampleSource(phase: .background, phaseSince: 100, validAfter: 100, capturedAt: 600, now: 700) == .external, "settled display frame")

// The store: bounds, blocking, holds, expiry and flush.
let store = StillStore()
for seq in 1...5 { store.addLatest(still(seq, at: Double(seq) * 1000)) }
check(store.latest.count == StillStore.latestLimit, "latest is bounded")
check(store.newest(maxAgeMs: 2000, now: 5500)?.seq == 5, "newest")
check(store.newest(maxAgeMs: 2000, now: 9000) == nil, "too old is not current")
check(store.find(id: "x5", now: 9000) == nil, "cannot bypass frame age through the still lookup")
store.seen(at: 8500)
check(store.newest(maxAgeMs: 2000, now: 9000)?.seq == 5, "an unchanged screen keeps the frame current")
check(!store.addLatest(still(6, at: 9000, bytes: FrameLogic.maxStillBytes + 1)), "an oversized frame is refused")
store.seen(at: 9000)
check(store.newest(maxAgeMs: 10_000, now: 9000) == nil, "idle must not refresh the preceding frame")
store.addLatest(still(7, at: 9000))
let held = store.hold(now: 9000, maxAgeMs: 2000)
check(held?.kind == .held && held?.expiresAt == 9000 + FrameLogic.stillTTLMs, "hold")
store.block()
check(store.newest(maxAgeMs: .infinity, now: 9000) == nil && store.hold(now: 9000, maxAgeMs: .infinity) == nil, "a blocked view has no current frame and nothing to hold")
check(store.find(id: held!.id, now: 9001) != nil, "a held still outlives a later blank view")
check(store.find(id: held!.id, now: 9000 + FrameLogic.stillTTLMs + 1) == nil, "a held still expires")
store.addLatest(still(7, at: 10_000))
check(store.newest(maxAgeMs: 2000, now: 10_000)?.seq == 7, "a good frame unblocks")
for seq in 8...20 { store.addLatest(still(seq, at: 10_000, bytes: 400_000)) }
check(store.bytes <= StillStore.byteBudget, "the byte budget holds")
store.flush()
check(store.count == 0 && store.bytes == 0 && !store.blocked, "flush")

// The view marked at the return: the one looked at, not the Home Screen on the way back.
let views = ExternalViews()
views.observe(still(1, at: 0, bytes: 3_100_000))
check(views.pick(returnAt: 2000).marked == nil, "no oversized external still")
for seq in 1...4 { views.observe(still(seq, at: Double(seq) * 1000, bytes: 400_000), availableBytes: 850_000) }
check(views.views.count == 2, "external views share the store's remaining budget")
views.clear()
views.observe(still(1, at: 0, change: .first))
views.observe(still(2, at: 800, change: .minor))
views.observe(still(3, at: 1500, change: .lower))
views.observe(still(4, at: 6000, change: .material))
let pick = views.pick(returnAt: 6400)
check(pick.marked?.seq == 3, "the newest view looked at long enough is marked, with its latest small change")
check(pick.marked?.dwellMs == 6000, "its dwell")
check(pick.candidates.map(\.seq) == [4, 3], "candidates are newest first")
for seq in 5...12 { views.observe(still(seq, at: Double(seq) * 10_000)) }
check(views.views.count == ExternalViews.limit, "views are bounded")
views.clear()
check(views.pick(returnAt: 0).marked == nil, "a blank view clears what came before")
store.offer(candidates: pick.candidates, marked: pick.marked, now: 7000)
check(store.marked?.kind == .marked && store.candidates.count == 2, "offer")
let other4 = store.candidates.first(where: { $0.seq == 4 })!
check(store.mark(id: other4.id, now: 7001)?.seq == 4, "another candidate can be marked")
check(store.mark(id: other4.id, now: 7000 + FrameLogic.stillTTLMs + 1) == nil, "an expired candidate can't")
store.release(id: store.marked!.id)
check(store.marked == nil, "release")

var files = ReplayFilesInUse()
files.begin("preview")
check(files.finish("preview"), "a completed clip can be kept")
files.begin("late")
check(files.end(keepExports: true) == ["late"], "stop keeps a finished preview but never a pending writer")
check(!files.finish("late"), "an interrupted writer cannot publish its result")
files.begin("other")
check(files.finish("other"), "a second session can record")
check(files.end(keepExports: false) == ["other"], "a later session cannot delete a handed-off preview")
files.begin("off")
check(files.cancelWriters() == ["off"] && !files.finish("off"), "turning replay off cancels pending exports")
print("ok")
