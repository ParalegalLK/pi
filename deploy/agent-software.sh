#!/usr/bin/env bash
# Installs the packages only one agent needs, while its image is built (Dockerfile). The lists come from the
# agent's profile, written and checked by deploy/agent-files.mjs. An empty list installs nothing.
#   agent-software.sh <folder with apt.txt, pip-remove.txt and pip.txt>
set -euo pipefail
cd "$1"
pip_install=(python3 -m pip install --break-system-packages --no-cache-dir)
if [[ -s apt.txt ]]; then
	apt-get update
	xargs -a apt.txt apt-get install -y --no-install-recommends
	rm -rf /var/lib/apt/lists/*
fi
if [[ -s pip-remove.txt ]]; then
	python3 -m pip uninstall --break-system-packages -y -r pip-remove.txt
fi
if [[ -s pip.txt ]]; then
	"${pip_install[@]}" -r pip.txt
fi
