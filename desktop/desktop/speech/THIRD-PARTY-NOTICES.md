# Local speech: third-party notices

Botkins ships two programs for local speech, and downloads models only when a person installs one in Settings. Each item below keeps its own license.

## Shipped with the app

- **ptts 0.8.0** (the Phonon runtime) by Gradium, https://github.com/gradium-ai/xn-ptts. Licensed under MIT OR Apache-2.0. Its two license files are staged next to the binary (`resources/ptts/LICENSE-MIT`, `LICENSE-APACHE`).
- **sherpa-onnx 2.0.3** (`sherpa-onnx-offline`, the speech to text runtime for Parakeet) by the k2-fsa project, https://github.com/k2-fsa/sherpa-onnx, Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0). Botkins uses the prebuilt builds without text to speech, so no eSpeak NG (GPL) code is shipped. A `NOTICE.txt` is staged next to the program (`resources/sherpa/`).
- **ONNX Runtime 1.28.2**, the library sherpa-onnx runs on, Copyright (c) Microsoft Corporation, MIT (https://github.com/microsoft/onnxruntime/blob/main/LICENSE). Staged next to sherpa-onnx.
- **The Phonon preview sample** (`samples/phonon-31m-en.wav`) was made with Phonon 31m and its Zoey voice, under Apache-2.0.

## Downloaded when a person installs a model

- **Phonon 31m English** by Gradium, Apache-2.0. Built on Kyutai's Pocket TTS and the Mimi codec. Voices from `gradium/phonon-voices`, Apache-2.0.
- **Kokoro 82M** by hexgrad, Apache-2.0. The fp16 ONNX export is by thewh1teagle/kokoro-onnx (MIT). The int8 build is by Moonshine AI.
- **Kitten TTS 2 nano** by KittenML, Apache-2.0. Only English is offered: the other languages use eSpeak NG (GPL).
- **Parakeet TDT 0.6B v3** by NVIDIA, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Copyright (c) NVIDIA Corporation. Source: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3. The ONNX export is by the sherpa-onnx project (k2-fsa, `csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`). The encoder was re-quantized to 4-bit weights (MatMulNBits) by `threebobss/parakeet-tdt-0.6b-v3-int4-sherpa`. This is modified from the original. NVIDIA does not endorse Botkins.

The Phonon 40m models are CC BY-NC 4.0 and are never offered.
