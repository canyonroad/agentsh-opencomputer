# Upstream agentsh issue: `attach_mode: "pid"` is unimplemented

This file is the draft text for an upstream issue/PR against
https://github.com/canyonroad/agentsh, distilled from the investigation in
this repo. The local agentsh source tree investigated is v0.19.0 (commit on
`main` as of 2026-05-01).

---

## Title

`sandbox.ptrace.attach_mode: "pid"` is parsed and validated but never attaches

## Summary

The `attach_mode: "pid"` config path with `target_pid` (or `target_pid_file`)
is documented in `internal/config/ptrace.go` and accepted by validation, but
the runtime never calls `tr.AttachPID(targetPID)`. The agentsh server logs
`ptrace tracer started attach_mode=pid` and runs the tracer — but the tracer
has no tracees because the configured target PID is silently dropped.

The result is that on hosts where commands are spawned by a non-agentsh
ancestor (OpenComputer's `osb-agent`, generic Docker `exec`, sidecar setups,
etc.), `attach_mode: "children"` misses everything and `attach_mode: "pid"`
appears to be the right choice — but it produces no enforcement either.
Static policy evaluation, capability detection, and FUSE/landlock file
enforcement all keep working; only command/network enforcement via ptrace
silently no-ops.

## Reproduction

Configure a sandbox where agentsh runs as root, but is NOT the ancestor of
the process tree where commands are spawned. The simplest reproducer is
OpenComputer (https://opencomputer.dev) with the policy/config from the
sibling repo `e2b-agentsh`:

```yaml
# config.yaml
sandbox:
  ptrace:
    enabled: true
    attach_mode: "pid"
    target_pid: 1                   # the OC daemon (osb-agent)
    trace: { execve: true, file: false, network: true, signal: false }
    on_attach_failure: "fail_closed"
```

```bash
sudo -E /usr/bin/agentsh server >> /var/log/agentsh/server.log 2>&1 &
# wait for /health
# from outside the sandbox:
sbx.exec.run('sudo whoami')         # returns "root", exit 0 — should be denied
sbx.exec.run('curl https://evil.com/')  # returns 200 — should be denied
```

Server log shows:

```
INFO ptrace tracer started attach_mode=pid
```

…but no `ptrace: attached to PID 1` or `ptrace: AttachPID failed` line ever
appears. There's also no error from validation — `Validate()` only checks
`AttachMode == "pid" && TargetPID <= 0 && TargetPIDFile == ""`, and the
config we passed has `TargetPID: 1` so it passes.

`tr.TraceeCount()` (if exposed) would be 0.

## Root cause

`internal/api/app_ptrace_linux.go:36-110` (`initPtraceTracer`):

```go
tr := ptrace.NewTracer(ptrace.TracerConfig{
    AttachMode:       cfg.AttachMode,
    TraceExecve:      cfg.Trace.Execve,
    TraceFile:        cfg.Trace.File,
    TraceNetwork:     cfg.Trace.Network,
    // ... other fields ...
    OnAttachFailure:  cfg.OnAttachFailure,
})
ctx, cancel := context.WithCancel(context.Background())
a.ptraceTracer = tr
a.ptraceCancel = cancel
go func() { tr.Run(ctx) }()
slog.Info("ptrace tracer started", "attach_mode", cfg.AttachMode)
// ↑ function returns here — TargetPID never makes it to the tracer.
```

`cfg.TargetPID` and `cfg.TargetPIDFile` (defined in `internal/config/ptrace.go`)
are read into `SandboxPtraceConfig` from YAML, but `TracerConfig` doesn't
include either field, and `initPtraceTracer` never calls `tr.AttachPID(...)`.

`AttachPID` is called from:
- `internal/api/exec_ptrace_linux.go:48` — for commands that go through the
  agentsh `/api/v1/sessions/.../exec` API (the wrap path).
- `internal/api/wrap_linux.go:316` — for the agentsh wrap-on-shim path.

Neither of those fires from the `attach_mode: "pid"` config.

The integration tests that exercise pid-mode (`internal/ptrace/integration_test.go`
lines 1098, 1158, 1270, 1337) all call `tr.AttachPID(pid)` manually from
test code — they wouldn't catch this regression because they bypass
`initPtraceTracer` entirely.

## Suggested fix

In `internal/api/app_ptrace_linux.go`, after the `tr.Run` goroutine
launches, wire up the configured target. Sketch:

```go
if cfg.AttachMode == "pid" {
    targetPID := cfg.TargetPID
    if targetPID == 0 && cfg.TargetPIDFile != "" {
        b, err := os.ReadFile(cfg.TargetPIDFile)
        if err != nil {
            slog.Error("ptrace: failed to read target_pid_file",
                "path", cfg.TargetPIDFile, "error", err)
            if cfg.OnAttachFailure == "fail_closed" {
                a.ptraceFailed.Store(true)
            }
        } else {
            n, parseErr := strconv.Atoi(strings.TrimSpace(string(b)))
            if parseErr != nil || n <= 0 {
                slog.Error("ptrace: target_pid_file does not contain a valid pid",
                    "path", cfg.TargetPIDFile, "error", parseErr)
                if cfg.OnAttachFailure == "fail_closed" {
                    a.ptraceFailed.Store(true)
                }
            } else {
                targetPID = n
            }
        }
    }
    if targetPID > 0 {
        // Brief delay to let the tracer goroutine reach its event loop.
        // The tracer's attachQueue is buffered, so this could go in
        // immediately — but a Ready() channel from NewTracer would be
        // cleaner if you want to add one.
        go func() {
            time.Sleep(100 * time.Millisecond)
            if err := tr.AttachPID(targetPID); err != nil {
                slog.Error("ptrace: AttachPID failed",
                    "pid", targetPID, "error", err)
                if cfg.OnAttachFailure == "fail_closed" {
                    a.ptraceFailed.Store(true)
                }
            } else {
                slog.Info("ptrace: attached to target PID", "pid", targetPID)
            }
        }()
    }
}
slog.Info("ptrace tracer started", "attach_mode", cfg.AttachMode)
```

A test that exercises the full path (config YAML → `initPtraceTracer` →
attached tracee) would catch future regressions.

## Side findings (worth separate issues)

1. **`shellc-opaque-script` blanket-denies even simple `bash -c "echo hello"`** when
   `AGENTSH_SHIM_FORCE=1` is set. The shim already has a shell parser
   (`internal/shellparse`); using it for `-c` content would let allowed
   commands through. Currently it makes the `AGENTSH_SHIM_FORCE` workaround
   unusable for hosts that need it.

2. **`agentsh-unixwrap`'s `exec.LookPath` fails on OC.** `cmd/agentsh-unixwrap/main.go:220`
   calls `exec.LookPath(cmd)` which uses `os.Getenv("PATH")` — on OC the
   wrapper's runtime PATH appears empty or `/usr/bin` traversal is restricted
   by landlock. Same image works on E2B. Repro: see the README in this repo.

3. **`cgroups-v2 ✓` in `agentsh detect` is misleading on OC** —
   `mkdir /sys/fs/cgroup/agentsh-session-...` fails with `permission denied`
   even though the cgroup subtree is reported as delegated. The capability
   reports as available but per-session isolation doesn't actually work.

## Reference

Full investigation, reproducer, build pipeline:
https://github.com/<org>/agentsh-opencomputer (this repo)
