// Throwaway: files instead of the keychain, which an unsigned simulator app can't use.
import { File, Paths } from "expo-file-system";
const at = (key: string) => new File(Paths.document, "keep-" + key.replace(/[^\w.-]/g, "_"));
export async function readKept(key: string): Promise<string | null> { const file = at(key); return file.exists ? file.text() : null; }
export const keep = async (key: string, value: string): Promise<void> => { const file = at(key); if (!file.exists) file.create(); file.write(value); };
export const forget = async (key: string): Promise<void> => { const file = at(key); if (file.exists) file.delete(); };
