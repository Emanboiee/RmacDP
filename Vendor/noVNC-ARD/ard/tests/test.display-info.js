/*
 * noVNC-ARD: DisplayInfo2 payload and display selection tests.
 *
 * Run: node --test ard/tests/test.display-info.js
 */

import { describe, it } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';

import { ALL_DISPLAYS, parseDisplayInfo2, setDisplayBytes,
         displayMenuEntries, mainDisplay,
         reconcileSelection } from '../display-info.js';
import { combinedBounds } from '../rmacdp-display.js';

function hex(s) {
    const bytes = s.replace(/\s+/g, '').match(/.{2}/g);
    return new Uint8Array(bytes.map(b => parseInt(b, 16)));
}

// Build a DisplayInfo2 payload from display descriptions, so edge cases do
// not need a hand-written hex blob. Rectangles are desktop/FB edges.
function buildDisplayInfo2({ width = 0, height = 0, displayId = ALL_DISPLAYS,
                             displays = [] } = {}) {
    const bytes = new Uint8Array(20 + displays.length * 56);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 5);
    view.setUint16(6, width);
    view.setUint16(8, height);
    view.setUint32(10, displayId);
    view.setUint16(18, displays.length);
    displays.forEach((d, i) => {
        const at = 20 + i * 56;
        const scale = d.scale === undefined ? 1 : d.scale;
        view.setFloat64(at, scale);
        view.setFloat64(at + 8, scale);
        view.setUint32(at + 16, d.id);
        view.setInt16(at + 20, d.y || 0);
        view.setInt16(at + 22, d.x || 0);
        view.setInt16(at + 24, d.bottom || 0);
        view.setInt16(at + 26, d.right || 0);
        view.setInt16(at + 28, d.fbY || 0);
        view.setInt16(at + 30, d.fbX || 0);
        view.setInt16(at + 32, d.fbBottom || 0);
        view.setInt16(at + 34, d.fbRight || 0);
        view.setUint32(at + 36, d.main ? 1 : 0);
    });
    return bytes;
}

// Two 1920x1080 displays combined into 3840x1535. The main display is
// drawn on the right, 455 pixels down; the other one on the left.
const TWO_DISPLAYS = hex(`
    0005 0f00 05ff 0f00 05ff ffffffff 0000000c 0002
    3ff0000000000000 3ff0000000000000 00000003
    0000 0000 0438 0780   01c7 0780 05ff 0f00
    00000001 2020000100ff00ff00ff100800000000
    3ff0000000000000 3ff0000000000000 00000005
    fe39 f880 0271 0000   0000 0000 0438 0780
    00000000 2020000100ff00ff00ff100800000000`);

describe('DisplayInfo2', () => {
    it('reads the framebuffer the server is sending', () => {
        const info = parseDisplayInfo2(TWO_DISPLAYS);
        strictEqual(info.width, 3840);
        strictEqual(info.height, 1535);
        strictEqual(info.displayId, ALL_DISPLAYS);
    });

    it('reads where each display is', () => {
        const info = parseDisplayInfo2(TWO_DISPLAYS);
        deepStrictEqual(info.displays, [
            { id: 3, main: true, scale: 1,
              x: 0, y: 0, fbX: 1920, fbY: 455, w: 1920, h: 1080 },
            { id: 5, main: false, scale: 1,
              x: -1920, y: -455, fbX: 0, fbY: 0, w: 1920, h: 1080 },
        ]);
    });

    it('ignores a display entry that is cut short', () => {
        const info = parseDisplayInfo2(TWO_DISPLAYS.subarray(0, 20 + 56 + 10));
        strictEqual(info.displays.length, 1);
    });

    it('does not invent framebuffer geometry for an unselected display', () => {
        const info = parseDisplayInfo2(buildDisplayInfo2({
            width: 1920, height: 1080,
            displays: [
                { id: 3, main: true, x: 0, y: 0, right: 1920, bottom: 1080,
                  fbX: 0, fbY: 0, fbRight: 1920, fbBottom: 1080 },
                { id: 5, x: 1920, y: 0, right: 3840, bottom: 1080 },
            ],
        }));
        deepStrictEqual(info.displays[1], {
            id: 5, main: false, scale: 1, x: 1920, y: 0,
            fbX: null, fbY: null, w: 1920, h: 1080,
        });
        // The desktop fallback names the display; it must not stretch the
        // combined picture to the origin.
        deepStrictEqual(combinedBounds(info.displays),
                        { x: 0, y: 0, w: 1920, h: 1080 });
    });

    it('scales the desktop fallback for the label', () => {
        const info = parseDisplayInfo2(buildDisplayInfo2({
            displays: [{ id: 1, scale: 2, x: 0, y: 0,
                         right: 1440, bottom: 900 }],
        }));
        strictEqual(info.displays[0].w, 2880);
        strictEqual(info.displays[0].h, 1800);
    });

    it('reports missing geometry as zero, not as a negative size', () => {
        const info = parseDisplayInfo2(buildDisplayInfo2({
            displays: [
                { id: 7, main: true },
                { id: 8, x: 100, y: 100, right: 0, bottom: 0 },
            ],
        }));
        deepStrictEqual(info.displays[0], {
            id: 7, main: true, scale: 1, x: 0, y: 0,
            fbX: null, fbY: null, w: 0, h: 0,
        });
        deepStrictEqual(info.displays[1], {
            id: 8, main: false, scale: 1, x: 100, y: 100,
            fbX: null, fbY: null, w: 0, h: 0,
        });
    });

    it('keeps the server order when a position is unknown', () => {
        const entries = displayMenuEntries([
            { id: 9, main: false, x: undefined, y: undefined, w: 0, h: 0 },
            { id: 4, main: true, x: 0, y: 0, w: 1920, h: 1080 },
        ]);
        deepStrictEqual(entries.map(e => e.id), [null, 9, 4]);
        strictEqual(entries[1].label, 'Display 1 · unknown size');
    });

    it('rejects a payload without a full header', () => {
        strictEqual(parseDisplayInfo2(TWO_DISPLAYS.subarray(0, 19)), null);
    });
});

describe('SetDisplay', () => {
    it('asks for all displays combined', () => {
        deepStrictEqual(setDisplayBytes(null),
                        hex('0d 01 0000 00000000'));
    });

    it('asks for one display', () => {
        deepStrictEqual(setDisplayBytes(5),
                        hex('0d 00 0000 00000005'));
    });
});

describe('display menu', () => {
    it('lists the combined view, then displays left to right', () => {
        const info = parseDisplayInfo2(TWO_DISPLAYS);
        deepStrictEqual(displayMenuEntries(info.displays), [
            { id: null, label: 'All Displays' },
            { id: 5, label: 'Display 1 · 1920 × 1080' },
            { id: 3, label: 'Display 2 · 1920 × 1080 · Main' },
        ]);
    });

    it('is empty with fewer than two displays', () => {
        const info = parseDisplayInfo2(TWO_DISPLAYS);
        deepStrictEqual(displayMenuEntries(info.displays.slice(0, 1)), []);
        deepStrictEqual(displayMenuEntries([]), []);
    });
});

describe('main display', () => {
    const displays = parseDisplayInfo2(TWO_DISPLAYS).displays;

    it('is the one the server marks as main', () => {
        strictEqual(mainDisplay(displays), 3);
    });

    it('is not chosen when there is only one display', () => {
        strictEqual(mainDisplay(displays.slice(0, 1)), null);
    });

    it('is not chosen unless exactly one display is marked', () => {
        strictEqual(mainDisplay(displays.map(d => ({ ...d, main: false }))), null);
        strictEqual(mainDisplay(displays.map(d => ({ ...d, main: true }))), null);
    });
});

describe('display selection', () => {
    const displays = parseDisplayInfo2(TWO_DISPLAYS).displays;
    const one = displays.slice(0, 1);
    const MAIN = { main: true, rank: 0 };
    const OTHER = { main: false, rank: 0 };
    // What locking the screen does: same displays, new ids
    const renumbered = displays.map(d => ({ ...d, id: d.id + 6 }));

    it('starts on the main display', () => {
        deepStrictEqual(reconcileSelection(displays, null, null, false, true),
                        { selected: 3, role: MAIN, decided: true });
    });

    it('starts on all displays when asked to', () => {
        deepStrictEqual(reconcileSelection(displays, null, null, false, false),
                        { selected: null, role: null, decided: true });
    });

    it('waits for a list with several displays before choosing', () => {
        deepStrictEqual(reconcileSelection([], null, null, false, true),
                        { selected: null, role: null, decided: false });
        deepStrictEqual(reconcileSelection(one, null, null, false, true),
                        { selected: null, role: null, decided: false });
    });

    it('chooses only once', () => {
        // The user went back to all displays, or picked the other one
        deepStrictEqual(reconcileSelection(displays, null, null, true, true),
                        { selected: null, role: null, decided: true });
        deepStrictEqual(reconcileSelection(displays, 5, null, true, true),
                        { selected: 5, role: OTHER, decided: true });
    });

    it('follows the selected display when ids change', () => {
        deepStrictEqual(reconcileSelection(renumbered, 3, MAIN, true, false),
                        { selected: 9, role: MAIN, decided: true });
        deepStrictEqual(reconcileSelection(renumbered, 5, OTHER, true, true),
                        { selected: 11, role: OTHER, decided: true });
        // and back again
        deepStrictEqual(reconcileSelection(displays, 11, OTHER, true, true),
                        { selected: 5, role: OTHER, decided: true });
    });

    it('stays on all displays when ids change', () => {
        deepStrictEqual(reconcileSelection(renumbered, null, null, true, true),
                        { selected: null, role: null, decided: true });
    });

    it('chooses again when the selected display has no counterpart', () => {
        const three = [...displays, { ...displays[1], id: 7, x: -3840 }];
        const FAR = { main: false, rank: 1 };
        deepStrictEqual(reconcileSelection(renumbered, 5, FAR, true, true),
                        { selected: 9, role: MAIN, decided: true });
        deepStrictEqual(reconcileSelection(renumbered, 5, FAR, true, false),
                        { selected: null, role: null, decided: true });
        // sanity: the role is real in a three-display list
        deepStrictEqual(reconcileSelection(three, 5, null, true, true).role, FAR);
    });

    it('falls back to all displays when only one is left', () => {
        deepStrictEqual(reconcileSelection(one, 5, OTHER, true, true),
                        { selected: null, role: null, decided: false });
    });
});
