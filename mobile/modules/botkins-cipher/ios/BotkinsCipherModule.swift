import ExpoModulesCore
import Foundation

// The link's ChaCha20-Poly1305 (LinkCipher.swift) for JavaScript. Bytes cross as Uint8Array.
// The functions are synchronous: the caller is on the JS thread and waits for the bytes anyway,
// and the native work is short.
public final class BotkinsCipherModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BotkinsCipher")

    Function("supported") { () -> Bool in
      return true
    }

    Function("seal") { (key: Data, nonce: Data, plaintext: Data, aad: String) throws -> Data in
      return try Self.run { try LinkCipher.seal(key: key, nonce: nonce, plaintext: plaintext, aad: aad) }
    }

    Function("open") { (key: Data, nonce: Data, sealed: Data, aad: String) throws -> Data in
      return try Self.run { try LinkCipher.open(key: key, nonce: nonce, sealed: sealed, aad: aad) }
    }

    // Opens and decodes the UTF-8 in one native step, so the text never passes through a JS loop.
    Function("openText") { (key: Data, nonce: Data, sealed: Data, aad: String) throws -> String in
      return String(decoding: try Self.run { try LinkCipher.open(key: key, nonce: nonce, sealed: sealed, aad: aad) }, as: UTF8.self)
    }
  }

  private static func run(_ work: () throws -> Data) throws -> Data {
    do {
      return try work()
    } catch let error as LinkCipherError {
      switch error {
      case .badKey: throw CipherException("Bad key")
      case .badNonce: throw CipherException("Bad nonce")
      case .tooShort: throw CipherException("Too short")
      case .invalidTag: throw CipherException("invalid tag")
      }
    }
  }
}

final class CipherException: GenericException<String>, @unchecked Sendable {
  override var reason: String { param }
}
