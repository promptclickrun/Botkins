// A tool that asks the person mid-run, so a steer can arrive while its question waits.
export default function askTool(pi) {
  pi.registerTool({
    name: "ask_fixture",
    label: "Ask",
    description: "Ask the person one question",
    parameters: { type: "object", properties: {} },
    execute: async (_id, _params, _signal, _update, ctx) => {
      const value = await ctx.ui.input("Fixture input");
      return { content: [{ type: "text", text: "answer:" + (value ?? "none") }], details: {} };
    },
  });
}
