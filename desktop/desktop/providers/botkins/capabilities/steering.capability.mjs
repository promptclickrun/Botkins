import { defineCapability } from './index.mjs';
// Buffered output follows the steer acknowledgement across the process boundary.
export class Admission {
  events = [];
  push(event) {this.events.push(event);}
  finish(accepted,emit) {if (accepted) for (const e of this.events) emit(e); this.events.length = 0;}
}
export default defineCapability({id:'steering'});
