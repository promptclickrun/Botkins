export const ISSUER = "https://accounts.shop.app";
export const SCOPE = "openid personal_agent";

export class Failure extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Shop exchange failed (${status})`);
    this.status = status;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readObject(body: AsyncIterable<Uint8Array>, limit: number) {
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.byteLength;
    if (length > limit) throw new Failure(413);
    parts.push(chunk);
  }
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(parts).toString("utf8")); }
  catch { throw new Failure(400); }
  if (!object(data)) throw new Failure(400);
  return data;
}

export function shopOAuth(clientId: string, clientSecret: string, request: typeof fetch) {
  async function post(path: "/oauth/token" | "/oauth/revoke", fields: Record<string, string>) {
    try {
      return await request(ISSUER + path, {
        method: "POST", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(10_000),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...fields, client_id: clientId, client_secret: clientSecret }),
      });
    } catch { throw new Failure(502); }
  }

  async function issue(fields: Record<string, string>, priorScope?: string) {
    const response = await post("/oauth/token", fields);
    if (!response.body) throw new Failure(502);
    let data;
    try { data = await readObject(response.body, 64 * 1024); }
    catch { throw new Failure(502); }
    if (response.status === 400 && data.error === "invalid_grant") throw new Failure(401);
    if (response.status !== 200 || "error" in data) throw new Failure(502);
    // A refresh response may omit an unchanged scope or refresh token (RFC 6749, sections 5 and 6).
    const { access_token, refresh_token = fields.refresh_token, expires_in, token_type, scope: rawScope = priorScope } = data;
    // Shop returns qualified user scope names for registered Agent Identities.
    const scope = typeof rawScope === 'string' ? rawScope.split(' ').map(s =>
      s === 'shop_app:user:openid' ? 'openid' : s === 'shop_app:user:personal_agent' ? 'personal_agent' : s).join(' ') : undefined;
    if (typeof access_token !== "string" || access_token.length > 8192 || !/^[\w.~+/-]+=*$/.test(access_token) ||
        typeof token_type !== "string" || !/^bearer$/i.test(token_type) ||
        typeof expires_in !== "number" || !Number.isSafeInteger(expires_in) || expires_in <= 0 ||
        typeof scope !== "string" || ![SCOPE, "personal_agent openid", "personal_agent"].includes(scope) ||
        typeof refresh_token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(refresh_token)) {
      if (typeof refresh_token==='string' && refresh_token && !fields.refresh_token) await revoke(refresh_token);
      throw new Failure(502);
    }
    return { access_token, refresh_token, expires_in, scope };
  }

  async function revoke(token: string) {
    const response = await post("/oauth/revoke", { token, token_type_hint: "refresh_token" });
    await response.body?.cancel();
    if (response.status !== 200 && response.status !== 204) throw new Failure(502);
  }

  return { issue, revoke };
}
