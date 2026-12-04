// Pi's RPC transport for extension dialogs. The questions, refusals and answer checks are
// shared with the Botkins harness in ../dialog-core.mjs.
import { DialogRequests } from "../dialog-core.mjs";

export class NativeDialogs extends DialogRequests {
  async handle(live, request) {
    if (request.method === "cancel") return this.cancel(request.targetId);
    const session = live.session;
    const deliver = (answer) => {
      if (live.rpc.closed) return;
      try {
        live.rpc.write({ type: "extension_ui_response", id: request.id, ...answer });
      } catch (error) {
        if (!live.rpc.closed) throw error;
      }
    };
    return this.run(session, request, deliver, () => live.session === session);
  }
}
