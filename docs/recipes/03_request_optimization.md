# Request optimization

[Baseline](./01_baseline.md) · [Robustness](./02_robustness.md) · **Request optimization** · [Writes and live data](./04_writes.md) · [Connection and DTO](./05_connection_and_dto.md)

Fewer requests: projections that start nothing until needed, one stream per id, batching and result caches. The samples use Angular for context (`inject`, services, templates); the library itself only depends on RxJS. Behaviour marked "observed" was checked with throwaway probes against the code at the time, which were deleted afterwards; the rest is read from the source.

## Form projection without extra requests

A form changes on every keystroke, but a request should go out only when the projected query is valid and has changed.

```typescript
protected readonly search = this.fb.group({ text: [""], status: ["active"] });

protected readonly results = statefulObservable(
  this.search.valueChanges.pipe(
    map((form) => ({ text: (form.text ?? "").trim(), status: form.status })),
    // dedupe on the input: an unchanged query starts nothing
    distinctUntilChanged((a, b) => a.text === b.text && a.status === b.status),
  ),
).pipeValue(
  filter((query) => query.text.length >= 3), // too short: no request, no pending
  switchMap((query) => this.api.search(query)),
);
```

The input node is synchronous, so a keystroke emits no loading by itself. `pending$` becomes `true` only when the request inside `pipeValue` actually starts. Keep `filter` and `distinctUntilChanged` on the input, as shown: inside `pipeValue` they work too, but a dropped value there means a change was started without a result, so the node stays pending.

## Form projection over shared entries

When several components project their own input through the same loader, a factory can back all of them with the same entries: a query shown by one component is the same entry for the others (one request, and `reload()` reaches all of them). See [Factory](#factory-statefulobservablefactory) below for the details.

```typescript
@Injectable({ providedIn: "root" })
export class SearchService {
  private readonly api = inject(SearchApi);
  private readonly search = statefulObservableFactory({
    loader: (query: string) => this.api.search(query),
    cacheSize: 100, // a loaded query is kept while it is in the factory
  });

  results(query$: Observable<string>) {
    return this.search.project(query$);
  }
}
```

## Dynamic combined stream

In case if you need cache entities queried by id

```typescript
@Injectable({
  providedIn: "root",
})
export class ProductsStreamService {
  private readonly productsApi = inject(ProductsApiService);

  // one shared stream per id, bounded, entries in use are never evicted
  private readonly productById = statefulObservableFactory({
    loader: (id: number) => this.productsApi.getProduct$(id),
    cacheSize: 200, // a loaded product is kept while it is in the factory
  });

  public getStreamById(id: number) {
    return this.productById.get(id);
  }

  // Product[] in the order of the ids; an id that stays in the list keeps its load
  public getCombinedStreamByIds(ids$: Observable<readonly number[]>) {
    return this.productById.projectMany(ids$);
  }
}
```

`getCombinedStreamByIds` follows the ids as they change, so call it once (in a field), not from a template expression. A hand-written `{ [id]: stream }` map works too, but it has no eviction and no `reset`. See [Factory](#factory-statefulobservablefactory) below for the details.

## Batched requests by id

In case if the backend loads many entities in one request

```typescript
@Injectable({
  providedIn: "root",
})
export class ProductsStreamService {
  private readonly productsApi = inject(ProductsApiService);

  // ids requested within 10 ms go to the backend in one request
  private readonly productById = statefulObservableBatchFactory({
    loader: (ids: readonly number[]) => this.productsApi.getProducts$(ids),
    idOf: (product) => product.id,
    batchTime: 10,
    maxBatchSize: 100,
  });

  public getStreamById(id: number) {
    return this.productById.get(id);
  }
}
```

A list that renders one component per product makes one request for all of them. An id the response leaves out shows an error for that product only. If the backend returns a map of id to entity, turn it into a list in the loader: `map((byId) => Object.values(byId))`.

## Entity of the shown key

A component that shows one entity by an id input projects the token's factory with its own key:

```typescript
@Component({
  selector: "app-customer-tier",
  template: `
    <app-stateful-container [stream]="tier">
      {{ tier.value$ | async }}
    </app-stateful-container>
  `,
})
export class CustomerTierComponent {
  public readonly customerId = input.required<number>();

  protected readonly tier = inject(TIER_BY_CUSTOMER)
    .project(toObservable(this.customerId))
    .pipeValue(map((entry) => entry.tier));
}
```

Every component that shows the same id reads the same entry: one request, one state, and `reload()` on any of them reloads it for all. A batch factory works the same way, so a list of rows with one such component each makes one batched request. Use `projectMany` for a list of ids in one stream, and `get(id)` when code outside the view needs the entry (a write that reloads it).

## Smart cache

In case if you need cache filtered lists of entities

```typescript
@Injectable({
  providedIn: "root",
})
export class ProductsStreamService {
  private readonly productsApi = inject(ProductsApiService);
  private readonly loggedIn$ = inject(EventsService).loggedIn$;

  private readonly productsByFilters = statefulObservableFactory({
    loader: (filters: FiltersObject) => this.productsApi.searchProducts$(filters),
    // the key is encoded as JSON, so equal filter objects share one stream
    cacheKey: (filters) => [filters.status, filters.role, filters.page],
    // queries can contain private data: logging out drops every cached query
    active: this.loggedIn$,
  });

  public getStream(filters: FiltersObject) {
    return this.productsByFilters
      .get(filters)
      .pipeError(map(() => `Can't fetch products`));
  }
}
```

List the filter fields in `cacheKey` explicitly: object keys in a different order would otherwise be different keys. `getStream` pipes on every call, so call it once per filter change rather than from a template expression.

## Result cache (`cacheKey`, `cacheSize`)

Without a cache, switching the input back to a value you already loaded repeats the request. With `cacheKey`, successful results are kept per key and served again.

**Before** (by hand):

```typescript
private readonly cache = new Map<number, Client>();

readonly client$ = this.clientId$.pipe(
  switchMap((id) => {
    const hit = this.cache.get(id);
    if (hit) return of(hit);
    return this.api.getClient(id).pipe(tap((c) => this.cache.set(id, c)));
  }),
  // ...plus loading and error handling, plus eviction
);
```

**After:**

```typescript
readonly client$ = statefulObservable({
  input: this.clientId$,
  loader: (id) => this.api.getClient(id),
  cacheKey: (id) => [id], // the array is encoded as JSON to form the key
  cacheSize: 10,          // optional, default 42
});
```

What happens when the id goes `1`, `2`, `1` (observed with a loader that counts its calls):

| Step | Loader called? | Value emitted |
| --- | --- | --- |
| `1` | yes | result for 1 |
| `2` | yes | result for 2 |
| `1` again | **no**, served from the cache | result for 1 |

A key can have several parts, which is how a filtered, paginated table is cached:

```typescript
readonly page$ = statefulObservable({
  input: this.query$, // { status, role, page }
  loader: (q) => this.api.search(q),
  cacheKey: (q) => [q.status, q.role, q.page],
  cacheSize: 20,
});
```

Details worth knowing:

- **No `cacheKey` means no caching.** The default key is empty, and an empty key skips the cache. Returning an empty array for some inputs skips it for those inputs only.
- **Only successful results are cached.** An error is not stored, so a retry really calls the loader again.
- **Falsy results are cached too.**
- **The key is the array encoded as JSON.** Types and part boundaries are kept apart, and an object part is keyed by its content. Parts must be JSON-serializable (no cycles). Only an empty array skips caching; `[undefined]`, `[null]` and `[""]` are keys like any other.
- **Eviction is least-recently-used.** A hit moves the entry to the newest position. With `cacheSize: 2` and the sequence `1, 2, 1, 3`, key `2` is the one evicted, and asking for `2` again calls the loader.
- **A hit is not pending.** It is served synchronously, so it emits the value without a loading event, and `pending$` only emits `false`.
- **If the loader emits more than once**, the last emitted value is what gets cached.
- **The cache belongs to one stream instance.** Two `statefulObservable` instances do not share results. To share across components, share the stream (a token or service) or use the [factory](#factory-statefulobservablefactory).
- **`reload()` empties the cache** of that stream and fetches the current input again.
- **Re-emitting an input with the same key does not refetch.** It is served from the cache. Use `reload()` or a different key to force a request. This matters for update actions pushed through the input: give them a key that cannot hit the cache, or no key at all.
- **There is no expiry, and the result cache is not released when subscribers leave.** Two things are easy to mix up. The stream's shared *last event* (what a late subscriber receives) is released when the last subscriber leaves, because of `refCount`. The *result cache* is separate and stays for as long as the stream object exists: in a probe with the default `refCount`, unsubscribing everyone and subscribing again did not call the loader a second time (the same with `refCount: false`). To drop results, call `reload()` (which empties the cache but also fetches again) or drop the whole stream, for example with the factory's `reset`, or let it go inactive (see [Active and inactive state](./02_robustness.md#active-and-inactive-state-active)), which clears it. A time-limited cache is composed with RxJS; see [compare.md](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/compare.md), "Caching strategies compose with RxJS".

## Factory (`statefulObservableFactory`)

The problem it targets: **a list refers to related entities by id, and the backend cannot join them.** A table of orders has a `customerId` per row, a list of tasks has an `assigneeId`, and each row should show the related entity's name or avatar. Rendering that costs either many requests or complex mechanics. By hand it usually becomes a pre-fetch that collects the ids of the page, requests them, builds a lookup map, and re-does all of it when the page, the sorting or the filters change.

The factory makes the lookup a property of the cell. A cell asks for the entity by id, and the factory returns **one stream per id**, shared by every cell that asks for the same id.

**Before** (by hand): collect the ids, fetch, map, keep the map in sync with the list.

```typescript
readonly rows$ = this.query$.pipe(switchMap((q) => this.api.orders(q)));

readonly customersById$ = this.rows$.pipe(
  map((rows) => [...new Set(rows.map((r) => r.customerId))]),
  switchMap((ids) => forkJoin(ids.map((id) => this.api.customer(id))).pipe(
    map((customers) => new Map(customers.map((c) => [c.id, c]))),
  )),
  // ...plus pending and error handling per customer, plus caching across pages
);
```

**After:**

```typescript
@Injectable({ providedIn: "root" })
export class CustomersLookup {
  private readonly api = inject(CustomersApi);

  private readonly byId = statefulObservableFactory({
    loader: (id: number) => this.api.customer(id),
    cacheSize: 200,   // how many customers to keep; default 42
  });

  customer(id: number) {
    return this.byId.get(id);
  }
}
```

```typescript
// in the table component
protected readonly customers = inject(CustomersLookup);
```

```html
@for (row of rows(); track row.id) {
  <tr>
    <td>{{ row.id }}</td>
    <td>
      <!-- the same id returns the same stream, so asking per row is cheap -->
      @let customer = customers.customer(row.customerId);
      <app-stateful-block [stream]="customer">
        {{ (customer | async)?.name }}
      </app-stateful-block>
    </td>
  </tr>
}
```

What this gives (observed with 100 rows over 5 distinct ids):

| Situation | Result |
| --- | --- |
| `get(id)` for rows that nobody renders | no request (the stream is lazy) |
| 100 cells rendered, 5 distinct ids | 5 requests, one per id, however many cells show it |
| Page changes and the same ids come back | no new requests for the ids that had loaded, served synchronously, without loading |
| Page changes before some ids have loaded | those requests are cancelled, and the ids load again when they come back |
| One id fails | only the cells with that id show an error; the other cells are unaffected |
| `get(id).reload()` for the failed id | one request; every cell with that id recovers |

Each cell has its own pending and error state through the same stateful handle, so a slow or failed lookup never blocks the table.

Details worth knowing:

- **There is still one request per distinct id.** The factory deduplicates and caches; it does not batch. If the backend has a bulk endpoint ("customers by ids"), use `statefulObservableBatchFactory`: the same API, with a loader that takes the ids requested within a short window and returns a list of entities.
- **A loaded id is kept, a loading one is cancelled.** An entry keeps the value of its last load that completed and serves it to the next cell without a request. With the default `refCount: true` a load still in flight is cancelled when the last cell leaves (a microtask later, so a request that completes in the same callback still counts). Errors are not kept. A kept value is dropped by `reload()`, by `active: false` and when the entry leaves the factory. See the [ADR](https://github.com/earthdmitriy/stateful-observable/blob/main/docs/adr.md#keep-settled-values-in-factory-entries).
- **`refCount: false` keeps the loader connected.** A load in flight runs to the end with nobody watching, and a streaming loader keeps emitting; use it for live streams, prefetching, or work that must finish. Either way `cacheSize` bounds the entries: entries beyond it are evicted, least recently used first, skipping entries that still have consumers. An evicted or reset entry is ended: its loader and `active` are unsubscribed.
- **Eviction skips entries that have consumers.** A stream in use is never duplicated by eviction; while more than `cacheSize` entries are in use, the cache holds them all and shrinks back as consumers leave. A new entry is also kept for one tick (until the next microtask), so a burst of `get` calls in one render pass cannot evict an entry before its cell subscribes. An entry that is never subscribed becomes evictable after that tick.
- **Staleness is yours to manage.** There is no expiry, so a kept customer stays until it is evicted, reset or reloaded. `reload()` on the factory reloads every cached entry, which is a lot after a long list; reload single ids with `get(id).reload()` when only some changed.
- **Two different caches.** The result cache (`cacheKey` inside `statefulObservable`) stores the responses of one stream for different inputs. The factory stores whole streams, one per key (`get`), and `project` follows an input stream over those same entries. Use the first for one stream whose input changes (a form), the second for many streams addressed by key (the entities a list refers to).
- **The key defaults to the input itself, encoded as JSON.** An object input is keyed by its content, so equal objects built separately share a stream and different ones do not. Field order matters (`{ a, b }` and `{ b, a }` are different keys), so for objects a `cacheKey: (input) => [input.id]` is still the safer choice.

The API:

| Member | Does |
| --- | --- |
| `get(input)` | returns the stream for that key, creating it on first use; the same key returns the same instance |
| `project(input$, { key?, combine? })` | a stream that follows an input observable and shows, for each emitted value, the same entry `get(value)` returns; `key` and `combine(response, value)` work as for `projectMany` |
| `projectMany(ids$, { key?, combine? })` | a stream that follows an observable of lists and shows the entries of each list combined, as `Response[]` in input order or as `combine(responses, items)` |
| `reload()` | calls `reload()` on every cached stream; streams made with `project` show these entries, so they reload with them |
| `reset(true)` | completes all cached streams (their subscribers receive `complete`) and empties the cache, so the next `get` creates a new instance for every key |
| `reset(false)` | drops only entries that have no subscribers; an entry with a live subscriber is kept. Consumers are counted, not source subscriptions, so this also works with `refCount: false`. A stream made with `project` that shows an entry counts as its consumer |

### Another use: an input stream over the factory's entries

 `project(input$)` is for a key that changes over time (a selected id, a search query) and should be backed by the same entries as `get`. Each value the input emits is keyed with the factory's `cacheKey` and resolved to `get(value)`, so a projection and a `get` of the same key show **one entry**: one request, one state.

```typescript
@Injectable({ providedIn: "root" })
export class SearchService {
  private readonly search = statefulObservableFactory({
    loader: (query: string) => this.api.search(query),
    cacheSize: 100, // a loaded query is kept while it is in the factory
  });

  // each component makes its own projection; a query shown by one is the same entry for the others
  results(query$: Observable<string>) {
    return this.search.project(query$);
  }
}
```

```typescript
const a = factory.project(new BehaviorSubject("x"));
const b = factory.project(new BehaviorSubject("x"));
const c = factory.get("x");

// one request for "x"; reload() on a, b or c reloads the entry, and all three show the new value
a.reload();
```

- **Projections are separate streams, entries are shared.** `a !== b`, because a projection follows its input and can move to another key later, which one object could not do for two inputs. What is shared is the entry behind them. `get(x) === get(x)` as before.
- **`reload()` on a projection** reloads the entry it currently shows, and so reaches every other reference to that entry. Before the input has emitted it does nothing.
- **How long a key is kept follows the entry**, as for `get`: a key that has loaded is served again without a request while it stays in the factory (`cacheSize`). Switching a projection to another key releases the previous entry, which cancels its load if it was still in flight (with the default `refCount: true`).
- **A repeated key that is still kept** is served synchronously, with no loading event.
- **The key of an input is encoded like for `get`.** An empty `cacheKey` array is a key like any other here (all such inputs share one entry), unlike on `statefulObservable`, where it skips caching.
- **`factory.reload()` and `factory.reset()`** act on the entries, so projections reload, or release, with them. `reset(true)` also completes the streams made with `project`.
- **`active` and `mapOperator`** of the factory apply: `active` through the entries, `mapOperator` for switching between them (default `switchMap`).
- **Errors** of one input (a failed load, or a throwing `cacheKey`) become an error event for that input, and the projection keeps following its input. Subscribing to `error$` on the projection silences the unhandled-error log of the entry it shows.

### Another use: a list of ids to one combined stream

The same factory also answers "an aggregate refers to several entities, give me all of them":

```typescript
@Injectable({ providedIn: "root" })
export class ProductsService {
  private readonly byId = statefulObservableFactory({
    loader: (id: number) => this.api.getProduct$(id),
    cacheSize: 100,
  });

  // Product[] in the same order as the ids, following the ids as they change
  products(ids$: Observable<readonly number[]>) {
    return this.byId.projectMany(ids$);
  }

  onLogout() {
    this.byId.reset(true);      // complete and drop everything
  }
}
```

 `projectMany(ids$)` resolves every list the input emits to the entries of `get` and combines them as `combineStatefulObservables` does. The list is the consumer, not each cell, so one handle covers the whole aggregate.

- **State follows the combination's rules.** The stream is pending while any product loads, so a list that gains one id shows loading until that id arrives, and the error is a list of `error | false`, one per id. `reload({ onlyFailed: true })` retries only the failed products, and `reload({ path: [i] })` the product at position `i`.
- **Entries are shared.** Duplicates in a list and the same id shown through `get` or `project` are one entry and one request. With `statefulObservableBatchFactory` the ids of a list go out in one batch.
- **Changing the list keeps what stays.** The entries of a new list are subscribed before the previous ones are released, so an id in both lists keeps its load in flight: no second request, and no second batch. Ids that left the list are released as for `get`: a load in flight is cancelled, a loaded value is kept.
- **An equal list is skipped.** A list with the same keys in the same order emits nothing new; a reordered one emits the new order.
- **An empty list** emits `[]` at once, without loading.
- **`mapOperator` is not used;** switching lists always works as described above.

#### Lists of records: `key` and `combine`

Both options are optional. When the items are records rather than inputs, `key` selects the input of an item (and is then required by the types). `combine(responses, items)` computes the value from the responses and the list they were loaded for:

```typescript
export class CartTotalComponent {
  public readonly lines = input.required<CartLine[]>();
  private readonly prices = inject(CURRENT_PRICE); // a factory by sku

  protected readonly total = this.prices.projectMany(toObservable(this.lines), {
    key: (line) => line.sku,
    combine: (prices, lines) =>
      lines.reduce((sum, line, i) => sum + line.qty * prices[i].price, 0),
  });
}
```

Combining the prices with `lines$` afterwards (`combineLatest`, `withLatestFrom`) would read the same source through two paths, one of them async: when the skus change, one path has the new lines while the other still has the old prices, and for a moment the total mixes them. Here `combine` only sees responses together with the list they were loaded for:

- **Other keys** (a sku added, removed or moved): the new list is loaded as above and shows loading until its entries arrive, never a value made of the previous list's responses.
- **Same keys, other items** (only `qty` changed): nothing loads and there is no loading state; `combine` runs again with the new items and the responses it already has.
- **A throw in `combine`** is an error event; the next list recovers from it.
- **An empty list** calls `combine([], items)`.

`project(value$, { key, combine })` does the same for one value: `combine(response, value)`, no request and no loading when only the data outside the key changes, and loading when the key changes.

`combineStatefulObservables(ids.map((id) => byId.get(id)), (products) => products)` works too for a fixed list, but it builds a new combined stream on every call, so it has to be called once per list of ids (in a field, or when the ids change), not from a template expression.
