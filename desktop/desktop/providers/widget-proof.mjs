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
