# shellcheck shell=bash
# Shared by the tests of the move from the last JavaScript version to the Rust one
# (.github/workflows/move-from-0.18.2.yml). Each step of the workflow is one call of a scenario
# script, so what one step leaves for the next is in files under $MOVE.
#
# A scenario script says how the installed `botkins` is called (`bk`) before it uses the rest.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
desktop=$(cd "$here/../.." && pwd)
OLD=${OLD_VERSION:-0.18.2}
NEW=${NEW_VERSION:-0.18.3}
MOVE=${MOVE_DIR:-${RUNNER_TEMP:?RUNNER_TEMP or MOVE_DIR}/move}
# The Botkins release key, which 0.18.2 trusts.
REAL_KEY=366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E
CA=/usr/local/share/ca-certificates/botkins-move-test.crt
MODEL_PORT=47615
# The stand-in GitHub's address and port. What is sent to the address on 443 is turned to the port
# (setup.sh), so it does not matter what else is on this machine's 443.
FAKE_ADDRESS=127.0.0.2
FAKE_PORT=8443
MODEL=openai-api/botkins-test-model
case $(uname -m) in
  x86_64) ARCH=x64 SUFFIX="" ;;
  aarch64 | arm64) ARCH=arm64 SUFFIX=-arm64 ;;
  *) echo "No Botkins for $(uname -m)" >&2; exit 2 ;;
esac
# SIGNED=1: the new version is a published release with its real signature, and the old one is not
# touched at all (.github/workflows/signed-packages.yml).
SIGNED=${SIGNED:-0}
mkdir -p "$MOVE"

step() { printf '\n## %s\n' "$*"; }
say() { printf '%s\n' "$*"; }
fail() { printf '::error::%s\n' "$*"; printf 'FAILED: %s\n' "$*" >&2; exit 1; }
# Something a person would meet that is the old program's own doing, which can't be changed any more.
finding() { printf '::warning::%s\n' "$*"; printf 'FINDING: %s\n' "$*"; printf '%s\n' "$*" >> "$MOVE/findings"; }
remember() { printf '%s=%q\n' "$1" "$2" >> "$MOVE/state"; }
recall() { [ ! -f "$MOVE/state" ] || . "$MOVE/state"; }
# One value out of JSON on standard input: `json .status`.
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);const x=eval("v"+process.argv[1]);console.log(x===undefined||x===null?"":typeof x==="object"?JSON.stringify(x):x)})' "$1"; }
# within <seconds> <command…>: until it succeeds.
within() {
  local until=$((SECONDS + $1))
  shift
  until "$@"; do
    [ "$SECONDS" -lt "$until" ] || return 1
    sleep 2
  done
}

# ── The stand-in GitHub ────────────────────────────────────────────────────────────────────────

hijack_on() {
  hijack_off
  printf '%s github.com api.github.com # botkins-move\n' "$FAKE_ADDRESS" | sudo tee -a /etc/hosts > /dev/null
}
hijack_off() { sudo sed -i '/# botkins-move$/d' /etc/hosts; }

# publish 0.18.2 0.18.3:prerelease — what the stand-in GitHub has from now on.
publish() {
  local out="[" comma="" item version pre
  for item in "$@"; do
    version=${item%%:*}
    pre=false
    [ "$item" = "$version" ] || pre=true
    out+="$comma{\"version\":\"$version\",\"prerelease\":$pre}"
    comma=,
  done
  printf '%s]\n' "$out" > "$MOVE/releases/releases.json"
  say "The stand-in GitHub now has: $*"
}

# ── The one change to an installed 0.18.2 ──────────────────────────────────────────────────────

manifest() { (cd "$1" && sudo find . -type f -print0 | sudo xargs -0 sha256sum | sort -k2); }
# A helper that trusts this run's key instead of Botkins' release key: the fingerprint, and nothing else.
trust_in_helper() {
  local file=$1 key
  [ "$SIGNED" = 0 ] || { say "$file stays as it was published."; return 0; }
  key=$(cat "$MOVE/fingerprint")
  [ "$(sudo grep -c "$REAL_KEY" "$file")" = 1 ] || fail "$file does not name the release key's fingerprint exactly once."
  sudo cp "$file" "$MOVE/helper.before"
  sudo sed -i "s/$REAL_KEY/$key/" "$file"
  say "Changed in $file: $(cmp -l <(sudo cat "$MOVE/helper.before") <(sudo cat "$file") | wc -l | tr -d ' ') bytes, at byte $(cmp <(sudo cat "$MOVE/helper.before") <(sudo cat "$file") | awk '{ print $5 }' | tr -d ,). The lines that differ:"
  diff <(sudo cat "$MOVE/helper.before") <(sudo cat "$file") || true
}

# ── Using the host, however it was installed (`bk` is the scenario's own) ──────────────────────

chats() {
  local reply
  reply=$(bk chat "$1" -m "$2") || fail "$1 could not be chatted with."
  printf '%s\n' "$reply" | tail -n 3
  case $reply in *"stand-in model"*) ;; *) fail "$1 did not answer." ;; esac
}
phone() { timeout 300 node "$desktop/test/fixtures/phone.mjs" "$@"; }
# The phone that was paired on the old version comes back and chats.
phone_chats() {
  phone --pairing "$MOVE/pairing.json" --via lan --bot Nova --message "$1" > "$MOVE/phone.json" || fail "The paired phone could not chat."
  [ "$(json .chat.status < "$MOVE/phone.json")" = Completed ] || fail "The paired phone's chat did not finish: $(cat "$MOVE/phone.json")"
  say "The paired phone chatted: $(json .chat.reply < "$MOVE/phone.json")"
}
version_of() { bk status --json 2>/dev/null | json .version 2>/dev/null; }
version_is() { [ "$(version_of)" = "$1" ]; }

# What a person would have on the old version: bots, chats, a paired phone, a saved key.
fill() {
  step "A provider with a made-up key, two bots, chats, a paired phone, saved credentials and some work"
  bk providers set openai-api --base-url "http://127.0.0.1:$MODEL_PORT/v1" --api completions --model botkins-test-model=completions --yes
  printf 'made-up-provider-key' | bk providers login openai-api
  bk bots add Nova --role Editor --instructions "Be brief." --model "$MODEL"
  bk bots add Kit --role Helper --instructions "Be kind." --model "$MODEL"
  chats Nova "Said before the update"
  bk chat Nova --new -m "A second chat, about the site" > /dev/null || fail "The second chat failed."
  local url
  url=$(bk pair --json | json .url)
  phone --link "$url" --via lan --save "$MOVE/pairing.json" --name "Fixture phone" --bot Nova --message "Hello from the phone" > "$MOVE/phone.json" || fail "The phone could not pair."
  [ "$(json .chat.status < "$MOVE/phone.json")" = Completed ] || fail "The new phone's chat did not finish."
  bk devices rename "Fixture phone" "Kitchen phone"
  bk devices set-person "Kitchen phone" Sam
  printf 'made-up-token-1' | bk credentials save "Build token"
  printf 'made-up-password' | bk credentials save "Site login" --kind login --username sam --website https://example.invalid
  bk projects add --name Site --description "The site"
  bk todos add Site "Pick the colors"
  bk notes add Site "We use plain HTML" --kind decision
  bk tasks add "Write the release notes" --bot Nova --project Site
  bk routines add "Morning check" --bot Nova --prompt "Say good morning" --cadence daily --at 07:00 --yes
  bk routines pause "Morning check"
  bk wiki add About the site
  bk preferences set appearance.theme dark
  bk preferences set timezones.home Europe/Berlin
  # What happens by itself after a chat (its title, for one) ends before the host is looked at.
  sleep 20
}

# What the command line says the host holds, one file for each list. HAS_CONFIG=0: the desktop app has no config file.
snapshot() {
  local out=$MOVE/snap/$1 id
  rm -rf "$out"
  mkdir -p "$out"
  one() {
    local file=$1
    shift
    bk "$@" --json > "$out/$file.json" || fail "botkins $* failed."
  }
  one bots bots list
  one chats chats list
  for id in $(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log((Array.isArray(v)?v:v.chats).map(c=>c.id).join(" "))' "$out/chats.json"); do one "messages-$id" chats messages "$id"; done
  one devices devices list
  one credentials credentials list
  one vault vault list
  one tasks tasks list
  one routines routines list
  one projects projects list
  one todos todos list Site
  one notes notes list
  one preferences preferences show
  [ "${HAS_CONFIG:-1}" = 0 ] || one config config get
  one wiki wiki tree
  one providers providers list
  # What a provider says of its own program just now (it can't start, it wants a sign-in) is not
  # something saved: it is printed here and left out of what is compared.
  node -e 'const fs=require("fs"),f=process.argv[1],v=JSON.parse(fs.readFileSync(f));for(const p of Array.isArray(v)?v:v.providers){for(const k of ["error","message"]){if(p[k])console.log("Provider "+p.id+" says ("+k+"): "+String(p[k]).slice(0,100));delete p[k]}}fs.writeFileSync(f,JSON.stringify(v))' "$out/providers.json"
  bk wiki show about-the-site > "$out/page.txt" || fail "The wiki page could not be read."
  node -e 'const fs=require("fs");fs.writeFileSync(process.argv[2],JSON.stringify({text:fs.readFileSync(process.argv[1],"utf8")}))' "$out/page.txt" "$out/page.json"
}
# same <earlier> <later> [--added] [--hosts] [--changed <path>]
same() {
  node "$desktop/test/terminal-e2e/move-state.mjs" "$MOVE/snap/$1" "$MOVE/snap/$2" "${@:3}" || fail "The host does not hold the same after this step ($1 → $2)."
}
# What 0.18.2 changed for everybody who had not chosen: the old scenes of the thinking slider are gone, and a chat stops at the
# beginning of a finished reply. A preview made before it has the old values, so they differ there and back.
NEW_DEFAULTS=(--changed preferences.appearance.thinkingStyle --changed preferences.chatDisplay.completionPosition)
says_in_chats() { grep -rqF -- "$2" "$MOVE/snap/$1"/messages-*.json || fail "No chat shows \"$2\"."; say "The chats show \"$2\"."; }
