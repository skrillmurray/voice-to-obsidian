# Voice to Obsidian

A GNOME Shell extension + Python helper that records audio from your mic,
transcribes it locally with faster-whisper, and drops the result into your
Obsidian vault as a new note.

```
mic ─► pw-record ─► WAV ─► faster-whisper ─► Markdown ─► vault
                                                 │
                                                 └─► obsidian:// open

panel ─► cava (raw ascii) ─► waveform (Cairo) ─► gnome-shell
```

Everything runs on-device. Nothing leaves the machine.

## Components

```
voice-to-obsidian/
├── extension/                  GNOME Shell extension (GJS, ES modules)
│   ├── metadata.json
│   ├── extension.js            Panel button + keybind + CAVA waveform
│   ├── prefs.js                Adw preferences window
│   ├── stylesheet.css
│   └── schemas/                GSettings schema (config + keybind)
├── helper/
│   ├── voice_to_obsidian.py    CLI: start / stop / toggle / status
│   └── requirements.txt        faster-whisper
├── flake.nix                   NixOS install (wraps helper with cava/pw/etc)
├── install.sh                  Detects NixOS; otherwise venv + wrapper
└── README.md
```

## Requirements

- GNOME Shell 45+ (tested on 50)
- Python 3.10+ (tested on 3.13)
- `pw-record` (PipeWire) **or** `ffmpeg` — audio capture
- `cava` — live waveform in the panel button (optional; falls back to a
  pulsing red dot if missing)
- `pactl` — used to detect the default mic source for cava
- `xdg-open` — opens the new note in Obsidian via `obsidian://` URI
- ~500 MB disk for the `small.en` whisper model (downloaded on first run)

## Install

```bash
cd ~/Projects/voice-to-obsidian
./install.sh
```

The installer auto-detects NixOS and routes accordingly:

- **NixOS** — runs `nix build .#voice-to-obsidian`, then symlinks the
  resulting wrapper into `~/.local/bin/voice-to-obsidian`. cava,
  pw-record, ffmpeg, glib, pactl, and xdg-utils are all baked into the
  wrapper's PATH at build time, so the helper works regardless of what's
  in your user environment.
- **Everything else** — creates a `.venv`, pip-installs faster-whisper,
  writes a thin bash wrapper that exec's the venv Python.

Then log out + back in (Wayland) — or `Alt+F2` → `r` on X11 — to load the
extension.

### Manual NixOS build (without install.sh)

```bash
cd ~/Projects/voice-to-obsidian
nix build .#voice-to-obsidian
./result/bin/voice-to-obsidian status     # smoke test
```

Or hack on the helper inside a dev shell:

```bash
nix develop
python helper/voice_to_obsidian.py status
```

## Configuration

Open **Settings → Extensions → Voice to Obsidian → ⚙**, or:

```bash
gsettings list-recursively org.gnome.shell.extensions.voice-to-obsidian
gsettings set org.gnome.shell.extensions.voice-to-obsidian whisper-model small.en
gsettings set org.gnome.shell.extensions.voice-to-obsidian vault-path "/path/to/Vault"
gsettings set org.gnome.shell.extensions.voice-to-obsidian toggle-recording "['<Super><Shift>r']"
```

Headless overrides (useful for testing without GNOME loaded):

```bash
V2O_VAULT_PATH=/tmp/test-vault V2O_WHISPER_MODEL=tiny voice-to-obsidian toggle
```

## Post-install checklist (after first logout/login)

```bash
# 1. helper sanity
~/.local/bin/voice-to-obsidian status            # idle
~/.local/bin/voice-to-obsidian default-source    # alsa_input.* (your mic)

# 2. extension loaded
gnome-extensions info voice-to-obsidian@daedalus.local   # State: ENABLED

# 3. headless smoke test
~/.local/bin/voice-to-obsidian start; sleep 3; ~/.local/bin/voice-to-obsidian stop
# → prints a "Voice Note <timestamp>" line; .md file appears in the vault

# 4. UI test — click the mic in the top bar, or Super+Shift+R
#    Expect: icon swaps to live CAVA waveform during recording.

# Live logs while testing:
journalctl --user -f -o cat | grep -i voice
```

If the panel button doesn't show after `info` reports ENABLED:

```bash
gnome-extensions disable voice-to-obsidian@daedalus.local
gnome-extensions enable  voice-to-obsidian@daedalus.local
```

When you edit source files:

| Edited | Re-run |
|---|---|
| `extension/*.js` or `stylesheet.css` | `./install.sh` + logout/login |
| `extension/schemas/*.xml` | `./install.sh` + logout/login |
| `helper/voice_to_obsidian.py` | `nix build .#voice-to-obsidian` (NixOS) |
| `flake.nix` | `nix build .#voice-to-obsidian` |

## Usage

- Click the mic icon in the top bar to start.
  - Panel switches to a **live CAVA waveform** driven by your mic input.
  - If cava isn't installed, a **pulsing red dot** is shown instead.
- Click again to stop. Icon turns **yellow** = transcribing.
- Or press `Super+Shift+R` to toggle.
- On finish, you'll get a desktop notification with the note title, and
  (by default) Obsidian will jump to the new note.

### How the waveform works

- A second `St.DrawingArea` lives next to the icon in the panel button.
- When recording starts, `cava` is spawned with a temp config that writes
  ASCII bar values (`12;45;33;…`) at 30 fps to stdout.
- Each line is reduced to a normalized amplitude sample and drawn into a
  scrolling mirrored oscilloscope line via Cairo.
- A short decay tick (~33 ms) fades samples down if the stream stalls — so
  the panel never looks frozen.
- On stop or disable, the cava subprocess is killed and the temp config
  is removed.

### Picking the mic source

cava in `method = pulse` mode defaults to the **default sink monitor**
(speakers), not the mic. The extension fixes this by calling
`pactl get-default-source` at start and writing that source name into
cava's config. If pactl isn't available, it falls back to `auto` and
you'll see desktop audio movement instead of mic movement — usually still
acceptable but not ideal.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Icon doesn't appear | Extension not loaded — log out/in, then `gnome-extensions enable voice-to-obsidian@daedalus.local` |
| "Failed to start recording" | `pw-record`/`ffmpeg` not on PATH where the helper runs. On NixOS, rebuild with the flake so PATH is baked in. |
| "Recording is empty" | Mic muted or wrong default source — check `pavucontrol` / `helvum` |
| Waveform missing while recording | cava not installed or not on PATH — install it, or accept the red-dot fallback |
| Waveform shows desktop audio | `pactl` missing or default source isn't your mic — set it explicitly in your audio mixer |
| "faster-whisper not installed" | Non-NixOS: venv broken, re-run `install.sh`. NixOS: re-run `nix build`. |
| Note saved but Obsidian doesn't open | xdg MIME handler for `obsidian://` not registered — install Obsidian (AppImage/native) first |
| Transcription very slow | Drop the model to `tiny.en` or `base.en` |
| Wrong language | Set `whisper-language` or use a multilingual model (drop `.en` suffix) |

## Live logs

```bash
journalctl --user -f /usr/bin/gnome-shell    # extension logs, incl. cava errors
voice-to-obsidian status                     # helper state
```
