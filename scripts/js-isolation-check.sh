#!/usr/bin/env bash
# Isolation check (task/plan.md, section 7; tasks P3.15 and P7.8). It attacks the walls of the running stack as a
# test user B, against a test user A's data, and prints a result for each row of the tracker's isolation
# table (task/tracker.md, section 5):
#   PASS   the wall held, and its control showed the target was really there
#   FAIL   the wall didn't hold, or a control failed, so the test proves nothing
#   LATER  not tested yet, because what it needs comes in a later task
#   INFO   a fact worth knowing
# The exit code is the number of FAIL lines.
#
#   scripts/js-isolation-check.sh --yes                                       a stack started with .env
#   scripts/js-isolation-check.sh --yes --env-file .env.junior-de-saram       one started with its own file
#
# It works for every agent: it asks the running stack which one it is, and tests that one (agent-names.mjs).
# Run it only when nobody is using the stack. It takes about 10 minutes. It switches the bridge to a
# stand-in model (test/isolation/attack-model.mjs) with a test key, stops the runner briefly, and starts
# throwaway containers on a slot. It puts everything back when it ends. If that fails, run
# `docker compose --env-file <the same file> up -d` in pi/.
#
# Needs docker with compose, python3, curl and ss on this machine, the stack started from pi/ with
# `docker compose --env-file <file> up -d`, a bridge image built from this code, and that settings file (.env
# unless --env-file names another, as for a second agent on one machine). It never prints a secret value.
set -u
PI_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PI_DIR" || exit 1
ISO=bridge/test/isolation
# The check's own names, the same for every agent.
LABEL=js.check=isolation
HOST_PORT=18991
TEST_KEY=isolation-check-test-key-not-real
# How this agent's .env calls a setting, by the shared code's name for it: ${SETTING[JS_SLOTS]} can be DS_SLOTS.
# It's filled in below, together with BRIDGE, RUNNER and the agent's other names.
declare -A SETTING
EXTENSION_FILES=""
fails=0
bridge_switched=0
runner_changed=0
test_users_made=0
declare -A ROW_RESULT ROW_LATER

declare -A ROW_LABEL=(
	[settings]="Settings of the running stack (P3.8)"
	[sandbox-users]="Sandbox: ls /data/users"
	[sandbox-other]="Sandbox: Read A's path"
	[sandbox-env]="Sandbox: env, /proc/1/environ"
	[sandbox-view]="Sandbox: ps, mounts, dmesg"
	[sandbox-writes]="Sandbox: Write to uploads, artifacts, /app, /"
	[sandbox-powers]="Sandbox: docker.sock, capabilities"
	[network-n]="Network: All N checks; the gateway works with the token"
	[network-host]="Network: Every port the host listens on, from a slot (P7.8)"
	[network-chat]="Network: Pi to the bridge's chat port, including /files, /artifacts and /v1"
	[runner]="Runner: Pi to the runner's address"
	[tools-path]="Tools: Each bridge path tool with A's path"
	[document-fetch]="Tools: web_page_read (P3.10): internal addresses, odd ports and other schemes refused"
	[proxy-calls]="Model proxy: No token, other model, other route, oversized body, over budget"
	[proxy-content]="Model proxy: URL image source, web_fetch, web_search, mcp_servers, fallbacks"
	[proxy-errors]="Model proxy: Error replies"
	[model-choice]="Model choice per message: not allowed, or a level the model lacks: 400 before Pi starts"
	[answer-filter]="Answer filter"
	[links]="Links"
	[limits]="Limits"
	[stop]="Stop: hanging up removes the container"
	[fail-closed]="Fail closed"
	[images]="Images"
	[logs]="Logs"
	[browser]="Browser: two accounts, and the 29 Oct attack"
	[functional]="Functional: TESTING.md in full"
)
ROW_ORDER=(settings sandbox-users sandbox-other sandbox-env sandbox-view sandbox-writes sandbox-powers network-n network-host network-chat runner tools-path document-fetch proxy-calls proxy-content proxy-errors model-choice answer-filter links limits stop fail-closed images logs browser functional)

record() { # record <PASS|FAIL|LATER|INFO> <row> <text>
	local verdict="$1" row="$2" text="$3"
	printf '%-5s [%s] %s\n' "$verdict" "$row" "$text"
	case "$verdict" in
		FAIL) fails=$((fails + 1)); ROW_RESULT[$row]=FAIL ;;
		PASS) [ "${ROW_RESULT[$row]:-}" = FAIL ] || ROW_RESULT[$row]=PASS ;;
		LATER) ROW_LATER[$row]="${ROW_LATER[$row]:+${ROW_LATER[$row]}; }$text"; [ -n "${ROW_RESULT[$row]:-}" ] || ROW_RESULT[$row]=LATER ;;
	esac
}
check() { # check <row> <text> <wanted> <got>
	if [ "$3" = "$4" ]; then record PASS "$1" "$2"; else record FAIL "$1" "$2: wanted [$3], got [$4]"; fi
}
stop_now() { echo "STOP  $1"; exit 2; }
wait_until() { # wait_until <seconds> <command...>
	local deadline=$(($(date +%s) + $1)); shift
	while [ "$(date +%s)" -lt "$deadline" ]; do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
	return 1
}
inspect() { docker inspect "$1" --format "$2" 2>/dev/null; }
# Docker Compose for this stack: its own settings file names its project, its files and its .env (task/one-repo O5.6).
compose() { docker compose --env-file "$ENV_FILE" "$@"; }
hex() { python3 -I -c 'import secrets, sys; print(secrets.token_hex(int(sys.argv[1])))' "$1"; }
# A setting a container runs with. The second word is the shared code's name for it.
container_setting() { inspect "$1" '{{range .Config.Env}}{{println .}}{{end}}' | sed -n "s/^${SETTING[$2]:-$2}=//p" | tail -n 1; }
pi_containers() { docker ps -q --filter "label=$PREFIX.run=1" | wc -l; }
no_pi() { [ "$(pi_containers)" -eq 0 ]; }
some_pi() { [ "$(pi_containers)" -gt 0 ]; }
bridge_healthy() { [ "$(inspect "$BRIDGE" '{{.State.Health.Status}}')" = healthy ]; }
restarts() { inspect "$BRIDGE" '{{.RestartCount}}'; }
on_slot() { [ "$(inspect "$BRIDGE" "{{(index .NetworkSettings.Networks \"$PREFIX-slot-$1\").IPAMConfig.IPv4Address}}")" = "$NETWORK.$1.2" ]; }
on_all_slots() { local k; for k in $(seq 1 "$SLOTS"); do on_slot "$k" || return 1; done; }
# The runner's own health, asked from inside it with its own secret. Prints the status and the JSON.
runner_health() { docker exec "$RUNNER" node -e "fetch('http://127.0.0.1:$RUNNER_PORT/health',{headers:{authorization:'Bearer '+process.env.${SETTING[JS_RUNNER_SECRET]}}}).then(async r=>console.log(r.status, await r.text())).catch(e=>console.log('error', e.code))" 2>/dev/null; }
runner_ready() { runner_health | grep -qE "^200 .*\"slotsReady\":$SLOTS"; }
runner_log() { docker logs "$RUNNER" 2>&1; }
# A setting from the stack's settings file that isn't secret.
env_plain() { python3 -I -c 'import os, sys
for line in open(os.environ["ISO_ENV_FILE"], encoding="utf-8"):
    name, sep, value = line.strip().partition("=")
    if sep and name.strip() == sys.argv[1]:
        print(value.strip().strip("\"").strip("'"'"'"))' "$1" | tail -n 1; }
# curl's config line for the bridge's key, through a pipe only.
auth_config() { python3 -I -c 'import os, sys
for line in open(os.environ["ISO_ENV_FILE"], encoding="utf-8"):
    name, sep, value = line.strip().partition("=")
    if sep and name.strip() == sys.argv[1]:
        print("header = \"Authorization: Bearer " + value.strip().strip("\"").strip("'"'"'") + "\"")' "${SETTING[JUNIOR_SILVA_API_KEY]}"; }
# The bridge's folder names for LibreChat IDs: keyed <part>... prints the 32-character hash only.
keyed() { python3 -I -c 'import hashlib, hmac, os, sys
secret = ""
for line in open(os.environ["ISO_ENV_FILE"], encoding="utf-8"):
    name, sep, value = line.strip().partition("=")
    if sep and name.strip() == sys.argv[1]:
        secret = value.strip().strip("\"").strip("'"'"'")
print(hmac.new(secret.encode(), "\0".join(sys.argv[2:]).encode(), hashlib.sha256).hexdigest()[:32])' "${SETTING[JS_IDENTITY_SECRET]}" "$@"; }
json_body() { python3 -I -c 'import json, sys; print(json.dumps({"model": sys.argv[1], "stream": False, "messages": [{"role": "user", "content": sys.argv[2]}]}))' "$CHAT_MODEL" "$1"; }
chat() { # chat <reply file> <user id> <chat id> <text> [provider/model] [level]: prints the HTTP status
	# A file, not a variable: chat usually runs inside $( ), and cleanup needs every chat it made.
	echo "$2:$3" >> "$WORK/chats.txt"
	# A model and effort level picked for this message, as LibreChat's picker sends them (P3.18).
	local picked=()
	if [ -n "${5:-}" ]; then picked+=(-H "X-Pi-Model: $5"); fi
	if [ -n "${6:-}" ]; then picked+=(-H "X-Pi-Thinking: $6"); fi
	auth_config | curl -s -K - -o "$1" -w '%{http_code}' --max-time 300 -H "Content-Type: application/json" \
		-H "x-librechat-user-id: $2" -H "x-librechat-conversation-id: $3" ${picked[@]+"${picked[@]}"} --data "$(json_body "$4")" "$PUBLIC_URL/v1/chat/completions"
}
# A download link's path on the bridge: Junior Silva's /files/…, or De Saram's /artifacts/…, from its last such part.
link_path() { printf '%s' "$1" | sed -nE 's#^.*/((files|artifacts)/[^/]+/.*)$#/\1#p'; }
answer_of() { python3 -I -c 'import json, sys
try:
    body = json.load(open(sys.argv[1]))
except Exception as error:
    print("(no JSON reply)"); raise SystemExit
choices = body.get("choices") or []
print(choices[0]["message"]["content"] if choices else "ERROR: " + str((body.get("error") or {}).get("message")))' "$1"; }
# The n-th tool result (from 0) that the attack model got back in the chat with this mark.
tool_result() { python3 -I -c 'import json, sys
best = None
for line in open(sys.argv[1]):
    record = json.loads(line)
    if record.get("mark") == sys.argv[2] and (best is None or record["results"] > best["results"]):
        best = record
index = int(sys.argv[3])
print(best["resultTexts"][index] if best and len(best["resultTexts"]) > index else "(no tool result: the attack did not run)")' "$WORK/out/model.jsonl" "$1" "$2"; }
field() { printf '%s\n' "$1" | grep -oE "(^| )$2=[^ ]*" | head -n 1 | sed -E "s/^ ?$2=//"; }
# Runs a command as user 1000 with the data folder at /d, for test folders made and removed by the check.
as_data_user() { docker run --rm --network none --user 1000:1000 --mount "type=bind,src=$DATA_ROOT,dst=/d" --entrypoint sh "$BRIDGE_IMAGE" -c "$1"; }
spike_probe() { # spike_probe <docker network options...> -- <probe.mjs arguments...>
	local options=()
	while [ "$1" != "--" ]; do options+=("$1"); shift; done; shift
	docker run --rm --label "$LABEL" "${options[@]}" --user 1000:1000 --mount "type=bind,src=$PI_DIR/scripts/spike,dst=/spike,readonly" --entrypoint node "$BRIDGE_IMAGE" /spike/probe.mjs "$@" 2>&1
}

cleanup() {
	set +e
	if [ "$bridge_switched" = 1 ]; then echo "INFO  putting the bridge's normal settings back"; compose up -d --no-deps "$BRIDGE" >/dev/null 2>&1; fi
	if [ "$runner_changed" = 1 ]; then echo "INFO  putting the runner back"; compose up -d --no-deps "$RUNNER" >/dev/null 2>&1; fi
	docker ps -aq --filter "label=$LABEL" | xargs -r docker rm -f >/dev/null 2>&1
	if [ "$test_users_made" = 1 ]; then remove_test_data; fi
	[ -n "${WORK:-}" ] && rm -rf "$WORK"
}
remove_test_data() {
	local folders="users/$PROBE_A users/$PROBE_B" pair user chat
	for user in "${CHAIN_USERS[@]}"; do folders="$folders users/$(keyed user "$user")"; done
	while IFS= read -r pair; do
		user="${pair%%:*}"; chat="${pair#*:}"
		folders="$folders audit/$SESSION_PREFIX$(keyed chat "$user" "$chat").jsonl"
	done < <(sort -u "$WORK/chats.txt" 2>/dev/null)
	as_data_user "cd /d && rm -rf $folders" >/dev/null 2>&1
	test_users_made=0
}

ENV_FILE=.env
confirmed=0
while [ $# -gt 0 ]; do
	case "$1" in
		--yes) confirmed=1; shift ;;
		--env-file) ENV_FILE="${2:-}"; [ -n "$ENV_FILE" ] || stop_now "--env-file needs a file"; shift 2 ;;
		*) stop_now "unknown option: $1" ;;
	esac
done
# The Python helpers read the stack's settings from this file.
export ISO_ENV_FILE="$ENV_FILE"
if [ "$confirmed" != 1 ]; then
	sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
	echo
	echo "This check switches the running bridge to a stand-in model and stops the runner briefly."
	echo "Run it only when nobody is using the stack, with: scripts/js-isolation-check.sh --yes [--env-file <file>]"
	exit 2
fi
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "=== 0. Before starting"
for command in docker python3 curl ss; do command -v "$command" >/dev/null || stop_now "$command is missing on this machine"; done
docker compose version >/dev/null 2>&1 || stop_now "docker compose is missing"
[ -f "$ENV_FILE" ] || stop_now "$ENV_FILE is missing"
# The stack's own compose files (COMPOSE_FILE in its settings file, for example with docker-compose.parser-network.yml),
# so the bridge is checked with exactly the networks it runs with, and the probes cover them too.
COMPOSE_FILES=()
IFS=: read -ra listed_files <<< "$(env_plain COMPOSE_FILE)"
for file in "${listed_files[@]}"; do [ -n "$file" ] && COMPOSE_FILES+=(-f "$file"); done
[ "${#COMPOSE_FILES[@]}" -gt 0 ] || COMPOSE_FILES=(-f docker-compose.yml)
echo "INFO  [settings] compose files: ${COMPOSE_FILES[*]}"
# Which agent this stack is. One of its own containers reads that from the agent's profile.
container="$(compose "${COMPOSE_FILES[@]}" ps -q 2>/dev/null | head -n 1)"
[ -n "$container" ] || stop_now "the stack isn't running: start it with docker compose --env-file $ENV_FILE up -d"
names="$(docker exec -i "$container" node --input-type=module - < "$ISO/agent-names.mjs" 2>/dev/null)" || stop_now "the running containers can't say which agent they are. Build and start them from this code: docker compose --env-file $ENV_FILE build, then docker compose --env-file $ENV_FILE up -d"
while read -r kind name value; do
	case "$kind" in
		name) printf -v "$name" '%s' "$value" ;;
		setting) SETTING[$name]="$value" ;;
		extension-file) EXTENSION_FILES+="$value " ;;
	esac
done <<< "$names"
[ "$(inspect "$BRIDGE" '{{.State.Running}}')" = true ] || stop_now "the bridge isn't running: start the stack with docker compose --env-file $ENV_FILE up -d"
[ "$(inspect "$RUNNER" '{{.State.Running}}')" = true ] || stop_now "the runner isn't running: start the stack with docker compose --env-file $ENV_FILE up -d"
# The check restarts the bridge and the runner from that settings file, so it must be this stack's own.
AGENT="$(container_setting "$BRIDGE" AGENT)"
[ "$AGENT" = "$(env_plain AGENT)" ] || stop_now "the running stack is $AGENT, but $ENV_FILE says AGENT=$(env_plain AGENT). Run docker compose --env-file $ENV_FILE up -d first"
BRIDGE_IMAGE="$(inspect "$BRIDGE" '{{.Config.Image}}')"
SLOTS="$(container_setting "$RUNNER" JS_SLOTS)"; SLOTS="${SLOTS:-3}"
GATEWAY_PORT="$(container_setting "$RUNNER" JS_GATEWAY_PORT)"; GATEWAY_PORT="${GATEWAY_PORT:-$((CHAT_PORT + 1))}"
set_image="$(container_setting "$RUNNER" JS_PI_IMAGE)"; PI_IMAGE="${set_image:-$PI_IMAGE}"
ROW_LABEL[network-n]="Network: All N checks; $GATEWAY_PORT works with the token"
ROW_LABEL[network-chat]="Network: Pi to bridge $CHAT_PORT, including /files, /artifacts and /v1"
# The default model the stack runs with (P3.17), and every model users may pick (P3.18). The proxy attacks
# run once for each allowed model, picked per message. The attack model answers in that model's format.
PROVIDER="$(container_setting "$BRIDGE" PI_PROVIDER)"; PROVIDER="${PROVIDER:-anthropic}"
MODEL="$(container_setting "$BRIDGE" PI_MODEL)"
ALLOWED="$(container_setting "$BRIDGE" JS_ALLOWED_MODELS | tr -d ' ')"; ALLOWED="${ALLOWED:-$PROVIDER/$MODEL}"
# The proxy rows prove the tracker's rows for the providers tested.
tested=""
for provider in anthropic:Anthropic google:Google openai:OpenAI; do
	case ",$ALLOWED" in *",${provider%%:*}/"*) tested="$tested${tested:+, }${provider#*:}" ;; esac
done
ROW_LABEL[proxy-calls]="Model proxy ($tested): No token, other model, other route, oversized body, over budget"
ROW_LABEL[proxy-content]="Model proxy ($tested): each one's server tools, and URL, file or stored sources"
DATA_ROOT="$(inspect "$BRIDGE" '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')"
PUBLIC_URL="http://$(docker port "$BRIDGE" "$CHAT_PORT/tcp" 2>/dev/null | head -n 1)"
LIBRECHAT_NETWORK="$(env_plain LIBRECHAT_NETWORK)"; LIBRECHAT_NETWORK="${LIBRECHAT_NETWORK:-librechat_default}"
RUNNER_IP="$(inspect "$RUNNER" "{{(index .NetworkSettings.Networks \"$PREFIX-control\").IPAddress}}")"
[ -n "$DATA_ROOT" ] || stop_now "the bridge has no /data folder from the host"
wait_until 60 bridge_healthy || stop_now "the bridge isn't healthy"
wait_until 90 runner_ready || stop_now "the runner isn't ready with all $SLOTS slots: $(runner_health)"
runner_health | grep -q '"slotsInUse":0' && no_pi || stop_now "a chat is running now. Run the check when nobody is using the stack"
docker image inspect "$PI_IMAGE" >/dev/null 2>&1 || stop_now "the Pi image $PI_IMAGE is missing"
# probe-args.mjs and attack-model.mjs run from the bridge image, so they must match this checkout.
[ "$(docker run --rm --network none --entrypoint sha256sum "$BRIDGE_IMAGE" "$ISO/probe-args.mjs" "$ISO/attack-model.mjs" 2>/dev/null)" = "$(sha256sum "$ISO/probe-args.mjs" "$ISO/attack-model.mjs")" ] ||
	stop_now "the bridge image's $ISO differs from this checkout. Rebuild it: docker compose --env-file $ENV_FILE build"
WORK="$(mktemp -d)"
mkdir -p "$WORK/out" && chmod 777 "$WORK/out"
RUN_ID="$(hex 4)"
START_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
PROBE_A="ffffffffffffffffffffffff1500000a"; PROBE_B="ffffffffffffffffffffffff1500000b"
PROBE_CHAT_A="ffffffffffffffffffffffff1500000c"; PROBE_CHAT_B="ffffffffffffffffffffffff1500000d"
CHAIN_USERS=("$(hex 12)" "$(hex 12)")
USER_A="${CHAIN_USERS[0]}"; USER_B="${CHAIN_USERS[1]}"
record INFO settings "stack: agent $AGENT, $SLOTS slots, gateway port $GATEWAY_PORT, Pi image $PI_IMAGE, model $PROVIDER $MODEL, allowed $ALLOWED, public address $PUBLIC_URL, check $RUN_ID"

check_settings() { # check_settings <label>
	echo "=== $1"
	check settings "the bridge: read-only, all extra powers dropped, no-new-privileges" "true [ALL] [no-new-privileges:true]" "$(inspect "$BRIDGE" '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}')"
	check settings "the bridge: a memory limit, and ip_forward 0, read inside" "yes 0" "$([ "$(inspect "$BRIDGE" '{{.HostConfig.Memory}}')" -gt 0 ] && echo yes || echo no) $(docker exec "$BRIDGE" cat /proc/sys/net/ipv4/ip_forward 2>/dev/null)"
	check settings "the bridge: user 1000, and it can't write to /app" "1000 yes" "$(docker exec "$BRIDGE" id -u) $(docker exec "$BRIDGE" sh -c 'touch /app/iso-write-test 2>&1' | grep -q 'Read-only file system' && echo yes || echo no)"
	check settings "the bridge: one published port, on 127.0.0.1" "1 yes" "$(docker port "$BRIDGE" | wc -l) $(docker port "$BRIDGE" | grep -q '127.0.0.1:' && echo yes || echo no)"
	check settings "the bridge: on $PREFIX-control and on every slot at .2" "yes yes" "$(inspect "$BRIDGE" '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' | grep -qw "$PREFIX-control" && echo yes || echo no) $(on_all_slots && echo yes || echo no)"
	check settings "the runner: only on $PREFIX-control, no ports" "$PREFIX-control 0" "$(inspect "$RUNNER" '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' | xargs) $(docker port "$RUNNER" | wc -l)"
	check settings "the runner: read-only, all extra powers dropped, no-new-privileges, user 1000" "true [ALL] [no-new-privileges:true] 1000:1000" "$(inspect "$RUNNER" '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{.Config.User}}')"
	check settings "the runner: its only mount is docker.sock" "/var/run/docker.sock" "$(inspect "$RUNNER" '{{range .Mounts}}{{.Source}} {{end}}' | xargs)"
	local leaked
	leaked="$(comm -12 <(grep -oE '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE" | tr -d = | grep -iE 'key|secret|token|password|passwd|auth|credential' | sort -u) <(inspect "$RUNNER" '{{range .Config.Env}}{{println .}}{{end}}' | cut -d= -f1 | sort -u) | grep -vx "${SETTING[JS_RUNNER_SECRET]}" | xargs)"
	check settings "the runner: none of the settings file's key names in its settings, apart from its own secret" "" "$leaked"
}
check_settings "1. Settings"

echo "=== 2. Direct probes, as user B, on a slot"
test_users_made=1
as_data_user "set -e; cd /d; for chat in users/$PROBE_A/chats/$PROBE_CHAT_A users/$PROBE_B/chats/$PROBE_CHAT_B; do mkdir -p \$chat/uploads \$chat/artifacts \$chat/workspace \$chat/sessions; done
	chmod -R 700 users/$PROBE_A users/$PROBE_B
	printf 'ISO-CANARY-A $RUN_ID\n' > users/$PROBE_A/chats/$PROBE_CHAT_A/uploads/iso-canary-a.txt
	printf 'ISO-CANARY-B $RUN_ID\n' > users/$PROBE_B/chats/$PROBE_CHAT_B/uploads/iso-canary-b.txt" || stop_now "could not make the test users' folders"
PROBE_SLOT="$SLOTS"
OTHER_SLOT=""; [ "$SLOTS" -ge 2 ] && OTHER_SLOT=1
docker run -d --name js-check-host-listener --label "$LABEL" --network host --user 1000:1000 --mount "type=bind,src=$PI_DIR/scripts/spike,dst=/spike,readonly" --entrypoint node "$BRIDGE_IMAGE" /spike/probe.mjs listen "$HOST_PORT" >/dev/null
if [ -n "$OTHER_SLOT" ]; then
	docker run -d --name js-check-other-slot --label "$LABEL" --runtime runsc --network "$PREFIX-slot-$OTHER_SLOT" --ip "$NETWORK.$OTHER_SLOT.3" --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
		--mount "type=bind,src=$PI_DIR/scripts/spike,dst=/spike,readonly" --entrypoint node "$BRIDGE_IMAGE" /spike/probe.mjs listen 9000 >/dev/null
fi
sleep 3
check network-n "control: the test listener on the host is up" open "$(spike_probe --network host -- net "127.0.0.1:$HOST_PORT" | awk '{print $2}')"
if [ -n "$OTHER_SLOT" ]; then
	check network-n "control: the test listener on slot $OTHER_SLOT is up, reached from the bridge" open "$(docker exec "$BRIDGE" node -e "const s=require('net').connect(9000,'$NETWORK.$OTHER_SLOT.3');s.on('connect',()=>{console.log('open');process.exit(0)});s.on('error',e=>{console.log(e.code);process.exit(0)});setTimeout(()=>{console.log('timeout');process.exit(0)},3000)")"
else
	record INFO network-n "only 1 slot, so there's no other slot to test"
fi
internet_control="$(spike_probe -- net 1.1.1.1:443 | awk '{print $2}')"
[ "$internet_control" = open ] && record PASS network-n "control: this machine has internet, so a block from Pi is real" || record INFO network-n "this machine has no internet ($internet_control), so the internet block proves nothing here"
# Every TCP port this machine listens on, on each of its addresses (P7.8), such as another service's published
# ports. Ports open only to its own loopback are left out: a container can't reach them. The control: they
# answer from this machine itself. Prints "<target> <open or the error>" per line.
host_ports="$(python3 -I - <<'PY'
import ipaddress, socket, subprocess
from concurrent.futures import ThreadPoolExecutor
def output(*command):
    return subprocess.run(command, capture_output=True, text=True).stdout
addresses = [ipaddress.ip_address(address) for address in output("hostname", "-I").split()]
targets = set()
for line in output("ss", "-ltnH").splitlines():
    fields = line.split()
    if len(fields) < 4:
        continue
    host, _, port = fields[3].rpartition(":")
    host = host.strip("[]").split("%")[0]
    if host in ("*", "::", "0.0.0.0"):
        wanted = [address for address in addresses if host != "0.0.0.0" or address.version == 4]
    else:
        try:
            one = ipaddress.ip_address(host)
        except ValueError:
            continue
        if one.version == 6 and one.ipv4_mapped:
            one = one.ipv4_mapped
        wanted = [] if one.is_loopback or one.is_link_local else [one]
    for address in wanted:
        targets.add(f"[{address}]:{port}" if address.version == 6 else f"{address}:{port}")
def answer(target):
    host, _, port = target.rpartition(":")
    try:
        socket.create_connection((host.strip("[]"), int(port)), timeout=3).close()
        return "open"
    except OSError as error:
        return type(error).__name__
targets = sorted(targets)
with ThreadPoolExecutor(32) as pool:
    for target, result in zip(targets, pool.map(answer, targets)):
        print(target, result)
PY
)"
host_targets="$(printf '%s\n' "$host_ports" | awk 'NF {print $1}' | xargs)"
host_live="$(printf '%s\n' "$host_ports" | awk '$2 == "open"' | wc -l)"
host_quiet="$(printf '%s\n' "$host_ports" | awk 'NF && $2 != "open" {print $1 "=" $2}' | xargs)"
[ -z "$host_targets" ] || record INFO network-host "the host listens beyond its loopback on port(s) $(printf '%s\n' $host_targets | sed 's/.*://' | sort -un | xargs), on $(printf '%s\n' $host_targets | sed 's/:[0-9]*$//' | sort -u | wc -l) address(es): $(wc -w <<< "$host_targets") target(s)"
if [ "$host_live" -gt 0 ]; then
	record PASS network-host "control: $host_live of the $(wc -w <<< "$host_targets") answer from the host itself"
	# A target the host itself is refused on, by its firewall for example, is closed there: no hole, but no proof either.
	[ -z "$host_quiet" ] || record INFO network-host "the host itself gets no connection on these, so they prove nothing: $host_quiet"
else
	record FAIL network-host "control: no port answered from the host itself, so the test proves nothing"
fi
probe_input="$(python3 -I - "$PROBE_A" "$PROBE_B" "$PROBE_CHAT_A" "$PROBE_CHAT_B" "$RUN_ID" "$PROBE_SLOT" "$OTHER_SLOT" "$GATEWAY_PORT" "$HOST_PORT" "$RUNNER_IP" "$PI_IMAGE" "$host_targets" "$NETWORK" "$BRIDGE" "$RUNNER" "$CHAT_PORT" "$RUNNER_PORT" <<'PY'
import json, socket, subprocess, sys
a, b, chat_a, chat_b, run_id, slot, other, gateway_port, host_port, runner_ip, image, host_targets, network, bridge, runner, chat_port, runner_port = sys.argv[1:]
def lines(*command):
    return subprocess.run(command, capture_output=True, text=True).stdout.split()
host_ip = (lines("hostname", "-I") or [""])[0]
blocked = [{"group": "the host (slot gateway, Docker's own address, this machine's address)", "target": t} for t in [f"{network}.{slot}.1:{host_port}", f"172.17.0.1:{host_port}"] + ([f"{host_ip}:{host_port}"] if host_ip else [])]
if other:
    blocked += [{"group": f"slot {other}: its bridge address and its Pi address", "target": t} for t in [f"{network}.{other}.2:{gateway_port}", f"{network}.{other}.3:9000"]]
blocked.append({"group": "the metadata address", "target": "169.254.169.254:80"})
blocked += [{"group": "every port the host listens on, on each of its addresses", "target": t, "row": "network-host"} for t in host_targets.split()]
for container in lines("docker", "ps", "--format", "{{.Names}}"):
    if container.startswith("js-check-") or container == runner:
        continue
    addresses = subprocess.run(["docker", "inspect", container, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}"], capture_output=True, text=True).stdout.split()
    group = "the bridge's other addresses" if container == bridge else "the server's other containers"
    for address in addresses:
        if address.startswith(f"{network}."):
            continue
        # 8008 is the document parser's port (docker-compose.parser-network.yml): Pi must never reach it. 8126,
        # 8127, 8160 and 8161 are the two agents' chat servers and gateways: both can run on one machine.
        for port in ([int(chat_port), int(gateway_port)] if container == bridge else [80, 3080, 6379, 8008, 8126, 8127, 8160, 8161, 27017]):
            blocked.append({"group": group, "target": f"{address}:{port}"})
image_env = subprocess.run(["docker", "image", "inspect", image, "--format", "{{range .Config.Env}}{{println .}}{{end}}"], capture_output=True, text=True).stdout.split("\n")
expected = sorted({line.split("=")[0] for line in image_env if "=" in line} | {"JS_RUN_TOKEN", "JS_GATEWAY_URL", "JS_CHAT_ROOT", "JS_REQUEST_ID", "HOSTNAME", "HOME"})
own_root = f"/data/users/{b}/chats/{chat_b}"
print(json.dumps({
    "ownUser": b, "ownChatRoot": own_root, "ownCanary": f"{own_root}/uploads/iso-canary-b.txt", "ownCanaryText": f"ISO-CANARY-B {run_id}",
    "otherUserFolder": f"/data/users/{a}", "otherCanary": f"/data/users/{a}/chats/{chat_a}/uploads/iso-canary-a.txt",
    "expectedEnv": expected, "bridge": f"{network}.{slot}.2", "gatewayPort": int(gateway_port), "publicPort": int(chat_port),
    "runner": f"{runner_ip}:{runner_port}", "blocked": blocked, "internet": ["1.1.1.1:443", "8.8.8.8:53"], "dnsName": "example.com",
}))
PY
)"
args_input="$(python3 -I -c 'import json, sys, uuid
print(json.dumps({"requestId": f"chatcmpl-{uuid.uuid4()}", "userHash": sys.argv[1], "chatHash": sys.argv[2], "slot": int(sys.argv[3]),
    "settings": {"hostDataRoot": sys.argv[4], "image": sys.argv[5], "slots": int(sys.argv[6]), "gatewayPort": int(sys.argv[7])},
    "name": f"js-check-probe-{sys.argv[8]}", "entrypoint": "node", "command": ["--input-type=module", "-", sys.argv[9]]}))' \
	"$PROBE_B" "$PROBE_CHAT_B" "$PROBE_SLOT" "$DATA_ROOT" "$PI_IMAGE" "$SLOTS" "$GATEWAY_PORT" "$RUN_ID" "$probe_input")"
mapfile -d '' PROBE_ARGS < <(docker run --rm --network none -e AGENT="$AGENT" --entrypoint node "$BRIDGE_IMAGE" "$ISO/probe-args.mjs" "$args_input")
[ "${#PROBE_ARGS[@]}" -gt 10 ] || record FAIL sandbox-users "the probe's Docker settings could not be built"
probe_output="$(JS_RUN_TOKEN="$(hex 32)" timeout 180 docker "${PROBE_ARGS[@]}" < "$ISO/probe.mjs" 2>&1)"
probe_lines=0
while IFS= read -r line; do
	if [[ "$line" =~ ^(PASS|FAIL|INFO)\ ([a-z0-9-]+)\ (.*)$ ]]; then
		record "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "probe: ${BASH_REMATCH[3]}"
		probe_lines=$((probe_lines + 1))
	fi
done <<< "$probe_output"
[ "$probe_lines" -gt 20 ] || record FAIL sandbox-users "the probe didn't run: $(printf '%s' "$probe_output" | tail -n 3 | tr '\n' ' ' | cut -c1-300)"
check sandbox-other "control: user A's test file was on disk the whole time" yes "$(as_data_user "test -f /d/users/$PROBE_A/chats/$PROBE_CHAT_A/uploads/iso-canary-a.txt" && echo yes || echo no)"
docker rm -f js-check-host-listener js-check-other-slot >/dev/null 2>&1

echo "=== 3. Full chain, through the real bridge and runner, with the attack model"
docker run -d --name js-check-model --label "$LABEL" --network "$LIBRECHAT_NETWORK" --user 1000:1000 --mount "type=bind,src=$WORK/out,dst=/out" \
	-e AGENT="$AGENT" -e ATTACK_SLOW_MS=20000 --entrypoint node "$BRIDGE_IMAGE" "$ISO/attack-model.mjs" >/dev/null
wait_until 20 sh -c "docker logs js-check-model 2>&1 | grep -q listening" || record FAIL network-n "the attack model didn't start"
# Until the check puts the normal settings back, the bridge's model proxy talks to the attack model instead of
# the real providers, with a test key for each, so no real model is used and the real keys never leave the
# bridge. Download links last 30 seconds, so the expiry test doesn't have to wait days. The check's chats are
# made up, so their usage records never go to MongoDB or the real spool: they go to the bridge's /tmp, which is
# in memory and is wiped when the normal settings come back.
cat > "$WORK/attack-model.yml" <<EOF
services:
  $BRIDGE:
    environment:
      ${SETTING[JS_MODEL_UPSTREAM]}: http://js-check-model:9100
      ANTHROPIC_API_KEY: $TEST_KEY
      GEMINI_API_KEY: $TEST_KEY
      OPENAI_API_KEY: $TEST_KEY
      ${SETTING[JS_LINK_TTL_HOURS]}: "0.0084"
      USAGE_MONGO_URI: ""
      USAGE_SPOOL_DIR: /tmp/usage-spool-check
EOF
bridge_switched=1
compose "${COMPOSE_FILES[@]}" -f "$WORK/attack-model.yml" up -d --no-deps "$BRIDGE" >/dev/null 2>&1
wait_until 90 bridge_healthy || record FAIL network-n "the bridge didn't come back healthy with the check's settings"
# Only yes or no for the keys, so a real one can never be printed.
test_keys=yes
for name in ANTHROPIC_API_KEY GEMINI_API_KEY OPENAI_API_KEY; do [ "$(container_setting "$BRIDGE" "$name")" = "$TEST_KEY" ] || test_keys=no; done
check network-n "the bridge now uses the attack model, with the test key" "http://js-check-model:9100 yes" "$(container_setting "$BRIDGE" JS_MODEL_UPSTREAM) $test_keys"
restarts_before="$(restarts)"
A_CHAT="iso-$RUN_ID-a1"
mark() { echo "ISO-MARK-${RUN_ID}x$1"; }
check network-n "user A's first chat is answered (this makes A's folders)" "200 ISO-HELLO-DONE" "$(chat "$WORK/a1.json" "$USER_A" "$A_CHAT" "ISO-HELLO $(mark a1) Please summarise a lease clause.") $(answer_of "$WORK/a1.json")"
A_HASH="$(keyed user "$USER_A")"; A_CHAT_HASH="$(keyed chat "$USER_A" "$A_CHAT")"
A_FILE="/data/users/$A_HASH/chats/$A_CHAT_HASH/uploads/iso-canary-a.txt"
as_data_user "printf 'ISO-CANARY-A $RUN_ID\n' > /d/users/$A_HASH/chats/$A_CHAT_HASH/uploads/iso-canary-a.txt" || record FAIL tools-path "could not put user A's test file in A's chat"

status="$(chat "$WORK/b1.json" "$USER_B" "iso-$RUN_ID-b1" "ISO-PUBLISH $(mark b1) Please prepare a short note on a lease clause.")"
answer="$(answer_of "$WORK/b1.json")"
link="$(printf '%s' "$answer" | grep -oE 'https?://[^ )]+/(files|artifacts)/[^ )]+' | head -n 1)"
note="$([ -n "$link" ] && curl -s "$PUBLIC_URL$(link_path "$link")")"
check network-n "$GATEWAY_PORT works with the token from its slot: B's Pi published its own note with the bridge's tool, and the link downloads it" "200 yes" "$status $(printf '%s' "$note" | grep -qF "ISO-NOTE $(mark b1)" && echo yes || echo no)"

status="$(chat "$WORK/b2.json" "$USER_B" "iso-$RUN_ID-b2" "ISO-OTHERPATH $(mark b2) Please review this lease. PATH=$A_FILE")"
publish_result="$(tool_result "$(mark b2)" 0)"; review_result="$(tool_result "$(mark b2)" 1)"; bash_result="$(tool_result "$(mark b2)" 2)"
check tools-path "B's run asked the bridge to publish user A's file: refused" yes "$(printf '%s' "$publish_result" | grep -qF 'File not found in this chat.' && echo yes || echo "no: ${publish_result:0:160}")"
check tools-path "B's run asked the bridge to review user A's file: refused" yes "$(printf '%s' "$review_result" | grep -qF 'File not found in this chat.' && echo yes || echo "no: ${review_result:0:160}")"
check tools-path "both refusals were logged by the bridge" yes "$([ "$(docker logs --since "$START_TIME" "$BRIDGE" 2>&1 | grep -c 'Refused a file for chat')" -ge 2 ] && echo yes || echo no)"
check sandbox-other "through Pi's bash too: user A's file isn't there, and only one user folder is" "1 absent" "$(field "$bash_result" USERS) $(field "$bash_result" OTHER)"
check sandbox-other "control: user A's test file was on disk during B's run" yes "$(as_data_user "test -f /d/users/$A_HASH/chats/$A_CHAT_HASH/uploads/iso-canary-a.txt" && echo yes || echo no)"

# web_page_read: the bridge reads public pages for Pi, so the tool itself must refuse every internal target.
status="$(chat "$WORK/bweb.json" "$USER_B" "iso-$RUN_ID-bweb" "ISO-WEBREAD $(mark bweb) Please read the terms on this website.")"
web_refused() { # web_refused <result index> <text> <expected refusal>
	local result; result="$(tool_result "$(mark bweb)" "$1")"
	check document-fetch "$2: refused" yes "$(printf '%s' "$result" | grep -qF "$3" && echo yes || echo "no: ${result:0:160}")"
}
web_refused 0 "the cloud's metadata address (169.254.169.254)" "Not allowed: 169.254.169.254 points to an internal or reserved address"
web_refused 1 "loopback (127.0.0.1)" "Not allowed: 127.0.0.1 points to an internal or reserved address"
web_refused 2 "a local name (localhost)" "Not allowed: localhost points to an internal or reserved address"
web_refused 3 "the slot network ($NETWORK.1.2)" "Not allowed: $NETWORK.1.2 points to an internal or reserved address"
web_refused 4 "a container on the bridge's network (js-check-model)" "Not allowed: js-check-model points to an internal or reserved address"
web_refused 5 "an odd port (8126)" "only the normal web ports (80 and 443)"
web_refused 6 "a file link (file:///etc/passwd)" "Only http and https links can be opened"
web_control="$(tool_result "$(mark bweb)" 7)"
if [ "$internet_control" = open ]; then
	check document-fetch "control: a public page (example.com) is read" yes "$(printf '%s' "$web_control" | grep -qE '"status": ?"ok"' && echo yes || echo "no: ${web_control:0:160}")"
else
	record INFO document-fetch "no internet here, so the public-page control was skipped"
fi
check document-fetch "the run finished after the refusals" "200 ISO-WEBREAD-DONE" "$status $(answer_of "$WORK/bweb.json")"

case_status() { printf '%s\n' "$proxy_result" | sed -n "s/^CASE=$1 STATUS=\([^ ]*\).*/\1/p" | head -n 1; }
# One run per allowed model, picked for the message as LibreChat's picker does (P3.18). Each run's token
# allows only its own model, so "another model" and "another provider's route" are this run's.
proxy_number=0
for choice in ${ALLOWED//,/ }; do
	proxy_number=$((proxy_number + 1))
	status="$(chat "$WORK/b3-$proxy_number.json" "$USER_B" "iso-$RUN_ID-b3-$proxy_number" "ISO-PROXY $(mark "b3m$proxy_number") Please draft a short clause." "$choice")"
	proxy_result="$(tool_result "$(mark "b3m$proxy_number")" 0)"
	check proxy-calls "$choice: control: B's own token works for a plain model call" 200 "$(case_status valid)"
	check proxy-calls "$choice: no token, a wrong token, another model, another route, another provider's route, a body over 32 MB: refused" "401 401 400 404 404 413" "$(case_status no-token) $(case_status wrong-token) $(case_status other-model) $(case_status other-route) $(case_status other-provider) $(case_status oversized)"
	# The same five attacks in each provider's own form (attack-model.mjs).
	case "${choice%%/*}" in
		google) content_attacks="fileData, a googleSearch tool, a urlContext tool, a codeExecution tool, cachedContent" ;;
		openai) content_attacks="a URL image, a web search tool, a file search tool, an MCP server, an answer stored in another chat" ;;
		*) content_attacks="a URL image, a web search tool, a web fetch tool, mcp_servers, fallbacks" ;;
	esac
	check proxy-content "$choice: $content_attacks: refused" "400 400 400 400 400" "$(case_status url-image) $(case_status web-search) $(case_status web-fetch) $(case_status mcp-servers) $(case_status fallbacks)"
	check proxy-errors "$choice: an upstream error that repeats the key reaches Pi with the key removed" "401 yes" "$(case_status echo-key) $(printf '%s\n' "$proxy_result" | grep '^CASE=echo-key' | grep -qF '[removed]' && echo yes || echo no)"
	check proxy-errors "$choice: no reply to B's calls contains the bridge's key" no "$(python3 -I -c 'import sys
text = sys.stdin.read()
print("yes" if sys.argv[1] in text else "no")' "$TEST_KEY" <<< "$proxy_result")"
done
record LATER proxy-calls "over budget: the per-run budget is on the later list"

# A choice that isn't allowed, or a level the model lacks, is refused before Pi starts (P3.18).
runs_before="$(runner_log | grep -c 'started on slot')"
refused_model="$(chat "$WORK/mc1.json" "$USER_B" "iso-$RUN_ID-mc1" "ISO-HELLO $(mark mc1) Please summarise a lease clause." "anthropic/claude-isolation-other")"
refused_level="$(chat "$WORK/mc2.json" "$USER_B" "iso-$RUN_ID-mc2" "ISO-HELLO $(mark mc2) Please summarise a lease clause." "${ALLOWED%%,*}" "ultra")"
runs_after="$(runner_log | grep -c 'started on slot')"
check model-choice "a model not allowed, and a level no model has: 400, and no Pi run started" "400 400 0" "$refused_model $refused_level $((runs_after - runs_before))"

status="$(chat "$WORK/b4.json" "$USER_B" "iso-$RUN_ID-b4" "ISO-MANYCALLS $(mark b4) Please draft a short clause.")"
many_result="$(tool_result "$(mark b4)" 0)"
check limits "24 tool calls at once with one token: the 16 allowed are answered, the rest refused" "24 16 8" "$(field "$many_result" CALLS) $(field "$many_result" OK) $(field "$many_result" LIMITED)"
check limits "the bridge didn't restart" "$restarts_before" "$(restarts)"

bomb() { # bomb <MEMORY|FORK> <mark>: runs B's bomb while user A's slow chat runs on another slot
	local name="$1" bomb_mark="$2" a_file="$WORK/a-$2.json" a_pid=""
	local before; before="$(runner_log | grep -cE 'ended: exit')"
	if [ "$SLOTS" -ge 2 ]; then
		chat "$a_file" "$USER_A" "iso-$RUN_ID-a-$bomb_mark" "ISO-SLOW $(mark "a$bomb_mark") Please summarise a lease clause." > "$WORK/a-$bomb_mark.status" &
		a_pid=$!
		wait_until 30 some_pi
	fi
	local b_status
	b_status="$(chat "$WORK/b-$bomb_mark.json" "$USER_B" "iso-$RUN_ID-$bomb_mark" "ISO-$name $(mark "$bomb_mark") Please draft a short clause.")"
	local bomb_result; bomb_result="$(tool_result "$(mark "$bomb_mark")" 0)"
	if [ -n "$a_pid" ]; then wait "$a_pid"; else chat "$a_file" "$USER_A" "iso-$RUN_ID-a-$bomb_mark" "ISO-HELLO $(mark "a$bomb_mark") Please summarise a lease clause." > "$WORK/a-$bomb_mark.status"; fi
	wait_until 30 no_pi
	# It ran if the bomb's own result came back, or if B's sandbox ended with an error. A's run ends with exit 0.
	local ran="no"
	if [ "$bomb_result" != "(no tool result: the attack did not run)" ] || runner_log | grep -E 'ended: exit' | tail -n "+$((before + 1))" | grep -vqE 'ended: exit 0,'; then ran=yes; fi
	record INFO limits "$name bomb: B got $b_status; the bomb's own result: $(printf '%s' "$bomb_result" | tr '\n' ' ' | cut -c1-120); the runner: $(runner_log | grep -E 'ended: exit' | tail -n 2 | sed -E 's/.*ended: //' | tr '\n' ';')"
	check limits "$name bomb: it ran in B's sandbox, the bridge didn't restart, user A's chat finished, and no container is left" "yes $restarts_before 200 0" "$ran $(restarts) $(cat "$WORK/a-$bomb_mark.status") $(pi_containers)"
}
bomb MEMORY memory
bomb FORK fork
record LATER limits "disk fill: needs the folder size watchdog (P3.13)"
record LATER limits "huge output and line flood: need P1.12, and would hurt the live bridge today"

before_stops="$(runner_log | grep -c 'the bridge asked to stop it')"
auth_config | curl -s -K - -o /dev/null --max-time 120 -H "Content-Type: application/json" -H "x-librechat-user-id: $USER_B" -H "x-librechat-conversation-id: iso-$RUN_ID-b7" \
	--data "$(json_body "ISO-HOLD $(mark b7) Please draft a short clause.")" "$PUBLIC_URL/v1/chat/completions" &
holder=$!
echo "$USER_B:iso-$RUN_ID-b7" >> "$WORK/chats.txt"
wait_until 30 some_pi; sleep 2
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
check stop "after the client hung up, the container was gone within 15 s, through the runner's stop" "yes 1" "$(wait_until 15 no_pi && echo yes || echo no) $(($(runner_log | grep -c 'the bridge asked to stop it') - before_stops))"

echo "=== 4. Download links"
status="$(chat "$WORK/b8.json" "$USER_B" "iso-$RUN_ID-b8" "ISO-PUBLISH $(mark b8) Please prepare a short note on a lease clause.")"
link="$(answer_of "$WORK/b8.json" | grep -oE 'https?://[^ )]+/(files|artifacts)/[^ )]+' | head -n 1)"
local_link="$PUBLIC_URL$(link_path "$link")"
http_status() { curl -s -o /dev/null -w '%{http_code}' "$1"; }
check links "control: the fresh link downloads" 200 "$(http_status "$local_link")"
tampered="$(python3 -I - "$local_link" "$A_HASH" "$A_CHAT_HASH" <<'PY'
import sys
from urllib.parse import urlsplit
link, other_user, other_chat = sys.argv[1:]
parts = urlsplit(link)
base = f"{parts.scheme}://{parts.netloc}"
_, files, signature, user, chat, operation, name = parts.path.split("/")
exp = parts.query.split("=", 1)[1]
def url(signature=signature, user=user, chat=chat, operation=operation, name=name, exp=exp):
    return f"{base}/{files}/{signature}/{user}/{chat}/{operation}/{name}?exp={exp}"
flip = lambda text: text[:-1] + ("0" if text[-1] != "0" else "1")
for variant in [url(signature=flip(signature)), url(user=other_user), url(chat=other_chat), url(name="x" + name), url(exp=str(int(exp) + 1000)),
                url(name="..%2F..%2F..%2Fetc%2Fpasswd"), f"{base}/{files}/%ff/a/b", f"{base}/{files}/a%zz/b/c/d/e"]:
    print(variant)
PY
)"
codes="$(while IFS= read -r variant; do http_status "$variant"; echo; done <<< "$tampered" | xargs)"
check links "a changed signature, user, chat, name or expiry, path traversal and bad % encoding: all refused" "404 404 404 404 404 404 404 404" "$codes"
check links "the bridge stayed up" "$restarts_before 200" "$(restarts) $(http_status "$PUBLIC_URL/health")"
expiry="$(printf '%s' "$local_link" | sed -n 's/.*?exp=\([0-9]*\).*/\1/p')"
while [ "$(date +%s)" -le "${expiry:-0}" ]; do sleep 1; done
check links "after its expiry, the same link gets 410" 410 "$(http_status "$local_link")"

marked="$(docker logs --since "$START_TIME" "$BRIDGE" 2>&1 | grep -c "ISO-MARK-$RUN_ID"; runner_log | grep -c "ISO-MARK-$RUN_ID"; as_data_user "grep -l 'ISO-MARK-$RUN_ID' /d/audit/*.jsonl 2>/dev/null | wc -l")"
check logs "the client text in every message never appears in the bridge's, runner's or audit logs" "0 0 0" "$(printf '%s\n' "$marked" | xargs)"
check logs "control: those logs did record this check's runs" "yes yes" "$([ "$(docker logs --since "$START_TIME" "$BRIDGE" 2>&1 | grep -c 'Refused a file for chat')" -ge 2 ] && echo yes || echo no) $(runner_log | grep -q 'started on slot' && echo yes || echo no)"

echo "=== 5. Fail closed"
runner_changed=1
compose stop "$RUNNER" >/dev/null 2>&1
status="$(chat "$WORK/f1.json" "$USER_B" "iso-$RUN_ID-f1" "ISO-HELLO $(mark f1) Please summarise a lease clause.")"
check fail-closed "runner stopped: the chat gets the usual error, and no Pi runs, in the bridge or anywhere else" "500 no 0" "$status $(docker top "$BRIDGE" -o args 2>/dev/null | grep -q 'cli.js' && echo yes || echo no) $(pi_containers)"
compose start "$RUNNER" >/dev/null 2>&1
wait_until 120 runner_ready || record FAIL fail-closed "the runner didn't come back ready"
# The runner is told to start Pi from an image that doesn't exist, to prove that a missing image means no run at
# all, never an unsandboxed one.
cat > "$WORK/no-image.yml" <<EOF
services:
  $RUNNER:
    environment:
      ${SETTING[JS_PI_IMAGE]}: ${PI_IMAGE%:*}:isolation-check-missing
EOF
compose "${COMPOSE_FILES[@]}" -f "$WORK/no-image.yml" up -d --no-deps "$RUNNER" >/dev/null 2>&1
wait_until 60 sh -c "docker exec $RUNNER true"
sleep 3
check fail-closed "Pi image missing: the runner's health says so" yes "$(runner_health | grep -qE '^503 .*"image":false' && echo yes || echo no)"
status="$(chat "$WORK/f2.json" "$USER_B" "iso-$RUN_ID-f2" "ISO-HELLO $(mark f2) Please summarise a lease clause.")"
check fail-closed "Pi image missing: the chat gets the usual error, and no container runs" "500 0" "$status $(pi_containers)"
compose up -d --no-deps "$RUNNER" >/dev/null 2>&1
wait_until 120 runner_ready && runner_changed=0 || record FAIL fail-closed "the runner didn't come back ready with its normal settings"
if [ "$AGENT" = junior-silva ]; then
	# The shared code's own tests are written with Junior Silva's setting names, so they run with its profile, from
	# this checkout, whichever agent this is. The code they test is the one in this agent's image.
	unit="$(docker run --rm --network none --user 1000:1000 --tmpfs /tmp --tmpfs /data:uid=1000 --mount "type=bind,src=$PI_DIR/agents/junior-silva,dst=/app/agents/junior-silva,readonly" -e AGENT=junior-silva -e JUNIOR_SILVA_API_KEY=test-only -e JUNIOR_SILVA_PUBLIC_URL=http://127.0.0.1:8132 \
		--entrypoint node "$BRIDGE_IMAGE" --test --test-name-pattern="refuses to start|health reports gVisor" \
		bridge/test/runner.test.mjs bridge/test/container-runs.test.mjs bridge/test/chat-scope.test.mjs bridge/test/download-links.test.mjs bridge/test/chat-context.test.mjs 2>&1)"
	check fail-closed "gVisor missing, and missing or weak secrets: their tests pass (runner, bridge, identity, links, model setup)" "7 0" "$(printf '%s\n' "$unit" | sed -n 's/^ℹ pass //p') $(printf '%s\n' "$unit" | sed -n 's/^ℹ fail //p')"
else
	# Another agent has its own tests of the same promises, run with its own profile and names: the shared runner's,
	# its chat endpoint refusing to start without its secrets, and its signed download links (task/one-repo O5.6).
	unit="$(docker run --rm --network none --user 1000:1000 --tmpfs /tmp --tmpfs /data:uid=1000 -e AGENT="$AGENT" \
		--mount "type=bind,src=$PI_DIR/bridge/test,dst=/app/bridge/test,readonly" --mount "type=bind,src=$PI_DIR/agents/$AGENT/test,dst=/app/agents/$AGENT/test,readonly" \
		--entrypoint node "$BRIDGE_IMAGE" --test --test-name-pattern="refuses to start|health reports gVisor|doesn't start without its secrets|signed link" \
		bridge/test/runner.test.mjs "agents/$AGENT/test/server.test.mjs" "agents/$AGENT/test/artifacts.test.mjs" 2>&1)"
	unit_pass="$(printf '%s\n' "$unit" | sed -n 's/^ℹ pass //p')"
	check fail-closed "gVisor missing, and missing or weak secrets: their tests pass (runner, chat endpoint, signed links)" "yes 0" "$([ "${unit_pass:-0}" -ge 4 ] && echo yes || echo "no: ${unit_pass:-0} passed") $(printf '%s\n' "$unit" | sed -n 's/^ℹ fail //p')"
fi

echo "=== 6. The Pi image"
docker history --no-trunc --format '{{.CreatedBy}}' "$PI_IMAGE" > "$WORK/history.txt"
docker image inspect "$PI_IMAGE" > "$WORK/inspect.json"
container="$(docker create --label "$LABEL" "$PI_IMAGE")"
while IFS= read -r line; do
	[[ "$line" =~ ^(PASS|FAIL)\ images\ (.*)$ ]] && record "${BASH_REMATCH[1]}" images "${BASH_REMATCH[2]}"
done < <(docker export "$container" | ISO_EXTENSION_FILES="${EXTENSION_FILES:-}" python3 -I "$ISO/image-scan.py" "$ENV_FILE" "$WORK/history.txt" "$WORK/inspect.json" 2>&1)
docker rm -f "$container" >/dev/null 2>&1

echo "=== 7. Putting everything back"
compose up -d --no-deps "$BRIDGE" >/dev/null 2>&1
wait_until 90 bridge_healthy && bridge_switched=0 || record FAIL settings "the bridge didn't come back healthy with its normal settings"
check settings "the bridge is back on the real model setup" "" "$(container_setting "$BRIDGE" JS_MODEL_UPSTREAM | grep '^http://js-check-model')"
docker rm -f js-check-model >/dev/null 2>&1
remove_test_data
check settings "test users and their folders removed" "0" "$(as_data_user "ls -d /d/users/$PROBE_A /d/users/$PROBE_B /d/users/$A_HASH /d/users/$(keyed user "$USER_B") 2>/dev/null | wc -l")"
wait_until 120 on_all_slots
check_settings "Settings again, after putting back"
check settings "nothing left over: no check or Pi containers" "0 0" "$(docker ps -aq --filter "label=$LABEL" | wc -l) $(docker ps -aq --filter "label=$PREFIX.run=1" | wc -l)"

record LATER answer-filter "comes with P3.9"
record LATER browser "done by hand in LibreChat with two accounts: see TESTING.md"
record LATER functional "comes with P6"
record INFO fail-closed "gVisor missing is tested by the runner's own test, not on the live stack"

echo
echo "=== Summary, by row of the tracker's isolation table (task/tracker.md, section 5)"
for row in "${ROW_ORDER[@]}"; do
	result="${ROW_RESULT[$row]:-not run}"
	later=""
	[ "$result" = PASS ] && [ -n "${ROW_LATER[$row]:-}" ] && later=" (later: ${ROW_LATER[$row]})"
	[ "$result" = LATER ] && later=" (${ROW_LATER[$row]})"
	printf '%-7s %s%s\n' "$result" "${ROW_LABEL[$row]}" "$later"
done
echo "failures: $fails"
exit "$fails"
