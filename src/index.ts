import { Elysia, type Context, type TraceEvent } from 'elysia'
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

	const getStatusCode = (ctx: any): string => {
		if (
			typeof ctx.response === 'object' &&
			ctx.response !== null &&
			'code' in ctx.response &&
			typeof ctx.response.code === 'number'
		) {
			return ctx.response.code.toString()
		}
		// For unknown routes some Elysia versions leave set.status at 200;
		// the error object still carries the real status (404)
		if (
			(!ctx.set?.status || ctx.set.status === 200) &&
			typeof ctx.error?.status === 'number'
		) {
			return ctx.error.status.toString()
		}
		if (ctx.set?.status) {
			return ctx.set.status.toString() ?? 'unknown'
		}
		return '500'
	}

	function getPath(ctx: any) {
		return normalizePath(
			opts.useRoutePath ? (ctx.route as string) || ctx.path : ctx.path
		)
	}

	function getLabels(ctx: any) {
		const labels: Record<string, string> = {
			method: ctx.request.method,
			path: getPath(ctx),
			status: getStatusCode(ctx),
			...opts.staticLabels
		}

		for (const [key, fn] of Object.entries(opts.dynamicLabels)) {
			labels[key] = fn(ctx as Context)
		}

		return labels
	}

	function normalizePath(path: string) {
		return path.replace(/\/\d+([\/?]|$)/g, '/:id$1')
	}

	const requestTimers = new WeakMap<Request, (labels?: any) => void>()

	// Records a request once: the timer is removed after the first call,
	// so a second hook for the same request does nothing
	function record(ctx: any) {
		if (ctx.path.endsWith(opts.metricsPath)) return

		const endTimer = requestTimers.get(ctx.request)
		if (!endTimer) return
		requestTimers.delete(ctx.request)

		const labels = getLabels(ctx)
		httpRequestCounter.inc(labels)
		endTimer(labels)
	}

	const app = new Elysia({ name: 'prometheus' })
		.onRequest((ctx) => {
			requestTimers.set(ctx.request, httpRequestDuration.startTimer())
		})
		.onAfterResponse({ as: 'global' }, record)
		.onError({ as: 'global' }, (ctx) => {
			// afterResponse records every request, including errors, after the
			// app's own error handlers set the final status. Elysia 1.2 skips it
			// for unknown routes, so only those are recorded here.
			if (ctx.code === 'NOT_FOUND') record(ctx)
		})
		.get(opts.metricsPath, async () => {
			return new Response(await register.metrics(), {
				headers: { 'Content-Type': register.contentType }
			})
		})

	if (opts.lifecycleMetrics)
		app.trace({ as: 'global' }, (trace) => {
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
						const ctx = trace.context
						if (ctx.path.endsWith(opts.metricsPath)) return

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
