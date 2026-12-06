// botkins-telemetry's entry: the public HTTP route and the RPC entrypoint for botkins-relay. See handler.ts.
import { WorkerEntrypoint } from "cloudflare:workers";
import { ingestRelay, worker, type TelemetryEnv } from "./handler.ts";

export default worker;

/** The only way "relay" events get in. A service binding can call it; the public internet can't. */
export class TelemetryIngest extends WorkerEntrypoint<TelemetryEnv> {
  async relay(events: unknown): Promise<number> {
    return ingestRelay(this.env, events);
  }
}
