package app.botkins.test;

import android.Manifest;
import android.app.Instrumentation;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Bundle;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.util.function.BooleanSupplier;

// Compiled only into the Android test APK. Use the decoder in the assembled app.
public final class DecodeTest extends Instrumentation {
  @Override public void onCreate(Bundle args) { start(); }

  @Override public void onStart() {
    Context app = getTargetContext();
    Bundle result = new Bundle();
    try {
      if (app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_DENIED)
        throw new AssertionError("Expected microphone access denied");
      java.lang.reflect.Method decode = app.getClassLoader().loadClass("app.botkins.audio.VoiceSample")
          .getMethod("decode", File.class, BooleanSupplier.class);
      for (String name : new String[]{"short.wav", "stereo44100.wav", "stereo48000.wav", "stereo.m4a"}) {
        File file = new File(app.getCacheDir(), name);
        try (InputStream in = getContext().getAssets().open(name);
             FileOutputStream out = new FileOutputStream(file)) {
          byte[] buf = new byte[16384];
          int n;
          while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        }
        try {
          byte[] pcm = (byte[]) decode.invoke(null, file, (BooleanSupplier) () -> true);
          if (name.equals("short.wav")) throw new AssertionError("Too short");
          try (FileOutputStream out = app.openFileOutput(name + ".pcm", Context.MODE_PRIVATE)) {
            out.write(pcm);
          }
        } catch (InvocationTargetException error) {
          if (!name.equals("short.wav") || !(error.getCause() instanceof java.io.IOException)) throw error;
        } finally {
          file.delete();
        }
      }
      result.putString("files", "decode-passed");
      finish(-1, result);
    } catch (Throwable error) {
      result.putString("error", android.util.Log.getStackTraceString(error));
      finish(0, result);
    }
  }
}
