import type { Calls, MarketAgentTemplate } from "@/link/types";
import { api, callHost } from "@/state/link";

/** An older computer only accepts the template id. */
export function readAgentTemplate(id: string, bundlesSupported: boolean, hostId?: string) {
  const args: Parameters<Calls["agents.template"]> = bundlesSupported ? [id, 2] : [id];
  return hostId ? callHost<MarketAgentTemplate>(hostId, "agents.template", ...args) : api["agents.template"](...args);
}

/** One editor selection owns the list, including any pending read. The standalone Market
 * has a separate cache because its computer and its viewer can differ from the editor's. */
export function botTemplateSource(hostId: string, bundlesSupported: boolean) {
  let list: Promise<ReturnType<Calls["agents.browse"]>> | undefined;
  return {
    browse() {
      return list ??= callHost<ReturnType<Calls["agents.browse"]>>(hostId, "agents.browse", {}).catch(error => {
        list = undefined;
        throw error;
      });
    },
    read: (id: string) => readAgentTemplate(id, bundlesSupported, hostId),
  };
}
