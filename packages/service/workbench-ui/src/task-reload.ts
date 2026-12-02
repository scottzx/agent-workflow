/**
 * A tiny single-flight reload controller for the task-detail panel.
 *
 * The page polls a task detail every 5 seconds, while a human decision / recovery also has to fetch a
 * fresh snapshot right after it writes. Those two demands collide in a millisecond-wide window: a poll
 * request that left *before* the write can land *after* it and briefly overwrite the fresh state. This
 * controller makes the policy explicit and unit-testable without a DOM:
 *
 *   - `load()`  (force = false, the poll / focus / visibility background refresh): if a request is
 *               already in flight, hand back that very promise so overlapping polls never stampede.
 *   - `reload()` (force = true, called after a write): never resolve with a request that started before
 *               the reload. If an older request (e.g. the 5s poll) is still in flight, wait for it to
 *               settle, then fire exactly one *merged* fresh request and only resolve when that fresh
 *               request lands. Several concurrent `reload()` calls collapse into a single follow-up.
 *   - A failed request never leaves the in-flight lock stuck and never blocks a later forced reload.
 *   - Every successful response is stamped with a monotonic sequence; `onData` only receives a response
 *     whose sequence is newer than the last applied one, so a stale poll can never overwrite a newer
 *     refresh.
 */

export interface TaskReloaderOptions<T> {
    /** Called with the response data, but only when it is the newest response applied so far. */
    onData?: (value: T) => void;
    /** Called with a failed request's error (a later `reload()` is still free to retry). */
    onError?: (error: unknown) => void;
}

export interface TaskReloader<T> {
    /** Background refresh (poll / focus): single-flight, reuses any in-flight request. */
    load(): Promise<T>;
    /** Post-write refresh: waits for any old in-flight request, then one merged fresh request. */
    reload(): Promise<T>;
    /** Drop all state for a new job / unmount so an old response can never apply to a new job. */
    reset(): void;
    /** True while a request is in flight (mostly for tests / diagnostics). */
    readonly inFlight: boolean;
}

interface Waiter<T> {
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

export function createTaskReloader<T>(fetcher: () => Promise<T>, options: TaskReloaderOptions<T> = {}): TaskReloader<T> {
    let inFlight: Promise<T> | null = null;
    let nextSeq = 0;
    let appliedSeq = 0;
    let generation = 0;
    let forceWaiters: Waiter<T>[] = [];

    /** Start one request. `fulfillsForce` marks it as the fresh request a reload batch is waiting on. */
    function startFetch(fulfillsForce: boolean): Promise<T> {
        const seq = ++nextSeq;
        const gen = generation;
        let base: Promise<T>;
        try {
            base = Promise.resolve(fetcher());
        } catch (error) {
            base = Promise.reject(error);
        }
        const p = base.then(
            value => {
                // Only the newest live request may apply — and never one from a superseded job.
                if (gen === generation && seq > appliedSeq) {
                    appliedSeq = seq;
                    options.onData?.(value);
                }
                return value;
            },
            error => {
                if (gen === generation) options.onError?.(error);
                throw error;
            },
        );
        inFlight = p;
        const settle = () => { onSettle(p, gen, fulfillsForce); };
        // Attach before anyone awaits so the in-flight lock always clears, even on rejection.
        p.then(settle, settle);
        return p;
    }

    function onSettle(p: Promise<T>, gen: number, wasFulfillingForce: boolean): void {
        if (gen !== generation) return; // reset() superseded this run
        if (inFlight !== p) return; // already cleared / replaced
        inFlight = null;
        if (!forceWaiters.length) return;
        if (wasFulfillingForce) {
            // This request was the fresh one the reload batch was waiting on: hand its result to every waiter.
            const waiters = forceWaiters;
            forceWaiters = [];
            p.then(
                value => { for (const waiter of waiters) waiter.resolve(value); },
                error => { for (const waiter of waiters) waiter.reject(error); },
            );
            return;
        }
        // An older request (e.g. the 5s poll) just settled while reload() calls are queued. Never hand its
        // possibly-stale result over; fire one merged fresh request that all the waiters will share.
        startFetch(true);
    }

    function load(): Promise<T> {
        if (inFlight) return inFlight;
        return startFetch(false);
    }

    function reload(): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            forceWaiters.push({ resolve, reject });
            if (inFlight) return; // its settle handler will start the merged fresh request
            startFetch(true);
        });
    }

    function reset(): void {
        generation += 1;
        inFlight = null;
        forceWaiters = [];
    }

    return {
        load,
        reload,
        reset,
        get inFlight() { return inFlight !== null; },
    };
}
