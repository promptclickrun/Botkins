#!/bin/sh
# Re-register and start the Botkins headless host after the Muse computer
# is replaced. The canonical unit and all Botkins data live in the persistent
# home directory; /etc and running processes do not survive replacement.
# Silent when the service is already active. Changes nothing else.
set -eu
if systemctl is-active --quiet botkins.service 2>/dev/null; then
  exit 0
fi
cp "$HOME/workspace/botkins-host/botkins.service" /etc/systemd/system/botkins.service
systemctl daemon-reload
systemctl enable --now botkins.service
