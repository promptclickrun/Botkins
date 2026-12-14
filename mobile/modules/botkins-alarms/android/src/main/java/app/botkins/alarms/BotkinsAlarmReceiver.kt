package app.botkins.alarms

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Handles scheduled alarm triggers (`ACTION_FIRE_ALARM`) and notification stop actions
 * (`ACTION_STOP_ALARM`) even when the app is not open.
 */
class BotkinsAlarmReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val appContext = context.applicationContext
    when (intent?.action) {
      AlarmConstants.ACTION_FIRE_ALARM -> {
        val rawId = intent.getStringExtra(AlarmConstants.EXTRA_ALARM_ID) ?: return
        val id = try {
          AlarmConstants.validateUuid(rawId)
        } catch (_: Throwable) {
          return
        }
        val fired = AlarmScheduler.onAlarmFired(appContext, id) ?: return
        BotkinsAlarmService.startRinging(appContext, fired)
      }

      AlarmConstants.ACTION_STOP_ALARM -> {
        val id = intent.getStringExtra(AlarmConstants.EXTRA_ALARM_ID)?.takeIf { it.isNotBlank() }
        BotkinsAlarmService.stopRinging(appContext, id, dismissNotificationIfIdle = true)
      }
    }
  }
}
