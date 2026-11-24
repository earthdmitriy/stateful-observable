import { delay, Observable, of, scan, Subject, switchMap, throwError } from "rxjs";
import { statefulObservable } from "../src/statefulObservable";

// Operator state restarts when an error is raised inside the same pipeline
// (ADR, "Operators in pipes"). An error raised upstream reaches a downstream
// node as an error event, which bypasses that node's operators, so their
// state is kept.

const tick = () => new Promise((r) => setTimeout(r, 10));

const page = (n: number): Observable<number> =>
  n === 2
    ? throwError(() => `page ${n} failed`).pipe(delay(1))
    : of(n).pipe(delay(1));

const sum = scan((acc: number, n: number) => acc + n, 0);

const record = <T>(stream: {
  subscribe: (o: {
    next: (v: T) => void;
    error: (e: unknown) => void;
  }) => { unsubscribe: () => void };
  error$: Observable<unknown>;
}) => {
  const events: (T | { error: unknown })[] = [];
  // a subscriber to error$ silences the unread-error report
  const errors = stream.error$.subscribe();
  const values = stream.subscribe({
    next: (v) => events.push(v),
    error: (error) => events.push({ error }),
  });
  return {
    events,
    sub: {
      unsubscribe: () => {
        values.unsubscribe();
        errors.unsubscribe();
      },
    },
  };
};

const feed = async (input: Subject<number>, pages: number[]) => {
  for (const n of pages) {
    input.next(n);
    await tick();
  }
};

describe("operator state across errors", () => {
  it("restarts when the failing step is in the same pipeline", async () => {
    const input = new Subject<number>();
    const stream = statefulObservable(input).pipeValue(switchMap(page), sum);
    const { events, sub } = record<number>(stream);

    await feed(input, [1, 2, 3]);

    // the accumulator starts again from its seed after the error
    expect(events).toEqual([1, { error: "page 2 failed" }, 3]);
    sub.unsubscribe();
  });

  it("is kept when the failing step is an upstream node", async () => {
    const input = new Subject<number>();
    const stream = statefulObservable(input)
      .pipeValue(switchMap(page))
      .pipeValue(sum);
    const { events, sub } = record<number>(stream);

    await feed(input, [1, 2, 3]);

    expect(events).toEqual([1, { error: "page 2 failed" }, 4]);
    sub.unsubscribe();
  });

  it("is kept when the failing step is the root loader", async () => {
    const input = new Subject<number>();
    const stream = statefulObservable({ input, loader: page }).pipeValue(sum);
    const { events, sub } = record<number>(stream);

    await feed(input, [1, 2, 3]);

    expect(events).toEqual([1, { error: "page 2 failed" }, 4]);
    sub.unsubscribe();
  });

  it("is kept across a reload of the failed input", async () => {
    const input = new Subject<number>();
    let failSecond = true;
    const loader = (n: number) =>
      n === 2 && failSecond
        ? throwError(() => "page 2 failed").pipe(delay(1))
        : of(n).pipe(delay(1));
    const stream = statefulObservable({ input, loader }).pipeValue(sum);
    const { events, sub } = record<number>(stream);

    await feed(input, [1, 2]);
    failSecond = false;
    stream.reload();
    await tick();

    // the retried page is added to what was accumulated before the error
    expect(events).toEqual([1, { error: "page 2 failed" }, 3]);
    sub.unsubscribe();
  });
});
