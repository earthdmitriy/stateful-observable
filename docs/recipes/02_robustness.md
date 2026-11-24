# Robustness

[Baseline](./01_baseline.md) · **Robustness** · [Request optimization](./03_request_optimization.md) · [Writes and live data](./04_writes.md) · [Connection and DTO](./05_connection_and_dto.md)

Errors, recovery and invalidation: typed errors, retrying part of a graph, and dropping user data at logout. The samples use Angular for context (`inject`, services, templates); the library itself only depends on RxJS. Behaviour marked "observed" was checked with throwaway probes against the code at the time, which were deleted afterwards; the rest is read from the source.

## Handling separate error types

```typescript
protected readonly stream = statefulObservable({
  input: this.clientId$,
  loader: (clientId) => this.apiService.fetchClient(clientId),
}).pipeError(
  map((error) => {
    if (is404(error)) return "404";
    if (is403(error)) return "403";
    if (is500(error)) return "500";
    return "unknown"; // don't return error as is because it will merge union type into unknown
  })
);
```

Type will be

```typescript
StatefulObservable<Client, "404" | "403" | "500" | "unknown">;
```

Therefore you'll be able to show different error messages for each error type

## Retrying part of a combined stream

The handle a template holds can recover any part of the graph behind it, without references to the sources.

```typescript
protected readonly page$ = combineStatefulObservables(
  [this.basket$, this.catalog$, this.user$],
  ([basket, catalog, user]) => ({ basket, catalog, user }),
);
```

```html
<button (click)="page$.reload()">Retry everything</button>
<button (click)="page$.reload({ onlyFailed: true })">Retry what failed</button>
<button (click)="page$.reload({ where: ({ name }) => name === 'catalog' })">Retry the catalog</button>
<button (click)="page$.reload({ path: [1] })">Retry source 1</button>
```

`where` matches the `name` or `meta` of any node behind the handle, so give the sources you want to address a `name` (or take it from the stream: `name === catalog$.name`). `path` addresses a source by position; the positions are the same as in the nested `error$` tuple, so a per-source error view can retry exactly the failed one. The options compose: `{ path: [0], onlyFailed: true }` retries the failed sources of the first branch.

**That's all for errors and recovery.** Error handling is built in, and every node has `reload()`, so a retry is available wherever a handle is. A stream does not die on an error either: the next input is handled as usual. In common cases there is nothing to add; rely on the library and write no `catchError`.

## Session: dropping user data on logout

Give every source that holds user data `active` from the session. When it turns `false`, every entry of a factory is dropped, kept ones included, and so is the result cache of a stream; nothing else is needed on logout.

```typescript
export const LOGGED_IN = new InjectionToken<Observable<boolean>>("loggedIn", {
  providedIn: "root",
  factory: () => inject(AuthService).loggedIn$, // must replay: a BehaviorSubject or shareReplay(1)
});

export const ORDERS_BY_CUSTOMER = new InjectionToken("ordersByCustomer", {
  providedIn: "root",
  factory: () => {
    const api = inject(OrdersApi);
    return statefulObservableFactory({
      loader: (customerId: number) => api.orders(customerId),
      active: inject(LOGGED_IN), // logout drops every entry
    });
  },
});
```

Do not add a logout handler that calls `reset(true)` next to `active`: it does what `active` already does. `reset` is for a factory without `active`. Public data (a catalog, prices) simply has no `active`, so it survives logout.

## Active and inactive state (`active`)

The intent: **clear user-bound data, and everything derived from it, on logout and relogin.** Stores, caches and derived streams are the places where one user's data tends to outlive their session. A stream with an `active` option can be switched off and on again without being rebuilt and without anyone unsubscribing.

**Before** (by hand): switching the source on the login state is the easy part. The real pain starts when the user-bound stream is combined with other streams and the result is shared with `shareReplay(1)`, a common choice in services and tokens:

```typescript
readonly profile$ = this.auth.loggedIn$.pipe(
  switchMap((loggedIn) => (loggedIn ? this.api.profile() : EMPTY)),
);

readonly dashboard$ = combineLatest([this.profile$, this.orders$]).pipe(
  map(([profile, orders]) => buildDashboard(profile, orders)),
  shareReplay(1), // keeps the last dashboard for everyone who subscribes later
);
```

`shareReplay` has no reset signal, and the switch above emits nothing on logout, so nothing tells the buffer that the user is gone. No way to clear it from outside without a cost was found. What was checked:

| Attempt | Result |
| --- | --- |
| the switch on the login state, as above | a subscriber that arrives after logout still receives the previous user's dashboard from the buffer |
| `shareReplay({ bufferSize: 1, refCount: true })` | the buffer is dropped only when **every** subscriber has left; while any long-lived subscriber remains, new subscribers still receive the previous user's value |
| `share({ connector, resetOnComplete: true })` with `takeUntil(logout$)` | it does reset, but it completes **every** subscriber, so all of them have to resubscribe |

Two more routes exist, neither was run, and both have a cost by construction: emit a "cleared" marker value on logout, which changes the type for every consumer and every derived stream; or rebuild the whole chain on logout, which leaves everyone who holds the old reference with the stale stream. On top of that, the same has to be done for every derived stream and every cache.

**After:** give `active` to the streams that own user data. Everything derived from them follows.

```typescript
@Injectable({ providedIn: "root" })
export class UserData {
  private readonly auth = inject(AuthService);

  readonly profile$ = statefulObservable({
    loader: () => this.api.profile(),
    active: this.auth.loggedIn$,        // Observable<boolean>
  });

  readonly orders$ = statefulObservable({
    input: this.query$,
    loader: (q) => this.api.orders(q),
    active: this.auth.loggedIn$,
  });

  // derived data needs nothing
  readonly displayName$ = this.profile$.pipeValue(map((p) => p.name));
  readonly dashboard$ = combineStatefulObservables(
    [this.profile$, this.orders$],
    ([profile, orders]) => buildDashboard(profile, orders),
  );
}
```

What happens (observed with a loader that returns the current user's name):

| Moment | What subscribers of the stream see |
| --- | --- |
| `loggedIn$` emits `false` | `active(false)`; a request in flight is cancelled and its answer never arrives |
| while inactive | nothing: no value, no pending, no error. A subscriber that arrives now receives only `active(false)`, not the old user's value |
| a combination followed by `.pipe(shareReplay(1))`, subscriber arrives after logout | only `active(false)`; after relogin, the new user's value. The buffered value of the previous user is not replayed |
| Piped and combined streams | become inactive as well, with the same events; a combination is inactive when any of its sources is |
| `loggedIn$` emits `true` | `pending(true)`, the loader runs again for the new user, then the new value; derived and combined streams follow |

`active` is available on `statefulObservable` and on `statefulObservableFactory`. A [connection](./05_connection_and_dto.md#connection-statefulconnection) is inactive while it has no source, which is the same state.

Details worth knowing:

- **Only the roots that hold user data need `active`.** Pipes and combinations inherit the state. A combination mixing user data with public data is inactive as a whole while the user is logged out, because inactive has the highest priority.
- **Subscribers stay subscribed.** Nothing has to be torn down and rebuilt on relogin, which is the point.
- **A repeated `true` switches the session.** A `true` while already active is treated as a `false` followed by a `true`, for a user switched without a logout in between: subscribers see `active(false)`, result caches, kept values of factory entries and derived streams are dropped, and everything subscribed loads again for the new user. It works while nobody is subscribed too. The `true` a source replays to a new subscriber is not a repeat, so the cache survives a subscriber that leaves and comes back in one session.
- **After reactivation a root waits for new events from its input.** While inactive, the input is not subscribed. On reactivation it is subscribed again, so a `BehaviorSubject`, `toObservable(signal)` or a form's `valueChanges` with `startWith` triggers the load, while a plain `Subject` does not replay its last value and nothing loads until its next emission. Waiting is often correct: when the input is a projection of user input, the value from before the logout is obsolete. An input that has completed never loads again after reactivation ([border cases](../border_cases.md#after-reactivation-a-root-waits-for-new-events-from-its-input)).
- **Inactive does not emit on `value$`, `pending$` or `error$`.** They stay silent for it, so a view bound to `value$ | async` that is still mounted keeps showing its last value. For a logout this normally does not matter, in the author's experience, because the logged-out state is a different layout with different templates, so the user-bound views are gone anyway. It can even be what you want when `active` is switched off temporarily (for example while a token is being renewed): the screen does not flicker or empty. When a view does need to react, use `subscribe({ active })` or filter `raw$` with `isInactive`.
- **Going inactive clears the stream's result cache.** If the stream uses `cacheKey`, results cached for the previous user are dropped when `active` emits `false`, so after relogin the loader runs for the new user. Going inactive itself does not cause a request. Observed: logging out and back in as another user with `cacheKey: (id) => [id]` calls the loader again and delivers the new user's value. Derived and combined streams are covered through their sources.
- **It works with no subscribers too.** While a stream with `active` and `cacheKey` has no subscribers, it watches `active` until the first `false`, drops its result cache then and stops watching; a subscriber that returns takes over. While logged in, the cache survives unsubscribing and subscribing again, so a collapsed section that is expanded again is still served from it.
- **It does not clear anything outside the stream.** Data that was already copied into component state, a signal, a form or a `localStorage` entry is not touched.
