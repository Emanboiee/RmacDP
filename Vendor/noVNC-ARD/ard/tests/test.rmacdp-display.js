/*
 * RmacDP display controls tests.
 *
 * Run: node --test ard/tests/test.rmacdp-display.js
 */

import { describe, it } from 'node:test';
import { deepStrictEqual, strictEqual, ok } from 'node:assert';

import {
    combinedBounds,
    displayPanelEntries,
    displayStatus,
    displayPickerVisible,
    resolutionModel,
    remoteDisplayInstructions,
    localScaleChoices,
    localScaleId,
    lowResourceQualityChoices,
    qualityLabel,
    additionalDisplayModel,
} from '../rmacdp-display.js';

const displayLeft = {
    id: 5, main: false, w: 1920, h: 1080,
    x: -1920, y: -455, fbX: 0, fbY: 0,
};
const displayMain = {
    id: 3, main: true, w: 1920, h: 1080,
    x: 0, y: 0, fbX: 1920, fbY: 455,
};
const twoDisplays = [displayMain, displayLeft]; // deliberately unsorted

describe('combined bounds', () => {
    it('covers every display in the combined framebuffer', () => {
        deepStrictEqual(combinedBounds(twoDisplays),
                        { x: 0, y: 0, w: 3840, h: 1535 });
    });

    it('is null without displays', () => {
        strictEqual(combinedBounds([]), null);
        strictEqual(combinedBounds(null), null);
    });

    it('ignores entries without a usable rectangle', () => {
        const broken = { ...displayLeft, w: undefined };
        deepStrictEqual(combinedBounds([broken, displayMain]),
                        { x: 1920, y: 455, w: 1920, h: 1080 });
    });
});

describe('display panel entries', () => {
    it('is empty before a display list arrives', () => {
        deepStrictEqual(displayPanelEntries([], null), []);
        deepStrictEqual(displayPanelEntries(null, null), []);
    });

    it('names the only display so the panel can report it', () => {
        deepStrictEqual(displayPanelEntries([displayMain], null), [{
            id: null,
            label: 'Only display · 1920 × 1080 · Main',
            selected: true,
        }]);
    });

    it('starts with the combined view and orders displays left to right', () => {
        deepStrictEqual(displayPanelEntries(twoDisplays, null), [
            { id: null, label: 'All Displays · 3840 × 1535', selected: true },
            { id: 5, label: 'Display 1 · 1920 × 1080', selected: false },
            { id: 3, label: 'Display 2 · 1920 × 1080 · Main', selected: false },
        ]);
    });

    it('marks the selected display and clears the combined row', () => {
        deepStrictEqual(displayPanelEntries(twoDisplays, 3), [
            { id: null, label: 'All Displays · 3840 × 1535', selected: false },
            { id: 5, label: 'Display 1 · 1920 × 1080', selected: false },
            { id: 3, label: 'Display 2 · 1920 × 1080 · Main', selected: true },
        ]);
    });
});

describe('display status', () => {
    it('reports that no list has arrived', () => {
        deepStrictEqual(displayStatus([], null),
                        { count: 0, text: 'No display list received yet.' });
    });

    it('reports the only display', () => {
        deepStrictEqual(displayStatus([displayMain], null),
                        { count: 1, text: 'Viewing the only display · 1920 × 1080.' });
    });

    it('reports all displays combined', () => {
        deepStrictEqual(displayStatus(twoDisplays, null), {
            count: 2,
            text: 'Viewing all 2 displays combined · 3840 × 1535.',
        });
    });

    it('reports the selected display and what remains', () => {
        deepStrictEqual(displayStatus(twoDisplays, 3), {
            count: 2,
            text: 'Viewing Display 2 of 2 · 1920 × 1080 · Main. ' +
                  '1 other display remains on the Mac.',
        });
    });

    it('reports an unavailable selection instead of the combined view', () => {
        deepStrictEqual(displayStatus(twoDisplays, 99), {
            count: 2,
            text: 'Selected display is unavailable · 2 displays on the Mac.',
        });
        ok(!displayStatus(twoDisplays, 99).text.includes('combined'));
    });

    it('reports an unavailable selection instead of the only display', () => {
        deepStrictEqual(displayStatus([displayMain], 99), {
            count: 1,
            text: 'Selected display is unavailable · 1 display on the Mac.',
        });
        ok(!displayStatus([displayMain], 99).text.includes('only display'));
    });
});

describe('missing geometry', () => {
    // What Standard can send for a display it has no rectangle for.
    const noGeometry = { id: 7, main: true, w: 0, h: 0,
                         x: 0, y: 0, fbX: null, fbY: null };

    it('does not count a display without framebuffer geometry', () => {
        strictEqual(combinedBounds([noGeometry]), null);
        deepStrictEqual(combinedBounds([noGeometry, displayMain]),
                        { x: 1920, y: 455, w: 1920, h: 1080 });
    });

    it('labels nonpositive sizes as unknown', () => {
        deepStrictEqual(displayPanelEntries([noGeometry], null), [{
            id: null,
            label: 'Only display · unknown size · Main',
            selected: true,
        }]);
        strictEqual(displayStatus([noGeometry], null).text,
                    'Viewing the only display · unknown size.');

        const negative = { ...noGeometry, main: false, w: -10, h: -20 };
        const entries = displayPanelEntries([negative, displayMain], null);
        deepStrictEqual(entries.map(e => e.id), [null, 7, 3]);
        ok(entries[1].label.includes('unknown size'));
    });

    it('omits the combined size when nothing has geometry', () => {
        const other = { ...noGeometry, id: 8, main: false };
        deepStrictEqual(displayPanelEntries([noGeometry, other], null)[0].label,
                        'All Displays');
        strictEqual(displayStatus([noGeometry, other], null).text,
                    'Viewing all 2 displays combined.');
    });

    it('keeps server order when positions are missing', () => {
        const first = { ...noGeometry, id: 9, main: false,
                        x: undefined, y: undefined };
        deepStrictEqual(displayPanelEntries([first, displayMain], null)
                            .map(e => e.id), [null, 9, 3]);
        strictEqual(displayStatus([first, displayMain], 3).text,
                    'Viewing Display 2 of 2 · 1920 × 1080 · Main. ' +
                    '1 other display remains on the Mac.');
    });
});

describe('picker visibility', () => {
    it('needs the feature toggle and at least one display', () => {
        strictEqual(displayPickerVisible(false, twoDisplays), false);
        strictEqual(displayPickerVisible(true, []), false);
        strictEqual(displayPickerVisible(true, [displayMain]), true);
        strictEqual(displayPickerVisible(true, twoDisplays), true);
    });
});

describe('resolution model', () => {
    it('offers local scaling and Mac instructions in Standard', () => {
        const model = resolutionModel({ ard: true });
        strictEqual(model.remoteAvailable, false);
        ok(model.note.includes('no remote resolution control'));
        ok(model.note.includes('this browser only'));
        deepStrictEqual(model.instructions, remoteDisplayInstructions());
    });

    it('does not call a High Performance share display remotely resizable', () => {
        const model = resolutionModel({ ard: true, highPerformance: true,
                                        virtualDisplay: false });
        strictEqual(model.remoteAvailable, false);
    });

    it('offers remote resize for an already-running HP virtual display', () => {
        const model = resolutionModel({ ard: true, highPerformance: true,
                                        virtualDisplay: true });
        strictEqual(model.remoteAvailable, true);
        deepStrictEqual(model.instructions, []);
        ok(model.note.includes('physical displays are not changed'));
    });

    it('never offers remote resize for a non-ARD connection', () => {
        strictEqual(resolutionModel({ highPerformance: true,
                                      virtualDisplay: true }).remoteAvailable, false);
    });

    it('gives actionable Mac-side instructions', () => {
        const steps = remoteDisplayInstructions();
        strictEqual(steps.length, 4);
        ok(steps[0].includes('System Settings → Displays'));
        ok(steps[2].includes('ask them first'));
    });
});

describe('local scaling choices', () => {
    it('maps noVNC resize settings to a choice', () => {
        strictEqual(localScaleId('scale'), 'fit');
        strictEqual(localScaleId('off'), 'actual');
        strictEqual(localScaleId('remote'), 'actual');
    });

    it('each choice carries the noVNC setting it applies', () => {
        deepStrictEqual(localScaleChoices().map(c => [c.id, c.resize, c.clip]), [
            ['fit', 'scale', false],
            ['actual', 'off', true],
        ]);
    });

    it('returns a copy so callers cannot change the defaults', () => {
        const first = localScaleChoices();
        first[0].label = 'changed';
        strictEqual(localScaleChoices()[0].label, 'Fit to window');
    });
});

describe('low-resource quality', () => {
    it('lists presets the ARD server supports, low-resource ones included', () => {
        deepStrictEqual(lowResourceQualityChoices().map(c => c.preset),
                        ['adaptive', 'millions', 'thousands', 'gray', 'halftone']);
    });

    it('labels presets for the info panel', () => {
        strictEqual(qualityLabel('halftone'), 'Black & white');
        strictEqual(qualityLabel('gray'), '16 grays');
        strictEqual(qualityLabel('unknown'), 'unknown');
    });
});

describe('additional display feasibility', () => {
    it('says plainly that this viewer cannot add a display', () => {
        const model = additionalDisplayModel(twoDisplays);
        strictEqual(model.possible, false);
        strictEqual(model.existingCount, 2);
        ok(model.summary.includes('cannot add one'));
        strictEqual(model.steps.length, 2);
        ok(model.steps[1].includes('Virtual Display'));
    });

    it('uses the singular with one display', () => {
        ok(additionalDisplayModel([displayMain]).summary.includes('display that already exists'));
    });
});
