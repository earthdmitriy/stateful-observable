# Memory: costs and what to watch in applications

What `statefulObservable` 0.8.1 costs in memory, what was optimized, what is retained on purpose, what was checked to be collected, and a checklist for applications. Rules for changing the library without leaks, and how to measure, are in [memory_checklist.md](./contributing/memory_checklist.md).

All numbers come from Node 24 (V8), measured after forced garbage collection. They are orders of magnitude for comparison, not guarantees for a browser.

## What a node costs

Measured with 10,000 items, heap after GC divided by the count:

| Item | Bytes | Time to create |
| --- | --- | --- |
| Root node, not subscribed | ~6,100 | ~10 µs |
| Root + one `pipeValue` child | ~8,600 | ~13 µs |
| Factory entry (`factory.get(id)`) | ~8,100 | ~12 µs |
| Root, subscribed through `value$` | ~12,700 | ~21 µs |
| Root with `active`, not subscribed / subscribed | ~7,700 / ~16,700 | ~11 / ~31 µs |
| Combination of two roots, subscribed through `value$` | ~32,600 | ~50 µs |

Where a root's memory goes (heap snapshot diff by object type):

- **RxJS operator chains, about half.** Every `pipe`, `filter(fn)`, `map(fn)`, `tap`, `combineLatest`, `switchMap`, `defer` and `shareReplay` allocates closures and scope contexts (~33 closures and ~32 contexts per root) plus `Observable` objects (13 per root). This is what the library is made of; shrinking it would mean fusing operators by hand.
- **Node methods, ~0.6 KB.** `pipe`, `pipeValue`, `pipeError`, `with`, `reload`, `subscribe` and the like are closures per node.
- **`shareReplay` internals, ~0.25 KB.**
- **The result cache, ~1.1 KB, before 0.8.1 even without `cacheKey`** (a `Map` and seven closures). See below.

For a page with dozens to a few hundred nodes this is small. It matters for large lists of per-id streams (factory entries, one per row).

## Optimizations

Done in 0.8.1:

- **A factory entry is one node.** It used to be a full `statefulObservable` wrapped in a second node, so the inner node's methods and its `value$` / `error$` / `pending$` chains were built and never used. The root's parts are now built by an internal `statefulRoot` and turned into one node. Result: 12.4 KB → 8.1 KB per entry (−35%), and a third less time to create.
- **No result cache without `cacheKey`.** Such roots share one `noCache` that stores nothing. `cache$` stays, because a new cache on it is what makes `reload()` run the loader again. Result: −0.7 KB per root.

Tried and rejected:

- **A class instead of the factory function.** Prototype methods would save at most the ~0.6 KB of method closures (~10%), with no measurable speed gain: V8 gives objects from one literal the same hidden class, and calling a closure costs the same as calling a method. It would also break the project's no-classes rule.
- **Lazy `value$` / `error$` / `pending$` (memoized getters).** An estimate said ~40%; the real saving was ~6%, because a `cachedRaw$.pipe(filter(...))` is small (an `Observable` and one operator). The estimate's mistake: the proxy built each chain on its own `Subject`, which the real chains do not have. Getters on the public object were not worth 6%. Kept from the experiment: a test that `value$`, `error$` and `pending$` are the same object on every read, which Angular's async pipe relies on.

Lesson: measure the real thing before and after a change. A proxy that imitates the code can be off by a factor of several.

## Retained on purpose

These keep memory by design. They are leaks only when used in the wrong place.

- **`refCount: false`** keeps a node connected to its input and its `active` after the last subscriber leaves, and logout makes it inactive but does not unsubscribe it. It is for app-lifetime data in root tokens and services. In a component, a dropped root with `refCount: false` stays reachable for good (~15 KB measured), and a factory with `refCount: false` keeps its entries connected until `reset(true)`, eviction, or `reset(false)` once they have no consumers.
- **`.pipe(shareReplay(1))`** keeps a node connected for good, as `shareReplay` does in plain RxJS. On a node created in a component over an app-level source it keeps that node reachable (~16.6 KB measured). In components, end it with `takeUntilDestroyed()` or use `share` with a reset delay.
- **Factory entries up to `cacheSize`**, with the value of their last completed load. Entries with consumers are never evicted, so while more keys than `cacheSize` are in use, the factory holds more.
- **The result cache of a root with `cacheKey`**, up to `cacheSize` results, for as long as the root exists.
- **The last shown entry of a projection** stays referenced until the projection shows another one or is itself collected.

## Checked and clean

Dropped after use, with app-lifetime sources kept alive, these were collected and left no listeners on the app sources: roots with or without `active`, `pipeValue` children, `combineStatefulObservables` (also with an app-level source), `statefulConnection` connected to an app-level source, `project` / `projectMany` over an app factory, batch factory timers and requests that leave before or after the batch, and `keepSettled` (it releases its loader a microtask after the last subscriber).

## Checklist for applications

- **`active` goes on the roots and factories that hold user data,** usually in root tokens or services. Pipes and combinations inherit it.
- **`refCount: false` only for app-lifetime data,** in root tokens and services. Not in components.
- **A factory created in a component** needs nothing on destroy with the default `refCount: true`: its entries disconnect when their consumers leave, and the factory is collected with its kept values once the component is gone (checked, also with `active`). With `refCount: false` its entries stay connected, so reset it on destroy (`reset(true)`).
- **No `.pipe(shareReplay(1))` on a node that lives in a component;** use `takeUntilDestroyed()` in the pipe, or `share` with a reset delay.
- **Choose `cacheSize` for what can be in use at once:** entries in use are never evicted, so a list of 500 visible rows holds 500 entries while it is shown.
- **Data copied out of the graph** (into a signal, a form, storage) is not cleared by `active`; clear it yourself at logout.
