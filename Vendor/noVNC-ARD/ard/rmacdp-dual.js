/*
 * RmacDP: dual-display verification for the experimental second display.
 *
 * The app asks for a second virtual display with ardSecondDisplay and sets
 * rmacdpDual=1. The display list is the only proof that the Mac really made
 * both displays, so ard.html feeds this module the server's list and posts
 * its report to the app's dualDisplays message handler.
 *
 * Kept free of browser dependencies so it can be tested on its own.
 */

// Must match DesktopViewer.dualMessageName in Sources/DesktopViewer.swift.
export const DUAL_DISPLAYS_MESSAGE = 'dualDisplays';
export const DUAL_DISPLAY_COUNT = 2;

function positiveSize(entry) {
    return Number.isFinite(entry.width) && entry.width > 0 &&
        Number.isFinite(entry.height) && entry.height > 0;
}

// One display entry, or null when this is not a display id at all.
// Geometry comes from the display list, which already falls back to the
// desktop rectangle for an unselected display with no framebuffer rectangle:
// a positive width and height is real geometry either way, and a bogus
// 0 x 0 is never accepted.
function displayEntry(display) {
    if (!display) return null;
    const id = display.id;
    if (!Number.isInteger(id) || id < 0) return null;
    return {
        id,
        width: Number.isFinite(display.w) ? display.w : 0,
        height: Number.isFinite(display.h) ? display.h : 0,
    };
}

// The display list as a verification report. `count` is the number of
// distinct displays with real geometry, and `valid` asks for exactly two
// distinct displays, both with real geometry. Repeated ids are one display.
export function dualDisplayReport(displays) {
    const byId = new Map();
    for (const display of Array.isArray(displays) ? displays : []) {
        const entry = displayEntry(display);
        if (!entry) continue;
        const previous = byId.get(entry.id);
        // Keep the copy that has real geometry when a list repeats an id.
        if (!previous || (!positiveSize(previous) && positiveSize(entry))) {
            byId.set(entry.id, entry);
        }
    }
    const entries = [...byId.values()];
    const usable = entries.filter(positiveSize);
    return {
        valid: entries.length === DUAL_DISPLAY_COUNT &&
            usable.length === DUAL_DISPLAY_COUNT,
        count: usable.length,
        sizes: usable.map(({ width, height }) => ({ width, height })),
    };
}

function sizeText(sizes) {
    return sizes.map((size) => size.width + ' × ' + size.height).join(' + ');
}

// Panel line: what the server reports against what the URL asked for.
export function dualStatusText(state) {
    const current = state || {};
    const actual = sizeText(Array.isArray(current.sizes) ? current.sizes : []);
    const requested = sizeText(Array.isArray(current.requested) ? current.requested : []);
    const parts = [current.valid
        ? 'Dual display verified'
        : 'Dual display waiting: ' + (current.count || 0) + ' of ' +
            DUAL_DISPLAY_COUNT + ' displays'];
    if (actual) parts.push('actual ' + actual);
    if (requested) parts.push('requested ' + requested);
    return parts.join(' · ');
}

// Reports the display list to the app, at most once per distinct
// {valid, count}. reset() forgets the last report so a reconnect reports the
// same state again. onChange sees every update for the panel and the input
// block, including updates that were deduplicated on the wire.
export function createDualReporter({ post, onChange = () => {}, requested = [] } = {}) {
    let last = null;
    let state = {
        valid: false,
        count: 0,
        sizes: [],
        requested: (Array.isArray(requested) ? requested : [])
            .filter((size) => size && Number.isFinite(size.width) &&
                Number.isFinite(size.height))
            .map(({ width, height }) => ({ width, height })),
        connected: false,
    };

    function publish() {
        const message = { valid: state.valid, count: state.count };
        if (last && last.valid === message.valid && last.count === message.count) {
            return;
        }
        last = message;
        if (typeof post === 'function') post({ ...message });
    }

    function update(displays, { connected = true } = {}) {
        state = {
            ...state,
            ...dualDisplayReport(displays),
            connected: Boolean(connected),
        };
        publish();
        onChange({ ...state });
        return { ...state };
    }

    function reset() {
        // No report on teardown: the next connection posts its own state.
        last = null;
        state = { ...state, valid: false, count: 0, sizes: [], connected: false };
        onChange({ ...state });
        return { ...state };
    }

    return { update, reset, state: () => ({ ...state }) };
}
