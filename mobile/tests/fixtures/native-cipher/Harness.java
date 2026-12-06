import app.botkins.cipher.LinkCipher;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;

// Reads one case per line: key nonce plain sealed aad, each hex. Writes: what LinkCipher seals,
// what it opens from the given sealed bytes, and whether it refuses a flipped tag and another aad.
public final class Harness {
  public static void main(String[] args) throws Exception {
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    StringBuilder out = new StringBuilder();
    String line;
    while ((line = in.readLine()) != null) {
      if (line.isEmpty()) continue;
      String[] f = line.split(" ", -1);
      byte[] key = hex(f[0]), nonce = hex(f[1]), plain = hex(f[2]), sealed = hex(f[3]);
      String aad = new String(hex(f[4]), StandardCharsets.UTF_8);
      String opened;
      try { opened = toHex(LinkCipher.open(key, nonce, sealed, aad)); } catch (Exception e) { opened = "refused"; }
      byte[] bad = sealed.clone();
      bad[bad.length - 1] ^= 1;
      String wrongTag = "accepted";
      try { LinkCipher.open(key, nonce, bad, aad); } catch (Exception e) { wrongTag = "refused"; }
      String wrongAad = "accepted";
      try { LinkCipher.open(key, nonce, sealed, aad + "x"); } catch (Exception e) { wrongAad = "refused"; }
      out.append(toHex(LinkCipher.seal(key, nonce, plain, aad))).append(' ').append(opened.isEmpty() ? "-" : opened).append(' ').append(wrongTag).append(' ').append(wrongAad).append('\n');
    }
    System.out.print(out);
  }

  static byte[] hex(String text) {
    byte[] out = new byte[text.length() / 2];
    for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(text.substring(i * 2, i * 2 + 2), 16);
    return out;
  }

  static String toHex(byte[] bytes) {
    StringBuilder out = new StringBuilder(bytes.length * 2);
    for (byte b : bytes) out.append(String.format("%02x", b));
    return out.toString();
  }
}
