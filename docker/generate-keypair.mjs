/**
 * Create a project-local ed25519 key (workspace is writable; host ~/.ssh is mounted read-only).
 * Prints the public key for the Environments “copy” happy path.
 */
export const GENERATE_KEYPAIR = [
  'set -e',
  'DIR="/workspace/.wpdev/ssh"',
  'KEY="$DIR/id_ed25519"',
  'mkdir -p "$DIR"',
  'if [ ! -f "$KEY" ]; then',
  '  ssh-keygen -t ed25519 -N "" -f "$KEY" -C "wp-dev@$(hostname -s 2>/dev/null || echo local)" >/dev/null',
  '  echo "Created project key at .wpdev/ssh/id_ed25519"',
  'else',
  '  echo "Using existing project key at .wpdev/ssh/id_ed25519"',
  'fi',
  'echo ""',
  'echo "Public key (copy into the host SSH keys panel):"',
  'echo ""',
  'cat "$KEY.pub"',
  'echo ""',
  'echo "Set staging/production identityFile to .wpdev/ssh/id_ed25519 (relative to the repo root)."',
].join("\n");
