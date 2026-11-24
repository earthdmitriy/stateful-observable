# Stale mix in combinations

Research notes, November 2026. The question: where a combination can emit a value that pairs the new value of one source with the old value of another, why, and how it could be prevented. Decided in the ADR entry "Stale mixes from synchronous sources": no mechanism in the core, `projectMany` fixed locally.

Evidence: "test" means a test in the repository; "probe" means a throwaway spec run against the code at the time and then deleted, so its output cannot be reproduced from the repository.

## Where it happens

A stale mix needs a live combination that receives synchronous updates from several sources one after another (the push path). All cases found have that shape:

| Case | What pushes the updates | Emitted | Evidence |
| --- | --- | --- | --- |
| Two projections of one input (`a.project(id$)`, `b.project(id$)`), both entries cached, input switches | one input value, delivered to each projection in turn | `p1\|s2`, then `p1\|s1` | test (`tests/borderCases.spec.ts`) |
| Two roots with `cacheKey` on one input, switch back to a cached key | the same | `p1\|s2`, then `p1\|s1` | probe |
| `projectMany(ids$)` combined with `project(ids$)` of another factory, both cached | the same | `v1,v2\|t34`, then `v1,v2\|t12` | probe |
| One root feeding two synchronous `pipeValue` branches, combined | the same | `1100, 2100, 2200` | test (`tests/vanillaParity.spec.ts`) |
| `reload()` of a combination of synchronous sources | the combination's own reload loop | `3002`, then `3004` | test (`tests/vanillaParity.spec.ts`), probe |
| `projectMany` with duplicate keys (`[1, 1]`), the entry pushes a new value without loading (a streaming loader) | one entry, delivered to each slot in turn | `[b1, a1]`, then `[b1, b1]` | probe |

The cached-projection case is the one that matters in practice: since 0.8.0 a factory entry keeps its last value and serves it synchronously, so switching back to an item already seen is a synchronous push.

## Where it does not happen

- **Asynchronous sources.** Every source is pending before any answers, and a pending source holds the combination (test: `tests/vanillaParity.spec.ts`, "differs by design"). `reload()` of `projectMany` with an asynchronous loader: loading, then one correct value (probe).
- **The pull path: a fresh combination.** A new combination subscribes to all its sources and `combineLatest` emits only once every source has a value, so it has nothing old to pair with. `projectMany` builds a fresh combination for each list, so switching between cached lists `[1,2]`, `[3,4]`, `[2,3]` emitted one correct value per list (probe), and `combine` always receives the items of the keys that were loaded.

Side observation (probe): `reload()` of `projectMany` with an asynchronous loader emitted loading three times in a row on `raw$`, one per entry plus the combination; harmless for `pending$`.

## Loading for synchronous results does not help

0.7.0 stopped emitting loading before a synchronous result ("Loading only for asynchronous work"); the effect on cache hits was not assessed then. Probe of three variants of `loadingUnlessSync` (`L` = loading):

| Scenario | Current (0.7.0+) | Loading before sync results (pre-0.7.0) | Loading, result deferred to a microtask |
| --- | --- | --- | --- |
| Two cached projections, switch back | `p1\|s2`, `p1\|s1` (mix) | `p1\|s2`, `p1\|s1` (mix) | `L`, …, `p1\|s1` |
| One cached projection, switch | `p2` | `p2` | `L`, `p2` |
| `reload()` of two synchronous roots | `3002`, `3004` (mix) | `L`, `3002`, `L`, `3004` (mix) | `L`, …, `3004` |

- A synchronous loading is followed by the value in the same call, before the second source has seen its input, so the mix stays and blinks are added. A projection switches to an entry rather than running a loader, so it did not emit loading at all in that variant.
- Deferring the result removes the mix, at the cost of every cache hit answering a microtask later.

The same applies to a `cacheHit` sentinel sent just before its own source's value: it comes too late, because the other source has not been told yet. What prevents the mix is the order: every source is invalidated before any of them delivers a value.

## How Angular signals avoid it

- **Synchronous derivation (`computed`).** A write pushes only invalidation: setting a signal marks its dependents dirty, and no value is computed. Values are pulled when read (template, effect), after the whole graph is marked. So `combined = computed(() => combine(derived1(), derived2()))` over one input never sees `derived1` and `derived2` of different inputs, on the first value and on every later one: each update is invalidate-then-pull.
- **Resources** are not a useful comparison: they empty `value()` during loading after a params change, and `combineStatefulObservables` already handles asynchronous sources without a mix.

Sources: [Angular guide: resource](https://v21.angular.dev/guide/signals/resource), [Angular API: Resource](https://angular.dev/api/core/Resource). The `computed` mechanics are from general knowledge of Angular's implementation, not from a source read for these notes.

The two passes are not tied to a microtask or to any timing. Marking is synchronous, inside `set()`. The pull happens whenever something reads: in the same call (`this.id.set(2); this.combined()`), at the next change detection (with zoneless scheduling a later macrotask or animation frame), or never. The graph stays dirty in between for as long as that takes, and several writes before one read are recomputed once. Consistency comes from laziness, not scheduling: nothing is computed until a read, and a read recomputes from the current sources, so no intermediate value exists to be observed. Effects follow the same model: they are told they are dirty and run when scheduled.

RxJS pushes values: a Subject runs its first subscriber to completion (projection A switches, emits, the combination computes) before the second hears anything. A push library has no read step, so it can only approximate signals: order the push (invalidate every dependent before any value is delivered, as the prototypes below try), or add a scheduling boundary such as a microtask, which still mixes for a source that answers after the boundary.

## When the mix matters

The stale mix and the correct value after it are emitted in the same synchronous call. A consumer that stores the latest value and reads it later does not see the mix: the async pipe and `toSignal` overwrite their stored value, and change detection reads only the latest one. Effects read later too. Even code that writes to the DOM in `subscribe` changes it twice within one task, and the browser paints after the task. So the rendered DOM never shows the mix; for rendering its cost is the wasted work, the combine function and everything after it running twice, which matters when that computation is heavy.

It matters where the stale value is acted on during the push:

1. **Downstream requests.** A root whose input is a combination (`statefulObservable({ input: page.value$, loader })`) sends a request for the stale pair. `switchMap` cancels it when the correct value arrives, but the request has gone out; `concatMap` and `mergeMap` do not cancel it; with `cacheKey` a result may be cached under a key that never existed.
2. **Stateful operators downstream.** `scan`, `pairwise`, a history or an undo stack keep the stale value: the final state is wrong, not only one emission.
3. **A combine function that assumes consistent sources.** `toVm(profile, stats)` reading `stats.byCustomer[profile.id]` can throw on the stale pair: an error event, an unhandled-error log, an error toast, followed at once by the correct value.
4. **Side effects at the edge.** `subscribe` callbacks and `tap` that navigate, track analytics, show a toast or write to storage see the stale value.

Not checked by running code; it follows from how the async pipe, `toSignal` and the browser's paint work. It supports the decision to keep the mix in the core (rendering, the main use, is not affected), and it is why the documented workaround (tag values with their key) is still worth applying where a combination feeds one of the four.

## Options

| # | Option | What becomes async | Tear | Reload mix | Cost |
| --- | --- | --- | --- | --- | --- |
| 1 | `debounceTime(0)` on the combination | the combination's output, a macrotask | fixed | fixed | a macrotask per combined layer; a frame can render in between; opt-in per combination |
| 2 | Defer synchronous results (all, or cache hits only) by a microtask | sources' values | fixed (probe) | fixed (probe) | cached values no longer synchronous; `pending$` flips `true`, `false` per hit |
| 3 | `cacheHit` sentinel, value a microtask later | sources' values | fixed | fixed | timing of 2; `pending$` can stay `false`; a new public sentinel (open points as in the `active` / `firstPending` proposal) |
| 4 | Combination emits at the end of the current microtask | the combination's output, a microtask | fixed | fixed | sources stay synchronous; one microtask per layer, before render; combinations stop answering synchronously |
| 5 | Hold the combination's output during its own `reload()` loop, emit once | nothing | not fixed | fixed | small; covers reload only |
| 6 | Version stamps: sources of one input carry how many of its emissions they have seen; the combination holds while they disagree | nothing | fixed | not fixed | metadata through the graph; a source that filters its input could hold the combination forever |
| 7 | Trigger above the combination: the shared input creates a fresh combination per value (`projectAll(id$, { profile, stats }, combine)`, or a generic switch over stateful sources) | nothing | fixed for grouped sources | not fixed | new opt-in API; the core exists as `projection()` (`open(value)` per value, `switchOverlapping` keeps shared entries); `projectMany` is this for one factory |
| 8 | Two-phase broadcast: an opt-in wrapper (`twoPhase(id$)`) multicasts a dirty marker to all subscribers, then the value; sources pass the marker as an internal sentinel and the combination holds on it | nothing | fixed for sources of the wrapped input | not fixed | the signals model on the push path; the marker stays internal (not on `pending$`); the user has to wrap the input |
| 9 | Document, tag values with their key (current, the ADR decision) | nothing | filtered by the consumer | not fixed | no code; a key check per consumer |

Duplicate keys in `projectMany` need their own fix in every synchronous option: subscribe once per distinct key and copy the value into each position.

### What deferring would break

Not measured. Expected from how Angular schedules work: a microtask settles before rendering (zone.js runs change detection when the microtask queue is empty; zoneless schedules it later), so no visible frame. What depends on synchronous answers:
- tests with synchronous mocks that assert right after `subscribe` or `fixture.detectChanges()` (the library recommends synchronous mocks in `compare.md`), including this repository's suite;
- `toSignal(stream, { requireSync: true })`, which throws without a synchronous value;
- imperative synchronous reads (`subscribe(...).unsubscribe()` to take the current value);
- marble tests, depending on whether `TestScheduler.run` virtualizes the scheduler used.

So deferring is a breaking change to announce, mostly felt in tests.

## Cases and priorities

| # | Case | Priority | Fix |
| --- | --- | --- | --- |
| 1 | Several synchronous branches derived from one source, then combined (`client.pipeValue(map(a))` with `client.pipeValue(map(b))`; also a projection with its own branch, or a streaming source) | wanted | see "Prototypes" |
| 2 | Cache hits of several sources that follow one input (`a.project(id$)` with `b.project(id$)`; `projectMany` with `project` of the same input; roots with `cacheKey` on one input) | wanted, the common case since 0.8.0 | see "Prototypes" |
| 3 | `reload()` of a combination whose sources answer synchronously | low: the library is built for async data, and real requests are all pending before any answers | none; documented |
| 4 | Duplicate keys in `projectMany` with a streaming entry | wanted | local: `projectMany` subscribes once per distinct key and maps the values (and errors, and `reload({ path })`) to positions. Done, with tests (`tests/projectMany.spec.ts`, "shows a new value of a repeated key at every position at once", "fails per position and reloads by position with a repeated key") |

Left alone: independent sources updated in one handler (`a$.next(x); b$.next(y)`), which is the contract of `combineLatest`, and one input passed as different objects (`toObservable(this.id)` called twice), which the library cannot recognize as one input.

## Prototypes

All measured on Node 24 with `--expose-gc`, 10,000 items, heap after GC divided by the count, against the code before any prototype. Combinations are of two roots, subscribed through `value$`.

1. **Auxiliary channel with `dirty` from a second subscription to the input.** Fixed cases 1 and 2, plus case 3 (a hold during the combination's own reload) and the inactive case (sources subscribed only once all are active). Rejected: a cold input runs once more per combination level (`http.get(...)` as an input means duplicate requests), and a source subscribed elsewhere before the combination still tore (it relies on subscription order). +16% memory per subscribed combination.
2. **Input trackers: start / done reported from the node's own input subscription, rounds per shared input.** Same fixes, cold inputs run once, and no dependence on subscription order. Rejected as too heavy: a listener `Set` per node, a round `Set` per input event, subscriptions to every `active$`; +12% memory and +39% creation time per subscribed combination.
3. **Version counters.** Dropped: every root pays for it (see the table), for a mix that lasts one synchronous call and has documented workarounds. Each root and projection counts its input events with a `tap` on its own input subscription; a combination finds, once at construction, the inputs followed by more than one of its sources, and only then checks on each emission that every such source has received the latest event and emitted since. Fixes cases 1 and 2 synchronously; case 3 and the inactive case are not part of it.

   | | Before | Version counters |
   | --- | --- | --- |
   | Factory entry | 9.7 KB, 11 µs | 10.2 KB (+5%), 13 µs |
   | Combination, sources on different inputs | 32.6 KB, 48 µs | 35.5 KB (+9%), 52 µs |
   | Combination, sources on one input | 32.5 KB, 42 µs | 41.7 KB (+28%), 53 µs |
   | Cold input runs, root with two combined branches | 1 | 1 |
   | Case 2 with a source subscribed elsewhere first | mix | no mix, synchronous |
   | Case 1 | `1100, 2100, 2200` | `1100, 2200`, synchronous |

   Suite: only the tests that recorded the mix of cases 1 and 2 fail (3 tests), as expected. Costs to look at: a factory entry has a constant input and pays for a counter it never needs; a combination on a shared input adds a custom `Observable`, a `tap` per grouped source and per-subscription arrays on top of `combineLatest`. Writing that combination by hand (one subscription per source instead of `combineLatest` plus `tap` plus `map`) would likely bring it closer to the plain path; not tried.

## Conclusion

On the path the library is built for, projecting backend data into the UI, a stale mix has no effect: with asynchronous data it does not happen, and a synchronous one is never rendered.

- **A mix is visible only when it lasts across a render, and that happens only with asynchronous data.** There a source answers in a later task, so a render can come between the two answers. `combineStatefulObservables` prevents it: a pending source holds the combination, so it emits loading instead of pairing a new value with an old one.
- **A synchronous mix lasts one call.** The correct value follows in the same call, so the rendered DOM never shows the mix (see "When the mix matters").
- **Outside that path, a synchronous mix still reaches consumers that act on values as they are pushed:** a request triggered from the combination, a stateful operator after it, a combine function that throws on an inconsistent pair, and side effects in `subscribe` or `tap`. Those are the places for the documented workaround (tag values with their key), and the only reason to revisit the decision.

## Direction

Decided: no mechanism in the core (see the intro). If it is revisited: the remaining problem is the push path (cases 1 and 2), and it can be solved synchronously, without deferring anything. Version counters are the lightest synchronous fix tried so far; a microtask only for combinations whose sources share an input (a variant of option 4, found by the same check at construction) is lighter still, at the cost of those combinations answering a microtask later.

Truly independent sources that happen to push in one synchronous call stay as documented `combineLatest` behaviour.

Open:
- the API of option 7 (named sources, a combine function, `key` per factory);
- whether option 8 is worth a second mechanism next to option 7;
- if a deferring option is ever chosen, measure render blinks and synchronous consumers first (a prototype against this suite and the `rx-evo` page tests).
