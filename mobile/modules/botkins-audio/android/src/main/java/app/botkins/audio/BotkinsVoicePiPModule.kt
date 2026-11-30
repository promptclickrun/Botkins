package app.botkins.audio

import android.app.PictureInPictureParams
import android.content.pm.PackageManager
import android.os.Build
import android.util.Rational
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class PiPStartOptions : Record {
  @Field val name: String = "Botkin"
  @Field val status: String = "connecting"
  @Field val muted: Boolean = false
  @Field val dark: Boolean = false
  @Field val colors: List<String> = emptyList()
  @Field val eyeStyle: String = "oval"
}

class PiPUpdateOptions : Record {
  @Field val status: String = "listening"
  @Field val muted: Boolean = false
  @Field val level: Double = 0.0
}

class BotkinsVoicePiPModule : Module() {
  private var active = false
  private var botName = "Botkin"
  private var lastStatusText = ""

  private fun isPiPSupported(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    val context = appContext.reactContext ?: return false
    return context.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
  }

  private fun statusLabel(status: String, muted: Boolean): String {
    if (muted) return "Muted"
    return when (status) {
      "connecting" -> "Connecting…"
      "listening" -> "Listening"
      "thinking" -> "Thinking…"
      "talking" -> "Speaking"
      else -> "Live voice"
    }
  }

  private fun configurePiP(autoEnter: Boolean) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      try {
        val builder = PictureInPictureParams.Builder().setAspectRatio(Rational(1, 1))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          builder.setAutoEnterEnabled(autoEnter)
        }
        activity.setPictureInPictureParams(builder.build())
      } catch (_: Throwable) {
        // Device or activity state rejected PiP params.
      }
    }
  }

  private fun enterPiP() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      try {
        val builder = PictureInPictureParams.Builder().setAspectRatio(Rational(1, 1))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
          builder.setAutoEnterEnabled(true)
        }
        activity.enterPictureInPictureMode(builder.build())
      } catch (_: Throwable) {
        // Ignore if PiP is unavailable in current activity state.
      }
    }
  }

  private fun stopSession() {
    if (!active) return
    active = false
    lastStatusText = ""
    appContext.reactContext?.let { BotkinsVoiceService.stop(it) }
    configurePiP(autoEnter = false)
  }

  override fun definition() = ModuleDefinition {
    Name("BotkinsVoicePiP")

    Events("action")

    Function("isSupported") {
      isPiPSupported()
    }

    AsyncFunction("start") { options: PiPStartOptions ->
      val context = appContext.reactContext ?: return@AsyncFunction
      botName = options.name.ifBlank { "Botkin" }
      val label = statusLabel(options.status, options.muted)
      active = true
      lastStatusText = label
      BotkinsVoiceService.start(context, botName, label)
      configurePiP(autoEnter = true)
    }

    Function("update") { options: PiPUpdateOptions ->
      if (!active) return@Function
      val label = statusLabel(options.status, options.muted)
      if (label == lastStatusText) return@Function
      lastStatusText = label
      appContext.reactContext?.let { BotkinsVoiceService.update(it, botName, label) }
    }

    AsyncFunction("enter") {
      if (active) enterPiP()
    }

    AsyncFunction("stop") {
      stopSession()
    }

    OnUserLeavesActivity {
      if (active && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
        enterPiP()
      }
    }

    OnDestroy {
      stopSession()
    }
  }
}
