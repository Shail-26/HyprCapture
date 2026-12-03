#include "ui/gnome_session.hpp"

#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>

#include <cmath>

namespace hyprcapture::ui::gnome {
namespace {

constexpr int    kMaxMonitors = 16;
constexpr double kMaxCoordinate = 1'000'000.0;
constexpr int    kMaxDimension = 32768;
constexpr int    kMaxStringBytes = 4096;

bool number(const QJsonObject& obj, const char* key, double& out, double min, double max) {
    const auto value = obj.value(QLatin1String(key));
    if (!value.isDouble())
        return false;
    const double v = value.toDouble();
    if (!std::isfinite(v) || v < min || v > max)
        return false;
    out = v;
    return true;
}

bool integer(const QJsonObject& obj, const char* key, int& out, int min, int max) {
    double v = 0;
    if (!number(obj, key, v, min, max) || v != std::floor(v))
        return false;
    out = static_cast<int>(v);
    return true;
}

bool text(const QJsonObject& obj, const char* key, std::string& out, bool required) {
    const auto value = obj.value(QLatin1String(key));
    if (value.isUndefined())
        return !required;
    if (!value.isString())
        return false;
    const QByteArray utf8 = value.toString().toUtf8();
    if (utf8.size() > kMaxStringBytes || utf8.contains('\0'))
        return false;
    out = utf8.toStdString();
    return true;
}

bool flag(const QJsonObject& obj, const char* key, bool& out) {
    const auto value = obj.value(QLatin1String(key));
    if (value.isUndefined())
        return true;
    if (!value.isBool())
        return false;
    out = value.toBool();
    return true;
}

bool absolutePath(const std::string& path) {
    return !path.empty() && path.front() == '/';
}

bool fail(QString* error, const char* message) {
    if (error)
        *error = QString::fromLatin1(message);
    return false;
}

} // namespace

std::optional<GnomeSession> parseGnomeSession(const QByteArray& json, QString* error) {
    QJsonParseError parseError{};
    const auto document = QJsonDocument::fromJson(json, &parseError);
    if (parseError.error != QJsonParseError::NoError || !document.isObject()) {
        fail(error, "not a JSON object");
        return std::nullopt;
    }
    const auto root = document.object();

    GnomeSession result;
    auto& session = result.session;
    session.id = makeSessionId();
    session.regionCaptureAvailable = true;
    session.scrollSessionVersion = 0; // Scrolling capture arrives in Phase 4.

    auto& defaults = session.defaults;
    defaults.mode = CaptureMode::Region;
    defaults.overlayScope = OverlayScope::Fix;
    defaults.notificationBackend = NotificationBackend::System;
    defaults.inPlaceEditToolbar = true;
    defaults.showThumbnail = false; // The extension draws the thumbnail (Phase 3).
    defaults.rememberSettings = false;
    defaults.confirmBeforeCapture = false;
    defaults.showHdrControl = false;
    defaults.notificationBodyTemplate = "Saved {filename}"; // GNOME captures often have no window title.

    const auto settings = root.value(QLatin1String("settings")).toObject();
    if (!flag(settings, "save", defaults.save) || !flag(settings, "clipboard", defaults.clipboard) ||
        !flag(settings, "notification", defaults.screenshotNotification) ||
        !flag(settings, "includeCursor", defaults.includeCursor) ||
        !text(settings, "saveDir", defaults.saveDir, false) ||
        !text(settings, "filenameTemplate", defaults.filenameTemplate, false)) {
        fail(error, "invalid settings");
        return std::nullopt;
    }
    if (defaults.save && !absolutePath(defaults.saveDir)) {
        fail(error, "saveDir must be absolute");
        return std::nullopt;
    }

    const auto monitors = root.value(QLatin1String("monitors")).toArray();
    if (monitors.isEmpty() || monitors.size() > kMaxMonitors) {
        fail(error, "invalid monitor list");
        return std::nullopt;
    }
    for (const auto& entry : monitors) {
        const auto obj = entry.toObject();
        MonitorInfo monitor;
        auto& g = monitor.logicalGeometry;
        if (!text(obj, "name", monitor.name, false) ||
            !number(obj, "x", g.x, -kMaxCoordinate, kMaxCoordinate) || !number(obj, "y", g.y, -kMaxCoordinate, kMaxCoordinate) ||
            !number(obj, "width", g.width, 1, kMaxCoordinate) || !number(obj, "height", g.height, 1, kMaxCoordinate) ||
            !number(obj, "scale", monitor.scale, 0.01, 100.0) || !flag(obj, "focused", monitor.focused) ||
            !text(obj, "png", monitor.artifactPath, false)) {
            fail(error, "invalid monitor");
            return std::nullopt;
        }
        if (!monitor.artifactPath.empty()) {
            if (!absolutePath(monitor.artifactPath) ||
                !integer(obj, "pngWidth", monitor.artifactWidth, 1, kMaxDimension) ||
                !integer(obj, "pngHeight", monitor.artifactHeight, 1, kMaxDimension)) {
                fail(error, "invalid monitor image");
                return std::nullopt;
            }
            monitor.artifactFormat = "png";
        }
        session.monitors.push_back(std::move(monitor));
    }

    if (root.contains(QLatin1String("cursor"))) {
        const auto cursor = root.value(QLatin1String("cursor")).toObject();
        Point point;
        if (!number(cursor, "x", point.x, -kMaxCoordinate, kMaxCoordinate) ||
            !number(cursor, "y", point.y, -kMaxCoordinate, kMaxCoordinate)) {
            fail(error, "invalid cursor");
            return std::nullopt;
        }
        session.cursorPosition = point;
    }

    const auto edit = root.value(QLatin1String("edit")).toObject();
    std::string imagePath;
    int x = 0, y = 0, width = 0, height = 0;
    if (!text(edit, "png", imagePath, true) || !absolutePath(imagePath) ||
        !integer(edit, "x", x, -kMaxCoordinate, kMaxCoordinate) || !integer(edit, "y", y, -kMaxCoordinate, kMaxCoordinate) ||
        !integer(edit, "width", width, 1, kMaxDimension) || !integer(edit, "height", height, 1, kMaxDimension) ||
        !flag(edit, "fixed", result.edit.fixed)) {
        fail(error, "invalid edit request");
        return std::nullopt;
    }
    result.edit.imagePath = QString::fromStdString(imagePath);
    result.edit.desktopRect = QRect(x, y, width, height);
    return result;
}

} // namespace hyprcapture::ui::gnome
