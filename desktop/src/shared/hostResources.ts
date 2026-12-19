export type HostResources = {
  metrics: { cores: number; runnable: number | null; pressure: number | null };
  capacity: number;
  isolation: string;
  jobs: {
    id: string;
    botName?: string;
    chat?: string | null;
    project?: string | null;
    run?: string | null;
    descendants?: number;
    scope?: boolean;
    worktree: string | null;
    kind: string;
    state: string;
    reason?: string;
    workers: number;
    memory: number;
    cpuMs: number;
    elapsed: number;
    files?: { started: number; completed: number };
  }[];
};

export function resourceRows(view: HostResources) {
  const { cores, pressure, runnable } = view.metrics;
  const summary = [
    cores + (cores === 1 ? " CPU" : " CPUs"), view.capacity + (view.capacity === 1 ? " worker" : " workers"),
    runnable == null ? "" : runnable + " runnable",
    pressure == null ? "CPU pressure unavailable" : pressure + "% CPU pressure",
  ].filter(Boolean).join(" · ");
  const jobs = view.jobs.map(j => ({
    id: j.id,
    title: [j.botName || "Computer", j.kind === "unknown" ? "command" : j.kind, j.worktree?.slice(0, 6)].filter(Boolean).join(" · "),
    state: j.state,
    detail: [
      j.reason,
      view.isolation === "Weighted groups" && j.scope === false ? "Execution group unavailable" : "",
      j.project ? "Project " + j.project.slice(0, 6) : "",
      j.chat ? "Chat " + j.chat.slice(0, 6) : "",
      j.run ? "Run " + j.run.slice(0, 6) : "",
      j.descendants ? j.descendants + (j.descendants === 1 ? " process" : " processes") : "",
      j.workers ? j.workers + (j.workers === 1 ? " worker" : " workers") : "",
      j.files?.started ? j.files.completed + " of " + j.files.started + " files finished" : "",
      (j.elapsed / 1000).toFixed(1) + " s elapsed", (j.cpuMs / 1000).toFixed(1) + " s CPU",
      j.memory ? Math.ceil(j.memory / 1048576) + " MiB" : "",
    ].filter(Boolean).join(" · "),
  }));
  return { summary, jobs };
}
