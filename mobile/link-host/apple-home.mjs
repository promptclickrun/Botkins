// Only these scalar operations may cross the Link. The iPhone also checks the actual
// HomeKit service, characteristic, supported range and permissions before each write.
export const HOME_ACTIONS = ["power", "brightness", "position", "speed", "hue", "saturation", "targetTemperature"];
export const isHomeTool = name => /(?:^|[_-])phone_home_(?:list|status|control|set|run_scene)$/i.test(String(name ?? "").trim());

// Receipts can be shared with people invited after the original private turn.
export function homeReceipt(step) {
  const { input, output, progress, more, ...receipt } = step;
  return { ...receipt, label: step.name };
}
const id = value => typeof value === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
const text = value => typeof value === "string" && value.length <= 256 && !!value.trim() && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value);

export function validHomeRequest(tool, args) {
  if (tool.parameters.required.some(key => !Object.hasOwn(args, key))) return false;
  for (const [key, value] of Object.entries(args)) {
    if (key !== "deviceId" && key.endsWith("Id") && !id(value)) return false;
  }
  if (tool.level === "read") {
    return (args.limit === undefined || (Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 50)) &&
      (args.offset === undefined || (Number.isSafeInteger(args.offset) && args.offset >= 0));
  }
  if (tool.name === "phone_home_run_scene") return true;
  if (tool.name === "phone_home_control") {
    return [args.accessory, args.home, args.room].every(v => v === undefined || (text(v) && v.length <= 100)) && text(args.accessory) &&
      (args.power === undefined ? Number.isInteger(args.brightness) && args.brightness >= 0 && args.brightness <= 100
        : typeof args.power === "boolean" && args.brightness === undefined);
  }
  const { action, value } = args;
  if (tool.name !== "phone_home_set" || !HOME_ACTIONS.includes(action)) return false;
  if (action === "power") return typeof value === "boolean";
  if (!Number.isFinite(value)) return false;
  if (action === "targetTemperature") return true; // HomeKit specifies the thermostat's range.
  if ((action === "brightness" || action === "position") && !Number.isInteger(value)) return false;
  return value >= 0 && value <= (action === "hue" ? 360 : 100);
}

function requireField(ok) {
  if (!ok) throw new Error("Invalid Apple Home result.");
}

function named(item) {
  requireField(id(item?.id) && text(item.name));
  return { id: item.id, name: item.name };
}

function characteristic(input, live) {
  const { id: key, type, readable, writable, action, unit, value, error } = input;
  requireField(id(key) && text(type) && typeof readable === "boolean" && typeof writable === "boolean");
  const result = { id: key, type, readable, writable };
  if (writable && HOME_ACTIONS.includes(action)) result.action = action;
  if (text(unit)) result.unit = unit;
  for (const field of ["min", "max", "step"]) if (Number.isFinite(input[field])) result[field] = input[field];
  if (error != null) result.error = ["unreachable", "unavailable", "timeout", "failed"].includes(error) ? error : "unavailable";
  else if (live && readable && value != null) {
    requireField(typeof value === "boolean" || Number.isFinite(value) || text(value));
    result.value = value;
  }
  return result;
}

// Apply the same projection before a response leaves the phone and before the host
// delivers it. Accessory filters also restrict the surrounding catalog metadata.
export function homeView(homes, request, live) {
  const { homeId, roomId, accessoryId } = request;
  const scoped = !!(roomId || accessoryId);
  return homes.flatMap(home => {
    requireField(!homeId || home.id === homeId);
    if (scoped && !home.accessories.length) return [];
    if (!scoped && !live) return [home];
    const rooms = new Set();
    for (const accessory of home.accessories) {
      requireField((!roomId || accessory.roomId === roomId) && (!accessoryId || accessory.id === accessoryId));
      if (accessory.roomId) rooms.add(accessory.roomId);
    }
    return [{ ...home, rooms: home.rooms.filter(room => rooms.has(room.id)), scenes: [] }];
  });
}

// Allowlist the result at every level. A native diagnostic, stale value, or arbitrary
// field from the phone must not become tool output. Bind IDs to the answering phone.
export function homeReading(ask, input) {
  const { offset = 0, limit = 50 } = ask.args;
  const { homes, nextOffset } = input;
  requireField(Array.isArray(homes) && (nextOffset == null || (Number.isSafeInteger(nextOffset) && nextOffset > offset)));
  let count = 0;
  return {
    deviceId: ask.deviceId,
    ...(nextOffset != null && { nextOffset }),
    homes: homeView(homes.map(home => {
      return {
        ...named(home), rooms: home.rooms.map(named), scenes: home.scenes.map(named),
        accessories: home.accessories.map(accessory => {
          const { reachable } = accessory;
          requireField(++count <= limit && typeof reachable === "boolean" && (accessory.roomId == null || id(accessory.roomId)));
          const live = reachable && ask.tool === "phone_home_status";
          return {
            ...named(accessory), reachable, ...(accessory.roomId && { roomId: accessory.roomId }),
            services: accessory.services.map(service => {
              requireField(text(service.type));
              return { ...named(service), type: service.type, characteristics: service.characteristics.map(c => characteristic(c, live)) };
            }),
          };
        }),
      };
    }), ask.args, ask.tool === "phone_home_status"),
  };
}
