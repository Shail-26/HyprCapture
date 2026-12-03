#pragma once

// GNOME backend: the session file the GNOME Shell extension writes for the
// helper. It is deliberately small (frozen monitors, a few output settings,
// and the selection to edit) and is turned into an ordinary CaptureSession,
// so the Hyprland session protocol stays untouched.
//
// {
//   "monitors": [{"name": "", "x": 0, "y": 0, "width": 1920, "height": 1080,
//                 "scale": 1, "focused": true,
//                 "png": "/dev/shm/hyprcapture-1000/...", "pngWidth": 1920, "pngHeight": 1080}],
//   "cursor": {"x": 10, "y": 20},                               optional
//   "settings": {"save": true, "saveDir": "/home/u/Pictures/Screenshots",
//                "filenameTemplate": "Screenshot from %Y-%m-%d %H-%M-%S.png",
//                "clipboard": true, "notification": true, "includeCursor": false},
//   "edit": {"png": "...", "x": 100, "y": 150, "width": 500, "height": 300, "fixed": false}
// }

#include "shared/protocol.hpp"

#include <QByteArray>
#include <QRect>
#include <QString>

#include <optional>

namespace hyprcapture::ui::gnome {

struct EditRequest {
    QString imagePath;
    QRect   desktopRect;
    bool    fixed = false;
};

struct GnomeSession {
    CaptureSession session;
    EditRequest    edit;
};

std::optional<GnomeSession> parseGnomeSession(const QByteArray& json, QString* error = nullptr);

} // namespace hyprcapture::ui::gnome
