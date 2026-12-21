// SPDX-License-Identifier: GPL-2.0-or-later
//
// Screenshot Editor
//
// Optionally opens a separate annotation editor on screenshots taken with GNOME
// Shell's own screenshot UI (Print key, quick-settings button).
//
// Why this is safe for the shell:
//  - The extension adds a toggle to GNOME's screenshot UI and snapshots its
//    state when a save starts. GNOME still saves the PNG and copies it to
//    the clipboard; the extension reacts to the 'screenshot-taken' signal.
//  - With the "play-sound" setting off,
//    Meta.SoundPlayer.play_from_theme() skips the 'screen-capture' sound.
//    InjectionManager restores the original on disable.
//  - The editor is a separate process (a desktop-file launch, or a plain
//    `gjs -m` subprocess as a fallback). No editor code runs inside the shell.
//  - For a screenshot that opens in the editor, GNOME's "Screenshot captured"
//    notification is withdrawn before its banner shows: it would cover the
//    editor's Copy and Save buttons. The editor asks for a "Screenshot saved"
//    notification instead when it saves.
//  - D-Bus exports three methods for the editor: CopyImage(ay), which
//    validates its input and hands the PNG to St.Clipboard exactly as GNOME's
//    own _storeScreenshot() does, so a copy outlives the editor window;
//    ClaimScreenshot(s), which tells the editor whether a file is a screenshot
//    this extension just handed to it (only those may be deleted on close
//    when "keep-screenshots" is off); and NotifySaved(s), which shows the
//    saved notification.
//  - Everything is undone in disable(): signal handler, pending timeout,
//    method overrides, capture toggle, pending thumbnail loads, D-Bus object
//    and bus name.

import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Screenshot from 'resource:///org/gnome/shell/ui/screenshot.js';

import {CaptureRequests} from './captureRequests.js';

Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_at_scale_async', 'new_from_stream_finish');

const DESKTOP_ID = 'info.katsarov.ScreenshotEditor.desktop';

// 0 launches synchronously from the signal handler; raise it if the editor
// ever needs to wait for the screenshot UI to finish closing.
const LAUNCH_DELAY_MS = 0;

// Main.screenshotUI._currentMode values (private, see screenshot.js UIMode):
// SCREENSHOT = 0, SCREENCAST = 1, SCREENSHOT_ONLY = 2. The portal
// (InteractiveScreenshot) uses SCREENSHOT_ONLY, and the mode is never reset
// after open(), so only SCREENSHOT means "the user pressed Print".
const UI_MODE_SCREENSHOT = 0;

// Keep in-flight saves across disable/re-enable, so overlapping saves are
// not attributed to the newly enabled selector.
const captureRequests = new CaptureRequests();

// The sound GNOME plays in captureScreenshot() and the screenshot D-Bus API.
const SHUTTER_SOUND = 'screen-capture';

// Source icon of GNOME's screenshot notification (screenshot.js), also used
// for the saved notification.
const SCREENSHOT_ICON = 'screenshot-recorded-symbolic';

// Longest side of the saved notification's thumbnail, in pixels.
const THUMBNAIL_SIZE = 256;

// Named explicitly rather than read from metadata.json, as in prefs.js.
const SCHEMA_ID = 'org.gnome.shell.extensions.screenshot-editor';

const SERVICE_NAME = 'info.katsarov.ScreenshotEditor.Shell';
const OBJECT_PATH = '/info/katsarov/ScreenshotEditor/Shell';

const MAX_PNG_BYTES = 64 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Screenshots handed to the editor but not claimed yet (e.g. it failed to
// start) are forgotten after this many, oldest first.
const MAX_PENDING_CLAIMS = 50;

const SERVICE_XML = `
<node>
  <interface name="${SERVICE_NAME}">
    <method name="CopyImage">
      <arg name="png" type="ay" direction="in"/>
    </method>
    <method name="ClaimScreenshot">
      <arg name="path" type="s" direction="in"/>
      <arg name="handed_off" type="b" direction="out"/>
    </method>
    <method name="NotifySaved">
      <arg name="path" type="s" direction="in"/>
    </method>
  </interface>
</node>
`;

function invalidArgs(message) {
    return new GLib.Error(Gio.DBusError, Gio.DBusError.INVALID_ARGS, message);
}

// Accepts the Uint8Array that GJS unpacks 'ay' into, or a GLib.Bytes, and
// returns validated PNG data as GLib.Bytes.
function pngToBytes(png) {
    let bytes, data;
    if (png instanceof GLib.Bytes) {
        bytes = png;
        data = png.toArray();
    } else if (png instanceof Uint8Array) {
        bytes = new GLib.Bytes(png);
        data = png;
    } else {
        throw invalidArgs('CopyImage expects a byte array');
    }

    if (data.length > MAX_PNG_BYTES)
        throw invalidArgs(`Image is too large (${data.length} bytes, max ${MAX_PNG_BYTES})`);
    if (data.length < PNG_SIGNATURE.length || PNG_SIGNATURE.some((b, i) => data[i] !== b))
        throw invalidArgs('Data is not a PNG image');

    return bytes;
}

// Withdraws GNOME's "Screenshot captured" notification. _storeScreenshot()
// adds a new source for it right before 'screenshot-taken' is emitted, so it
// is the newest source with the screenshot icon. (Source.iconName reads a
// property Source does not have, hence icon.get_names().)
function dismissCapturedNotification() {
    try {
        const source = Main.messageTray.getSources().findLast(s =>
            s.icon instanceof Gio.ThemedIcon && s.icon.get_names().includes(SCREENSHOT_ICON));
        source?.notifications.at(-1)?.destroy();
    } catch (e) {
        console.error('Screenshot Editor: could not dismiss the screenshot notification', e);
    }
}

// The image scaled down, as the St.ImageContent GNOME's own notification
// uses (it keeps the aspect ratio). GdkPixbuf decodes it in a thread.
async function loadThumbnail(file, cancellable) {
    const stream = await file.read_async(GLib.PRIORITY_DEFAULT, cancellable);
    let pixbuf;
    try {
        pixbuf = await GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            stream, THUMBNAIL_SIZE, THUMBNAIL_SIZE, true, cancellable);
    } finally {
        stream.close(null);
    }
    if (!pixbuf.has_alpha)
        pixbuf = pixbuf.add_alpha(false, 0, 0, 0);

    const content = St.ImageContent.new_with_preferred_size(pixbuf.width, pixbuf.height);
    content.set_bytes(pixbuf.read_pixel_bytes(), Cogl.PixelFormat.RGBA_8888,
        pixbuf.width, pixbuf.height, pixbuf.rowstride);
    return content;
}

function launchSafely(what, launch) {
    try {
        launch(global.create_app_launch_context(0, -1));
    } catch (e) {
        console.error(`Screenshot Editor: could not ${what}`, e);
    }
}

// Like GNOME's "Screenshot captured" notification, for an image the editor
// saved: clicking it opens the image, "Show in Files" its folder.
async function showSavedNotification(file, cancellable) {
    let thumbnail = null;
    try {
        thumbnail = await loadThumbnail(file, cancellable);
    } catch (e) {
        if (!cancellable.is_cancelled())
            console.warn(`Screenshot Editor: no thumbnail for ${file.get_path()}: ${e.message}`);
    }
    if (cancellable.is_cancelled())
        return;

    const source = new MessageTray.Source({title: 'Screenshot', iconName: SCREENSHOT_ICON});
    const notification = new MessageTray.Notification({
        source,
        title: 'Screenshot saved',
        body: file.get_basename(),
        gicon: thumbnail,
        isTransient: true,
    });
    notification.addAction('Show in Files', () => launchSafely('show the image in Files', ctx => {
        const app = Gio.app_info_get_default_for_type('inode/directory', false);
        if (!app)
            throw new Error('no default app for inode/directory');
        app.launch([file], ctx);
    }));
    notification.connect('activated', () => launchSafely('open the image',
        ctx => Gio.app_info_launch_default_for_uri(file.get_uri(), ctx)));

    Main.messageTray.add(source);
    source.addNotification(notification);
}

class EditorService {
    constructor() {
        this._handedOff = new Set();
        this._cancellable = new Gio.Cancellable();
        this._dbusObject = Gio.DBusExportedObject.wrapJSObject(SERVICE_XML, this);
        this._dbusObject.export(Gio.DBus.session, OBJECT_PATH);
        this._nameId = Gio.DBus.session.own_name(
            SERVICE_NAME,
            Gio.BusNameOwnerFlags.NONE,
            null,
            () => console.warn(`Screenshot Editor lost D-Bus name ${SERVICE_NAME}`));
    }

    destroy() {
        if (this._nameId) {
            Gio.DBus.session.unown_name(this._nameId);
            this._nameId = 0;
        }

        this._dbusObject?.unexport();
        this._dbusObject = null;
        this._handedOff.clear();
        this._cancellable.cancel();
    }

    // Remembers a screenshot passed to the editor, for ClaimScreenshot().
    handOff(path) {
        this._handedOff.add(path);
        if (this._handedOff.size > MAX_PENDING_CLAIMS)
            this._handedOff.delete(this._handedOff.values().next().value);
    }

    // D-Bus method: CopyImage(in ay png). A thrown GLib.Error becomes the
    // error reply, so callers see why a copy was rejected.
    CopyImage(png) {
        const bytes = pngToBytes(png);
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);
    }

    // D-Bus method: ClaimScreenshot(in s path) -> b. True once per screenshot
    // this extension opened in the editor; false for any other file.
    ClaimScreenshot(path) {
        return this._handedOff.delete(path);
    }

    // D-Bus method: NotifySaved(in s path). The editor calls it after writing
    // an image, since the "Screenshot captured" notification was withdrawn.
    NotifySaved(path) {
        if (!GLib.path_is_absolute(path))
            throw invalidArgs(`NotifySaved expects an absolute path, got "${path}"`);
        showSavedNotification(Gio.File.new_for_path(path), this._cancellable).catch(e =>
            console.error('Screenshot Editor: could not show the saved notification', e));
    }
}

export default class ScreenshotEditorExtension extends Extension {
    enable() {
        this._settings = this.getSettings(SCHEMA_ID);
        this._pendingLaunches = new Set();

        Main.screenshotUI.connectObject(
            'screenshot-taken', (_ui, file) => this._onScreenshotTaken(file),
            this);

        const settings = this._settings;
        this._injections = new InjectionManager();
        this._injections.overrideMethod(Meta.SoundPlayer.prototype, 'play_from_theme',
            original => function (name, ...args) {
                if (name === SHUTTER_SOUND && !settings.get_boolean('play-sound'))
                    return;
                original.call(this, name, ...args);
            });

        this._installCaptureToggle();

        try {
            this._service = new EditorService();
        } catch (e) {
            // The editor still opens without D-Bus; Copy falls back to wl-copy.
            console.error('Screenshot Editor: could not export D-Bus service', e);
            this._service = null;
        }
    }

    disable() {
        Main.screenshotUI.disconnectObject(this);
        this._removeCaptureToggle();

        for (const id of this._pendingLaunches)
            GLib.Source.remove(id);
        this._pendingLaunches = null;

        this._injections.clear();
        this._injections = null;

        this._service?.destroy();
        this._service = null;
        this._settings = null;
    }

    _installCaptureToggle() {
        const ui = Main.screenshotUI;
        const container = ui._showPointerButtonContainer;
        const pointer = ui._showPointerButton;
        if (!container || !pointer || pointer.get_parent() !== container ||
            !ui._shotButton || typeof ui._currentMode !== 'number' ||
            typeof Screenshot.Tooltip !== 'function' ||
            typeof Object.getPrototypeOf(ui)._saveScreenshot !== 'function') {
            console.warn('Screenshot Editor: capture toggle unavailable; using preferences');
            return;
        }

        this._captureSignals = [];
        this._captureInjections = new InjectionManager();
        try {
            const label = this.gettext('Edit after capturing');
            const button = new St.Button({
                style_class: 'screenshot-ui-show-pointer-button',
                icon_name: 'document-edit-symbolic',
                accessible_name: label,
                toggle_mode: true,
                can_focus: true,
                checked: this._settings.get_boolean('open-editor'),
            });
            this._captureToggle = button;
            const owner = {};
            this._captureOwner = owner;

            const syncVisibility = () => {
                button.visible = ui._currentMode === UI_MODE_SCREENSHOT && ui._shotButton.checked;
                if (!button.visible)
                    this._captureTooltip?.close();
            };
            const connect = (actor, signal, callback) => {
                this._captureSignals.push([actor, actor.connect(signal, callback)]);
            };
            container.insert_child_below(button, pointer);
            this._captureTooltip = new Screenshot.Tooltip(button, {
                text: label,
                style_class: 'screenshot-ui-tooltip',
                visible: false,
            });
            ui.add_child(this._captureTooltip);

            connect(ui, 'notify::visible', () => {
                if (ui.visible) {
                    button.checked = this._settings.get_boolean('open-editor');
                    syncVisibility();
                } else {
                    this._captureTooltip?.close();
                }
            });
            connect(ui._shotButton, 'notify::checked', syncVisibility);
            syncVisibility();

            // The overlay closes before the asynchronous PNG save finishes.
            // Read the choice at save time, not when screenshot-taken arrives.
            this._captureInjections.overrideMethod(Object.getPrototypeOf(ui), '_saveScreenshot',
                original => async function (...args) {
                    const request = captureRequests.begin(owner,
                        this._currentMode === UI_MODE_SCREENSHOT && button.checked);
                    try {
                        return await original.apply(this, args);
                    } finally {
                        captureRequests.end(request);
                    }
                });
        } catch (e) {
            console.error('Screenshot Editor: could not install capture toggle', e);
            this._removeCaptureToggle();
        }
    }

    _removeCaptureToggle() {
        this._captureInjections?.clear();
        this._captureInjections = null;

        for (const [actor, id] of this._captureSignals ?? [])
            actor.disconnect(id);
        this._captureSignals = [];

        // The native Tooltip listens to the button's hover signal and owns
        // a delayed show. Destroy the button, then cancel any pending tooltip.
        this._captureToggle?.destroy();
        this._captureToggle = null;
        this._captureOwner = null;
        this._captureTooltip?.close();
        this._captureTooltip?.remove_all_transitions();
        this._captureTooltip?.destroy();
        this._captureTooltip = null;
    }

    _onScreenshotTaken(file) {
        try {
            if (!file)
                return;

            if (this._captureToggle) {
                if (!captureRequests.shouldOpen(this._captureOwner))
                    return;
            } else {
                // Older or incompatible shell: retain the preferences-based
                // path, but never guess that an unknown capture mode is safe.
                if (Main.screenshotUI._currentMode !== UI_MODE_SCREENSHOT ||
                    !this._settings.get_boolean('open-editor'))
                    return;
            }

            // Its banner would cover the editor's Copy and Save buttons.
            dismissCapturedNotification();

            if (LAUNCH_DELAY_MS > 0) {
                const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LAUNCH_DELAY_MS, () => {
                    this._pendingLaunches?.delete(id);
                    this._launchEditorSafely(file);
                    return GLib.SOURCE_REMOVE;
                });
                this._pendingLaunches.add(id);
            } else {
                this._launchEditorSafely(file);
            }
        } catch (e) {
            console.error('Screenshot Editor: failed to handle screenshot', e);
        }
    }

    _launchEditorSafely(file) {
        try {
            this._launchEditor(file);
        } catch (e) {
            console.error('Screenshot Editor: failed to launch editor', e);
        }
    }

    _launchEditor(file) {
        // A screenshot taken from the overview would otherwise open the
        // editor behind it, unfocused.
        if (Main.overview.visible)
            Main.overview.hide();

        const path = file.get_path();
        if (path)
            this._service?.handOff(path);

        const appInfo = Gio.DesktopAppInfo.new(DESKTOP_ID);
        if (appInfo) {
            // The launch context carries the Wayland activation token, so the
            // editor window is focused instead of just raising a notification.
            appInfo.launch_uris([file.get_uri()], global.create_app_launch_context(0, -1));
            return;
        }

        // Desktop file not installed: run the bundled editor directly.
        if (!path)
            throw new Error(`Screenshot is not a local file: ${file.get_uri()}`);

        Gio.Subprocess.new(
            ['gjs', '-m', GLib.build_filenamev([this.path, 'editor', 'main.js']), path],
            Gio.SubprocessFlags.NONE);
    }
}
