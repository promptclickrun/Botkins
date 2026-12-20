import { requireOptionalNativeModule } from "expo-modules-core";

export type ReminderAuthorization = "authorized" | "notDetermined" | "denied" | "restricted" | "unavailable";
export type ReminderList = { id: string; title: string; writable: boolean; isDefault: boolean };
export type Reminder = {
  id: string;
  title: string;
  listId: string;
  listTitle: string;
  writable: boolean;
  notes?: string;
  due?: string;
  dueFloating?: boolean;
  priority: number;
  completed: boolean;
  completedAt?: string;
  hasAlerts: boolean;
  alertMinutes?: number;
  recurring: boolean;
};

export type Due = {
  year: number; month: number; day: number;
  hour?: number; minute?: number; second?: number; nanosecond?: number; offsetMinutes?: number;
};
export type ReminderFields = {
  title?: string; listId?: string; notes?: string; due?: Due;
  alertMinutes?: number; priority?: number; completed?: boolean; clearDue?: boolean; clearAlert?: boolean;
};
export type ReminderQuery = {
  listId?: string; query?: string; status: "open" | "completed" | "all"; from?: number; to?: number; limit: number;
};

export type NativeResult<T> = { value: T; error?: never } | { value?: never; error: string };
export type RemindersNative = {
  authorization(): ReminderAuthorization;
  requestAuthorization(): Promise<ReminderAuthorization>;
  lists(): NativeResult<ReminderList[]>;
  reminders(filter: ReminderQuery): Promise<NativeResult<{ reminders: Reminder[]; more: number }>>;
  get(id: string): NativeResult<Reminder>;
  create(fields: ReminderFields): NativeResult<Reminder>;
  update(id: string, fields: ReminderFields): NativeResult<Reminder>;
  remove(id: string, title: string, listId: string, listTitle: string): NativeResult<true>;
};

export const BotkinsReminders = requireOptionalNativeModule<RemindersNative>("BotkinsReminders");
