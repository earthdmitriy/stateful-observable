import { BehaviorSubject, lastValueFrom, of, Subject, toArray } from "rxjs";
import { statefulObservable, statefulObservableFactory } from "../src";
import { separateSessions } from "../src/operators";

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("a repeated `active: true` starts another session", () => {
  describe("separateSessions", () => {
    it("turns a `true` after a `true` into `false`, then `true`", () => {
      const source = new Subject<boolean>();
      const out: boolean[] = [];
      separateSessions(source).subscribe((a) => out.push(a));

      [true, true, false, true, false, false].forEach((a) => source.next(a));

      expect(out).toEqual([true, false, true, false, true, false, false]);
    });

    it("does not treat the value replayed to a new subscriber as a repeat", () => {
      const active = new BehaviorSubject(true);
      const out: boolean[] = [];
      separateSessions(active).subscribe((a) => out.push(a));
      separateSessions(active).subscribe((a) => out.push(a));

      expect(out).toEqual([true, true]);
    });

    it("changes nothing when applied twice", async () => {
      const values = [true, true, false, true, true];
      const once = separateSessions(of(...values)).pipe(toArray());
      const twice = separateSessions(separateSessions(of(...values))).pipe(
        toArray(),
      );
      const [a, b] = await Promise.all([once, twice].map(lastValueFrom));

      expect(b).toEqual(a);
    });
  });

  describe("statefulObservable with `cacheKey`", () => {
    const setup = () => {
      const active = new BehaviorSubject(true);
      const user = { name: "alice" };
      const calls: string[] = [];
      const store = statefulObservable({
        input: new BehaviorSubject(1),
        loader: (id: number) => {
          calls.push(`${user.name}:${id}`);
          return of(`${user.name}:${id}`);
        },
        cacheKey: (id: number) => [id],
        active,
      });
      return { active, user, calls, store };
    };

    it("drops the previous user's cached result and loads again", async () => {
      const { active, user, calls, store } = setup();
      const values: string[] = [];
      const sub = store.subscribe((v) => values.push(v));
      await tick();

      user.name = "bob";
      active.next(true);
      await tick();

      expect(values).toEqual(["alice:1", "bob:1"]);
      expect(calls).toEqual(["alice:1", "bob:1"]);
      sub.unsubscribe();
    });

    it("goes inactive in between, as at a logout", async () => {
      const { active, store } = setup();
      const states: boolean[] = [];
      const sub = store.subscribe({ active: (a) => states.push(a) });
      await tick();
      states.length = 0;

      active.next(true);
      await tick();

      expect(states[0]).toBe(false);
      expect(states.at(-1)).toBe(true);
      sub.unsubscribe();
    });

    it("drops it while nobody is subscribed too", async () => {
      const { active, user, calls, store } = setup();
      store.subscribe(() => {}).unsubscribe();
      await tick();

      user.name = "bob";
      active.next(true);
      await tick();
      const values: string[] = [];
      const sub = store.subscribe((v) => values.push(v));
      await tick();

      expect(values).toEqual(["bob:1"]);
      expect(calls).toEqual(["alice:1", "bob:1"]);
      sub.unsubscribe();
    });

    it("keeps the cache when a subscriber leaves and comes back in one session", async () => {
      const { calls, store } = setup();
      store.subscribe(() => {}).unsubscribe();
      await tick();

      const sub = store.subscribe(() => {});
      await tick();

      expect(calls).toEqual(["alice:1"]);
      sub.unsubscribe();
    });
  });

  describe("statefulObservableFactory", () => {
    const setup = () => {
      const active = new BehaviorSubject(true);
      const user = { name: "alice" };
      const calls: string[] = [];
      const byId = statefulObservableFactory({
        loader: (id: number) => {
          calls.push(`${user.name}:${id}`);
          return of(`${user.name}:${id}`);
        },
        active,
      });
      return { active, user, calls, byId };
    };

    it("reloads a shown entry for the new user", async () => {
      const { active, user, calls, byId } = setup();
      const values: string[] = [];
      const sub = byId.get(1).subscribe((v) => values.push(v));
      await tick();

      user.name = "bob";
      active.next(true);
      await tick();

      expect(values).toEqual(["alice:1", "bob:1"]);
      expect(calls).toEqual(["alice:1", "bob:1"]);
      sub.unsubscribe();
    });

    it("drops a kept value of an entry nobody shows", async () => {
      const { active, user, calls, byId } = setup();
      byId.get(1).subscribe(() => {}).unsubscribe();
      await tick();

      user.name = "bob";
      active.next(true);
      await tick();
      const values: string[] = [];
      const sub = byId.get(1).subscribe((v) => values.push(v));
      await tick();

      expect(values).toEqual(["bob:1"]);
      expect(calls).toEqual(["alice:1", "bob:1"]);
      sub.unsubscribe();
    });
  });
});
