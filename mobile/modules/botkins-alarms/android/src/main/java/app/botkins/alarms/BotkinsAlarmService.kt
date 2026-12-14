package app.botkins.alarms

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service (`mediaPlayback`) that plays audible alarm audio on the alarm stream with
 * vibration and exposes an ongoing high-priority notification with a Stop action while the app
 * is closed or locked.
 */
class BotkinsAlarmService : Service() {
  private data class RingingAlarm(
    val id: String,
    val title: String,
    val at: Long
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val ringingAlarms = LinkedHashMap<String, RingingAlarm>()

  private var mediaPlayer: MediaPlayer? = null
  private var toneGenerator: ToneGenerator? = null
  private var tonePlaying = false
  private var audioFocusRequest: AudioFocusRequest? = null
  private var hasAudioFocus = false
  private var wakeLock: PowerManager.WakeLock? = null

  private val alarmAudioAttributes: AudioAttributes by lazy {
    AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_ALARM)
      .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
      .build()
  }

  private val focusChangeListener = AudioManager.OnAudioFocusChangeListener {
    // Keep alarm audio audible over transient media focus changes until explicitly stopped.
  }

  private val autoStopRunnable = Runnable {
    stopAllAndFinish()
  }

  private val fallbackToneRunnable = object : Runnable {
    override fun run() {
      if (!tonePlaying) return
      try {
        toneGenerator?.startTone(ToneGenerator.TONE_CDMA_ALERT_CALL_GUARD, 600)
      } catch (_: Throwable) {
        // Ignore if audio server is temporarily unavailable.
      }
      mainHandler.postDelayed(this, FALLBACK_TONE_INTERVAL_MS)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    activeInstance = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    ensureChannel(this)

    val id = intent?.getStringExtra(AlarmConstants.EXTRA_ALARM_ID)?.takeIf { it.isNotBlank() }
    val title = intent?.getStringExtra(AlarmConstants.EXTRA_ALARM_TITLE)?.takeIf { it.isNotBlank() } ?: "Alarm"
    val at = intent?.getLongExtra(AlarmConstants.EXTRA_ALARM_AT, 0L) ?: 0L

    if (id != null) {
      ringingAlarms[id] = RingingAlarm(id = id, title = title, at = at)
    } else if (ringingAlarms.isEmpty()) {
      ringingAlarms["unknown"] = RingingAlarm(id = "unknown", title = title, at = at)
    }

    val notification = buildNotification(this, ringingAlarms.values.toList())
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (_: Throwable) {
      stopAllAndFinish()
      return START_NOT_STICKY
    }

    acquireWakeLock()
    if (mediaPlayer == null && !tonePlaying) {
      requestAlarmAudioFocus()
      startAlarmAudio()
      startAlarmVibration()
    }
    scheduleAutoStop()

    return START_NOT_STICKY
  }

  override fun onDestroy() {
    if (activeInstance === this) {
      activeInstance = null
    }
    ringingAlarms.clear()
    stopPlaybackAndCleanup()
    super.onDestroy()
  }

  internal fun stopAlarm(alarmId: String?) {
    if (alarmId == null) {
      stopAllAndFinish()
      return
    }
    ringingAlarms.remove(alarmId)
    if (ringingAlarms.isEmpty()) {
      stopAllAndFinish()
    } else {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      manager?.notify(NOTIFICATION_ID, buildNotification(this, ringingAlarms.values.toList()))
    }
  }

  private fun stopAllAndFinish() {
    ringingAlarms.clear()
    stopPlaybackAndCleanup()
    stopForegroundCompat()
    stopSelf()
  }

  private fun scheduleAutoStop() {
    mainHandler.removeCallbacks(autoStopRunnable)
    mainHandler.postDelayed(autoStopRunnable, MAX_RING_DURATION_MS)
  }

  private fun acquireWakeLock() {
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
      val lock = wakeLock ?: pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
        setReferenceCounted(false)
        wakeLock = this
      }
      lock.acquire(MAX_RING_DURATION_MS + 5_000L)
    } catch (_: Throwable) {
      // Best effort if wake lock cannot be acquired.
    }
  }

  private fun releaseWakeLock() {
    try {
      val lock = wakeLock
      wakeLock = null
      if (lock != null && lock.isHeld) {
        lock.release()
      }
    } catch (_: Throwable) {
      // Already released.
    }
  }

  private fun requestAlarmAudioFocus() {
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
          .setAudioAttributes(alarmAudioAttributes)
          .setOnAudioFocusChangeListener(focusChangeListener)
          .build()
        audioFocusRequest = request
        hasAudioFocus = audioManager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      } else {
        @Suppress("DEPRECATION")
        val result = audioManager.requestAudioFocus(
          focusChangeListener,
          AudioManager.STREAM_ALARM,
          AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE
        )
        hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
      }
    } catch (_: Throwable) {
      hasAudioFocus = false
    }
  }

  private fun abandonAlarmAudioFocus() {
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        audioFocusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        audioFocusRequest = null
      } else if (hasAudioFocus) {
        @Suppress("DEPRECATION")
        audioManager.abandonAudioFocus(focusChangeListener)
      }
    } catch (_: Throwable) {
      // Ignore focus release errors.
    } finally {
      hasAudioFocus = false
    }
  }

  private fun candidateAlarmUris(): List<Uri> = listOfNotNull(
    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
  ).distinct()

  private fun startAlarmAudio() {
    for (uri in candidateAlarmUris()) {
      val player = MediaPlayer()
      try {
        player.setAudioAttributes(alarmAudioAttributes)
        player.setDataSource(this, uri)
        player.isLooping = true
        player.setOnErrorListener { mp, _, _ ->
          if (mediaPlayer === mp) {
            mediaPlayer = null
          }
          try {
            mp.release()
          } catch (_: Throwable) {
          }
          if (ringingAlarms.isNotEmpty() && !tonePlaying) {
            startFallbackTone()
          }
          true
        }
        player.prepare()
        player.start()
        mediaPlayer = player
        return
      } catch (_: Throwable) {
        try {
          player.release()
        } catch (_: Throwable) {
        }
      }
    }
    startFallbackTone()
  }

  private fun startFallbackTone() {
    try {
      toneGenerator = ToneGenerator(AudioManager.STREAM_ALARM, ToneGenerator.MAX_VOLUME)
      tonePlaying = true
      mainHandler.post(fallbackToneRunnable)
    } catch (_: Throwable) {
      tonePlaying = false
      toneGenerator = null
    }
  }

  private fun stopAlarmAudio() {
    tonePlaying = false
    mainHandler.removeCallbacks(fallbackToneRunnable)
    try {
      toneGenerator?.stopTone()
      toneGenerator?.release()
    } catch (_: Throwable) {
    } finally {
      toneGenerator = null
    }

    val player = mediaPlayer
    mediaPlayer = null
    if (player != null) {
      try {
        if (player.isPlaying) {
          player.stop()
        }
      } catch (_: Throwable) {
      }
      try {
        player.release()
      } catch (_: Throwable) {
      }
    }
  }

  private fun getVibrator(): Vibrator? = try {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
    } else {
      @Suppress("DEPRECATION")
      getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
    }
  } catch (_: Throwable) {
    null
  }

  private fun startAlarmVibration() {
    val vibrator = getVibrator() ?: return
    try {
      if (!vibrator.hasVibrator()) return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val effect = VibrationEffect.createWaveform(VIBRATION_PATTERN, 0)
        val attrs = VibrationAttributes.Builder()
          .setUsage(VibrationAttributes.USAGE_ALARM)
          .build()
        vibrator.vibrate(effect, attrs)
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val effect = VibrationEffect.createWaveform(VIBRATION_PATTERN, 0)
        @Suppress("DEPRECATION")
        vibrator.vibrate(effect, alarmAudioAttributes)
      } else {
        @Suppress("DEPRECATION")
        vibrator.vibrate(VIBRATION_PATTERN, 0, alarmAudioAttributes)
      }
    } catch (_: Throwable) {
      // Ignore vibration failures on devices without haptics.
    }
  }

  private fun stopAlarmVibration() {
    try {
      getVibrator()?.cancel()
    } catch (_: Throwable) {
      // Ignore cancellation errors.
    }
  }

  private fun stopPlaybackAndCleanup() {
    mainHandler.removeCallbacks(autoStopRunnable)
    stopAlarmAudio()
    stopAlarmVibration()
    abandonAlarmAudioFocus()
    releaseWakeLock()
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
    internal const val CHANNEL_ID = "botkins_alarms_ringing"
    private const val NOTIFICATION_ID = 4201
    private const val ACTION_START_RINGING = "app.botkins.alarms.SERVICE_START_RINGING"
    private const val WAKE_LOCK_TAG = "app.botkins.alarms:ringing"
    private const val MAX_RING_DURATION_MS = 10L * 60L * 1000L
    private const val FALLBACK_TONE_INTERVAL_MS = 1_200L
    private val VIBRATION_PATTERN = longArrayOf(0L, 600L, 400L)

    @Volatile
    private var activeInstance: BotkinsAlarmService? = null

    private val companionMainHandler = Handler(Looper.getMainLooper())

    internal fun ensureChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
      if (manager.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Alarms",
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Audible alarms scheduled by Botkins."
        // BotkinsAlarmService plays looping USAGE_ALARM audio and vibration directly.
        setSound(null, null)
        enableVibration(false)
        setBypassDnd(true)
        lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      }
      manager.createNotificationChannel(channel)
    }

    internal fun startRinging(context: Context, alarm: AlarmRecord) {
      val intent = Intent(context, BotkinsAlarmService::class.java).apply {
        action = ACTION_START_RINGING
        putExtra(AlarmConstants.EXTRA_ALARM_ID, alarm.id)
        putExtra(AlarmConstants.EXTRA_ALARM_TITLE, alarm.title)
        putExtra(AlarmConstants.EXTRA_ALARM_AT, alarm.at)
      }
      try {
        ContextCompat.startForegroundService(context, intent)
      } catch (_: Throwable) {
        // Best effort if OS blocks service start.
      }
    }

    internal fun stopRinging(
      context: Context,
      alarmId: String? = null,
      dismissNotificationIfIdle: Boolean = false
    ) {
      val runStop = {
        val service = activeInstance
        if (service != null) {
          service.stopAlarm(alarmId)
        } else if (dismissNotificationIfIdle || alarmId == null) {
          try {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            manager?.cancel(NOTIFICATION_ID)
            context.stopService(Intent(context, BotkinsAlarmService::class.java))
          } catch (_: Throwable) {
            // Already stopped.
          }
        }
      }
      if (Looper.myLooper() == Looper.getMainLooper()) {
        runStop()
      } else {
        companionMainHandler.post(runStop)
      }
    }

    private fun buildNotification(context: Context, alarms: List<RingingAlarm>): Notification {
      val latest = alarms.lastOrNull()
      val title = when {
        latest == null -> "Alarm"
        alarms.size == 1 -> latest.title
        else -> "${latest.title} (+${alarms.size - 1} more)"
      }
      val contentText = if (alarms.size > 1) {
        "${alarms.size} alarms ringing"
      } else {
        "Alarm ringing"
      }

      val stopIntent = Intent(context, BotkinsAlarmReceiver::class.java).apply {
        action = AlarmConstants.ACTION_STOP_ALARM
        if (alarms.size == 1 && latest != null) {
          putExtra(AlarmConstants.EXTRA_ALARM_ID, latest.id)
        }
      }
      val stopPendingIntent = PendingIntent.getBroadcast(
        context,
        NOTIFICATION_ID,
        stopIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )

      val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val contentPendingIntent = launchIntent?.let {
        PendingIntent.getActivity(
          context,
          NOTIFICATION_ID,
          it,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
      }

      val builder = NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
        .setContentTitle(title)
        .setContentText(contentText)
        .setCategory(NotificationCompat.CATEGORY_ALARM)
        .setPriority(NotificationCompat.PRIORITY_MAX)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setOngoing(true)
        .setAutoCancel(false)
        .setSilent(true)
        .setDeleteIntent(stopPendingIntent)
        .addAction(NotificationCompat.Action.Builder(0, "Stop", stopPendingIntent).build())

      if (contentPendingIntent != null) {
        builder.setContentIntent(contentPendingIntent)
      }
      return builder.build()
    }
  }
}
