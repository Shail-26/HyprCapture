// A shell popup menu opened at a point, for the thumbnail and pins.

import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

export class ContextMenu {
    /**
     * @param {object} params
     * @param {number} params.x - stage coordinates of the menu's arrow
     * @param {number} params.y
     * @param {St.Side} [params.side] - side of the menu the arrow is on
     *   (TOP: the menu opens below the point)
     * @param {(menu: PopupMenu.PopupMenu) => void} params.build - adds the items
     * @param {() => void} [params.onClosed]
     */
    constructor({x, y, side = St.Side.TOP, build, onClosed = null}) {
        this._onClosed = onClosed;
        // A 1×1 actor at the point is the menu's source.
        this._anchor = new St.Widget({width: 1, height: 1, x: Math.round(x), y: Math.round(y)});
        Main.layoutManager.uiGroup.add_child(this._anchor);

        this._menu = new PopupMenu.PopupMenu(this._anchor, 0.5, side);
        this._manager = new PopupMenu.PopupMenuManager(this._anchor);
        this._manager.addMenu(this._menu);
        Main.layoutManager.uiGroup.add_child(this._menu.actor);
        this._menu.actor.hide();
        build(this._menu);

        this._menu.connect('open-state-changed', (menu, open) => {
            if (!open)
                this.close();
        });
        this._menu.open(true);
    }

    get isOpen() {
        return this._menu !== null;
    }

    close() {
        const menu = this._menu;
        if (!menu)
            return;
        this._menu = null;
        menu.close();
        const anchor = this._anchor;
        this._anchor = null;
        // Not from inside the item's activate handler.
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            menu.destroy();
            anchor.destroy();
            return GLib.SOURCE_REMOVE;
        });
        this._onClosed?.();
    }
}
