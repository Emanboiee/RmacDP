#!/bin/bash
# Compatibility entry point for existing source checkouts.
exec /bin/bash "$(dirname "$0")/build-app.sh" "$@"
