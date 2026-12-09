// Extracts inline /skill and /tool:<name> directives anywhere in a prompt so a person can invoke
// multiple skills and/or tools in a single message (including mid-prompt and with subcommands).
// Used by both providers/commands.mjs and providers/copilot/commands.mjs.

const TRAILING_PUNCT = /[.,!?;:)\]}]+$/;

/** Fast pre-check so ordinary prompts and file paths (e.g. /tmp/foo/bar) skip inventory lookups entirely. */
export function hasSlashCandidate(prompt) {
  return typeof prompt === "string" && /(?:^|[\s(\[{])\/[^\s/]+(?=$|[\s.,!?;:)\]}])/.test(prompt);
}

/** Replace fenced code blocks and inline code spans with equal-length spaces so code never triggers directives. */
function maskCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
}

/**
 * Scans `prompt` for all inline `/tool:<name>` and known `/<skill>` tags outside code spans.
 * File paths (`/usr/bin`), URLs (`https://...`), and unknown mid-prompt slash tokens are ignored.
 */
export function scanInlineDirectives(prompt, choices) {
  const masked = maskCode(prompt);
  const toolChoices = new Map();
  const skillChoices = new Map();
  for (const c of choices) {
    if (c.kind === "Tool") {
      toolChoices.set(c.command, c);
    } else if (c.kind === "Skill") {
      const cmd = c.command.replace(/^\//, "").toLowerCase();
      if (!skillChoices.has(cmd)) skillChoices.set(cmd, c);
      for (const alias of c.aliases ?? []) {
        const a = alias.replace(/^\//, "").toLowerCase();
        if (!skillChoices.has(a)) skillChoices.set(a, c);
      }
    }
  }

  const tools = [];
  const missingTools = [];
  const skills = [];
  const re = /(?:^|[\s(\[{])(\/[^\s/]+)/g;
  let match;
  while ((match = re.exec(masked)) !== null) {
    const full = match[0];
    const token = match[1];
    const tokenStart = match.index + full.length - token.length;
    const rawEnd = tokenStart + token.length;
    // Skip paths like `/usr/bin` where another slash follows immediately.
    if (masked[rawEnd] === "/") continue;

    const rawWord = token.slice(1);
    const trimmedWord = rawWord.replace(TRAILING_PUNCT, "");

    if (rawWord.startsWith("tool:")) {
      let hit = toolChoices.get(rawWord);
      let end = rawEnd;
      let word = rawWord;
      if (!hit && trimmedWord && trimmedWord !== rawWord) {
        hit = toolChoices.get(trimmedWord);
        if (hit) {
          end = tokenStart + 1 + trimmedWord.length;
          word = trimmedWord;
        }
      }
      if (hit) {
        tools.push({ name: hit.name, command: hit.command, start: tokenStart, end });
      } else {
        missingTools.push({ command: trimmedWord || word, start: tokenStart, end });
      }
      continue;
    }

    let skill = skillChoices.get(rawWord.toLowerCase());
    let end = rawEnd;
    if (!skill && trimmedWord && trimmedWord !== rawWord) {
      skill = skillChoices.get(trimmedWord.toLowerCase());
      if (skill) end = tokenStart + 1 + trimmedWord.length;
    }
    if (skill) {
      skills.push({ command: skill.command, name: skill.name, start: tokenStart, end });
    }
  }

  return { tools, missingTools, skills };
}

/**
 * Formats an agent prompt with explicit instructions for every chosen tool and invoked skill.
 * Preserves the exact single-leading-tool wording for backwards compatibility.
 *
 * @param {string} prompt
 * @param {{
 *   tools: { name: string; command: string; start: number; end: number }[];
 *   skills: { name: string; command: string; start: number; end: number }[];
 *   skillBodies?: Map<string, string>;
 *   forCopilot?: boolean;
 * }} opts
 */
export function buildDirectivePrompt(prompt, { tools, skills, skillBodies, forCopilot = false }) {
  const uniqueTools = [...new Set(tools.map((t) => t.name))];
  const uniqueSkills = [...new Set(skills.map((s) => s.command))];

  // Single leading `/tool:<name>` with no other tools/skills: preserve exact historical format.
  if (tools.length === 1 && skills.length === 0 && tools[0].start === 0) {
    const args = prompt.slice(tools[0].end).replace(/^\s+/, "");
    return (
      "The person chose the tool `" +
      tools[0].name +
      "` from the menu. Call that exact tool for this request, not a " +
      (forCopilot ? "skill or a different tool" : "different tool") +
      ". Ask for any missing required input.\n\n" +
      args
    );
  }

  // Replace inline `/tool:<name>` tokens with `` `<name>` `` so the message reads naturally.
  let cleaned = prompt;
  for (const t of [...tools].sort((a, b) => b.start - a.start)) {
    cleaned = cleaned.slice(0, t.start) + "`" + t.name + "`" + cleaned.slice(t.end);
  }

  const lines = [];
  if (uniqueTools.length === 1) {
    lines.push(
      "The person chose the tool `" +
        uniqueTools[0] +
        "` from the menu. Call that exact tool for this request, not a " +
        (forCopilot ? "skill or a different tool" : "different tool") +
        ". Ask for any missing required input.",
    );
  } else if (uniqueTools.length > 1) {
    lines.push(
      "The person chose these tools from the menu: " +
        uniqueTools.map((n) => "`" + n + "`").join(", ") +
        ". Call those exact tools for this request, not different tools. Ask for any missing required input.",
    );
  }

  if (uniqueSkills.length > 0) {
    if (skillBodies && skillBodies.size > 0) {
      const blocks = [];
      for (const name of uniqueSkills) {
        const body = skillBodies.get(name);
        if (body) blocks.push("<skill name=\"" + name + "\">\n" + body + "\n</skill>");
      }
      lines.push(
        (uniqueSkills.length === 1
          ? "The person invoked the skill `" + uniqueSkills[0] + "` in this message."
          : "The person invoked these skills in this message: " + uniqueSkills.map((s) => "`" + s + "`").join(", ") + ".") +
          " Follow the instructions for each invoked skill (including any subcommand arguments after its /name).",
      );
      if (blocks.length) lines.push(blocks.join("\n\n"));
    } else if (uniqueSkills.length === 1) {
      lines.push(
        "The person invoked the skill `" +
          uniqueSkills[0] +
          "` in this message. Call skill_read for it and follow its instructions (including any subcommand arguments after /" +
          uniqueSkills[0] +
          ").",
      );
    } else {
      lines.push(
        "The person invoked these skills in this message: " +
          uniqueSkills.map((s) => "`" + s + "`").join(", ") +
          ". Call skill_read for each of them and follow their instructions (including any subcommand arguments after each /skill).",
      );
    }
  }

  return lines.length ? lines.join("\n\n") + "\n\n" + cleaned : cleaned;
}
