# Guide for agents using `@rx-evo/stateful-observable`

For coding agents (and people) writing application code with this library. Read this first; it says which document answers what. The documents ship with the package, in `node_modules/@rx-evo/stateful-observable/docs/`, next to the [readme](../readme.md).

## Mental model

- The goal is an app's dataflow as a graph of pure derivations: loading, errors, sharing and recovery come with every node, so code inside the graph sets no flags, writes no `catchError` and patches no values. Side effects go at the edges (a `subscribe` after a save, error reporting in `pipeError`), not inside `pipeValue` or a combine function.
- A `StatefulObservable<T, E>` wraps a request-shaped source and carries its state: `value$` (values), `pending$` (`true` while a change has no result yet), `error$` (the error, `false` after a value; nothing while loading), and `raw$` (every event, including inactive).
- An error is an event, not the end of the stream: the next input is handled as usual. There is no `catchError` to write.
- Every node is shared (one request for all subscribers) and lazy (nothing loads until something subscribes).
- States travel along every edge: `pipeValue`, `pipeError`, `pipe` and `combineStatefulObservables` all carry loading, error and inactive.
- Every node has `reload()`, which reaches every source behind it; a retry needs no reference to the sources.
- The library is for request-shaped data. Event shaping (debounce, filtering, merges) is plain RxJS, applied to the input before it reaches the library.

## Which API for which job

| Job | Use |
| --- | --- |
| Load data for an input (an id, a query) | `statefulObservable({ input, loader })` |
| Load once, no input | `statefulObservable({ loader })` |
| Transform values / errors | `.pipeValue(...)` / `.pipeError(...)`, ordinary RxJS operators |
| Several sources for one view | `combineStatefulObservables([a, b], ([x, y]) => ...)` |
| One stream per id, shared by every consumer | `statefulObservableFactory({ loader })`, then `get(id)`, `project(id$)`, `projectMany(ids$)` |
| A backend that loads many ids in one call | `statefulObservableBatchFactory({ loader, idOf })` |
| A slot whose source is chosen later | `statefulConnection()`, then `connect(source)` |
| User data that must go at logout | `active: loggedIn$` on the roots and factories that hold it |
| Retry | `stream.reload()`; only what failed: `reload({ onlyFailed: true })` |
| A write (save) | its own stream: `statefulObservable(save$).pipeValue(concatMap((data) => api.save(data)))` |

## Rules

- **Filter on the input, not inside a pipe.** A value dropped inside `pipeValue` (`filter`, `distinctUntilChanged`) leaves the node pending, so the spinner stays on. Write `statefulObservable(query$.pipe(filter(isValid)))` ([border cases](./border_cases.md#a-value-dropped-inside-a-pipe-leaves-the-node-pending)).
- **Put a request in its own node before stateful operators.** An error inside a pipe resets that pipe's `scan`; an error from an upstream node passes it by. Request in the loader, accumulator in a following `pipeValue(scan(...))` ([border cases](./border_cases.md#an-error-inside-a-pipe-resets-that-pipes-stateful-operators)).
- **Completion operators go inside the loader.** A root never completes, so `reduce`, `last`, `toArray`, `count` on the live stream never emit; put them on the loader's observable ([border cases](./border_cases.md#a-root-does-not-complete-when-its-input-completes)).
- **Use `concatMap` for writes** (`mapOperator: concatMap`, or inside `pipeValue`): the default `switchMap` drops a save in flight when the next one starts.
- **Narrow errors once, at the source,** with `pipeError(map(toTypedError))`; the type is kept through later pipes and combinations. An error nobody reads is logged with `console.error`.
- **In templates, bind the states separately:** `stream.value$ | async`, `stream.pending$ | async`, `stream.error$ | async`. `stream | async` also works, but reports each failed load to Angular's `ErrorHandler`.
- **Combine with `combineStatefulObservables`,** not `combineLatest` over `from(stream)`: plain RxJS operators stop at the first error ([border cases](./border_cases.md#plain-rxjs-operators-stop-at-the-first-error)).
- **Derive, do not write.** There is no API to set a value. To show a saved result, reload the affected streams after a successful save (`saveResult$.subscribe(() => list$.reload())`).

## Lifetime and memory

- **`refCount: false` only for app-lifetime data,** in root services and tokens. In a component, the default `refCount: true` releases the stream with its last subscriber.
- **No `.pipe(shareReplay(1))` on a node that lives in a component;** end it with `takeUntilDestroyed()` in the pipe, or use `share` with a reset delay.
- **`active` goes on the roots and factories that hold user data;** pipes and combinations inherit it. The input should replay (`BehaviorSubject`, `toObservable(signal)`) if the stream must load again right after login ([border cases](./border_cases.md#after-reactivation-a-root-waits-for-new-events-from-its-input)).
- **Choose `cacheSize` for what can be in use at once:** entries with consumers are never evicted.
- **Data copied out of the graph** (into a signal, a form, storage) is not cleared by `active`; clear it at logout.

## Where to look

- [readme](../readme.md): what the library solves, installation, a quick start.
- [api.md](./api.md): the full API reference, error handling, `reload` options.
- [recipes/](./recipes/README.md): application patterns with code, by topic: [baseline](./recipes/01_baseline.md) (streams, templates, combining, tests), [robustness](./recipes/02_robustness.md) (errors, retry, `active`), [request optimization](./recipes/03_request_optimization.md) (forms, per-row data, batching, the result cache and factories), [writes and live data](./recipes/04_writes.md) (saving, refreshing, polling), [connection and DTO](./recipes/05_connection_and_dto.md).
- [border_cases.md](./border_cases.md): behaviour that surprises consumers, each case with a test and the correct form.
- Design decisions and their reasons: the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md) (online, not shipped).
