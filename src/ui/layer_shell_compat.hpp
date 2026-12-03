#pragma once

// Single include point for LayerShellQt.
//
// Hyprland builds (HYPRCAPTURE_LAYER_SHELL=1) use the real library. GNOME builds
// (HYPRCAPTURE_LAYER_SHELL=0) run on Mutter, which does not implement
// wlr-layer-shell; there the GNOME Shell extension places helper windows. The
// stub below mirrors the subset of the API the helper uses, and get() returns
// nullptr, so every `if (auto* layer = LayerShellQt::Window::get(...))` block
// compiles unchanged and is skipped at runtime.

#ifndef HYPRCAPTURE_LAYER_SHELL
#define HYPRCAPTURE_LAYER_SHELL 1
#endif

#if HYPRCAPTURE_LAYER_SHELL

#include <LayerShellQt/Shell>
#include <LayerShellQt/Window>

#else

#include <QFlags>
#include <QMargins>
#include <QScreen>
#include <QSize>
#include <QString>
// The real <LayerShellQt/Window> includes QWindow; callers rely on that.
#include <QWindow>

namespace LayerShellQt {

class Window {
  public:
    enum Anchor {
        AnchorNone = 0,
        AnchorTop = 1,
        AnchorBottom = 2,
        AnchorLeft = 4,
        AnchorRight = 8,
    };
    using Anchors = QFlags<Anchor>;

    enum KeyboardInteractivity {
        KeyboardInteractivityNone = 0,
        KeyboardInteractivityExclusive = 1,
        KeyboardInteractivityOnDemand = 2,
    };

    enum Layer {
        LayerBackground = 0,
        LayerBottom = 1,
        LayerTop = 2,
        LayerOverlay = 3,
    };

    static Window* get(QWindow*) {
        return nullptr;
    }

    void setAnchors(Anchors) {}
    void setExclusiveZone(int) {}
    void setMargins(const QMargins&) {}
    void setDesiredSize(const QSize&) {}
    void setKeyboardInteractivity(KeyboardInteractivity) {}
    void setLayer(Layer) {}
    void setScope(const QString&) {}
    void setScreen(QScreen*) {}
    void setActivateOnShow(bool) {}
    void setCloseOnDismissed(bool) {}
};

} // namespace LayerShellQt

Q_DECLARE_OPERATORS_FOR_FLAGS(LayerShellQt::Window::Anchors)

#endif
