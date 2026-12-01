// Device simulators control socket API (`botkins simulators ...`).
export function simulatorsApi({ handlers }) {
  return {
    "simulators.status": () => handlers["simulators.status"](),
    "simulators.install": () => handlers["simulators.install"](),
    "simulators.hosts": () => handlers["simulators.hosts"](),
    "simulators.list": ([options]) => handlers["simulators.list"](options ?? {}),
    "simulators.boot": ([options]) => handlers["simulators.boot"](options ?? {}),
    "simulators.shutdown": ([options]) => handlers["simulators.shutdown"](options ?? {}),
    "simulators.frame": ([options]) => handlers["simulators.frame"](options ?? {}),
    "simulators.input": ([options]) => handlers["simulators.input"](options ?? {}),
    "simulators.open": ([options]) => handlers["simulators.open"](options ?? {}),
  };
}
