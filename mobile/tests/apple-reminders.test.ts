import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { test } from "node:test";
import type { Reminder, RemindersNative } from "../modules/botkins-reminders";

const load = createRequire(__filename);
const expo = new Module(load.resolve("expo-modules-core"));
let bridge: RemindersNative | null;
expo.exports = { requireOptionalNativeModule: (name: string) => name === "BotkinsReminders" ? bridge : null };
expo.loaded = true;
load.cache[expo.id] = expo;

const entry = load.resolve("../src/device/reminders");
const moduleEntry = load.resolve("../modules/botkins-reminders");
const reminder: Reminder = {
  id: "eventkit-item", title: "Get \"milk\"", listId: "eventkit-list", listTitle: "Groceries",
  writable: true, priority: 5, completed: false, notes: "Whole milk",
  due: "2028-02-29", recurring: false, hasAlerts: true, alertMinutes: 15,
};
const ok = <T,>(value: T) => ({ value });
const context = { deviceId: "phone", isCurrent: () => true };

function loadReminders(overrides: Partial<RemindersNative> | null = {}) {
  bridge = overrides === null ? null : {
    authorization: () => "authorized",
    requestAuthorization: async () => { throw new Error("unexpected prompt"); },
    lists: () => ok([{ id: reminder.listId, title: reminder.listTitle, writable: true, isDefault: true }]),
    reminders: async () => ok({ reminders: [reminder], more: 0 }),
    get: () => ok(reminder),
    create: () => { throw new Error("unexpected create"); },
    update: () => { throw new Error("unexpected update"); },
    remove: () => { throw new Error("unexpected delete"); },
    ...overrides,
  };
  delete load.cache[entry];
  delete load.cache[moduleEntry];
  return load(entry) as typeof import("../src/device/reminders");
}

test("only the explicit access action opens the full-access prompt", async () => {
  let status: ReturnType<RemindersNative["authorization"]> = "notDetermined";
  let prompts = 0;
  const { remindersAvailable, remindersAccess, askReminders, reminderTools } = loadReminders({
    authorization: () => status,
    requestAuthorization: async () => { prompts++; return status = "authorized"; },
  });
  assert.equal(remindersAvailable(), true);
  assert.deepEqual(await remindersAccess(), { state: "undetermined" });
  await assert.rejects(reminderTools.phone_reminder_lists({}, context), /turn on.*Botkins/i);
  assert.equal(prompts, 0);
  assert.deepEqual(await askReminders(), { state: "granted" });
  status = "denied";
  assert.deepEqual(await askReminders(), { state: "denied" });
  await assert.rejects(reminderTools.phone_reminder_get({ id: reminder.id }, context), /full access.*Settings/);
  assert.equal(prompts, 1);
  const absent = loadReminders(null);
  assert.equal(absent.remindersAvailable(), false);
  assert.equal((await absent.remindersAccess()).state, "unavailable");
});

test("reads use exact IDs and forward due bounds, status and result limits", async () => {
  const { reminderTools: tools } = loadReminders({
    get: id => id === reminder.id ? ok(reminder) : { error: "notFound" },
    reminders: async filter => {
      assert.deepEqual(filter, {
        listId: reminder.listId, query: "milk", status: "completed", limit: 200,
        from: new Date(2028, 1, 29).getTime() / 1000,
        to: new Date(2028, 2, 1).getTime() / 1000,
      });
      return ok({ reminders: [{ ...reminder, completed: true }], more: 3 });
    },
  });
  assert.deepEqual(await tools.phone_reminder_lists({ deviceId: "phone" }, context), {
    lists: [{ id: reminder.listId, title: "Groceries", writable: true, isDefault: true }],
  });
  assert.deepEqual(await tools.phone_reminder_get({ id: reminder.id }, context), { reminder });
  assert.deepEqual(await tools.phone_reminders({
    listId: reminder.listId, query: " milk ", status: "completed", limit: 300, from: "2028-02-29", to: "2028-02-29",
  }, context), { reminders: [{ ...reminder, completed: true }], more: 3 });
  await assert.rejects(tools.phone_reminder_get({ id: ` ${reminder.id}` }, context), /no reminder/i);
  await assert.rejects(tools.phone_reminders({ status: "done" }, context), /must be open/);
  await assert.rejects(tools.phone_reminders({ from: "2027-02-29T10:00Z" }, context), /valid ISO/);
  await assert.rejects(tools.phone_reminders({ list: "Groceries" }, context), /unknown argument/i);
  await assert.rejects(tools.phone_reminder_lists({ deviceId: "other-phone" }, context), /different phone/);
});

test("writes carry only provided fields, distinguish floating and timed dates, and return native readback", async () => {
  const calls: Array<Parameters<RemindersNative["create"]>[0]> = [];
  const { reminderTools: tools } = loadReminders({
    create: fields => { calls.push(fields); return ok({ ...reminder, id: "saved-id" }); },
    update: (id, fields) => { assert.equal(id, reminder.id); calls.push(fields); return ok({ ...reminder, completed: true }); },
  });
  const created = await tools.phone_reminder_create({ title: " Milk ", due: "2028-02-29", alertMinutes: 0, priority: 9 }, context);
  assert.equal(created.reminder.id, "saved-id");
  await tools.phone_reminder_create({ title: "Milk", listId: reminder.listId, due: "2028-02-29T14:03:17.125-06:30" }, context);
  const updated = await tools.phone_reminder_update({ id: reminder.id, completed: true }, context);
  assert.deepEqual(updated, { reminder: { ...reminder, completed: true } });
  await tools.phone_reminder_update({ id: reminder.id, notes: "", priority: 0, completed: false, clearDue: true, clearAlert: true }, context);
  assert.deepEqual(calls, [
    { title: "Milk", due: { year: 2028, month: 2, day: 29 }, alertMinutes: 0, priority: 9 },
    { title: "Milk", listId: reminder.listId, due: {
      year: 2028, month: 2, day: 29, hour: 14, minute: 3, second: 17, nanosecond: 125_000_000, offsetMinutes: -390,
    } },
    { completed: true },
    { notes: "", priority: 0, completed: false, clearDue: true, clearAlert: true },
  ]);
  for (const due of ["2027-02-29", "2027-02-29T14:00Z", "2028-02-29T14:00", "2028-02-29T24:00Z", "2028-02-29T14:00+03:60"]) {
    await assert.rejects(tools.phone_reminder_create({ title: "Milk", due }, context), /must be YYYY-MM-DD/);
  }
  await assert.rejects(tools.phone_reminder_create({ title: "Milk", alertMinutes: 0 }, context), /needs a due date/);
  await assert.rejects(tools.phone_reminder_create({ title: "Milk", priority: 1.5 }, context), /whole number/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, due: "2028-02-29", clearDue: true }, context), /not both/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, clearAlert: false }, context), /at least one field/);
  assert.equal(calls.length, 4);
});

test("native write refusals are explicit without leaking system errors", async () => {
  const { reminderTools: tools } = loadReminders({
    create: fields => fields.listId ? { error: "listNotFound" } : { error: "noDefault" },
    update: (_, fields) => {
      if (fields.completed) return { error: "recurring" };
      if (fields.listId) return { error: "readOnly" };
      if (fields.clearAlert) return { error: "multipleAlerts" };
      if (fields.clearDue) return { error: "readbackFailed" };
      throw new Error("Private account information");
    },
  });
  await assert.rejects(tools.phone_reminder_create({ title: "Milk", listId: "not-a-list-id" }, context), /no reminder list with that id/i);
  await assert.rejects(tools.phone_reminder_create({ title: "Milk" }, context), /no default/i);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, completed: true }, context), /repeats/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, listId: "read-only" }, context), /read-only/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, clearAlert: true }, context), /multiple time alerts/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, clearDue: true }, context), /verify.*before retrying/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, title: "Milk" }, context), { message: "Apple Reminders couldn't do that just now." });
});

test("deletion is bound to the exact confirmed title and list, and fails closed after a stale confirmation", async () => {
  let active = true;
  let changed = false;
  const removals: unknown[] = [];
  const { reminderTools: tools } = loadReminders({
    remove: (...args) => { removals.push(args); return changed ? { error: "changed" } : ok(true); },
  });
  const args = { id: reminder.id };
  const live = { ...context, isCurrent: () => active };
  await assert.rejects(tools.phone_reminder_delete(args, live), /needs confirmation/);
  await assert.rejects(tools.phone_reminder_delete(args, { ...live, confirmDelete: async () => false }), /wasn't confirmed/);
  await assert.rejects(tools.phone_reminder_delete(args, {
    ...live, confirmDelete: async () => { active = false; return true; },
  }), /request ended/);
  assert.deepEqual(removals, []);

  active = true;
  const confirmDelete = async (message: string) => {
    assert.equal(message, 'Delete reminder "Get \\"milk\\"" from list "Groceries"?');
    return true;
  };
  changed = true;
  await assert.rejects(tools.phone_reminder_delete(args, { ...live, confirmDelete }), /title or list changed/);
  changed = false;
  assert.deepEqual(await tools.phone_reminder_delete(args, { ...live, confirmDelete }), { id: reminder.id, deleted: true });
  assert.deepEqual(removals, Array.from({ length: 2 }, () => [reminder.id, reminder.title, reminder.listId, reminder.listTitle]));
});

test("a request that goes stale during fetch or just before a write cannot return or change data", async () => {
  let active = true;
  let stopWhileChecking = false;
  const { reminderTools: tools } = loadReminders({
    authorization: () => { if (stopWhileChecking) active = false; return "authorized"; },
    reminders: async () => { active = false; return ok({ reminders: [reminder], more: 0 }); },
  });
  const live = { ...context, isCurrent: () => active };
  await assert.rejects(tools.phone_reminders({}, live), /request ended/);
  active = true;
  stopWhileChecking = true;
  await assert.rejects(tools.phone_reminder_create({ title: "Milk" }, live), /request ended/);
  await assert.rejects(tools.phone_reminder_update({ id: reminder.id, title: "Milk" }, {}), /request ended/);
});
