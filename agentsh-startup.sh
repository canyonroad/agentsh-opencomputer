#!/bin/bash
set -e

# OC has root via sudo (image was built to permit passwordless sudo for
# agentsh, /bin/chmod, /usr/bin/tee). Defensive chmod on /dev/fuse.
[ -e /dev/fuse ] && sudo /bin/chmod 666 /dev/fuse 2>/dev/null || true

# Start agentsh server as ROOT (under sudo). Required for two reasons:
#   1. CAP_SYS_PTRACE — to ptrace-attach to PID 1 (osb-agent), bypassing
#      Yama's ptrace_scope=1 restriction. PID 1 is not an ancestor of
#      agentsh server, so without root the attach would fail.
#   2. Process state survives hibernate at the VM level regardless of uid.
# Skip if already running (idempotent — patch body and build phase both run this).
if ! pgrep -x "agentsh" >/dev/null 2>&1; then
  sudo -E /usr/bin/agentsh server >> /var/log/agentsh/server.log 2>&1 &
fi

# Health check (15s budget)
for i in $(seq 1 15); do
  curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1 && break
  sleep 1
done

# Verify server actually came up
if ! curl -sf http://127.0.0.1:18080/health >/dev/null 2>&1; then
  echo "ERROR: agentsh server failed to start within 15s" >&2
  sudo tail -20 /var/log/agentsh/server.log >&2 || true
  exit 1
fi

# Install shell shim (idempotent in agentsh — safe to re-run; needs root via sudo)
sudo /usr/bin/agentsh shim install-shell --root / --shim /usr/bin/agentsh-shell-shim --bash --i-understand-this-modifies-the-host

# Warm up the shim
/bin/bash -c "echo shim warmup ok" 2>/dev/null || true

echo "agentsh ready"
