/** What each of a bot's profile files is for, in words for the person. Its personality has a page of its own. */
export const PROFILE_FILE_ABOUT: Record<string, string | undefined> = {
  "AGENTS.md": "How it works: habits and rules.",
  "USER.md": "Who you are and what you like.",
  "IDENTITY.md": "Its role and what it looks after.",
  "TOOLS.md": "Your computer and devices.",
  "PROACTIVE_PREFERENCES.md": "What it tells you about on its own.",
};

/** The quiet line under a profile file. */
export const profileFileLine = (file: string, bot: string) => [PROFILE_FILE_ABOUT[file], bot + " reads this with each turn."].filter(Boolean).join(" ");
