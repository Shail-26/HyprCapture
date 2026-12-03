"""A plain GTK4 window with client-side decorations, for capture tests."""
import sys

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import Gtk  # noqa: E402

TITLE = sys.argv[1] if len(sys.argv) > 1 else "hc-test-window"


def on_activate(app):
    css = Gtk.CssProvider()
    css.load_from_string("window.hc-test { background-color: #2a9d8f; }")
    Gtk.StyleContext.add_provider_for_display(
        Gtk.Widget.get_display(Gtk.Label()), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    window = Gtk.ApplicationWindow(application=app, title=TITLE)
    window.add_css_class("hc-test")
    window.set_default_size(640, 400)
    window.set_child(Gtk.Label(label="HyprCapture GNOME test window"))
    window.present()


app = Gtk.Application(application_id="io.github.hyprcapture.GnomeTestWindow")
app.connect("activate", on_activate)
app.run([])
