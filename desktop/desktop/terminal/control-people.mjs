// Owner relationships graph (people/ and groups/) control-socket calls for `botkins people`.
import { ControlError } from "./socket.mjs";

const optKind = (value, allowAll = false) => {
  if (value === undefined || value === null || value === "") return undefined;
  const k = String(value).trim().toLowerCase();
  if (k === "person" || k === "group" || (allowAll && k === "all")) return k;
  throw new ControlError('Kind must be "person" or "group".', "BAD_ARGUMENT");
};

export function peopleApi({ handlers }) {
  return {
    "people.list": ([options = {}] = []) =>
      handlers.peopleList({
        ...(optKind(options?.kind, true) && { kind: optKind(options.kind, true) }),
        ...(typeof options?.query === "string" && options.query.trim() && { query: options.query.trim() }),
      }),
    "people.show": ([ref, options = {}] = []) => {
      const slug = typeof ref === "string" ? ref.trim().toLowerCase() : "";
      if (!slug) throw new ControlError("Give a person or group slug.", "BAD_ARGUMENT");
      const kind = optKind(options?.kind) ?? "person";
      return handlers.peopleRead(kind, slug);
    },
    "people.search": ([query, options = {}] = []) =>
      handlers.peopleSearch({
        query: typeof query === "string" ? query.trim() : "",
        ...(optKind(options?.kind, true) && { kind: optKind(options.kind, true) }),
        ...(options?.limit !== undefined && { limit: Number(options.limit) }),
      }),
    "people.save": ([input = {}] = []) => handlers.peopleSave(input),
    "people.merge": ([input = {}] = []) => handlers.peopleMerge(input),
    "people.forget": ([entryId] = []) => {
      if (typeof entryId !== "string" || !entryId.trim()) {
        throw new ControlError("Give the fact entry id to forget.", "BAD_ARGUMENT");
      }
      return handlers.peopleForgetFact(entryId.trim());
    },
    "people.delete": ([kind, slug] = []) => {
      const k = optKind(kind) ?? "person";
      const s = typeof slug === "string" ? slug.trim().toLowerCase() : "";
      if (!s) throw new ControlError("Give the slug to delete.", "BAD_ARGUMENT");
      return handlers.peopleDelete(k, s);
    },
    "people.explain": ([options = {}] = []) => handlers.peopleExplain(options ?? {}),
  };
}
