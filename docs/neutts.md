# Optional local synthetic voices

Open **Voice → Local models → Reading aloud → NeuTTS Mini 1** or the model in a bot’s Voice settings. Select a bot, choose the language, download if needed, then choose a voice and press **Save**. Existing providers and final-only behavior remain the defaults. Saving a preset or saved voice overrides reading for this bot on this device, including [spoken updates](tinyasr.md) when enabled. A missing voice or runtime stops that path. **Use configured provider** deliberately restores the previous route, which may incur charges. Realtime calls and external messaging do not use this library.

## Model access

Review the [publisher's model card and individual terms](https://huggingface.co/neuphonic/neutts-mini-1) and [runtime license](../desktop/native/neutts/LICENSE-NeuTTS) first. NeuTTS Open License 1.1 has redistribution conditions and a USD 1 million annual revenue threshold for commercial uses, including the legal entity group. Confirm eligibility and the model's exact terms before distribution. No terms are accepted for you. Tap **Download** to install the CPU files over HTTPS from the [shared release](https://github.com/promptclickrun/bighelp/releases/tag/neutts-mini-1-63e0677-v1). Selecting Japanese or choosing **Create a synthetic voice** offers an updated download when the dictionary or encoder is missing. Existing optional components are included. The selection replaces the previous components after verification. The [compiled manifest](../rust/crates/bk-tinyasr/src/neu-assets.json) pins exact sizes and SHA-256 for all 12 data files and seven notices, including the model license, source voice credits, third-party attribution and the combined terms. The published pack.json is never trusted at runtime. No account token, personal recording or telemetry is sent. Cancel stops the transfer. Retry with Download. After installation no network is needed for local inference.

For optional manual import, open **Advanced model options**.

1. If authorized, obtain the original CPU files from the publisher under your own account. Keep the official SHA256SUMS manifest and independently verify its SHA-256 with the publisher's copy for that revision. Do not trust an unverified digest included with a third-party folder.
2. Use a folder containing SHA256SUMS, neutts-backbone-q8_0.gguf and neutts-decoder-q8_0.gguf. Keep LICENSE and THIRD_PARTY_NOTICES with the files. Include the complete japanese/ directory with its COPY notice for Japanese and neutts-voice-encoder-q8_0.gguf only to create voices. Paste the digest and choose **Import model**. Botkins verifies the manifest, checks the base weights against the [approved model pins](../rust/crates/bk-tinyasr/src/neu-assets.json) and checks selected data files against the manifest. A newer release with different base hashes requires review and a code change.
3. Choose a language and preset. All 20 current and 12 legacy entries in the pinned publisher catalog are exposed. [Source and attribution](../desktop/native/neutts/VOICES.md) cover FLEURS, FLoRes, VCTK and Common Voice. Preview with the short synthetic sample. The encoder is unnecessary for presets.
4. For a custom voice confirm ownership or explicit consent. Aim for 5–8 seconds of clear speech. Record or import at least 2 seconds. Only the first 20 seconds are transcribed and used to make the voice. On phones, select a WAV, AAC M4A or MP3 up to 128 MB. Mono or stereo recordings are converted to 16 kHz mono on this device. Android recording also requires the TinyASR module. Install the corresponding TinyASR pack for local transcription or enter the words manually. Correct every word before previewing. **Save and select** stores the representation, exact words, language and name locally under a new ID. Cancel discards the draft. Never impersonate someone or use this feature for deceptive communication.

The library is shared across bots on the device. Rename or delete via **My voices**. Deletion leaves a stale selection unavailable until replaced or explicitly disabled. Removing the model leaves saved voices in place. The desktop vault requires Electron protected storage, excluding Linux basic_text. Mobile uses iOS complete file protection and backup exclusion or Android app-private noBackupFilesDir. Temporary copies and previews are cleaned on normal exit. An abrupt process kill can leave a temporary file until cleanup. Treat voice representations as sensitive. There is no voice upload, sync or remote inference route.

## Developer build

Use a clean checkout of [neuphonic/neutts at dfd1c3c](https://github.com/neuphonic/neutts/tree/dfd1c3c88297c190f69ca6b7f7b3431373a211fa). The optional scripts build public native code and stage its public presets and license notices locally. They require no model access. No executable updates or model weights are included in this PR.

- Linux desktop or macOS with CMake and C++20: run `desktop/native/neutts/build.sh /absolute/path/to/neutts`. The Electron main window looks for this developer build. Set BOTKINS_NEUTTS_DARWIN_ARM64 on Mac or BOTKINS_NEUTTS_LINUX_X64 on native x64 Linux to the absolute build directory for a matching package. Windows NeuTTS builds and cross-packaging are unsupported.
- iOS with Xcode: run `mobile/modules/botkins-audio/build-neu.sh /absolute/path/to/neutts ios` before installing pods. The Apple framework supports arm64 device and simulator. Android requires the SDK and NDK r28+, JDK and upstream build tools. Use the same command with `android` for arm64-v8a and x86_64. Build TinyASR separately. Rebuild the native application. OTA cannot install these modules.
- CPU inference only. Build with NEUTTS_TELEMETRY_DEFAULT=-1 and an empty NEUTTS_TELEMETRY_URL. Desktop, Android and iOS refuse to open a model when the runtime reports telemetry enabled or advertises a reporting destination, including a stock wheel with an unused URL. Speech is played incrementally from 24 kHz callbacks via Web Audio, AVAudioPlayerNode or AudioTrack. Model opening per chunk can add latency. No CoreML, Watch, CarPlay, quick-window or web-only support is claimed.

## Release handoff

After tests and review, merge the ASR branch first and retarget the voice branch to main, resolving any divergence before merging. Use the repository's release version and tag procedure. A clean, tagged release checkout on the arm64 Mac must build the local helper before packaging. Preserve the exact upstream revision, licenses, attribution and notices. No model files belong in a build directory. Keep model files outside the application and use the opt-in download or licensed manual import. No commercial hosting or gate acceptance is performed.

```sh
# From the release checkout with NEUTTS_SRC pointing at pinned dfd1c3c.
desktop/native/neutts/build.sh "$NEUTTS_SRC"
export BOTKINS_NEUTTS_DARWIN_ARM64="$PWD/desktop/native/neutts/build"
# First test a local unsigned Mac package with its own resources.
(cd desktop && npm ci && node test/neu-package.mjs && npm run build && BOTKINS_SIGN=off node scripts/package-mac.mjs --dir --out "$(mktemp -d)")
```

Check the package on an isolated account and repeat the licensed offline tests with NEUTTS_BIN set to the app's Contents/Resources/neutts directory. On the approved release host, from desktop, `npm run release -- --notes "$NOTES"` prepares the tagged draft, then check the signed Mac zip and host release assets before publishing the preview. Use the normal release workflow and `npm run promote -- "$VERSION"` only after its checks. Cross-packaged Linux and Windows apps do not include the Mac library. TinyASR is in the Rust host on these platforms.

For iOS use a clean checkout with the required Rust targets and Node packages. Run the isolated Release simulator check below and exercise the native app before upload. On the release checkout run `mobile/modules/botkins-audio/build-asr.sh ios` then `mobile/modules/botkins-audio/build-neu.sh "$NEUTTS_SRC" ios` **before** Expo prebuild and pod installation. Confirm the frameworks, ASRNotices and NeuPresets exist. With the existing approved profiles, capabilities and release environment from mobile/README.md and a new BOTKINS_BUILD, the coordinator can use `cd mobile && sh scripts/testflight.sh`. Verify the processed build in TestFlight on device, then select that exact build for review in App Store Connect. Keep unrelated pending submissions intact. This is a new native release. Do not publish a JS-only update.

### Cloned voice alignment

Both native build scripts stage the pinned runtime in a platform-specific ignored directory through `desktop/native/neutts/prepare-runtime.sh`. Rebuild the runtime for each platform to apply `reference-end.patch`. The original sources, model pack and saved voices stay unchanged. The staged runtime carries a modification notice in its licenses directory.

A reference can end before its transcript does. When the encoder compresses the last word into 20 or 40 ms directly after the prior word in the last two frames, the generator may speak that word again at the start of each request. At voice open, the correction drops only such trailing reference units and replaces their timing events with the corresponding gap in memory. It preserves the voice frames and the entire requested text and output. This is a timing heuristic. For other transcription errors, correct the reference words during setup.

## Verification

To test the real public download, use an empty scratch directory. From rust/ run `BOTKINS_VOICE_TEST_DIR=$(mktemp -d) cargo test --locked -p bk-tinyasr release_download -- --ignored`. This explicitly downloads about 235 MB and leaves the verified pack under the test directory. Other Rust tests cover damaged, truncated, oversized and interrupted data without network access.

From desktop set NEUTTS_SRC to the upstream checkout and run `node --test test/neu.test.mjs`. For the picker run `node test/neu-picker.mjs` with CHROMIUM, ASR_PACK_DIR and BOTKINS_HOST_BIN as for the TinyASR composer test. These use synthetic input and a silent C API fixture. The Java fixture under mobile/modules/botkins-audio/test exercises the actual JNI bridge linked against the same double. The phone test in voice-scoped-host.test.ts covers cancellation, clearing queued speech and missing models with no host fallback.

For an authorized offline CPU test use revision `63e0677cc343cc022d7ed74c61530c768868de39` in a private directory outside the checkout, with all three GGUF files, Japanese dictionary and publisher notices. Independently verify SHA256SUMS and each artifact first. Set NEUTTS_MODEL to that absolute directory, NEUTTS_DIGEST to the trusted SHA-256 of SHA256SUMS, and NEUTTS_BIN to the absolute desktop/native/neutts/build directory. Disconnect networking after dependencies and the English TinyASR pack are installed. From desktop run:

```sh
# Focused synthetic clone regression, requires FFmpeg with Flite
node --test --test-name-pattern='word forced' test/neu.test.mjs
node test/neu-offline.mjs
node test/neu-picker.mjs
```

The first checks the production pipe, cancellation, all 32 presets, first buffer and completion timings, and repeated use. On Linux run it under `strace -f -e trace=network` to inspect for network attempts. The second uses the same environment as the fixture picker plus the three variables above. It imports a copy without the encoder for Japanese preview, then adds the encoder, transcribes synthetic Flite speech locally and tests save, playback and deletion. File dialogs and OS key storage are simulated in these tests. No private audio is required. Nonzero output alone cannot establish speech quality.

Before release, verify the licensed model revision and original publisher terms, build with Xcode and Gradle, exercise folder access and cancellation, test local playback, Talk echo and interruption, Android audio focus, cold startup, offline restart, deletion and folded Duo layout. Measure real first audio, quality, resource use and battery on devices. No model inference or device performance is implied by fixture output.

### Clean-install release gate

In a disposable profile with no personal account, use the exact Release candidate on each target. Record the build ID, architecture and OS. Keep the shared release URL and notices intact. Do not copy files into the app or prefill caches. Use two demo bots and only synthetic audio. If an isolated demo is unavailable, leave that check open.

1. Confirm neither pack is installed. Install English TinyASR in Voice settings. Open the first bot’s NeuTTS settings, choose Presets, start the download, cancel, and retry. Confirm no encoder or Japanese dictionary was needed.
2. Disconnect networking. Dictate the synthetic phrase below. Check visible partials, exactly one final insertion and cancellation without submission. Stream an English preset, stop it while speaking, play again, and check no microphone feedback. Only use a local fixture for agent replies.
3. Reconnect to install Presets and Japanese, disconnect, then preview Haruka. Voice creation should still be unavailable. Add All languages and voice creation online, then go offline again.
4. Import the synthetic WAV after consent, verify and correct the local transcript, preview, cancel and confirm nothing was saved. Repeat through Save and select. Quit and reopen offline. Select the same saved voice on the second bot, preview, rename and delete. Confirm the first bot never falls back to paid speech.
5. Repeat on the signed device before release. Verify system dialogs, audio route changes, interruptions and storage protection in addition to the folded layout checks below. Record failures separately from build or launch success.

For a partial desktop rehearsal, from desktop with Chromium, ffmpeg with Flite and the native release binaries built, run:

```sh
NEUTTS_SHARED_TEST=1 NEUTTS_BIN="$PWD/native/neutts/build" BOTKINS_HOST_BIN="$PWD/../rust/target/release/botkins-host" node test/neu-picker.mjs
```

This downloads around 535 MB across separate component selections and English ASR. It uses a fresh directory and never requires an account. The browser goes offline for enrollment and reuse. To verify native network isolation independently, block socket access for the speech helper and recognition sessions after acquisition. The harness uses the real picker and shell handlers with simulated protected storage. It does not replace the packaged app or signed device checks.

### Linux source build

Using the published 235,134,578-byte CPU pack with dfd1c3c built with reporting disabled, the production desktop adapter streamed all 32 presets in nine languages. With network socket creation blocked, time to first buffer ranged from 289 to 1,130 ms (median 452 ms), total time from 539 to 1,939 ms. Each run delivered 6 to 12 nonempty PCM buffers. Stop after the first buffer and repeat playback passed. A synthetic 5.405 s Flite sample created a voice in 3,027 ms. Preview and a new service reopening the saved representation both produced 66,720 samples. An additional Chromium picker test exercised the real Release download, Japanese preview without the encoder, local transcript, consent, save, playback and deletion. Set NEUTTS_SHARED_TEST=1 on the real picker test to enable the network download. The tests used disposable storage and synthetic input, without a physical speaker, microphone, personal recordings or a paid provider.

### Preliminary adapter measurements

An isolated arm64 Mac run at ccff3f91 used the pinned C header, a hash-verified upstream 2.1.0 wheel library, authorized CPU weights and network access denied. One official preset in each of nine languages produced nonzero 24 kHz mono PCM16. First PCM took 134–257 ms and total synthesis took 207–351 ms. Cancellation took 2 ms after the first 480 samples. A synthetic 5.39 s macOS Samantha reference produced a 135,668-byte representation in 1,513 ms. A new process reopened it and generated 39,840 samples with first PCM at 184 ms.

These timings predate the reporting URL check. That wheel advertises a reporting URL and now fails closed. The run did not test actual playback, the picker, all 32 presets, a packaged build or the new no-reporting runtime. Repeat against the source build before relying on the measurements.

### Isolated native check

Use a fresh checkout on an arm64 Mac with Xcode 27 or newer (required for the existing folding phone UI), simulator runtimes, CocoaPods, CMake, Rustup, Node 24, Python with Pillow and numpy, and ffmpeg with Flite. The script builds a Release simulator app. On GitHub Actions only, it also installs and launches it on a disposable iPhone simulator. Run sequentially after any other simulator session. Use a separate test simulator with a synthetic input device and demo chat only. Do not grant the app access to a personal microphone or pair a real account.

```sh
work=$(mktemp -d)
git clone --no-checkout https://github.com/neuphonic/neutts.git "$work/neutts"
git -C "$work/neutts" checkout --detach dfd1c3c88297c190f69ca6b7f7b3431373a211fa
export VOICE_DERIVED_DATA="$work/build"
mobile/scripts/check-native-voice.sh ios "$work/neutts"
ffmpeg -f lavfi -i "flite=text='the quick brown fox jumps over the lazy dog':voice=slt" -af 'adelay=700:all=1,apad=pad_dur=5' -ar 16000 -ac 1 -c:a pcm_s16le "$work/reference.wav"
cd mobile
node --import tsx --test --test-concurrency=2 tests/voice-mid-turn.test.ts tests/voice-scoped-host.test.ts tests/chat-call.test.ts tests/duo-layout.test.ts tests/duo-chat-continuity.test.ts
# Set DUO_UDID to the isolated, booted iPhone Duo shown by simctl.
xcrun simctl install "$DUO_UDID" "$VOICE_DERIVED_DATA/Build/Products/Release-iphonesimulator/Botkins.app"
# Only in this disposable checkout, if Expo's dev log box cannot find NativeEventEmitter:
# npm install --no-save --ignore-scripts --legacy-peer-deps react-native-web@0.21.4
# The Release simulator app includes its own JavaScript and needs no Metro server.
```

In another shell, launch with `xcrun simctl launch "$DUO_UDID" app.botkins.mobile`. With only that simulator selected, use `agent-device fold closed`, `agent-device fold half-open` and `agent-device fold open` in both orientations. Check that Dictation retains its preview across folds, Done inserts once, Cancel leaves the draft untouched, and navigating away or backgrounding ends capture. With Live off, use the chat call button. Verify one user turn after silence and no feedback while the reply plays. Interrupt and repeat with Read interim messages aloud off and on. Verify the bot picker and language menu fit the cover. Only with lawfully available model files, test a stock voice before adding the encoder and then import the synthetic WAV. Keep every test on the demo account.

For Android with the SDK, NDK r28+, JDK and cargo-ndk, use `mobile/scripts/check-native-voice.sh android "$work/neutts"` from the repository root in another disposable checkout. The debug build targets x86_64. No production release command is required.
