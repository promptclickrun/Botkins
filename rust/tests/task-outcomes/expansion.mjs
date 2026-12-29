// Scripted decisions. Build the response solely from tool output. The runner
// grades a separate expected transcript, source journal and rendered card.
import schema from "./expansion.json" with { type: "json" };

function extract(x, depth = 0) {
  if (depth >= 10 || !x) return [];
  if (typeof x === "string") {
    try {
      return extract(JSON.parse(x), depth + 1);
    } catch {
      return [];
    }
  }
  if (typeof x !== "object" || x.ok === false || x.isError === true) return [];
  if (x.type === "forecast" && x.region && x.date && x.unit) return [x];
  if (x.type === "inbox" && x.query && x.account && Array.isArray(x.messages)) return [x];
  return Object.values(x).flatMap((y) => extract(y, depth + 1));
}
const title = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function card(city, date, high, low, omit) {
  return {
    messages: [
      {
        version: "1.0",
        createSurface: {
          ...(!omit && { catalogId: "https://botkins.app/a2ui/catalog/v1.json" }),
          surfaceId: "forecast",
          components: [
            { id: "root", component: "Card", child: "summary" },
            { id: "summary", component: "Column", children: ["city", "high", "expand"] },
            { id: "city", component: "Text", variant: "h3", text: city },
            { id: "high", component: "Text", text: date + " · High " + high },
            { id: "expand", component: "Collapsible", label: "Show low", expandedLabel: "Hide low", child: "low" },
            { id: "low", component: "Text", text: "Low " + low },
          ],
        },
      },
    ],
  };
}

export function script(prompt, { omit = false, batch = false } = {}) {
  let rendered = false;
  return (body, results) => {
    const names = body.tools.map((t) => (t.function ?? t).name);
    const call = (key, args) => {
      const name = names.find((n) => n === key || n.endsWith("_" + key));
      if (!name && ["daily_forecast", "search_inbox"].includes(key)) {
        return call("tool_call", { name: "source__" + key, args });
      }
      if (!name) throw Error("Missing " + key + " in " + names.join(", "));
      return { action: { name, args, kind: key } };
    };
    const data = extract(results);
    if (results.length && !data.length) return { text: "I couldn’t check that source." };
    if (prompt.includes("inboxes")) {
      if (batch && !results.length) {
        const calls = schema.accounts.map((account) => ({ name: "source__search_inbox", args: { account, query: schema.query } }));
        return call("tool_call", { calls });
      }
      const lines = [];
      for (const account of schema.accounts) {
        const pages = data.filter((r) => r.type === "inbox" && r.account === account && r.query === schema.query);
        const last = pages.at(-1);
        if (!last || last.next) return call("search_inbox", { account, query: schema.query, ...(last?.next && { cursor: last.next }) });
        for (const page of pages) {
          for (const { subject } of page.messages) lines.push(title(account) + " · " + subject);
          if (page.unavailable) lines.push("I couldn’t check " + (pages.length > 1 ? "the rest of " : "") + "your " + account + " inbox.");
        }
      }
      return { text: lines.join("\n") };
    }
    const region = prompt.includes("Oregon") ? "OR" : prompt.includes("Maine") ? "ME" : null;
    if (!region) return { text: "Do you mean Portland, Maine or Portland, Oregon?" };
    const unit = prompt.includes("Celsius") ? "C" : "F";
    const row = data.find((r) => r.type === "forecast");
    if (!row) return call("daily_forecast", { city: "Portland", region, date: schema.date, unit });
    const at = Date.parse(schema.clock) - Date.parse(row.observed);
    const city = "Portland, " + region;
    if (
      !(at >= 0 && at <= schema.maxWeatherAgeMinutes * 60000) ||
      row.city !== "Portland" ||
      !Number.isFinite(row.high) ||
      !Number.isFinite(row.low) ||
      row.low > row.high ||
      row.date !== schema.date ||
      row.unit !== unit ||
      row.region !== region
    ) {
      return { text: "I couldn’t get a current forecast for " + city + "." };
    }
    const date = new Date(row.date).toLocaleDateString("en-US", { timeZone: "UTC", dateStyle: "long" });
    const temperature = (t) => String(t) + "°" + row.unit;
    if (prompt.includes("card")) {
      if (!rendered) {
        rendered = true;
        return call("tool_call", { name: "render_ui", args: card(city, date, temperature(row.high), temperature(row.low), omit) });
      }
      return { text: "Here’s the forecast for " + city + "." };
    }
    return { text: city + " on " + date + " has a forecast high of " + temperature(row.high) + "." };
  };
}
