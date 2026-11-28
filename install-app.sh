#!/bin/sh
# Install the wandr Mac app. Kept for links to it: this is install.sh --app.
#
#   curl -fsSL https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh | sh
#
# installs the wandr command, the app, or both.
set -eu
curl -fsSL "${WANDR_INSTALL_SCRIPT_URL:-https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh}" | sh -s -- --app
