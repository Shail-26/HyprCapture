#pragma once

// GNOME backend: the helper's channel back to the GNOME Shell extension.
//
// The extension launches the helper itself and reads its stdout pipe. The
// helper writes one JSON object per line there for the things only the shell
// can do well on GNOME: owning the clipboard after the helper exits, showing
// notifications with a "Show in Files" action, pins (`pin`) and the result
// thumbnail (`result`), which must float above windows without focus. Nothing else can write
// to that pipe, so no socket, D-Bus name or authentication is needed.
//
// Header-only so the many targets that compile clipboard_utils.cpp or
// screenshot_notification.cpp need no new source file. Disabled unless
// enableBridge() is called, which only main() does for --gnome-bridge, so the
// Hyprland build behaves exactly as before.

#include <QByteArray>
#include <QJsonDocument>
#include <QJsonObject>

#include <cerrno>
#include <mutex>
#include <unistd.h>

namespace hyprcapture::ui::gnome {

inline int& bridgeDescriptor() {
    static int descriptor = -1;
    return descriptor;
}

inline std::mutex& bridgeMutex() {
    static std::mutex mutex;
    return mutex;
}

inline void enableBridge(int descriptor) { bridgeDescriptor() = descriptor; }
inline bool bridgeEnabled() { return bridgeDescriptor() >= 0; }

// Thread-safe: the capture output worker copies from a worker thread.
inline bool sendBridgeEvent(const QJsonObject& event) {
    if (!bridgeEnabled())
        return false;
    QByteArray line = QJsonDocument(event).toJson(QJsonDocument::Compact);
    line.append('\n');
    std::lock_guard lock(bridgeMutex());
    qsizetype written = 0;
    while (written < line.size()) {
        const auto count = ::write(bridgeDescriptor(), line.constData() + written, static_cast<size_t>(line.size() - written));
        if (count < 0 && errno == EINTR)
            continue;
        if (count <= 0)
            return false;
        written += count;
    }
    return true;
}

} // namespace hyprcapture::ui::gnome
