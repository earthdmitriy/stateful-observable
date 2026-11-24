import {
  map,
  Observable,
  of,
  Subject,
  take,
  takeUntil,
  throwError,
} from "rxjs";
import { statefulObservable } from "../src/statefulObservable";
import type { StatefulObservable } from "../src/types";

// An operator that completes the pipeline of a node (`take`, `first`,
// `takeUntil`, Angular's `takeUntilDestroyed`) placed inside `pipeValue` or
// `pipeError` is expected to complete the node's raw stream, so everything
// derived from it (`value$`, `error$`, `pending$`, child nodes) completes too,
// and the source is released.

// odd inputs succeed, even inputs fail
const loader = (n: number) => (n % 2 ? of(n) : throwError(() => `failed ${n}`));

const watch = (stream: Observable<unknown>) => {
  const events: unknown[] = [];
  let completed = false;
  stream.subscribe({
    next: (v) => events.push(v),
    complete: () => (completed = true),
  });
  return { events, isCompleted: () => completed };
};

const watchNode = (node: StatefulObservable<unknown, unknown, unknown>) => ({
  raw: watch(node.raw$),
  value: watch(node.value$),
  error: watch(node.error$),
  pending: watch(node.pending$),
  child: watch(node.pipeValue(map((v) => v)).raw$),
});

const allCompleted = (w: ReturnType<typeof watchNode>) => ({
  raw: w.raw.isCompleted(),
  value: w.value.isCompleted(),
  error: w.error.isCompleted(),
  pending: w.pending.isCompleted(),
  child: w.child.isCompleted(),
});

const none = { raw: false, value: false, error: false, pending: false, child: false };
const all = { raw: true, value: true, error: true, pending: true, child: true };

describe("derived streams of a node", () => {
  // built on first read; the same object on every later read, so an async
  // pipe bound to `node.value$` does not resubscribe on each check
  it("returns the same value$, error$ and pending$ on every read", () => {
    const node = statefulObservable({ loader: () => of(1) }).pipeValue(map((v) => v));
    expect(node.value$).toBe(node.value$);
    expect(node.error$).toBe(node.error$);
    expect(node.pending$).toBe(node.pending$);
  });
});

describe("completing operators inside pipeValue and pipeError", () => {
  it("pipeValue(take(1)) completes the node after its first value", () => {
    const input = new Subject<number>();
    const node = statefulObservable({ input, loader }).pipeValue(take(1));
    const w = watchNode(node);

    input.next(2); // an error first: not a value, take(1) is not reached
    expect(allCompleted(w)).toEqual(none);

    input.next(1);
    expect(w.value.events).toEqual([1]);
    expect(allCompleted(w)).toEqual(all);
    expect(input.observed).toBe(false);
  });

  it("pipeError(take(1)) completes the node after its first error", () => {
    const input = new Subject<number>();
    const node = statefulObservable({ input, loader }).pipeError(take(1));
    const w = watchNode(node);

    input.next(1); // a value first: not an error, take(1) is not reached
    expect(w.value.events).toEqual([1]);
    expect(allCompleted(w)).toEqual(none);

    input.next(2);
    // error$ emits false for the value before (no error), then the error
    expect(w.error.events).toEqual([false, "failed 2"]);
    expect(allCompleted(w)).toEqual(all);
    expect(input.observed).toBe(false);
  });

  it("pipeValue(takeUntil(destroy$)) completes the node on destroy", () => {
    const input = new Subject<number>();
    const destroy$ = new Subject<void>();
    const node = statefulObservable({ input, loader }).pipeValue(
      takeUntil(destroy$),
    );
    const w = watchNode(node);

    input.next(1);
    input.next(2);
    expect(allCompleted(w)).toEqual(none);

    destroy$.next();
    expect(allCompleted(w)).toEqual(all);
    expect(input.observed).toBe(false);
    expect(destroy$.observed).toBe(false);
  });

  it("pipeError(takeUntil(destroy$)) completes the node on destroy", () => {
    const input = new Subject<number>();
    const destroy$ = new Subject<void>();
    const node = statefulObservable({ input, loader }).pipeError(
      takeUntil(destroy$),
    );
    const w = watchNode(node);

    input.next(1);
    expect(allCompleted(w)).toEqual(none);

    destroy$.next();
    expect(allCompleted(w)).toEqual(all);
    expect(input.observed).toBe(false);
    expect(destroy$.observed).toBe(false);
  });

  it("a completed node delivers nothing more after it completes", () => {
    const input = new Subject<number>();
    const node = statefulObservable({ input, loader }).pipeValue(take(1));
    const w = watchNode(node);

    input.next(1);
    input.next(3);
    input.next(4);

    expect(w.value.events).toEqual([1]);
    // only the "no error" for the first value; 3 and 4 never arrive
    expect(w.error.events).toEqual([false]);
  });
});
