package app.botkins.alarms

import android.app.AlarmManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build

/**
 * Reschedules active alarms after reboot or app upgrade, and reconciles local alarm state when
 * exact-alarm special access changes.
 */
class BotkinsAlarmRescheduleReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val action = intent?.action ?: return
    val appContext = context.applicationContext
    when {
      action == Intent.ACTION_BOOT_COMPLETED ||
        action == Intent.ACTION_MY_PACKAGE_REPLACED -> {
        AlarmScheduler.rescheduleAllAfterBoot(appContext)
      }

      Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        action == AlarmManager.ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED -> {
        AlarmScheduler.handleExactAlarmPermissionStateChanged(appContext)
      }
    }
  }
}
