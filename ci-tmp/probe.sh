set -uo pipefail
ID=app.botkins.mobile
node ci-tmp/hosts.mjs > /tmp/hosts.log 2>&1 & HOSTS=$!
xcrun simctl list runtimes -j > /tmp/runtimes.json
read -r RT TYPE < <(python3 - <<'P'
import json
best=[]
for r in json.load(open("/tmp/runtimes.json"))["runtimes"]:
    if not r["isAvailable"] or r.get("platform")!="iOS": continue
    v=tuple(int(x) for x in r["version"].split("."))
    if v<(26,4): continue
    for d in r.get("supportedDeviceTypes",[]):
        if d["productFamily"]=="iPhone": best.append((d["identifier"].endswith("-Pro"),v,d["identifier"],r["identifier"]))
b=max(best); print(b[3],b[2])
P
)
DEV=$(xcrun simctl create probe "$TYPE" "$RT") || exit 1
trap 'kill $HOSTS; xcrun simctl shutdown "$DEV"; xcrun simctl delete "$DEV"' EXIT
echo "$RT $TYPE"
xcrun simctl boot "$DEV" && xcrun simctl bootstatus "$DEV" -b >/dev/null || exit 1
run() { local name=$1 secs=$2 until=$3; shift 3
  env "$@" xcrun simctl launch --console-pty --terminate-running-process "$DEV" $ID > "/tmp/$name.log" 2>&1 & local p=$!
  for ((i = 0; i < secs; i++)); do sleep 1; grep -qE "$until" "/tmp/$name.log" && break; done
  xcrun simctl terminate "$DEV" $ID; wait $p; }
FAIL=0
for KIND in new old; do
  for TRY in 1 2 3; do
    xcrun simctl uninstall "$DEV" $ID; xcrun simctl install "$DEV" "$RUNNER_TEMP/$KIND/Botkins.app" || exit 1
    xcrun simctl privacy "$DEV" grant microphone $ID
    sqlite3 "$HOME/Library/Developer/CoreSimulator/Devices/$DEV/data/Library/TCC/TCC.db" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,flags) VALUES ('kTCCServiceSpeechRecognition','$ID',0,2,2,1,0)" || true
    curl -s "http://127.0.0.1:47799/line?mode=pass&ms=0"
    run setup-$KIND 240 "PROBE [0-9]+ (ready|setup failed)" SIMCTL_CHILD_PROBE=setup
    grep -a PROBE /tmp/setup-$KIND.log | cut -c1-1200
    grep -aq "ready true" /tmp/setup-$KIND.log && break
  done
  grep -aq "ready true" /tmp/setup-$KIND.log || { tail -c 2500 /tmp/setup-$KIND.log; tail -20 /tmp/hosts.log; FAIL=1; continue; }
  for LINE in pass:0 pass:1 pass:2 refuse:3000 refuse:6000 hang:7000 slow:700 refuse:999999999; do
    MODE=${LINE%:*}; MS=${LINE#*:}
    curl -s "http://127.0.0.1:47799/line?mode=$MODE&ms=$MS"
    echo "CASE" >> /tmp/hosts.log
    N=$(($(wc -l < /tmp/hosts.log)))
    run "$KIND-$MODE-$MS" 34 "NEVER" SIMCTL_CHILD_PROBE=open
    echo "== $KIND, main computer: $MODE $MS"
    { grep -aoE "PROBE [0-9]+ [^[:cntrl:]]*" "/tmp/$KIND-$MODE-$MS.log"; tail -n +$N /tmp/hosts.log | grep HOST; } | python3 -c '
import sys
rows=sorted((int(a),b) for _,a,b in (l.rstrip().split(" ",2) for l in sys.stdin))
t=next((a for a,b in rows if b=="OPENED"),rows[0][0] if rows else 0)
last=None
for a,b in rows:
    if b!=last: print("   %+6d ms  %s"%(a-t,b))
    last=b
'
  done
done
exit $FAIL
