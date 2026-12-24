export function isRoutineChat(chat?: { schedules?: readonly { routine?: boolean }[] } | null): boolean;
type Marked = { schedules?: readonly { routine?: boolean }[]; unread?: boolean; unreadFor?: "interrupted" };
export function isUnread(chat?: Marked | null): boolean;
export function isQuietRoutineChat(chat?: Marked | null): boolean;
