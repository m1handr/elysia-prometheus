import { describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import prometheusPlugin from '../src/index'

const req = (path: string) => new Request(`http://localhost${path}`)

// afterResponse and trace callbacks run after the response is returned
const scrape = async (app: { handle(r: Request): Promise<Response> }) => {
	await Bun.sleep(10)
	return (await app.handle(req('/metrics'))).text()
}

const lifecycleSum = (body: string, path: string, event: string) =>
	Number(
		body.match(
			new RegExp(
				`http_request_lifecycle_duration_seconds_sum\\{[^}]*path="${path}"[^}]*event="${event}"[^}]*\\} ([\\d.e-]+)`
			)
		)?.[1]
	)

describe('lifecycleMetrics', () => {
	it('shows which lifecycle step is slow, so you can tell auth from handler time', async () => {
		const app = new Elysia()
			.use(prometheusPlugin({ lifecycleMetrics: true }))
			.get('/users/:id', () => 'ok', {
				beforeHandle: () => Bun.sleep(30)
			})

		await app.handle(req('/users/1'))
		const body = await scrape(app)

		expect(
			lifecycleSum(body, '/users/:id', 'beforeHandle')
		).toBeGreaterThanOrEqual(0.025)
		expect(lifecycleSum(body, '/users/:id', 'handle')).toBeLessThan(0.025)
	})

	it('uses the route pattern, so each user id does not create a new series', async () => {
		const app = new Elysia()
			.use(prometheusPlugin({ lifecycleMetrics: true }))
			.get('/users/:id', () => 'ok')

		for (let i = 0; i < 20; i++) await app.handle(req(`/users/${i}`))
		const body = await scrape(app)

		expect(body).toContain('path="/users/:id",event="handle"')
		expect(body).not.toMatch(/lifecycle[^\n]*path="\/users\/\d/)
	})

	it('does not time the metrics endpoint itself', async () => {
		const app = new Elysia().use(
			prometheusPlugin({ lifecycleMetrics: true })
		)

		await app.handle(req('/metrics'))
		const body = await scrape(app)

		expect(body).not.toMatch(/lifecycle[^\n]*path="\/metrics"/)
	})

	it('is off by default because .trace() roughly halves throughput', async () => {
		const app = new Elysia().use(prometheusPlugin()).get('/', () => 'ok')

		await app.handle(req('/'))
		const body = await scrape(app)

		expect(body).not.toContain(
			'http_request_lifecycle_duration_seconds_count'
		)
	})

	it('rejects a static label named `event`, which the lifecycle histogram uses', () => {
		expect(() =>
			prometheusPlugin({
				lifecycleMetrics: true,
				staticLabels: { event: 'x' }
			})
		).toThrow("Label 'event' is reserved")

		// without lifecycleMetrics, `event` stays a normal label
		expect(() =>
			prometheusPlugin({ staticLabels: { event: 'x' } })
		).not.toThrow()
	})
})
