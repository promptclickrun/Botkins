// A guest's side of the sealed conversation (link-host/guests.mjs says what is on the wire). It speaks to the relay as
// a phone does, with `profile` requests, so what the relay carries is the same: numbered boxes it cannot open.
import { agree, b64u, box, concat, fromUtf8, hkdf, newKeyPair, open, seal, seqNonce, unb64u, unbox, utf8 } from "../../src/link/crypto";

export const INFO = { open: "botkins/guest/open/v1", answer: "botkins/guest/answer/v1", toHost: "botkins/guest/c2s/v1", toGuest: "botkins/guest/s2c/v1" };
const PROFILE = 6;
const ANSWER_MS = 40_000;

export type Address = { link: string; secret: string; key: string; room: string };
/** What the part after "#" says, or null when it was cut short on the way. */
export function parseAddress(hash: string): Address | null {
  const parts = hash.replace(/^#/, "").split(".");
  const [link, secret, key, room] = parts;
  const fits = (value: string | undefined, length: number) => !!value && value.length === length && /^[\w-]+$/.test(value);
  return parts.length === 4 && fits(link, 16) && fits(secret, 43) && fits(key, 43) && fits(room, 43) ? { link: link!, secret: secret!, key: key!, room: room! } : null;
}

/** The computer said no: `code` is one of desktop/guests.mjs GuestRefusal. */
export class Refusal extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? "");
  }
}
/** The computer, or the relay, can't be reached now. */
export class Offline extends Error {
  constructor(public host: boolean) {
    super("offline");
  }
}

type Waiting = { resolve: (body: Uint8Array) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
export type Entered = { ask: true; channel: { title: string; purpose: string }; access: "read" | "write"; suggested: string };

/** One socket to the relay, opened when it is needed. */
class Wire {
  private socket: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private waiting = new Map<number, Waiting>();
  private next = 0;
  private beat: ReturnType<typeof setInterval> | undefined;
  constructor(private url: string, private Socket: typeof WebSocket) {}

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === 1) return Promise.resolve(this.socket);
    return (this.opening ??= new Promise<WebSocket>((resolve, reject) => {
      const socket = new this.Socket(this.url, ["botkins.phone.v1"]);
      socket.binaryType = "arraybuffer";
      const timer = setTimeout(() => socket.close(), 12_000);
      socket.onopen = () => {
        clearTimeout(timer);
        this.socket = socket;
        this.opening = null;
        this.beat = setInterval(() => socket.readyState === 1 && socket.send("ping"), 25_000);
        resolve(socket);
      };
      socket.onmessage = (event) => event.data instanceof ArrayBuffer && this.receive(new Uint8Array(event.data));
      socket.onclose = () => {
        clearTimeout(timer);
        clearInterval(this.beat);
        if (this.socket === socket) this.socket = null;
        this.opening = null;
        reject(new Offline(false));
        this.fail(new Offline(false));
      };
    }));
  }
  private fail(error: Error) {
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const one of all) {
      clearTimeout(one.timer);
      one.reject(error);
    }
  }
  private receive(bytes: Uint8Array) {
    if (bytes[0] === 0x05) return this.fail(new Offline(true)); // the computer left the relay
    if (bytes.length < 5) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const one = this.waiting.get(view.getUint32(1));
    if (!one || (bytes[0] !== 0x02 && bytes[0] !== 0x03)) return;
    this.waiting.delete(view.getUint32(1));
    clearTimeout(one.timer);
    if (bytes[0] === 0x03) return one.reject(new Offline(true)); // nobody is there to pass it to
    const status = view.getUint16(5);
    // A computer from before guests, or one that isn't ready, answers this.
    if (status !== 200) return one.reject(status === 404 ? new Refusal("gone") : status === 429 ? new Refusal("slow") : new Offline(true));
    one.resolve(bytes.slice(7));
  }
  /** `make` is called when the socket is open, so what it numbers goes out in that order. */
  async ask(make: () => unknown): Promise<Record<string, unknown>> {
    const socket = await this.connect();
    const body = utf8(JSON.stringify(make()));
    const frame = new Uint8Array(7 + body.length);
    const id = (this.next = (this.next + 1) >>> 0);
    frame[0] = 0x01;
    new DataView(frame.buffer).setUint32(1, id);
    frame[5] = PROFILE;
    frame.set(body, 7);
    const answer = await new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Offline(true));
      }, ANSWER_MS);
      this.waiting.set(id, { resolve, reject, timer });
      socket.send(frame);
    });
    return JSON.parse(fromUtf8(answer)) as Record<string, unknown>;
  }
  close() {
    this.socket?.close();
  }
}

type Session = { id: string; n: number; toHost: Uint8Array; toGuest: Uint8Array };
type Reply<T> = { ok?: T; refused?: string; message?: string };
const unwrap = <T>(reply: Reply<T>): T => {
  if (reply.refused) throw new Refusal(reply.refused, reply.message);
  return reply.ok as T;
};

export class GuestClient {
  private wire: Wire;
  private session: Session | null = null;
  private entering: Promise<Entered | null> | null = null;
  /** `kept`: what this browser remembers of an earlier visit, so a guest is asked for a name once. */
  constructor(private address: Address, origin: string, private kept: { get(): string | null; set(value: string): void }, Socket: typeof WebSocket = WebSocket) {
    this.wire = new Wire(origin.replace(/^http/, "ws") + "/v1/room/" + address.room, Socket);
  }
  /** Opens the link. Null: in. Otherwise what to show beside the question for a name. */
  enter(name?: string): Promise<Entered | null> {
    return (this.entering ??= this.open(name).finally(() => (this.entering = null)));
  }
  private async open(name?: string): Promise<Entered | null> {
    const { link, secret, key } = this.address;
    const mine = newKeyPair();
    const first = agree(mine.secretKey, unb64u(key));
    const visitor = this.kept.get();
    const reply = await this.wire.ask(() => ({
      guest: 1, l: link, e: b64u(mine.publicKey),
      box: box(hkdf(first, mine.publicKey, INFO.open), { s: secret, ...(name && { name }), ...(visitor && { visitor }) }, "guest-open:" + link),
    }));
    if (reply.slow) throw new Refusal("slow");
    if (typeof reply.e !== "string" || typeof reply.box !== "string") throw new Refusal("gone");
    const theirs = unb64u(reply.e);
    const both = concat(first, agree(mine.secretKey, theirs));
    const salt = concat(mine.publicKey, theirs);
    // Only the computer that holds the link's key can have sealed this.
    const said = unwrap(unbox<Reply<Entered | { session: string; visitor?: string }>>(hkdf(both, salt, INFO.answer), reply.box, "guest-open:" + link));
    if ("ask" in said) return said;
    if (said.visitor) this.kept.set(said.visitor);
    this.session = { id: said.session, n: 0, toHost: hkdf(both, salt, INFO.toHost), toGuest: hkdf(both, salt, INFO.toGuest) };
    return null;
  }
  async call<T>(op: string, args: Record<string, unknown> = {}, again = true): Promise<T> {
    if (!this.session && (await this.enter())) throw new Refusal("name");
    const session = this.session!;
    let n = 0;
    const reply = await this.wire.ask(() => {
      n = session.n++;
      return { guest: 1, s: session.id, n, box: b64u(seal(session.toHost, seqNonce(n), utf8(JSON.stringify({ op, args })), "guest:" + session.id)) };
    });
    if (typeof reply.box !== "string") {
      // The computer restarted, or this page was away for long. Open the link again, once.
      if (this.session === session) this.session = null;
      if (!again) throw new Offline(true);
      return this.call<T>(op, args, false);
    }
    return unwrap(JSON.parse(fromUtf8(open(session.toGuest, seqNonce(n), unb64u(reply.box), "guest:" + session.id))) as Reply<T>);
  }
  /** The page is out of sight: nothing is kept open for it. */
  rest() {
    this.wire.close();
  }
}
