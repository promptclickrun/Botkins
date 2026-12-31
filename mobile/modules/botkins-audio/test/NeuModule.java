// JNI integration fixture for the Linux JVM. Never packaged into Android.
package app.botkins.audio;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

public class NeuModule {
  private native boolean synthesize(byte[][] values, short[] reference);
  private int calls;
  public boolean play(short[] samples) {
    if (samples.length != 1200) throw new AssertionError();
    calls++;
    return true;
  }
  public static void main(String[] args) {
    System.load(args[0]);
    NeuModule module = new NeuModule();
    byte[][] values = Arrays.stream(new String[]{".", ".", args[1], "ja", "テスト", "こんにちは"})
        .map(value -> value.getBytes(StandardCharsets.UTF_8)).toArray(byte[][]::new);
    if (!module.synthesize(values, new short[80000]) || module.calls != 2) throw new AssertionError();
    if (!module.synthesize(values, null) || module.calls != 4) throw new AssertionError();
    System.out.println("JNI voice creation and streaming callbacks passed");
  }
}
