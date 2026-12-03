// GNOME backend: the session file written by the shell extension.
#include "ui/gnome_session.hpp"

#include <QByteArray>
#include <QString>

#include <cassert>
#include <cstdio>

using hyprcapture::ui::gnome::parseGnomeSession;

namespace {

QByteArray session(const char* monitors, const char* edit, const char* settings = R"({"save":true,"saveDir":"/home/u/Pictures/Screenshots"})") {
    return QByteArray(R"({"monitors":)") + monitors + R"(,"settings":)" + settings + R"(,"edit":)" + edit + "}";
}

constexpr const char* kMonitor =
    R"([{"name":"m0","x":0,"y":0,"width":1920,"height":1080,"scale":1,"focused":true,"png":"/dev/shm/x/m.png","pngWidth":1920,"pngHeight":1080}])";
constexpr const char* kEdit = R"({"png":"/dev/shm/x/e.png","x":100,"y":150,"width":500,"height":300})";

bool rejected(const QByteArray& json) {
    QString error;
    const bool rejected = !parseGnomeSession(json, &error);
    if (rejected) assert(!error.isEmpty());
    return rejected;
}

} // namespace

int main() {
    const auto parsed = parseGnomeSession(session(kMonitor, kEdit));
    assert(parsed);
    assert(parsed->session.monitors.size() == 1);
    const auto& monitor = parsed->session.monitors.front();
    assert(monitor.artifactFormat == "png" && monitor.artifactWidth == 1920 && monitor.focused);
    assert(parsed->edit.desktopRect == QRect(100, 150, 500, 300));
    assert(!parsed->edit.fixed);
    const auto& defaults = parsed->session.defaults;
    assert(defaults.save && defaults.saveDir == "/home/u/Pictures/Screenshots");
    assert(defaults.inPlaceEditToolbar && !defaults.showThumbnail && !defaults.rememberSettings);
    assert(defaults.overlayScope == hyprcapture::OverlayScope::Fix);
    assert(parsed->session.scrollSessionVersion == 0); // No Hyprland scroll session on GNOME.

    // The result is a valid ordinary session for CaptureOverlay.
    assert(hyprcapture::decodeSessionJson(hyprcapture::encodeSessionJson(parsed->session)));

    // Monitors without an image are allowed (only the edited one is staged).
    assert(parseGnomeSession(session(R"([{"x":0,"y":0,"width":800,"height":600,"scale":2}])", kEdit)));

    assert(rejected("not json"));
    assert(rejected("[]"));
    assert(rejected(session("[]", kEdit)));
    assert(rejected(session(kMonitor, R"({"png":"relative.png","x":0,"y":0,"width":1,"height":1})")));
    assert(rejected(session(kMonitor, R"({"png":"/a.png","x":0,"y":0,"width":0,"height":1})")));
    assert(rejected(session(kMonitor, R"({"png":"/a.png","x":0.5,"y":0,"width":1,"height":1})")));
    assert(rejected(session(kMonitor, R"({"x":0,"y":0,"width":1,"height":1})")));
    assert(rejected(session(R"([{"x":0,"y":0,"width":800,"height":600,"scale":1,"png":"/m.png"}])", kEdit)));
    assert(rejected(session(R"([{"x":0,"y":0,"width":800,"height":600,"scale":1,"png":"m.png","pngWidth":1,"pngHeight":1}])", kEdit)));
    assert(rejected(session(kMonitor, kEdit, R"({"save":true,"saveDir":"relative"})")));
    assert(rejected(session(kMonitor, kEdit, R"({"save":"yes"})")));
    // Saving off: the folder doesn't matter.
    assert(parseGnomeSession(session(kMonitor, kEdit, R"({"save":false})")));

    QByteArray many = "[";
    for (int i = 0; i < 17; ++i) many += QByteArray(i ? "," : "") + R"({"x":0,"y":0,"width":10,"height":10,"scale":1})";
    many += "]";
    assert(rejected(session(many, kEdit)));

    std::puts("gnome-session: ok");
    return 0;
}
