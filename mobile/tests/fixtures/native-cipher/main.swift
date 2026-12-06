import Foundation

// Reads one case per line: key nonce plain sealed aad, each hex. Writes: what LinkCipher seals,
// what it opens from the given sealed bytes, and whether it refuses a flipped tag and another aad.
func hex(_ text: Substring) -> Data {
  var out = Data(capacity: text.count / 2)
  var index = text.startIndex
  while index < text.endIndex {
    let next = text.index(index, offsetBy: 2)
    out.append(UInt8(text[index..<next], radix: 16)!)
    index = next
  }
  return out
}
func toHex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

let input = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
var out = ""
for line in input.split(separator: "\n") where !line.isEmpty {
  let f = line.split(separator: " ", omittingEmptySubsequences: false)
  let (key, nonce, plain, sealed) = (hex(f[0]), hex(f[1]), hex(f[2]), hex(f[3]))
  let aad = String(decoding: hex(f[4]), as: UTF8.self)
  let opened = (try? LinkCipher.open(key: key, nonce: nonce, sealed: sealed, aad: aad)).map { $0.isEmpty ? "-" : toHex($0) } ?? "refused"
  var bad = sealed
  bad[bad.count - 1] ^= 1
  let wrongTag = (try? LinkCipher.open(key: key, nonce: nonce, sealed: bad, aad: aad)) == nil ? "refused" : "accepted"
  let wrongAad = (try? LinkCipher.open(key: key, nonce: nonce, sealed: sealed, aad: aad + "x")) == nil ? "refused" : "accepted"
  out += toHex(try LinkCipher.seal(key: key, nonce: nonce, plaintext: plain, aad: aad)) + " " + opened + " " + wrongTag + " " + wrongAad + "\n"
}
FileHandle.standardOutput.write(Data(out.utf8))
