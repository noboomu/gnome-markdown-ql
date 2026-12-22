/*
 * Markdown viewer plugin for GNOME Sushi (GTK4 / plugins-1 API / WebKit 6.0)
 * Supports multiple markdown flavors, auto light/dark theme detection, and print (Ctrl+P).
 */

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {Renderer} from 'resource:///org/gnome/NautilusPreviewer/plugin-api-1.js';

let WebKit;
try {
    WebKit = (await import('gi://WebKit?version=6.0')).default;
} catch {
    /* WebKit 6.0 not available */
}

function _isAvailable() {
    return WebKit !== undefined;
}

const CONVERTER_PATH = '/usr/local/bin/sushi-markdown-converter';
const USER_CONVERTER_PATH = GLib.build_filenamev([
    GLib.get_home_dir(), '.local', 'bin', 'sushi-markdown-converter',
]);

const PRINT_CSS = `
<style>
@media print {
    body {
        max-width: none !important;
        margin: 0 !important;
        padding: 20mm !important;
        font-size: 12pt !important;
        line-height: 1.5 !important;
        color: black !important;
        background: white !important;
    }

    h1, h2, h3, h4, h5, h6 {
        page-break-after: avoid;
        color: black !important;
    }

    pre, blockquote {
        page-break-inside: avoid;
        border: 1px solid #ccc !important;
        background: #f9f9f9 !important;
    }

    table {
        page-break-inside: avoid;
    }

    img {
        max-width: 100% !important;
        page-break-inside: avoid;
    }

    a {
        color: black !important;
        text-decoration: none !important;
    }

    a[href]:after {
        content: " (" attr(href) ")";
        font-size: 0.8em;
        color: #666;
    }
}
</style>`;

const ALLOWED_STOCK_ACTIONS = _isAvailable() ? new Set([
    WebKit.ContextMenuAction.NO_ACTION,
    WebKit.ContextMenuAction.COPY,
    WebKit.ContextMenuAction.SELECT_ALL,
    WebKit.ContextMenuAction.COPY_LINK_TO_CLIPBOARD,
    WebKit.ContextMenuAction.COPY_IMAGE_TO_CLIPBOARD,
    WebKit.ContextMenuAction.COPY_IMAGE_URL_TO_CLIPBOARD,
    WebKit.ContextMenuAction.OPEN_LINK_IN_NEW_WINDOW,
    WebKit.ContextMenuAction.PRINT,
]) : new Set();

export const Klass = _isAvailable() ? class MarkdownRenderer extends Gtk.Box {
    static {
        GObject.registerClass({
            Implements: [Renderer],
        }, this);
    }

    constructor(file, _fileInfo, constructProperties = {}) {
        super({
            orientation: Gtk.Orientation.VERTICAL,
            ...constructProperties,
        });

        this._file = file;

        this._webView = new WebKit.WebView({
            vexpand: true,
            hexpand: true,
        });

        const settings = this._webView.get_settings();
        settings.enable_javascript = true;
        settings.enable_webgl = false;
        settings.auto_load_images = true;
        settings.enable_smooth_scrolling = true;
        settings.enable_media_stream = false;
        settings.enable_html5_database = false;
        settings.enable_html5_local_storage = false;

        this._webView.connect('context-menu', (_view, contextMenu) => {
            for (const item of contextMenu.get_items()) {
                if (!ALLOWED_STOCK_ACTIONS.has(item.get_stock_action()))
                    contextMenu.remove(item);
            }
            return false;
        });

        this._webView.connect('create', (_view, action) => {
            const uri = action.get_request().get_uri();
            if (uri)
                this._launchUri(uri);
            return null;
        });

        this._webView.connect('load-failed', (_view, _loadEvent, _uri, error) => {
            console.warn(`Markdown load failed: ${error.message}`);
            this._showError(`Failed to load markdown content: ${error.message}`);
            return true;
        });

        const keyController = new Gtk.EventControllerKey();
        keyController.connect('key-pressed', (_controller, keyval, _keycode, state) => {
            if ((state & Gdk.ModifierType.CONTROL_MASK) && keyval === Gdk.KEY_p) {
                this._printDocument();
                return true;
            }
            return false;
        });
        this.add_controller(keyController);

        this.append(this._webView);

        this._convertAndLoad();
    }

    _printDocument() {
        try {
            const printOperation = WebKit.PrintOperation.new(this._webView);
            const root = this.get_root();
            printOperation.run_dialog(root instanceof Gtk.Window ? root : null);
        } catch (error) {
            console.warn(`Print operation failed: ${error.message}`);
        }
    }

    async _launchUri(uri) {
        try {
            const parent = this.get_root();
            const scheme = GLib.Uri.parse_scheme(uri)?.toLowerCase();
            if (scheme === 'file') {
                const file = Gio.File.new_for_uri(uri);
                await Gtk.FileLauncher.new(file).launch(parent, this.cancellable, null);
            } else {
                await Gtk.UriLauncher.new(uri).launch(parent, this.cancellable, null);
            }
        } catch (error) {
            console.warn(`Failed to launch URI '${uri}': ${error.message}`);
        }
    }

    _getConverterPath() {
        if (Gio.File.new_for_path(USER_CONVERTER_PATH).query_exists(null))
            return USER_CONVERTER_PATH;
        if (Gio.File.new_for_path(CONVERTER_PATH).query_exists(null))
            return CONVERTER_PATH;
        return null;
    }

    _detectMarkdownFlavor(filename) {
        const basename = (filename ?? '').toLowerCase();
        if (basename.includes('gitlab'))
            return 'gitlab';
        if (basename.endsWith('.mmd'))
            return 'mmd';
        return 'gfm';
    }

    _getSystemTheme() {
        try {
            const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            const colorScheme = settings.get_string('color-scheme').toLowerCase();
            if (colorScheme.includes('dark'))
                return 'dark';
            const gtkTheme = settings.get_string('gtk-theme').toLowerCase();
            if (gtkTheme.includes('dark'))
                return 'dark';
        } catch (error) {
            console.warn(`Failed to detect theme: ${error.message}`);
        }
        return 'light';
    }

    _convertAndLoad() {
        const converterPath = this._getConverterPath();
        const theme = this._getSystemTheme();
        const flavor = this._detectMarkdownFlavor(this._file.get_basename());

        if (converterPath)
            this._convertWithPython(converterPath, theme, flavor);
        else
            this._convertWithPandoc(theme);
    }

    _convertWithPython(converterPath, theme, flavor) {
        try {
            const subprocess = new Gio.Subprocess({
                argv: [converterPath, this._file.get_path(), '--theme', theme, '--flavor', flavor],
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            subprocess.init(this.cancellable);

            subprocess.communicate_utf8_async(null, this.cancellable, (proc, result) => {
                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                    if (proc.get_successful()) {
                        this._loadHTML(this._injectPrintCSS(stdout));
                    } else {
                        console.warn(`Python converter error: ${stderr}`);
                        this._convertWithPandoc(theme);
                    }
                } catch (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.warn(`Python converter subprocess error: ${error.message}`);
                        this._convertWithPandoc(theme);
                    }
                }
            });
        } catch (error) {
            console.warn(`Failed to start Python converter: ${error.message}`);
            this._convertWithPandoc(theme);
        }
    }

    _convertWithPandoc(theme) {
        const highlightStyle = theme === 'dark' ? 'zenburn' : 'pygments';
        try {
            const subprocess = new Gio.Subprocess({
                argv: [
                    'pandoc',
                    this._file.get_path(),
                    '-f', 'gfm',
                    '-t', 'html5',
                    '--standalone',
                    `--highlight-style=${highlightStyle}`,
                    '--mathjax',
                ],
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            });
            subprocess.init(this.cancellable);

            subprocess.communicate_utf8_async(null, this.cancellable, (proc, result) => {
                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                    if (proc.get_successful()) {
                        this._loadHTML(this._injectPrintCSS(stdout));
                    } else {
                        console.warn(`Pandoc error: ${stderr}`);
                        this._showBasicMarkdown(theme);
                    }
                } catch (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.warn(`Pandoc subprocess error: ${error.message}`);
                        this._showBasicMarkdown(theme);
                    }
                }
            });
        } catch (error) {
            console.warn(`Failed to start pandoc: ${error.message}`);
            this._showBasicMarkdown(theme);
        }
    }

    _showBasicMarkdown(theme) {
        try {
            const [, contents] = this._file.load_contents(this.cancellable);
            const markdownText = new TextDecoder().decode(contents);
            const escaped = GLib.markup_escape_text(markdownText, -1);
            const css = this._getBasicCSS(theme);
            const html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Markdown Preview</title>
    ${css}
    ${PRINT_CSS}
</head>
<body>
    <div class="markdown-notice">
        <p><strong>Basic Markdown View</strong> - For full rendering, check sushi-markdown-converter.</p>
    </div>
    <pre class="markdown-raw">${escaped}</pre>
</body>
</html>`;
            this._loadHTML(html);
        } catch (error) {
            this._showError(`Failed to load markdown file: ${error.message}`);
        }
    }

    _injectPrintCSS(html) {
        if (html.includes('</head>'))
            return html.replace('</head>', `${PRINT_CSS}\n</head>`);
        return `${PRINT_CSS}\n${html}`;
    }

    _getBasicCSS(theme) {
        const isDark = theme === 'dark';
        return `<style>
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
            line-height: 1.6;
            max-width: 800px;
            margin: 0 auto;
            padding: 40px 20px;
            font-size: 16px;
            background-color: ${isDark ? '#0d1117' : '#ffffff'};
            color: ${isDark ? '#e6edf3' : '#24292f'};
            word-wrap: break-word;
        }
        .markdown-notice {
            background-color: ${isDark ? '#1f2937' : '#f3f4f6'};
            border: 1px solid ${isDark ? '#374151' : '#d1d5db'};
            border-radius: 6px;
            padding: 12px;
            margin-bottom: 20px;
            font-size: 14px;
        }
        .markdown-raw {
            white-space: pre-wrap;
            word-wrap: break-word;
            font-family: monospace;
            font-size: 13px;
            line-height: 1.5;
            background-color: ${isDark ? '#161b22' : '#f6f8fa'};
            border: 1px solid ${isDark ? '#30363d' : '#d0d7de'};
            border-radius: 6px;
            padding: 16px;
            overflow-x: auto;
        }
        </style>`;
    }

    _loadHTML(html) {
        this._webView.load_html(html, this._file.get_uri());
        this.markReady();
    }

    _showError(message) {
        const css = this._getBasicCSS(this._getSystemTheme());
        const html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Error</title>
    ${css}
</head>
<body>
    <h1>Markdown Preview Error</h1>
    <p>${GLib.markup_escape_text(message, -1)}</p>
</body>
</html>`;
        this._loadHTML(html);
    }

    get topBarStyle() {
        return Adw.ToolbarStyle.RAISED_BORDER;
    }
} : undefined;

export const contentTypes = _isAvailable() ? [
    'text/markdown',
    'text/x-markdown',
    'application/x-markdown',
    'text/x-web-markdown',
] : [];
