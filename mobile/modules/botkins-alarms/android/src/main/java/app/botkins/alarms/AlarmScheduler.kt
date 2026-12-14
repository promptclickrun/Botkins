package app.botkins.alarms

import android.Manifest
import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import expo.modules.interfaces.permissions.Permissions
import expo.modules.interfaces.permissions.PermissionsResponse
import expo.modules.interfaces.permissions.PermissionsStatus

/**
 * Coordinates Android `AlarmManager.setAlarmClock` scheduling, permission checks, reboot
 * rescheduling, and active-list reconciliation against OS state.
 */
internal object AlarmScheduler {

  fun isSupported(context: Context): Boolean {
    if (context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager == null) {
      return false
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !isScheduleExactAlarmDeclared(context)) {
      return false
    }
    return true
  }

  fun isScheduleExactAlarmDeclared(context: Context): Boolean = try {
    val requested = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.packageManager.getPackageInfo(
        context.packageName,
        PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong())
      ).requestedPermissions
    } else {
      @Suppress("DEPRECATION")
      context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS).requestedPermissions
    }
    requested?.contains(Manifest.permission.SCHEDULE_EXACT_ALARM) == true
  } catch (_: Throwable) {
    false
  }

  fun canScheduleExactAlarms(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return false
    return alarmManager.canScheduleExactAlarms()
  }

  fun needsNotificationRuntimePermission(context: Context): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      context.applicationContext.applicationInfo.targetSdkVersion >= Build.VERSION_CODES.TIRAMISU

  fun hasNotificationRuntimePermission(context: Context): Boolean {
    if (!needsNotificationRuntimePermission(context)) return true
    return ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun areNotificationsAndChannelEnabled(context: Context): Boolean {
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      return false
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      val channel = manager?.getNotificationChannel(BotkinsAlarmService.CHANNEL_ID)
      if (channel != null && channel.importance == NotificationManager.IMPORTANCE_NONE) {
        return false
      }
    }
    return true
  }

  fun evaluateExactAlarmStatus(context: Context): String {
    if (canScheduleExactAlarms(context)) {
      AlarmStore.markExactAlarmGranted(context)
      return AlarmConstants.AUTH_GRANTED
    }
    // On API 31-32 SCHEDULE_EXACT_ALARM is pre-granted at install, so false means user revoked it.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return AlarmConstants.AUTH_DENIED
    }
    return if (
      AlarmStore.wasExactAlarmRequested(context) ||
      AlarmStore.wasExactAlarmGrantedBefore(context)
    ) {
      AlarmConstants.AUTH_DENIED
    } else {
      AlarmConstants.AUTH_UNDETERMINED
    }
  }

  fun evaluateNotificationStatus(
    context: Context,
    permissions: Permissions?,
    callback: (String) -> Unit
  ) {
    if (!needsNotificationRuntimePermission(context)) {
      val status = if (areNotificationsAndChannelEnabled(context)) {
        AlarmConstants.AUTH_GRANTED
      } else {
        AlarmConstants.AUTH_DENIED
      }
      callback(status)
      return
    }

    if (hasNotificationRuntimePermission(context)) {
      val status = if (areNotificationsAndChannelEnabled(context)) {
        AlarmConstants.AUTH_GRANTED
      } else {
        AlarmConstants.AUTH_DENIED
      }
      callback(status)
      return
    }

    if (permissions != null) {
      permissions.getPermissions(
        { map: Map<String, PermissionsResponse> ->
          val response = map[Manifest.permission.POST_NOTIFICATIONS]
          val status = when (response?.status) {
            PermissionsStatus.GRANTED -> {
              if (areNotificationsAndChannelEnabled(context)) AlarmConstants.AUTH_GRANTED
              else AlarmConstants.AUTH_DENIED
            }
            PermissionsStatus.DENIED -> AlarmConstants.AUTH_DENIED
            else -> {
              if (AlarmStore.wasNotificationRequested(context)) AlarmConstants.AUTH_DENIED
              else AlarmConstants.AUTH_UNDETERMINED
            }
          }
          callback(status)
        },
        Manifest.permission.POST_NOTIFICATIONS
      )
    } else {
      val status = if (AlarmStore.wasNotificationRequested(context)) {
        AlarmConstants.AUTH_DENIED
      } else {
        AlarmConstants.AUTH_UNDETERMINED
      }
      callback(status)
    }
  }

  fun evaluateAuthorization(
    context: Context,
    permissions: Permissions?,
    callback: (String) -> Unit
  ) {
    if (!isSupported(context)) {
      callback(AlarmConstants.AUTH_UNSUPPORTED)
      return
    }
    val exactStatus = evaluateExactAlarmStatus(context)
    evaluateNotificationStatus(context, permissions) { notifStatus ->
      val combined = when {
        exactStatus == AlarmConstants.AUTH_DENIED || notifStatus == AlarmConstants.AUTH_DENIED ->
          AlarmConstants.AUTH_DENIED
        exactStatus == AlarmConstants.AUTH_GRANTED && notifStatus == AlarmConstants.AUTH_GRANTED ->
          AlarmConstants.AUTH_GRANTED
        else -> AlarmConstants.AUTH_UNDETERMINED
      }
      callback(combined)
    }
  }

  fun isFullyAuthorizedSync(context: Context): Boolean {
    if (!isSupported(context)) return false
    if (!canScheduleExactAlarms(context)) return false
    if (!hasNotificationRuntimePermission(context)) return false
    return areNotificationsAndChannelEnabled(context)
  }

  fun list(context: Context): List<AlarmRecord> = reconcile(context).filter { it.at > System.currentTimeMillis() }

  fun schedule(context: Context, rawId: String, rawTitle: String, rawAt: Double): AlarmRecord {
    val id = AlarmConstants.validateUuid(rawId)
    val title = AlarmConstants.validateTitle(rawTitle)
    val at = AlarmConstants.validateEpochMs(rawAt)

    if (!isSupported(context)) {
      throw BotkinsAlarmsException(
        AlarmConstants.ERR_UNSUPPORTED,
        "Native alarms are not supported on this device."
      )
    }

    reconcile(context)

    if (!isFullyAuthorizedSync(context)) {
      throw BotkinsAlarmsException(
        AlarmConstants.ERR_PERMISSION,
        "Alarm and notification permissions must be granted before scheduling an alarm."
      )
    }

    val now = System.currentTimeMillis()
    if (at <= now) {
      throw BotkinsAlarmsException(
        AlarmConstants.ERR_PAST_TIME,
        "Alarm time must be in the future."
      )
    }

    var changedList: List<AlarmRecord>? = null
    val result = synchronized(AlarmStore.lock) {
      val current = AlarmStore.readAllLocked(context)
      val existing = current.firstOrNull { it.id == id }
      if (existing != null) {
        if (existing.title == title && existing.at == at) {
          return@synchronized existing
        }
        throw BotkinsAlarmsException(
          AlarmConstants.ERR_CONFLICT,
          "An active alarm with this id already exists with different details."
        )
      }

      val record = AlarmRecord(id = id, title = title, at = at)
      val updated = AlarmStore.sortAlarms(current + record)

      // Persist before arming AlarmManager so an immediate fire always finds the stored record.
      AlarmStore.writeAllLocked(context, updated)
      try {
        scheduleWithAlarmManager(context, record)
      } catch (e: SecurityException) {
        AlarmStore.writeAllLocked(context, current)
        throw BotkinsAlarmsException(
          AlarmConstants.ERR_PERMISSION,
          "Exact alarm permission is required to schedule alarms.",
          e
        )
      } catch (e: Throwable) {
        AlarmStore.writeAllLocked(context, current)
        throw BotkinsAlarmsException(
          AlarmConstants.ERR_SCHEDULE_FAILED,
          e.message ?: "Failed to schedule alarm.",
          e
        )
      }

      AlarmStore.markScheduledInProcess(id)
      val bootCount = AlarmStore.currentBootCount(context)
      if (bootCount >= 0) {
        AlarmStore.setLastBootCount(context, bootCount)
      }
      changedList = updated
      record
    }

    changedList?.let { BotkinsAlarmsNotifier.notifyChanged(it) }
    return result
  }

  fun cancel(context: Context, rawId: String) {
    val id = AlarmConstants.validateUuid(rawId)

    // Always cancel PendingIntent and stop any active ringing for this id, even if already pruned.
    cancelPendingIntent(context, id)
    BotkinsAlarmService.stopRinging(context, id)

    var changedList: List<AlarmRecord>? = null
    synchronized(AlarmStore.lock) {
      AlarmStore.unmarkScheduledInProcess(id)
      val current = AlarmStore.readAllLocked(context)
      val remaining = current.filterNot { it.id == id }
      if (remaining.size != current.size) {
        AlarmStore.writeAllLocked(context, remaining)
        changedList = remaining
      }
    }

    changedList?.let { BotkinsAlarmsNotifier.notifyChanged(it) }
    reconcile(context)
  }

  /**
   * Reconciles the persisted active list against OS permission state, device reboots, wall clock,
   * and live PendingIntents. Emits `onAlarmsChanged` whenever the active list changes.
   */
  fun reconcile(context: Context): List<AlarmRecord> {
    var notifyList: List<AlarmRecord>? = null
    val result = synchronized(AlarmStore.lock) {
      val current = AlarmStore.readAllLocked(context)
      val currentBoot = AlarmStore.currentBootCount(context)
      val lastBoot = AlarmStore.getLastBootCount(context)
      val exactAllowed = canScheduleExactAlarms(context)

      if (exactAllowed) {
        AlarmStore.markExactAlarmGranted(context)
      }

      if (!exactAllowed) {
        for (alarm in current) {
          cancelPendingIntent(context, alarm.id)
        }
        AlarmStore.clearScheduledInProcess()
        if (currentBoot >= 0) {
          AlarmStore.setLastBootCount(context, currentBoot)
        }
        if (current.isNotEmpty()) {
          AlarmStore.writeAllLocked(context, emptyList())
          notifyList = emptyList()
        }
        return@synchronized emptyList()
      }

      val rebootDetected = currentBoot >= 0 && lastBoot >= 0 && currentBoot != lastBoot
      if (rebootDetected) {
        val kept = rescheduleFutureLocked(context, current)
        AlarmStore.setLastBootCount(context, currentBoot)
        if (kept != current) {
          AlarmStore.writeAllLocked(context, kept)
          notifyList = kept
        }
        return@synchronized kept
      }

      if (lastBoot < 0 && currentBoot >= 0) {
        AlarmStore.setLastBootCount(context, currentBoot)
      }

      val now = System.currentTimeMillis()
      val kept = ArrayList<AlarmRecord>(current.size)
      for (alarm in current) {
        // Inbox refreshes at the due instant, possibly before Android dispatches the receiver.
        // Hide the row immediately, but only the receiver consumes a due alarm's stored payload.
        if (alarm.at <= now && now - alarm.at < 10 * 60_000L) {
          kept.add(alarm)
        } else if (alarm.at > now && hasExistingPendingIntent(context, alarm.id)) {
          kept.add(alarm)
        } else {
          cancelPendingIntent(context, alarm.id)
          AlarmStore.unmarkScheduledInProcess(alarm.id)
        }
      }

      if (kept != current) {
        AlarmStore.writeAllLocked(context, kept)
        notifyList = kept
      }
      kept
    }

    notifyList?.let { BotkinsAlarmsNotifier.notifyChanged(it) }
    return result
  }

  /**
   * Reschedules all future persisted alarms after device boot or package replacement.
   */
  fun rescheduleAllAfterBoot(context: Context) {
    var notifyList: List<AlarmRecord>? = null
    synchronized(AlarmStore.lock) {
      val current = AlarmStore.readAllLocked(context)
      val currentBoot = AlarmStore.currentBootCount(context)
      if (!canScheduleExactAlarms(context)) {
        for (alarm in current) {
          cancelPendingIntent(context, alarm.id)
        }
        AlarmStore.clearScheduledInProcess()
        if (currentBoot >= 0) {
          AlarmStore.setLastBootCount(context, currentBoot)
        }
        if (current.isNotEmpty()) {
          AlarmStore.writeAllLocked(context, emptyList())
          notifyList = emptyList()
        }
        return@synchronized
      }

      AlarmStore.markExactAlarmGranted(context)
      val kept = rescheduleFutureLocked(context, current)
      if (currentBoot >= 0) {
        AlarmStore.setLastBootCount(context, currentBoot)
      }
      if (kept != current) {
        AlarmStore.writeAllLocked(context, kept)
        notifyList = kept
      }
    }

    notifyList?.let { BotkinsAlarmsNotifier.notifyChanged(it) }
  }

  /**
   * Reconciles active alarms when Android broadcasts SCHEDULE_EXACT_ALARM permission state change.
   * Because Android cancels all exact alarms when permission is revoked, any persisted alarm from
   * before this process is no longer scheduled in AlarmManager and must be reconciled out.
   */
  fun handleExactAlarmPermissionStateChanged(context: Context) {
    var notifyList: List<AlarmRecord>? = null
    synchronized(AlarmStore.lock) {
      val current = AlarmStore.readAllLocked(context)
      if (!canScheduleExactAlarms(context)) {
        for (alarm in current) {
          cancelPendingIntent(context, alarm.id)
        }
        AlarmStore.clearScheduledInProcess()
        if (current.isNotEmpty()) {
          AlarmStore.writeAllLocked(context, emptyList())
          notifyList = emptyList()
        }
        return@synchronized
      }

      AlarmStore.markExactAlarmGranted(context)
      val now = System.currentTimeMillis()
      val kept = ArrayList<AlarmRecord>()
      for (alarm in current) {
        if (
          AlarmStore.isScheduledInProcess(alarm.id) &&
          alarm.at > now &&
          hasExistingPendingIntent(context, alarm.id)
        ) {
          kept.add(alarm)
        } else {
          cancelPendingIntent(context, alarm.id)
          AlarmStore.unmarkScheduledInProcess(alarm.id)
        }
      }

      if (kept != current) {
        AlarmStore.writeAllLocked(context, kept)
        notifyList = kept
      }
    }

    notifyList?.let { BotkinsAlarmsNotifier.notifyChanged(it) }
  }

  /**
   * Atomically removes a fired alarm from the active list and cancels its PendingIntent.
   * Returns the stored AlarmRecord if the alarm was still active, or null if already canceled.
   */
  fun onAlarmFired(context: Context, id: String): AlarmRecord? {
    var fired: AlarmRecord? = null
    var updatedList: List<AlarmRecord>? = null
    synchronized(AlarmStore.lock) {
      AlarmStore.unmarkScheduledInProcess(id)
      val current = AlarmStore.readAllLocked(context)
      val match = current.firstOrNull { it.id == id } ?: return@synchronized
      cancelPendingIntent(context, id)
      fired = match
      val remaining = current.filterNot { it.id == id }
      AlarmStore.writeAllLocked(context, remaining)
      updatedList = remaining
    }

    updatedList?.let { BotkinsAlarmsNotifier.notifyChanged(it) }
    return fired
  }

  private fun rescheduleFutureLocked(context: Context, current: List<AlarmRecord>): List<AlarmRecord> {
    val now = System.currentTimeMillis()
    val kept = ArrayList<AlarmRecord>(current.size)
    for (alarm in current) {
      if (alarm.at <= now) {
        cancelPendingIntent(context, alarm.id)
        AlarmStore.unmarkScheduledInProcess(alarm.id)
        continue
      }
      try {
        scheduleWithAlarmManager(context, alarm)
        AlarmStore.markScheduledInProcess(alarm.id)
        kept.add(alarm)
      } catch (_: Throwable) {
        cancelPendingIntent(context, alarm.id)
        AlarmStore.unmarkScheduledInProcess(alarm.id)
      }
    }
    return kept
  }

  private fun alarmDataUri(id: String): Uri =
    Uri.Builder()
      .scheme("botkins-alarm")
      .authority("alarm")
      .appendPath(id)
      .build()

  private fun buildFireIntent(context: Context, id: String, title: String? = null, at: Long? = null): Intent =
    Intent(context, BotkinsAlarmReceiver::class.java).apply {
      action = AlarmConstants.ACTION_FIRE_ALARM
      data = alarmDataUri(id)
      putExtra(AlarmConstants.EXTRA_ALARM_ID, id)
      if (title != null) putExtra(AlarmConstants.EXTRA_ALARM_TITLE, title)
      if (at != null) putExtra(AlarmConstants.EXTRA_ALARM_AT, at)
    }

  private fun buildShowIntent(context: Context): PendingIntent? {
    val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    } ?: return null
    return PendingIntent.getActivity(
      context,
      0,
      launchIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }

  private fun scheduleWithAlarmManager(context: Context, alarm: AlarmRecord) {
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
      ?: throw IllegalStateException("AlarmManager is unavailable.")
    val fireIntent = buildFireIntent(context, alarm.id, alarm.title, alarm.at)
    val operation = PendingIntent.getBroadcast(
      context,
      0,
      fireIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val clockInfo = AlarmManager.AlarmClockInfo(alarm.at, buildShowIntent(context))
    alarmManager.setAlarmClock(clockInfo, operation)
  }

  private fun hasExistingPendingIntent(context: Context, id: String): Boolean {
    val intent = buildFireIntent(context, id)
    return PendingIntent.getBroadcast(
      context,
      0,
      intent,
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
    ) != null
  }

  private fun cancelPendingIntent(context: Context, id: String) {
    val intent = buildFireIntent(context, id)
    val existing = PendingIntent.getBroadcast(
      context,
      0,
      intent,
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
    ) ?: return
    val alarmManager = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
    try {
      alarmManager?.cancel(existing)
    } catch (_: Throwable) {
      // Ignore if AlarmManager already cleared it.
    }
    try {
      existing.cancel()
    } catch (_: Throwable) {
      // Already canceled.
    }
  }
}
