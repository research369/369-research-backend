#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  backend|frontend) repo="$1"; shift ;;
  *) printf 'Verwendung: %s backend|frontend <git-Argumente>\n' "$0" >&2; exit 2 ;;
esac
key="$ROOT/private/369_${repo}_agent_ed25519"
hosts="$ROOT/private/github_known_hosts"
[[ -f "$key" && -f "$hosts" ]] || { printf 'Schlüssel oder geprüfte Hostdatei fehlen.\n' >&2; exit 2; }
chmod 600 "$key" "$hosts"
export GIT_SSH_COMMAND="ssh -F /dev/null -i '$key' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='$hosts' -o HostKeyAlgorithms=ssh-ed25519 -p 443"
if [[ "${1:-}" == clone ]]; then
  shift
  exec git clone "ssh://git@ssh.github.com:443/research369/369-research-${repo}.git" "$@"
fi
exec git "$@"
