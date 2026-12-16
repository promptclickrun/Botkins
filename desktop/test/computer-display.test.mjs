// Isolated tests for desktop/desktop/computer-display.mjs (no real OS display or device interaction).
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openComputerDisplay } from "../desktop/computer-display.mjs";
import { ComputerUse } from "../desktop/computer-use.mjs";
import { headlessHost } from "../desktop/host/headless.mjs";
import { x11Screen } from "../desktop/host/x11screen.mjs";
import { MAX_EVENTS, MAX_EXPANDED, MAX_TEXT } from "../desktop/link/input.mjs";
import { screenAdapter } from "../desktop/screenshare.mjs";

// Minimal valid baseline JPEG with 640x400 SOF0 header (same format as x11screen.test.mjs).
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x80,
  0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]);

function fakeElectron({
  displays = [
    { id: 77, label: "Studio Display", size: { width: 2560, height: 1440 }, scaleFactor: 2, bounds: { x: 1512, y: 0, width: 2560, height: 1440 } },
    { id: 1, label: "", size: { width: 1512, height: 982 }, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1512, height: 982 } },
  ],
  primaryIndex = 1,
  recording = "granted",
  trusted = true,
  empty = false,
  jpegBytes = VALID_JPEG,
} = {}) {
  const state = { displays, primaryIndex, recording, trusted, empty, jpegBytes };
  const captureRequests = [];
  const screen = {
    getPrimaryDisplay: () => state.displays[state.primaryIndex],
    getAllDisplays: () => state.displays,
  };
  const desktopCapturer = {
    getSources: async (opts) => {
      captureRequests.push(opts);
      return state.displays.map((d) => ({
        id: `screen:${d.id}:0`,
        display_id: String(d.id),
        thumbnail: {
          isEmpty: () => state.empty,
          getSize: () => opts.thumbnailSize,
          toJPEG: () => Buffer.from(state.jpegBytes),
        },
      }));
    },
  };
  const systemPreferences = {
    getMediaAccessStatus: () => state.recording,
    isTrustedAccessibilityClient: () => state.trusted,
  };
  return { state, captureRequests, screen, desktopCapturer, systemPreferences };
}

test("never invokes CUA client or CUA methods even on a real ComputerUse instance with computerUse disabled", async () => {
  const fake = fakeElectron();
  const adapter = screenAdapter({ ...fake, platform: "darwin" });
  const throwingClient = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "close" || prop === "stop") return () => {};
        throw new Error(`CUA client property "${String(prop)}" must never be accessed`);
      },
    },
  );
  const computer = new ComputerUse(
    { state: { settings: { computerUse: false } } },
    { client: throwingClient, screenAdapter: () => adapter, platform: "darwin", env: {} },
  );
  for (const method of ["apps", "observe", "act", "desktop", "status", "requestPermission", "secureSetValue", "preflightAct"]) {
    computer[method] = () => {
      throw new Error(`CUA method "${method}" must never be invoked`);
    };
  }

  const injected = [];
  const disp = await openComputerDisplay(computer, {
    inject: async (batch) => {
      injected.push(batch);
    },
  });
  try {
    assert.equal(disp.id, "1");
    assert.equal(disp.width, 1512);
    assert.equal(disp.height, 982);
    const shot = await disp.capture();
    assert.ok(Buffer.isBuffer(shot.jpeg));
    assert.equal(shot.width, 1280);
    assert.equal(shot.height, 831);
    await disp.send([{ type: "click", x: 0.5, y: 0.25 }]);
    assert.equal(injected.length, 1);
    assert.equal(injected[0].display.id, "1");
    assert.deepEqual(injected[0].events, [{ type: "click", x: 0.5, y: 0.25 }]);
  } finally {
    disp.close();
  }
});

test("rejects missing computer or unavailable screenAdapter", async () => {
  await assert.rejects(openComputerDisplay(null), /not available|isn't available/i);
  await assert.rejects(openComputerDisplay({}), /isn't available/i);
  await assert.rejects(openComputerDisplay({ screenAdapter: () => null }), /isn't available/i);
  await assert.rejects(openComputerDisplay({ screenAdapter: () => ({ displays: async () => [] }) }), /isn't available/i);
});

test("supports macOS and Windows display selection, JPEG validation, and non-numeric ID guard", async () => {
  // macOS: primary "1" by default, secondary "2" when requested.
  const mac = fakeElectron();
  const macComputer = {
    screenAdapter: () => screenAdapter({ ...mac, platform: "darwin" }),
    platform: "darwin",
    env: {},
  };
  const secondary = await openComputerDisplay(macComputer, { display: "2", inject: async () => {} });
  assert.deepEqual([secondary.id, secondary.width, secondary.height], ["2", 2560, 1440]);
  secondary.close();

  for (const badDisplay of ["3", "../1", "", "   ", 0, -1, {}, true]) {
    await assert.rejects(
      openComputerDisplay(macComputer, { display: badDisplay, inject: async () => {} }),
      /That display isn't available/,
    );
  }

  // Windows: displays are sorted primary first, then left-to-right by bounds.x.
  const winDisplays = [
    { id: 30, label: "Right", size: { width: 1920, height: 1080 }, scaleFactor: 1, bounds: { x: 1920, y: 0 } },
    { id: 10, label: "Main", size: { width: 1920, height: 1080 }, scaleFactor: 1, bounds: { x: 0, y: 0 } },
    { id: 20, label: "Left", size: { width: 1280, height: 720 }, scaleFactor: 1, bounds: { x: -1280, y: 0 } },
  ];
  const win = fakeElectron({ displays: winDisplays, primaryIndex: 1, recording: "denied", trusted: false });
  const winSent = [];
  const winDisp = await openComputerDisplay(
    { screenAdapter: () => screenAdapter({ ...win, platform: "win32" }), platform: "win32", env: {} },
    { display: 2, inject: async (batch) => void winSent.push(batch) },
  );
  assert.deepEqual([winDisp.id, winDisp.width, winDisp.height], ["2", 1280, 720]);
  await winDisp.send([{ type: "rightClick", x: 0.25, y: 0.75 }]);
  assert.equal(winSent[0].display.label, "Left");
  winDisp.close();

  // Multi-display real macOS/Windows injector rejects non-numeric display IDs before invoking OS tools.
  const nonNumeric = {
    screenAdapter: () => ({
      displays: async () => [
        { id: "main", width: 1440, height: 900, primary: true },
        { id: "ext", width: 1920, height: 1080, primary: false },
      ],
      capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
      permissions: async () => ({ screenRecording: true, accessibility: true }),
    }),
    platform: "darwin",
    env: {},
  };
  await assert.rejects(openComputerDisplay(nonNumeric, { display: "ext" }), /not supported by the input injector/);

  // Capture JPEG validation: Uint8Array conversion, jpegSize fallback, non-JPEG and oversized rejection.
  let frame = { jpeg: new Uint8Array(VALID_JPEG), width: 0, height: 0 };
  const custom = await openComputerDisplay(
    {
      screenAdapter: () => ({
        displays: async () => [{ id: "1", width: 1440, height: 900, primary: true }],
        capture: async () => frame,
        permissions: async () => ({ screenRecording: true, accessibility: true }),
      }),
      platform: "darwin",
      env: {},
    },
    { inject: async () => {} },
  );
  const fromHeader = await custom.capture();
  assert.ok(Buffer.isBuffer(fromHeader.jpeg));
  assert.deepEqual([fromHeader.width, fromHeader.height], [640, 400]);

  frame = { jpeg: Buffer.from("not-a-jpeg"), width: 640, height: 400 };
  await assert.rejects(custom.capture(), /couldn't be captured/);

  const huge = Buffer.alloc(3 * 1024 * 1024 + 16);
  huge[0] = 0xff;
  huge[1] = 0xd8;
  frame = { jpeg: huge, width: 640, height: 400 };
  await assert.rejects(custom.capture(), /too large/);

  frame = { jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), width: 0, height: 0 };
  await assert.rejects(custom.capture(), /invalid frame dimensions/);
  custom.close();
});

test("rechecks stable display dimensions, identity, topology, and mid-capture changes", async () => {
  // Reject invalid initial dimensions and duplicate IDs.
  await assert.rejects(
    openComputerDisplay(
      {
        screenAdapter: () => ({
          displays: async () => [{ id: "1", width: 0, height: 900, primary: true }],
          capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
        }),
        platform: "darwin",
        env: {},
      },
      { inject: async () => {} },
    ),
    /invalid dimensions/,
  );
  await assert.rejects(
    openComputerDisplay(
      {
        screenAdapter: () => ({
          displays: async () => [
            { id: "1", width: 1440, height: 900, primary: true },
            { id: "1", width: 1920, height: 1080, primary: false },
          ],
          capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
        }),
        platform: "darwin",
        env: {},
      },
      { inject: async () => {} },
    ),
    /inconsistent/,
  );

  // Reject if dimensions change during open's async permissions() check.
  let openDisplays = [{ id: "1", label: "Main", width: 1440, height: 900, primary: true }];
  await assert.rejects(
    openComputerDisplay(
      {
        screenAdapter: () => ({
          displays: async () => openDisplays,
          capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
          permissions: async () => {
            openDisplays = [{ id: "1", label: "Main", width: 1920, height: 1080, primary: true }];
            return { screenRecording: true, accessibility: true };
          },
        }),
        platform: "darwin",
        env: {},
      },
      { inject: async () => {} },
    ),
    /dimensions changed/,
  );

  // Live rechecks on capture() and send().
  let displays = [
    { id: "1", label: "Main", width: 1440, height: 900, primary: true },
    { id: "2", label: "Side", width: 1920, height: 1080, primary: false },
  ];
  let captureCount = 0;
  let injectCount = 0;
  let resizeDuringCapture = false;
  let activeAdapter = {
    displays: async () => displays,
    capture: async () => {
      captureCount++;
      if (resizeDuringCapture) {
        displays = [{ id: "1", label: "Main", width: 1280, height: 800, primary: true }, displays[1]];
      }
      return { jpeg: VALID_JPEG, width: 640, height: 400 };
    },
    permissions: async () => ({ screenRecording: true, accessibility: true }),
  };
  const computer = { screenAdapter: () => activeAdapter, platform: "darwin", env: {} };
  const primary = await openComputerDisplay(computer, { display: "1", inject: async () => void injectCount++ });
  const secondary = await openComputerDisplay(computer, { display: "2", inject: async () => void injectCount++ });

  // Unplugging secondary display: primary "1" stays valid, secondary "2" fails.
  displays = [{ id: "1", label: "Main", width: 1440, height: 900, primary: true }];
  await primary.send([{ type: "click", x: 0.5, y: 0.5 }]);
  assert.equal(injectCount, 1);
  await assert.rejects(secondary.capture(), /no longer available/);
  await assert.rejects(secondary.send([{ type: "click", x: 0.5, y: 0.5 }]), /no longer available/);
  assert.equal(injectCount, 1);

  // Non-primary topology change (3rd monitor added while using "2") rejects to prevent positional mis-clicks.
  displays = [
    { id: "1", label: "Main", width: 1440, height: 900, primary: true },
    { id: "2", label: "Side", width: 1920, height: 1080, primary: false },
    { id: "3", label: "Third", width: 1920, height: 1080, primary: false },
  ];
  await assert.rejects(secondary.send([{ type: "click", x: 0.5, y: 0.5 }]), /topology changed/);
  assert.equal(injectCount, 1);

  // Dimension change on primary rejects both capture and send without touching capture/inject.
  displays = [{ id: "1", label: "Main", width: 2560, height: 1440, primary: true }];
  await assert.rejects(primary.capture(), /dimensions changed.*1440x900 -> 2560x1440/);
  await assert.rejects(primary.send([{ type: "click", x: 0.5, y: 0.5 }]), /dimensions changed/);
  assert.equal(captureCount, 0);
  assert.equal(injectCount, 1);

  // Label change on same dimensions rejects.
  displays = [{ id: "1", label: "Other Monitor", width: 1440, height: 900, primary: true }];
  await assert.rejects(primary.send([{ type: "click", x: 0.5, y: 0.5 }]), /Display "1" changed/);
  assert.equal(injectCount, 1);

  // Mid-capture resize rejects before returning a stale frame.
  displays = [
    { id: "1", label: "Main", width: 1440, height: 900, primary: true },
    { id: "2", label: "Side", width: 1920, height: 1080, primary: false },
  ];
  resizeDuringCapture = true;
  await assert.rejects(primary.capture(), /dimensions changed/);
  assert.equal(captureCount, 1);

  // Adapter disappearing after open rejects cleanly.
  activeAdapter = null;
  await assert.rejects(primary.capture(), /isn't available/);
  await assert.rejects(primary.send([{ type: "click", x: 0.5, y: 0.5 }]), /isn't available/);

  primary.close();
  secondary.close();
});

test("enforces permissions at open and rechecks revocations on capture and send", async () => {
  // macOS "not-determined" is rejected (granted().screenRecording === false) so no OS modal is triggered.
  const notDetermined = fakeElectron({ recording: "not-determined", trusted: true });
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => screenAdapter({ ...notDetermined, platform: "darwin" }), platform: "darwin", env: {} },
      { inject: async () => {} },
    ),
    /screen recording/i,
  );

  // Denied accessibility is rejected at open.
  const noAccess = fakeElectron({ recording: "granted", trusted: false });
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => screenAdapter({ ...noAccess, platform: "darwin" }), platform: "darwin", env: {} },
      { inject: async () => {} },
    ),
    /accessibility/i,
  );

  // Live revocations after open block capture/send before invoking underlying adapter/injector.
  const live = fakeElectron({ recording: "granted", trusted: true });
  let injected = 0;
  const disp = await openComputerDisplay(
    { screenAdapter: () => screenAdapter({ ...live, platform: "darwin" }), platform: "darwin", env: {} },
    { inject: async () => void injected++ },
  );
  live.state.recording = "denied";
  await assert.rejects(disp.capture(), /screen recording/i);
  assert.equal(live.captureRequests.length, 0);

  live.state.recording = "granted";
  live.state.trusted = false;
  await assert.rejects(disp.send([{ type: "click", x: 0.5, y: 0.5 }]), /accessibility/i);
  assert.equal(injected, 0);
  disp.close();

  // Failing permissions() fails closed instead of assuming granted.
  await assert.rejects(
    openComputerDisplay(
      {
        screenAdapter: () => ({
          displays: async () => [{ id: "1", width: 1440, height: 900, primary: true }],
          capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
          permissions: async () => {
            throw new Error("TCC lookup failed");
          },
        }),
        platform: "darwin",
        env: {},
      },
      { inject: async () => {} },
    ),
    /TCC lookup failed/,
  );
});

test("handles Linux Electron X11 inputBounds, Wayland, headless, and unsupported platform quirks", async () => {
  // Electron Linux X11 with multi-monitor nativeOrigin passes bounds and rechecks stability.
  const linuxDisplays = [
    { id: 11, label: "Primary", nativeOrigin: { x: 1200, y: 0 }, size: { width: 800, height: 600 }, scaleFactor: 2 },
    { id: 22, label: "Secondary", nativeOrigin: { x: 0, y: 250 }, size: { width: 1200, height: 720 }, scaleFactor: 1 },
  ];
  const fake = fakeElectron({ displays: linuxDisplays, primaryIndex: 0 });
  const sent = [];
  const linuxAdapter = screenAdapter({ ...fake, platform: "linux", sessionType: "x11" });
  const disp = await openComputerDisplay(
    { screenAdapter: () => linuxAdapter, platform: "linux", env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" } },
    { display: "1", inject: async (batch) => void sent.push(batch) },
  );
  await disp.send([{ type: "click", x: 0.5, y: 0.5 }]);
  assert.deepEqual(sent[0].bounds, { x: 1200, y: 0, width: 1600, height: 1200 });

  // Shifting nativeOrigin invalidates both capture and send without invoking inject.
  linuxDisplays[0].nativeOrigin = { x: 1400, y: 0 };
  await assert.rejects(disp.capture(), /input bounds changed/);
  await assert.rejects(disp.send([{ type: "click", x: 0.5, y: 0.5 }]), /input bounds changed/);
  assert.equal(sent.length, 1);
  disp.close();

  // Ambiguous nativeOrigin on multi-monitor Linux X11 fails fast at open.
  linuxDisplays[0].nativeOrigin = linuxDisplays[1].nativeOrigin;
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => linuxAdapter, platform: "linux", env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" } },
      { display: "1", inject: async () => {} },
    ),
    /coordinates for that display are unavailable/i,
  );

  // Multi-monitor Linux without inputBounds fails fast at open (linuxInjector cannot locate monitor).
  await assert.rejects(
    openComputerDisplay(
      {
        screenAdapter: () => ({
          displays: async () => [
            { id: "1", width: 1440, height: 900, primary: true },
            { id: "2", width: 1920, height: 1080, primary: false },
          ],
          capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
        }),
        platform: "linux",
        env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" },
      },
      { inject: async () => {} },
    ),
    /X11 monitor could not be located/,
  );

  // Wayland sessions (explicit XDG_SESSION_TYPE or WAYLAND_DISPLAY without DISPLAY) are refused.
  const oneDisplay = {
    displays: async () => [{ id: "1", width: 1440, height: 900, primary: true }],
    capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
  };
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => oneDisplay, platform: "linux", env: { XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" } },
      { inject: async () => {} },
    ),
    /Wayland/,
  );
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => oneDisplay, platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } },
      { inject: async () => {} },
    ),
    /Wayland/,
  );

  // Missing xdotool (dirs: []) and unsupported OS fail fast with Link's clear errors.
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => oneDisplay, platform: "linux", env: { DISPLAY: ":20", XDG_SESSION_TYPE: "x11" } },
      { dirs: [] },
    ),
    /xdotool/i,
  );
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => oneDisplay, platform: "freebsd", env: {} },
      { inject: async () => {} },
    ),
    /isn't available on this system/,
  );

  // Headless host without DISPLAY reports display unavailable cleanly (not macOS System Settings wording).
  const headless = headlessHost({ env: {}, platform: "linux" });
  await assert.rejects(
    openComputerDisplay({ screenAdapter: () => headless.screen, platform: "linux", env: {} }, { inject: async () => {} }),
    /Viewing the screen is not available on this host/,
  );
});

test("works with managed Linux x11Screen and real Link linuxInjector using fake local tools (no real X server)", { skip: process.platform === "win32" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bk-managed-display-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const managedBin = join(root, ".local", "share", "botkins-desktop-tools", "bin");
  mkdirSync(managedBin, { recursive: true });
  const shotPath = join(root, "shot.jpg");
  const logPath = join(root, "xdotool.log");
  writeFileSync(shotPath, VALID_JPEG);

  // Fake xdotool answers odd managed geometry (801x601) and logs injected commands without touching X11.
  writeFileSync(
    join(managedBin, "xdotool"),
    `#!/bin/sh
if [ "$1" = "getdisplaygeometry" ]; then
  [ "$DISPLAY" = ":99" ] && [ "$XAUTHORITY" = "/tmp/fake-xauth" ] && echo "801 601"
  exit 0
fi
printf '%s|%s|%s\\n' "$DISPLAY" "$XAUTHORITY" "$*" >> "${logPath}"
`,
  );
  writeFileSync(join(managedBin, "ffmpeg"), `#!/bin/sh\ncat "${shotPath}"\n`);
  chmodSync(join(managedBin, "xdotool"), 0o755);
  chmodSync(join(managedBin, "ffmpeg"), 0o755);

  const adapter = x11Screen({ display: ":99", xauthority: "/tmp/fake-xauth", dirs: [managedBin] });

  // Mismatched computer.env DISPLAY/XAUTHORITY vs process.env is refused so real linuxInjector cannot target another display.
  const prevDisplay = process.env.DISPLAY;
  const prevXauth = process.env.XAUTHORITY;
  const prevSession = process.env.XDG_SESSION_TYPE;
  t.after(() => {
    if (prevDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = prevDisplay;
    if (prevXauth === undefined) delete process.env.XAUTHORITY; else process.env.XAUTHORITY = prevXauth;
    if (prevSession === undefined) delete process.env.XDG_SESSION_TYPE; else process.env.XDG_SESSION_TYPE = prevSession;
  });

  process.env.DISPLAY = ":0";
  process.env.XAUTHORITY = "/tmp/other-xauth";
  process.env.XDG_SESSION_TYPE = "x11";
  await assert.rejects(
    openComputerDisplay(
      { screenAdapter: () => adapter, platform: "linux", env: { HOME: root, DISPLAY: ":99", XAUTHORITY: "/tmp/fake-xauth", XDG_SESSION_TYPE: "x11" } },
      { dirs: [managedBin] },
    ),
    /DISPLAY and XAUTHORITY to match/,
  );

  // Aligned managed display env discovers managedBin via HOME and executes capture + real linuxInjector end-to-end.
  process.env.DISPLAY = ":99";
  process.env.XAUTHORITY = "/tmp/fake-xauth";
  const disp = await openComputerDisplay({
    screenAdapter: () => adapter,
    platform: "linux",
    env: { HOME: root, DISPLAY: ":99", XAUTHORITY: "/tmp/fake-xauth", XDG_SESSION_TYPE: "x11" },
  });
  try {
    assert.deepEqual([disp.id, disp.width, disp.height], ["1", 801, 601]);
    // Odd Xvfb display captured as even-sized JPEG (640x400) succeeds without false aspect/size mismatch.
    const shot = await disp.capture();
    assert.deepEqual([shot.width, shot.height], [640, 400]);
    await disp.send([
      { type: "click", x: 0.5, y: 0.5 },
      { type: "key", key: "c", modifiers: ["cmd", "shift"] },
    ]);
    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    assert.deepEqual(lines, [
      ":99|/tmp/fake-xauth|mousemove 400 300 click 1",
      ":99|/tmp/fake-xauth|key --clearmodifiers ctrl+shift+c",
    ]);
  } finally {
    disp.close();
  }
});

test("validates Link cleanEvents raw format, enforces MAX_EXPANDED, clones inputs, and tracks pressed drag state", async () => {
  const batches = [];
  let failNext = false;
  const disp = await openComputerDisplay(
    {
      screenAdapter: () => ({
        displays: async () => [{ id: "1", width: 1440, height: 900, primary: true }],
        capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
        permissions: async () => ({ screenRecording: true, accessibility: true }),
      }),
      platform: "darwin",
      env: {},
    },
    {
      inject: async (batch) => {
        if (failNext) {
          failNext = false;
          throw new Error("inject failed");
        }
        batches.push(batch.events);
      },
    },
  );
  try {
    // Invalid inputs reject immediately without invoking inject.
    const invalid = [
      null,
      "click",
      [null],
      [{ type: "unknown", x: 0, y: 0 }],
      [{ type: "click", x: Number.NaN, y: 0.5 }],
      [{ type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: Number.POSITIVE_INFINITY }],
      [{ type: "text", text: "x".repeat(MAX_TEXT + 1) }],
      [{ type: "text", text: "\n".repeat(MAX_EXPANDED + 1) }],
      Array.from({ length: MAX_EVENTS + 1 }, () => ({ type: "move", x: 0, y: 0 })),
      [{ type: "key", key: "F1" }],
      [{ type: "key", key: "" }],
      [{ type: "key", key: "a", modifiers: ["meta"] }],
      [{ type: "key", key: "a", modifiers: null }],
    ];
    for (const bad of invalid) {
      await assert.rejects(disp.send(bad));
    }
    assert.equal(batches.length, 0);

    // Empty and control-char-only text batches validate cleanly and skip inject.
    await disp.send([]);
    await disp.send([{ type: "text", text: "\x00\x07" }]);
    assert.equal(batches.length, 0);

    // Text expansion between MAX_EVENTS (64) and MAX_EXPANDED (256) succeeds.
    await disp.send([{ type: "text", text: "a\n".repeat(40) }]);
    assert.equal(batches[0].length, 80);

    // Cleaning rules: clamp coordinates/scroll, expand text newlines/tabs, lowercase named keys, dedupe modifiers.
    const mutable = [
      { type: "click", x: -1, y: 2 },
      { type: "scroll", x: 0.5, y: 0.5, dx: 1500, dy: -1200.4 },
      { type: "text", text: "hi\r\nthere\t!" },
      { type: "key", key: "Enter", modifiers: ["cmd", "cmd", "shift"] },
    ];
    const sending = disp.send(mutable);
    mutable[0].x = 0.99; // Mutating caller array after send() must not affect injected batch.
    mutable.push({ type: "key", key: "escape" });
    await sending;
    assert.deepEqual(batches[1], [
      { type: "click", x: 0, y: 1 },
      { type: "scroll", x: 0.5, y: 0.5, dx: 1000, dy: -1000 },
      { type: "text", text: "hi" },
      { type: "key", key: "enter" },
      { type: "text", text: "there" },
      { type: "key", key: "tab" },
      { type: "text", text: "!" },
      { type: "key", key: "enter", modifiers: ["cmd", "shift"] },
    ]);

    // Failed down does not leave pressed stuck true.
    failNext = true;
    await assert.rejects(disp.send([{ type: "down", x: 0.1, y: 0.1 }]), /inject failed/);
    await disp.send([{ type: "move", x: 0.2, y: 0.2 }]);
    assert.deepEqual(batches[2], [{ type: "move", x: 0.2, y: 0.2 }]);

    // Queued down -> move -> up tracks drag across separate send() calls in FIFO order.
    await Promise.all([
      disp.send([{ type: "down", x: 0.2, y: 0.2 }]),
      disp.send([{ type: "move", x: 0.6, y: 0.6 }]),
      disp.send([{ type: "up", x: 0.6, y: 0.6 }]),
      disp.send([{ type: "move", x: 0.7, y: 0.7 }]),
    ]);
    assert.deepEqual(batches.slice(3), [
      [{ type: "down", x: 0.2, y: 0.2 }],
      [{ type: "move", x: 0.6, y: 0.6, drag: true }],
      [{ type: "up", x: 0.6, y: 0.6 }],
      [{ type: "move", x: 0.7, y: 0.7 }],
    ]);
  } finally {
    disp.close();
  }
});

test("handles abort, close, and serialization with no stale sends or overlapping injectors", async () => {
  // Pre-aborted open signal never calls adapter.displays().
  let displayCalls = 0;
  await assert.rejects(
    openComputerDisplay(
      {
        screenAdapter: () => ({
          displays: async () => {
            displayCalls++;
            return [{ id: "1", width: 1440, height: 900, primary: true }];
          },
          capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
        }),
        platform: "darwin",
        env: {},
      },
      { signal: AbortSignal.abort(), inject: async () => {} },
    ),
    { name: "AbortError" },
  );
  assert.equal(displayCalls, 0);

  // Aborting open signal while displays() is pending rejects immediately without hanging.
  const openGate = Promise.withResolvers();
  const openAbort = new AbortController();
  const opening = openComputerDisplay(
    {
      screenAdapter: () => ({
        displays: () => openGate.promise,
        capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
      }),
      platform: "darwin",
      env: {},
    },
    { signal: openAbort.signal, inject: async () => {} },
  );
  openAbort.abort();
  await assert.rejects(opening, { name: "AbortError" });
  openGate.resolve([{ id: "1", width: 1440, height: 900, primary: true }]);

  // Live session: test capture abort, queued send abort, mid-displays send abort, mid-inject abort + serialization, and close.
  const sessionAbort = new AbortController();
  let holdCapture = null;
  let holdDisplays = null;
  let activeInjects = 0;
  let maxConcurrentInjects = 0;
  let holdInject = null;
  const injectedLog = [];

  const disp = await openComputerDisplay(
    {
      screenAdapter: () => ({
        displays: async () => {
          if (holdDisplays) {
            const gate = holdDisplays;
            holdDisplays = null;
            await gate.promise;
          }
          return [{ id: "1", width: 1440, height: 900, primary: true }];
        },
        capture: async () => {
          if (holdCapture) {
            const gate = holdCapture;
            holdCapture = null;
            return gate.promise;
          }
          return { jpeg: VALID_JPEG, width: 640, height: 400 };
        },
        permissions: async () => ({ screenRecording: true, accessibility: true }),
      }),
      platform: "darwin",
      env: {},
    },
    {
      signal: sessionAbort.signal,
      inject: async (batch) => {
        activeInjects++;
        maxConcurrentInjects = Math.max(maxConcurrentInjects, activeInjects);
        injectedLog.push(batch.events[0].text ?? batch.events[0].type);
        try {
          if (holdInject) {
            const gate = holdInject;
            holdInject = null;
            await gate.promise;
          }
        } finally {
          activeInjects--;
        }
      },
    },
  );

  // Invalid signal argument throws TypeError.
  await assert.rejects(disp.capture("not-a-signal"), TypeError);
  await assert.rejects(disp.send([], 123), TypeError);

  // Aborting capture mid-flight rejects immediately and suppresses a late rejection (no unhandled rejection).
  const capGate = Promise.withResolvers();
  holdCapture = capGate;
  const capAbort = new AbortController();
  const pendingCapture = disp.capture(capAbort.signal);
  await new Promise((r) => setImmediate(r));
  capAbort.abort();
  await assert.rejects(pendingCapture, { name: "AbortError" });
  capGate.reject(new Error("late capture error"));
  await new Promise((r) => setImmediate(r));

  // Aborting send while awaiting displays() prevents inject from ever running.
  const dispGate = Promise.withResolvers();
  holdDisplays = dispGate;
  const preflightAbort = new AbortController();
  const preflightSend = disp.send([{ type: "text", text: "never-preflight" }], preflightAbort.signal);
  await new Promise((r) => setImmediate(r));
  preflightAbort.abort();
  await assert.rejects(preflightSend, { name: "AbortError" });
  dispGate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(injectedLog, []);

  // Serialization & stale-send prevention:
  // send1 is in-flight -> send2 is queued and aborted -> send3 is queued behind send2.
  // Aborting send1 mid-inject rejects send1 immediately, yet send3 still waits for send1's inject to finish!
  const inject1Gate = Promise.withResolvers();
  holdInject = inject1Gate;
  const sig1 = new AbortController();
  const sig2 = new AbortController();

  const send1 = disp.send([{ type: "text", text: "first" }], sig1.signal);
  const send2 = disp.send([{ type: "text", text: "dropped" }], sig2.signal);
  const send3 = disp.send([{ type: "text", text: "third" }]);

  // Wait until send1 has entered inject.
  while (injectedLog.length === 0) await new Promise((r) => setImmediate(r));
  assert.equal(activeInjects, 1);

  // Abort queued send2 before its turn: rejects immediately and never executes.
  sig2.abort();
  await assert.rejects(send2, { name: "AbortError" });

  // Abort in-flight send1: send1 rejects immediately, send3 must NOT overlap send1's inject.
  sig1.abort();
  await assert.rejects(send1, { name: "AbortError" });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(injectedLog, ["first"], "send3 must wait until send1's in-flight injector finishes");

  // Finish send1's underlying inject (even with an error -> no unhandled rejection) -> send3 runs next.
  inject1Gate.reject(new Error("late inject error"));
  await send3;
  assert.deepEqual(injectedLog, ["first", "third"]);
  assert.equal(maxConcurrentInjects, 1);

  // Aborting openSignal closes the handle and rejects subsequent calls with AbortError.
  sessionAbort.abort();
  await assert.rejects(disp.capture(), { name: "AbortError" });
  await assert.rejects(disp.send([{ type: "click", x: 0.5, y: 0.5 }]), { name: "AbortError" });
  disp.close(); // Idempotent.
  disp.close();

  // Explicit close() rejects subsequent calls with closed error and never triggers background release inject.
  const closeInjects = [];
  const disp2 = await openComputerDisplay(
    {
      screenAdapter: () => ({
        displays: async () => [{ id: "1", width: 1440, height: 900, primary: true }],
        capture: async () => ({ jpeg: VALID_JPEG, width: 640, height: 400 }),
      }),
      platform: "darwin",
      env: {},
    },
    { inject: async (batch) => void closeInjects.push(batch.events) },
  );
  await disp2.send([{ type: "down", x: 0.3, y: 0.4 }]);
  disp2.close();
  disp2.close();
  await assert.rejects(disp2.capture(), /closed/i);
  await assert.rejects(disp2.send([{ type: "up", x: 0.3, y: 0.4 }]), /closed/i);
  await new Promise((r) => setImmediate(r));
  assert.equal(closeInjects.length, 1, "close() must not trigger background OS sends");
});
