#!/usr/bin/env bash
# At the end of a job: the Botkins units' journal and the stand-in's log into logs/, and what the
# run found into the job's summary. Test data only: every key in it was made up for the run.
#
#   collect.sh <job's title>
. "$(dirname "$0")/lib.sh"
set +e
hijack_off
mkdir -p logs
sudo journalctl --no-pager -b -u 'botkins*' > logs/journal.txt 2> /dev/null
sudo journalctl --no-pager -b _SYSTEMD_USER_UNIT=botkins.service + _SYSTEMD_USER_UNIT=botkins-update.service > logs/journal-user.txt 2> /dev/null
sudo cat /home/bkapp/.config/Botkins/logs/host.log > logs/host.txt 2> /dev/null
cp "$MOVE/github.log" "$MOVE/github.out" "$MOVE/model.log" "$MOVE/findings" logs/ 2> /dev/null
{
  echo "### $1"
  if [ -s "$MOVE/findings" ]; then sed 's/^/- /' "$MOVE/findings"; else echo "No findings."; fi
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
exit 0
