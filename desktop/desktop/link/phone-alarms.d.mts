export const ALARM_CAPABILITY: "phone-alarms-v1";
export const ALARM_TITLE_MAX: number;
export function alarmId(deviceId: string, title: string, at: number, sha256: (text: string) => Uint8Array): string;
export function alarmTime(value: unknown): number;
export function isAlarmId(id: unknown): id is string;
export function isPhoneAlarm(value: unknown): value is { id: string; title: string; at: number };
