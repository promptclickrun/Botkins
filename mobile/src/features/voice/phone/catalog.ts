// The speech models that can run on this iPhone, pinned the way desktop/desktop/speech/catalog.mjs
// pins the computer's: every download by its immutable https URL, exact size and SHA-256. The list
// ships in the app, so there is no catalog server; a new model or version is a change here and an
// app release. The phone runs Core ML builds of the same models the computer runs, so the files
// differ: `hostId` is the computer's catalog id for the same model, and a row in Local models
// shows both. Pure, for the tests.
//
// `storeId` names the folder on the phone; it carries the version, so a new pin installs beside
// an old one instead of being taken for it.

export type PhoneUse = "reading" | "dictation";

export type PhoneModel = {
  id: string;
  hostId: string;
  storeId: string;
  kind: "tts" | "stt";
  use: PhoneUse;
  name: string;
  engine: "phonon-coreml" | "parakeet-coreml";
  version: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  /** The phone's memory, as sold (3, 4, 6 or 8 GB), it needs at least. */
  minPhoneRamMB: number;
  defaultVoice: string | null;
  files?: { path: string; url: string; size: number; sha256: string }[];
  archive?: { url: string; size: number; sha256: string; folder: string };
};

const HF = "https://huggingface.co";
const PHONON_RELEASE = "https://github.com/gradium-ai/xn-ptts/releases/download/v0.8.0";
const PARAKEET_REV = "7dd20fe6b1797d35f5e3307e8b1732d9a178edfe";
const parakeet = (path: string) => `${HF}/FluidInference/parakeet-tdt-0.6b-v3-coreml/resolve/${PARAKEET_REV}/${path}`;

// FluidAudio's v3 loader with the int4 encoder needs these and nothing else (ModelNames.ASR.requiredModelsV3(precision: .int4) and the vocabulary).
const PARAKEET_FILES: [string, number, string][] = [
  ["Preprocessor.mlmodelc/analytics/coremldata.bin", 243, "c9beeb989c8d66f8be11df59bc6df277ec76cee404f6865b46243835ef562f6d"],
  ["Preprocessor.mlmodelc/coremldata.bin", 486, "dbde3f2300842c1fd51ef3ff948a0bcffe65ffd2dca10707f2509f32c1d65b1d"],
  ["Preprocessor.mlmodelc/metadata.json", 2841, "2a98699e22d279dd37fa1d238aeb1c6db1df0d6fad687775324157689d8f3acf"],
  ["Preprocessor.mlmodelc/model.mil", 28181, "4b8518a956450fec57f06c2a21bdffc26973f7f1fa6842fb38fe917f896b6b93"],
  ["Preprocessor.mlmodelc/weights/weight.bin", 491072, "129b76e3aeafa8afa3ea76d995b964b145fe83700d579f6ff42c4c38fa0968ea"],
  ["EncoderInt4.mlmodelc/analytics/coremldata.bin", 243, "c296e0229ab5e32412fda92f8dcf47f0e63f0c34e343c0e2654f6c37649d2d79"],
  ["EncoderInt4.mlmodelc/coremldata.bin", 512, "3e6539cd5d5f1c3bd5a01921cd94af85eab609d49d47e1436a16faac958754d6"],
  ["EncoderInt4.mlmodelc/metadata.json", 2954, "77cc9bf9b66724b1d8f10d10cc963894136c7f5768746df2967261bd75146423"],
  ["EncoderInt4.mlmodelc/model.mil", 874445, "e01525a428acf1c62ae952f6951c80d8608c1164394eed547fb37c03886510ff"],
  ["EncoderInt4.mlmodelc/weights/weight.bin", 297912320, "6fcf5596562948c7482e116bdb3f364279bed970893b86737b67fe89f36367d9"],
  ["Decoder.mlmodelc/analytics/coremldata.bin", 243, "4238c4e81ecd0dc94bd7dfbb60f7e2cc824107c1ffe0387b8607b72833dba350"],
  ["Decoder.mlmodelc/coremldata.bin", 554, "18647af085d87bd8f3121c8a9b4d4564c1ede038dab63d295b4e745cf2d7fb99"],
  ["Decoder.mlmodelc/metadata.json", 3427, "a39e93cd8371b8ded92635c7804fcd0590f0d1dd9415c6d19a0484be073077d9"],
  ["Decoder.mlmodelc/model.mil", 13110, "ef2a0a281695398a62fde86ac269c68f73d5b578d7ed3b31f2ba91a2d1ea1f35"],
  ["Decoder.mlmodelc/weights/weight.bin", 23604992, "48adf0f0d47c406c8253d4f7fef967436a39da14f5a65e66d5a4b407be355d41"],
  ["JointDecisionv3.mlmodelc/analytics/coremldata.bin", 243, "26def4bf73dd56d29dee21c8ef97cb8969e62f6120ed1adc91e46828e2737b6c"],
  ["JointDecisionv3.mlmodelc/coremldata.bin", 521, "f5fc08b741400f0088492c9e839418b1e18522f19cba28d361dd030c5f398342"],
  ["JointDecisionv3.mlmodelc/metadata.json", 3453, "d9307211b9a37e0f0ac260c7660b1571a3de25841035cfdf9b58fd40425f890f"],
  ["JointDecisionv3.mlmodelc/model.mil", 11775, "be60732943389a047175111a83f8839f3eb39d4803adafa828a0871b2f39818d"],
  ["JointDecisionv3.mlmodelc/weights/weight.bin", 12642764, "4e0e63d840032f7f07ddb1d64446051166281e5491bf22da8a945c41f6eedb3e"],
  ["parakeet_vocab.json", 151122, "7ec60e05f1b24480736ec0eed40900f4626bce1fa9a60fd700ec7e2a59198735"],
];

export const PHONE_MODELS: readonly PhoneModel[] = [
  {
    id: "phonon-31m-en",
    hostId: "phonon-31m-en",
    storeId: "phonon-31m-en-coreml-0.8.0",
    kind: "tts",
    use: "reading",
    name: "Phonon",
    engine: "phonon-coreml",
    version: "xn-ptts v0.8.0, Core ML",
    license: "Apache-2.0",
    licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
    attribution: "Phonon 31m by Gradium (Apache-2.0), built on Kyutai's Pocket TTS and Mimi codec. Runtime: Gradium's PhononCore (MIT or Apache-2.0).",
    minPhoneRamMB: 3072,
    defaultVoice: "default",
    // The release's Core ML bundle. Its bundle.json lists every file with its size and SHA-256, and the phone checks each after unpacking.
    archive: { url: PHONON_RELEASE + "/phonon-31m-en-coreml.zip", size: 94440629, sha256: "843f9b39bed2068861777b121f12b9a233c2595d0175317ed2f12c55ea78217f", folder: "phonon-31m-en" },
  },
  {
    id: "parakeet-tdt-0.6b-v3",
    hostId: "parakeet-tdt-0.6b-v3",
    storeId: "parakeet-tdt-0.6b-v3-coreml-7dd20fe6",
    kind: "stt",
    use: "dictation",
    name: "Parakeet",
    engine: "parakeet-coreml",
    version: "parakeet-tdt-0.6b-v3-coreml@7dd20fe6, int4 encoder",
    license: "CC-BY-4.0",
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    attribution: "Parakeet-TDT-0.6B-v3 by NVIDIA (CC BY 4.0). Core ML conversion by FluidInference, run with FluidAudio (Apache-2.0). Modified from the original; NVIDIA does not endorse it.",
    minPhoneRamMB: 6144,
    defaultVoice: null,
    files: PARAKEET_FILES.map(([path, size, sha256]) => ({ path, url: parakeet(path), size, sha256 })),
  },
];

export const phoneModel = (id: string): PhoneModel | null => PHONE_MODELS.find((model) => model.id === id) ?? null;
export const phoneModelFor = (use: PhoneUse): PhoneModel[] => PHONE_MODELS.filter((model) => model.use === use);
export const phoneModelBytes = (model: PhoneModel) => model.archive?.size ?? (model.files ?? []).reduce((sum, file) => sum + file.size, 0);

/**
 * Whether this phone has the memory for a model. A phone reports a little less than it is sold
 * with (a 6 GB iPhone says about 5.6 GB), so its memory is rounded to whole gigabytes first.
 */
export function fitsPhone(model: Pick<PhoneModel, "minPhoneRamMB">, memoryMB: number | null | undefined): boolean {
  if (!memoryMB || memoryMB <= 0) return false;
  return Math.round(memoryMB / 1024) * 1024 >= model.minPhoneRamMB;
}

const ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const PART = /^[A-Za-z0-9._ -]{1,128}$/;

/** Every rule a phone model must keep. Throws on the first broken one; the tests run it on PHONE_MODELS. */
export function verifyPhoneCatalog(models: readonly PhoneModel[] = PHONE_MODELS): true {
  const ids = new Set<string>();
  const pinned = (raw: string, what: string) => {
    const url = new URL(raw);
    if (url.protocol !== "https:") throw new Error(what + ": must be https");
    if (url.hostname === "huggingface.co") {
      if (!/\/resolve\/[0-9a-f]{40}\//.test(url.pathname)) throw new Error(what + ": Hugging Face files must be pinned to a commit");
    } else if (url.hostname === "github.com") {
      if (!/\/releases\/download\/[^/]+\//.test(url.pathname)) throw new Error(what + ": GitHub files must be release assets");
    } else throw new Error(what + ": not a pinned host");
  };
  for (const model of models) {
    if (!ID.test(model.id) || !ID.test(model.storeId) || ids.has(model.storeId)) throw new Error("Bad or repeated id: " + model.id);
    ids.add(model.storeId);
    if (!model.license || !model.licenseUrl) throw new Error(model.id + ": a license is required");
    if (!!model.files === !!model.archive) throw new Error(model.id + ": files or one archive");
    if ((model.kind === "tts") !== (model.use === "reading")) throw new Error(model.id + ": kind and use disagree");
    if (model.archive) {
      pinned(model.archive.url, model.id);
      if (!HASH.test(model.archive.sha256) || !Number.isSafeInteger(model.archive.size) || model.archive.size <= 0 || !PART.test(model.archive.folder)) throw new Error(model.id + ": bad archive");
    }
    const paths = new Set<string>();
    for (const file of model.files ?? []) {
      pinned(file.url, model.id);
      if (!file.path.split("/").every((part) => PART.test(part) && part !== "." && part !== "..") || paths.has(file.path)) throw new Error(model.id + ": bad file path " + file.path);
      paths.add(file.path);
      if (!HASH.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size <= 0) throw new Error(model.id + ": bad file " + file.path);
    }
  }
  return true;
}

/** What the native installer is handed. */
export const installPlan = (model: PhoneModel) => ({ id: model.storeId, ...(model.archive ? { archive: model.archive } : { files: model.files }) });
