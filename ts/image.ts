// Image definition for the agentsh + OpenComputer sandbox.
//
// Bakes agentsh v0.19.0 plus the policy/config YAML and startup script
// from the repo root into the sandbox image.
//
// SDK facts in use (see ts/.api-notes.md, SDK v0.5.16):
//   - Image lives at @opencomputer/sdk/node, not the main entry.
//   - Image.base() is the factory; constructor is private.
//   - runCommands is a rest parameter (...string[]), NOT array-taking.

import { Image } from '@opencomputer/sdk/node'

const AGENTSH_REPO = 'canyonroad/agentsh'
const AGENTSH_VERSION = 'v0.19.0'
const DEB_ARCH = 'amd64'

export const image = Image.base()
  .aptInstall([
    'ca-certificates',
    'curl',
    'jq',
    'libseccomp2',
    'sudo',
    'fuse3',
    'python3',
  ])
  .env({
    AGENTSH_REPO,
    AGENTSH_VERSION,
    DEB_ARCH,
    AGENTSH_SERVER: 'http://127.0.0.1:18080',
    // Force shim interception even without a TTY. Without this, sbx.exec.run
    // bypasses the shell shim and policy is not enforced on commands.
    AGENTSH_SHIM_FORCE: '1',
  })
  .runCommands(
    // Download and install the agentsh debian package.
    // Note: image-build runCommands run as non-root in OC, so prefix sudo
    // (sudo was apt-installed in step 1 above and is passwordless during build).
    `set -eux; \
     version="${AGENTSH_VERSION.replace(/^v/, '')}"; \
     deb="agentsh_\${version}_linux_${DEB_ARCH}.deb"; \
     url="https://github.com/${AGENTSH_REPO}/releases/download/${AGENTSH_VERSION}/\${deb}"; \
     curl -fsSL -L "$url" -o /tmp/agentsh.deb; \
     sudo dpkg -i /tmp/agentsh.deb; \
     rm -f /tmp/agentsh.deb; \
     agentsh --version`,
    // Create agentsh state directories (root-owned, world-rwx so runtime non-root user can write)
    'sudo mkdir -p /etc/agentsh/policies /var/lib/agentsh/quarantine /var/lib/agentsh/sessions /var/log/agentsh',
    'sudo chmod -R a+rwX /var/lib/agentsh /var/log/agentsh',
    'sudo chmod 755 /etc/agentsh /etc/agentsh/policies',
    // Enable user_allow_other for FUSE mounts
    'echo "user_allow_other" | sudo tee -a /etc/fuse.conf > /dev/null',
  )
  .addLocalFile('../default.yaml', '/etc/agentsh/policies/default.yaml')
  .addLocalFile('../config.yaml', '/etc/agentsh/config.yaml')
  .addLocalFile('../agentsh-startup.sh', '/usr/local/bin/agentsh-startup.sh')
  .runCommands(
    // Make the policy/config files world-readable and the startup script world-executable
    'sudo chmod a+r /etc/agentsh/policies/default.yaml /etc/agentsh/config.yaml',
    'sudo chmod a+rx /usr/local/bin/agentsh-startup.sh',
    // Allow runtime sudo without password for the agentsh-startup operations
    // (chmod /dev/fuse, install shell shim). Build-time sudo already works.
    'echo "ALL ALL=(ALL) NOPASSWD: /usr/bin/agentsh, /bin/chmod, /usr/bin/tee" | sudo tee /etc/sudoers.d/agentsh > /dev/null',
    'sudo chmod 440 /etc/sudoers.d/agentsh',
  )
