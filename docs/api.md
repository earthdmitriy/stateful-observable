# API reference and internals

The full reference for `@rx-evo/stateful-observable`. For what the library solves and a quick start, see the [readme](../readme.md).

## Functions

### `statefulObservable(options)`

Creates a new stateful observable wrapper.

#### Options

- `input`: (Optional) Source observable providing input values. Without it the loader runs once, when the stream is first subscribed
- `loader`: (Optional) Maps an input to the request: `(input) => ObservableInput<Response>`. Without it the input itself is the value
- `mapOperator`: (Optional) Operator that runs the loader for each input (defaults to `switchMap`; `concatMap` for writes)
- `cacheKey`: (Optional) Maps an input to an array of key parts; results are cached per key, errors are not. An empty array skips caching
- `cacheSize`: (Optional) Number of cached results, least recently used dropped first. Defaults to 42
- `name`: (Optional) Debug name used in error messages and `log`
- `log`: (Optional) Called for each event with a `ResponseDto` (and `{ input }` on the root)
- `meta`: (Optional) Arbitrary metadata attached to the observable instance, accessible via `.meta`
- `active`: (Optional) `Observable<boolean>`. While it is `false` the stream is inactive: work in flight is cancelled, the result cache is dropped, and every stream derived from it is inactive too. For user data at logout. A `true` while it is already `true` switches the session: it works as `false` followed by `true`
- `refCount`: (Optional) Defaults to `true`: the stream is released when its last subscriber leaves. `false` keeps it connected without subscribers, for app-lifetime data in root services and tokens

#### Returns

Returns a `StatefulObservable` object with the following properties:

- `raw$`: The raw observable containing all states (loading, error, success)
- `value$`: Observable that emits only successful values
- `error$`: Observable that emits the error, and `false` after a value (so an error view can be cleared); nothing while loading
- `pending$`: Observable that emits boolean loading states: `true` while a change was started and has no result yet
- `reload(options?)`: Function to trigger a manual reload; `{ onlyFailed, where, path }` narrow it to failed, matching or positioned sources (see below)
- `pipe(...)`: Method to apply operators to the raw observable
- `pipeValue(...)`: Method to transform successful values
- `pipeError(...)`: Method to transform error states
- `with(options)`: Returns a new `StatefulObservable` with updated name and/or meta

Loading is emitted only for work that does not finish synchronously. A synchronous result (an input-only node, a loader returning `of(...)`, a cache hit) comes without a loading event. A pipe whose operators do not finish synchronously (a request inside `pipeValue`, a `delay`) emits its own loading.

Operators inside `pipe`, `pipeValue` and `pipeError` behave as in plain RxJS, with a few guarantees on top:

- they run as one pipeline per node, so operators that keep state across values work (`scan`, `distinctUntilChanged`, `startWith`), the operator decides about concurrency (`switchMap` switches, `mergeMap` runs every value), and operators that hold context decide how long the node stays connected (`shareReplay(1)` keeps it);
- an error thrown inside becomes an error event, and the stream keeps processing later values. Operator state of that pipe restarts after the error; an error from an upstream node passes the operators by, so put a step that can fail (a request) in its own node before stateful operators like `scan`;
- a result that arrives after a newer loading or error event has passed is outdated and dropped;
- `inactive` cancels work in flight and resets operator state;
- an operator that completes the stream (`takeUntilDestroyed()`, `takeUntil`, `take`, `first`), in any of the three pipes, completes the node and everything derived from it and releases the source, so `stream.pipe(takeUntilDestroyed()).subscribe(...)` cleans up on destroy;
- a value dropped by an operator (`filter`, `distinctUntilChanged`) leaves the node pending: a change was started and has no result. To start nothing at all, apply such operators to the input instead.

A root does not complete when its input does: it is deactivated with `active` rather than ended, and stays ready for `reload()`. Leaves in disposable components and services end with the component, for example with `takeUntilDestroyed()`. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#roots-do-not-complete).

### `combineStatefulObservables()`

Combines multiple stateful observables into a single one.

```typescript
const combined = combineStatefulObservables(
  // tuple
  [datastream1, datastream2], // [StatefulObservable<T1,E1>,StatefulObservable<T2,E2>]
  // types are being inherited from sources
  // [T1, T2]
  ([value1, value2]) => ({ value1, value2 }),
);
```

It is aware of the error type:

```typescript
const combined = combineStatefulObservables(
  [datastream1, datastream2], // [StatefulObservable<T1,E1>,StatefulObservable<T2,E2>]
).pipeError(
  // type is inherited from source tuple
  // [E1 | false, E2 | false]
  map(([e1, e2]) => mapError(e1, e2)),
);
```

`reload()` on a combined node calls `reload()` on every source (through nested combined nodes and pipes). `reload(options?)` narrows that down:

```typescript
combined.reload(); // reload all sources
combined.reload({ onlyFailed: true }); // only the sources that are currently failed
combined.reload({ where: ({ meta }) => isProducts(meta) }); // only the matching part
combined.reload({ onlyFailed: true, where: ({ name }) => name === "catalog" }); // both
combined.reload({ path: [0, 1] }); // by position: source 0, then its source 1
```

With `onlyFailed` a failed source is reloaded, a source that is itself a combined node recurses into its own failed sources, and loading, inactive or healthy sources are not refetched (so with no failed source nothing is refetched). A plain `statefulObservable` root ignores `onlyFailed` and reloads. The node knows the sources' latest state only while it has subscribers; if there is no such information (never subscribed, or the last subscriber left so `refCount` reset the stream) it falls back to reloading all sources.

With `where`, every node on the way from the handle to the roots is checked against its own `name` and `meta` (including meta set with `.with()`). A match reloads that node's whole subtree; a root with no match on its way is not reloaded. The search covers only the graph behind the handle you call it on, so the caller needs no references to the sources. `meta` is `unknown` in the predicate, because sources carry different meta types; narrow it with a type guard.

The selector does not have to be a string literal: take it from the derived stream itself, so renaming it cannot break the retry.

```typescript
const productsTag = { area: "products" };

const catalog$ = allProducts$
  .pipeValue(map(toCatalog))
  .with({ name: "catalog", meta: productsTag });

const basket$ = combineStatefulObservables(
  [bucket$, catalog$],
  ([bucket, catalog]) => prepareBasket(bucket, catalog),
);

// retry only the catalog part of the basket
basket$.reload({ where: ({ name }) => name === catalog$.name });
// or by meta: compared by identity, so no type guard is needed
basket$.reload({ where: ({ meta }) => meta === catalog$.meta });
```

`path` addresses a source by position instead, which needs no names at all. Only combinations count as hops; pipes and `.with()` are passed through. The positions are the same as in the nested `error$` tuple, so a per-source error view already has the path of the failed source:

```typescript
// [[bucket, catalog], user]: error$ emits [[false, catalogError], false]
const page$ = combineStatefulObservables([basket$, user$], ([basket, user]) => ({ basket, user }));

page$.reload({ path: [0, 1] }); // catalog only
page$.reload({ path: [0], onlyFailed: true }); // failed sources of the basket
```

`path` is followed first, then `onlyFailed` and `where` apply inside the part it reaches. An index out of range, or a path deeper than the graph, reloads nothing. A hard-coded path depends on the order of sources, so prefer `where` with a name unless the path comes from `error$`. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#selective-reload-of-a-derived-graph).

### `statefulObservableFactory(options)` / `statefulObservableBatchFactory(options)`

A factory keeps one stateful observable per key, so every consumer of a key shares one request and one state:

```typescript
const customerById = statefulObservableFactory({
  loader: (id: number) => api.getCustomer(id),
  cacheSize: 100, // entries without consumers beyond this are evicted
  active: loggedIn$,
});

customerById.get(42); // one stream per key
customerById.project(selectedId$); // follows a changing key, backed by the same entries
customerById.projectMany(ids$); // a list of keys, combined as Response[]
customerById.reload(); // reload every entry
customerById.reset(false); // drop entries that have no consumers
```

An entry keeps the value of its last completed load, so a consumer that comes back is served without a request. `statefulObservableBatchFactory({ loader, idOf, batchTime?, maxBatchSize? })` has the same API for backends that load many ids in one call: ids requested within `batchTime` go to the loader together. Details in [Request optimization](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/recipes/03_request_optimization.md#factory-statefulobservablefactory).

### `statefulConnection(options?)`

Creates a relay `StatefulObservable` that can be wired to a source at runtime.

```typescript
const slot = statefulConnection<User, ApiError>({ name: "userView" });

slot.connect(statefulSource);
slot.connect(http.get<User>("/users/1")); // vanilla ObservableInput also works
slot.disconnect(); // emits inactive
```

Options:

- `name`: Optional debug name (default: `"connection"`)
- `refCount`: Optional refCount for the internal relay (default: `true`)
- `meta`: Optional metadata attached to the connection, accessible via `.meta`

Returns `StatefulConnection<T, E>` — a `StatefulObservable` plus:

- `connect(source)` — `StatefulObservable<T, E>` or `ObservableInput<T>`
  - stateful source: forwards `raw$` events (loading, error, value, inactive)
  - vanilla source: emits loading before each value; an error becomes an error event and ends that source
- `disconnect()` — unsubscribes and emits inactive

Before the first `connect` and after `disconnect`, the connection is inactive (same semantics as `active: false`). `connect` and `disconnect` exist only on the root instance; piped derivatives receive relayed events from the root.

`reload()` is a no-op on connections.

### `serializeResponse()` / `deserializeResponse()`

`ResponseWithStatus` uses `Symbol.for` sentinels, so it is stable across bundled copies of the package but is not JSON-safe.

`ResponseDto` is the serializable ResponseContainer:

```typescript
type ResponseDto<T, E = unknown> =
  | { value: T }
  | { pending: true }
  | { inactive: true }
  | { error: E };
```

Success is always `{ value }`, so user data such as `{ pending: true }` cannot collide with a loading sentinel.

```typescript
import {
  serializeResponse,
  deserializeResponse,
} from "@rx-evo/stateful-observable";

const dto = serializeResponse(rawEvent);
const json = JSON.stringify(dto);
const restored = deserializeResponse(JSON.parse(json));
```

The optional `log` callback receives this same `ResponseDto` shape (plus `{ input }` on the root node), including pending and inactive events.

## Error Handling

An error is an event, not the end of the stream. Narrow and report it once, at the source, with `pipeError`; the narrowed type is kept through later pipes and combinations:

```typescript
type UserError = "not-found" | "unavailable";

const user$ = statefulObservable({
  input: userId$,
  loader: (id: number) => api.getUser(id),
  name: "user",
}).pipeError(
  map((error): UserError => (isNotFound(error) ? "not-found" : "unavailable")),
  tap((error) => reportError("user", error)), // e.g. Sentry; runs once per error event
);

user$.error$.subscribe((error) => error && showError(error)); // UserError | false
```

If nothing subscribes to `error$`, a failure is logged with `console.error`, with the node's name, so an unread error is not silent by default. Supplying a `log` callback replaces that default.

In an Angular template, `stream | async` works too and gives the same values as `stream.value$ | async`, but it subscribes to the stream itself, so each failed load is also reported to Angular's `ErrorHandler`. Bind `value$` when errors are handled in the UI or at the source with `pipeError`. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#error-events-in-subscribe-and-interop).

## Metadata

Attach arbitrary metadata to a stateful observable for debugging, logging, or framework integration:

```typescript
const stream = statefulObservable({
  input: source$,
  meta: { feature: "user-profile", role: "admin" },
});

console.log(stream.meta); // { feature: "user-profile", role: "admin" }
```

Metadata is preserved through `pipeValue`, `pipeError`, and `pipe` chains:

```typescript
const derived = stream.pipeValue(map(transform));
derived.meta; // same reference as stream.meta
```

### `.with(options)`

Returns a new `StatefulObservable` with updated name and/or meta. The original instance is not modified.

```typescript
// rename only
const renamed = stream.with({ name: "userStream" });

// change meta only
const withNewMeta = stream.with({ meta: { feature: "other" } });

// change both
const updated = stream.with({ name: "newName", meta: { feature: "other" } });
```

When only `name` is provided, the original meta is preserved. When `meta` is provided, it replaces the previous value.

## Example: a service

```typescript
class UserService {
  // mimic formValue
  private userInput = new BehaviorSubject<number>(1);

  users = statefulObservable({
    input: this.userInput,
    loader: (id: number) => this.fetchUser(id),
  }).pipeValue(map((user) => transformUser(user)));

  setUserId(id: number) {
    this.userInput.next(id);
  }

  private fetchUser(id: number): Observable<User> {
    return this.http.get(`/api/users/${id}`);
  }
}
```

## Under the hood

### Response Types

At the heart of a StatefulObservable is the `raw` data stream.

```typescript
type ResponseLoading = {
  state: typeof loadingSymbol;
};

type ResponseInactive = {
  state: typeof inactiveSymbol;
};

type ResponseError<E = unknown> = {
  state: typeof errorSymbol;
  error: E;
};

type ResponseWithStatus<T, E = unknown> =
  | ResponseInactive
  | ResponseLoading
  | ResponseError<E>
  | T;

const stream: StatefulObservable<User, UserErrors> = create();

const rawStream: Observable<ResponseWithStatus<User, UserErrors>> =
  stream.raw$;
```

Sentinel symbols are registered with `Symbol.for("@rx-evo/stateful-observable/...")`, so type guards work even when several copies of the package are bundled. For logs and the network, convert to `ResponseDto` with `serializeResponse`.

By default every node caches its `raw` stream with `shareReplay({ bufferSize: 1, refCount: true })`: subscribers share one request, and the stream is released when the last one leaves. Pass `refCount: false` to keep it without subscribers (chained nodes inherit it):

```typescript
const user$ = statefulObservable({ loader: () => fetchUser(), refCount: false });
```

Operators passed to `.pipe(...)` decide how long they keep the node: when the last subscriber leaves, the node stays connected for as long as the operators hold on to it. `.pipe(shareReplay(1))` keeps it alive for good and replays to the next subscriber (in a component, end it with `takeUntilDestroyed()` or use `share` with a reset delay), `map` lets go at once, and `share({ resetOnRefCountZero: () => timer(5000) })` lets go five seconds later. A returning subscriber gets the latest state (a newer loading or error wins over a buffered value). `refCount: false` keeps a node alive without any operator. For time-based policies, wrap the loader's observable or drive `reload()` (see [compare.md](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/compare.md), "Caching strategies compose with RxJS").

Only the last event (a value, a loading or an error) is replayed to a new subscriber.

With type guards, the `raw` stream is split into three streams:

```typescript
const value$ = raw$.pipe(filter(isSuccess));
const error$ = raw$.pipe(
  filter((e) => !isLoading(e) && !isInactive(e)),
  map((e) => (isError(e) ? e.error : false)), // `false` after a value clears an error view
);
const pending$ = raw$.pipe(
  filter((e) => !isInactive(e)),
  map(isLoading),
);
```

Every step of a chain emits its events into `raw$`. A failed step emits an error event instead of ending the stream, and the next input is processed as usual:

```text
input$ ─► loader ─► pipeValue(op) ─► pipeValue(op) ─► raw$
             │            │                │            │
             └── loading and error events ─┴──────────► │  an error is an event:
                                                        │  the stream goes on
                        ┌───────────────────────────────┼─────────────────┐
                        ▼                               ▼                 ▼
                     value$                          error$            pending$
                  values only               the error; false after   true while
                                                the next value         loading
```

What each stream emits, by the event in `raw$`:

| Event in `raw$` | `value$` | `error$` | `pending$` |
| --- | --- | --- | --- |
| loading | nothing | nothing | `true` |
| value | the value | `false` | `false` |
| error | nothing | the error | `false` |
| inactive | nothing | nothing | nothing |

The streams do not hold values themselves. "Nothing" means a consumer (an async pipe, a signal) still has what it received last, so a view that is already on screen keeps its data (or its error) while the next request runs, and the template decides what to show meanwhile: the old data under a spinner, or the error while retrying. `raw$` is shared and replays only its last event, so a subscriber that arrives while the node is loading gets `pending$: true` and no value yet; it gets the value when the request answers.
