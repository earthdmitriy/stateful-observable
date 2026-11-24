import { BehaviorSubject, of } from "rxjs";
import { statefulObservableFactory } from "../src/factory";
import { onFirstInactiveWeak } from "../src/operators";
import { statefulObservable } from "../src/statefulObservable";

// A stream or factory with `active` watches `active` while nothing is
// subscribed, to drop cached data at logout. The watch holds them weakly: once
// they are dropped and collected, the watch ends, so an app-lifetime `active$`
// does not keep them alive until the next logout.

const forceGc = (globalThis as { gc?: () => void }).gc;
const tick = () => new Promise((r) => setTimeout(r, 5));

// collects and lets finalization callbacks run, until `done` or a limit
const collectUntil = async (done: () => boolean) => {
  for (let i = 0; i < 20 && !done(); i++) {
    forceGc?.();
    await tick();
  }
};

describe("onFirstInactiveWeak", () => {
  it("runs on the first false while the target is alive, then ends", () => {
    const active$ = new BehaviorSubject(true);
    const target = { runs: 0 };
    const watch = onFirstInactiveWeak(active$, target, (t) => t.runs++);

    expect(active$.observed).toBe(true);
    active$.next(false);
    active$.next(true);
    active$.next(false);

    expect(target.runs).toBe(1);
    expect(watch.closed).toBe(true);
    expect(active$.observed).toBe(false);
  });

  it("runs at once when active$ is already false", () => {
    const active$ = new BehaviorSubject(false);
    const target = { runs: 0 };
    const watch = onFirstInactiveWeak(active$, target, (t) => t.runs++);

    expect(target.runs).toBe(1);
    expect(watch.closed).toBe(true);
  });
});

describe.runIf(forceGc)("logout watches of dropped streams", () => {
  it("a root with active and cacheKey: the watch ends once the root is collected", async () => {
    const active$ = new BehaviorSubject(true);
    (() => {
      const node = statefulObservable({
        input: new BehaviorSubject(1),
        loader: (x: number) => of(x),
        cacheKey: (x: number) => [x],
        active: active$,
      });
      node.value$.subscribe().unsubscribe();
    })();
    expect(active$.observed).toBe(true); // the idle watch

    await collectUntil(() => !active$.observed);

    expect(active$.observed).toBe(false);
  });

  it("a factory with active: the watch ends once the factory is collected", async () => {
    const active$ = new BehaviorSubject(true);
    (() => {
      const factory = statefulObservableFactory({
        loader: (x: number) => of(x),
        active: active$,
      });
      factory.get(1).value$.subscribe().unsubscribe();
    })();
    await tick(); // the entry releases its loader a microtask later
    expect(active$.observed).toBe(true); // the factory's logout watch

    await collectUntil(() => !active$.observed);

    expect(active$.observed).toBe(false);
  });

  it("a root that is still referenced keeps its watch and clears its cache at logout", async () => {
    const active$ = new BehaviorSubject(true);
    const user = { name: "alice" };
    const node = statefulObservable({
      input: new BehaviorSubject(1),
      loader: (x: number) => of(`${user.name}:${x}`),
      cacheKey: (x: number) => [x],
      active: active$,
    });
    node.value$.subscribe().unsubscribe();

    await collectUntil(() => false); // a few collections; the root is alive
    expect(active$.observed).toBe(true);

    active$.next(false);
    user.name = "bob";
    active$.next(true);
    const values: string[] = [];
    const sub = node.value$.subscribe((v) => values.push(v));
    await tick();

    expect(values).toEqual(["bob:1"]);
    sub.unsubscribe();
  });
});
