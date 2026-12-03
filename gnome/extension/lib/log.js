import GLib from 'gi://GLib';

const PREFIX = '[hyprcapture]';

/** @returns {number} monotonic time in milliseconds */
export function nowMs() {
    return GLib.get_monotonic_time() / 1000;
}

export function info(message) {
    console.log(`${PREFIX} ${message}`);
}

export function error(err, context) {
    console.error(`${PREFIX} ${context}:`, err);
}

/**
 * Logs named durations when the log-timings setting is on.
 */
export class Timings {
    constructor(settings, label) {
        this._enabled = settings.get_boolean('log-timings');
        this._label = label;
        this._start = nowMs();
        this._marks = [];
    }

    mark(name) {
        this._marks.push([name, nowMs() - this._start]);
    }

    get elapsedMs() {
        return nowMs() - this._start;
    }

    flush(extra = '') {
        if (!this._enabled)
            return;
        const parts = this._marks.map(([name, ms]) => `${name}=${ms.toFixed(1)}ms`);
        info(`timing ${this._label}: ${parts.join(' ')}${extra ? ` ${extra}` : ''}`);
    }
}
