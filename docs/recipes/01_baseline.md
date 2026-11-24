# Baseline

**Baseline** · [Robustness](./02_robustness.md) · [Request optimization](./03_request_optimization.md) · [Writes and live data](./04_writes.md) · [Connection and DTO](./05_connection_and_dto.md)

Everyday use: creating a stream, binding its states, deriving, combining and sharing data. The samples use Angular for context (`inject`, services, templates); the library itself only depends on RxJS.

## Installation

```bash
npm install @rx-evo/stateful-observable
```

## Usage

### Importing the library

```typescript
import {
  statefulObservable,
  statefulObservableBatchFactory,
  statefulObservableFactory,
  statefulConnection,
  combineStatefulObservables,
} from "@rx-evo/stateful-observable";
```

### Creating a stream

```typescript
private readonly stream = statefulObservable({
  loader: () => this.apiService.fetchSomething(),
});
```

### Creating a Stream with all parameters

```typescript
private readonly stream = statefulObservable({
  input: someStream$, // any Observable
  loader: (input) => this.apiService.fetchSomething(input),
  mapOperator: concatMap, // by default switchMap
  cacheKey: (input) => [input.id], // JSON-serializable parts; [] skips caching
  cacheSize: 100, // by default 42
  active: this.auth.loggedIn$, // Observable<boolean>; false = inactive, caches cleared
  refCount: false, // by default true; false keeps the stream without subscribers
  name: "something", // used in logs, error messages and reload({ where })
  meta: { area: "something" }, // any metadata, readable as stream.meta
  log: (event, name, index) => console.debug(name, index, event), // every event
});
```

A `true` from `active` while it is already `true` is a switch to another session (another user without a logout in between). It works as a `false` followed by a `true`: the stream goes inactive, its result cache is dropped, and it loads again for the current input. An input that does not replay (a plain `Subject`) waits for its next value, as after a logout.

### Shorthands

```typescript
private readonly stream = statefulObservable(someStream$);
// similar to
private readonly stream = statefulObservable({
  input: someStream$,
});
```

```typescript
private readonly stream = statefulObservable(
  () => this.apiService.fetchSomething()
);
// similar to
private readonly stream = statefulObservable({
  loader: () => this.apiService.fetchSomething(),
});
```

## Stateful request in component

### Wrapping request

```typescript
protected readonly stream = statefulObservable({
  loader: () => this.apiService.fetchSomething(),
});
```

### Unwrapping states in template

With spinner

```html
<div [class.withSpinner]="stream.pending$ | async">
  @if (stream.error$ | async) {
    <app-generic-error text="Failed to load"></app-generic-error>
  } @else {
    <app-data-widget [displayData]="stream.value$ | async"></app-data-widget>
  }
</div>
```

With skeleton

```html
@if (stream.pending$ | async) {
  <app-skeleton></app-skeleton>
} @else { 
  @if (stream.error$ | async) {
    <app-generic-error text="Failed to load" (reload)="stream.reload()"></app-generic-error>
  } @else {
    <app-data-widget [displayData]="stream.value$ | async"></app-data-widget>
  } 
}
```

Read data from `stream.value$`, not from `stream | async`: the stream itself also delivers its error events, and the `async` pipe reports each of them to Angular's `ErrorHandler`. Leave errors to `error$` (or to the container below).

Recommended way - stateful container
```html
<app-stateful-container
  [pending]="stream.pending$ | async"
  [error]="stream.error$ | async"
  (reload)="stream.reload()"
>
  @if (stream.value$ | async; as data) {
    <app-data-widget [displayData]="data"></app-data-widget>
  }
</app-stateful-container>
```
Or
```html
<app-stateful-container
  [stream]="stream"
>
  @if (stream.value$ | async; as data) {
    <app-data-widget [displayData]="data"></app-data-widget>
  }
</app-stateful-container>
```
If it's ok for you to bind component to statefulObservable

It's template
```html
<div [class.withSpinner]="pending()">
  @if (error()) {
    <app-generic-error (reload)="reload.emit()"></app-generic-error>
  } @else {
    <ng-content></ng-content>
  }
</div>
```
Stateful container should merge your default loading indicator and error view. Here is only generic implementation because everyone use own loading indicator and own error-handling views (if they exist, of course).

In UI, it is the most boilerplate-free way to handle loading and error states.

It is lazy
```typescript
protected readonly showData = signal(false);
```

```html
@if (showData()) {
  @if (stream.pending$ | async) {
    <app-skeleton></app-skeleton>
  } @else { 
    @if (stream.error$ | async) {
      <app-generic-error text="Failed to load"></app-generic-error>
    } @else {
      <app-data-widget [displayData]="stream.value$ | async"></app-data-widget>
    } 
  } 
}
```

Stream won't be materialized until showData() becomes true

## Mapping rx stream to request

```typescript
public readonly clientId = input<number>();
private readonly clientId$ = toObservable(clientId);
// or if you're not on signals yet
@Input() public set clientId(value: number) {
  this.clientId$.next(value);
}
private readonly clientId$ = new ReplaySubject<number>(1);
// or with forms
protected readonly clientIdCtrl = this.fb.control<number | null>(null, [
  Validators.required,
]);
// no debounce and filtering to shorten example
private readonly clientId$ = this.clientIdCtrl.valueChanges;

protected readonly stream = statefulObservable({
  input: this.clientId$,
  loader: (clientId) => this.apiService.fetchClient(clientId),
});
```

With spinner

```html
<div [class.withSpinner]="stream.pending$ | async">
  @if (stream.error$ | async) {
    <app-generic-error text="Failed to load client"></app-generic-error>
  } @else {
    <app-client-info [client]="stream.value$ | async"></app-client-info>
  }
</div>
```

## Shared data in token (recommended way)

One source, one `InjectionToken`: no class around it, nothing to call but the stream itself.

```typescript
export const PRODUCTS = new InjectionToken("products", {
  providedIn: "root",
  factory: () => {
    const productsApi = inject(ProductsApiService);
    return statefulObservable({
      loader: () => productsApi.allProducts$(),
      name: "products",
      refCount: false, // keep the catalog for the app's lifetime
    }).pipeValue(map((response) => response.data));
  },
});
```

```typescript
// in any component
protected readonly products = inject(PRODUCTS);
```

The stream already has everything a service would wrap around it: `value$`, `pending$`, `error$` and `reload()`. Any component can read it, and a write anywhere can reload it, without a shared service that holds everything. A factory goes into a token the same way, one token per entity (see [Session: dropping user data on logout](./02_robustness.md#session-dropping-user-data-on-logout) and [Where a source lives](#where-a-source-lives)).

## Shared data in service

In most cases a token is enough: each token is one node of the graph, and nothing needs to be added around it. A service is the usual alternative when tokens are unfamiliar to your team, or when your framework has no way to expose a node by itself.

```typescript
@Injectable({
  providedIn: "root",
})
export class ProductsStreamService {
  private readonly productsApi = inject(ProductsApiService);

  public readonly stream = statefulObservable({
    loader: () => this.productsApi.allProducts$(),
    name: "products",
    refCount: false, // keep the catalog for the app's lifetime
  }).pipeValue(map((response) => response.data));

  // public method to trigger re-fetch
  public reload() {
    this.stream.reload();
  }
}
```

Every stateful observable is already shared: subscribers of one node get one request. With the default `refCount: true` the stream is released when its last subscriber leaves and fetched again on the next one; `refCount: false` keeps it. An operator in `.pipe(...)` can decide the lifetime instead: the node stays connected for as long as the operators hold on to it. That is the way to express other strategies, for example keeping the catalog for a minute after the last subscriber leaves:

```typescript
public readonly stream = statefulObservable({
  loader: () => this.productsApi.allProducts$(),
}).pipe(share({ resetOnRefCountZero: () => timer(60_000) }));
```

## Where a source lives

- **A server entity addressed by an id** (a customer, an order, a cart) is a factory in its own `InjectionToken`, one token per entity, as `ORDERS_BY_CUSTOMER` above. Any component can read it, and a write anywhere can reload it, without a shared service that holds everything.
- **A source keyed by UI state** (a list's query, a search text) is a stateful source of the component that owns that state: `statefulObservable({ input: toObservable(this.query), loader, cacheKey })`.
- **UI state itself** (the selected item, the open tab or panel, an edit mode) lives in components: ids go down as inputs, events go up as outputs. Do not move it into root tokens with a service that writes them; that is global mutable state with a hand-written dispatcher, and it needs manual resets that destroying the component gives for free. A display preference that must survive navigation (the last open tab) is the exception: one root signal, reset on logout.

How many components read a source today decides nothing: the same kind of data should be held the same way.

## Combining data from streams

```typescript
public readonly clientId = input<number>();

private readonly bucketApi = inject(BucketApiService);
private readonly productsStream = inject(ProductsStreamService).stream;

private readonly bucketStream = statefulObservable({
  input: toObservable(this.clientId),
  loader: (clientId) => this.bucketApi.getClientBucket$(clientId),
});

protected readonly populatedBucketStream = combineStatefulObservables(
  [this.bucketStream, this.productsStream],
  ([bucket, products]) => prepareBucket(bucket, products)
);
```

With spinner

```html
<div [class.withSpinner]="populatedBucketStream.pending$ | async">
  @if (populatedBucketStream.error$ | async) {
    <app-generic-error text="Failed to load"></app-generic-error>
  } @else {
    <app-bucket [data]="populatedBucketStream.value$ | async"></app-bucket>
  }
</div>
```

## Nested streams

```typescript
public readonly clientId = input<number>();

private readonly bucketApi = inject(BucketApiService);
private readonly productApi = inject(ProductApiService);
private readonly productsStream = inject(ProductsStreamService).stream;

protected readonly bucketStream = statefulObservable({
  input: toObservable(this.clientId),
  loader: (clientId) => this.bucketApi.getClientBucket$(clientId),
}).pipeValue(map((response) =>
  response.products.map((productInBucket) => ({
    shortProduct: productInBucket,
    expanded: signal(false),
    productDetailsStream: statefulObservable({
      loader: () => this.productApi.getProduct$(productInBucket.productId),
    }),
  }))
));
```

Unwrapping in template

```html
<div [class.withSpinner]="bucketStream.pending$ | async">
  @if (bucketStream.error$ | async) {
    <app-generic-error text="Failed to load bucket"></app-generic-error>
  } @else { 
    @for (product of bucketStream.value$ | async; track product.shortProduct.productId) {
      <div>
        <app-short-product-info
          [product]="product.shortProduct"
        ></app-short-product-info>
      </div>
      <div>
        <button (click)="toggleExpand(product)">Toggle details</button>
      </div>
      @if (product.expanded()) {
        <div [class.withSpinner]="product.productDetailsStream.pending$ | async">
          ...
        </div>
      }
    } 
  }
</div>
```

A stream declared inside another stream may look unusual, but it has no real drawbacks compared with a stream declared on the component (`this.*`): it is lazy as well, so a product's details load only when the row is expanded, and it is released with the view that reads it.

For efficiency, look the details up in a factory instead of creating a stream per row: rows that show the same product share one request, details already loaded are served again when the bucket reloads, and a batch factory loads the expanded rows in one call. See [Entity of the shown key](./03_request_optimization.md#entity-of-the-shown-key) and [Factory](./03_request_optimization.md#factory-statefulobservablefactory).

## Unit tests

Use statefulObservable with mock data in loader

```typescript
describe("SomeService", () => {
  let service: SomeService;

  const createService = createServiceFactory({
    service: SomeService,
    providers: [
      {
        provide: StreamService,
        useValue: {
          stream: statefulObservable({
            loader: () => of([1, 2, 3, 4, 5]),
          }),
        },
      },
    ],
  });
});
```

A token is mocked the same way, with a stream in its place:

```typescript
describe("ProductsComponent", () => {
  const createComponent = createComponentFactory({
    component: ProductsComponent,
    providers: [
      {
        provide: PRODUCTS,
        useValue: statefulObservable({
          loader: () => of([{ id: 1, title: "Product" }]),
        }),
      },
    ],
  });
});
```

To test the error view, let the loader fail: `loader: () => throwError(() => new Error("offline"))`.

**Good practice: a mock next to each token.** Put a mock provider in a `*.mock.ts` file beside the token. Every consumer derived from that token (a component, another token that combines it) can then be tested with one line, and the mock data lives in one place:

```typescript
// products.token.mock.ts, next to products.token.ts
export const provideProductsMock = (
  products: readonly Product[] = [{ id: 1, title: "Product" }],
) => ({
  provide: PRODUCTS,
  useValue: statefulObservable({ loader: () => of(products) }),
});
```

```typescript
const createComponent = createComponentFactory({
  component: ProductsComponent,
  providers: [provideProductsMock()],
});
```
