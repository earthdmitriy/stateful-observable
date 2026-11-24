# Stateful Observable Recipes

The recipes moved to [docs/recipes/](./recipes/README.md), split by topic:

| Section | Now in |
| --- | --- |
| Installation, Usage, Stateful request in component, Mapping rx stream to request, Shared data in service, Where a source lives, Combining data from streams, Nested streams, Unit tests | [Baseline](./recipes/01_baseline.md) |
| Handling separate error types, Retrying part of a combined stream, Session: dropping user data on logout | [Robustness](./recipes/02_robustness.md) |
| Form projection without extra requests, Form projection over shared entries, Dynamic combined stream, Batched requests by id, Entity of the shown key, Smart cache | [Request optimization](./recipes/03_request_optimization.md) |
| Putting UPDATE result into stream, Refreshing what a write changed, Polling the shown entry | [Writes and live data](./recipes/04_writes.md) |
| Dynamic source switching | [Connection and DTO](./recipes/05_connection_and_dto.md) |
