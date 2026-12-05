import CryptoKit
import Foundation

// ChaCha20-Poly1305 as the link uses it (src/link/crypto.ts): the ciphertext followed by its
// 16-byte tag. Plain CryptoKit with no Expo types, so tests/native-cipher.test.ts can compile this
// file on a Mac and check it against @noble byte for byte.
enum LinkCipherError: Error {
  case badKey, badNonce, tooShort, invalidTag
}

enum LinkCipher {
  static func seal(key: Data, nonce: Data, plaintext: Data, aad: String) throws -> Data {
    let box = try ChaChaPoly.seal(plaintext, using: try symmetric(key), nonce: try chachaNonce(nonce), authenticating: Data(aad.utf8))
    return box.ciphertext + box.tag
  }

  static func open(key: Data, nonce: Data, sealed: Data, aad: String) throws -> Data {
    guard sealed.count >= 16 else { throw LinkCipherError.tooShort }
    let box = try ChaChaPoly.SealedBox(nonce: try chachaNonce(nonce), ciphertext: sealed.prefix(sealed.count - 16), tag: sealed.suffix(16))
    do {
      return try ChaChaPoly.open(box, using: try symmetric(key), authenticating: Data(aad.utf8))
    } catch {
      throw LinkCipherError.invalidTag
    }
  }

  private static func symmetric(_ key: Data) throws -> SymmetricKey {
    guard key.count == 32 else { throw LinkCipherError.badKey }
    return SymmetricKey(data: key)
  }

  private static func chachaNonce(_ nonce: Data) throws -> ChaChaPoly.Nonce {
    guard nonce.count == 12 else { throw LinkCipherError.badNonce }
    return try ChaChaPoly.Nonce(data: nonce)
  }
}
