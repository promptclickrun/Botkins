// A module-loader hook for generate.mjs. This worktree has no desktop/node_modules, and
// session-prompt.mjs imports "@earendil-works/pi-coding-agent" inside projectContext. The hook sends
// that one specifier to a copy of the package that is installed elsewhere (read only).
const target = process.env.BK_PI_PACKAGE_ENTRY;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@earendil-works/pi-coding-agent" && target) {
    return { url: target, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
