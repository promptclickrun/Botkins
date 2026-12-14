package app.botkins.alarms

import expo.modules.kotlin.exception.CodedException
import java.util.Locale
import kotlin.math.roundToLong

data class AlarmRecord(
  val id: String,
  val title: String,
  val at: Long
) {
  fun toJsMap(): Map<String, Any> = mapOf(
    "id" to id,
    "title" to title,
    "at" to at.toDouble()
  )
}

class BotkinsAlarmsException(
  code: String,
  message: String,
  cause: Throwable? = null
) : CodedException(code, message, cause)

internal object AlarmConstants {
  const val ACTION_FIRE_ALARM = "app.botkins.alarms.ACTION_FIRE_ALARM"
  const val ACTION_STOP_ALARM = "app.botkins.alarms.ACTION_STOP_ALARM"

  const val EXTRA_ALARM_ID = "alarm_id"
  const val EXTRA_ALARM_TITLE = "alarm_title"
  const val EXTRA_ALARM_AT = "alarm_at"

  const val AUTH_GRANTED = "granted"
  const val AUTH_DENIED = "denied"
  const val AUTH_UNDETERMINED = "undetermined"
  const val AUTH_UNSUPPORTED = "unsupported"

  const val ERR_INVALID_ID = "E_ALARM_INVALID_ID"
  const val ERR_INVALID_TITLE = "E_ALARM_INVALID_TITLE"
  const val ERR_INVALID_TIME = "E_ALARM_INVALID_TIME"
  const val ERR_PAST_TIME = "E_ALARM_PAST_TIMESTAMP"
  const val ERR_CONFLICT = "E_ALARM_CONFLICT"
  const val ERR_PERMISSION = "E_ALARM_UNAUTHORIZED"
  const val ERR_UNSUPPORTED = "E_ALARM_UNSUPPORTED"
  const val ERR_SCHEDULE_FAILED = "E_ALARM_SCHEDULE_FAILED"

  // Max IEEE-754 exact integer (2^53 - 1) so epoch ms round-trips without precision loss.
  private const val MAX_SAFE_EPOCH_MS = 9_007_199_254_740_991.0
  private val UUID_REGEX = Regex(
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
  )

  fun validateUuid(raw: String): String {
    if (!UUID_REGEX.matches(raw)) {
      throw BotkinsAlarmsException(ERR_INVALID_ID, "Alarm id must be a valid UUID.")
    }
    return raw.lowercase(Locale.US)
  }

  fun validateTitle(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) {
      throw BotkinsAlarmsException(ERR_INVALID_TITLE, "Alarm title cannot be empty.")
    }
    return trimmed
  }

  fun validateEpochMs(raw: Double): Long {
    if (!raw.isFinite() || raw <= 0.0 || raw > MAX_SAFE_EPOCH_MS) {
      throw BotkinsAlarmsException(ERR_INVALID_TIME, "Alarm time must be a valid epoch timestamp in milliseconds.")
    }
    return raw.roundToLong()
  }
}
