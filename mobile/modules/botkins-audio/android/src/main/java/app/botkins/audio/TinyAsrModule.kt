package app.botkins.audio

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Base64
import androidx.annotation.Keep
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlin.concurrent.thread
import kotlin.math.abs

@Keep
class TinyAsrModule : Module() {
  private external fun request(root: String, input: String): String
  @Volatile private var mic: AudioRecord? = null

  override fun definition() = ModuleDefinition {
    Name("BotkinsTinyAsr")
    Constant("available") { runCatching { System.loadLibrary("bk_tinyasr") }.isSuccess }
    Events("frame", "interrupted")
    AsyncFunction("request") { input: String, promise: Promise ->
      val dir = requireNotNull(appContext.reactContext).noBackupFilesDir.resolve("TinyASR")
      thread(name = "BotkinsASR") {
        try {
          System.loadLibrary("bk_tinyasr")
          promise.resolve(request(dir.absolutePath, input))
        } catch (e: Throwable) {
          promise.reject("asr", "TinyASR unavailable", e)
        }
      }
    }
    AsyncFunction("start") { startMic() }
    AsyncFunction("stop") { stopMic() }
    OnActivityEntersBackground { stopMic() }
    OnDestroy { stopMic() }
  }

  @Synchronized private fun stopMic() {
    val record = mic ?: return
    mic = null
    runCatching { record.stop() }
    record.release()
  }

  // Permission is requested by expo-audio before opening this input.
  @SuppressLint("MissingPermission")
  @Synchronized private fun startMic() {
    check(mic == null)
    val mono = AudioFormat.CHANNEL_IN_MONO
    val pcm = AudioFormat.ENCODING_PCM_16BIT
    val record = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000, mono, pcm,
      maxOf(8192, AudioRecord.getMinBufferSize(16000, mono, pcm)))
    mic = record
    try {
      record.startRecording()
      check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING)
    } catch (e: Exception) {
      stopMic()
      throw e
    }
    thread(name = "BotkinsMicrophone") {
      val bytes = ByteArray(3200)
      try {
        while (mic === record) {
          val count = record.read(bytes, 0, bytes.size)
          if (mic !== record) break
          check(count > 0)
          var peak = 0
          for (i in 1 until count step 2) peak = maxOf(peak, abs(bytes[i].toInt()))
          sendEvent("frame", mapOf("data" to Base64.encodeToString(bytes, 0, count, Base64.NO_WRAP),
            "level" to minOf(1.0, peak / 32.0)))
        }
      } catch (_: Exception) {
        synchronized(this) {
          if (mic === record) {
            stopMic()
            sendEvent("interrupted", mapOf("began" to true))
          }
        }
      }
    }
  }
}
