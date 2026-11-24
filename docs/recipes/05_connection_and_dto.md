# Connection and DTO

[Baseline](./01_baseline.md) · [Robustness](./02_robustness.md) · [Request optimization](./03_request_optimization.md) · [Writes and live data](./04_writes.md) · **Connection and DTO**

A stream whose source is chosen at runtime, and a serializable form of the events. The samples use Angular for context (`inject`, services, templates); the library itself only depends on RxJS. Behaviour marked "observed" was checked with throwaway probes against the code at the time, which were deleted afterwards; the rest is read from the source.

## Dynamic source switching

Use `statefulConnection` when a single view or service slot should stay alive while the underlying source changes — for example on route changes or when selecting another entity from a factory cache.

```typescript
@Injectable()
export class EntityPanelService {
  readonly entityView = statefulConnection<Entity>({ name: "entityPanel" });

  readonly entityTitle$ = this.entityView.pipeValue(
    map((entity) => entity.title),
  );

  private readonly entityFactory = statefulObservableFactory({
    loader: (id: number) => this.api.getEntity(id),
    cacheKey: (id) => [id],
  });

  showEntity(id: number) {
    this.entityView.connect(this.entityFactory.get(id));
  }

  clear() {
    this.entityView.disconnect();
  }
}
```

Call `connect` on the root connection instance. Piped derivatives such as `entityTitle$` receive relayed events automatically.

A vanilla observable can be connected too, but it shows no pending state until it emits (see the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#pending-state-of-a-connection-with-a-vanilla-source)). For a request, connect a stateful observable: `connect(statefulObservable({ loader: () => request$ }))`.

## Connection (`statefulConnection`)

Sometimes a piece of UI or a service needs a stream *before* it knows where the data comes from: the selected entity changes with the route, the source depends on a user choice, the source is created later. A connection is a stateful observable you declare once and wire to a source at runtime.

**Before** (by hand):

```typescript
private readonly source$ = new BehaviorSubject<Observable<Entity> | null>(null);

readonly entity$ = this.source$.pipe(
  switchMap((source) => (source ? source.pipe(/* loading, error, value handling */) : of(null))),
  // ...plus the inactive state, plus keeping the stream alive after an error
);
```

**After:**

```typescript
@Injectable()
export class EntityPanelService {
  readonly entityView = statefulConnection<Entity>({ name: "entityPanel" });

  // derived streams are declared once, before any source exists
  readonly entityTitle$ = this.entityView.pipeValue(map((e) => e.title));

  private readonly entityFactory = statefulObservableFactory({
    loader: (id: number) => this.api.getEntity(id),
  });

  showEntity(id: number) {
    this.entityView.connect(this.entityFactory.get(id)); // switch context
  }

  showFromAnywhere(entity$: Observable<Entity>) {
    this.entityView.connect(entity$);                    // a vanilla observable also works
  }

  clear() {
    this.entityView.disconnect();                        // back to inactive
  }
}
```

What a subscriber sees (observed with `subscribe({ next, pending, active })`):

| Moment | Events |
| --- | --- |
| before the first `connect` | `active(false)`: inactive, no pending, no value |
| after `connect` of a vanilla observable, before its first value | nothing: the connection still looks as it did before, with no pending state |
| `connect` a vanilla observable that emits `1`, `2` | `pending(true)`, `next(1)`, `pending(false)`, `pending(true)`, `next(2)`, `pending(false)` |
| `connect` a stateful observable | its own events are forwarded: `pending(true)`, `next(…)`, `pending(false)` |
| `disconnect()` | `active(false)` |

Details worth knowing:

- **Inactive means "no data source", not an error.** Before the first `connect` and after `disconnect` the connection is inactive, the same state as `active: false` on a normal stream. Subscribers stay subscribed and simply receive nothing.
- **A stateful source is forwarded as it is.** Loading, error, value and inactive events from its `raw$` pass through. A vanilla source gets a pending event before each value, and an error in it becomes an error event.
- **A vanilla source shows no pending state while it waits.** This is by design: pending means a change is under way and a result is coming soon, and a vanilla source (a `Subject` may stay silent for a long time) gives no sign of that until it emits. The pending event is emitted together with the value, not on `connect`, so a spinner bound to `pending$` does not appear during an HTTP request (observed: after `connect` of a delayed source, the next events were `pending(true)`, `next(1)`, `pending(false)` in the same instant). For a real loading state, connect a stateful observable instead, for example `connect(statefulObservable({ loader: () => source$ }))`. The reasoning is in the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#pending-state-of-a-connection-with-a-vanilla-source).
- **Switching cancels the previous source.** Connecting a new source unsubscribes from the old one, so a late answer from the old context cannot arrive after the switch.
- **A failed source does not kill the connection.** The source ends, but the connection stays and can be connected to another source.
- **Piped derivatives follow the root.** `connect` and `disconnect` exist only on the root connection; streams made with `pipeValue`, `pipeError` or `combineStatefulObservables` receive its events.
- **`reload()` does nothing on a connection.** To retry, reload the source you connected (keep the reference, or reload the factory). A combination that includes a connection will reload its other sources, but not the connection's current source.
- **Options:** `name` (default `"connection"`), `refCount` (default `true`) and `meta`, as on `statefulObservable`.

## DTO: `serializeResponse()` / `deserializeResponse()`

For logs, the network or storage, convert events to a plain serializable form and back.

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
