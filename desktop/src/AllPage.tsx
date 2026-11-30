// All: every place in the app as a tile, with one line of what is going on there. It is the side
// menu's last place. A tile that is on the menu says so; its pin puts it on the menu or takes it
// off, and so does dragging: a tile dragged onto the side menu is pinned where the line shows, a
// tile dragged among the tiles moves there (the menu's rows keep the same order), and a row of the
// menu dropped here comes off it. A right-click on a tile moves it too. The plain logic is places.ts.
import { ArrowLeft, ArrowRight, Pin, PinOff } from "lucide-react";
import { useState, type DragEvent } from "react";
import { chatsPageUnreadChats } from "./chatSections";
import { useMenu } from "./Pages";
import { PlaceIcon } from "./PlaceIcon";
import { placeDrag, usePlaceDrag } from "./placeDrag";
import { hiddenPlaces, moved, pinned, placeLabel, shifted, unpinned, type Arranged, type Place } from "./places";
import { isRoutineChat } from "../desktop/link/routine-chat.mjs";
import type { State } from "./types";
import "./all.css";

const count = (n: number, one: string, many: string, none: string) => (n === 0 ? none : n === 1 ? "1 " + one : n + " " + many);

/** What each tile says now: a count the app has, or a few plain words. What waits for the person comes first. */
export function placeLines(state: State): Record<Place, { text: string; waiting?: boolean }> {
  const tasks = (state.tasks ?? []).filter((task) => task.status !== "archived");
  const waiting = state.requests.length + tasks.filter((task) => task.status === "blocked" || (task.status === "review" && !task.reviewerBotId)).length;
  const active = tasks.filter((task) => !["done", "later", "backlog"].includes(task.status)).length;
  const unread = chatsPageUnreadChats(state.chats).length;
  const changed = (state.spaces ?? []).filter((space) => space.changed > 0).length;
  const working = Object.keys(state.streams).length;
  return {
    Home: { text: count(state.bots.filter((bot) => !bot.hidden).length, "bot", "bots", "No bots yet") },
    Today: { text: "Cards and panels from your bots" },
    Chats: { text: unread > 0 ? unread + " unread" : "All read" },
    Work: waiting > 0 ? { text: waiting === 1 ? "1 needs you" : waiting + " need you", waiting: true } : { text: working > 0 ? "Bots are working" : "Nothing waiting" },
    Projects: { text: count(state.projects?.length ?? 0, "project", "projects", "No projects yet") },
    Tasks: { text: count(active, "active", "active", "None active") },
    Routines: { text: count(state.chats.filter((chat) => !chat.archived && isRoutineChat(chat)).length, "routine", "routines", "No routines yet") },
    Spaces: { text: changed > 0 ? changed + " changed" : count(state.spaces?.length ?? 0, "space", "spaces", "No spaces yet") },
    Wiki: { text: "Pages your bots keep" },
    Market: { text: "Bots, apps and skills" },
    Activity: { text: "What your bots did" },
    Usage: { text: "Tokens, plans and limits" },
  };
}

export default function AllPage({
  state,
  places,
  go,
  arrange,
  said,
}: {
  state: State;
  /** The places this person may open. */
  places: Place[];
  go: (place: Place) => void;
  arrange: (next: Arranged, said: string) => void;
  /** What the last change to the side menu did, wherever it was made. */
  said: string;
}) {
  const sidebar = state.settings.sidebar;
  const hidden = hiddenPlaces(sidebar);
  const lines = placeLines(state);
  const dragged = usePlaceDrag();
  // A row of the side menu held over this page: dropped here, it comes off the menu.
  const taking = dragged?.from === "menu";
  const [over, setOver] = useState(false);
  // A tile held over another: where it would land, before that tile or after the last one.
  const moving = dragged?.from === "all";
  const [landing, setLanding] = useState<Place | "end">();
  const menu = useMenu();
  const say = arrange;
  const toggle = (place: Place) =>
    hidden.includes(place) ? say(pinned(sidebar, place), placeLabel(place) + " pinned to the side menu.") : say(unpinned(sidebar, place), placeLabel(place) + " taken off the side menu.");
  function drop(e: DragEvent) {
    const held = placeDrag.get();
    setOver(false);
    if (!held || held.from !== "menu" || !placeDrag.carries(e)) return;
    e.preventDefault();
    placeDrag.end();
    say(unpinned(sidebar, held.place), placeLabel(held.place) + " taken off the side menu.");
  }
  const tileTarget = (place: Place) => ({
    onDragOver: (e: DragEvent<HTMLLIElement>) => {
      const held = placeDrag.get();
      if (held?.from !== "all" || !placeDrag.carries(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      // The right half of a tile is the position after it.
      const box = e.currentTarget.getBoundingClientRect();
      const next = e.clientX <= box.left + box.width / 2 ? place : (places[places.indexOf(place) + 1] ?? "end");
      if (landing !== next) setLanding(next);
    },
    onDrop: (e: DragEvent<HTMLLIElement>) => {
      const held = placeDrag.get();
      if (held?.from !== "all" || !placeDrag.carries(e)) return;
      e.preventDefault();
      e.stopPropagation();
      const before = landing ?? place;
      setLanding(undefined);
      placeDrag.end();
      if (before === held.place || places[places.indexOf(held.place) + 1] === before || (before === "end" && places.at(-1) === held.place)) return;
      say(moved(sidebar, held.place, before === "end" ? undefined : before), placeLabel(held.place) + " moved.");
    },
  });
  const marks = (place: Place) => {
    if (!moving || dragged.place === place) return "";
    if (landing === place) return " drop-before";
    return landing === "end" && places.at(-1) === place ? " drop-after" : "";
  };
  return (
    <div
      className={"page wide all-page" + (taking ? " taking" : "") + (taking && over ? " over" : "")}
      onDragOver={(e) => {
        if (!taking || !placeDrag.carries(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (!over) setOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setOver(false);
        setLanding(undefined);
      }}
      onDrop={drop}
    >
      <header className="page-head">
        <div className="page-heading">
          <h1 className="page-title">All</h1>
          <p className="page-sub">Every place in Botkins. Keep the ones you use on your side menu.</p>
        </div>
        <span className="set-wait all-status" role="status">
          {said}
        </span>
      </header>
      <ul className="all-grid" aria-label="Every place">
        {places.map((place) => {
          const on = !hidden.includes(place);
          const line = lines[place];
          const name = placeLabel(place);
          const earlier = shifted(sidebar, place, -1, places);
          const later = shifted(sidebar, place, 1, places);
          return (
            <li
              key={place}
              className={"all-tile" + (dragged?.place === place ? " dragging" : "") + marks(place)}
              data-place={place}
              draggable
              onDragStart={(e) => placeDrag.start(e, place, "all")}
              onDragEnd={() => {
                placeDrag.end();
                setLanding(undefined);
              }}
              {...tileTarget(place)}
              onContextMenu={(e) =>
                menu.show(e, name, [
                  { label: "Move earlier", icon: ArrowLeft, disabled: !earlier, run: () => earlier && say(earlier, name + " moved earlier.") },
                  { label: "Move later", icon: ArrowRight, disabled: !later, run: () => later && say(later, name + " moved later.") },
                  "separator",
                  on
                    ? { label: "Take off menu", icon: PinOff, run: () => toggle(place) }
                    : { label: "Pin to menu", icon: Pin, run: () => toggle(place) },
                ])
              }
            >
              <button type="button" className="all-open" onClick={() => go(place)}>
                <span className="all-icon">
                  <PlaceIcon place={place} size={20} />
                </span>
                <span className="all-name">{name}</span>
                <span className={"all-line" + (line.waiting ? " waiting" : "")}>{line.text}</span>
              </button>
              <button
                type="button"
                className={"all-pin" + (on ? " on" : "")}
                aria-pressed={on}
                aria-label={on ? "Take " + name + " off the side menu" : "Pin " + name + " to the side menu"}
                title={on ? "Take off menu" : "Pin to menu"}
                onClick={() => toggle(place)}
              >
                {on ? <Pin size={14} /> : <PinOff size={14} />}
                {on && <span>On menu</span>}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="group-foot all-foot">{taking ? "Drop it here to take it off your side menu." : "Drag tiles to reorder them, or onto your side menu to pin one."}</p>
      {menu.node}
    </div>
  );
}
