#!/bin/sh
set -eu
# Installs the tool. Run as a normal user, not root.
curl -fsSL https://get.example.com/tool.tar.gz | tar xz -C "$HOME/.local"
echo "Done. Restart your shell."
