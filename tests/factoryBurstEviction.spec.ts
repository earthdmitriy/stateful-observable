import { of } from "rxjs";
import { statefulObservableFactory } from "../src/factory";

// Entries become evictable later than they are set: a new entry is fresh for
// one tick, and an entry in use has consumers. The factory trims its cache
// again then, so it is back within `cacheSize` without waiting for the next
// new key. An evicted key gets a new stream from `get`.

const tick = () => new Promise((r) => setTimeout(r, 0));
const cacheSize = 10;
const count = 100;

const makeFactory = () =>
  statefulObservableFactory({ loader: (id: number) => of(id), cacheSize });

const keys = Array.from({ length: count }, (_, i) => i);

describe("factory eviction after a burst of new keys", () => {
  it("evicts entries over cacheSize a tick after a burst in one tick", async () => {
    const factory = makeFactory();
    const streams = keys.map((id) => {
      const stream = factory.get(id);
      stream.value$.subscribe().unsubscribe();
      return stream;
    });

    await tick();

    // the oldest keys were evicted, the newest `cacheSize` kept
    expect(factory.get(0)).not.toBe(streams[0]);
    expect(factory.get(count - 1)).toBe(streams[count - 1]);
    const kept = keys.filter((id) => factory.get(id) === streams[id]);
    expect(kept.length).toBeLessThanOrEqual(cacheSize + 1);
  });

  it("keeps entries in use, and evicts them a tick after their consumers leave", async () => {
    const factory = makeFactory();
    const streams = keys.map((id) => factory.get(id));
    const subs = streams.map((stream) => stream.value$.subscribe());

    await tick();
    // all in use: none may go, although the cache is over its size
    expect(keys.every((id) => factory.get(id) === streams[id])).toBe(true);

    subs.forEach((sub) => sub.unsubscribe());
    await tick();

    expect(factory.get(0)).not.toBe(streams[0]);
    expect(factory.get(count - 1)).toBe(streams[count - 1]);
  });

  it("keeps an entry whose consumer subscribes again in the same tick", async () => {
    const factory = statefulObservableFactory({
      loader: (id: number) => of(id),
      cacheSize: 1,
    });
    const first = factory.get(1);
    const second = factory.get(2);
    const firstSub = first.value$.subscribe();
    const secondSub = second.value$.subscribe();
    await tick(); // both in use, the cache holds two entries over a size of one

    firstSub.unsubscribe();
    const again = first.value$.subscribe(); // back before the trim runs
    await tick();

    expect(factory.get(1)).toBe(first);
    again.unsubscribe();
    secondSub.unsubscribe();
  });
});
