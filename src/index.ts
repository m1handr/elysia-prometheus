import { Elysia, StatusMap, type Context, type TraceEvent } from 'elysia'
import {
	collectDefaultMetrics,
	Counter,
	Histogram,
	Registry,
	type CounterConfiguration,
	type HistogramConfiguration
} from 'prom-client'

interface PluginOptions {
	metricsPath: string
	durationBuckets: number[]
	staticLabels: Record<string, string>
	dynamicLabels: Record<string, (ctx: Context) => string>
	useRoutePath: boolean
	lifecycleMetrics: boolean
}

interface UserPluginOptions extends Partial<PluginOptions> {}

const DEFAULT_OPTIONS: PluginOptions = {
	metricsPath: '/metrics',
	durationBuckets: [0.003, 0.03, 0.1, 0.3, 1.5, 10],
	staticLabels: {},
	dynamicLabels: {},
	useRoutePath: true,
	lifecycleMetrics: false
}

export default (userOptions: UserPluginOptions = {}) => {
	const opts: PluginOptions = { ...DEFAULT_OPTIONS, ...userOptions }

	const register = new Registry()
	collectDefaultMetrics({ register })

	const reservedLabels = new Set(['method', 'path', 'status'])
	if (opts.lifecycleMetrics) reservedLabels.add('event')
	const allLabels = { ...opts.staticLabels, ...opts.dynamicLabels }

	for (const label of Object.keys(allLabels)) {
		if (reservedLabels.has(label)) {
			throw new Error(`Label '${label}' is reserved`)
		}
	}

	const labelNames = [
		'method',
		'path',
		'status',
		...Object.keys(opts.staticLabels),
		...Object.keys(opts.dynamicLabels)
	]

	const httpRequestCounter = new Counter({
		name: 'http_requests_total',
		help: 'Total HTTP requests count',
		labelNames,
		registers: [register]
	} satisfies CounterConfiguration<string>)

	const httpRequestDuration = new Histogram({
		name: 'http_request_duration_seconds',
		help: 'HTTP request duration in seconds',
		labelNames,
		buckets: opts.durationBuckets,
		registers: [register]
	} satisfies HistogramConfiguration<string>)

	function getStatusCode(ctx: any): string {
		const response = ctx.responseValue ?? ctx.response
		if (response instanceof Response) return String(response.status)

		const status = ctx.set?.status
		if (typeof status === 'string')
			return String(StatusMap[status as keyof typeof StatusMap])
		if (status && status !== 200) return String(status)
		return String(ctx.error?.status ?? status ?? 500)
	}

	function getPath(ctx: Context) {
		const requestPath = ctx.path ?? new URL(ctx.request.url).pathname
		return normalizePath(
			opts.useRoutePath ? ctx.route || requestPath : requestPath
		)
	}

	function getLabels(ctx: Context, status: string) {
		const labels: Record<string, string> = {
			method: ctx.request.method,
			path: getPath(ctx),
			status,
			...opts.staticLabels
		}

		for (const [key, fn] of Object.entries(opts.dynamicLabels)) {
			labels[key] = fn(ctx)
		}

		return labels
	}

	function normalizePath(path: string) {
		return path.replace(/\/\d+([\/?]|$)/g, '/:id$1')
	}

	const requests = new WeakMap<
		Request,
		{
			ctx: Context
			endTimer: (labels: Record<string, string>) => void
		}
	>()
	const wrappedRequests = new WeakSet<Request>()

	function record(request: Request, status: string, defer = false) {
		const entry = requests.get(request)
		if (!entry) return
		requests.delete(request)

		const { ctx, endTimer } = entry
		const observe = () => {
			const labels = getLabels(ctx, status)
			httpRequestCounter.inc(labels)
			endTimer(labels)
		}

		if (defer) queueMicrotask(observe)
		else observe()
	}

	function isMetricsRequest(ctx: Context) {
		return (ctx.path ?? new URL(ctx.request.url).pathname).endsWith(
			opts.metricsPath
		)
	}

	function startRequest(context: Pick<Context, 'request'>) {
		const ctx = context as Context
		if (isMetricsRequest(ctx)) return
		requests.set(ctx.request, {
			ctx,
			endTimer: httpRequestDuration.startTimer()
		})
	}

	const app = new Elysia({ name: 'prometheus' })
		.onRequest((ctx) => {
			startRequest(ctx)
		})
		.wrap((handle, request) => (...args: unknown[]) => {
			wrappedRequests.add(request)
			const finish = (response: unknown) => {
				wrappedRequests.delete(request)
				if (response instanceof Response)
					record(request, String(response.status), true)
				return response
			}

			// Use the mapped response, including when Elysia skips afterResponse.
			const response = handle(...args)
			return response instanceof Promise
				? response.then(finish)
				: finish(response)
		})
		.onAfterResponse({ as: 'global' }, (ctx) => {
			// Elysia's dynamic handler bypasses wrap().
			if (!wrappedRequests.has(ctx.request))
				record(ctx.request, getStatusCode(ctx))
		})
		.get(opts.metricsPath, async () => {
			return new Response(await register.metrics(), {
				headers: { 'Content-Type': register.contentType }
			})
		})

	if (!opts.lifecycleMetrics) return app

	const httpRequestLifecycleDuration = new Histogram({
		name: 'http_request_lifecycle_duration_seconds',
		help: 'Time spent in each Elysia lifecycle step, in seconds',
		labelNames: [
			'method',
			'path',
			'event',
			...Object.keys(opts.staticLabels)
		],
		buckets: opts.durationBuckets,
		registers: [register]
	} satisfies HistogramConfiguration<string>)

	app.trace({ as: 'global' }, (trace) => {
		const ctx = trace.context
		if (isMetricsRequest(ctx)) return

		const steps: [TraceEvent, typeof trace.onHandle][] = [
			['parse', trace.onParse],
			['transform', trace.onTransform],
			['beforeHandle', trace.onBeforeHandle],
			['handle', trace.onHandle],
			['afterHandle', trace.onAfterHandle],
			['mapResponse', trace.onMapResponse],
			['error', trace.onError]
		]

		for (const [event, listen] of steps) {
			// `handle` always runs; skip other steps the route has no hooks for
			listen(({ total, onStop }) => {
				if (event !== 'handle' && !total) return

				onStop(({ elapsed }) => {
					// Read the path here: the trace starts before routing,
					// so trace.context.route is not set yet at that point
					httpRequestLifecycleDuration.observe(
						{
							method: ctx.request.method,
							path: getPath(ctx),
							event,
							...opts.staticLabels
						},
						elapsed / 1000
					)
				})
			})
		}
	})

	return app
}
