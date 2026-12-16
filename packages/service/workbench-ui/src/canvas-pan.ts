/**
 * Drag-to-pan for the workbench's canvas views (todo dependency graph, task graph, case flow) and
 * for wide tables.
 *
 * A canvas is a picture, not a document: the reader needs to move it in BOTH directions. Native
 * `overflow: auto` already gives that on touch (and via scrollbars on desktop), but a mouse has no
 * way to grab a canvas that is larger than its frame. This hook adds pointer-drag panning on top of
 * the native scrolling — it never replaces it:
 *
 * 1. TOUCH IS LEFT ALONE. A touch pointer is not intercepted at all, so iOS/Android momentum
 *    scrolling keeps working exactly as the platform does it (including two-axis panning). Only
 *    `pointerType === 'mouse'` drags are translated into `scrollLeft`/`scrollTop`.
 * 2. A DRAG IS NOT A CLICK. After the pointer has travelled past `DRAG_THRESHOLD`, the following
 *    `click` is swallowed in the capture phase, so dragging a card never opens it by accident.
 * 3. NOTHING IS FOCUSED. Interactive children (links, buttons, form controls) keep their own
 *    pointer behaviour: a drag starting on one is not converted into a pan.
 *
 * The element keeps its native scrollbars, so keyboard and trackpad scrolling are unaffected.
 */
import { useEffect, useRef } from 'preact/hooks';

/** Movement (px) before a press becomes a pan instead of a click. */
export const CANVAS_PAN_THRESHOLD = 4;

export interface CanvasPanOptions {
    /** Set false to keep the element scrollable but not draggable. */
    enabled?: boolean;
}

/**
 * Controls a pan must never start on. Exported so the contract is checkable without a DOM: a drag
 * that begins on a link or a button has to stay a click, not become a canvas pan.
 */
export const CANVAS_PAN_INTERACTIVE = 'a, button, input, select, textarea, label, summary, [role="button"], [contenteditable="true"]';

/** The element under the pointer is (or is inside) an interactive control: never pan from it. */
function isInteractive(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    return Boolean(target.closest(CANVAS_PAN_INTERACTIVE));
}

/**
 * Attach drag-to-pan to a scroll container. Returns the ref to place on that container.
 *
 * The element must be the scroll container itself (`overflow: auto` in both axes); this hook only
 * changes `scrollLeft`/`scrollTop` and never re-parents or transforms the content.
 */
export function useCanvasPan<T extends HTMLElement>(options: CanvasPanOptions = {}): { current: T | null } {
    const ref = useRef<T | null>(null);
    const enabled = options.enabled ?? true;

    useEffect(() => {
        const element = ref.current;
        if (!element || !enabled) return undefined;

        let pointerId: number | undefined;
        let startX = 0;
        let startY = 0;
        let startLeft = 0;
        let startTop = 0;
        let dragging = false;
        let swallowClick = false;

        const reset = () => {
            pointerId = undefined;
            dragging = false;
            delete element.dataset.panning;
        };

        const onPointerDown = (event: PointerEvent) => {
            // Mouse only: touch keeps the platform's own momentum scrolling on both axes.
            if (event.pointerType !== 'mouse' || event.button !== 0) return;
            if (isInteractive(event.target)) return;
            pointerId = event.pointerId;
            startX = event.clientX;
            startY = event.clientY;
            startLeft = element.scrollLeft;
            startTop = element.scrollTop;
            dragging = false;
            swallowClick = false;
        };

        const onPointerMove = (event: PointerEvent) => {
            if (pointerId === undefined || event.pointerId !== pointerId) return;
            // If the mouse button was released outside the frame before capture started, disarm immediately
            // so re-entering the canvas without holding the primary button never triggers phantom panning.
            if ((event.buttons & 1) === 0) {
                reset();
                return;
            }
            const dx = event.clientX - startX;
            const dy = event.clientY - startY;
            if (!dragging) {
                if (Math.abs(dx) < CANVAS_PAN_THRESHOLD && Math.abs(dy) < CANVAS_PAN_THRESHOLD) return;
                dragging = true;
                swallowClick = true;
                element.dataset.panning = 'true';
                // Capture so a fast drag that leaves the frame keeps panning instead of sticking.
                try { element.setPointerCapture(event.pointerId); } catch { /* not supported */ }
            }
            element.scrollLeft = startLeft - dx;
            element.scrollTop = startTop - dy;
            event.preventDefault();
        };

        const onPointerUp = (event: PointerEvent) => {
            if (pointerId === undefined || event.pointerId !== pointerId) return;
            try { element.releasePointerCapture(event.pointerId); } catch { /* not captured */ }
            reset();
        };

        const onLostPointerCapture = () => {
            if (pointerId !== undefined) reset();
        };

        const onClickCapture = (event: MouseEvent) => {
            if (!swallowClick) return;
            swallowClick = false;
            event.preventDefault();
            event.stopPropagation();
        };

        element.addEventListener('pointerdown', onPointerDown);
        element.addEventListener('pointermove', onPointerMove);
        element.addEventListener('pointerup', onPointerUp);
        element.addEventListener('pointercancel', onPointerUp);
        element.addEventListener('lostpointercapture', onLostPointerCapture);
        element.addEventListener('click', onClickCapture, true);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
        return () => {
            element.removeEventListener('pointerdown', onPointerDown);
            element.removeEventListener('pointermove', onPointerMove);
            element.removeEventListener('pointerup', onPointerUp);
            element.removeEventListener('pointercancel', onPointerUp);
            element.removeEventListener('lostpointercapture', onLostPointerCapture);
            element.removeEventListener('click', onClickCapture, true);
            window.removeEventListener('pointerup', onPointerUp);
            window.removeEventListener('pointercancel', onPointerUp);
        };
    }, [enabled]);

    return ref;
}
