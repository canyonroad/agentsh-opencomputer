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
  })
  .runCommands(
    // Download and install the agentsh debian package
    `set -eux; \
     version="${AGENTSH_VERSION.replace(/^v/, '')}"; \
     deb="agentsh_\${version}_linux_${DEB_ARCH}.deb"; \
     url="https://github.com/${AGENTSH_REPO}/releases/download/${AGENTSH_VERSION}/\${deb}"; \
     curl -fsSL -L "$url" -o /tmp/agentsh.deb; \
     dpkg -i /tmp/agentsh.deb; \
     rm -f /tmp/agentsh.deb; \
     agentsh --version`,
    // Create agentsh state directories
    'mkdir -p /etc/agentsh/policies /var/lib/agentsh/quarantine /var/lib/agentsh/sessions /var/log/agentsh',
    'chmod 755 /etc/agentsh /etc/agentsh/policies /var/lib/agentsh /var/lib/agentsh/quarantine /var/lib/agentsh/sessions /var/log/agentsh',
    // Enable user_allow_other for FUSE mounts
    'echo "user_allow_other" >> /etc/fuse.conf',
  )
  .addLocalFile('../default.yaml', '/etc/agentsh/policies/default.yaml')
  .addLocalFile('../config.yaml', '/etc/agentsh/config.yaml')
  .addLocalFile('../agentsh-startup.sh', '/usr/local/bin/agentsh-startup.sh')
  .runCommands('chmod +x /usr/local/bin/agentsh-startup.sh')
