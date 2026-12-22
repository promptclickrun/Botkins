package app.botkins.audio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Lightweight microphone foreground service that keeps Android audio capture alive while a live
 * voice call runs in the background or inside a Picture-in-Picture window.
 */
class BotkinsVoiceService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> {
        running = false
        stopForegroundCompat()
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_UPDATE -> {
        val name = intent.getStringExtra(EXTRA_NAME) ?: "Botkin"
        val status = intent.getStringExtra(EXTRA_STATUS) ?: "Live voice"
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildNotification(this, name, status))
        return START_STICKY
      }
      else -> {
        val name = intent?.getStringExtra(EXTRA_NAME) ?: "Botkin"
        val status = intent?.getStringExtra(EXTRA_STATUS) ?: "Live voice"
        ensureChannel(this)
        val notification = buildNotification(this, name, status)
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
          } else {
            startForeground(NOTIFICATION_ID, notification)
          }
          running = true
        } catch (_: Throwable) {
          // If the system blocks foreground start (e.g. missing mic grant), fail silently without crashing.
          running = false
          stopSelf()
        }
        return START_STICKY
      }
    }
  }

  override fun onDestroy() {
    running = false
    stopForegroundCompat()
    super.onDestroy()
  }

  private fun stopForegroundCompat() {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(STOP_FOREGROUND_REMOVE)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(true)
      }
    } catch (_: Throwable) {
      // Already stopped.
    }
  }

  companion object {
    private const val CHANNEL_ID = "botkins_voice_live"
    private const val NOTIFICATION_ID = 4107
    private const val ACTION_START = "app.botkins.audio.VOICE_START"
    private const val ACTION_UPDATE = "app.botkins.audio.VOICE_UPDATE"
    private const val ACTION_STOP = "app.botkins.audio.VOICE_STOP"
    private const val EXTRA_NAME = "name"
    private const val EXTRA_STATUS = "status"

    @Volatile
    private var running = false

    private fun ensureChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (manager.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Live voice",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Keeps live voice calls active in the background."
        setSound(null, null)
        enableVibration(false)
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }

    private fun buildNotification(context: Context, name: String, status: String): Notification {
      val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val contentIntent = launchIntent?.let {
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
        PendingIntent.getActivity(context, 0, it, pendingFlags)
      }
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }
      // expo-notifications puts the one-color face here (app.config.ts). The app icon would show as a white square.
      val smallIcon = context.resources.getIdentifier("notification_icon", "drawable", context.packageName)
        .takeIf { it != 0 } ?: android.R.drawable.ic_btn_speak_now
      builder
        .setSmallIcon(smallIcon)
        .setContentTitle("Live voice with $name")
        .setContentText(status)
        .setOngoing(true)
        .setCategory(Notification.CATEGORY_CALL)
      if (contentIntent != null) builder.setContentIntent(contentIntent)
      return builder.build()
    }

    fun start(context: Context, name: String, status: String) {
      val intent = Intent(context, BotkinsVoiceService::class.java).apply {
        action = ACTION_START
        putExtra(EXTRA_NAME, name)
        putExtra(EXTRA_STATUS, status)
      }
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      } catch (_: Throwable) {
        // Best effort when background restrictions apply.
      }
    }

    fun update(context: Context, name: String, status: String) {
      if (!running) return
      try {
        ensureChannel(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildNotification(context, name, status))
      } catch (_: Throwable) {
        // Ignore if notification updates are unavailable.
      }
    }

    fun stop(context: Context) {
      running = false
      try {
        context.stopService(Intent(context, BotkinsVoiceService::class.java))
      } catch (_: Throwable) {
        // Already stopped.
      }
    }
  }
}
