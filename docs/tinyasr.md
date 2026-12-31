# Local dictation and spoken updates

Choose **Settings → Voice → TinyASR** in the desktop main window or **Settings → Voice → Dictation → TinyASR** on a phone with the native module. Pick a language and **Download or use**. **Turn off** restores the previous provider. Remove the old pack before switching model families. A missing, damaged or unavailable local model stops dictation. No audio is sent to Link or another provider. Only use Talk when you want the finished words sent to the normal agent.

- In the composer, press the microphone. Words in progress stay outside the draft. Done inserts the final words. Send as usual.
- With Live voice off on a phone, the chat call button runs Talk by turns. TinyASR detects a pause and finishes before Talk sends one message. The microphone is closed while reading. Interrupt cuts off playback. Existing realtime calls have their own audio transports and are unaffected.
- **Read interim messages aloud** is off by default and saved per device. It applies to automatic reading and phone Talk in individual chats with visible updates. It uses the bot's existing voice path, including its provider and model. Paid providers can charge for every chunk. The normal agent, tools and approval controls remain in the chat. Live reasoning and tool events are separate from the assistant text channel. Older phones or hosts without submission IDs cannot safely match streaming Talk updates.
- Desktop composer dictation remains push-to-finish and does not automatically send. System-wide Mac dictation, quick windows, CarPlay, Watch, browser-only clients, terminal and headless hosts do not gain TinyASR capture here. CarPlay refuses the phone override instead of sending the recording elsewhere.

## Building

Use the pinned Rust toolchain in rust/. Build the desktop host as usual. The optional mobile library requires a **new native build**. In the repository root run one of these before building the app, with the Rust targets installed for that platform.

- For iOS, run `mobile/modules/botkins-audio/build-asr.sh ios` on a Mac with Xcode before installing pods. The static XCFramework includes device arm64 and arm64/x86_64 simulators.
- For Android, run `mobile/modules/botkins-audio/build-asr.sh android` with cargo-ndk and the Android NDK for arm64-v8a or x86_64. Rebuild the application. The settings are hidden when the compiled library is absent.

The upstream Git checkout includes training-independent model files and can use several GB in Cargo's build cache. None are included in the application. Only the Rust code is linked. On demand, the client verifies compressed length and SHA-256 from [the manifest](../rust/crates/bk-tinyasr/src/packs.json) before install and use. The immutable Git revision is in pack.rs. Storage is limited to one recognition pack plus Silero VAD and one temporary download. The decoder takes mono 16-bit 16 kHz frames and uses two threads during dictation. No microphone audio is written to disk.

## Verification

From rust/ run `cargo test --locked -p bk-tinyasr -p bk-voice` and `cargo test --locked -p bk-engine --test voice_mid_turn`. Build `cargo build --locked --release -p bk-tinyasr`. On Linux run `python crates/bk-tinyasr/benchmark.py target/release/libbk_tinyasr.so /path/to/installed/pack` with ffmpeg built with Flite. First partial is reported as seconds of input presented in 100 ms frames, without pacing. Finalization is time spent after the last input. CPU includes model opening. RSS is the Python process high-water mark. These three synthetic clips are a smoke test, not a general accuracy or mobile power estimate.

From desktop/ run `node --test test/tiny-asr.test.mjs`. With a local release host and installed English pack, run `CHROMIUM=/path/to/chromium ASR_PACK_DIR=/path/to/pack node test/tiny-asr-composer.mjs`. From mobile/ run `node --import tsx --test tests/*voice*.test.ts tests/chat-call.test.ts tests/car-turns.test.ts`. On hardware, verify permission denial and delayed grant, interruption, backgrounding, fold and navigation during an active turn, offline restart, pack removal, and sustained battery and thermal behavior.

## Attribution

[TinyASR](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84) and its recognition models by Telegram are [Apache 2.0](../rust/crates/bk-tinyasr/LICENSE-TinyASR). See the [model card](https://huggingface.co/TelegramMessenger/TinyASR) and [YODAS v3](https://huggingface.co/datasets/espnet/yodas3) for training data attribution. [Silero VAD](https://github.com/snakers4/silero-vad) is [MIT](../rust/crates/bk-tinyasr/LICENSE-Silero). Preserve these notices in native distributions.
