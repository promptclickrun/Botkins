// Link retries reuse the arguments. Only a new gesture allocates a sequence number.
let session: string | undefined;
let sequence = 0;
const pending = new Map<string, string>();

export function reactionWrite(chatId: string, index: number, time: number | null, uuid: () => string) {
  session ??= uuid();
  const id = `${session}:${++sequence}`;
  const key = `${chatId}:${index}:${time}`;
  pending.set(key, id);
  return {
    id,
    finish() {
      if (pending.get(key) !== id) return false;
      pending.delete(key);
      return true;
    },
  };
}
