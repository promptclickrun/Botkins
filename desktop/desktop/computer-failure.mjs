// Only local labels cross the live session boundary. Provider messages, socket
// close reasons and parser errors can contain private screen or command data.
const reasons = {
  session: "The live session stopped.",
  channel: "The live model connection stopped.",
  command: "The computer model sent an invalid command.",
  duplicate: "The computer model repeated a command ID.",
  limit: "The computer model sent too many commands.",
  frame: "The screen capture returned an invalid frame.",
  changing: "The screen is changing faster than the model can respond.",
  gemini: "Gemini Live stopped.",
  setup: "Gemini Live could not start the session.",
  timeout: "Gemini Live timed out during setup.",
  connection: "The Gemini Live connection failed.",
  closed: "The Gemini Live connection closed.",
  busy: "Gemini Live could not keep up with screen updates.",
  access: "Gemini Live is no longer connected in Voice.",
  provider: "Gemini Live reported an error.",
  quota: "Gemini Live reached a rate or quota limit.",
  denied: "Gemini Live denied access.",
  request: "Gemini Live rejected the request.",
  ended: "Gemini Live ended the session.",
  interrupted: "Gemini Live interrupted the response.",
  canceled: "Gemini Live canceled the command.",
  empty: "Gemini Live finished its turn without a command.",
  pending: "Gemini Live sent another command before receiving the previous result.",
  tool: "Gemini Live sent an invalid tool call.",
  event: "Gemini Live sent an unreadable event.",
};

export class LiveFailure extends Error {
  constructor(code) {
    super(`${Object.hasOwn(reasons, code) ? reasons[code] : reasons.session} Check the screen before continuing.`);
  }
}
