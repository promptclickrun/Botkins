package app.botkins.alarms

import android.content.Context
import android.content.SharedPreferences
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet

internal object BotkinsAlarmsNotifier {
  private val listeners = CopyOnWriteArraySet<(List<AlarmRecord>) -> Unit>()

  fun addListener(listener: (List<AlarmRecord>) -> Unit) {
    listeners.add(listener)
  }

  fun removeListener(listener: (List<AlarmRecord>) -> Unit) {
    listeners.remove(listener)
  }

  fun notifyChanged(alarms: List<AlarmRecord>) {
    for (listener in listeners) {
      try {
        listener(alarms)
      } catch (_: Throwable) {
        // Ignore observer errors so alarm state transitions still complete.
      }
    }
  }
}

/**
 * Thread-safe SharedPreferences store for active alarms and Android exact-alarm permission state.
 */
internal object AlarmStore {
  private const val PREFS_NAME = "app.botkins.alarms.store"
  private const val KEY_ALARMS = "alarms_v1"
  private const val KEY_EXACT_ALARM_REQUESTED = "exact_alarm_requested"
  private const val KEY_EXACT_ALARM_GRANTED_BEFORE = "exact_alarm_granted_before"
  private const val KEY_NOTIF_REQUESTED = "notif_requested"
  private const val KEY_LAST_BOOT_COUNT = "last_boot_count"

  internal val lock = Any()
  private val scheduledThisProcess = HashSet<String>()

  private fun prefs(context: Context): SharedPreferences =
    context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  fun currentBootCount(context: Context): Int = try {
    Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)
  } catch (_: Throwable) {
    -1
  }

  fun getLastBootCount(context: Context): Int = synchronized(lock) {
    prefs(context).getInt(KEY_LAST_BOOT_COUNT, -1)
  }

  fun setLastBootCount(context: Context, bootCount: Int) {
    if (bootCount < 0) return
    synchronized(lock) {
      prefs(context).edit().putInt(KEY_LAST_BOOT_COUNT, bootCount).commit()
    }
  }

  fun wasExactAlarmRequested(context: Context): Boolean = synchronized(lock) {
    prefs(context).getBoolean(KEY_EXACT_ALARM_REQUESTED, false)
  }

  fun markExactAlarmRequested(context: Context) = synchronized(lock) {
    prefs(context).edit().putBoolean(KEY_EXACT_ALARM_REQUESTED, true).commit()
  }

  fun wasExactAlarmGrantedBefore(context: Context): Boolean = synchronized(lock) {
    prefs(context).getBoolean(KEY_EXACT_ALARM_GRANTED_BEFORE, false)
  }

  fun markExactAlarmGranted(context: Context) = synchronized(lock) {
    val p = prefs(context)
    if (!p.getBoolean(KEY_EXACT_ALARM_GRANTED_BEFORE, false)) {
      p.edit().putBoolean(KEY_EXACT_ALARM_GRANTED_BEFORE, true).commit()
    }
  }

  fun wasNotificationRequested(context: Context): Boolean = synchronized(lock) {
    prefs(context).getBoolean(KEY_NOTIF_REQUESTED, false)
  }

  fun markNotificationRequested(context: Context) = synchronized(lock) {
    prefs(context).edit().putBoolean(KEY_NOTIF_REQUESTED, true).commit()
  }

  fun markScheduledInProcess(id: String) = synchronized(lock) {
    scheduledThisProcess.add(id)
  }

  fun unmarkScheduledInProcess(id: String) = synchronized(lock) {
    scheduledThisProcess.remove(id)
  }

  fun isScheduledInProcess(id: String): Boolean = synchronized(lock) {
    scheduledThisProcess.contains(id)
  }

  fun clearScheduledInProcess() = synchronized(lock) {
    scheduledThisProcess.clear()
  }

  fun readAllLocked(context: Context): List<AlarmRecord> {
    val raw = prefs(context).getString(KEY_ALARMS, null) ?: return emptyList()
    val out = ArrayList<AlarmRecord>()
    try {
      val array = JSONArray(raw)
      for (i in 0 until array.length()) {
        val obj = array.optJSONObject(i) ?: continue
        val id = obj.optString("id", "")
        val title = obj.optString("title", "")
        val at = obj.optLong("at", -1L)
        if (id.isNotEmpty() && title.isNotEmpty() && at > 0L) {
          out.add(AlarmRecord(id = id, title = title, at = at))
        }
      }
    } catch (_: Throwable) {
      return emptyList()
    }
    return sortAlarms(out)
  }

  fun writeAllLocked(context: Context, alarms: List<AlarmRecord>) {
    val sorted = sortAlarms(alarms)
    val array = JSONArray()
    for (alarm in sorted) {
      array.put(
        JSONObject().apply {
          put("id", alarm.id)
          put("title", alarm.title)
          put("at", alarm.at)
        }
      )
    }
    prefs(context).edit().putString(KEY_ALARMS, array.toString()).commit()
  }

  fun sortAlarms(alarms: List<AlarmRecord>): List<AlarmRecord> =
    alarms.sortedWith(compareBy<AlarmRecord>({ it.at }, { it.id }))
}
