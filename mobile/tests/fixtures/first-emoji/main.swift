import Foundation

// What a keyboard can put in the reaction field, and the one emoji taken from it.
let inputs = ["❤️", "❤", "👍🏽", "☝🏽", "✌️", "🇺🇸", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "1️⃣", "#️⃣", "👨‍👩‍👧‍👦", "🏳️‍🌈", "hi 🎉🎂", "a", "1", "#", "©", "?!", "", "\u{FFFC}", "\u{FFFC}🔥", "🇺"]
let picked = inputs.map { firstEmoji(in: $0) ?? "" }
print(String(data: try! JSONSerialization.data(withJSONObject: picked), encoding: .utf8)!)
