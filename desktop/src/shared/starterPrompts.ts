// Empty-chat starter prompts and warm greeting lines, shared between desktop and phone.
// Pure TypeScript only: no React, React Native, Electron, DOM or native APIs.

export type StarterPromptBot = {
  name: string;
  role?: string;
  instructions?: string;
  starter?: string;
};

const PROMPTS_BY_STARTER: Record<string, readonly [string, string, string]> = {
  "chief-of-staff": [
    "Plan my day with the top three priorities",
    "List what is waiting on me this week",
    "Draft a quick follow-up for an open task",
  ],
  "trip-planner": [
    "Plan a three-day weekend getaway for me",
    "Compare flights and neighborhoods for my next trip",
    "Build a packing list for where I am going",
  ],
  "inbox-helper": [
    "Sort these messages by what needs a reply today",
    "Draft a short, friendly reply to this email",
    "Summarize this long thread and list next steps",
  ],
  "writing-partner": [
    "Tighten this paragraph without changing my voice",
    "Draft a clear follow-up email for me",
    "Outline a short piece on a topic I choose",
  ],
  "home-manager": [
    "Build a weekly chore and errand plan",
    "Turn these meal ideas into a grocery list",
    "Track what home upkeep is coming due next",
  ],
  "coding-partner": [
    "Explain what this code does, step by step",
    "Review a function for bugs and edge cases",
    "Plan a small change and the tests to go with it",
  ],
  "money-manager": [
    "Review my monthly spending by category",
    "List the bills and renewals coming up soon",
    "Spot any charges or price rises that look off",
  ],
};

const HELLO_TOPIC_BY_STARTER: Record<string, string> = {
  "chief-of-staff": "your day, plans, or what is open",
  "trip-planner": "your trips, stays, or itineraries",
  "inbox-helper": "your messages or replies",
  "writing-partner": "a draft, edit, or outline",
  "home-manager": "chores, groceries, or home upkeep",
  "coding-partner": "your code, tests, or pull requests",
  "money-manager": "your budget, spending, or upcoming bills",
};

const GENERIC_PROMPTS: readonly [string, string, string] = [
  "Help me plan my week",
  "Break a big task into small steps",
  "Draft a short email for me",
];

/** Returns 3 starter prompts tailored to a bot's starter preset, role, or instructions. */
export function starterPrompts(bot?: StarterPromptBot | null): string[] {
  if (!bot) return [...GENERIC_PROMPTS];

  const byId = bot.starter ? PROMPTS_BY_STARTER[bot.starter] : undefined;
  if (byId) return [...byId];

  // Role decides first; instructions only when the role says nothing specific.
  const roleText = `${bot.name ?? ""} ${bot.role ?? ""}`.toLowerCase();
  const generic = /everyday|general|assistant|helper/.test(roleText);
  const text = generic ? roleText : `${roleText} ${(bot.instructions ?? "").toLowerCase()}`;

  if (/cod|software|program|develop|engineer|debug/.test(text)) {
    return [
      "Explain what this code does, step by step",
      "Review a function for bugs and edge cases",
      "Set up a new project folder with a README",
    ];
  }
  if (/research|investigat|evidence|analy|scout/.test(text)) {
    return [
      "Research a topic and summarize the evidence",
      "Compare two options and list the tradeoffs",
      "Check whether a claim holds up",
    ];
  }
  if (/writ|edit|prose|copy|blog|draft/.test(text)) {
    return [
      "Tighten this paragraph without changing its meaning",
      "Draft a friendly follow-up email",
      "Suggest five titles for my draft",
    ];
  }
  if (/trip|travel|itinerar|flight|vacation/.test(text)) {
    return [...PROMPTS_BY_STARTER["trip-planner"]];
  }
  if (/inbox|email|mail/.test(text)) {
    return [...PROMPTS_BY_STARTER["inbox-helper"]];
  }
  if (/home|chore|grocer|household|upkeep/.test(text)) {
    return [...PROMPTS_BY_STARTER["home-manager"]];
  }
  if (/money|budget|bill|spend|finance/.test(text)) {
    return [...PROMPTS_BY_STARTER["money-manager"]];
  }

  return [...GENERIC_PROMPTS];
}

/** One friendly greeting sentence for an empty chat. */
export function helloLine(bot?: StarterPromptBot | null): string {
  const name = bot?.name?.trim();
  const intro = name ? `Hi, I'm ${name}.` : "Hi there.";

  const starterTopic = bot?.starter ? HELLO_TOPIC_BY_STARTER[bot.starter] : undefined;
  if (starterTopic) return `${intro} Ask me anything about ${starterTopic}.`;

  const roleText = `${bot?.name ?? ""} ${bot?.role ?? ""}`.toLowerCase();
  const generic = /everyday|general|assistant|helper/.test(roleText);
  const text = generic ? roleText : `${roleText} ${(bot?.instructions ?? "").toLowerCase()}`;

  if (/cod|software|program|develop|engineer|debug/.test(text)) {
    return `${intro} Ask me anything about your code or tests.`;
  }
  if (/research|investigat|evidence|analy|scout/.test(text)) {
    return `${intro} Ask me a question and I'll look into it.`;
  }
  if (/writ|edit|prose|copy|blog|draft/.test(text)) {
    return `${intro} Share a rough draft or tell me what you want to write.`;
  }
  if (/trip|travel|itinerar|flight|vacation/.test(text)) {
    return `${intro} Ask me anything about your trips.`;
  }
  if (/inbox|email|mail/.test(text)) {
    return `${intro} Share a message and I'll help you reply.`;
  }
  if (/home|chore|grocer|household|upkeep/.test(text)) {
    return `${intro} Ask me anything about keeping your home running.`;
  }
  if (/money|budget|bill|spend|finance/.test(text)) {
    return `${intro} Ask me anything about your budget or bills.`;
  }

  return `${intro} What would you like to work on first?`;
}

/** Suggested one-tap bot names for the create flow, tailored to a starter or generic when starting from scratch. */
export const SUGGESTED_NAMES_BY_STARTER: Record<string, readonly string[]> = {
  "chief-of-staff": ["Clara", "Alfie", "Nora", "Atlas"],
  "trip-planner": ["Juniper", "Marco", "Sunny", "Rio"],
  "inbox-helper": ["Pip", "Mina", "Sam", "Brie"],
  "writing-partner": ["Wren", "Jules", "Clara", "Toby"],
  "home-manager": ["Hazel", "Milo", "Sunny", "Fern"],
  "coding-partner": ["Patch", "Nova", "Atlas", "Kit"],
  "money-manager": ["Penny", "Owen", "Nora", "Sage"],
};

export const GENERIC_SUGGESTED_NAMES: readonly string[] = ["Sunny", "Atlas", "Juniper", "Pip"];

export function suggestedNamesForStarter(starterId?: string): readonly string[] {
  return (starterId && SUGGESTED_NAMES_BY_STARTER[starterId]) || GENERIC_SUGGESTED_NAMES;
}

export function templateContentsLabel(bundle?: { skills?: readonly unknown[]; routines?: readonly unknown[] }) {
  const skills = bundle?.skills?.length;
  const routines = bundle?.routines?.length;
  return [
    skills ? `${skills} ${skills === 1 ? "skill" : "skills"}` : "",
    routines ? `${routines} ${routines === 1 ? "routine" : "routines"}` : "",
  ].filter(Boolean).join(", ");
}
