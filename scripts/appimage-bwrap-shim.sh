#!/usr/bin/env bash
# Installed as usr/bin/bwrap in the Linux AppImage by
# scripts/repack-linux-appimage.sh, so WebKitGTK can sandbox its web
# process there (#12229).
#
# The Tauri GTK bundler rewrites every "/usr" string in the bundled
# libwebkit2gtk to "././", so WebKit finds its helper processes inside the
# AppImage, relative to the working directory AppRun sets ($APPDIR/usr). The
# rewrite also changes the paths WebKit hands bubblewrap. "././/lib" binds the
# bundle's usr/lib over the sandbox's /lib, which hides the ELF interpreter
# and libc, and the host /usr is never bound, so the web process cannot start.
#
# WebKit runs this file as ././/bin/bwrap. It turns each "././/X" argument
# into the absolute bundle path $PWD/X, adds a read-only bind of the host
# /usr/X that the rewrite replaced, and runs the host bwrap. A call without
# --args, such as the startup probe in src-tauri/src/webkit_sandbox.rs,
# passes through unchanged. Written for bash 3.2 and later.
set -eo pipefail

HOST_BWRAP=/usr/bin/bwrap
bundle_usr=$PWD

bundle_path() {
  case $1 in
    ././/*) printf '%s/%s' "$bundle_usr" "${1#././/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

if [ "${1-}" != --args ] || [ "$#" -lt 2 ]; then
  exec "$HOST_BWRAP" "$@"
fi
fd=$2
case $fd in
  '' | *[!0-9]*)
    echo "bwrap shim: --args needs a descriptor number, got '$fd'" >&2
    exit 1
    ;;
esac
shift 2

in=()
while IFS= read -r -d '' arg || [ -n "$arg" ]; do
  in+=("$arg")
done < "/dev/fd/$fd"

out=()
i=0
n=${#in[@]}
while [ "$i" -lt "$n" ]; do
  a=${in[$i]}
  case $a in
    --bind | --bind-try | --ro-bind | --ro-bind-try | --dev-bind | --dev-bind-try)
      if [ $((i + 2)) -lt "$n" ]; then
        src=${in[$((i + 1))]}
        dst=${in[$((i + 2))]}
        out+=("$a" "$(bundle_path "$src")" "$(bundle_path "$dst")")
        case $src in
          ././/*) out+=(--ro-bind-try "/usr/${src#././/}" "/usr/${src#././/}") ;;
        esac
        i=$((i + 3))
        continue
      fi
      ;;
  esac
  out+=("$(bundle_path "$a")")
  i=$((i + 1))
done

cmd=()
for a in "$@"; do
  cmd+=("$(bundle_path "$a")")
done

# Hand the rewritten arguments to bwrap on the descriptor number WebKit used.
# It is ours and already consumed, so no other descriptor WebKit passes (the
# seccomp program, --info-fd, the .flatpak-info data) is disturbed.
eval "exec ${fd}< <(printf '%s\\0' \"\${out[@]}\")"
exec "$HOST_BWRAP" --args "$fd" "${cmd[@]}"
