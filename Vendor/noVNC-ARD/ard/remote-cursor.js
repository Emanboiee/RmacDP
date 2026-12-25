/*
 * Visible remote/second cursor overlay for noVNC-ARD / RmacDP.
 *
 * Desktop WebKit uses CSS `cursor: url(...)` in noVNC's Cursor class, which
 * ignores server-driven CursorPos (1100) and never draws the remote cursor
 * when the local pointer is outside the viewer or in View Only mode.
 *
 * This lightweight overlay renders the remote account's own cursor sprite at
 * the exact framebuffer coordinates reported by ARD CursorPos and forwarded
 * foreign macro input, and automatically hides itself while the user is
 * actively hovering & controlling the remote desktop so there is never a
 * double cursor.
 */

const DEFAULT_CURSOR_W = 24;
const DEFAULT_CURSOR_H = 24;
const DEFAULT_HOT_X = 4;
const DEFAULT_HOT_Y = 3;

export function isFullyTransparentRgba(rgba) {
    if (!rgba || rgba.length < 4) return true;
    for (let i = 3; i < rgba.length; i += 4) {
        if (rgba[i] !== 0) return false;
    }
    return true;
}

export function shouldShowRemoteCursor({
    connected,
    hasPosition,
    cursorVisible,
    hasVisibleSprite = true,
    paused = false,
    hpBakedCursor = false,
    localHovering = false,
    viewOnly = false,
    lastSource = 'server',
}) {
    if (!connected || !hasPosition || !cursorVisible || !hasVisibleSprite) {
        return false;
    }
    if (paused || hpBakedCursor) {
        return false;
    }
    if (viewOnly) {
        return true;
    }
    if (!localHovering) {
        return true;
    }
    return lastSource === 'foreign';
}

export function computeOverlayTransform({
    fbX,
    fbY,
    fbWidth,
    fbHeight,
    rectLeft,
    rectTop,
    rectWidth,
    rectHeight,
    hotX = DEFAULT_HOT_X,
    hotY = DEFAULT_HOT_Y,
    spriteW = DEFAULT_CURSOR_W,
    spriteH = DEFAULT_CURSOR_H,
}) {
    if (!(fbWidth > 0 && fbHeight > 0 && rectWidth > 0 && rectHeight > 0 &&
          spriteW > 0 && spriteH > 0)) {
        return null;
    }
    const clampedX = Math.max(0, Math.min(fbWidth - 1, fbX));
    const clampedY = Math.max(0, Math.min(fbHeight - 1, fbY));
    const scaleX = rectWidth / fbWidth;
    const scaleY = rectHeight / fbHeight;
    // Keep the second cursor legible in scaled-down corner windows while
    // keeping its hotspot locked to the exact framebuffer pixel.
    const spriteScale = Math.max(0.65, Math.min(1.25, Math.min(scaleX, scaleY)));
    const cssWidth = spriteW * spriteScale;
    const cssHeight = spriteH * spriteScale;
    const cssX = rectLeft + clampedX * scaleX - hotX * spriteScale;
    const cssY = rectTop + clampedY * scaleY - hotY * spriteScale;
    return { cssX, cssY, cssWidth, cssHeight, spriteScale };
}

function drawDefaultArrow(el) {
    el.width = DEFAULT_CURSOR_W;
    el.height = DEFAULT_CURSOR_H;
    const ctx = el.getContext && el.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, DEFAULT_CURSOR_W, DEFAULT_CURSOR_H);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(4, 3);
    ctx.lineTo(4, 19);
    ctx.lineTo(8.5, 14.8);
    ctx.lineTo(11.6, 21);
    ctx.lineTo(14.1, 19.7);
    ctx.lineTo(11.0, 13.6);
    ctx.lineTo(16.8, 13.6);
    ctx.closePath();
    ctx.fillStyle = '#111111';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.restore();
}

export function createRemoteCursorOverlay({
    doc = typeof document !== 'undefined' ? document : null,
    win = typeof window !== 'undefined' ? window : null,
    canvas,
    rfb,
}) {
    if (!doc || !canvas || !rfb) return null;

    // Clean up any stale overlay element left by an earlier session.
    const stale = doc.getElementById && doc.getElementById('rmacdp-remote-cursor');
    if (stale && stale.parentNode) {
        stale.parentNode.removeChild(stale);
    }

    const overlay = doc.createElement('canvas');
    overlay.id = 'rmacdp-remote-cursor';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.position = 'fixed';
    overlay.style.left = '0';
    overlay.style.top = '0';
    overlay.style.pointerEvents = 'none';
    overlay.style.userSelect = 'none';
    overlay.style.WebkitUserSelect = 'none';
    overlay.style.zIndex = '20';
    overlay.style.visibility = 'hidden';
    overlay.style.willChange = 'transform';
    overlay.style.filter = 'drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45))';
    drawDefaultArrow(overlay);

    if (doc.body) {
        doc.body.appendChild(overlay);
    }

    const state = {
        fbX: 0,
        fbY: 0,
        hasPosition: false,
        cursorVisible: true,
        hasVisibleSprite: true,
        localHovering: false,
        lastSource: 'server',
        spriteW: DEFAULT_CURSOR_W,
        spriteH: DEFAULT_CURSOR_H,
        hotX: DEFAULT_HOT_X,
        hotY: DEFAULT_HOT_Y,
        destroyed: false,
    };

    const refresh = () => {
        if (state.destroyed) return;
        const connected = rfb._rfbConnectionState === 'connected';
        const paused = !!(rfb._ardManualVideoPaused || rfb._ardUpdatesPaused);
        const hpBakedCursor = typeof rfb._ardHideLocalCursorInHp === 'function'
            ? !!rfb._ardHideLocalCursorInHp()
            : false;
        const viewOnly = !!rfb.viewOnly;

        const visible = shouldShowRemoteCursor({
            connected,
            hasPosition: state.hasPosition,
            cursorVisible: state.cursorVisible,
            hasVisibleSprite: state.hasVisibleSprite,
            paused,
            hpBakedCursor,
            localHovering: state.localHovering,
            viewOnly,
            lastSource: state.lastSource,
        });
        if (!visible) {
            overlay.style.visibility = 'hidden';
            return;
        }
        const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
        if (!rect) {
            overlay.style.visibility = 'hidden';
            return;
        }
        const pos = computeOverlayTransform({
            fbX: state.fbX,
            fbY: state.fbY,
            fbWidth: rfb._fbWidth,
            fbHeight: rfb._fbHeight,
            rectLeft: rect.left,
            rectTop: rect.top,
            rectWidth: rect.width,
            rectHeight: rect.height,
            hotX: state.hotX,
            hotY: state.hotY,
            spriteW: state.spriteW,
            spriteH: state.spriteH,
        });
        if (!pos) {
            overlay.style.visibility = 'hidden';
            return;
        }
        overlay.style.width = `${pos.cssWidth.toFixed(2)}px`;
        overlay.style.height = `${pos.cssHeight.toFixed(2)}px`;
        overlay.style.transform = `translate3d(${pos.cssX.toFixed(2)}px, ${pos.cssY.toFixed(2)}px, 0)`;
        overlay.style.visibility = 'visible';
    };

    const onMouseEnter = () => {
        state.localHovering = true;
        refresh();
    };
    const onMouseLeave = () => {
        state.localHovering = false;
        refresh();
    };
    const onMouseMove = (event) => {
        state.localHovering = true;
        if (!rfb.viewOnly) {
            state.lastSource = 'local';
            // Apple Screen Sharing does not echo CursorPos back for pointer
            // events sent by this same viewer. Seed the remote cursor position
            // from local moves while controlling so switching to View Only or
            // moving off the window immediately shows the pointer right where
            // the user left it.
            const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
            if (rect && rect.width > 0 && rect.height > 0 &&
                rfb._fbWidth > 0 && rfb._fbHeight > 0 &&
                event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
                state.fbX = Math.max(0, Math.min(rfb._fbWidth - 1,
                    ((event.clientX - rect.left) / rect.width) * rfb._fbWidth));
                state.fbY = Math.max(0, Math.min(rfb._fbHeight - 1,
                    ((event.clientY - rect.top) / rect.height) * rfb._fbHeight));
                state.hasPosition = true;
            }
        }
        refresh();
    };
    const onResize = () => refresh();

    const listenerOpts = { passive: true };
    if (canvas.addEventListener) {
        canvas.addEventListener('mouseenter', onMouseEnter, listenerOpts);
        canvas.addEventListener('mouseleave', onMouseLeave, listenerOpts);
        canvas.addEventListener('mousemove', onMouseMove, listenerOpts);
    }
    if (win && win.addEventListener) {
        win.addEventListener('resize', onResize, listenerOpts);
    }
    let resizeObserver = null;
    if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => refresh());
        resizeObserver.observe(canvas);
    }

    return {
        element: overlay,
        setPosition(fbX, fbY, source = 'server') {
            if (state.destroyed) return;
            if (!Number.isFinite(fbX) || !Number.isFinite(fbY)) return;
            state.fbX = fbX;
            state.fbY = fbY;
            state.hasPosition = true;
            state.lastSource = source;
            refresh();
        },
        setSprite(rgba, hotx, hoty, w, h) {
            if (state.destroyed) return;
            if (!(w > 0 && h > 0) || isFullyTransparentRgba(rgba)) {
                state.hasVisibleSprite = false;
                refresh();
                return;
            }
            overlay.width = w;
            overlay.height = h;
            const ctx = overlay.getContext && overlay.getContext('2d');
            if (ctx && typeof ImageData === 'function') {
                const copy = new Uint8ClampedArray(rgba);
                const img = new ImageData(copy, w, h);
                ctx.clearRect(0, 0, w, h);
                ctx.putImageData(img, 0, 0);
            }
            state.spriteW = w;
            state.spriteH = h;
            state.hotX = Number.isFinite(hotx) ? hotx : 0;
            state.hotY = Number.isFinite(hoty) ? hoty : 0;
            state.hasVisibleSprite = true;
            refresh();
        },
        setPredefined() {
            if (state.destroyed) return;
            drawDefaultArrow(overlay);
            state.spriteW = DEFAULT_CURSOR_W;
            state.spriteH = DEFAULT_CURSOR_H;
            state.hotX = DEFAULT_HOT_X;
            state.hotY = DEFAULT_HOT_Y;
            state.hasVisibleSprite = true;
            refresh();
        },
        setVisible(visible) {
            if (state.destroyed) return;
            state.cursorVisible = !!visible;
            refresh();
        },
        refresh,
        destroy() {
            if (state.destroyed) return;
            state.destroyed = true;
            if (resizeObserver) {
                resizeObserver.disconnect();
                resizeObserver = null;
            }
            if (canvas.removeEventListener) {
                canvas.removeEventListener('mouseenter', onMouseEnter, listenerOpts);
                canvas.removeEventListener('mouseleave', onMouseLeave, listenerOpts);
                canvas.removeEventListener('mousemove', onMouseMove, listenerOpts);
            }
            if (win && win.removeEventListener) {
                win.removeEventListener('resize', onResize, listenerOpts);
            }
            overlay.width = 0;
            overlay.height = 0;
            if (overlay.parentNode) {
                overlay.parentNode.removeChild(overlay);
            }
        },
    };
}
