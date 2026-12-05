// OpenAI Realtime takes one response at a time. A `response.create` sent while a response is under
// way is refused (`conversation_already_has_active_response`), so the tool's answer is never said.
// One sent while the voice still plays makes the voice talk over itself or cuts it off. So a tool's
// output, or words for the voice to say later, go into the conversation at once, and the request
// for the voice to answer them waits here until the voice is quiet: no response under way, no
// sound of the voice playing, and the person not speaking. Only the person's own speech stops the
// voice (barge-in). Nothing the bot does stops it.
// Platform-neutral, for the desktop window and the phone (mobile re-exports this file).

export type RealtimeMessage = Record<string, unknown>;

const RESPONSE_BUSY = "conversation_already_has_active_response";

export class ResponseQueue {
  /** Between `response.created` and `response.done`. */
  private responding = false;
  /** Our `response.create` was sent and its `response.created` has not come yet. */
  private asked = false;
  /** WebRTC: the provider plays the voice (`output_audio_buffer.started` to `.stopped`). */
  private sounding = false;
  /**
   * The person has the floor: from `speech_started` until the response to their words starts (the
   * provider's turn detection makes it, or push to talk asks for it), or their input is cleared.
   */
  private hearing = false;
  /** Words were added that the voice has not answered yet: a `response.create` is owed. */
  private owed = false;
  private readonly send: (message: RealtimeMessage) => void;
  private readonly audible: () => boolean;

  /**
   * `send` sends one client event. `audible` says whether the voice still plays where the app plays
   * it itself (a WebSocket session's own player). Call `poll` when that may have changed.
   */
  constructor(send: (message: RealtimeMessage) => void, audible: () => boolean = () => false) {
    this.send = send;
    this.audible = audible;
  }

  /** The voice is talking, about to talk, or listening to the person. */
  get busy() {
    return this.responding || this.asked || this.sounding || this.hearing || this.audible();
  }

  /** A `response.create` waits for the voice to be quiet. */
  get pending() {
    return this.owed;
  }

  /** A response is under way, so there is one to cancel. */
  get active() {
    return this.responding || this.asked;
  }

  /** Every event from the provider passes through here, before it is acted on. */
  event(event: RealtimeMessage) {
    switch (event.type) {
      case "response.created":
        // A response the provider started by itself (the person spoke) sees what was added before
        // it, so what was owed is answered by it.
        if (!this.asked) this.owed = false;
        this.responding = true;
        this.asked = false;
        this.hearing = false;
        break;
      case "response.done":
        this.responding = false;
        this.asked = false;
        break;
      case "output_audio_buffer.started":
        this.sounding = true;
        break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        this.sounding = false;
        break;
      case "input_audio_buffer.speech_started":
        this.hearing = true;
        break;
      case "input_audio_buffer.cleared":
        this.hearing = false;
        break;
      case "error": {
        const error = event.error && typeof event.error === "object" ? (event.error as RealtimeMessage) : {};
        // Ours lost a race with a response that was already under way: it is asked for again after that one.
        if (this.asked && (error.code === RESPONSE_BUSY || /already has an active response/i.test(String(error.message ?? "")))) {
          this.asked = false;
          this.responding = true;
          this.owed = true;
        } else {
          // Possibly refused for another reason: never wait for ever on a response that may not come.
          // At worst the next one is refused as busy, and asked for again.
          this.asked = false;
          this.hearing = false;
        }
        break;
      }
    }
    this.poll();
  }

  /** Adds `items` to the conversation now, and asks the voice to answer them as soon as it is quiet. */
  respond(items: RealtimeMessage[] = []) {
    for (const item of items) this.send(item);
    this.owed = true;
    this.poll();
  }

  /** Asks for the owed response when the voice is quiet. */
  poll() {
    if (!this.owed || this.busy) return;
    this.owed = false;
    this.asked = true;
    this.send({ type: "response.create" });
  }

  /**
   * The person stopped the voice: its sound and its response are gone. What is owed is not asked
   * for yet: the person is talking, and the response to their words will see it.
   */
  cut() {
    this.sounding = false;
    this.responding = false;
    this.asked = false;
  }
}
