#!/bin/bash
set -euo pipefail

APPIMAGE_BUDGET_BYTES=79227235
DEB_BUDGET_BYTES=59939028
REQUIRED_DEPENDENCIES=(
  "libwebkit2gtk-4.1-0"
  "libgtk-3-0 | libgtk-3-0t64"
  "libgdk-pixbuf-2.0-0"
  "libcairo2"
  "libglib2.0-0 | libglib2.0-0t64"
  "libsoup-3.0-0"
  "libjavascriptcoregtk-4.1-0"
  "libdbus-1-3"
  "xdg-utils"
)
FORBIDDEN_ELECTRON_DEPENDENCIES=(
  "libnss3"
  "libxss1"
  "libxtst6"
  "libgbm1"
)

normalize_debian_version() {
  printf '%s\n' "$1" | tr '-' '~'
}

fail() {
  echo "$1" >&2
  exit 1
}

install_package=false
if [[ "${1:-}" == "--install" ]]; then
  install_package=true
  shift
fi

if [[ "$#" -lt 2 || "$#" -gt 3 ]]; then
  echo "Usage: verify-linux-release.sh [--install] <release-dir> <version> [proof-dir]" >&2
  exit 2
fi

if [[ "$(uname -s)" != "Linux" || "$(uname -m)" != "x86_64" ]]; then
  fail "Linux release verification must run on native Linux x86_64."
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
assert_script="$script_dir/assert-packaged-runtime-deps.mjs"

release_dir="$(cd "$1" && pwd)"
version="$2"
proof_dir="${3:-$release_dir/linux-package-proof}"
mkdir -p "$proof_dir"
proof_dir="$(cd "$proof_dir" && pwd)"

appimage="$release_dir/pi-gui-$version-x86_64.AppImage"
deb="$release_dir/pi-gui_${version}_amd64.deb"
debian_version="$(normalize_debian_version "$version")"

temporary_root="$(mktemp -d)"
package_installed=false

cleanup() {
  if $package_installed; then
    sudo env DEBIAN_FRONTEND=noninteractive dpkg --purge --force-all pi-gui \
      >/dev/null 2>&1 || true
    sudo rm -f /usr/bin/pi-gui >/dev/null 2>&1 || true
    sudo rm -rf /opt/pi-gui >/dev/null 2>&1 || true
  fi
  rm -rf "$temporary_root"
}
trap cleanup EXIT

for artifact in "$appimage" "$deb"; do
  if [[ ! -s "$artifact" ]]; then
    fail "Missing or empty Linux release artifact: $artifact"
  fi
done

file_bytes() {
  du -b "$1" | awk '{print $1}'
}

assert_size_budget() {
  local label="$1"
  local artifact="$2"
  local budget="$3"
  local bytes
  bytes="$(file_bytes "$artifact")"
  printf '%s: %s bytes (budget <= %s bytes)\n' "$label" "$bytes" "$budget" \
    | tee -a "$proof_dir/size-budgets.txt"
  if (( bytes > budget )); then
    fail "$label size $bytes bytes exceeds budget $budget bytes."
  fi
}

assert_control_field() {
  local field="$1"
  local expected="$2"
  local actual
  actual="$(dpkg-deb --field "$deb" "$field")"
  if [[ "$actual" != "$expected" ]]; then
    fail "Debian control field $field is '$actual'; expected '$expected'."
  fi
}

assert_contents() {
  local contents_file="$1"
  local pattern="$2"
  local label="$3"
  if ! grep -E "$pattern" "$contents_file" >/dev/null; then
    fail "Debian package is missing $label (pattern: $pattern)."
  fi
}

verify_appimage() {
  assert_size_budget "AppImage" "$appimage" "$APPIMAGE_BUDGET_BYTES"

  readelf -h "$appimage" | tee "$proof_dir/appimage-elf-header.txt"
  grep -F "Advanced Micro Devices X86-64" "$proof_dir/appimage-elf-header.txt" >/dev/null \
    || fail "AppImage is not an x86-64 ELF binary."
  chmod +x "$appimage"

  local extract_root="$temporary_root/appimage"
  mkdir -p "$extract_root"
  (
    cd "$extract_root"
    "$appimage" --appimage-extract >/dev/null
  )

  local extracted="$extract_root/squashfs-root"
  for executable in "$extracted/AppRun" "$extracted/pi-gui" "$extracted/resources/bin/node"; do
    if [[ ! -x "$executable" ]]; then
      fail "AppImage is missing executable payload: $executable"
    fi
  done
  for required_file in \
    "$extracted/resources/pi-core/dist/cli.js" \
    "$extracted/resources/pi-core/node_modules/node-pty/build/Release/pty.node"; do
    if [[ ! -f "$required_file" ]]; then
      fail "AppImage is missing required runtime file: $required_file"
    fi
  done

  local electron_matches
  electron_matches="$(find "$extracted" -iname '*electron*' -print || true)"
  if [[ -n "$electron_matches" ]]; then
    printf '%s\n' "$electron_matches" >&2
    fail "AppImage contains Electron files or directories."
  fi

  node "$assert_script" "$extracted" 2>&1 \
    | tee "$proof_dir/appimage-runtime-deps.txt"
}

verify_deb_archive() {
  assert_size_budget ".deb" "$deb" "$DEB_BUDGET_BYTES"

  dpkg-deb --info "$deb" | tee "$proof_dir/dpkg-info.txt"
  dpkg-deb --contents "$deb" >"$proof_dir/dpkg-contents.txt"
  dpkg-deb --field "$deb" | tee "$proof_dir/dpkg-control-fields.txt"

  assert_control_field Package "pi-gui"
  assert_control_field Version "$debian_version"
  assert_control_field Architecture "amd64"
  assert_control_field Section "devel"
  assert_control_field Priority "optional"

  local description
  description="$(dpkg-deb --field "$deb" Description | head -n 1)"
  if [[ "$description" != "Codex-style desktop app for the pi coding agent" ]]; then
    fail "Unexpected Debian Description: $description"
  fi

  local dependencies
  dependencies="$(
    dpkg-deb --field "$deb" Depends |
      tr ',' '\n' |
      sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/[[:space:]]+\(.*\)$//'
  )"
  printf '%s\n' "$dependencies" >"$proof_dir/dpkg-dependencies.txt"
  for dependency in "${REQUIRED_DEPENDENCIES[@]}"; do
    if ! grep -Fx "$dependency" "$proof_dir/dpkg-dependencies.txt" >/dev/null; then
      fail "Debian package is missing dependency: $dependency"
    fi
  done
  for forbidden in "${FORBIDDEN_ELECTRON_DEPENDENCIES[@]}"; do
    if grep -E "^${forbidden}([[:space:]]|$|\|)" "$proof_dir/dpkg-dependencies.txt" >/dev/null; then
      fail "Debian package declares Electron dependency: $forbidden"
    fi
  done

  local contents="$proof_dir/dpkg-contents.txt"
  assert_contents "$contents" '\./opt/pi-gui/pi-gui$' "application executable"
  assert_contents "$contents" '\./opt/pi-gui/resources/bin/node$' "bundled node binary"
  assert_contents "$contents" '\./opt/pi-gui/resources/pi-core/dist/cli\.js$' "pi-core CLI entry"
  assert_contents "$contents" '\./opt/pi-gui/resources/pi-core/node_modules/node-pty/build/Release/pty\.node$' "linux-x64 node-pty module"
  assert_contents "$contents" '\./usr/share/applications/pi-gui\.desktop$' "desktop entry"
  assert_contents "$contents" '\./usr/share/icons/hicolor/512x512/apps/pi-gui\.png$' "512x512 icon"
  assert_contents "$contents" '\./usr/share/icons/hicolor/128x128/apps/pi-gui\.png$' "128x128 icon"

  local control_dir="$temporary_root/control"
  mkdir -p "$control_dir"
  dpkg-deb --control "$deb" "$control_dir"
  find "$control_dir" -maxdepth 1 -type f -print -exec sh -c 'printf "%s\n" "--- $1"; cat "$1"' _ {} \; \
    >"$proof_dir/dpkg-control-archive.txt"

  local postinst="$control_dir/postinst"
  local postrm="$control_dir/postrm"
  for control_script in "$postinst" "$postrm"; do
    if [[ ! -x "$control_script" ]]; then
      fail "Debian control script is missing or not executable: $control_script"
    fi
  done
  grep -F "update-alternatives --install /usr/bin/pi-gui pi-gui /opt/pi-gui/pi-gui 100" "$postinst" >/dev/null \
    || fail "postinst does not register /usr/bin/pi-gui via update-alternatives."
  grep -F "update-alternatives --remove pi-gui /opt/pi-gui/pi-gui" "$postrm" >/dev/null \
    || fail "postrm does not remove the pi-gui alternative."

  local extracted="$temporary_root/deb-root"
  dpkg-deb --extract "$deb" "$extracted"
  desktop-file-validate "$extracted/usr/share/applications/pi-gui.desktop" \
    2>&1 | tee "$proof_dir/desktop-file-validation.txt"
}

assert_installed_status() {
  local status
  status="$(dpkg-query --show --showformat='${Status}' pi-gui 2>/dev/null || true)"
  if [[ "$status" != "install ok installed" ]]; then
    fail "Unexpected pi-gui package status: '${status:-missing}'"
  fi
}

verify_install_upgrade_purge() {
  if dpkg-query --show pi-gui >/dev/null 2>&1; then
    fail "Refusing to replace an already installed pi-gui package."
  fi

  package_installed=true
  sudo env DEBIAN_FRONTEND=noninteractive dpkg -i "$deb" \
    2>&1 | tee "$proof_dir/install.log"
  assert_installed_status
  if [[ "$(readlink -f /usr/bin/pi-gui)" != "/opt/pi-gui/pi-gui" ]]; then
    fail "/usr/bin/pi-gui does not resolve to /opt/pi-gui/pi-gui after install."
  fi
  if [[ ! -x /usr/bin/pi-gui ]]; then
    fail "/usr/bin/pi-gui is not executable after install."
  fi
  node "$assert_script" /opt/pi-gui 2>&1 \
    | tee "$proof_dir/installed-runtime-deps.txt"

  sudo env DEBIAN_FRONTEND=noninteractive dpkg -i "$deb" \
    2>&1 | tee "$proof_dir/upgrade.log"
  assert_installed_status
  if [[ "$(readlink -f /usr/bin/pi-gui)" != "/opt/pi-gui/pi-gui" ]]; then
    fail "/usr/bin/pi-gui does not resolve to /opt/pi-gui/pi-gui after reinstall."
  fi
  if [[ ! -x /opt/pi-gui/pi-gui ]]; then
    fail "/opt/pi-gui/pi-gui is not executable after reinstall."
  fi
  node "$assert_script" /opt/pi-gui 2>&1 \
    | tee "$proof_dir/reinstalled-runtime-deps.txt"

  sudo env DEBIAN_FRONTEND=noninteractive dpkg -P pi-gui \
    2>&1 | tee "$proof_dir/purge.log"
  package_installed=false

  for removed_path in /opt/pi-gui /usr/bin/pi-gui /etc/alternatives/pi-gui; do
    if [[ -e "$removed_path" || -L "$removed_path" ]]; then
      fail "Debian package purge left behind: $removed_path"
    fi
  done
  if dpkg-query --show pi-gui >/dev/null 2>&1; then
    fail "pi-gui remains registered after package purge."
  fi
}

verify_appimage
verify_deb_archive
if $install_package; then
  verify_install_upgrade_purge
fi

echo "Verified Linux release artifacts for pi-gui $version in $release_dir"
