// Only the host can construct one. In particular, no object or text supplied
// by an integration is upgraded into model attachments by inspecting its shape.
// The identity survives an ordinary tool_call pass-through, not serialization.
export class WidgetProof {
  constructor(text, images) {
    this.content = [{ type: 'text', text }, ...images];
  }
  get text() { return this.content[0].text; }
  withText(text) { return new WidgetProof(text, this.content.slice(1)); }
}

// Still a failed tool call, never a receipt. Only the model transports unpack
// the images. Ordinary errors, JSON logging and text hooks cannot carry them.
export class WidgetProofError extends Error {
  #images;
  constructor(message, images) {
    super(message);
    this.#images = images;
  }
  get content() { return [{ type: 'text', text: this.message }, ...this.#images]; }
  get isError() { return true; }
  withText(text) { return new WidgetProofError(text, this.#images); }
}
