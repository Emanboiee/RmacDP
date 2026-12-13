/*
 * RmacDP: update pacing for the embedded Standard ARD viewer.
 *
 * The embedded viewer starts view-only in Observe mode, and the Mac pushes
 * framebuffer updates continuously (AutoFBUpdate). Decoding those updates is
 * the WebContent's main work, and noVNC's message loop otherwise drains the
 * whole receive queue in one task: with updates arriving faster than they
 * decode, input (including the local toolbar) waits behind an unbounded
 * backlog even though the TCP queues are empty.
 *
 * Pacing keeps the same updates, in the same order, but stops at an update
 * or rect boundary and resumes in a later task so input can run.
 *
 * The gate is the viewer's identity, not its current mode. Taking control,
 * releasing it, clicking the remote background or forcing Observe for a
 * display switch all change viewOnly/controlMode during the session; none of
 * them changes where the viewer runs. The identity is therefore latched once
 * from the launch URL (ardIsEmbeddedViewer in ard.html) before setup, and
 * only High Performance and standalone viewers are excluded.
 *
 * Kept free of browser and noVNC imports so every branch is testable offline.
 */

// Upper bound for one paced turn, checked between rects. A single rect is
// decoded whole: the decoders keep delta state and may not be cut in half.
export const UPDATE_TURN_MAX_MS = 12;

// One framebuffer update per turn: the strongest bound that still processes
// every update exactly once.
export const UPDATE_TURN_MAX_UPDATES = 1;

// Whether this connection should pace framebuffer updates. `embedded` is the
// latched launch-time identity, so later mode or viewOnly changes cannot turn
// pacing off. High Performance carries no pixel updates on the RFB connection;
// a standalone viewer keeps noVNC's behaviour.
export function standardEmbeddedUpdatePacing({ appleARD, embedded,
                                              highPerformance }) {
    return appleARD === true &&
        embedded === true &&
        highPerformance !== true;
}
