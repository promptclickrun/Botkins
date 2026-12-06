package app.botkins.cipher;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * ChaCha20-Poly1305 as the link uses it (src/link/crypto.ts): the ciphertext followed by its 16-byte
 * tag. Plain javax.crypto with no Android or Expo types, so tests/native-cipher.test.ts can run this
 * file with a JDK and check it against @noble byte for byte. Android has the cipher from API 28.
 */
public final class LinkCipher {
  // Android's provider (Conscrypt, API 28+) names it the first way; a desktop JDK the second.
  private static final String[] NAMES = { "ChaCha20/Poly1305/NoPadding", "ChaCha20-Poly1305" };
  private static final String NAME = find();

  private LinkCipher() {}

  private static String find() {
    for (String name : NAMES) {
      try {
        Cipher.getInstance(name);
        return name;
      } catch (Throwable error) {
        // try the next name
      }
    }
    return null;
  }

  public static boolean supported() {
    return NAME != null;
  }

  public static byte[] seal(byte[] key, byte[] nonce, byte[] plaintext, String aad) throws GeneralSecurityException {
    return cipher(Cipher.ENCRYPT_MODE, key, nonce, aad).doFinal(plaintext);
  }

  public static byte[] open(byte[] key, byte[] nonce, byte[] sealed, String aad) throws GeneralSecurityException {
    if (sealed.length < 16) throw new GeneralSecurityException("Too short");
    Cipher cipher = cipher(Cipher.DECRYPT_MODE, key, nonce, aad);
    try {
      return cipher.doFinal(sealed);
    } catch (GeneralSecurityException error) {
      throw new GeneralSecurityException("invalid tag");
    }
  }

  private static Cipher cipher(int mode, byte[] key, byte[] nonce, String aad) throws GeneralSecurityException {
    if (key.length != 32) throw new GeneralSecurityException("Bad key");
    if (nonce.length != 12) throw new GeneralSecurityException("Bad nonce");
    if (NAME == null) throw new GeneralSecurityException("ChaCha20-Poly1305 is not available");
    Cipher cipher = Cipher.getInstance(NAME);
    cipher.init(mode, new SecretKeySpec(key, "ChaCha20"), new IvParameterSpec(nonce));
    cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
    return cipher;
  }
}
