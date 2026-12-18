#!/usr/bin/env bash
# Runs every test of one agent, in that agent's own image, without network and without any real key.
#   scripts/test-agent.sh <agent> [image]      such as: scripts/test-agent.sh junior-de-saram
# Without an image it builds one first. It changes nothing else: the containers are removed when they end.
#
# The shared safety tests in bridge/test run for every agent, with that agent's names (bridge/test/names.mjs). The
# other files there test Junior Silva's own chat endpoint and tools, or shared parts only he uses so far. Each agent's
# own tests are in agents/<agent>/test.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
agent=${1:?"Which agent? One of: $(ls agents | xargs)"}
[[ -f "agents/$agent/profile.mjs" ]] || { echo "There is no agent $agent. It can be: $(ls agents | xargs)" >&2; exit 2; }
image=${2:-$agent-tests:local}
[[ -n "${2:-}" ]] || docker build -q --build-arg "AGENT=$agent" -t "$image" . > /dev/null

# The shared safety core: chat folders and files, the gateway, the model proxy, the runner and its containers.
shared=(agent chat-file-guard chat-scope document-parser document-read gateway legal-scope model-choice model-proxy other-agent pi-executor providers request-body runner runner-docker-args runner-slots sandbox-launcher usage usage-ledger user-messages web-page-read)

files=()
if [[ "$agent" == junior-silva ]]; then
	# safe-thoughts needs settings of its own, so it runs alone below.
	for file in bridge/test/*.test.mjs; do [[ "$file" == */safe-thoughts.test.mjs ]] || files+=("$file"); done
else
	for name in "${shared[@]}"; do files+=("bridge/test/$name.test.mjs"); done
fi
files+=("agents/$agent"/test/*.test.mjs)

# The image holds no deploy/ folder and no example settings, so those come from here, read only.
run=(docker run --rm --init --network none --tmpfs /tmp:size=1g,mode=1777 -e "AGENT=$agent" -e PYTHONDONTWRITEBYTECODE=1
	-v "$PWD/deploy:/app/deploy:ro" -v "$PWD/bridge/test:/app/bridge/test:ro" -v "$PWD/agents/$agent/.env.example:/app/agents/$agent/.env.example:ro" -v "$PWD/agents/$agent/test:/app/agents/$agent/test:ro")
failed=0
"${run[@]}" "$image" node --test --test-reporter=spec "${files[@]}" || failed=1
if [[ "$agent" == junior-silva ]]; then
	secret=made-up-0123456789abcdef0123456789abcdef
	"${run[@]}" -e JS_IDENTITY_SECRET=$secret -e JUNIOR_SILVA_ARTIFACT_SECRET=$secret -e JS_RUNNER_SECRET=$secret -e JUNIOR_SILVA_API_KEY=$secret -e JUNIOR_SILVA_PUBLIC_URL=http://127.0.0.1:8132 -e PI_PROVIDER=google \
		-e PI_MODEL=gemini-3.8-flash -e GEMINI_API_KEY=made-up -e ANTHROPIC_API_KEY=made-up -e JS_RUNNER_URL=http://127.0.0.1:1 -e JS_PI_EXECUTOR=container "$image" node --test --test-reporter=spec bridge/test/safe-thoughts.test.mjs || failed=1
fi
for file in "agents/$agent"/test/*.py; do
	[[ -e "$file" ]] || continue
	echo "== $file"
	"${run[@]}" "$image" python3 "$file" || failed=1
done
[[ $failed == 0 ]] && echo "All tests of $agent pass." || echo "Some tests of $agent failed: see ✖ above." >&2
exit $failed
