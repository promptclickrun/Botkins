// Shared by the phone and Link. Never interpret an alarm in the computer's local zone.
export const ALARM_CAPABILITY = "phone-alarms-v1";
export const ALARM_TITLE_MAX = 120;

// UUIDv8: the phone and Link independently identify retries, even with a new ask ID or UTC offset.
export function alarmId(deviceId, title, at, sha256) {
  const bytes = sha256(JSON.stringify(["botkins.alarm.v1", deviceId, title, at])).slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function alarmTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value)) return NaN;
  // Date.parse normalizes February 30 to March instead of rejecting it.
  const day = value.slice(0, 10);
  const date = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(value);
}

export function isAlarmId(id) {
  return typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
}

export function isPhoneAlarm(value) {
  return isAlarmId(value?.id) && typeof value.title === "string" && value.title.trim().length > 0 && value.title.length <= ALARM_TITLE_MAX && Number.isSafeInteger(value.at) && value.at > 0 && value.at <= 8.64e15;
}
