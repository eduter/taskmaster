/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../db/types.ts';
import { TaskRows } from './TaskRows.tsx';

const { removeTask, toggleComplete, fireConfetti, shouldCelebrateLastTask, todayTabConfettiOrigin } = vi.hoisted(
    () => ({
        removeTask: vi.fn(async () => {}),
        toggleComplete: vi.fn(async () => true),
        fireConfetti: vi.fn(),
        shouldCelebrateLastTask: vi.fn(() => false),
        todayTabConfettiOrigin: vi.fn(() => ({ x: 50, y: 20 })),
    })
);

vi.mock('../stores/taskStore.ts', () => ({
    removeTask,
    tasks: () => [],
    today: () => '2026-08-20',
    toggleComplete,
}));
vi.mock('../stores/labelStore.ts', () => ({
    labels: () => [{ id: 'work', name: 'Work', color: '#3366ff' }],
}));
vi.mock('../stores/viewPreferencesStore.ts', () => ({
    showTaskLabels: () => false,
}));
vi.mock('../utils/confetti.ts', () => ({
    fireConfetti,
    shouldCelebrateLastTask,
    todayTabConfettiOrigin,
}));

function makeTask(overrides: Partial<Task> = {}): Task {
    return {
        id: 'future-task',
        summary: 'Prepare presentation',
        description: '',
        labelIds: ['work'],
        date: '2026-08-25',
        sortOrder: 0,
        completed: false,
        completedAt: null,
        createdAt: 1,
        updatedAt: 1,
        generatorId: null,
        parentTaskId: null,
        checklistItems: [],
        ...overrides,
    };
}

describe('TaskRows', () => {
    afterEach(() => {
        cleanup();
        removeTask.mockClear();
        toggleComplete.mockClear();
        fireConfetti.mockClear();
        shouldCelebrateLastTask.mockReset();
        shouldCelebrateLastTask.mockReturnValue(false);
        todayTabConfettiOrigin.mockClear();
    });

    it('reuses task controls while allowing calendar labels and navigation', async () => {
        const onOpen = vi.fn();

        const { container } = render(() => (
            <TaskRows
                items={[makeTask()]}
                onReorder={() => {}}
                onOpen={onOpen}
                labelsVisible={true}
                celebrateCompletion={false}
            />
        ));

        expect(container.querySelector('.task-card--labels-visible')).not.toBeNull();
        expect(screen.getByText('Work')).not.toBeNull();

        const surface = container.querySelector<HTMLElement>('.task-row__surface');
        if (!surface) {
            throw new Error('expected a shared task row gesture surface');
        }
        surface.dispatchEvent(
            new PointerEvent('pointerdown', {
                bubbles: true,
                pointerId: 1,
                pointerType: 'mouse',
                button: 0,
                clientX: 20,
                clientY: 20,
            })
        );
        document.dispatchEvent(
            new PointerEvent('pointerup', {
                bubbles: true,
                pointerId: 1,
                pointerType: 'mouse',
                button: 0,
                clientX: 20,
                clientY: 20,
            })
        );
        await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith('future-task', expect.any(HTMLElement)));

        fireEvent.click(screen.getByRole('button', { name: 'Mark complete' }));
        await vi.waitFor(() => expect(toggleComplete).toHaveBeenCalledWith('future-task'));

        fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
        await vi.waitFor(() => expect(removeTask).toHaveBeenCalledWith('future-task'));
    });

    it.each([
        'mouse',
        'touch',
    ])('keeps checked styling after a %s swipe until persisted state arrives', async (pointerType) => {
        const task = makeTask();
        const [completed, setCompleted] = createSignal(false);
        Object.defineProperty(task, 'completed', { get: completed });
        const { container } = render(() => <TaskRows items={[task]} onReorder={() => {}} onOpen={() => {}} />);
        const surface = getSurface(container);
        Object.defineProperty(surface, 'clientWidth', { value: 300 });
        const isChecked = () => container.querySelector('.task-card--completed') !== null;

        swipeRow(surface, pointerType, 150);
        expect(isChecked()).toBe(true);
        expect(screen.getByRole('button', { name: 'Mark incomplete' })).not.toBeNull();
        expect(container.querySelector('.task-row__strike')).toBeNull();
        await Promise.resolve();
        expect(isChecked()).toBe(true);
        expect(toggleComplete).toHaveBeenCalledTimes(1);

        // A second swipe during persistence must not toggle the task back
        swipeRow(surface, pointerType, 150);
        expect(toggleComplete).toHaveBeenCalledTimes(1);
        expect(isChecked()).toBe(true);

        setCompleted(true);
        expect(isChecked()).toBe(true);
        setCompleted(false);
        expect(isChecked()).toBe(false);
    });

    it('restores unchecked styling if swipe completion fails', async () => {
        const error = new Error('Database write failed');
        const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
        toggleComplete.mockRejectedValueOnce(error);
        const { container } = render(() => <TaskRows items={[makeTask()]} onReorder={() => {}} onOpen={() => {}} />);
        const surface = getSurface(container);
        Object.defineProperty(surface, 'clientWidth', { value: 300 });

        try {
            swipeRow(surface, 'touch', 150);
            expect(container.querySelector('.task-card--completed')).not.toBeNull();
            await vi.waitFor(() => expect(container.querySelector('.task-card--completed')).toBeNull());
            expect(logError).toHaveBeenCalledWith("Failed to complete row 'future-task'", error);
            expect(screen.getByRole('button', { name: 'Mark complete' })).not.toBeNull();
        } finally {
            logError.mockRestore();
        }
    });

    it.each(['pointerup', 'pointercancel'])('clears an uncommitted swipe on %s', (releaseType) => {
        const { container } = render(() => <TaskRows items={[makeTask()]} onReorder={() => {}} onOpen={() => {}} />);
        const surface = getSurface(container);
        Object.defineProperty(surface, 'clientWidth', { value: 300 });

        swipeRow(surface, 'touch', releaseType === 'pointercancel' ? 150 : 50, releaseType);

        expect(container.querySelector('.task-card--completed')).toBeNull();
        expect(container.querySelector('.task-row__strike')).toBeNull();
        expect(toggleComplete).not.toHaveBeenCalled();
    });

    it('hides the row whose detail view is open', () => {
        const { container } = render(() => (
            <TaskRows
                items={[makeTask({ id: 'open-task' }), makeTask({ id: 'other-task' })]}
                onReorder={() => {}}
                onOpen={() => {}}
                openTaskId="open-task"
            />
        ));

        const rows = [...container.querySelectorAll<HTMLElement>('.task-list__item')];
        expect(rows).toHaveLength(2);
        expect(rows[0].classList.contains('task-list__item--hidden')).toBe(true);
        expect(rows[1].classList.contains('task-list__item--hidden')).toBe(false);
    });

    it('shows every row when no detail view is open', () => {
        const { container } = render(() => (
            <TaskRows items={[makeTask({ id: 'a' }), makeTask({ id: 'b' })]} onReorder={() => {}} onOpen={() => {}} />
        ));

        const rows = [...container.querySelectorAll<HTMLElement>('.task-list__item')];
        expect(rows.every((row) => !row.classList.contains('task-list__item--hidden'))).toBe(true);
    });

    it('fires last-task confetti from the today tab icon', async () => {
        shouldCelebrateLastTask.mockReturnValue(true);

        render(() => <TaskRows items={[makeTask()]} onReorder={() => {}} onOpen={() => {}} />);

        fireEvent.click(screen.getByRole('button', { name: 'Mark complete' }));

        await vi.waitFor(() => expect(fireConfetti).toHaveBeenCalledWith({ x: 50, y: 20 }));
        expect(todayTabConfettiOrigin).toHaveBeenCalled();
    });

    it('previews checklist progress on the task row check button', () => {
        const { container } = render(() => (
            <TaskRows
                items={[
                    makeTask({
                        checklistItems: [
                            { id: 'a', summary: 'A', completed: true },
                            { id: 'b', summary: 'B', completed: false },
                        ],
                    }),
                ]}
                onReorder={() => {}}
                onOpen={() => {}}
            />
        ));

        expect(container.querySelector('.task-card__check-progress')).not.toBeNull();
    });
});

function swipeRow(surface: HTMLElement, pointerType: string, distance: number, releaseType = 'pointerup'): void {
    const options = { bubbles: true, pointerId: 1, pointerType, button: 0, clientY: 20 };
    surface.dispatchEvent(new PointerEvent('pointerdown', { ...options, clientX: 20 }));
    document.dispatchEvent(new PointerEvent('pointermove', { ...options, clientX: 20 + distance }));
    document.dispatchEvent(new PointerEvent(releaseType, { ...options, clientX: 20 + distance }));
}

function getSurface(container: HTMLElement): HTMLElement {
    const surface = container.querySelector<HTMLElement>('.task-row__surface');
    if (!surface) {
        throw new Error('expected a shared task row gesture surface');
    }
    return surface;
}
