// `botkins people`: manage the owner-scoped relationships graph (people/ and groups/).
import { EXIT, table, usage } from "../output.mjs";
import { confirm } from "./input.mjs";
import { safe } from "./tools.mjs";

const kindOption = { type: "string", value: "person|group", about: "Filter or target kind (person or group)" };

export const peopleCommands = {
  people: {
    summary: "Manage your owner-scoped people and groups graph",
    commands: {
      list: {
        summary: "List people and groups ordered by closeness",
        usage: "botkins people list [--kind <person|group|all>] [--query <text>]",
        options: {
          kind: kindOption,
          query: { type: "string", value: "text", about: "Filter by name, alias, relation, or fact" },
        },
        async run(context) {
          if (context.args.length) throw usage("botkins people list [--kind <person|group|all>] [--query <text>]");
          const data = await context.call("people.list", [{ kind: context.options.kind, query: context.options.query }]);
          if (context.json) return context.out(data);
          if (!data.items?.length) return context.out("No people or groups recorded yet.");
          context.out(
            table(
              ["KIND", "SLUG", "NAME", "RELATION", "CLOSENESS", "FACTS"],
              data.items.map((item) => [
                safe(item.kind),
                safe(item.slug),
                safe(item.aliases?.length ? `${item.name} (${item.aliases.join(", ")})` : item.name),
                safe(item.relation || ""),
                safe(item.closenessTier),
                String(item.factCount ?? 0),
              ]),
            ),
          );
        },
      },
      show: {
        summary: "Show a person or group page with entry IDs",
        usage: "botkins people show <slug> [--kind <person|group>]",
        options: { kind: kindOption },
        async run(context) {
          if (context.args.length !== 1) throw usage("botkins people show <slug> [--kind <person|group>]");
          const page = await context.call("people.show", [context.args[0], { kind: context.options.kind }]);
          if (context.json) return context.out(page);
          if (!page?.found) return context.out("Not found.");
          context.out(page.markdown);
        },
      },
      search: {
        summary: "Search people and groups by name, alias, relation, or facts",
        usage: "botkins people search <query> [--kind <person|group|all>] [--limit <n>]",
        options: {
          kind: kindOption,
          limit: { type: "string", value: "n", about: "Maximum results (up to 50)" },
        },
        async run(context) {
          if (!context.args.length) throw usage("botkins people search <query> [--kind <person|group|all>] [--limit <n>]");
          const query = context.args.join(" ");
          const res = await context.call("people.search", [query, { kind: context.options.kind, limit: context.options.limit }]);
          if (context.json) return context.out(res);
          if (!res.results?.length) return context.out("No matches.");
          context.out(
            table(
              ["KIND", "SLUG", "NAME", "CLOSENESS"],
              res.results.map((item) => [safe(item.kind), safe(item.slug), safe(item.name), safe(item.closenessTier)]),
            ),
          );
        },
      },
      save: {
        summary: "Add or update a person or group and optionally add or supersede a fact",
        usage: "botkins people save [--name <name>] [--slug <slug>] [--kind <person|group>] [--aliases <a,b>] [--relation <rel>] [--summary <text>] [--fact <text>] [--replaces <id-or-text>] [--child]",
        options: {
          kind: kindOption,
          slug: { type: "string", value: "slug", about: "Existing or desired slug" },
          name: { type: "string", value: "name", about: "Display name" },
          aliases: { type: "string", value: "a,b", about: "Comma-separated aliases or nicknames" },
          relation: { type: "string", value: "rel", about: "Relationship to you" },
          summary: { type: "string", value: "text", about: "One-line summary (up to 80 chars)" },
          fact: { type: "string", value: "text", about: "Fact sentence to record" },
          replaces: { type: "string", value: "id-or-text", about: "Existing entry id or substring being superseded" },
          child: { type: "boolean", about: "Mark person as a child (name and relation only in prompt INDEX)" },
        },
        async run(context) {
          if (context.args.length) throw usage("botkins people save --name <name> [options]");
          const o = context.options;
          const payload = {
            ...(o.kind && { kind: o.kind }),
            ...(o.slug && { slug: o.slug }),
            ...(o.name && { name: o.name }),
            ...(o.aliases !== undefined && {
              aliases: String(o.aliases)
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
            }),
            ...(o.relation !== undefined && { relation: o.relation }),
            ...(o.summary !== undefined && { summary: o.summary }),
            ...(o.fact !== undefined && { fact: o.fact }),
            ...(o.replaces !== undefined && { replaces: o.replaces }),
            ...(o.child && { isChild: true }),
          };
          const res = await context.call("people.save", [payload]);
          if (context.json) return context.out(res);
          context.out(`Saved ${safe(res.kind)} ${safe(res.slug)}.`);
        },
      },
      merge: {
        summary: "Merge a duplicate person or group page into a canonical slug",
        usage: "botkins people merge <source-slug> <target-slug> [--kind <person|group>]",
        options: { kind: kindOption },
        async run(context) {
          if (context.args.length !== 2) throw usage("botkins people merge <source-slug> <target-slug> [--kind <person|group>]");
          const res = await context.call("people.merge", [
            { kind: context.options.kind ?? "person", sourceSlug: context.args[0], targetSlug: context.args[1] },
          ]);
          if (context.json) return context.out(res);
          context.out(`Merged ${safe(res.mergedFrom)} into ${safe(res.targetSlug)}.`);
        },
      },
      forget: {
        summary: "Forget a single person or group fact by entry ID",
        usage: "botkins people forget <entry-id> [--yes]",
        options: { yes: { type: "boolean", about: "Don't ask first" } },
        async run(context) {
          if (context.args.length !== 1) throw usage("botkins people forget <entry-id> [--yes]");
          const entryId = context.args[0];
          if (!(await confirm(context, `Forget fact ${safe(entryId)}?`))) return EXIT.failed;
          const res = await context.call("people.forget", [entryId]);
          if (context.json) return context.out(res);
          context.out(`Forgot ${res.forgottenIds?.length ?? 1} fact.`);
        },
      },
      delete: {
        summary: "Delete a person or group page from the index and prompts",
        usage: "botkins people delete <slug> [--kind <person|group>] [--yes]",
        options: {
          kind: kindOption,
          yes: { type: "boolean", about: "Don't ask first" },
        },
        async run(context) {
          if (context.args.length !== 1) throw usage("botkins people delete <slug> [--kind <person|group>] [--yes]");
          const slug = context.args[0];
          const kind = context.options.kind ?? "person";
          if (!(await confirm(context, `Delete ${safe(kind)} ${safe(slug)} from your people graph and prompts?`))) {
            return EXIT.failed;
          }
          const res = await context.call("people.delete", [kind, slug]);
          if (context.json) return context.out(res);
          context.out(`Deleted ${safe(res.kind)} ${safe(res.slug)}.`);
        },
      },
      explain: {
        summary: "Explain why bots believe a person or group fact",
        usage: "botkins people explain [--id <entry-id>] [--query <text>]",
        options: {
          id: { type: "string", value: "entry-id", about: "Specific entry ID (ppl_* or grp_*)" },
          query: { type: "string", value: "text", about: "Search phrase to explain" },
        },
        async run(context) {
          if (context.args.length) throw usage("botkins people explain [--id <entry-id>] [--query <text>]");
          const res = await context.call("people.explain", [
            { id: context.options.id, query: context.options.query },
          ]);
          if (context.json) return context.out(res);
          if (!res.entries?.length) return context.out("No matching facts found.");
          for (const entry of res.entries) {
            context.out(`${safe(entry.id)}  ${safe(entry.text)}`);
            if (entry.source?.note) context.out(`  source: ${safe(entry.source.note)}`);
          }
        },
      },
    },
  },
};
