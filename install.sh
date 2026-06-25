#!/usr/bin/env bash
# Install Voice-to-Obsidian.
#
# Two paths:
#
#   NixOS:        builds helper via the flake (faster-whisper + cava +
#                 pw-record + pactl + xdg-open + glib are all wired into
#                 the wrapper's PATH at build time).
#
#   Everything    creates a venv at $PROJECT/.venv, pip installs
#   else:         faster-whisper, writes a wrapper into ~/.local/bin.
#
# Either way it then:
#   - links the extension into ~/.local/share/gnome-shell/extensions/
#   - compiles the GSettings schema
#   - enables the extension

set -euo pipefail

PROJECT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="voice-to-obsidian@daedalus.local"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
BIN_DIR="$HOME/.local/bin"
WRAPPER="$BIN_DIR/voice-to-obsidian"
VENV="$PROJECT/.venv"

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m  %s\n' "$*" >&2; }
die()  { printf '\033[1;31mxx\033[0m  %s\n' "$*" >&2; exit 1; }

is_nixos() {
    [[ -f /etc/NIXOS ]] && return 0
    if [[ -r /etc/os-release ]]; then
        grep -qi '^ID="\?nixos"\?' /etc/os-release && return 0
    fi
    return 1
}

mkdir -p "$BIN_DIR"

# --- 1. helper install (NixOS vs everything else) --------------------------
if is_nixos; then
    log "NixOS detected — using flake-based install"
    if ! command -v nix >/dev/null 2>&1; then
        die "nix command not found. Are you sure this is NixOS?"
    fi
    # Build the wrapped CLI. Output sits at $PROJECT/result/bin/voice-to-obsidian.
    log "nix build .#voice-to-obsidian"
    ( cd "$PROJECT" && nix build .#voice-to-obsidian --print-build-logs )
    BUILT="$PROJECT/result/bin/voice-to-obsidian"
    [[ -x "$BUILT" ]] || die "build did not produce $BUILT"
    log "Linking $WRAPPER -> $BUILT"
    ln -sfn "$BUILT" "$WRAPPER"
else
    log "Non-NixOS — creating Python venv at $VENV"
    python3 -m venv --copies "$VENV"
    "$VENV/bin/pip" install --quiet --upgrade pip
    "$VENV/bin/pip" install --quiet -r "$PROJECT/helper/requirements.txt"

    log "Writing wrapper CLI to $WRAPPER"
    cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$VENV/bin/python" "$PROJECT/helper/voice_to_obsidian.py" "\$@"
EOF
    chmod +x "$WRAPPER"
fi

# --- 2. PATH sanity --------------------------------------------------------
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add it to ~/.bashrc / ~/.zshrc." ;;
esac

# --- 3. extension symlink --------------------------------------------------
mkdir -p "$(dirname "$EXT_DIR")"
if [[ -L "$EXT_DIR" || -d "$EXT_DIR" ]]; then
    log "Refreshing extension link at $EXT_DIR"
    rm -rf "$EXT_DIR"
fi
ln -s "$PROJECT/extension" "$EXT_DIR"

# --- 4. compile schema -----------------------------------------------------
log "Compiling GSettings schema"
if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas "$PROJECT/extension/schemas"
elif is_nixos; then
    # glib-compile-schemas lives in glib's `dev` output on NixOS, which is
    # not on the user's PATH. Resolve it through the nix store.
    GLIB_DEV="$(nix build --no-link --print-out-paths 'nixpkgs#glib.dev' 2>/dev/null || true)"
    if [[ -n "$GLIB_DEV" && -x "$GLIB_DEV/bin/glib-compile-schemas" ]]; then
        "$GLIB_DEV/bin/glib-compile-schemas" "$PROJECT/extension/schemas"
    else
        warn "Could not resolve glib-compile-schemas from nixpkgs."
    fi
else
    warn "glib-compile-schemas not found. Install glib dev tools and re-run."
fi

# --- 5. enable extension ---------------------------------------------------
if command -v gnome-extensions >/dev/null 2>&1; then
    log "Enabling extension"
    gnome-extensions enable "$UUID" 2>/dev/null || \
        warn "Could not enable automatically. Log out + back in, then: gnome-extensions enable $UUID"
else
    warn "gnome-extensions CLI not found — enable the extension manually."
fi

# --- 6. dependency sanity --------------------------------------------------
check_bin() {
    if command -v "$1" >/dev/null 2>&1; then
        log "$2: $1 ✓"
    else
        warn "$2: $1 not found"
    fi
}

if is_nixos; then
    # On NixOS the wrapper carries its own PATH; user shell may not see
    # cava/pw-record. That's fine.
    log "Runtime binaries are wired into the wrapper's PATH via the flake."
else
    check_bin pw-record "Recorder (preferred)"
    command -v pw-record >/dev/null 2>&1 || check_bin ffmpeg "Recorder (fallback)"
    check_bin cava       "Waveform (panel widget)"
    check_bin pactl      "Default-source detection"
    check_bin xdg-open   "obsidian:// opener"
fi

cat <<EOF

Done.

================================================================
 NEXT STEPS  (also saved in vault: Projects/Voice to Obsidian.md)
================================================================

1) Log out + back in (Wayland), or Alt+F2 -> 'r' on X11.
   This is required for gnome-shell to discover the new extension.

2) After logging back in, run these checks in order:

     # Should print: idle
     $WRAPPER status

     # Should print: <some long alsa_input.* string>
     $WRAPPER default-source

     # Should print: "ENABLED" line
     gnome-extensions info $UUID

   If "info" says ENABLED but you don't see the mic in the top bar,
   try:
     gnome-extensions disable $UUID && gnome-extensions enable $UUID

   If "info" says the extension doesn't exist, the symlink got lost.
   Re-run this installer.

3) End-to-end test:

     # Headless — bypasses the panel button:
     $WRAPPER start ; sleep 3 ; $WRAPPER stop
     # Should print a "Voice Note YYYY-MM-DD HH-MM-SS" line and exit 0.
     # A matching .md file should appear at:
     #   /home/daedalus/Documents/Obsidian Vault/

4) UI test:

     • Click the mic icon in the GNOME top bar.
     • Icon should be replaced by a live CAVA oscilloscope waveform.
     • Speak for a few seconds.
     • Click again. Icon turns yellow while transcribing.
     • Desktop notification appears: "Saved: Voice Note …"
     • Obsidian opens the new note (via obsidian:// URI).
     • Global hotkey:  Super+Shift+R  toggles the same flow.

5) If the waveform doesn't appear but everything else works:
   The extension fell back to the red dot (cava unreachable). Check:
     journalctl --user -f -o cat | grep -i voice

6) Tweak config:
     • Through UI:   gnome-extensions prefs $UUID
     • From CLI:
         gsettings --schemadir $PROJECT/extension/schemas \\
           set org.gnome.shell.extensions.voice-to-obsidian \\
           whisper-model small.en
     • Useful keys:
         whisper-model      tiny.en | base.en | small.en | medium.en | large-v3
         whisper-language   en (blank = auto-detect)
         notes-subfolder    e.g. "Voice Notes"
         toggle-recording   ['<Super><Shift>r']
         open-after         true | false

7) Re-run this installer any time you edit extension/*.js (re-links,
   recompiles schemas, re-enables). Re-run after editing
   helper/voice_to_obsidian.py if you're on NixOS (rebuilds the
   wrapped binary).

================================================================

EOF
