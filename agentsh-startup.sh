#!/bin/bash
set -e

# OC has root via sudo (image was built to permit passwordless sudo for
# agentsh, /bin/chmod, /usr/bin/tee). Defensive chmod on /dev/fuse.
[ -e /dev/fuse ] && sudo /bin/chmod 666 /dev/fuse 2>/dev/null || true

# Start agentsh server in the background. Process state survives hibernate.
# Skip if already running (idempotent — patch body and build phase both run this).
if ! pgrep -x "agentsh" >/dev/null 2>&1; then
  agentsh server >> /var/log/agentsh/server.log 2>&1 &
fi

# Health check (15s budget)
for i in $(seq 1 15); do
  curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1 && break
  sleep 1
done

# Verify server actually came up
if ! curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1; then
  echo "ERROR: agentsh server failed to start within 15s" >&2
  tail -20 /var/log/agentsh/server.log >&2 || true
  exit 1
fi

# Install shell shim (idempotent in agentsh — safe to re-run; needs root via sudo)
sudo /usr/bin/agentsh shim install-shell --root / --shim /usr/bin/agentsh-shell-shim --bash --i-understand-this-modifies-the-host

# Warm up the shim
/bin/bash -c "echo shim warmup ok" 2>/dev/null || true

echo "agentsh ready"
