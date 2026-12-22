#!/bin/sh
# A stand-in for the `claude` program, for tests. It reads the one message it is given, then plays the script in $SCEN a line at a time:
#   WAIT          reads one line from its input (an answer of the host)
#   EXIT:n        ends with code n
#   ERR:text      writes text on its error output
#   SLEEP:n       waits n seconds
#   SPAWN:n       starts a helper that waits n seconds and writes its process id in $HELPER_PID
#   TRAP          ignores the request to end
#   FLOOD:n:text  writes text n times; with n = 0, until it is ended
#   anything else is written as a line of output ($CWD in it is the folder it runs in).
# Everything it receives is appended to $LOG.
exec 3<"$SCEN"
IFS= read -r first
printf '%s\n' "$first" >> "$LOG"
while IFS= read -r line <&3; do
  case "$line" in
    WAIT) IFS= read -r answer || exit 3; printf '%s\n' "$answer" >> "$LOG" ;;
    EXIT:*) exit "${line#EXIT:}" ;;
    ERR:*) printf '%s\n' "${line#ERR:}" >&2 ;;
    SLEEP:*) sleep "${line#SLEEP:}" ;;
    SPAWN:*) (trap '' TERM; sleep "${line#SPAWN:}") & printf '%s\n' "$!" > "$HELPER_PID" ;;
    TRAP) trap '' TERM ;;
    FLOOD:*) rest="${line#FLOOD:}"; count="${rest%%:*}"; text="${rest#*:}"
      if [ "$count" = 0 ]; then yes "$text"; else yes "$text" | head -n "$count"; fi ;;
    *) here=$(pwd); printf '%s\n' "$line" | sed "s|\$CWD|$here|g" ;;
  esac
done
