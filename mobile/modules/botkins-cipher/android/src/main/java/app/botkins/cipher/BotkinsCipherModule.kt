package app.botkins.cipher

import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// The link's ChaCha20-Poly1305 (LinkCipher.java) for JavaScript. Bytes cross as Uint8Array.
// On a phone without the cipher (before API 28) `supported` is false and the app keeps the
// JavaScript cipher. The functions are synchronous: the caller waits for the bytes anyway.
class BotkinsCipherModule : Module() {
  private val supported: Boolean by lazy { LinkCipher.supported() }

  override fun definition() = ModuleDefinition {
    Name("BotkinsCipher")

    Function("supported") { supported }

    Function("seal") { key: ByteArray, nonce: ByteArray, plaintext: ByteArray, aad: String ->
      run { LinkCipher.seal(key, nonce, plaintext, aad) }
    }

    Function("open") { key: ByteArray, nonce: ByteArray, sealed: ByteArray, aad: String ->
      run { LinkCipher.open(key, nonce, sealed, aad) }
    }

    // Opens and decodes the UTF-8 in one native step, so the text never passes through a JS loop.
    Function("openText") { key: ByteArray, nonce: ByteArray, sealed: ByteArray, aad: String ->
      String(run { LinkCipher.open(key, nonce, sealed, aad) }, Charsets.UTF_8)
    }
  }

  private inline fun run(work: () -> ByteArray): ByteArray =
    try {
      work()
    } catch (error: java.security.GeneralSecurityException) {
      throw CipherException(error.message ?: "invalid tag")
    }
}

class CipherException(message: String) : CodedException("ERR_BOTKINS_CIPHER", message, null)
