#pragma once

#include <QCoreApplication>
#include <QString>

namespace hyprcapture {

// The program to start for another, independent instance of the helper.
// Inside an AppImage, applicationFilePath() lies in the AppImage's mount,
// which goes away when this process exits; start the AppImage itself.
inline QString selfExecutable() {
    const QString self = QCoreApplication::applicationFilePath();
    const QString appImage = qEnvironmentVariable("APPIMAGE");
    const QString appDir = qEnvironmentVariable("APPDIR");
    if (!appImage.isEmpty() && !appDir.isEmpty() && self.startsWith(appDir + QLatin1Char('/')))
        return appImage;
    return self;
}

} // namespace hyprcapture
