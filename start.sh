#!/usr/bin/env bash
set -euo pipefail

viewer_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
viewer_port="${1:-8765}"
viewer_unit="aow-model-viewer.service"
viewer_server="$viewer_dir/serve-aow.py"
viewer_bundle="$viewer_dir/dist/clients/sanitytest.min.js"

if ! [[ "$viewer_port" =~ ^[0-9]+$ ]]; then
  echo "Port must be a number from 1024 through 65535." >&2
  exit 2
fi

viewer_port=$((10#$viewer_port))

if (( viewer_port < 1024 || viewer_port > 65535 )); then
  echo "Port must be a number from 1024 through 65535." >&2
  exit 2
fi

if ! test -f "$viewer_server" || ! test -f "$viewer_bundle"; then
  echo "The viewer server or built client bundle is missing. Build the project first." >&2
  exit 1
fi

viewer_origin="http://localhost:$viewer_port"
viewer_url="$viewer_origin/clients/sanitytest/"

bridge_ready() {
  test "$(curl --fail --silent --max-time 1 "$viewer_origin/.aow-viewer-health" 2>/dev/null || true)" \
    = "mdx-m3-viewer-aow-bridge"
}

if systemctl --user is-active --quiet "$viewer_unit"; then
  if bridge_ready; then
    echo "Viewer already running: $viewer_url"
    exit 0
  fi

  echo "$viewer_unit is already active, but it is not the requested viewer on port $viewer_port." >&2
  echo "Run ./stop.sh before starting it on another port." >&2
  exit 1
fi

if ss -ltnH "sport = :$viewer_port" | rg -q .; then
  echo "Port $viewer_port is already in use by another program." >&2
  exit 1
fi

python_path="$(command -v python3)"

systemd-run \
  --user \
  --unit="$viewer_unit" \
  --collect \
  --quiet \
  --property="WorkingDirectory=$viewer_dir" \
  "$python_path" "$viewer_server" --port "$viewer_port"

for _ in {1..50}; do
  if bridge_ready; then
    echo "Viewer started: $viewer_url"
    echo "Logs: journalctl --user --unit $viewer_unit --follow"
    exit 0
  fi

  if ! systemctl --user is-active --quiet "$viewer_unit"; then
    break
  fi

  sleep 0.1
done

echo "The viewer server did not become ready." >&2
systemctl --user status "$viewer_unit" --no-pager >&2 || true
systemctl --user stop "$viewer_unit" >/dev/null 2>&1 || true
exit 1
