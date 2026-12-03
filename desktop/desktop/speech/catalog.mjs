// The local speech models Botkins knows. The list ships inside the signed app (the way Bighelp's
// OnDeviceVoiceModel.swift does), so there is no catalog server and no separate signature: every
// file is pinned here by its immutable URL, exact size and SHA-256, and the installer refuses
// anything else. A new model or version is a change to this file and an app release.
//
// `hostEngine` names the engine that runs the model on this computer: "phonon" (the bundled ptts) or
// "parakeet" (the bundled sherpa-onnx). null means this computer can't run it yet (Kokoro and Kitten
// need an ONNX Runtime binding the app doesn't ship). The phone fields
// (`minPhoneRamMB`) are for the phone engines, which come later too.

const HF = "https://huggingface.co";
const PHONON_REV = "92741c5b07d085ff840e26fea8ce43110b87852f";
const PHONON_VOICES_REV = "da6c9ec0d47be8df5c87c730a3aa97187f3229c3";
const phonon = (name) => `${HF}/gradium/phonon-31m-en/resolve/${PHONON_REV}/${name}`;
const phononVoice = (id) => `${HF}/gradium/phonon-voices/resolve/${PHONON_VOICES_REV}/voices/${id}.safetensors`;
const KOKORO_GH = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1";
const MOONSHINE = `${HF}/moonshine-ai/moonshine-voice-assets/resolve/e318117203f245fda2ca0142db6b8c057d86671c/tts`;
const KITTEN = `${HF}/KittenML/kitten-tts-2-nano/resolve/0843ae614780b04e4260c91b601e374c4b81250d`;
const PARAKEET_INT4 = `${HF}/threebobss/parakeet-tdt-0.6b-v3-int4-sherpa/resolve/03f89626a0778a16e04c9211540f69884617ead7`;
const PARAKEET = `${HF}/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/2bda32ec70b097a55adaa07d9a7173915b43cc78`;

const KOKORO_VOICES = [
  ["af_heart", "Heart", "en-us"], ["af_bella", "Bella", "en-us"], ["af_nicole", "Nicole", "en-us"], ["af_sarah", "Sarah", "en-us"],
  ["af_sky", "Sky", "en-us"], ["am_michael", "Michael", "en-us"], ["am_adam", "Adam", "en-us"], ["am_fenrir", "Fenrir", "en-us"],
  ["bf_emma", "Emma", "en-gb"], ["bf_isabella", "Isabella", "en-gb"], ["bm_george", "George", "en-gb"], ["bm_lewis", "Lewis", "en-gb"],
].map(([id, name, language]) => ({ id, name, language }));

const MOONSHINE_VOICE_HASHES = {
  af_heart: "908e14de5b4709da55562129164e618f5d135fcc34dac419e0c3de5189b72d2c",
  af_bella: "2adf09d23249eb9bb9be45e1c9ef65f7f292240e90ad7ec4dc7887481b21e216",
  af_nicole: "3a1fa3a798870036af991dd5818380f3996dc8ed1478e5bfa0f4ac319bcfceba",
  af_sarah: "4f38350f886419ce78eb058040dfba6d06c6fbe73ca0fccf97157b5ab7597cde",
  af_sky: "9fc39a92cd6f989e50bc38ef95a0ad94fa22816d60867acaae196c9fcf391cd5",
  am_michael: "5656ad6770d9cce2bddf6c0d0446569151555a7d284971fe3cd763f4f74f726f",
  am_adam: "0031e6b84a18cfb63a16bbf09dec469d3e24494259bd1bc3b87aea318a147a93",
  am_fenrir: "57e0509083844601a51b5f2d511a6c4b8d73299767621841ff559a0ad8307f96",
  bf_emma: "f956baef58dfb4ef837e805d5954bdc5074131260590220265bc3c2c9f389eea",
  bf_isabella: "2c88a40bd900e2eee7d33e92373563158888d44681348fbcb980a7ff0fdbb1af",
  bm_george: "753b8b7893281d692709c3efadc38182aca49d1de02f74b9d9ca422a81535eb2",
  bm_lewis: "55cb72f70fb64ab46eabb5d9463cece9c8d8c941dded3d0a3202536655e389c2",
};

export const SPEECH_CATALOG = deepFreeze([
  {
    id: "phonon-31m-en",
    kind: "tts",
    name: "Phonon",
    detail: "Phonon 31m English, by Gradium",
    engine: "phonon",
    hostEngine: "phonon",
    version: "phonon-31m-en@" + PHONON_REV.slice(0, 8),
    license: "Apache-2.0",
    licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
    attribution: "Phonon 31m by Gradium (Apache-2.0), built on Kyutai's Pocket TTS and Mimi codec. Voices from gradium/phonon-voices (Apache-2.0).",
    languages: ["en"],
    defaultVoice: "default",
    voices: [
      { id: "default", name: "Default", language: "en-us" },
      { id: "Zoey", name: "Zoey", language: "en-us" },
      { id: "Harper", name: "Harper", language: "en-us" },
      { id: "Easton", name: "Easton", language: "en-us" },
      { id: "Preston", name: "Preston", language: "en-us" },
      { id: "Maeve", name: "Maeve", language: "en-gb" },
      { id: "Edwin", name: "Edwin", language: "en-gb" },
    ],
    files: [
      { path: "config.json", url: phonon("config.json"), size: 4634, sha256: "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85" },
      { path: "tokenizer.json", url: phonon("tokenizer.json"), size: 277967, sha256: "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936" },
      { path: "default-voice.safetensors", url: phonon("default-voice.safetensors"), size: 256136, sha256: "dc537478eaadc1a5257fcda2e3501ab81e14c111a5d95a5838f350db2afd0f1a" },
      { path: "model.q8.gguf", url: phonon("model.q8.gguf"), size: 64512352, sha256: "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae" },
      { path: "voices/Zoey.safetensors", url: phononVoice("NbpkqMVS3CJeq2j8"), size: 256136, sha256: "97c7f8c253413574406ab80dd23f49c3ebb2517163b00a9bf86b9c4cf43e7e23" },
      { path: "voices/Harper.safetensors", url: phononVoice("4SZHfMpw-p46Ywgs"), size: 256136, sha256: "6b3da6e2d796a20c51af892c482bd6509fb88267a221aff83c870843dee2a123" },
      { path: "voices/Easton.safetensors", url: phononVoice("LMDIYE0Oa377Qh6Z"), size: 256136, sha256: "45c582673cb20edb04ddcca2b5a8865ddfb0a82599efadb269021e87d20fbdd4" },
      { path: "voices/Preston.safetensors", url: phononVoice("qIxlZ7Ei8KvWlyQH"), size: 256136, sha256: "6e04b84d3ae8751b22bca0a4f63936f9cb648f4f2182b2d0788071ea1c0b68a1" },
      { path: "voices/Maeve.safetensors", url: phononVoice("6PWnV0Nq4wu7RVBT"), size: 256136, sha256: "56494ee67d533ad227ff0dfd0b1c13ff5aa91f1ad6e596e66c2986ba3005e844" },
      { path: "voices/Edwin.safetensors", url: phononVoice("zUCxzrOrugTSis03"), size: 256136, sha256: "ff1d0735b8b45710462b1d1f846da040f970c6eb62c7c2f36dbfb8e5bde74f1e" },
    ],
    preview: { file: "phonon-31m-en.wav", size: 249644, sha256: "db70e13435a859c4b4084464f927dde6b2e46f98b2bfdd69503de8d9de28aa3b", text: "Hi, I'm Phonon. I run right here on your computer, with no internet needed." },
    minPhoneRamMB: 3072,
  },
  {
    id: "kokoro-82m-fast",
    kind: "tts",
    name: "Kokoro Fast",
    detail: "Kokoro 82M, fp16 weights",
    engine: "kokoro-onnx",
    hostEngine: null,
    version: "kokoro-onnx model-files-v1.1",
    license: "Apache-2.0",
    licenseUrl: "https://huggingface.co/hexgrad/Kokoro-82M",
    attribution: "Kokoro-82M by hexgrad (Apache-2.0); ONNX export by thewh1teagle/kokoro-onnx (MIT).",
    languages: ["en"],
    defaultVoice: "af_heart",
    voices: KOKORO_VOICES,
    files: [
      { path: "kokoro-v1.0.fp16.onnx", url: KOKORO_GH + "/kokoro-v1.0.fp16.onnx", size: 163527961, sha256: "f3a290d384fbb27966d462905c71a46cef9e5fd00516b40df32a0b4afe77ac96" },
      { path: "voices-v1.0.bin", url: KOKORO_GH + "/voices-v1.0.bin", size: 28214398, sha256: "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d" },
    ],
    preview: null,
    minPhoneRamMB: 4096,
  },
  {
    id: "kokoro-82m-balanced",
    kind: "tts",
    name: "Kokoro Balanced",
    detail: "Kokoro 82M, Moonshine int8",
    engine: "moonshine-kokoro",
    hostEngine: null,
    version: "moonshine-voice-assets@e3181172",
    license: "Apache-2.0",
    licenseUrl: "https://huggingface.co/hexgrad/Kokoro-82M",
    attribution: "Kokoro-82M by hexgrad (Apache-2.0); int8 build by Moonshine AI.",
    languages: ["en"],
    defaultVoice: "af_heart",
    voices: KOKORO_VOICES,
    files: [
      { path: "kokoro/config.json", url: MOONSHINE + "/kokoro/config.json", size: 2351, sha256: "5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f" },
      { path: "kokoro/prosody.model.ort", url: MOONSHINE + "/kokoro/prosody.model.ort", size: 12376656, sha256: "e4f83bf18d786ab8c9cd2ad21e326021b9d7d5fe776458755e075c8574ff876a" },
      { path: "kokoro/prosody.weights.ort", url: MOONSHINE + "/kokoro/prosody.weights.ort", size: 16480288, sha256: "7ead0eed0498a6b8f7abebb7c9bc2867293c5d7cbb71d2bdf442b7ba48ae77e7" },
      { path: "kokoro/decoder.model.ort", url: MOONSHINE + "/kokoro/decoder.model.ort", size: 39257640, sha256: "1deaf4c42124a9034e325cf6057ebe58f80f429af68401c573c519a3dd7e56bd" },
      { path: "kokoro/decoder.weights.ort", url: MOONSHINE + "/kokoro/decoder.weights.ort", size: 15299512, sha256: "80272c16d48026641ee0971252be2a3e24ae0bea75a35ad1a822c124cb3a266e" },
      { path: "en_us/dict_filtered_heteronyms.tsv", url: MOONSHINE + "/en_us/dict_filtered_heteronyms.tsv", size: 2900453, sha256: "8fb0fa0e3ce1a74b864f03c06ace015257660fa2116c6157d11061f4e35bb6b7" },
      { path: "en_us/g2p-config.json", url: MOONSHINE + "/en_us/g2p-config.json", size: 60, sha256: "f10e652b28c49edd90a94ceb139b94d2368de5814650d81289fcb985fe1ca0f5" },
      { path: "en_us/oov/model.ort", url: MOONSHINE + "/en_us/oov/model.ort", size: 22143488, sha256: "ef8d07a0577a07617fabf5282d80d680e4e17ad07a763e7e3748417f94554d94" },
      { path: "en_us/oov/onnx-config.json", url: MOONSHINE + "/en_us/oov/onnx-config.json", size: 4641, sha256: "60a7cf2592ae66702f56e4368a8614e72235eef89205de96f4cf6bace96c5692" },
      ...Object.entries(MOONSHINE_VOICE_HASHES).map(([id, sha256]) => ({ path: `kokoro/voices/${id}.kokorovoice`, url: `${MOONSHINE}/kokoro/voices/${id}.kokorovoice`, size: 522252, sha256 })),
    ],
    preview: null,
    minPhoneRamMB: 3072,
  },
  {
    id: "kitten-tts-2-nano-en",
    kind: "tts",
    name: "Kitten Nano",
    detail: "Kitten TTS 2 nano, English, int8",
    engine: "kitten-onnx",
    hostEngine: null,
    version: "kitten-tts-2-nano@0843ae61",
    license: "Apache-2.0",
    licenseUrl: "https://huggingface.co/KittenML/kitten-tts-2-nano",
    attribution: "Kitten TTS 2 nano by KittenML (Apache-2.0).",
    languages: ["en"],
    defaultVoice: "eleanor",
    voices: ["eleanor", "martha", "serena", "iris", "grace", "edith", "otis", "vincent", "max", "danny"].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1), language: "en-us" })),
    files: [
      { path: "kitten_tts_2_nano_en.onnx", url: KITTEN + "/kitten_tts_2_nano_en.onnx", size: 17364795, sha256: "3a63a18b3f5cb1dbd99d7f53cb60fdb995e23a21e98d21f9f32d378668dab98e" },
      { path: "voices_en.npz", url: KITTEN + "/voices_en.npz", size: 5224846, sha256: "8dd673489b0130f23dd32d8c8b7cd49cf454cad029eaa6f0cd8c0f386c374e3e" },
      { path: "config.json", url: KITTEN + "/config.json", size: 21108, sha256: "165db76ea801f743b41ab922bdb50d0fcd40ea2b03db1dd0c9c3ce240cf73db7" },
      { path: "vocab.json", url: KITTEN + "/vocab.json", size: 1313, sha256: "f96ba7baac25095152c28d9d23bca33685cd7411aad802f9fb1c9a3d2b06d046" },
      { path: "g2p/cmu_misaki_us.json", url: KITTEN + "/g2p/cmu_misaki_us.json", size: 3418388, sha256: "ae564e1a76df3501058a5ec99d135d016759c9475042fb6c3811374daee1ef04" },
      { path: "g2p/g2p_bart_en_us/config.json", url: KITTEN + "/g2p/g2p_bart_en_us/config.json", size: 1257, sha256: "8deb3537fb29c63cd9f20d75515ae06e4c92f1b6db0703a2d45bca95b33a53a4" },
      { path: "g2p/g2p_bart_en_us/generation_config.json", url: KITTEN + "/g2p/g2p_bart_en_us/generation_config.json", size: 191, sha256: "79a11240b01c6d34cab0b122b63a2b2dd5938c4d37d1530e14144d27e8ba6272" },
      { path: "g2p/g2p_bart_en_us/model.safetensors", url: KITTEN + "/g2p/g2p_bart_en_us/model.safetensors", size: 3011692, sha256: "dc4a02e62d4fcb4bb4097ecf00db89b8e1a12a549a52ab6adfbba220b80a55c5" },
    ],
    preview: null,
    minPhoneRamMB: 3072,
  },
  {
    id: "parakeet-tdt-0.6b-v3",
    kind: "stt",
    name: "Parakeet",
    detail: "NVIDIA Parakeet TDT 0.6B v3, 25 languages",
    engine: "sherpa-parakeet",
    hostEngine: "parakeet",
    version: "parakeet-tdt-0.6b-v3 int4@03f89626",
    license: "CC-BY-4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    attribution: "Parakeet-TDT-0.6B-v3 by NVIDIA (CC BY 4.0). ONNX export by sherpa-onnx (k2-fsa); encoder re-quantized to 4-bit. Modified from the original; NVIDIA does not endorse it.",
    languages: ["bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt", "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk"],
    defaultVoice: null,
    voices: [],
    files: [
      { path: "encoder.int4.onnx", url: PARAKEET_INT4 + "/encoder.int4.onnx", size: 391387125, sha256: "1ef0055ae6bdb712720eedcd9463eb62d1f62219e02622bdfec165791c28606f" },
      { path: "decoder.int8.onnx", url: PARAKEET + "/decoder.int8.onnx", size: 11845275, sha256: "179e50c43d1a9de79c8a24149a2f9bac6eb5981823f2a2ed88d655b24248db4e" },
      { path: "joiner.int8.onnx", url: PARAKEET + "/joiner.int8.onnx", size: 6355277, sha256: "3164c13fc2821009440d20fcb5fdc78bff28b4db2f8d0f0b329101719c0948b3" },
      { path: "tokens.txt", url: PARAKEET + "/tokens.txt", size: 93939, sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d" },
    ],
    preview: null,
    minPhoneRamMB: 6144,
  },
]);

const ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const PATH_PART = /^[A-Za-z0-9._-]{1,128}$/;
const ALLOWED_HOSTS = new Set(["huggingface.co", "github.com"]);

/** Every rule a catalog entry must keep. Throws on the first broken one; the tests run it on SPEECH_CATALOG. */
export function verifyCatalog(catalog = SPEECH_CATALOG) {
  const ids = new Set();
  for (const model of catalog) {
    if (!ID.test(model.id) || ids.has(model.id)) throw new Error("Bad or repeated model id: " + model.id);
    ids.add(model.id);
    if (model.kind !== "stt" && model.kind !== "tts") throw new Error(model.id + ": kind must be stt or tts");
    if (!model.license || !model.licenseUrl) throw new Error(model.id + ": a license is required");
    if (!Array.isArray(model.files) || !model.files.length) throw new Error(model.id + ": no files");
    const paths = new Set();
    for (const file of model.files) {
      const parts = String(file.path).split("/");
      if (!parts.every((part) => PATH_PART.test(part) && part !== "." && part !== "..") || paths.has(file.path)) throw new Error(model.id + ": bad file path " + file.path);
      paths.add(file.path);
      const url = new URL(file.url);
      if (url.protocol !== "https:" || !ALLOWED_HOSTS.has(url.hostname)) throw new Error(model.id + ": file URL must be https on a pinned host");
      if (url.hostname === "huggingface.co" && !/\/resolve\/[0-9a-f]{40}\//.test(url.pathname)) throw new Error(model.id + ": Hugging Face files must be pinned to a commit");
      if (url.hostname === "github.com" && !/\/releases\/download\/[^/]+\//.test(url.pathname)) throw new Error(model.id + ": GitHub files must be release assets");
      if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error(model.id + ": bad size for " + file.path);
      if (!HASH.test(file.sha256)) throw new Error(model.id + ": bad sha256 for " + file.path);
    }
    if (model.preview && (!HASH.test(model.preview.sha256) || !Number.isSafeInteger(model.preview.size) || !PATH_PART.test(model.preview.file))) throw new Error(model.id + ": bad preview");
    if (model.kind === "tts" && !model.voices.length) throw new Error(model.id + ": a reading model needs voices");
    if (!Number.isSafeInteger(model.minPhoneRamMB)) throw new Error(model.id + ": minPhoneRamMB is required");
  }
  return true;
}

export const catalogModel = (id) => SPEECH_CATALOG.find((model) => model.id === id) ?? null;
export const modelBytes = (model) => model.files.reduce((sum, file) => sum + file.size, 0);

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
