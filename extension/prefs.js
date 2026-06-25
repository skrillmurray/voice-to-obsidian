import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import Gdk from 'gi://Gdk';
import GObject from 'gi://GObject';

import { ExtensionPreferences } from
    'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const POSITIONS = ['left', 'center', 'right'];

export default class VoiceToObsidianPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        window.add(this._buildAppearancePage(settings));
        window.add(this._buildGeneralPage(settings));
        window.add(this._buildTranscriptionPage(settings));
    }

    // ----------------------------------------------------------------
    // Appearance — position, size, color, line style
    // ----------------------------------------------------------------

    _buildAppearancePage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'Appearance',
            icon_name: 'applications-graphics-symbolic',
        });

        // --- Placement ---
        const placement = new Adw.PreferencesGroup({
            title: 'Placement',
            description: 'Where the indicator lives in the top bar.',
        });
        page.add(placement);

        const posModel = new Gtk.StringList();
        POSITIONS.forEach(p => posModel.append(this._labelForPosition(p)));
        const posRow = new Adw.ComboRow({
            title: 'Panel section',
            subtitle: 'Left, center, or right group in the top bar',
            model: posModel,
            selected: POSITIONS.indexOf(settings.get_string('indicator-position')),
        });
        posRow.connect('notify::selected', () => {
            settings.set_string('indicator-position',
                POSITIONS[posRow.selected]);
        });
        placement.add(posRow);

        placement.add(this._mkSpinRow(settings, 'indicator-order',
            'Order within the section',
            'Insertion index. 0 = leftmost in the section, -1 = end.',
            -1, 32, 1, 0));

        // --- Size ---
        const size = new Adw.PreferencesGroup({
            title: 'Size',
            description: 'Width and height of the live waveform in pixels.',
        });
        page.add(size);

        size.add(this._mkSpinRow(settings, 'waveform-width',
            'Width', 'Wider = longer time window visible.',
            32, 600, 8, 0));
        size.add(this._mkSpinRow(settings, 'waveform-height',
            'Height', 'Bounded by the panel height.',
            12, 44, 1, 0));

        // --- Style ---
        const style = new Adw.PreferencesGroup({
            title: 'Style',
            description: 'How the waveform line is drawn.',
        });
        page.add(style);

        // Color: an EntryRow + a color picker button that updates it.
        const colorRow = new Adw.EntryRow({
            title: 'Color (hex)',
        });
        colorRow.set_text(settings.get_string('waveform-color'));
        colorRow.connect('changed', () => {
            const txt = colorRow.get_text();
            if (/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(txt))
                settings.set_string('waveform-color',
                    txt.startsWith('#') ? txt : '#' + txt);
        });

        const colorBtn = new Gtk.ColorDialogButton({
            valign: Gtk.Align.CENTER,
            dialog: new Gtk.ColorDialog({ with_alpha: false, modal: true }),
        });
        const rgba = new Gdk.RGBA();
        rgba.parse(settings.get_string('waveform-color'));
        colorBtn.set_rgba(rgba);
        colorBtn.connect('notify::rgba', () => {
            const c = colorBtn.get_rgba();
            const hex = '#' +
                [c.red, c.green, c.blue]
                    .map(v => Math.round(v * 255).toString(16).padStart(2, '0'))
                    .join('');
            colorRow.set_text(hex);
            settings.set_string('waveform-color', hex);
        });
        // Keep the picker in sync if the entry changes externally.
        settings.connect('changed::waveform-color', () => {
            const r = new Gdk.RGBA();
            if (r.parse(settings.get_string('waveform-color')))
                colorBtn.set_rgba(r);
        });
        colorRow.add_suffix(colorBtn);
        style.add(colorRow);

        style.add(this._mkDoubleSpinRow(settings, 'waveform-line-thickness',
            'Line thickness', 'Stroke width in pixels.',
            0.5, 6.0, 0.1, 1));

        const mirrorRow = new Adw.SwitchRow({
            title: 'Mirror above and below centerline',
            subtitle: 'Off = single line, fully positive amplitude.',
        });
        settings.bind('waveform-mirror', mirrorRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        style.add(mirrorRow);

        style.add(this._mkDoubleSpinRow(settings, 'waveform-smoothing',
            'Smoothing',
            'One-pole low-pass weight on previous sample. ' +
            '0 = none, 0.9 = very smooth.',
            0.0, 0.95, 0.05, 2));

        return page;
    }

    // ----------------------------------------------------------------
    // General — paths and behavior
    // ----------------------------------------------------------------

    _buildGeneralPage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'audio-input-microphone-symbolic',
        });

        const paths = new Adw.PreferencesGroup({ title: 'Paths' });
        page.add(paths);

        paths.add(this._mkEntryRow(settings, 'helper-path',
            'Helper binary',
            'Absolute path to the voice-to-obsidian CLI. ' +
            'Blank = ~/.local/bin/voice-to-obsidian.'));
        paths.add(this._mkEntryRow(settings, 'vault-path',
            'Obsidian vault',
            'Absolute path to the vault root.'));
        paths.add(this._mkEntryRow(settings, 'notes-subfolder',
            'Notes subfolder',
            'Relative to the vault root, e.g. "Voice Notes". ' +
            'Blank = vault root. Do not paste the full path.'));

        const behavior = new Adw.PreferencesGroup({ title: 'Behavior' });
        page.add(behavior);

        const openSwitch = new Adw.SwitchRow({
            title: 'Open note in Obsidian after transcription',
        });
        settings.bind('open-after', openSwitch, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        behavior.add(openSwitch);

        return page;
    }

    // ----------------------------------------------------------------
    // Transcription
    // ----------------------------------------------------------------

    _buildTranscriptionPage(settings) {
        const page = new Adw.PreferencesPage({
            title: 'Transcription',
            icon_name: 'preferences-desktop-locale-symbolic',
        });

        const tr = new Adw.PreferencesGroup({ title: 'faster-whisper' });
        page.add(tr);

        tr.add(this._mkEntryRow(settings, 'whisper-model',
            'Model',
            'tiny / base / small / medium / large-v3 (or *.en).'));
        tr.add(this._mkEntryRow(settings, 'whisper-language',
            'Language',
            'ISO 639-1 code (e.g. en). Blank = auto-detect.'));

        return page;
    }

    // ----------------------------------------------------------------
    // Utility row builders
    // ----------------------------------------------------------------

    _mkEntryRow(settings, key, title, subtitle) {
        const row = new Adw.EntryRow({ title });
        if (subtitle) row.set_tooltip_text(subtitle);
        row.set_text(settings.get_string(key));
        row.connect('changed', () => {
            settings.set_string(key, row.get_text());
        });
        return row;
    }

    _mkSpinRow(settings, key, title, subtitle, lo, hi, step, digits) {
        const adj = new Gtk.Adjustment({
            lower: lo, upper: hi, step_increment: step,
            page_increment: step * 10,
            value: settings.get_int(key),
        });
        const row = new Adw.SpinRow({
            title, subtitle: subtitle ?? '',
            adjustment: adj, digits,
        });
        // Listen on the adjustment, not the row — SpinRow has no 'changed'.
        let suppress = false;
        adj.connect('value-changed', () => {
            if (suppress) return;
            const v = Math.round(adj.value);
            if (v !== settings.get_int(key)) settings.set_int(key, v);
        });
        settings.connect(`changed::${key}`, () => {
            const v = settings.get_int(key);
            if (v !== Math.round(adj.value)) {
                suppress = true;
                adj.value = v;
                suppress = false;
            }
        });
        return row;
    }

    _mkDoubleSpinRow(settings, key, title, subtitle, lo, hi, step, digits) {
        const adj = new Gtk.Adjustment({
            lower: lo, upper: hi, step_increment: step,
            page_increment: step * 10,
            value: settings.get_double(key),
        });
        const row = new Adw.SpinRow({
            title, subtitle: subtitle ?? '',
            adjustment: adj, digits,
        });
        let suppress = false;
        adj.connect('value-changed', () => {
            if (suppress) return;
            if (Math.abs(adj.value - settings.get_double(key)) > 1e-9)
                settings.set_double(key, adj.value);
        });
        settings.connect(`changed::${key}`, () => {
            const v = settings.get_double(key);
            if (Math.abs(v - adj.value) > 1e-9) {
                suppress = true;
                adj.value = v;
                suppress = false;
            }
        });
        return row;
    }

    _labelForPosition(p) {
        return p[0].toUpperCase() + p.slice(1);
    }
}
