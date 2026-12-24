/// The first emoji in what a keyboard gave, or nothing. A Swift Character is one whole emoji, so flags,
/// keycaps, skin tones and joined emoji stay together. Letters, digits and stickers are not emoji.
/// Plain Swift, so tests/first-emoji.test.ts can run it on a Mac.
func firstEmoji(in text: String) -> String? {
  text.first(where: isEmoji).map(String.init)
}

private func isEmoji(_ character: Character) -> Bool {
  let scalars = character.unicodeScalars
  guard let first = scalars.first else { return false }
  // Half a flag is a letter, which the computer refuses.
  if (0x1F1E6...0x1F1FF).contains(first.value) { return scalars.count > 1 }
  if first.properties.isEmojiPresentation { return true }
  guard first.properties.isEmoji else { return false }
  // Asked to show as a picture (❤️, 🏳️‍🌈, 1️⃣), or a pictograph drawn as text (✌, ☝🏽). Never 1 or #.
  return scalars.contains("\u{FE0F}") || first.value >= 0x2139
}
