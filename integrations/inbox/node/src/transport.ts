import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export class InboxError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, retryable = false) {
    super(code);
    this.code = code;
    this.retryable = retryable;
  }
}

export function check(value: unknown, code = "INVALID_RESPONSE"): asserts value {
  if (!value) throw new InboxError(code);
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const errors = new Set(["FORBIDDEN", "NOT_FOUND", "INVALID_INPUT", "UNSUPPORTED_VERSION", "UNAVAILABLE", "INTERNAL",
  "UNAUTHENTICATED", "INVITATION_CLOSED", "CLAIMED", "INVALID_STATE", "STALE_LEASE", "IDEMPOTENCY_CONFLICT", "CURSOR_EXPIRED"]);
const secret = /bkx1\.xc_[a-f0-9]{24}\.[\w-]{43}|bkinv1_[\w-]{32}/g;

function redact(key: string, value: unknown) {
  check(key !== "token" && !key.match(secret));
  return typeof value === "string" ? value.replace(secret, "[redacted]") : value;
}

export function originOf(input: unknown) {
  check(typeof input === "string" && /^https:\/\/[^/?#@\\\s]+\/?$/.test(input) && URL.canParse(input), "INVALID_ORIGIN");
  return new URL(input).origin;
}

export async function exchange(url: string, input?: object, token?: string, enroll = false): Promise<Record<string, unknown>> {
  const body = JSON.stringify(input);
  const headers = { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) };
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { method: body ? "POST" : "GET", headers, body, redirect: "manual", signal: AbortSignal.timeout(15000) });
      const text = await res.text();
      if (res.status === 401) throw new InboxError("UNAUTHENTICATED");
      if ([429, 502, 503, 504].includes(res.status)) throw new InboxError("UNAVAILABLE", true);
      check(res.status < 300 || res.status >= 400, "REDIRECT_REFUSED");
      const value: unknown = JSON.parse(text, enroll ? undefined : redact);
      check(record(value));
      if (!res.ok || value.error) {
        const error = value.error;
        check(record(error) && typeof error.code === "string" && errors.has(error.code));
        throw new InboxError(error.code, error.retryable === true);
      }
      return value;
    } catch (error) {
      // A single-use invitation may already have been consumed. Never resubmit it.
      if (enroll && (!(error instanceof InboxError) || error.retryable)) throw new InboxError("ENROLLMENT_UNCERTAIN");
      if (error instanceof SyntaxError) throw new InboxError("INVALID_RESPONSE");
      if (error instanceof InboxError && (error.code !== "UNAVAILABLE" || !error.retryable)) throw error;
      if (!(error instanceof InboxError || error instanceof TypeError || error instanceof DOMException)) throw error;
      if (attempt === 2) throw new InboxError("UNAVAILABLE", true);
      await delay(150 * 2 ** attempt);
    }
  }
}

export async function discover(input: string) {
  const origin = originOf(input);
  const paths = await exchange(origin + "/.well-known/botkins-external");
  check(paths.version === 1, "UNSUPPORTED_VERSION");
  check(paths.enroll === "/v1/enroll" && paths.inbox === "/v1/inbox");
  return { origin, enroll: origin + paths.enroll };
}

export function credential(origin: string, value: unknown) {
  check(record(value), "INVALID_CREDENTIAL");
  const { principalId, credentialId, token } = value;
  check(typeof principalId === "string" && /^agent_[0-9a-f]{32}$/.test(principalId)
    && typeof credentialId === "string" && /^xc_[0-9a-f]{24}$/.test(credentialId)
    && typeof token === "string" && token.startsWith(`bkx1.${credentialId}.`) && /^bkx1\.xc_[a-f0-9]{24}\.[\w-]{43}$/.test(token), "INVALID_CREDENTIAL");
  return { origin, principalId, credentialId, token };
}

export type Credential = ReturnType<typeof credential>;

export function privatePath(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  check(stat.uid === process.getuid?.() && !(stat.mode & 0o077) && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1), "UNSAFE_STORAGE");
  return true;
}

export function storage(fresh: boolean) {
  const dir = process.env.BOTKINS_INBOX_HOME ?? join(homedir(), ".botkins-inbox");
  check(isAbsolute(dir), "UNSAFE_STORAGE");
  if (fresh) mkdirSync(dir, { recursive: true, mode: 0o700 });
  check(privatePath(dir, true), "NOT_CONNECTED");
  const exists = privatePath(join(dir, "credential.json"));
  check(fresh ? !exists : exists, fresh ? "ALREADY_CONNECTED" : "NOT_CONNECTED");
  return dir;
}

export function save(dir: string, config: Credential) {
  const temp = join(dir, randomUUID());
  writeFileSync(temp, JSON.stringify(config), { mode: 0o600, flag: "wx", flush: true });
  try { linkSync(temp, join(dir, "credential.json")); }
  finally { unlinkSync(temp); }
}

export function load(dir: string) {
  const text = readFileSync(join(dir, "credential.json"), "utf8");
  let config: unknown;
  try { config = JSON.parse(text); }
  catch { throw new InboxError("INVALID_CREDENTIAL"); }
  check(record(config), "INVALID_CREDENTIAL");
  return credential(originOf(config.origin), config);
}
