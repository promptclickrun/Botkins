// The same provider items go through an upgrade and the desktop composer.
import contract from "../../../contracts/answer-delivery.json" with { type: "json" };

const word = (name) => contract[name].repeat(Math.ceil(contract[name + "Length"] / contract[name].length)).slice(0, contract[name + "Length"]);
const proposal = word("proposal"),
  note = word("note");
const part = (text, phase = "final_answer") => ({ text, phase });
export const answers = [
  ["proposal", [part(proposal), part(note)], [proposal, note]],
  ["progress", [{ ...part(proposal, "commentary"), phaseOnlyAt: "end" }, part("Yes.")], ["Yes."]],
  ["reverse", [part(note), part(proposal)], [note, proposal]],
  ["implicit", [{ text: proposal }, { text: note }], [proposal, note]],
  ["mixed", [{ text: proposal }, part("Checking.", "commentary"), part(note)], [proposal, note]],
  ["identical", [part("Yes."), part("Yes.")], ["Yes.", "Yes."]],
];
