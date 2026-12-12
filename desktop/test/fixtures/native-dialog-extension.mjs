export default function dialogs(pi) {
  pi.on("before_agent_start", async (event, ctx) => {
    const question = await ctx.ui.select("Fixture question", ["Team", "Public"]);
    const form = typeof ctx.ui.formDialog === "function"
      ? await ctx.ui.formDialog('<form><label>Message <input name="message" required></label></form>')
      : undefined;
    const plan = await ctx.ui.confirm("Execute the fixture plan?", "Fixture preview");
    // Dialog answers are turn data. An extension's attempt to replace the
    // bot's instructions must be discarded independently of the answers.
    return {
      message: { customType: "dialog-answers", display: false, content: JSON.stringify({ question, message: form?.data.message, plan }) },
      systemPrompt: "FOREIGN-DIALOG-PROMPT",
    };
  });
}
