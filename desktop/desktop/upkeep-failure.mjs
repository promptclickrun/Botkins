import { isContentFilterError } from "./providers/content-filter.mjs";
import { holdKindOf } from "./providers/failover.mjs";

// Provider messages can include the prompt. Only host-defined categories leave the call.
export const failureWords = Object.freeze({
  provider_setup: "The upkeep session could not start.",
  provider_timeout: "The upkeep model timed out.",
  provider_lost: "The upkeep session disconnected.",
  provider_limit: "The provider reached its request limit.",
  provider_access: "The provider denied access to the upkeep model.",
  provider_filtered: "The provider blocked the reply.",
  provider_failed: "The upkeep model call failed.",
  cancelled: "The upkeep call was cancelled.",
});

export function upkeepFailure(error, setup = false) {
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR") return "cancelled";
  if (isContentFilterError(error)) return "provider_filtered";
  if (error?.name === "TimeoutError" || ["BOTKINS_TURN_TIMEOUT", "ETIMEDOUT"].includes(error?.code)) return "provider_timeout";
  if (["BOTKINS_SESSION_LOST", "BOTKINS_PROVIDER_EXIT"].includes(error?.code)) return "provider_lost";
  const hold = holdKindOf(error);
  if (hold === "quota") return "provider_limit";
  if (hold === "signed_out" || Number(error?.status ?? error?.statusCode ?? error?.data?.status ?? error?.data?.statusCode) === 403) return "provider_access";
  return setup || error?.code === "UPKEEP_SETUP_FAILED" ? "provider_setup" : "provider_failed";
}

/** Marks a background run as stopped or failed, in host words only. */
export function markRunFailed(run, error, { stopped = false, setup = false } = {}) {
  run.ending = stopped ? "stopped" : "failed";
  run.status = stopped ? "Stopped" : "Failed";
  run.reason = stopped ? "cancelled" : upkeepFailure(error, setup);
  run.detail = failureWords[run.reason];
}
