// Behaviour a consumer should know about, documented in docs/border_cases.md
// (the projection tear is recorded in docs/adr.md, "Stale mixes from
// synchronous sources").
// Each test records what happens today; whether it is acceptable is up to the
// consumer.
import {
  BehaviorSubject,
  combineLatest,
  delay,
  firstValueFrom,
  from,
  Observable,
  of,
  Subject,
  throwError,
  timer,
} from "rxjs";
import { distinctUntilChanged, filter, map, startWith } from "rxjs/operators";
import { combineStatefulObservables } from "../src/combineStatefulObservables";
import { statefulObservableFactory } from "../src/factory";
import { isError, isInactive } from "../src/response-container";
import { statefulObservable } from "../src/statefulObservable";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const keyedFactory = (prefix: string) =>
  statefulObservableFactory<number, string>({
    loader: (id) => Promise.resolve(`${prefix}${id}`),
    cacheKey: (id) => [id],
  });

describe("border cases", () => {
  // unread errors are logged; these tests read them through other channels
  beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  describe("two projections of one input, with both entries cached", () => {
    it("emit a combination of the new key from one and the old key from the other", async () => {
      const profiles = keyedFactory("p");
      const stats = keyedFactory("s");
      const id$ = new BehaviorSubject(1);
      const combined = combineStatefulObservables(
        [profiles.project(id$), stats.project(id$)],
        ([profile, stat]) => `${profile}|${stat}`,
      );
      const values: string[] = [];
      const sub = combined.value$.subscribe((value) => values.push(value));
      await tick();
      id$.next(2);
      await tick();
      values.length = 0;

      id$.next(1); // both entries are cached, so both answer synchronously

      expect(values).toEqual(["p1|s2", "p1|s1"]);
      sub.unsubscribe();
    });

    it("emit no mix when the new key is not cached", async () => {
      const profiles = keyedFactory("p");
      const stats = keyedFactory("s");
      const id$ = new BehaviorSubject(1);
      const combined = combineStatefulObservables(
        [profiles.project(id$), stats.project(id$)],
        ([profile, stat]) => `${profile}|${stat}`,
      );
      const values: string[] = [];
      const sub = combined.value$.subscribe((value) => values.push(value));
      await tick();
      values.length = 0;

      id$.next(2);
      await tick();

      expect(values).toEqual(["p2|s2"]);
      sub.unsubscribe();
    });

    it("can be filtered by tagging each value with its key", async () => {
      const profiles = keyedFactory("p");
      const stats = keyedFactory("s");
      const id$ = new BehaviorSubject(1);
      const combined = combineStatefulObservables(
        [
          profiles.project(id$, {
            combine: (profile, id) => ({ id, profile }),
          }),
          stats.project(id$, { combine: (stat, id) => ({ id, stat }) }),
        ],
        ([a, b]) => (a.id === b.id ? `${a.profile}|${b.stat}` : null),
      );
      const values: (string | null)[] = [];
      const sub = combined.value$.subscribe((value) => values.push(value));
      await tick();
      id$.next(2);
      await tick();
      values.length = 0;

      id$.next(1);

      expect(values).toEqual([null, "p1|s1"]);
      sub.unsubscribe();
    });
  });

  describe("reactivation", () => {
    it("a plain Subject input does not load again after active turns true", () => {
      const active$ = new BehaviorSubject(true);
      const input$ = new Subject<number>();
      let calls = 0;
      const stream = statefulObservable({
        input: input$,
        active: active$,
        loader: (id) => {
          calls++;
          return of(id);
        },
      });
      const sub = stream.raw$.subscribe();
      input$.next(1);
      expect(calls).toBe(1);

      active$.next(false);
      active$.next(true);
      expect(calls).toBe(1);

      input$.next(2);
      expect(calls).toBe(2);
      sub.unsubscribe();
    });

    it("a BehaviorSubject input loads again after active turns true", () => {
      const active$ = new BehaviorSubject(true);
      const input$ = new BehaviorSubject(1);
      let calls = 0;
      const stream = statefulObservable({
        input: input$,
        active: active$,
        loader: (id) => {
          calls++;
          return of(id);
        },
      });
      const sub = stream.raw$.subscribe();
      expect(calls).toBe(1);

      active$.next(false);
      active$.next(true);
      expect(calls).toBe(2);
      sub.unsubscribe();
    });

    it("an input that has completed still serves reload(), but never loads after reactivation", () => {
      const active$ = new BehaviorSubject(true);
      const input$ = new BehaviorSubject(1);
      let calls = 0;
      const stream = statefulObservable({
        input: input$,
        active: active$,
        loader: (id) => {
          calls++;
          return of(id);
        },
      });
      const events: unknown[] = [];
      let completed = false;
      const sub = stream.raw$.subscribe({
        next: (event) => events.push(event),
        complete: () => (completed = true),
      });
      input$.complete();

      stream.reload();
      expect(calls).toBe(2);

      active$.next(false);
      active$.next(true);
      expect(calls).toBe(2);
      expect(isInactive(events[events.length - 1])).toBe(true);
      expect(completed).toBe(false);
      sub.unsubscribe();
    });

    it("a cold input that completes runs again after reactivation", () => {
      const active$ = new BehaviorSubject(true);
      let calls = 0;
      const stream = statefulObservable({
        input: of(1),
        active: active$,
        loader: (id) => {
          calls++;
          return of(id);
        },
      });
      const sub = stream.raw$.subscribe();
      expect(calls).toBe(1);

      active$.next(false);
      active$.next(true);
      expect(calls).toBe(2);
      sub.unsubscribe();
    });
  });

  it("a combination with an inactive source still loads its other sources", () => {
    const active$ = new BehaviorSubject(false);
    let catalogCalls = 0;
    const bucket = statefulObservable({
      loader: () => of("bucket"),
      active: active$,
    });
    const catalog = statefulObservable({
      loader: () => {
        catalogCalls++;
        return of("catalog");
      },
    });
    const events: unknown[] = [];
    const sub = combineStatefulObservables(
      [bucket, catalog],
      ([b, c]) => b + c,
    ).raw$.subscribe((event) => events.push(event));

    expect(catalogCalls).toBe(1);
    expect(events.length).toBe(1);
    expect(isInactive(events[0])).toBe(true);
    sub.unsubscribe();
  });

  describe("the mitigation: the public root gated by active too", () => {
    const catalogCalls = (
      gate: (user$: Observable<boolean>) => Observable<boolean>,
    ) => {
      const user$ = new BehaviorSubject(false);
      let calls = 0;
      const bucket = statefulObservable({
        loader: () => of("b"),
        active: user$,
      });
      const catalog = statefulObservable({
        loader: () => {
          calls++;
          return of("c");
        },
        active: gate(user$),
      });
      const sub = combineStatefulObservables(
        [bucket, catalog],
        ([b, c]) => b + c,
      ).raw$.subscribe();
      const counts = [calls];
      user$.next(true); // login
      counts.push(calls);
      user$.next(false); // logout
      counts.push(calls);
      user$.next(true); // login again
      counts.push(calls);
      sub.unsubscribe();
      return counts;
    };

    it("the same active: nothing while logged out, loaded again after each login", () => {
      expect(catalogCalls((user$) => user$)).toEqual([0, 1, 1, 2]);
    });

    it("first activation only: nothing while logged out, loaded once", () => {
      expect(
        catalogCalls((user$) =>
          user$.pipe(filter(Boolean), distinctUntilChanged(), startWith(false)),
        ),
      ).toEqual([0, 1, 1, 1]);
    });

    it("without distinctUntilChanged the second login loads it again", () => {
      expect(
        catalogCalls((user$) => user$.pipe(filter(Boolean), startWith(false))),
      ).toEqual([0, 1, 1, 2]);
    });
  });

  it("a combination reports an error only once its slow sources settle", async () => {
    const failing = statefulObservable({
      loader: () => throwError(() => "failed"),
    });
    const slow = statefulObservable({
      loader: () => timer(20).pipe(map(() => "slow")),
    });
    const combined = combineStatefulObservables(
      [failing, slow],
      ([a, b]) => a + b,
    );
    const errors: unknown[] = [];
    const sub = combined.raw$.subscribe((event) => {
      if (isError(event)) errors.push(event.error);
    });

    await tick();
    expect(errors).toEqual([]);

    await firstValueFrom(timer(30));
    expect(errors).toEqual([["failed", false]]);
    sub.unsubscribe();
  });

  describe("handed to plain RxJS", () => {
    it("combineLatest over from(stream) stops at the first error", async () => {
      const input$ = new BehaviorSubject(1);
      const stream = statefulObservable({
        input: input$,
        loader: (id) =>
          id === 2 ? throwError(() => "failed") : of(id).pipe(delay(0)),
      });
      const values: number[] = [];
      const errors: unknown[] = [];
      const sub = combineLatest([from(stream)]).subscribe({
        next: ([value]) => values.push(value),
        error: (error) => errors.push(error),
      });
      await tick();
      input$.next(2);
      await tick();
      input$.next(3);
      await tick();

      expect(values).toEqual([1]);
      expect(errors).toEqual(["failed"]);
      sub.unsubscribe();
    });

    it("firstValueFrom rejects on an error event", async () => {
      const stream = statefulObservable({
        loader: () => throwError(() => "failed"),
      });
      await expect(firstValueFrom(from(stream))).rejects.toBe("failed");
    });
  });
});
