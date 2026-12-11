import { useDragDropContext } from '@thisbeyond/solid-dnd';
import { createEffect, createMemo, createSignal, onCleanup, type JSX } from 'solid-js';
import { resolveAxis } from '../gestures/axisLock.ts';
import {
    AXIS_LOCK_PX,
    CHECK_COMPLETE_RATIO,
    LONG_PRESS_MS,
    REVEAL_OPEN_RATIO,
    REVEAL_WIDTH_PX,
    SCROLL_LOCK_DELAY_MS,
    SWIPE_HORIZONTAL_DOMINANCE,
    TAP_MAX_MS,
    TAP_MAX_PX,
    TAP_MAX_PX_TOUCH,
} from '../gestures/constants.ts';
import {
    createInitialRowGestureState,
    type RowGestureConfig,
    type RowGestureEffect,
    type RowGestureState,
    reduceRowGesture,
} from '../gestures/rowGesture.ts';
import { lockGestureScroll, unlockGestureScroll } from '../gestures/scrollLock.ts';
import {
    shouldAllowNativeVerticalScrollWhilePending,
    shouldPreventActiveTouchMove,
    shouldPreventTouchScroll,
} from '../gestures/touchScrollGuard.ts';
import { useTouchDrag } from '../gestures/touchDragContext.tsx';
import trashIcon from '../icons/trash.svg?raw';
import { transformStyle, useVariableHeightSortable } from './VariableHeightSortable.tsx';
import { Icon } from './Icon.tsx';
import './TaskRow.css';

interface GestureRowContentState {
    visualCompleted: boolean;
    showStrike: boolean;
    /** CSS `right` offset for the strike line, so its trailing edge tracks the pointer. */
    strikeRight: string;
}

interface GestureRowProps {
    id: string;
    deleteRevealed: boolean;
    deleteLabel: string;
    completed?: boolean;
    allowCheckSwipe?: boolean;
    hideDuringDrag?: boolean;
    /** Hides the whole row (e.g. while its detail dialog morphs in or out). */
    hidden?: boolean;
    onRevealChange: (id: string, open: boolean) => void;
    onRowTouchStart?: (id: string) => void;
    onDragEnd?: () => void;
    /** Receives the gesture surface element so callers can anchor a view transition to it. */
    onOpen: (source: HTMLElement) => void;
    onDelete: () => void | Promise<void>;
    onComplete?: () => void | Promise<void>;
    renderContent: (state: GestureRowContentState) => JSX.Element;
}

const MOUSE_DRAG_VERTICAL_PX = 14;
const TAP_SUPPRESS_AFTER_DRAG_MS = 350;

const DOCUMENT_POINTER_OPTIONS: AddEventListenerOptions = { passive: false, capture: true };
const SURFACE_TOUCH_MOVE_OPTIONS: AddEventListenerOptions = { passive: false };

let touchDeleteClickGuard: ((event: MouseEvent) => void) | undefined;
let touchDeleteClickGuardTimer: number | undefined;

function nowMs(): number {
    return Date.now();
}

function disarmTouchDeleteClickGuard(): void {
    if (touchDeleteClickGuard) {
        document.removeEventListener('click', touchDeleteClickGuard, true);
        touchDeleteClickGuard = undefined;
    }
    if (touchDeleteClickGuardTimer !== undefined) {
        window.clearTimeout(touchDeleteClickGuardTimer);
        touchDeleteClickGuardTimer = undefined;
    }
}

/**
 * Blocks the compatibility click from a touch pointerup before synchronous deletion can retarget it.
 */
function armTouchDeleteClickGuard(): void {
    disarmTouchDeleteClickGuard();
    touchDeleteClickGuard = (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        disarmTouchDeleteClickGuard();
    };
    document.addEventListener('click', touchDeleteClickGuard, { capture: true });
    touchDeleteClickGuardTimer = window.setTimeout(disarmTouchDeleteClickGuard, 0);
}

function isPointerReleaseOverTarget(event: PointerEvent): boolean {
    const target = event.currentTarget;
    if (!(target instanceof HTMLElement)) {
        return false;
    }
    const rect = target.getBoundingClientRect();
    return (
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
    );
}

/** Sortable row surface with shared tap, swipe, delete reveal, and long-press drag gestures. */
function GestureRow(props: GestureRowProps): JSX.Element {
    const sortable = useVariableHeightSortable(props.id);
    const touchDrag = useTouchDrag();
    const dndContext = useDragDropContext();
    if (!dndContext) {
        throw new Error('GestureRow must be used within DragDropProvider');
    }
    const [dndState] = dndContext;
    let surfaceEl: HTMLDivElement | undefined;
    let longPressTimer: ReturnType<typeof setTimeout> | undefined;
    let scrollLockTimer: ReturnType<typeof setTimeout> | undefined;
    let interactionConsumed = false;
    let lastPointerType: string = 'touch';
    let activePointerId: number | null = null;
    let suppressTapUntil = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    let gestureConfig: RowGestureConfig = buildGestureConfig(TAP_MAX_PX_TOUCH);

    function buildGestureConfig(tapMaxPx: number): RowGestureConfig {
        return {
            axisLockPx: AXIS_LOCK_PX,
            tapMaxMs: TAP_MAX_MS,
            tapMaxPx,
            revealWidthPx: REVEAL_WIDTH_PX,
            revealOpenRatio: REVEAL_OPEN_RATIO,
            checkCompleteRatio: CHECK_COMPLETE_RATIO,
            swipeHorizontalDominance: SWIPE_HORIZONTAL_DOMINANCE,
        };
    }

    const [gesture, setGesture] = createSignal<RowGestureState>(
        createInitialRowGestureState({ deleteRevealed: props.deleteRevealed }, REVEAL_WIDTH_PX)
    );

    const [completionPending, setCompletionPending] = createSignal(false);

    const itemStyle = createMemo(() => transformStyle(sortable.transform));
    const isDraggingThis = () => dndState.active.draggableId === props.id;
    const hideDuringDrag = () => props.hideDuringDrag ?? true;
    const completed = () => props.completed ?? false;
    const allowCheckSwipe = () => props.allowCheckSwipe ?? !!props.onComplete;

    const surfaceTransform = createMemo(() => {
        return `translateX(${gesture().revealOffsetX}px)`;
    });

    createEffect(() => {
        if (completed()) {
            setCompletionPending(false);
        }
    });

    const visualCompleted = createMemo(() => {
        if (completionPending()) {
            return true;
        }
        const g = gesture();
        if (g.phase === 'check-stroke' && !completed()) {
            return g.checkProgress >= 1;
        }
        return completed();
    });

    const showStrike = createMemo(() => !!props.onComplete && !completed() && gesture().checkProgress > 0);

    const strikeRight = createMemo(() => {
        if (!showStrike()) {
            return '';
        }
        // Anchor the trailing edge to the pointer so the line tracks the finger;
        // `left` stays in CSS so the start stays pinned to the text.
        const g = gesture();
        return `${Math.max(0, g.cardWidth - g.checkPointerX)}px`;
    });

    function clearLongPress() {
        if (longPressTimer !== undefined) {
            clearTimeout(longPressTimer);
            longPressTimer = undefined;
        }
    }

    function clearScrollLockTimer() {
        if (scrollLockTimer !== undefined) {
            clearTimeout(scrollLockTimer);
            scrollLockTimer = undefined;
        }
    }

    function releaseScrollLock() {
        clearScrollLockTimer();
        unlockGestureScroll();
    }

    function detachDocumentPointerListeners() {
        document.removeEventListener('pointermove', onDocumentPointerMove, true);
        document.removeEventListener('pointerup', onDocumentPointerUp, true);
        document.removeEventListener('pointercancel', onDocumentPointerCancel, true);
        activePointerId = null;
    }

    function preventNativeSelection(event: Event) {
        event.preventDefault();
    }

    function detachNativeSelectionGuard() {
        document.removeEventListener('selectstart', preventNativeSelection, true);
    }

    function attachNativeSelectionGuard() {
        detachNativeSelectionGuard();
        document.addEventListener('selectstart', preventNativeSelection, true);
    }

    function attachDocumentPointerListeners(pointerId: number) {
        activePointerId = pointerId;
        document.addEventListener('pointermove', onDocumentPointerMove, DOCUMENT_POINTER_OPTIONS);
        document.addEventListener('pointerup', onDocumentPointerUp, DOCUMENT_POINTER_OPTIONS);
        document.addEventListener('pointercancel', onDocumentPointerCancel, DOCUMENT_POINTER_OPTIONS);
    }

    function detachSurfaceTouchMoveListener() {
        surfaceEl?.removeEventListener('touchmove', onSurfaceTouchMove);
    }

    function attachSurfaceTouchMoveListener(element: HTMLDivElement) {
        detachSurfaceTouchMoveListener();
        surfaceEl = element;
        element.addEventListener('touchmove', onSurfaceTouchMove, SURFACE_TOUCH_MOVE_OPTIONS);
    }

    function onSurfaceTouchMove(event: TouchEvent) {
        if (!shouldPreventActiveTouchMove(gesture(), touchDrag.isDragging())) {
            return;
        }
        event.preventDefault();
    }

    function markInteractionConsumed() {
        interactionConsumed = true;
    }

    function openItem() {
        window.setTimeout(() => {
            if (props.deleteRevealed) {
                props.onRevealChange(props.id, false);
            }
            if (surfaceEl) {
                props.onOpen(surfaceEl);
            }
        }, 0);
    }

    function applyEffects(effects: RowGestureEffect[], pointerX: number, pointerY: number) {
        for (const effect of effects) {
            switch (effect.type) {
                case 'OPEN_TASK':
                    markInteractionConsumed();
                    openItem();
                    break;
                case 'MARK_COMPLETE':
                    markInteractionConsumed();
                    if (!completed() && props.onComplete) {
                        void completeRow();
                    }
                    break;
                case 'SET_REVEAL':
                    markInteractionConsumed();
                    props.onRevealChange(props.id, effect.open);
                    break;
                case 'START_DRAG':
                    markInteractionConsumed();
                    window.getSelection()?.removeAllRanges();
                    if (surfaceEl) {
                        touchDrag.startDrag(props.id, pointerX, pointerY, surfaceEl);
                    }
                    break;
            }
        }
    }

    async function completeRow(): Promise<void> {
        try {
            await props.onComplete?.();
        } catch (error) {
            setCompletionPending(false);
            console.error(`Failed to complete row '${props.id}'`, error);
        }
    }

    function dispatch(action: Parameters<typeof reduceRowGesture>[1], pointerX = 0, pointerY = 0) {
        const result = reduceRowGesture(gesture(), action, gestureConfig);
        // Keep the checked preview until persisted props acknowledge completion
        if (result.effects.some((effect) => effect.type === 'MARK_COMPLETE') && !completed() && props.onComplete) {
            setCompletionPending(true);
        }
        setGesture(result.state);
        applyEffects(result.effects, pointerX, pointerY);

        if (
            result.state.phase === 'reveal-pull' ||
            result.state.phase === 'reveal-close' ||
            result.state.phase === 'check-stroke'
        ) {
            clearLongPress();
        }
    }

    function startDragAt(clientX: number, clientY: number) {
        clearLongPress();
        dispatch({ type: 'LONG_PRESS', time: nowMs(), x: clientX, y: clientY }, clientX, clientY);
    }

    function isActiveDrag() {
        return gesture().phase === 'dragging' || touchDrag.isDragging();
    }

    function handlePointerMove(event: PointerEvent) {
        lastClientX = event.clientX;
        lastClientY = event.clientY;
        const g = gesture();

        if (isActiveDrag()) {
            event.preventDefault();
            event.stopPropagation();
            touchDrag.moveDrag(event.clientX, event.clientY);
            return;
        }

        const dx = event.clientX - g.startX;
        const dy = event.clientY - g.startY;

        if (g.phase === 'pending' && event.pointerType === 'touch') {
            if (shouldAllowNativeVerticalScrollWhilePending(g, dx, dy, AXIS_LOCK_PX)) {
                clearLongPress();
            }
        }

        if (event.pointerType === 'touch' && shouldPreventTouchScroll(g, dx, dy, AXIS_LOCK_PX)) {
            event.preventDefault();
            event.stopPropagation();
        }

        if (g.phase === 'pending' && event.pointerType === 'mouse') {
            const axis = resolveAxis(dx, dy, AXIS_LOCK_PX);
            if (axis === 'vertical' && Math.abs(dy) >= MOUSE_DRAG_VERTICAL_PX) {
                lockGestureScroll();
                startDragAt(event.clientX, event.clientY);
                return;
            }
        }

        if (g.phase === 'reveal-pull' || g.phase === 'reveal-close' || g.phase === 'check-stroke') {
            markInteractionConsumed();
        }

        dispatch(
            { type: 'POINTER_MOVE', x: event.clientX, y: event.clientY, time: nowMs() },
            event.clientX,
            event.clientY
        );
    }

    function handlePointerUp(event: PointerEvent) {
        clearLongPress();

        if (isActiveDrag()) {
            event.preventDefault();
            event.stopPropagation();
            touchDrag.endDragIfActive();
            suppressTapUntil = nowMs() + TAP_SUPPRESS_AFTER_DRAG_MS;
            return;
        }

        releaseScrollLock();

        if (nowMs() < suppressTapUntil) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }

        dispatch(
            { type: 'POINTER_UP', x: event.clientX, y: event.clientY, time: nowMs() },
            event.clientX,
            event.clientY
        );
    }

    function onDocumentPointerMove(event: PointerEvent) {
        if (event.pointerId !== activePointerId) {
            return;
        }
        handlePointerMove(event);
    }

    function handlePointerCancel() {
        clearLongPress();

        if (isActiveDrag()) {
            touchDrag.endDragIfActive();
            releaseScrollLock();
            setGesture((prev) => {
                if (prev.phase !== 'dragging') {
                    return prev;
                }
                return reduceRowGesture(prev, { type: 'DRAG_END' }, gestureConfig).state;
            });
            return;
        }

        releaseScrollLock();
        setGesture((prev) => {
            if (prev.phase === 'idle' || prev.pointerId === null) {
                return prev;
            }
            return {
                ...prev,
                phase: 'idle',
                pointerId: null,
                checkProgress: 0,
                revealOffsetX: prev.deleteRevealed ? -REVEAL_WIDTH_PX : 0,
            };
        });
    }

    function onDocumentPointerUp(event: PointerEvent) {
        if (event.pointerId !== activePointerId) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        detachNativeSelectionGuard();
        detachDocumentPointerListeners();
        handlePointerUp(event);
    }

    function onDocumentPointerCancel(event: PointerEvent) {
        if (event.pointerId !== activePointerId) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        detachNativeSelectionGuard();
        detachDocumentPointerListeners();
        handlePointerCancel();
    }

    function handlePointerDown(event: PointerEvent) {
        if (event.button !== 0) {
            return;
        }
        interactionConsumed = false;
        lastPointerType = event.pointerType;
        gestureConfig = buildGestureConfig(event.pointerType === 'touch' ? TAP_MAX_PX_TOUCH : TAP_MAX_PX);
        props.onRowTouchStart?.(props.id);

        const cardWidth = surfaceEl?.clientWidth ?? 300;
        const surfaceLeft = surfaceEl?.getBoundingClientRect().left ?? 0;
        // Prefer local (set on snap) so a stale props snapshot can't re-enter check-stroke
        // while the delete strip is still visually open.
        const deleteRevealedForDown = gesture().deleteRevealed || props.deleteRevealed;
        dispatch(
            {
                type: 'POINTER_DOWN',
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                time: nowMs(),
                deleteRevealed: deleteRevealedForDown,
                allowCheckSwipe: allowCheckSwipe() && !completed() && !completionPending(),
                cardWidth,
                surfaceLeft,
            },
            event.clientX,
            event.clientY
        );

        lastClientX = event.clientX;
        lastClientY = event.clientY;
        clearLongPress();
        clearScrollLockTimer();

        attachDocumentPointerListeners(event.pointerId);
        detachNativeSelectionGuard();

        if (event.pointerType === 'mouse' || event.pointerType === 'touch') {
            scrollLockTimer = setTimeout(() => {
                if (gesture().phase === 'pending') {
                    lockGestureScroll();
                }
            }, SCROLL_LOCK_DELAY_MS);
        }

        if (event.pointerType === 'touch') {
            attachNativeSelectionGuard();
            longPressTimer = setTimeout(() => {
                startDragAt(lastClientX, lastClientY);
            }, LONG_PRESS_MS);
        }
    }

    function handleSurfaceClick(event: MouseEvent) {
        if (lastPointerType === 'touch') {
            return;
        }
        if (interactionConsumed) {
            event.preventDefault();
            return;
        }
        openItem();
    }

    function commitDelete() {
        void props.onDelete();
        props.onRevealChange(props.id, false);
    }

    let deleteCommittedOnPointerUp = false;

    function handleDeleteClick(event: MouseEvent) {
        event.stopPropagation();
        // Touch already deleted on pointerup; click is often suppressed after swipe preventDefault.
        if (deleteCommittedOnPointerUp) {
            deleteCommittedOnPointerUp = false;
            return;
        }
        commitDelete();
    }

    function handleDeletePointerDown() {
        deleteCommittedOnPointerUp = false;
    }

    function handleDeletePointerCancel() {
        deleteCommittedOnPointerUp = false;
    }

    function handleDeletePointerUp(event: PointerEvent) {
        // After reveal swipe, Chrome suppresses the synthetic click for a while; commit on touch up.
        if (event.pointerType !== 'touch') {
            return;
        }
        // Implicit capture can deliver pointerup after the finger leaves the button.
        if (!isPointerReleaseOverTarget(event)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        deleteCommittedOnPointerUp = true;
        armTouchDeleteClickGuard();
        commitDelete();
    }

    createEffect(() => {
        const revealed = props.deleteRevealed;
        setGesture((prev) => {
            if (prev.phase !== 'idle') {
                return prev;
            }
            return {
                ...prev,
                deleteRevealed: revealed,
                revealOffsetX: revealed ? -REVEAL_WIDTH_PX : 0,
            };
        });
    });

    let wasDraggingThis = false;
    createEffect(() => {
        const dragging = isDraggingThis();
        if (wasDraggingThis && !dragging) {
            setGesture((prev) => {
                if (prev.phase !== 'dragging') {
                    return prev;
                }
                return reduceRowGesture(prev, { type: 'DRAG_END' }, gestureConfig).state;
            });
            props.onDragEnd?.();
        }
        wasDraggingThis = dragging;
    });

    onCleanup(() => {
        clearLongPress();
        releaseScrollLock();
        detachSurfaceTouchMoveListener();
        detachNativeSelectionGuard();
        detachDocumentPointerListeners();
        if (touchDrag.isDragging() && isDraggingThis()) {
            touchDrag.endDragIfActive();
        }
    });

    return (
        <div
            ref={sortable.ref}
            class="task-list__item"
            style={itemStyle()}
            classList={{
                'task-list__item--dragging': sortable.isActiveDraggable,
                'task-list__item--placeholder': isDraggingThis(),
                'task-list__item--hidden': props.hidden ?? false,
            }}
        >
            <div class="task-row">
                <div class="task-row__delete-slot" classList={{ 'task-row__delete-slot--hidden': isDraggingThis() }}>
                    <button
                        type="button"
                        class="task-row__delete"
                        aria-label={props.deleteLabel}
                        onPointerDown={handleDeletePointerDown}
                        onPointerUp={handleDeletePointerUp}
                        onPointerCancel={handleDeletePointerCancel}
                        onClick={handleDeleteClick}
                    >
                        <Icon src={trashIcon} />
                    </button>
                </div>
                {/* Gesture surface: div required because content may include nested controls. */}
                {/* biome-ignore lint/a11y/noStaticElementInteractions: custom pointer gesture handler */}
                {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard affordances are provided by row content */}
                <div
                    ref={attachSurfaceTouchMoveListener}
                    class="task-row__surface"
                    classList={{
                        'task-row__surface--placeholder': hideDuringDrag() && isDraggingThis(),
                        'task-row__surface--interacting': gesture().phase !== 'idle',
                        'task-row__surface--drag-pending':
                            gesture().phase === 'pending' || gesture().phase === 'dragging',
                    }}
                    style={{ transform: surfaceTransform() }}
                    onPointerDown={handlePointerDown}
                    onClick={handleSurfaceClick}
                >
                    {props.renderContent({
                        visualCompleted: visualCompleted(),
                        showStrike: showStrike(),
                        strikeRight: strikeRight(),
                    })}
                </div>
            </div>
        </div>
    );
}

export type { GestureRowContentState, GestureRowProps };
export { GestureRow };
