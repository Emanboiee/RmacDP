/*
 * RmacDP display controls.
 *
 * Pure helpers for the discoverable display picker, the resolution
 * section and the low-resource quality choice. No DOM, browser or noVNC
 * imports, so every branch can be tested offline with node:test.
 *
 * The display list describes displays that already exist on the Mac. The
 * only remote-only action here is SetDisplay (pick one display or all of
 * them combined); nothing in this file changes a physical display, asks
 * for High Performance or creates an extra display.
 */

// A browser-side scaling choice. `resize` is the noVNC `resize` setting
// value, `clip` the noVNC `view_clip` setting value. Both are applied by
// dispatching normal change events on noVNC's own settings controls.
export const LOCAL_SCALE_CHOICES = [
    {
        id: 'fit',
        label: 'Fit to window',
        hint: 'Scale the whole remote picture down to the browser. Nothing changes on the Mac.',
        resize: 'scale',
        clip: false,
    },
    {
        id: 'actual',
        label: 'Actual size (100%)',
        hint: 'One remote pixel per screen pixel, clipped to the window. Nothing changes on the Mac.',
        resize: 'off',
        clip: true,
    },
];

// Low-resource presets that the ARD server already supports. They are
// sent as ordinary client encodings; no new remote request is involved.
export const LOW_RESOURCE_QUALITY_CHOICES = [
    { preset: 'adaptive', label: 'Adaptive (best picture)' },
    { preset: 'millions', label: 'Full color (24-bit)' },
    { preset: 'thousands', label: '16-bit color (lighter)' },
    { preset: 'gray', label: '16 grays (low bandwidth)' },
    { preset: 'halftone', label: 'Black & white (lowest)' },
];

const QUALITY_LABELS = {
    halftone: 'Black & white',
    gray: '16 grays',
    thousands: '16-bit color',
    millions: 'Full color',
    adaptive: 'Adaptive',
    highperf: 'High Performance',
};

function formatSize(w, h) {
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return 'unknown size';
    }
    return w + ' × ' + h;
}

// Left to right, top to bottom. A display without a position keeps its place
// in the server's list instead of being treated as the origin.
function orderedDisplays(displays) {
    return displays
        .map((display, index) => ({ display, index }))
        .sort((a, b) => {
            const ax = a.display.x;
            const bx = b.display.x;
            if (Number.isFinite(ax) && Number.isFinite(bx) && ax !== bx) {
                return ax - bx;
            }
            const ay = a.display.y;
            const by = b.display.y;
            if (Number.isFinite(ay) && Number.isFinite(by) && ay !== by) {
                return ay - by;
            }
            return a.index - b.index;
        })
        .map(entry => entry.display);
}

// Bounding box of the displays inside the combined framebuffer. Used for
// the "All Displays" label so the combined option shows a real size even
// when the displays do not sit in a neat rectangle.
export function combinedBounds(displays) {
    if (!displays || displays.length === 0) return null;

    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;

    for (const d of displays) {
        if (![d.fbX, d.fbY, d.w, d.h].every(Number.isFinite)) continue;
        if (d.w <= 0 || d.h <= 0) continue;
        left = Math.min(left, d.fbX);
        top = Math.min(top, d.fbY);
        right = Math.max(right, d.fbX + d.w);
        bottom = Math.max(bottom, d.fbY + d.h);
    }

    if (left === Infinity) return null;
    return { x: left, y: top, w: right - left, h: bottom - top };
}

// Rows for the display panel. The combined view comes first when there
// are several displays; with one display there is nothing to combine and
// the row names that display so the panel still reports what is on screen.
export function displayPanelEntries(displays, selectedId) {
    if (!displays || displays.length === 0) return [];

    const ordered = orderedDisplays(displays);

    if (ordered.length === 1) {
        const d = ordered[0];
        return [{
            id: null,
            label: 'Only display · ' + formatSize(d.w, d.h) + (d.main ? ' · Main' : ''),
            selected: selectedId === null || selectedId === d.id,
        }];
    }

    const bounds = combinedBounds(ordered);
    const entries = [{
        id: null,
        label: 'All Displays' + (bounds ? ' · ' + formatSize(bounds.w, bounds.h) : ''),
        selected: selectedId === null,
    }];

    ordered.forEach((d, i) => {
        entries.push({
            id: d.id,
            label: 'Display ' + (i + 1) + ' · ' + formatSize(d.w, d.h) +
                   (d.main ? ' · Main' : ''),
            selected: selectedId === d.id,
        });
    });

    return entries;
}

// One sentence for the panel heading and the connection info row. Keeps
// saying what is being viewed when the server has not sent a list yet.
export function displayStatus(displays, selectedId) {
    if (!displays || displays.length === 0) {
        return { count: 0, text: 'No display list received yet.' };
    }

    const ordered = orderedDisplays(displays);
    const selected = ordered.find(d => d.id === selectedId);

    // A selected id that is not in the list has gone away. Report that
    // plainly instead of claiming the combined view or the only display.
    if (selectedId !== null && selected === undefined) {
        return {
            count: ordered.length,
            text: 'Selected display is unavailable · ' + ordered.length +
                  (ordered.length === 1 ? ' display' : ' displays') +
                  ' on the Mac.',
        };
    }

    if (ordered.length === 1) {
        const d = ordered[0];
        return {
            count: 1,
            text: 'Viewing the only display · ' + formatSize(d.w, d.h) + '.',
        };
    }

    if (selectedId !== null && selected !== undefined) {
        const index = ordered.indexOf(selected) + 1;
        const others = ordered.length - 1;
        return {
            count: ordered.length,
            text: 'Viewing Display ' + index + ' of ' + ordered.length +
                  ' · ' + formatSize(selected.w, selected.h) +
                  (selected.main ? ' · Main' : '') + '. ' +
                  others + (others === 1 ? ' other display remains' : ' other displays remain') +
                  ' on the Mac.',
        };
    }

    const bounds = combinedBounds(ordered);
    return {
        count: ordered.length,
        text: 'Viewing all ' + ordered.length + ' displays combined' +
              (bounds ? ' · ' + formatSize(bounds.w, bounds.h) : '') + '.',
    };
}

// The picker is useful for status even with one display, so it is shown
// as soon as a display list has arrived. `enabled` follows the existing
// showArdDisplaySelect URL toggle.
export function displayPickerVisible(enabled, displays) {
    return !!enabled && !!displays && displays.length > 0;
}

// Whether this session can resize the remote display from the viewer.
//
// Standard Screen Sharing has no resolution negotiation: this client
// does not offer ExtendedDesktopSize and the ARD protocol has no
// resize-the-shared-display message. A virtual display can be sized only
// when it is created at connect time, which is outside this panel and
// would create an extra display. So remote resizing is offered only when
// High Performance is already streaming on its virtual display, through
// the existing `_ardHpResize` path.
export function resolutionModel({ ard = false, highPerformance = false,
                                  virtualDisplay = false } = {}) {
    const remoteAvailable = !!(ard && highPerformance && virtualDisplay);

    return {
        remoteAvailable,
        note: remoteAvailable
            ? 'This High Performance virtual display can be resized from here. ' +
              'The Mac\'s physical displays are not changed.'
            : 'This session has no remote resolution control. The Mac keeps its ' +
              'current display resolution; the options below scale the picture in ' +
              'this browser only.',
        instructions: remoteAvailable ? [] : remoteDisplayInstructions(),
    };
}

// What a person can do on the Mac itself when Standard has no remote
// resolution negotiation. Steps only: this viewer never applies them.
export function remoteDisplayInstructions() {
    return [
        'On the Mac, open System Settings → Displays.',
        'Select the display whose resolution you want, then choose a resolution.',
        'If someone else is using that Mac, ask them first: their screen changes too.',
        'Reconnect if the picture does not pick up the new size by itself.',
    ];
}

export function localScaleChoices() {
    return LOCAL_SCALE_CHOICES.map(choice => ({ ...choice }));
}

// Map the current noVNC settings back to one of the choices above.
// `remote` is treated as actual size: ARD does not negotiate
// ExtendedDesktopSize, so noVNC's "Remote resizing" cannot do anything
// on this connection.
export function localScaleId(resizeSetting) {
    return resizeSetting === 'scale' ? 'fit' : 'actual';
}

export function lowResourceQualityChoices() {
    return LOW_RESOURCE_QUALITY_CHOICES.map(choice => ({ ...choice }));
}

export function qualityLabel(preset) {
    return QUALITY_LABELS[preset] || preset;
}

// Adding a monitor is not something this viewer can do with supported
// remote-only APIs. Report the honest answer and the two real routes.
export function additionalDisplayModel(displays) {
    const count = displays ? displays.length : 0;
    return {
        possible: false,
        existingCount: count,
        summary: 'This viewer can switch between the ' + count +
                 (count === 1 ? ' display that already exists' : ' displays that already exist') +
                 ' on the Mac. It cannot add one.',
        steps: [
            'Connect a monitor to the Mac (or a display emulator), then reconnect here so the new list arrives.',
            'Or choose Virtual Display when connecting: the Mac creates one display for that session. This panel does not create one.',
        ],
    };
}
