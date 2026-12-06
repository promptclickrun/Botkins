// ChaCha20-Poly1305 for the link in native code: CryptoKit on iPhone, javax.crypto on Android
// (API 28 and up). Bytes cross as Uint8Array, never as base64. Where the module is missing (a build
// made before it, an Android phone without the cipher) `nativeCipher` is null and the link keeps
// @noble in JavaScript (src/link/crypto.ts).
import { requireOptionalNativeModule } from "expo-modules-core";

type CipherModule = {
  supported(): boolean;
  seal(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: string): Uint8Array;
  open(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: string): Uint8Array;
  openText(key: Uint8Array, nonce: Uint8Array, sealed: Uint8Array, aad: string): string;
};

function load(): CipherModule | null {
  try {
    const native = requireOptionalNativeModule<CipherModule>("BotkinsCipher");
    return native?.supported() ? native : null;
  } catch {
    return null;
  }
}

export const nativeCipher = load();
