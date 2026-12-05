// The section form on the Threads page ("chat-sections-v1"): a section's name and its rules
// ("chat-section-filters-v1"), the phone's ChatSectionEditor.tsx in the window's own dialog. It
// makes a new section (optionally with a chat filed in it), edits one, and deletes one after
// asking. A computer without rules gets the name alone, and the form says why.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Input } from "glisse";
import { Trash2 } from "lucide-react";
import type { Bot, ChatSection, State } from "./types";

import { keywordLines, keywordProblem, SECTION_NAME_MAX, sectionRulesOn, sectionSaveCalls } from "./chatSectionForm.ts";

export type SectionFormProps = {
  state: State;
  /** The section to edit; left out to make a new one. */
  section?: ChatSection;
  /** A chat to file in the new section. */
  chatId?: string;
  /** Said under the title, such as which chat moves into the new section. */
  note?: string;
  /** May the person delete it here. */
  canDelete?: boolean;
  close: () => void;
  fail: (error: unknown) => void;
  /** Asks before deleting; resolves true to go on. */
  confirmDelete: (section: ChatSection) => Promise<boolean>;
};

function AgentPicker({ bots, selected, onChange }: { bots: Bot[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  for (const id of selected) if (!names.has(id)) names.set(id, "Unavailable agent");
  return (
    <fieldset className="section-agents">
      <legend>Agents</legend>
      <label className="section-agent">
        <input type="checkbox" checked={!selected.length} onChange={() => onChange([])} />
        <span>Any agent</span>
      </label>
      {[...names].map(([id, name]) => {
        const on = selected.includes(id);
        return (
          <label key={id} className="section-agent">
            <input type="checkbox" checked={on} onChange={() => onChange(on ? selected.filter((one) => one !== id) : [...selected, id])} />
            <span>{name}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** The New section / Edit section dialog. */
export function ChatSectionForm({ state, section, chatId, note, canDelete = true, close, fail, confirmDelete }: SectionFormProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const hostId = section ? (section as ChatSection & { hostId?: string }).hostId : state.chats.find((chat) => chat.id === chatId)?.hostId ?? state.remote?.settingsHost;
  const rules = sectionRulesOn(state, hostId);
  // In the unified view, only the agents of the computer that keeps the section.
  const bots = state.bots.filter((bot) => !state.remote?.unified || !hostId || (bot.hostId ?? "local") === hostId);
  const [name, setName] = useState(section?.name ?? "");
  const [words, setWords] = useState(section?.filters?.keywords?.join("\n") ?? "");
  const [agents, setAgents] = useState<string[]>(section?.filters?.botIds ?? []);
  const [busy, setBusy] = useState(false);
  // The computer's refusal, said in the form, which stays open so the person can fix it.
  const [refused, setRefused] = useState("");
  const keywords = keywordLines(words);
  const problem = keywordProblem(keywords);
  useEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => from?.focus?.();
  }, []);
  const perform = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setRefused("");
    try {
      await work();
      close();
    } catch (error) {
      setRefused((error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
      setBusy(false);
    }
  };
  const save = () =>
    perform(async () => {
      const api = window.botkins as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      let created: unknown;
      for (const step of sectionSaveCalls({ section, name, filters: { keywords, botIds: agents }, rules, chatId })) {
        const args = step.args.map((arg) => (arg === "$created" ? created : arg));
        const answer = await api[step.call](...args);
        if (step.call === "link.chats.addSection") created = answer;
      }
    });
  const remove = async () => {
    if (!section || !(await confirmDelete(section))) return;
    void perform(() => window.botkins["link.chats.deleteSection"](section.id));
  };
  const title = section ? "Edit section" : "New section";
  return createPortal(
    <dialog
      ref={ref}
      className="ask-dialog section-dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && !problem) void save();
        }}
      >
        <h2>{title}</h2>
        {note && <p>{note}</p>}
        <label>
          Section name
          <Input autoFocus required maxLength={SECTION_NAME_MAX} value={name} onValueChange={setName} placeholder="Name" />
        </label>
        {rules ? (
          <>
            <label>
              Keywords
              <textarea
                className="section-keywords"
                rows={3}
                value={words}
                placeholder="One word or phrase per line"
                aria-invalid={!!problem}
                aria-describedby="section-keywords-hint"
                onChange={(e) => setWords(e.target.value)}
              />
              <small id="section-keywords-hint" className={problem ? "section-hint bad" : "section-hint"}>
                {problem ?? "Includes chats with any of these in the title or messages."}
              </small>
            </label>
            <AgentPicker bots={bots} selected={agents} onChange={setAgents} />
            {!!keywords.length && !!agents.length && <p className="section-hint">Chats must include a selected agent and match a keyword.</p>}
          </>
        ) : (
          <p className="section-hint">Update Botkins on that computer to add section rules.</p>
        )}
        {refused && (
          <p className="section-hint bad" role="alert">
            {refused}
          </p>
        )}
        <div className="ask-actions">
          {section && canDelete && (
            <Button variant="glass" destructive className="lg-compact section-delete" disabled={busy} onClick={() => void remove()}>
              <Trash2 size={14} /> Delete section…
            </Button>
          )}
          <span className="spacer" />
          <Button variant="glass" className="lg-compact" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="filled" className="lg-compact" disabled={busy || !name.trim() || !!problem}>
            {section ? "Save" : "Create"}
          </Button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}

type Opened = Omit<SectionFormProps, "state" | "close" | "fail" | "confirmDelete">;

/** Opens the section form from anywhere on the page: `open({ section })` to edit, `open({ chatId })` to make one and file a chat in it. */
export function useSectionForm(
  state: State,
  fail: (error: unknown) => void,
  confirmDelete: (section: ChatSection) => Promise<boolean>,
) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const node = opened && (
    <ChatSectionForm
      key={opened.section?.id ?? "new:" + (opened.chatId ?? "")}
      state={state}
      {...opened}
      fail={fail}
      confirmDelete={confirmDelete}
      close={() => setOpened(null)}
    />
  );
  return { open: (props: Opened = {}) => setOpened(props), node };
}
