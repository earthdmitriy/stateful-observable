# Stateful Observable

A TypeScript library on top of RxJS: loading, errors and reloads for your data, handled by the stream instead of by you.

```typescript
import { statefulObservable } from "@rx-evo/stateful-observable";

const client$ = statefulObservable({
  input: clientId$,
  loader: (id: number) => api.getClient(id),
  name: "client",
});

client$.value$;   // the client; the previous one stays on screen while the next loads
client$.pending$; // true while a request runs
client$.error$;   // the error, `false` after a value; the stream stays alive
client$.reload(); // retry
```

```bash
npm install @rx-evo/stateful-observable
```

## What it solves for you

1. **Loading flags written by hand.** `tap(() => this.loading = true)`, a reset in every branch, a spinner that stays on when one path forgets it. Here `pending$` is derived from the request: nothing to set, nothing to forget.
2. **A stream that dies on the first error.** In plain RxJS the next input does nothing until someone adds a `catchError`. Here an error is an event in `error$`, and the stream handles the next input as usual.
3. **A table that empties on every filter change.** Here loading does not clear the value: the rows stay on screen under the spinner until the new answer arrives.
4. **New data mixed with old.** Here a combination waits while any of its sources loads, so it never shows a new order with the previous order's customer.
5. **An outdated response overwriting a newer one.** Here a new input cancels the request in flight, and a late result is dropped.
6. **Chained and combined requests wired by hand.** Here each one is a single declaration, and loading, errors and retry flow through every layer.
7. **A retry button that has to know every source.** Here `reload()` on the final handle reaches everything behind it, or only what failed.
8. **A new contract to learn.** Here the value, the loading state and the error are plain observables, and a node works wherever RxJS expects an observable.

### No dead streams on errors

Narrow and report an error once, at the source. The narrowed type is kept through later pipes and combinations:

```typescript
const user$ = statefulObservable({
  input: userId$,
  loader: (id: number) => api.getUser(id),
  name: "user",
}).pipeError(
  map((error): UserError => (isNotFound(error) ? "not-found" : "unavailable")),
  tap((error) => reportError("user", error)), // e.g. Sentry, once per error
);

user$.error$; // Observable<UserError | false>
```

An error that nobody reads is logged with the node's name, so a failure is never silent by default. Retries are manual by design, so a struggling server does not get extra load; for automatic ones, RxJS `retry({ count, delay })` works inside the loader.

### No wiped tables, no stale mixes

**Data stays on screen while it reloads.** The current rows, or the current error, stay until the answer arrives, and the template decides what to show meanwhile.

This matters most for tables and lists with filters, sorting and pagination: the layout does not jump, and the scroll position stays.

**A combination never pairs new data with old.** Load an entity by id, then its related entity, and show them together. When the id changes, plain `combineLatest` pairs the new entity with the old related data, and that pair stays on screen for as long as the second request runs.

With the id going from 1 to 2:

| | Emitted |
| --- | --- |
| `combineLatest` | `1/10`, **`2/10`**, `2/20` |
| `combineStatefulObservables` | `1/10`, loading, `2/20` |

A source that is still loading holds the combination, so with requests as sources a pair that never existed is not emitted.

### No special cases for chained requests

A request that needs the result of another, data combined from several sources, combinations of combinations: each is one declaration. Here is a request by foreign key, shown together with its parent:

```typescript
const order$ = statefulObservable({
  input: orderId$,
  loader: (id: number) => api.getOrder(id),
  name: "order",
});

const customer$ = order$.pipeValue(
  switchMap((order) => api.getCustomer(order.customerId)), // by the order's foreign key
);

const view$ = combineStatefulObservables(
  [order$, customer$],
  ([order, customer]) => ({ order, customer }),
);

view$.pending$; // true from the moment orderId$ changes until both answers arrive
view$.error$;   // [orderError | false, customerError | false]: which request failed
view$.reload({ onlyFailed: true }); // refetch only what failed
```

When `orderId$` changes, `customer$` is pending at once, not only when the new order arrives. If the customer request fails, the order stays on screen, and the retry sends only the customer request.

### No new contract

Everything that works with plain RxJS works here too:

- `value$`, `pending$` and `error$` are ordinary observables. Loading and errors travel in their own streams, so `value$` is a plain `Observable<T>` with no wrapper to unpack.
- A node itself is an RxJS interop observable: the `async` pipe, `toSignal`, `firstValueFrom` and RxJS operators accept it as it is.
- Values and errors are transformed with ordinary RxJS operators (`map`, `switchMap`, `scan`, `debounceTime`); see [How it works](#how-it-works).

## Your dataflow as a graph

Every node carries its own state, so an app's dataflow becomes a graph: requests and inputs at the roots, pipes and combinations in between, views at the leaves. The example above, with an app-wide catalog added:

```text
  orderId$
     │
   order$ ──────► customer$            products$  (app-wide)
     │  customerId     │                    │
     ├──── view$ ◄─────┘                    │
     │       │                              │
     └───────┼────────── basket$ ◄──────────┘
             │              │
       order panel     basket panel
```

What that shape gives you:

- **Read-only handles.** A handle can be read and reloaded, nothing else, and `reload()` only reads the source again. The only code that changes what the graph holds is the code that feeds its roots: a click pushed into a `Subject`, a form's `valueChanges`, `active`. In a store, anyone with a reference can dispatch an action or call a setter; here the writers are few and visible.
- **Traceability.** A node's declaration is the only place its data comes from. Go to definition on `basket$` leads to `order$` and `products$`, and down to the requests; no `set` or `patch` elsewhere in the app has to be searched for. At runtime the same structure shows: a combination's name is made of its sources' names (`[order, products]`).
- **Progressive loading.** Each panel renders as soon as its own sources answer, instead of one spinner for the whole page.
- **Graceful degradation.** A failure blocks only the nodes that depend on it. If `products$` fails, the basket panel shows the error and the order panel still renders.
- **Partial recovery.** One `reload()` on any node recovers everything behind it, narrowed if needed to what failed, to a named part or to a source by position. The caller needs no references to the sources and no reload subjects threaded through the code.
- **Invalidation, then lazy repopulation.** One `active` switch on the roots that hold user data clears everything derived from them.
  - When it emits `false`, values, derived values, combinations and result caches go inactive. Subscribers stay subscribed, and a late subscriber gets no replay of the previous user's data.
  - When it emits `true`, nothing is fetched eagerly: only the parts that are subscribed, now or later, load again.
  - Logout is the usual case; switching the tenant or pausing while a token renews work the same way. In practice, you no longer need to reload the browser tab to get rid of the previous user's data.

  Where plain RxJS falls short here (`shareReplay`, `refCount`, `share` with `takeUntil`): [QoL: Active and inactive state](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/recipes/02_robustness.md#active-and-inactive-state-active).
- **Purity by default.** The graph is pure derivations, with no side effects inside. Side effects stay at the edges (a `subscribe` that navigates after a save, error reporting in `pipeError`), where each one is a visible choice.

> **Purity is the path of least resistance.**

## Built-in request optimization

Fewer requests without code for it, at every layer of the graph:

- **One request per source**, shared by every subscriber: binding the value, the spinner and the error in a template does not send three requests.
- **Lazy:** nothing is requested until something subscribes, so a collapsed section loads when it is opened.
- **Cancelled when not needed:** a request in flight is cancelled when the last consumer leaves.
- **Result cache per input** (`cacheKey`): switching back to an id already loaded sends no request.
- **One stream per id** (`statefulObservableFactory`): a table of 100 rows that refer to 5 customers sends 5 requests, and a row that comes back is served from the kept value without one.
- **Batching** (`statefulObservableBatchFactory`): the ids requested together go to the backend in one call.
- **Lists of ids** (`projectMany`): when the list changes, an id that stays keeps its load in flight, so it is never requested twice.

Query caches (TanStack Query, RTK Query) optimize individual queries: a request that depends on another one, and data combined from several queries, are left to code around them. Here every optimization above works at any depth, and every node has the same shape (`value$`, `pending$`, `error$`, `reload()`), whether it is a root request, a derived request or a combination of combinations.

Also included:

- **`statefulConnection`:** a stream declared before its source is known, wired at runtime with `connect(source)`.
- **`ResponseDto`:** a serializable form of the events for logs and the network (`serializeResponse` / `deserializeResponse`).

Details and examples: [Request optimization](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/recipes/03_request_optimization.md) and [Connection and DTO](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/recipes/05_connection_and_dto.md) recipes.

## A small API with a lot behind it

The public contract is small and simple on purpose: a few functions, and on every node `value$`, `pending$`, `error$`, `reload()` and three pipes (`pipe`, `pipeValue`, `pipeError`). Compared to plain RxJS, in most cases you only create a `statefulObservable` at each root and write `pipeValue` where you would write `pipe`. Behind it is a lot of condensed experience: how loading, errors and values are ordered through pipes and combinations, how outdated results are dropped, how lifetimes follow subscribers, how invalidation travels through the graph. That is what a few utility functions cannot replace.

- **Validated.** Over 800 unit tests, including a suite that checks behaviour against plain RxJS and a test for each [border case](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/border_cases.md). The [Architecture Decision Records](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md) explain why the library works the way it does and which alternatives were considered, and research notes such as [stale mixes in combinations](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/contributing/research/stale_mix.md) keep the probes and prototypes behind a decision.
- **Measured.** Memory and creation time are measured per node: about 6 KB and 10 µs for a root, 8 KB for a factory entry ([Memory](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/memory.md)). Every functional improvement is weighed against that cost, and some were declined because of it: the lightest prototype against stale mixes from synchronous sources added 5% to 28% memory to every node, so it was not taken into the core.

## See it on a real page

**[Try it live](https://earthdmitriy.github.io/rx-evo/contest/idea):** the same page built four ways, each against a simulated API that counts the requests per endpoint, with a slow, fast or manual API speed. Switch any endpoint off to see how each page degrades.

The page is a shop's support console from the [rx-evo contest](https://github.com/earthdmitriy/rx-evo/blob/master/docs/contest/README.md), with joined services, batched endpoints, polling, writes that refresh other sections and a clean logout. All four entries are judged by one suite of 102 page and 104 browser tests (correct data, robustness, efficiency). In the November 2026 run:

| | Vanilla RxJS | statefulObservable | Signals / resources | NgRx SignalStore |
| --- | --- | --- | --- | --- |
| Page tests failed (of 102) | 0 | 0 | 14 | 6 |
| Extra code (caches, batching, status mapping, lifetime), lines | 595 | 189 | 351 | 416 |
| Whole data layer, lines | 1668 | 301 | 773 | 618 |

The line counts cover business logic only (written in services or components). Not included, because every entry has them with minimal differences (counted on the current statefulObservable entry):

- 313 lines: data access layer (API clients)
- 883 lines: shared views
- 976 lines: the entry's section components
- 2,006 lines: templates (1,558 in the shared views, 448 in the entry's components)
- 1,315 lines: simulated backend

The failed tests all belong to stage 3, efficiency. Signals and SignalStore are not based on RxJS and have no built-in reference counting, which RxJS has in the form of subscriptions. Passing those tests would mean borrowing it from RxJS, so the entry would no longer be a pure signals solution, or writing it by hand, which adds lines of code. So they were left failing.

The entries, the [results](https://github.com/earthdmitriy/rx-evo/blob/master/docs/contest/results/criteria.md) and how each entry was [steered](https://github.com/earthdmitriy/rx-evo/blob/master/docs/contest/steering.md) are public. The full comparison is in [Comparing approaches](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/compare.md).

## Quick start

Starting from the `client$` stream at the top of this page.

**1. Bind it.** In an Angular template, bind the data and the states separately:

```html
<div [class.loading]="client$.pending$ | async">
  @if (client$.error$ | async; as error) {
    <app-generic-error [error]="error" (retry)="client$.reload()"></app-generic-error>
  } @else {
    <app-client [client]="client$.value$ | async"></app-client>
  }
</div>
```

Without a framework, one `subscribe` takes an observer with extra callbacks for every state:

```typescript
client$.subscribe({
  next: (client) => render(client),
  pending: (loading) => showSpinner(loading),
  error: (error) => showError(error), // an event: later values keep coming
  active: (active) => active || clearView(), // false while inactive, e.g. after logout
});
```

Or subscribe to `value$`, `pending$` and `error$` one by one.

**2. Derive and combine.** Load what depends on it, and combine it with app-wide data:

```typescript
import { switchMap } from "rxjs";
import { combineStatefulObservables, statefulObservable } from "@rx-evo/stateful-observable";

const orders$ = client$.pipeValue(switchMap((client) => api.getOrders(client.id)));

const products$ = statefulObservable({
  loader: () => api.getProducts(),
  name: "products",
  refCount: false, // app-lifetime data: kept without subscribers
});

const clientBasket$ = combineStatefulObservables(
  [orders$, products$],
  ([orders, products]) => prepareBasket(orders, products),
);
```

**3. Share by id.** A factory keeps one stream per key, shared by every consumer of that key:

```typescript
import { statefulObservableFactory } from "@rx-evo/stateful-observable";

const customerById = statefulObservableFactory({
  loader: (id: number) => api.getCustomer(id),
  active: loggedIn$, // drops cached user data at logout
});

const customer$ = customerById.get(42);              // the same stream for every get(42)
const selected$ = customerById.project(selectedId$); // follows a changing id
const customers$ = customerById.projectMany(ids$);   // a list of ids, combined
```

## How it works

Every node has one `raw$` stream. It carries the values and three markers: loading, error and inactive. The markers are `Symbol.for` sentinels, so type guards work even when several copies of the package are bundled. `value$`, `pending$` and `error$` are `raw$` split with those type guards:

```text
input$ ─► loader ─► pipeValue(op) ─► pipeValue(op) ─► raw$
                                                        │
                        ┌───────────────────────────────┼─────────────────┐
                        ▼                               ▼                 ▼
                     value$                          error$            pending$
                  values only               the error; false after   true while
                                                the next value         loading
```

| Event in `raw$` | `value$` | `error$` | `pending$` |
| --- | --- | --- | --- |
| loading | nothing | nothing | `true` |
| value | the value | `false` | `false` |
| error | nothing | the error | `false` |
| inactive | nothing | nothing | nothing |

"Nothing" is what keeps the view stable: a consumer still has what it received last, so data stays on screen while the next request runs.

`pipeValue` and `pipeError` run your operators on values only, or on errors only; the markers go past them. So any ordinary RxJS operator works as it is, with no special operators to learn, and an error thrown inside becomes an error event instead of ending the stream.

The full reference, with every option and guarantee, is in [API reference and internals](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/api.md).

## Documentation

The library works with RxJS, not instead of it: use it for request-shaped data (loading, combining and recovering data from the backend), and plain RxJS for composing events (debounce, merges, sequences, time windows).

Shipped with the package (in `node_modules/@rx-evo/stateful-observable/docs/`) and on GitHub:

- [Guide for agents](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/agents.md): a short entry point for coding agents (and people) writing application code: mental model, which API for which job, rules, common mistakes.
- [Recipes](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/recipes/README.md): application patterns with code, by topic: baseline, robustness, request optimization, writes and live data, connection and DTO.
- [Border cases](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/border_cases.md): patterns that work differently than in plain RxJS, with the form to use and a test for each.

- [API reference and internals](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/api.md): every option, return value and guarantee.

On GitHub:

- [Comparing approaches](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/compare.md): vanilla RxJS, Angular signals and resources, NgRx, and where each one is the better choice.
- [Memory](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/memory.md): what a node costs, what is kept on purpose, and a checklist to avoid leaks in applications.
- [Architecture Decision Records](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md): why the library works the way it does. For anything missing, [open an issue](https://github.com/earthdmitriy/stateful-observable/issues).
- Articles: [Stateful Observable: loading, errors and combined data in RxJS without the boilerplate](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/articles/stateful-observable.md), and [Same page, four data layers: RxJS vs Stateful Observable vs Signals vs NgRx SignalStore](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/articles/four-data-layers.md).

## Changelog

0.8.1
- less memory per node, no API change: a factory entry is one node instead of two (about 35% less memory and a third less time to create), and a root without `cacheKey` creates no result cache
- a repeated `active: true` (a user switch without a logout) drops the previous user's cached data, as a logout does
- fixes in factory eviction, `active` cleanup, `pipeError` typing and `projectMany` with repeated keys
- docs: the readme is rewritten, the API reference moved to `docs/api.md`, and the recipes and the QoL guide are merged into `docs/recipes/` by topic; a guide for agents; all of them and the border cases ship with the package in `docs/`

Full history: [docs/changelist.md](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/changelist.md)

## License

ISC
