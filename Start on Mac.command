#!/bin/bash
# Double-click to build and open the stock report. Made by github.com/kellyc515/sp500-screener
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"

if ! command -v node >/dev/null 2>&1; then
  echo
  echo "  This needs Node.js, which is free. Opening the download page now."
  echo "  Install it, then double-click this file again."
  echo
  open "https://nodejs.org/en/download"
elif ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  echo
  echo "  Your Node.js is too old. Opening the download page for a newer one."
  echo "  Install it, then double-click this file again."
  echo
  open "https://nodejs.org/en/download"
else
  node app/start.js
fi

echo "  You can close this window."
