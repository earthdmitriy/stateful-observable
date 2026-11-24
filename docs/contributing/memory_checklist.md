# Memory checklist for library development

How to avoid leaks and memory regressions when changing the library. Each rule names the places in the code it applies to and the test that guards them. For what a node costs and what applications should do, see [memory.md](../memory.md).

## Rules

### Hold the node weakly from a source that outlives it

A subscription to a source that can outlive the node (`active$`, an app-level input, `complete$` of a factory) either ends when the node is released, or holds the node only weakly. Ask: what is still subscribed after the last consumer leaves, and to what?

- **Where it applies:**
  - a root with `active` and `cacheKey` watches `active$` while nobody is subscribed, to drop its result cache at logout;
  - a factory with `active` watches `active$` while some entry keeps a value, to forget kept values at logout.
- **How:** `onFirstInactiveWeak(active$, target, run)` in `src/operators.ts`. It holds `target` through a `WeakRef`, runs only if the target is still alive, and a `FinalizationRegistry` unsubscribes the watch once the target is collected.
- **What goes wrong otherwise:** a root or factory created in a component and dropped stays reachable through `active$`, with its cached data, until the next logout. Measured: ~5.4 KB and one listener per dropped root, ~13.9 KB per factory, ~24.6 KB per batch factory, growing with every component that comes and goes.
- **Guard:** `tests/logoutWatchLeaks.spec.ts` (with `--expose-gc`).

### Do not close over the node's scope in a callback stored on a long-lived source

In V8 a closure keeps the whole scope context it was created in (every variable any inner closure of that function uses), not only the variables it reads. An inline arrow function passed to a long-lived source can keep the whole node alive.

- **How:** pass a module-level function and a small owner object instead (`{ reset }` for a root, `{ forgetAll }` for a factory), as `onFirstInactiveWeak` is called.
- **Guard:** `tests/logoutWatchLeaks.spec.ts`.

### Run eviction when entries become evictable, not only when new ones are added

Caches are bounded. Entries in use are never evicted, so think about what happens when they stop being in use.

- **Where it applies:** the factory's entry cache. An entry is evictable once it is no longer fresh (one tick after `get`, so a render pass cannot evict what it is about to subscribe to) and has no consumers.
- **How:** the cache's `trim()`, called in the microtask that ends an entry's fresh tick and a microtask after its last consumer leaves. The microtask lets a consumer that subscribes again in the same tick (a projection switching between overlapping keys) keep the entry.
- **What goes wrong otherwise:** after many new keys in one tick (a list of 500 rows rendered in one pass), or after many entries lose their consumers, the cache stays above `cacheSize` (~11 KB per extra entry) until another key is requested, on a screen that no longer uses the factory possibly for good.
- **Guard:** `tests/factoryBurstEviction.spec.ts`.

### Run every teardown on both paths

Every `finalize`, `unsubscribe` and teardown runs when a consumer leaves and when the stream completes (`take`, `takeUntil`, `reset(true)`).

- **Guard:** `tests/completingOperatorsInPipes.spec.ts`, `tests/pipeLifetime.spec.ts`.

### Drop state kept for the next subscriber with its holder

State kept "for the next subscriber" (kept values, the last event, the latest events of a combination) is dropped on `reload()`, on `active: false` and when its holder leaves its cache, and nothing that outlives the holder keeps it.

- **Guard:** `tests/factoryRetention.spec.ts`, `tests/keepSettled.spec.ts`.

### Hold nothing per node in module-level state

Registries and shared objects (the shared `noCache`) hold nothing per node strongly.

### Splice out what was pushed in

Lists of watchers or meta info that are pushed into on subscription are spliced out again on release (`errorWatcher`).

### End timers within one tick

Timers (`setTimeout`, `queueMicrotask`, `timer`) are cleared or end on their own, and do not keep a node alive longer than one tick.

### Measure memory changes on the real code

A change meant to save memory is measured before and after, on the real code, and kept only if the saving is worth its complexity. A proxy that imitates the code can be off by a factor of several: an estimate for lazy `value$` / `error$` / `pending$` said ~40%, and the real saving was ~6%.

### Add a leak test for a new long-lived subscription

Drop the item, force GC (tests run with `--expose-gc`), and check that the long-lived source has no listeners left. Break the fix on purpose and check that the test fails.

## How to measure

- **Cost per node:** create N items (10,000) into an array, force GC (`gc()` two or three times), and compare the heap before and after, divided by N.
- **What a node is made of:** take a heap snapshot (`v8.getHeapSnapshot()`) before and after creating N items, sum `self_size` per node type and name, and divide the difference by N. Closures show their function names, which point to the code that allocates them; anonymous closures and `system / Context` are scopes of inline arrow functions and operators.
- **Leaks:** create "component" items over app-lifetime sources, subscribe, unsubscribe, drop every reference, force GC a few times with a tick between (`await` a timer, so `WeakRef` targets and finalizers can be released), then check:
  - whether the dropped items were collected (`new WeakRef(item)`, then `deref()`);
  - how many listeners are left on the app sources (`subject.observers.length` or `subject.observed`);
  - how much heap is still retained per item.

Pitfalls:

- **Measure the heap of the right isolate.** Vitest runs specs in worker threads by default, and there `process.memoryUsage().heapUsed` did not see the worker's allocations (a root measured ~20 B instead of ~6.1 KB). Run with `--pool=forks` and read `v8.getHeapStatistics().used_heap_size`, or run a plain `node --expose-gc` script.
- **Do not trust the first scenario of a run** without a cross-check: it came out near zero even in a forked process, while the same item measured later in the run gave the expected size.
- **Run each probe in its own process.** In one process, garbage of one probe was collected during the next one and showed as a negative number there. Run each scenario several times; the numbers are stable to a few bytes.
- **An object can be collected while its internals are not.** A `WeakRef` on the node said "collected" while its cache stayed reachable through a subscription. Look at retained heap and listener counts too.
- **Keep the app-lifetime sources reachable** (a module-level array), as root services are; otherwise the whole app graph is garbage too and a real leak looks clean.
- **Know the noise floor:** ~0.5–1 KB per item in a fresh process (compiled code, the `WeakRef` array).
- **Wait for microtask releases:** some releases happen a microtask or a tick later (`keepSettled`, the fresh flag, the consumer trim).
