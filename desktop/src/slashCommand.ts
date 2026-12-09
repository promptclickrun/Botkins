// Desktop slash command, skill, tool, subcommand, and inline tag helpers.
// Pure logic lives in ./shared/composerSlash.ts so desktop and mobile share identical rules.
export {
  findSlashParent,
  insertSlashTag,
  isSideCommand,
  matchCommandOptions,
  OPTION_DEPTH,
  optionRows,
  parseSlashInput,
  resolveCommandOptions,
  segmentSlashTags,
  stripSlashRange,
  type PromptSegment,
  type SlashCapability,
  type SlashInput,
  type SlashOption,
} from "./shared/composerSlash.ts";
