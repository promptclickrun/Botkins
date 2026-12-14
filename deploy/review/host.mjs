import { createServer } from 'node:http';
import { once } from 'node:events';
import { LinkHost } from '../../mobile/link-host/server.mjs';
import { Failure } from '../../mobile/link-host/tools.mjs';
import { workspace, allowed } from './workspace.mjs';

const linkCalls = new Set(['link.sync', 'link.follow', 'link.unfollow', 'link.messages', 'link.step', 'link.setLook', 'link.spaces.seen', 'link.spaces.here']);
const routes = new Set(['hello', 'pair', 'session', 'rpc']);

class ReviewHost extends LinkHost {
  hosts() { return [this.relayEntry()]; }

  meta() {
    return { ...super.meta(), capabilities: ['sync-push-v1', 'stream-appends-v1', 'relay-v1', ...this.backend.capabilities] };
  }

  async listen() {
    // LinkHost uses a server to own the relay lifecycle. Never bind a direct socket.
    this.server = createServer();
    this.setRelay({ enabled: true });
  }

  async serve(request) {
    if (request.via !== 'relay' || !routes.has(request.route) || request.body?.length > 65536) {
      return { status: 403, json: true, body: Buffer.from('{"error":"unavailable"}') };
    }
    return super.serve(request);
  }

  async dispatch(session, message, gone, via, push, seq) {
    if (!session.deviceId || via !== 'relay' || (!linkCalls.has(message?.m) && !allowed.has(message?.m))) {
      throw new Failure('That action is unavailable in the demo.');
    }
    this.touchLease();
    return super.dispatch(session, message, gone, via, push, seq);
  }
}

export function opener(chat, WebSocket = globalThis.WebSocket) {
  return async (dir, touch, fresh) => {
    const backend = workspace(dir, fresh, chat);
    const host = new ReviewHost({ dir, backend, searchPath: [], managerSearchPath: [], screenInput: false, botkins: null,
      relay: { url: 'https://relay.botkins.app', WebSocket } });
    host.touchLease = touch;
    host.once('paired', touch);
    const stop = async () => {
      backend.close();
      await host.stop();
    };
    try {
      host.setName('Botkins Demo');
      await host.listen();
      if (fresh) {
        const signal = AbortSignal.timeout(8000);
        while (!host.relayLink.connected) await once(host, 'relay', { signal });
      }
      return { pairingUrl: fresh ? host.startPairing(300_000).url : null, stop };
    } catch (error) {
      await stop();
      throw error;
    }
  };
}
