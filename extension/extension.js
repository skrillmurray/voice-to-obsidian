// Voice to Obsidian — GNOME Shell extension (GNOME 45+)
//
// Top-bar mic button + global keybind. Both shell out to the
// `voice-to-obsidian` helper CLI which does the actual recording,
// transcription, and note writing.
//
// While recording, the panel icon is replaced by a live oscilloscope-
// style waveform driven by `cava`'s raw ASCII output.
//
// Indicator position and waveform appearance are fully GSettings-driven
// and respond live to changes from the prefs window.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Clutter from 'gi://Clutter';
import Cairo from 'cairo';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const STATE_IDLE = 'idle';
const STATE_RECORDING = 'recording';
const STATE_BUSY = 'busy';

const CAVA_BARS       = 24;   // cava's internal bar count
const CAVA_FRAMERATE  = 30;   // raw frames per second from cava
const TICK_INTERVAL_MS = 33;  // ring-buffer scroll/decay tick

const TAG = 'voice-to-obsidian';
const dlog = (msg) => log(`${TAG}: ${msg}`);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseHexColor(hex) {
    let s = (hex || '').replace('#', '').trim();
    if (s.length === 3) s = [...s].map(c => c + c).join('');
    if (s.length !== 6) return [0.92, 0.18, 0.22, 1.0]; // default red
    const r = parseInt(s.slice(0, 2), 16) / 255;
    const g = parseInt(s.slice(2, 4), 16) / 255;
    const b = parseInt(s.slice(4, 6), 16) / 255;
    if ([r, g, b].some(Number.isNaN)) return [0.92, 0.18, 0.22, 1.0];
    return [r, g, b, 1.0];
}

// ---------------------------------------------------------------------------
// Waveform — oscilloscope line driven by settings. Ring buffer of normalised
// amplitudes; one mirrored polyline above/below the centre line.
// ---------------------------------------------------------------------------

const Waveform = GObject.registerClass(
class Waveform extends St.DrawingArea {
    _init(settings) {
        super._init({
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
            style_class: 'voice-to-obsidian-waveform',
        });
        this._settings = settings;
        this._signalIds = [];

        this._readSettings();
        this._buf = new Float32Array(this._width);
        this._idx = 0;
        this._smoothed = 0;

        this._applySize();
        this.connect('repaint', this._onRepaint.bind(this));

        // Live updates.
        const watch = (key, handler) => {
            this._signalIds.push(
                this._settings.connect(`changed::${key}`, handler));
        };
        watch('waveform-width',  () => this._onSizeChanged());
        watch('waveform-height', () => this._onSizeChanged());
        watch('waveform-color', () => {
            this._color = parseHexColor(
                this._settings.get_string('waveform-color'));
            this.queue_repaint();
        });
        watch('waveform-line-thickness', () => {
            this._thickness =
                this._settings.get_double('waveform-line-thickness');
            this.queue_repaint();
        });
        watch('waveform-mirror', () => {
            this._mirror = this._settings.get_boolean('waveform-mirror');
            this.queue_repaint();
        });
        watch('waveform-smoothing', () => {
            this._alpha = this._settings.get_double('waveform-smoothing');
        });

        this.connect('destroy', () => {
            this._signalIds.forEach(id => this._settings.disconnect(id));
            this._signalIds = [];
        });
    }

    _readSettings() {
        const s = this._settings;
        this._width     = s.get_int('waveform-width');
        this._height    = s.get_int('waveform-height');
        this._color     = parseHexColor(s.get_string('waveform-color'));
        this._thickness = s.get_double('waveform-line-thickness');
        this._mirror    = s.get_boolean('waveform-mirror');
        this._alpha     = s.get_double('waveform-smoothing');
    }

    _applySize() {
        this.set_size(this._width, this._height);
        // CSS min-* keep the panel allocation right.
        this.style = `min-width: ${this._width}px; min-height: ${this._height}px;`;
    }

    _onSizeChanged() {
        const newW = this._settings.get_int('waveform-width');
        const newH = this._settings.get_int('waveform-height');

        if (newW !== this._width) {
            // Preserve the most recent samples we can.
            const next = new Float32Array(newW);
            const keep = Math.min(this._buf.length, newW);
            for (let i = 0; i < keep; i++) {
                const srcIdx = (this._idx - keep + i + this._buf.length)
                               % this._buf.length;
                next[newW - keep + i] = this._buf[srcIdx];
            }
            this._buf = next;
            this._idx = 0;
            this._width = newW;
        }
        this._height = newH;
        this._applySize();
        this.queue_repaint();
    }

    feedFrame(barValues) {
        if (!barValues || barValues.length === 0) return;
        let m = 0;
        for (let i = 0; i < barValues.length; i++)
            if (barValues[i] > m) m = barValues[i];
        const v = Math.max(0, Math.min(1, m / 100));
        // One-pole low-pass; alpha is the *previous* sample's weight.
        const a = this._alpha;
        this._smoothed = this._smoothed * a + v * (1 - a);
        this._push(this._smoothed);
    }

    _push(v) {
        this._buf[this._idx] = v;
        this._idx = (this._idx + 1) % this._buf.length;
        this.queue_repaint();
    }

    tick() {
        const last = (this._idx - 1 + this._buf.length) % this._buf.length;
        const v = this._buf[last] * 0.92;
        this._push(v < 0.002 ? 0 : v);
    }

    reset() {
        this._buf.fill(0);
        this._idx = 0;
        this._smoothed = 0;
        this.queue_repaint();
    }

    _drawLine(cr, mid, usable, sign, alphaMul) {
        const [r, g, b, a] = this._color;
        cr.setSourceRGBA(r, g, b, a * alphaMul);
        for (let i = 0; i < this._buf.length; i++) {
            const bufIdx = (this._idx + i) % this._buf.length;
            const v = this._buf[bufIdx];
            const x = i + 0.5;
            const y = mid + sign * v * usable;
            if (i === 0) cr.moveTo(x, y);
            else         cr.lineTo(x, y);
        }
        cr.stroke();
    }

    _onRepaint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const mid = this._mirror ? h / 2 : h - 1;
        const usable = this._mirror ? (h / 2 - 1) : (h - 2);

        cr.setLineWidth(this._thickness);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.setAntialias(Cairo.Antialias.SUBPIXEL);

        // Upper line (or the only line in non-mirror mode).
        this._drawLine(cr, mid, usable, -1, 1.0);
        if (this._mirror) {
            // Reflection — softer so the eye reads the top line as primary.
            this._drawLine(cr, mid, usable, +1, 0.55);
        }
        cr.$dispose();
    }
});

// ---------------------------------------------------------------------------
// CavaPipe — subprocess + raw frame parser. Calls cava via the helper so
// the wrapper's bundled PATH (cava, pactl) is inherited on NixOS.
// ---------------------------------------------------------------------------

class CavaPipe {
    constructor(helperPath, onFrame, onError) {
        this._helperPath = helperPath;
        this._onFrame = onFrame;
        this._onError = onError;
        this._proc = null;
        this._stdout = null;
        this._cancel = null;
        this._configPath = null;
    }

    isAvailable() {
        if (!this._helperPath || !GLib.file_test(
            this._helperPath, GLib.FileTest.IS_EXECUTABLE))
            return false;
        try {
            const proc = Gio.Subprocess.new(
                [this._helperPath, 'cava-available'],
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.wait_check(null);
            return true;
        } catch (_) {
            return false;
        }
    }

    _writeConfig() {
        const dir = GLib.get_user_runtime_dir() ||
            GLib.build_filenamev(['/tmp', `runtime-${GLib.get_user_name()}`]);
        GLib.mkdir_with_parents(dir, 0o700);
        const path = GLib.build_filenamev([dir, 'voice-to-obsidian-cava.conf']);

        const source = this._defaultPulseSource() || 'auto';

        const cfg = `
[general]
bars = ${CAVA_BARS}
framerate = ${CAVA_FRAMERATE}
autosens = 1
sleep_timer = 0
lower_cutoff_freq = 60
higher_cutoff_freq = 10000

[input]
method = pulse
source = ${source}

[smoothing]
noise_reduction = 0.20

[output]
method = raw
channels = mono
mono_option = average
raw_target = /dev/stdout
data_format = ascii
ascii_max_range = 100
bar_delimiter = 59
frame_delimiter = 10
`;
        const file = Gio.File.new_for_path(path);
        file.replace_contents(
            cfg, null, false, Gio.FileCreateFlags.NONE, null);
        return path;
    }

    _defaultPulseSource() {
        try {
            const proc = Gio.Subprocess.new(
                [this._helperPath, 'default-source'],
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE
            );
            const [ok, out] = proc.communicate_utf8(null, null);
            if (!ok) return '';
            return (out || '').trim();
        } catch (_) {
            return '';
        }
    }

    start() {
        if (this._proc) return true;
        if (!this.isAvailable()) {
            dlog('cava unavailable (helper missing); falling back to icon');
            return false;
        }
        try {
            this._configPath = this._writeConfig();
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                       Gio.SubprocessFlags.STDERR_SILENCE,
            });
            this._proc = launcher.spawnv(
                [this._helperPath, 'cava', '-p', this._configPath]);
            this._cancel = new Gio.Cancellable();
            this._stdout = new Gio.DataInputStream({
                base_stream: this._proc.get_stdout_pipe(),
                close_base_stream: true,
            });
            this._readLine();
            dlog('cava started');
            return true;
        } catch (e) {
            this._onError?.(e.message);
            this.stop();
            return false;
        }
    }

    _readLine() {
        if (!this._stdout) return;
        this._stdout.read_line_async(
            GLib.PRIORITY_DEFAULT, this._cancel,
            (stream, res) => {
                let line = null;
                try {
                    [line] = stream.read_line_finish_utf8(res);
                } catch (e) {
                    if (e.matches &&
                        e.matches(Gio.IOErrorEnum,
                                  Gio.IOErrorEnum.CANCELLED))
                        return;
                    return;
                }
                if (line === null) return; // EOF

                const vals = line.split(';')
                    .map(s => s.trim())
                    .filter(s => s.length > 0)
                    .map(s => parseInt(s, 10))
                    .filter(n => !Number.isNaN(n));
                if (vals.length > 0) this._onFrame?.(vals);
                this._readLine();
            }
        );
    }

    stop() {
        this._cancel?.cancel();
        this._cancel = null;
        if (this._stdout) {
            try { this._stdout.close(null); } catch (_) {}
            this._stdout = null;
        }
        if (this._proc) {
            try { this._proc.force_exit(); } catch (_) {}
            this._proc = null;
        }
        if (this._configPath) {
            try { GLib.unlink(this._configPath); } catch (_) {}
            this._configPath = null;
        }
    }
}

// ---------------------------------------------------------------------------
// VoiceIndicator — the panel button with icon + waveform.
// ---------------------------------------------------------------------------

const VoiceIndicator = GObject.registerClass(
class VoiceIndicator extends PanelMenu.Button {
    _init(helperPath, settings, onClick) {
        super._init(0.0, 'Voice to Obsidian', false);
        this._onClick = onClick;
        this._helperPath = helperPath;
        this._settings = settings;

        this._box = new St.BoxLayout({
            style_class: 'voice-to-obsidian-box',
            y_align: Clutter.ActorAlign.CENTER,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._box);

        this._icon = new St.Icon({
            icon_name: 'audio-input-microphone-symbolic',
            style_class: 'system-status-icon voice-to-obsidian-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._box.add_child(this._icon);

        this._waveform = new Waveform(this._settings);
        this._waveform.visible = false;
        this._box.add_child(this._waveform);

        this._cava = new CavaPipe(
            this._helperPath,
            (vals) => this._waveform.feedFrame(vals),
            (msg) => dlog(`cava error: ${msg}`),
        );

        this._tickId = 0;

        this.connect('button-press-event', () => {
            this._onClick();
            return Clutter.EVENT_STOP;
        });
        this.connect('touch-event', (_a, event) => {
            if (event.type() === Clutter.EventType.TOUCH_BEGIN) {
                this._onClick();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        dlog('indicator constructed');
    }

    setState(state) {
        this.remove_style_class_name('voice-recording');
        this.remove_style_class_name('voice-busy');

        switch (state) {
            case STATE_RECORDING:
                this.add_style_class_name('voice-recording');
                if (this._cava.start()) {
                    this._icon.visible = false;
                    this._waveform.visible = true;
                    this._waveform.reset();
                    this._startTick();
                } else {
                    this._icon.icon_name = 'media-record-symbolic';
                    this._icon.visible = true;
                    this._waveform.visible = false;
                }
                break;

            case STATE_BUSY:
                this._cava.stop();
                this._stopTick();
                this._waveform.visible = false;
                this._waveform.reset();
                this._icon.visible = true;
                this._icon.icon_name = 'content-loading-symbolic';
                this.add_style_class_name('voice-busy');
                break;

            case STATE_IDLE:
            default:
                this._cava.stop();
                this._stopTick();
                this._waveform.visible = false;
                this._waveform.reset();
                this._icon.visible = true;
                this._icon.icon_name = 'audio-input-microphone-symbolic';
                break;
        }
    }

    _startTick() {
        if (this._tickId) return;
        this._tickId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, TICK_INTERVAL_MS,
            () => { this._waveform.tick(); return GLib.SOURCE_CONTINUE; }
        );
    }

    _stopTick() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    destroy() {
        this._stopTick();
        this._cava?.stop();
        super.destroy();
    }
});

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default class VoiceToObsidianExtension extends Extension {
    enable() {
        dlog(`enable() in session '${Main.sessionMode.currentMode}'`);
        this._settings = this.getSettings();
        this._state = STATE_IDLE;
        this._positionSignals = [];

        this._indicator = new VoiceIndicator(
            this._helperPath(), this._settings, () => this.toggle());

        this._addIndicatorToStatusArea();

        Main.wm.addKeybinding(
            'toggle-recording',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW |
                Shell.ActionMode.POPUP | Shell.ActionMode.UNLOCK_SCREEN,
            () => this.toggle()
        );

        // React to position changes from prefs.
        this._positionSignals.push(
            this._settings.connect('changed::indicator-position',
                () => this._reposition()));
        this._positionSignals.push(
            this._settings.connect('changed::indicator-order',
                () => this._reposition()));

        dlog('enable() done');
    }

    disable() {
        Main.wm.removeKeybinding('toggle-recording');
        this._positionSignals.forEach(id =>
            this._settings?.disconnect(id));
        this._positionSignals = [];
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
        this._state = STATE_IDLE;
        dlog('disable() done');
    }

    _addIndicatorToStatusArea() {
        const box = this._settings.get_string('indicator-position');
        const order = this._settings.get_int('indicator-order');
        const validBoxes = new Set(['left', 'center', 'right']);
        const target = validBoxes.has(box) ? box : 'right';
        Main.panel.addToStatusArea(this.uuid, this._indicator, order, target);
    }

    _reposition() {
        if (!this._indicator) return;
        const parent = this._indicator.get_parent();
        if (parent) parent.remove_child(this._indicator);
        if (Main.panel.statusArea[this.uuid] === this._indicator)
            delete Main.panel.statusArea[this.uuid];
        this._addIndicatorToStatusArea();
        dlog('repositioned indicator');
    }

    _setState(s) {
        this._state = s;
        this._indicator?.setState(s);
    }

    _helperPath() {
        const configured = this._settings.get_string('helper-path');
        if (configured && configured.length > 0)
            return configured;
        return GLib.build_filenamev([
            GLib.get_home_dir(), '.local', 'bin', 'voice-to-obsidian',
        ]);
    }

    toggle() {
        if (this._state === STATE_BUSY) {
            Main.notify('Voice to Obsidian',
                'Still transcribing previous recording…');
            return;
        }
        if (this._state === STATE_RECORDING) {
            this._stop();
        } else {
            this._start();
        }
    }

    _spawn(args, onExit) {
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE |
                       Gio.SubprocessFlags.STDERR_PIPE,
            });
            const proc = launcher.spawnv(args);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res);
                    const ok = p.get_successful();
                    onExit?.(ok, stdout ?? '', stderr ?? '');
                } catch (e) {
                    onExit?.(false, '', e.message);
                }
            });
        } catch (e) {
            onExit?.(false, '', e.message);
        }
    }

    _start(retried = false) {
        this._setState(STATE_RECORDING);
        this._spawn([this._helperPath(), 'start'], (ok, _out, err) => {
            if (!ok) {
                const e = err || 'unknown error';
                if (!retried && /already recording/i.test(e)) {
                    dlog('stale recording detected, running reset and retrying');
                    this._spawn([this._helperPath(), 'reset'], () => {
                        this._start(true);
                    });
                    return;
                }
                this._setState(STATE_IDLE);
                Main.notify('Voice to Obsidian',
                    `Failed to start recording: ${e}`);
            }
        });
    }

    _stop() {
        this._setState(STATE_BUSY);
        this._spawn([this._helperPath(), 'stop'], (ok, out, err) => {
            this._setState(STATE_IDLE);
            if (!ok) {
                Main.notify('Voice to Obsidian',
                    `Transcription failed: ${err || 'unknown error'}`);
                return;
            }
            const title = (out || '').trim() || 'New voice note';
            Main.notify('Voice to Obsidian', `Saved: ${title}`);
        });
    }
}
