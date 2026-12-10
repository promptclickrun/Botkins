#!/bin/sh
# Re-register and start the Botkins headless host after the Muse computer
# is replaced. The canonical unit and all Botkins data live in the persistent
# home directory; /etc and running processes do not survive replacement.
# Silent when the service is already active. Changes nothing else.
#
# Scope: "user" or "system" in ~/workspace/botkins-host/service-scope,
# written during setup. Without that file, a working user bus wins.
set -eu
host_dir="$HOME/workspace/botkins-host"
scope=""
if [ -f "$host_dir/service-scope" ]; then
  scope=$(tr -d ' \n' < "$host_dir/service-scope")
fi
if [ -z "$scope" ]; then
  if systemctl --user show-environment >/dev/null 2>&1; then
    scope=user
  else
    scope=system
  fi
fi
case "$scope" in
  user)
    if systemctl --user is-active --quiet botkins.service 2>/dev/null; then
      exit 0
    fi
    mkdir -p "$HOME/.config/systemd/user"
    install -m 0644 "$host_dir/botkins.service" "$HOME/.config/systemd/user/botkins.service"
    systemctl --user daemon-reload
    systemctl --user enable --now botkins.service
    ;;
  system)
    if systemctl is-active --quiet botkins.service 2>/dev/null; then
      exit 0
    fi
    # install, never cp: group-writable bits from a 2770 home must not
    # ride along into /etc.
    install -m 0644 "$host_dir/botkins.service" /etc/systemd/system/botkins.service
    systemctl daemon-reload
    systemctl enable --now botkins.service
    ;;
  *)
    echo "ensure-botkins: unknown scope '$scope' (want user or system)" >&2
    exit 1
    ;;
esac
