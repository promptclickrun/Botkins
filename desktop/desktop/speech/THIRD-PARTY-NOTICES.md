# Local speech: third-party notices

Botkins ships one program for local speech, and downloads models only when a person installs one in Settings. Each item below keeps its own license.

## Shipped with the app

- **ptts 0.8.0** (the Phonon runtime) by Gradium, https://github.com/gradium-ai/xn-ptts. Licensed under MIT OR Apache-2.0. Its two license files are staged next to the binary (`resources/ptts/LICENSE-MIT`, `LICENSE-APACHE`).
- **The Phonon preview sample** (`samples/phonon-31m-en.wav`) was made with Phonon 31m and its Zoey voice, under Apache-2.0.

## Downloaded when a person installs a model

- **Phonon 31m English** by Gradium, Apache-2.0. Built on Kyutai's Pocket TTS and the Mimi codec. Voices from `gradium/phonon-voices`, Apache-2.0.
- **Kokoro 82M** by hexgrad, Apache-2.0. The fp16 ONNX export is by thewh1teagle/kokoro-onnx (MIT). The int8 build is by Moonshine AI.
- **Kitten TTS 2 nano** by KittenML, Apache-2.0. Only English is offered: the other languages use eSpeak NG (GPL).
- **Parakeet TDT 0.6B v3** by NVIDIA, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Source: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3. The ONNX export is by the sherpa-onnx project (k2-fsa), with the encoder quantized to 4-bit. This is modified from the original. NVIDIA does not endorse Botkins.

The Phonon 40m models are CC BY-NC 4.0 and are never offered.
