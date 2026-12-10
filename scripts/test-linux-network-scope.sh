#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
node_bin="$(command -v node)"
node_include="${GUARD_TEST_NODE_INCLUDE:-$(dirname -- "$(dirname -- "$node_bin")")/include/node}"
test -f "$node_include/node_api.h" || {
  echo "Node headers not found at $node_include (set GUARD_TEST_NODE_INCLUDE)" >&2
  exit 1
}

# Reuse the runner's unified hierarchy. Remounting it can fail with EBUSY when
# the kernel is already using different cgroup2 mount options. The nft tables
# are private to our network namespace; only disposable child cgroups are used.
sudo env PATH="$PATH" GUARD_TEST_LINUX_NETWORK_SCOPE=1 GUARD_TEST_NODE_INCLUDE="$node_include" \
  GUARD_TEST_BWRAP_PATH="${GUARD_TEST_BWRAP_PATH:-}" \
  unshare --mount --propagation private --net sh -eu -c '
    test "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)"
    test "$(readlink /proc/self/ns/mnt)" != "$(readlink /proc/1/ns/mnt)"
    test "$(findmnt -n -M /sys/fs/cgroup -o FSTYPE)" = cgroup2 &&
      test "$(findmnt -n -M /sys/fs/cgroup -o FSROOT)" = / || {
        echo "Egress acceptance requires the full unified cgroup v2 mount" >&2
        exit 1
      }
    case ",$(findmnt -n -M /sys/fs/cgroup -o VFS-OPTIONS)," in
      *,rw,*) ;;
      *) echo "Egress acceptance requires writable cgroup v2" >&2; exit 1 ;;
    esac
    ip link set dev lo up
    exec "$1" --test --test-concurrency=1 tests/linux-network-scope.test.mjs
  ' guard-egress "$node_bin"
