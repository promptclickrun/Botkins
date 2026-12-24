#!/usr/bin/env python3
"""The bench's two apps on Linux: a form with a dialog and a canvas, and a notes app. GTK 3.

    bench_gtk.py form|notes <state folder>

Each writes what was done in it to <state folder>/<name>.json, which is how a task is checked.
"""

import json
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

KIND, FOLDER = sys.argv[1], sys.argv[2]
STATE = {}


def save():
    path = os.path.join(FOLDER, KIND + ".json")
    with open(path + ".new", "w") as out:
        json.dump(STATE, out)
    os.replace(path + ".new", path)


def named(widget, name):
    widget.get_accessible().set_name(name)
    return widget


def row(box, text, widget):
    line = Gtk.Box(spacing=8)
    label = Gtk.Label(label=text, xalign=0)
    label.set_size_request(90, -1)
    label.set_mnemonic_widget(widget)
    line.pack_start(label, False, False, 0)
    line.pack_start(widget, True, True, 0)
    box.pack_start(line, False, False, 0)


def button(box, text, clicked):
    made = named(Gtk.Button(label=text), text)
    made.connect("clicked", lambda _: clicked())
    box.pack_start(made, False, False, 0)
    return made


def form(window, box):
    STATE.update(name="", email="", newsletter=False, saved=False, confirmed=False, reference="", password="", strokes=[])
    fields = {}
    for key, text in (("name", "Name"), ("email", "Email")):
        entry = named(Gtk.Entry(), text)
        entry.connect("changed", lambda widget, key=key: (STATE.__setitem__(key, widget.get_text()), save()))
        fields[key] = entry
        row(box, text, entry)
    secret = named(Gtk.Entry(), "Password")
    secret.set_visibility(False)
    secret.connect("changed", lambda widget: (STATE.__setitem__("password", widget.get_text()), save()))
    row(box, "Password", secret)
    news = named(Gtk.CheckButton(label="Newsletter"), "Newsletter")
    news.connect("toggled", lambda widget: (STATE.__setitem__("newsletter", widget.get_active()), save()))
    box.pack_start(news, False, False, 0)
    status = named(Gtk.Label(label="Not saved"), "Status")

    def saved():
        STATE["saved"] = True
        status.set_text("Saved")
        save()

    def review():
        dialog = Gtk.Dialog(title="Review order", transient_for=window, modal=True)
        inner = dialog.get_content_area()
        inner.set_spacing(8)
        reference = named(Gtk.Entry(), "Reference")
        row(inner, "Reference", reference)
        reference.connect("changed", lambda widget: (STATE.__setitem__("reference", widget.get_text()), save()))

        def confirm():
            STATE["confirmed"] = True
            status.set_text("Confirmed")
            save()
            dialog.destroy()

        button(inner, "Confirm order", confirm)
        dialog.set_default_size(320, 120)
        dialog.show_all()

    buttons = Gtk.Box(spacing=8)
    button(buttons, "Save", saved)
    button(buttons, "Review", review)
    box.pack_start(buttons, False, False, 0)
    box.pack_start(status, False, False, 0)

    canvas = named(Gtk.DrawingArea(), "Canvas")
    canvas.set_size_request(360, 220)
    canvas.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK | Gdk.EventMask.POINTER_MOTION_MASK)
    stroke = []

    def paint(widget, cr):
        cr.set_source_rgb(1, 1, 1)
        cr.paint()
        cr.set_source_rgb(0, 0, 0)
        cr.set_line_width(3)
        for line in STATE["strokes"] + ([stroke] if stroke else []):
            cr.move_to(*line[0])
            for point in line[1:]:
                cr.line_to(*point)
            cr.stroke()

    def press(widget, event):
        stroke.clear()
        stroke.append((round(event.x), round(event.y)))

    def move(widget, event):
        if stroke and event.state & Gdk.ModifierType.BUTTON1_MASK:
            stroke.append((round(event.x), round(event.y)))
            widget.queue_draw()

    def release(widget, event):
        if stroke:
            stroke.append((round(event.x), round(event.y)))
            STATE["strokes"].append(list(stroke))
            stroke.clear()
            save()
            widget.queue_draw()

    canvas.connect("draw", paint)
    canvas.connect("button-press-event", press)
    canvas.connect("motion-notify-event", move)
    canvas.connect("button-release-event", release)
    box.pack_start(canvas, False, False, 0)


def notes(window, box):
    STATE.update(order="4417", notes=[], done=False)
    box.pack_start(named(Gtk.Label(label="Order number: 4417", xalign=0), "Order number: 4417"), False, False, 0)
    entry = named(Gtk.Entry(), "Note")
    row(box, "Note", entry)
    listed = named(Gtk.Label(label="No notes", xalign=0), "Notes")

    def add():
        text = entry.get_text()
        if not text:
            return
        STATE["notes"].append(text)
        entry.set_text("")
        listed.set_text("\n".join(STATE["notes"]))
        save()

    button(box, "Add note", add)
    box.pack_start(listed, False, False, 0)
    done = named(Gtk.CheckButton(label="Order entered"), "Order entered")
    done.connect("toggled", lambda widget: (STATE.__setitem__("done", widget.get_active()), save()))
    box.pack_start(done, False, False, 0)


def main():
    title = {"form": "Bench Form", "notes": "Bench Notes"}[KIND]
    window = Gtk.Window(title=title)
    window.set_default_size(420, 520 if KIND == "form" else 260)
    window.move(20 if KIND == "form" else 520, 40)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=12)
    window.add(box)
    {"form": form, "notes": notes}[KIND](window, box)
    window.connect("destroy", Gtk.main_quit)
    window.show_all()
    save()
    GLib.idle_add(lambda: print("ready", flush=True))
    Gtk.main()


main()
