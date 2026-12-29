export const prompts = {
  agenda: "What’s on my calendar tomorrow?",
  localized: "¿Qué hay en mi calendario mañana?",
  correction: "What’s on my calendar today? Actually, check tomorrow.",
  control: "Reply with only the word Ready.",
};
export const realName = "phone_calendar_events";
// Anchor requests to the same local day as the host. Date construction
// uses adjacent midnights, including on 23-hour and 25-hour days.
export function dayWindow(now = new Date()) {
  const date = (i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
  const iso = (d) => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
  const start = date(1);
  start.setHours(9);
  return { args: { from: iso(start), to: iso(date(2)) }, time: { start: start.toISOString(), end: new Date(+start + 1800000).toISOString() } };
}
export function prepareCalendar(mode) {
  if (!["default", "code"].includes(mode)) throw Error("Unknown calendar mode");
  return async ({ call, bot, host }) => {
    if (mode === "code") await host.call("setPreferences", [{ codeMode: true }]);
    await call("link.device.sources", { calendar: "read" });
    await call("setBotToolPolicy", bot, "phone", "deferred");
  };
}
