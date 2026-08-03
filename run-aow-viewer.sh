#!/usr/bin/env bash
set -euo pipefail

viewer_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
viewer_port="${1:-8765}"
viewer_bundle="$viewer_dir/dist/clients/sanitytest.min.js"
viewer_server="$viewer_dir/serve-aow.py"

if ! [[ "$viewer_port" =~ ^[0-9]+$ ]]; then
  echo "Port must be a number from 1024 through 65535." >&2
  exit 2
fi

viewer_port=$((10#$viewer_port))

if (( viewer_port < 1024 || viewer_port > 65535 )); then
  echo "Port must be a number from 1024 through 65535." >&2
  exit 2
fi

if ! test -f "$viewer_bundle" || ! test -f "$viewer_server"; then
  echo "The viewer bundle is missing. Build the project before launching." >&2
  exit 1
fi

bridge_ready() {
  python3 -c '
import sys
import urllib.request

try:
    with urllib.request.urlopen(sys.argv[1], timeout=1) as response:
        ready = response.read() == b"mdx-m3-viewer-aow-bridge\n"
except Exception:
    ready = False

raise SystemExit(0 if ready else 1)
' "$viewer_origin/.aow-viewer-health" 2>/dev/null
}

viewer_resource_ready() {
  python3 -c '
import sys
import urllib.request

try:
    for url in sys.argv[1:]:
        request = urllib.request.Request(url, method="HEAD")

        with urllib.request.urlopen(request, timeout=5) as response:
            if response.status != 200:
                raise RuntimeError
except Exception:
    raise SystemExit(1)
' "$viewer_catalog_url" "$viewer_bundle_url" 2>/dev/null
}

open_viewer() {
  if ! xdg-open "$viewer_url" >/dev/null; then
    echo "The browser could not be opened automatically. Open the URL printed above." >&2
    return 1
  fi
}

viewer_origin="http://localhost:$viewer_port"
viewer_bundle_url="$viewer_origin/dist/clients/sanitytest.min.js"
viewer_catalog_url="$viewer_origin/api/components"
viewer_url="$viewer_origin/clients/sanitytest/#wc3-root-browser-12"

if ss -ltnH "sport = :$viewer_port" | grep -q .; then
  if bridge_ready && viewer_resource_ready; then
    echo "Warcraft III model browser: $viewer_url"
    echo "Reusing the viewer server already running on port $viewer_port."
    open_viewer
    exit 0
  fi

  echo "Port $viewer_port is in use by another program. Pass another port as the first argument." >&2
  exit 1
fi

python3 "$viewer_server" --port "$viewer_port" >"$viewer_dir/viewer-server.log" 2>&1 &
viewer_server_pid=$!

cleanup() {
  kill "$viewer_server_pid" 2>/dev/null || true
  wait "$viewer_server_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

for _ in {1..50}; do
  if bridge_ready && viewer_resource_ready; then
    break
  fi
  sleep 0.1
done

if ! bridge_ready; then
  echo "The local viewer server did not start. See $viewer_dir/viewer-server.log." >&2
  exit 1
fi

echo "Warcraft III model browser: $viewer_url"
echo "Press Ctrl+C in this terminal to stop the local server."
open_viewer || true
wait "$viewer_server_pid"
