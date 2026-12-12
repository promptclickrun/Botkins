import CryptoKit
import Foundation

let folder = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
let primary = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
let secondary = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
try WidgetKeys.save(["key:host": primary, "key:host:other": secondary], in: folder)
while let line = readLine() {
  let box = try ChaChaPoly.seal(Data(line.utf8), using: SymmetricKey(data: secondary), authenticating: Data("botkins-card-v1".utf8))
  let opened = Sealed.open(box.combined.base64EncodedString(), folder: folder)
  precondition(opened?.host == "host")
  for row in opened!.detail.c { print("\(row.b!) | \(row.t) | \(row.l)") }
}
try WidgetKeys.save(["key:host": primary], in: folder)
let retained = try WidgetKeys.read(in: folder)
precondition(retained == ["key:host": primary])
try WidgetKeys.save([:], in: folder)
let removed = try WidgetKeys.read(in: folder)
precondition(removed.isEmpty)
