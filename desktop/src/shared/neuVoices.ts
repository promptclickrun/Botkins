// Generated from neuphonic/neutts dfd1c3c, neutts/voices/voices.json.
// The audio and reference text stay in the licensed native distribution.
export const presets: { id: string; language: string; replacement?: string }[] = [
  { id: "arthur", language: "en" },
  { id: "nora", language: "en" },
  { id: "jonas", language: "de" },
  { id: "lena", language: "de" },
  { id: "javier", language: "es" },
  { id: "valeria", language: "es" },
  { id: "camille", language: "fr" },
  { id: "louis", language: "fr" },
  { id: "elise", language: "fr" },
  { id: "giulia", language: "it" },
  { id: "luca", language: "it" },
  { id: "haruka", language: "ja" },
  { id: "ren", language: "ja" },
  { id: "minji", language: "ko" },
  { id: "junho", language: "ko" },
  { id: "rafael", language: "pt" },
  { id: "sofia", language: "pt" },
  { id: "wei", language: "zh" },
  { id: "lin", language: "zh" },
  { id: "jun", language: "zh" },
  { id: "amelia", language: "en", replacement: "nora" },
  { id: "oscar", language: "en", replacement: "arthur" },
  { id: "lucia", language: "es", replacement: "valeria" },
  { id: "felix", language: "de", replacement: "jonas" },
  { id: "carmen", language: "es", replacement: "valeria" },
  { id: "diego", language: "es", replacement: "javier" },
  { id: "chloe", language: "fr", replacement: "elise" },
  { id: "marco", language: "it", replacement: "luca" },
  { id: "kenji", language: "ja", replacement: "ren" },
  { id: "beatriz", language: "pt", replacement: "sofia" },
  { id: "mei", language: "zh", replacement: "lin" },
  { id: "hao", language: "zh", replacement: "jun" },
];
export const neuLanguages = [...new Set(presets.map(v => v.language))];

export const sample: Record<string, string> = {
  en: "This is a synthetic voice sample. Have a nice day.", de: "Dies ist eine synthetische Stimme. Einen schönen Tag.",
  es: "Esta es una voz sintética. Que tengas un buen día.", fr: "Voici une voix de synthèse. Bonne journée.",
  it: "Questa è una voce sintetica. Buona giornata.", ja: "これは合成音声です。良い一日を。", ko: "합성 음성입니다. 좋은 하루 보내세요.",
  pt: "Esta é uma voz sintética. Tenha um bom dia.", zh: "这是合成语音。祝你今天愉快。",
};
