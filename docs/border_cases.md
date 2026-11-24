# Border cases

Behaviour that can surprise a consumer. Each case is how the library works today. Some cases follow from a design decision, and some are open (the ADR's "To Be Determined"). Each one has a test that records it, and most have a workaround.

Tests marked `borderCases` are in `tests/borderCases.spec.ts`.

## Combinations

### A combination with an inactive source still loads its other sources

`active` gates only the root it is passed to. When a user-bound source is inactive (logged out), the combination reports inactive, but a public source in the same combination is subscribed and makes its request. Nothing can show that result.

*Workaround:* pass the same `active` to the other root too. It costs about 1.5 KB per root (4 KB while subscribed), and the root is wiped at logout and loads again after login. To load it once and keep it across logouts, gate it only on the first activation: `active: active$.pipe(filter(Boolean), distinctUntilChanged(), startWith(false))`, about 2.7 KB per root (7.4 KB while subscribed). Measurements in the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#a-combination-loads-its-other-sources-while-one-source-is-inactive).

*Test:* `borderCases`, "a combination with an inactive source still loads its other sources".

### A combination reports an error only once every source has settled

A source that fails does not end the combination's wait: the error event comes when the slowest source has answered, as one tuple of `error | false` per source. A slow source delays the error of a combination that can no longer succeed: if the bucket fails after one second and the catalog takes five, the UI shows a spinner for five seconds and then the error.

Why pending wins over error ([ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#priority-of-states-in-a-combination)):

- *An error event is complete.* Every failed source is in the tuple, and every `false` is a source that succeeded, not one still running. A per-source error view or a message such as "catalog and bucket are unavailable" is decided once.
- *No partial or repeated errors.* One error event per settled state, so an error view does not change under the user, and a combined node reports each failure once.
- *Retry reaches everything that failed.* `reload({ onlyFailed: true })` pressed on a partial error would miss a source that fails afterwards.
- *No outdated errors.* A source turning pending always wins, so an error from a previous input or from before a reload is never shown again.

Partial errors are still available, on the sources: a root's `error$` and `pipeError` see its failure as soon as it happens, whatever the combinations it is part of do.

```typescript
const bucket = statefulObservable({ loader: () => api.bucket() });
const catalog = statefulObservable({ loader: () => api.catalog() });
const page = combineStatefulObservables([bucket, catalog], toPageVm);

// right away, while the catalog still loads
bucket.error$.subscribe((error) => error && toast("The bucket is unavailable"));
// once both have settled, with the full picture
page.error$; // [bucketError | false, catalogError | false]
```

To bound the wait, put a `timeout` in loaders that can be slow.

*Test:* `borderCases`, "a combination reports an error only once its slow sources settle".

## Operators in pipes

### A value dropped inside a pipe leaves the node pending

A `filter` or `distinctUntilChanged` in `pipeValue` that drops a value cannot be told apart from an asynchronous step that has not answered yet, so the node stays pending and the spinner stays on.

The library is meant to wrap async data: a request and its loading, error and result. Shaping the events that trigger it is plain RxJS work. Apply `filter`, `distinctUntilChanged`, `debounceTime` and similar operators to the event source itself, and pass the filtered output into `statefulObservable`. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#operators-in-pipes).

Wrong: the filter inside the pipe.

```typescript
const results = statefulObservable(query$).pipeValue(
  filter((query) => query.length >= 3),
  switchMap((query) => api.search(query)),
);
// "ab" is dropped inside the pipe → pending$ stays true
```

Correct: validation and deduplication that should start nothing go on the input.

```typescript
const results = statefulObservable({
  input: query$.pipe(filter((query) => query.length >= 3)),
  loader: (query) => api.search(query),
});
// "ab" never reaches the root → nothing starts, pending$ stays false
```

*Test:* `tests/syncLoading.spec.ts`, "a value dropped inside a pipe keeps the node pending" and "the same filter on the input starts nothing".

### An error inside a pipe resets that pipe's stateful operators

To keep the stream alive, an error inside a pipe rebuilds the pipe, which resets its `scan`, `distinctUntilChanged` and similar operators. An error from an upstream node reaches the next node as an error event and passes its operators by, so their state is kept. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#operators-in-pipes).

Wrong: the request and the accumulator in one pipe.

```typescript
const items = statefulObservable(page$).pipeValue(
  switchMap((page) => api.page(page)),
  scan((all, items) => [...all, ...items], []),
);
// page 1 loads, page 2 fails, page 3 loads → the list holds only page 3
```

Correct: the request in its own node (the root's loader, or a `pipeValue` of its own, so a loader is not required), the accumulator in a following pipe. The error of page 2 passes the `scan` by, so pages 1 and 3 are kept, and a `reload()` of page 2 adds it to them.

```typescript
const items = statefulObservable({
  input: page$,
  loader: (page) => api.page(page),
}).pipeValue(scan((all, items) => [...all, ...items], []));
// page 1 loads, page 2 fails, page 3 loads → the list holds pages 1 and 3

// or, without a loader
const items = statefulObservable(page$)
  .pipeValue(switchMap((page) => api.page(page)))
  .pipeValue(scan((all, items) => [...all, ...items], []));
```

*Test:* `tests/operatorStateAcrossErrors.spec.ts`; `tests/vanillaParity.spec.ts`, "operator state restarts after an error".

### A root does not complete when its input completes

Operators that act on completion do not get it: `bufferCount` does not flush its last partial buffer, and `debounceTime` waits for its timer instead of flushing. `reduce`, `last`, `toArray` and `count` on the live stream never emit. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#roots-do-not-complete).

Wrong: a completion operator on the live stream.

```typescript
const total = statefulObservable({
  input: orderId$,
  loader: (id) => api.orderLines(id), // emits one line at a time, then completes
}).pipeValue(reduce((sum, line) => sum + line.price, 0));
// never emits: the root does not complete when the loader does
```

Correct: the operator inside the loader (or inside a higher-order operator), where the stream it sees completes.

```typescript
const total = statefulObservable({
  input: orderId$,
  loader: (id) =>
    api.orderLines(id).pipe(reduce((sum, line) => sum + line.price, 0)),
});
// one total per order
```

*Test:* `tests/vanillaParity.spec.ts`, "bufferCount: the final partial buffer is not flushed" and "debounceTime: a pending value waits for the timer", "reduce: completion-dependent operators never emit" and "reduce inside switchMap".

## Logout (`active`)

### Inactive is silent on `value$`, `pending$` and `error$`

This matters only for a view that survives the logout. A view bound to `value$` that is still mounted at logout keeps showing its last value. A logged-out screen usually has different templates, so the user-bound views are gone and this rarely shows.

*Mitigation:* in the view that survives a logout, use `subscribe({ active })` or filter `raw$` with `isInactive`, and remove the content on `active(false)`. A separate public `active$` stream was considered, but it is postponed until a real case needs it.

*Test:* `tests/statefulObservable.spec.ts`, "does not emit public events when inactive and keeps raw$ inactive internal event".

### After reactivation a root waits for new events from its input

While inactive, a root does not subscribe to its input. On reactivation it subscribes again and waits for the input's next event:

- An input that replays (a `BehaviorSubject`, `toObservable(signal)`, `valueChanges` with `startWith`) delivers its last value on subscription, so the root loads at once.
- An input that does not replay (a plain `Subject`, `valueChanges` without `startWith`) delivers nothing until it emits again, so the root loads then.

Choose the input for the behaviour you want. Waiting is often correct: when the input is a projection of user input (a search box, a selection), the value from before the logout is obsolete, and the root should load for what the user enters next. Replaying fits data that has to be shown again right after login.

An input that has completed breaks reactivation for good. A root does not complete with its input, and `reload()` keeps working with the last input value. After a logout and login, though, the root subscribes again to an input that can no longer emit, so it stays inactive and nothing reports it. A hot input that completes is the risk here: a `Subject` or `BehaviorSubject` that was completed, the `valueChanges` of a form that was destroyed, or `toObservable` after its injector was destroyed. A cold input (`of(id)`, `defer(...)`, a request) runs again from the start, and a root with a loader and no input is not affected.

*Workaround:* give a root with `active` an input that lives as long as the root itself, or make the input cold.

*Test:* `borderCases`, "reactivation".

## Interop limits

### Plain RxJS operators stop at the first error

A stateful observable delivers an error event to the consumer's `error` callback and keeps delivering later values. Plain RxJS code does not expect that: `combineLatest([from(stream)])` ends at the first error and ignores later values, and `firstValueFrom(from(stream))` rejects. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#error-events-in-subscribe-and-interop).

You meet this when a stateful observable is connected to older plain RxJS code that combines or awaits it. Then decide whether that code is worth refactoring:

- *Not worth it:* keep the old code as it is. Its stream ends at the first error, as it does for any Observable, and the rest of the graph keeps working.
- *Worth it:* let the library consume the old logic, instead of handing the library's streams to the old code. Wrap a plain stream with `statefulObservable(vanilla$)` and combine it with `combineStatefulObservables`, move the old operators into `pipeValue`, and deliver data with `value$`. Errors then travel as states, and the stream survives them.

*Test:* `borderCases`, "handed to plain RxJS".
