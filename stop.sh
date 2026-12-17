#!/usr/bin/env bash
set -euo pipefail

viewer_unit="aow-model-viewer.service"

if ! systemctl --user is-active --quiet "$viewer_unit"; then
  echo "Viewer is already stopped."
  exit 0
fi

systemctl --user stop "$viewer_unit"

if systemctl --user is-active --quiet "$viewer_unit"; then
  echo "The viewer service is still running." >&2
  exit 1
fi

echo "Viewer stopped."
