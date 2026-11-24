# Recipes

Application patterns with code, in reading order:

1. [Baseline](./01_baseline.md): installation, creating a stream, binding its states in a template, deriving, combining, sharing data in a token or a service, where a source lives, unit tests.
2. [Robustness](./02_robustness.md): typed errors, retrying part of a combined stream, dropping user data at logout, and `active` in detail.
3. [Request optimization](./03_request_optimization.md): form projections without extra requests, one stream per id, batching, the result cache and the factory in detail.
4. [Writes and live data](./04_writes.md): saving, refreshing what a write changed, polling.
5. [Connection and DTO](./05_connection_and_dto.md): a stream whose source is chosen at runtime, and a serializable form of the events.

The full API is in [API reference and internals](../api.md); behaviour that differs from plain RxJS is in [Border cases](../border_cases.md).
