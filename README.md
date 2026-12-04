# Elysia Prometheus Plugin

A lightweight plugin for [Elysia](https://elysiajs.com/) that exposes HTTP metrics for Prometheus using [`prom-client`](https://github.com/siimon/prom-client). Automatically tracks request count, duration, method, status code, and more — with support for custom labels.

## Features

- ✅ Exposes `/metrics` endpoint (configurable)
- 📊 Collects request duration and total request count
- 🏷 Supports static and dynamic labels
- 🧠 Route normalization for consistent metric names
- 🪝 Integrates with `derive` and `onAfterHandle` lifecycle hooks

## Installation

```bash
bun install elysia-prometheus
```

## Usage

```ts
import { sleep } from 'bun'
import { Elysia, error } from 'elysia'
import prometheusPlugin from 'elysia-prometheus'

const app = new Elysia()
	.use(
		prometheusPlugin({
			metricsPath: '/metrics',
			staticLabels: { service: 'my-app' },
			dynamicLabels: {
				userAgent: (ctx) =>
					ctx.request.headers.get('user-agent') ?? 'unknown'
			}
		})
	)
	.get('/', () => 'GET /')
	.post('/', () => 'POST /')
	.get('/delay', () => {
		sleep(1000)
		return 'GET /delay'
	})
	.get('/error/:code', ({ params }) => {
		return error(Number.parseInt(params.code))
	})
	.listen(3000)
```

## Metrics Exposed

- `http_requests_total` — Counter of total HTTP requests

- `http_request_duration_seconds` — Histogram of request durations

- `http_request_lifecycle_duration_seconds` — Histogram of time spent in each lifecycle step, only with `lifecycleMetrics: true`. See [Lifecycle Metrics](#lifecycle-metrics)

### Default Labels

- `method` – HTTP method (`GET`, `POST`, etc.)

- `path` – Normalized route path (e.g., `/users/:id`)

- `status` – HTTP status code (`200`, `404`, etc.)

With Elysia’s default AOT mode, the status label comes from the final HTTP response. With `aot: false`, Elysia can run its after-response hook before an asynchronous error handler completes, so its status label may differ from the response.

### Custom Labels

- `staticLabels`: Adds the same label value for every request

- `dynamicLabels`: Functions that extract values from each request context

## Plugin Options

| Option             | Type                                       | Default                            | Description                                                                      |
| ------------------ | ------------------------------------------ | ---------------------------------- | -------------------------------------------------------------------------------- |
| `metricsPath`      | `string`                                   | `"/metrics"`                       | URL path to expose metrics                                                       |
| `durationBuckets`  | `number[]`                                 | `[0.003, 0.03, 0.1, 0.3, 1.5, 10]` | Histogram buckets for request duration                                           |
| `staticLabels`     | `Record<string, string>`                   | `{}`                               | Static labels added to all metrics                                               |
| `dynamicLabels`    | `Record<string, (ctx: Context) => string>` | `{}`                               | Dynamic labels based on request context                                          |
| `useRoutePath`     | `boolean`                                  | `true`                             | Use route pattern instead of raw URL (e.g. `/users/:id` instead of `/users/123`) |
| `lifecycleMetrics` | `boolean`                                  | `false`                            | Record time per lifecycle step (`beforeHandle`, `handle`, ...)                   |

> ⚠️ Label names `method`, `path`, and `status` are reserved and cannot be overridden. With `lifecycleMetrics: true`, `event` is reserved too.

## Lifecycle Metrics

`http_request_duration_seconds` tells you a route is slow. `lifecycleMetrics: true` tells you which part of it is slow, using Elysia's [`.trace()`](https://elysiajs.com/patterns/trace):

```ts
new Elysia().use(prometheusPlugin({ lifecycleMetrics: true }))
```

```
http_request_lifecycle_duration_seconds_sum{method="GET",path="/users/:id",event="beforeHandle"} 0.0061
http_request_lifecycle_duration_seconds_sum{method="GET",path="/users/:id",event="handle"} 0.000003
```

Here the auth check in `beforeHandle` takes the time, not the handler. `handle` is always recorded; other steps only when the route has hooks for them. Labels are `method`, `path`, `event` and your `staticLabels`. Dynamic labels are not applied.

Average time per step, for a Grafana panel:

```promql
sum by (path, event) (rate(http_request_lifecycle_duration_seconds_sum[5m]))
  / sum by (path, event) (rate(http_request_lifecycle_duration_seconds_count[5m]))
```

It is off by default because `.trace()` is expensive. On a handler that does nothing (autocannon, 50 connections, Bun 1.4.4), throughput went from 116,919 req/s with the plugin alone to 76,804 req/s with `lifecycleMetrics: true`. A handler that waits on a database loses much less. Turn it on in staging, or in production when you are tracking down a slow route.

Known limits:

- Lifecycle timing requires Elysia’s default AOT mode. Elysia does not run `.trace()` callbacks with `aot: false`.
- When `beforeHandle` returns early (for example a 401), Elysia's trace still reports a `handle` step of about 0 ms, though the handler did not run.
- Body parsing without a custom parser has no hook, so it does not show up as a `parse` step.

## Route Normalization

The plugin automatically normalizes paths like:

```
/users/123/orders/456 → /users/:id/orders/:id
```

This prevents metric explosion from unique IDs in URLs.

## License

MIT

## Contributing

If you want to add or improve the library or its documentation, make a pull request to this repository. Please use [bun](https://bun.sh) and format js and ts code with [prettier](https://prettier.io/) to make everything look nice.
