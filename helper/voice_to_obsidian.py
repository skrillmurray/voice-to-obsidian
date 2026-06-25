#!/usr/bin/env python3
"""voice-to-obsidian — CLI helper invoked by the GNOME extension.

Subcommands:
  start    Begin recording from the default mic to a temp WAV.
  stop     Stop recording, transcribe with faster-whisper, write a Markdown
           note into the Obsidian vault, optionally open it.
  toggle   Convenience: stop if running, else start.
  status   Print 'recording' or 'idle' and exit.

State (PID file + WAV path) lives under $XDG_RUNTIME_DIR/voice-to-obsidian/.
Configuration is read from GSettings
(org.gnome.shell.extensions.voice-to-obsidian) when available, with
environment variable overrides for headless use.

stdout: a single line (note title) on a successful 'stop' — the extension
displays this in the notification.
stderr: human-readable error messages.
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.parse
from pathlib import Path

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

DEFAULTS = {
    "vault_path": "/home/daedalus/Documents/Obsidian Vault",
    "notes_subfolder": "",
    "whisper_model": "small.en",
    "whisper_language": "en",
    "open_after": True,
}

GSETTINGS_SCHEMA = "org.gnome.shell.extensions.voice-to-obsidian"
EXTENSION_UUID = "voice-to-obsidian@daedalus.local"
DCONF_PATH = "/org/gnome/shell/extensions/voice-to-obsidian"


def _strip_quotes(s: str) -> str:
    s = s.strip()
    if len(s) >= 2 and s[0] in "'\"" and s[-1] == s[0]:
        return s[1:-1]
    return s


def _extension_schemas_dir() -> str | None:
    """Find the extension's compiled schemas directory.

    The schema lives in the extension's own folder (not in
    $XDG_DATA_DIRS/glib-2.0/schemas), so plain `gsettings get` can't find
    it — we have to pass --schemadir or read dconf directly.
    """
    bases = [
        os.environ.get("XDG_DATA_HOME"),
        os.path.join(os.path.expanduser("~"), ".local", "share"),
        "/usr/share",
        "/usr/local/share",
    ]
    for base in bases:
        if not base:
            continue
        p = Path(base) / "gnome-shell" / "extensions" / EXTENSION_UUID / "schemas"
        if p.is_dir():
            return str(p)
    return None


def _dconf_get(key: str) -> str | None:
    """Read a key directly from dconf.

    dconf doesn't need the schema to be installed in standard locations.
    Returns None if the key has never been set (so the caller falls back
    to the schema's default).
    """
    if not shutil.which("dconf"):
        return None
    dconf_key = f"{DCONF_PATH}/{key}"
    try:
        out = subprocess.run(
            ["dconf", "read", dconf_key],
            check=False, capture_output=True, text=True, timeout=2,
        ).stdout.strip()
    except subprocess.TimeoutExpired:
        return None
    if not out:
        return None  # key never set — caller uses default
    return _strip_quotes(out)


def _gsettings_get(key: str) -> str | None:
    """Look up a GSettings value, preferring dconf so we don't need the
    schema to be on any standard path."""
    # dconf only knows about keys the user explicitly set; that's exactly
    # the case where the helper's default would be wrong.
    val = _dconf_get(key)
    if val is not None:
        return val
    # If the user hasn't customised the key, fall through to gsettings
    # with an explicit schemadir so we still pick up the schema default.
    schemadir = _extension_schemas_dir()
    if not schemadir or not shutil.which("gsettings"):
        return None
    try:
        out = subprocess.run(
            ["gsettings", "--schemadir", schemadir, "get",
             GSETTINGS_SCHEMA, key],
            check=True, capture_output=True, text=True, timeout=2,
        ).stdout.strip()
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        return None
    return _strip_quotes(out)


def load_config() -> dict:
    cfg = dict(DEFAULTS)
    for k in ("vault_path", "notes_subfolder", "whisper_model",
              "whisper_language"):
        # env override (V2O_VAULT_PATH etc.)
        env = os.environ.get(f"V2O_{k.upper()}")
        if env is not None:
            cfg[k] = env
            continue
        g = _gsettings_get(k.replace("_", "-"))
        if g is not None and g != "":
            cfg[k] = g
    # boolean
    env_open = os.environ.get("V2O_OPEN_AFTER")
    if env_open is not None:
        cfg["open_after"] = env_open.lower() in ("1", "true", "yes", "on")
    else:
        g = _gsettings_get("open-after")
        if g is not None:
            cfg["open_after"] = g.lower() == "true"
    return cfg


# ---------------------------------------------------------------------------
# Runtime state (PID file, audio file)
# ---------------------------------------------------------------------------

def _runtime_dir() -> Path:
    base = os.environ.get("XDG_RUNTIME_DIR") or f"/tmp/runtime-{os.getuid()}"
    d = Path(base) / "voice-to-obsidian"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _pid_file() -> Path:
    return _runtime_dir() / "recorder.pid"


def _wav_file() -> Path:
    return _runtime_dir() / "recording.wav"


_RECORDER_NAMES = {"pw-record", "ffmpeg", "parec"}


def _proc_comm(pid: int) -> str:
    """Return the process's executable name (truncated), or empty string."""
    try:
        with open(f"/proc/{pid}/comm", "r") as f:
            return f.read().strip()
    except OSError:
        return ""


def _running_pid() -> int | None:
    pf = _pid_file()
    if not pf.exists():
        return None
    try:
        pid = int(pf.read_text().strip())
    except ValueError:
        pf.unlink(missing_ok=True)
        return None
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        pf.unlink(missing_ok=True)
        return None
    except PermissionError:
        # Process exists but isn't ours — somebody else owns this PID
        # (PID reuse), so our recorder is gone.
        pf.unlink(missing_ok=True)
        return None
    # Process is alive — but is it actually our recorder, or did the PID
    # get reused after a crash / suspend? Cross-check /proc/<pid>/comm.
    comm = _proc_comm(pid)
    if comm and comm not in _RECORDER_NAMES:
        # Stale PID file pointing at an unrelated process. Drop it.
        pf.unlink(missing_ok=True)
        return None
    return pid


# ---------------------------------------------------------------------------
# Audio capture (PipeWire / pw-record)
# ---------------------------------------------------------------------------

def _recorder_cmd(out_wav: Path) -> list[str]:
    """Prefer pw-record; fall back to ffmpeg or parec."""
    if shutil.which("pw-record"):
        # 16 kHz mono — what whisper expects internally anyway.
        return [
            "pw-record",
            "--format=s16",
            "--rate=16000",
            "--channels=1",
            str(out_wav),
        ]
    if shutil.which("ffmpeg"):
        return [
            "ffmpeg", "-loglevel", "error", "-y",
            "-f", "pulse", "-i", "default",
            "-ac", "1", "-ar", "16000",
            str(out_wav),
        ]
    if shutil.which("parec"):
        # parec writes raw PCM; wrap in sox/ffmpeg if needed. Disabled here.
        pass
    raise RuntimeError(
        "No recorder available. Install pw-record (PipeWire) or ffmpeg."
    )


def cmd_start() -> int:
    if _running_pid() is not None:
        print("Already recording.", file=sys.stderr)
        return 1

    wav = _wav_file()
    wav.unlink(missing_ok=True)

    cmd = _recorder_cmd(wav)
    # Detach from the GNOME shell parent so it survives the spawn return.
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    _pid_file().write_text(str(proc.pid))
    return 0


def cmd_stop(cfg: dict) -> int:
    pid = _running_pid()
    if pid is None:
        print("Not currently recording.", file=sys.stderr)
        return 1

    # Graceful stop — pw-record/ffmpeg flush WAV header on SIGTERM/SIGINT.
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass

    # Wait briefly for the file to be closed.
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            break
        time.sleep(0.1)
    _pid_file().unlink(missing_ok=True)

    wav = _wav_file()
    if not wav.exists() or wav.stat().st_size < 1024:
        print("Recording is empty or too short.", file=sys.stderr)
        return 2

    text, duration = transcribe(wav, cfg)
    text = text.strip()
    if not text:
        print("Transcription produced no text.", file=sys.stderr)
        return 3

    note_path, title = write_note(text, duration, cfg)
    if cfg.get("open_after", True):
        open_in_obsidian(note_path, cfg)

    # Single line on stdout — the extension shows this in its notification.
    print(title)
    return 0


def cmd_toggle(cfg: dict) -> int:
    if _running_pid() is not None:
        return cmd_stop(cfg)
    return cmd_start()


def cmd_status() -> int:
    print("recording" if _running_pid() is not None else "idle")
    return 0


def cmd_reset() -> int:
    """Force-clear any in-progress recording state.

    Useful after a suspend/resume where pw-record may be wedged but its PID
    file is still on disk, blocking new recordings. Kills the recorder
    process if alive, then removes the PID file and any partial WAV.
    """
    pid = _running_pid()
    if pid is not None:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                break
            # Give it a moment to clean up between signals.
            time.sleep(0.2)
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
    _pid_file().unlink(missing_ok=True)
    _wav_file().unlink(missing_ok=True)
    print("reset")
    return 0


def cmd_default_source() -> int:
    """Print the default Pulse/Pipewire input source name, or empty."""
    if not shutil.which("pactl"):
        return 0
    try:
        out = subprocess.run(
            ["pactl", "get-default-source"],
            check=True, capture_output=True, text=True, timeout=2,
        ).stdout.strip()
        print(out)
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        pass
    return 0


def cmd_cava_available() -> int:
    """Return success only when cava is reachable through this wrapper."""
    return 0 if shutil.which("cava") else 127


def cmd_cava(passthrough_args: list[str]) -> int:
    """Transparent passthrough to cava.

    The GNOME extension calls `voice-to-obsidian cava -p <config>` so cava
    runs with the wrapper's PATH (which includes cava on NixOS), rather
    than needing cava on the user's session PATH.
    """
    if not shutil.which("cava"):
        print("cava is not available in this wrapper's PATH.", file=sys.stderr)
        return 127
    os.execvp("cava", ["cava", *passthrough_args])


# ---------------------------------------------------------------------------
# Transcription
# ---------------------------------------------------------------------------

def transcribe(wav: Path, cfg: dict) -> tuple[str, float]:
    """Return (text, duration_seconds). Uses faster-whisper."""
    try:
        from faster_whisper import WhisperModel
    except ImportError as e:
        raise RuntimeError(
            "faster-whisper not installed. Run install.sh or "
            "pip install faster-whisper in the helper venv."
        ) from e

    model_id = cfg["whisper_model"]
    language = cfg["whisper_language"] or None

    # CPU defaults; flip compute_type to float16 + device='cuda' if you have
    # a GPU. int8 is the best CPU/quality tradeoff for small/medium models.
    device = os.environ.get("V2O_DEVICE", "cpu")
    compute_type = os.environ.get(
        "V2O_COMPUTE_TYPE",
        "float16" if device == "cuda" else "int8",
    )

    model = WhisperModel(model_id, device=device, compute_type=compute_type)
    segments, info = model.transcribe(
        str(wav),
        language=language,
        vad_filter=True,
        beam_size=1,
    )
    text = " ".join(seg.text.strip() for seg in segments).strip()
    return text, float(info.duration or 0.0)


# ---------------------------------------------------------------------------
# Note writing
# ---------------------------------------------------------------------------

_FILENAME_SCRUB = re.compile(r"[^A-Za-z0-9 _\-]")


def _safe_filename(name: str) -> str:
    return _FILENAME_SCRUB.sub("", name).strip() or "Voice Note"


def write_note(text: str, duration: float, cfg: dict) -> tuple[Path, str]:
    vault = Path(cfg["vault_path"]).expanduser().resolve()
    if not vault.is_dir():
        raise RuntimeError(f"Vault path does not exist: {vault}")

    # `notes_subfolder` is expected to be a path *relative to the vault*
    # (e.g. "Voice Notes" or "Daily/Audio"). Be forgiving if the user
    # pasted the full absolute path through the prefs UI:
    #   - if it lives inside the vault, strip the vault prefix
    #   - otherwise fall back to just the leaf name
    subfolder_raw = cfg["notes_subfolder"].strip()
    if subfolder_raw:
        sp = Path(subfolder_raw).expanduser()
        if sp.is_absolute():
            try:
                sp_resolved = sp.resolve()
                rel = sp_resolved.relative_to(vault)
                subfolder = str(rel)
            except ValueError:
                # Absolute path that isn't under the vault — use the leaf.
                subfolder = sp.name
        else:
            subfolder = str(sp)
        subfolder = subfolder.strip("/")
    else:
        subfolder = ""

    folder = vault / subfolder if subfolder else vault
    try:
        folder.resolve().relative_to(vault)
    except ValueError as e:
        raise RuntimeError(
            f"Notes subfolder must stay inside the vault: {subfolder_raw}"
        ) from e
    folder.mkdir(parents=True, exist_ok=True)

    now = dt.datetime.now()
    stamp = now.strftime("%Y-%m-%d %H-%M-%S")
    title = f"Voice Note {stamp}"
    filename = _safe_filename(title) + ".md"
    path = folder / filename

    # Avoid clobbering an existing note with the same timestamp.
    n = 2
    while path.exists():
        path = folder / (_safe_filename(f"{title} ({n})") + ".md")
        n += 1

    mins, secs = divmod(int(round(duration)), 60)
    iso = now.isoformat(timespec="seconds")

    frontmatter = (
        "---\n"
        f"title: \"{title}\"\n"
        "tags: [voice-note]\n"
        f"created: {iso}\n"
        f"duration: \"{mins}:{secs:02d}\"\n"
        f"model: faster-whisper / {cfg['whisper_model']}\n"
        "---\n\n"
    )

    body = f"# {title}\n\n{text}\n"
    path.write_text(frontmatter + body, encoding="utf-8")
    return path, title


# ---------------------------------------------------------------------------
# Open in Obsidian
# ---------------------------------------------------------------------------

def open_in_obsidian(note_path: Path, cfg: dict) -> None:
    vault = Path(cfg["vault_path"]).expanduser()
    try:
        relative = note_path.relative_to(vault)
    except ValueError:
        return
    # obsidian:// expects URL-encoded vault name + file path (no .md needed
    # but harmless).
    vault_name = vault.name
    file_arg = str(relative).rsplit(".md", 1)[0]
    uri = (
        "obsidian://open?"
        f"vault={urllib.parse.quote(vault_name)}"
        f"&file={urllib.parse.quote(file_arg)}"
    )
    opener = shutil.which("xdg-open") or shutil.which("gio")
    if not opener:
        return
    if opener.endswith("gio"):
        subprocess.Popen([opener, "open", uri],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        subprocess.Popen([opener, uri],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def main(argv: list[str]) -> int:
    # Manual subcommand routing so `cava` can take arbitrary passthrough
    # args without argparse trying to interpret them.
    if not argv:
        print("usage: voice-to-obsidian {start|stop|toggle|status|"
              "reset|default-source|cava-available|cava ...}",
              file=sys.stderr)
        return 2

    cmd = argv[0]
    rest = argv[1:]
    cfg = load_config()

    try:
        if cmd == "start":   return cmd_start()
        if cmd == "stop":    return cmd_stop(cfg)
        if cmd == "toggle":  return cmd_toggle(cfg)
        if cmd == "status":  return cmd_status()
        if cmd == "reset":   return cmd_reset()
        if cmd == "default-source":
            return cmd_default_source()
        if cmd == "cava-available":
            return cmd_cava_available()
        if cmd == "cava":    return cmd_cava(rest)
        if cmd in ("-h", "--help", "help"):
            print("usage: voice-to-obsidian "
                  "{start|stop|toggle|status|reset|default-source|"
                  "cava-available|cava ...}")
            return 0
    except Exception as e:
        print(f"voice-to-obsidian: {e}", file=sys.stderr)
        return 10

    print(f"voice-to-obsidian: unknown command: {cmd}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
