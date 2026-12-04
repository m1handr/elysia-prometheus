import { describe, expect, it } from 'bun:test'
import * as Elysia from 'elysia'
import prometheusPlugin from '../src/index'

const { Elysia: App, t } = Elysia
// `error()` was renamed to `status()` in Elysia 1.4; support both so this
// file runs on every version in the peer range
const fail = (code: number) =>
	'status' in Elysia
		? (Elysia as any).status(code)
		: (Elysia as any).error(code)

const req = (path: string, init?: RequestInit) =>
	new Request(`http://localhost${path}`, init)

// afterResponse runs after the response is returned
const scrape = async (app: { handle(r: Request): Promise<Response> }) => {
	await Bun.sleep(10)
	return (await app.handle(req('/metrics'))).text()
}

// Every http_requests_total series for a path, as { status: count }
const countsFor = (body: string, path: string) => {
	const counts: Record<string, number> = {}
	const pattern = new RegExp(
		`^http_requests_total\\{[^}]*path="${path}",status="([^"]+)"[^}]*\\} (\\d+)$`,
		'gm'
	)
	for (const [, status, n] of body.matchAll(pattern))
		counts[status!] = Number(n)
	return counts
}

// A failed request must be counted once, with the status the client got.
// Counting it twice doubles the error rate on dashboards and can fire
// error-rate alerts for traffic that never happened.
describe('each request is counted once, with the status the client received', () => {
	it('thrown error', async () => {
		const app = new App().use(prometheusPlugin()).get('/boom', () => {
			throw new Error('boom')
		})

		const res = await app.handle(req('/boom'))

		expect(res.status).toBe(500)
		expect(countsFor(await scrape(app), '/boom')).toEqual({ '500': 1 })
	})

	it('unknown route', async () => {
		const app = new App().use(prometheusPlugin())

		const res = await app.handle(req('/missing'))

		expect(res.status).toBe(404)
		expect(countsFor(await scrape(app), '/missing')).toEqual({ '404': 1 })
	})

	it('body validation error', async () => {
		const app = new App()
			.use(prometheusPlugin())
			.post('/users', () => 'ok', {
				body: t.Object({ name: t.String() })
			})

		const res = await app.handle(
			req('/users', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			})
		)

		expect(res.status).toBe(422)
		expect(countsFor(await scrape(app), '/users')).toEqual({ '422': 1 })
	})

	it('error returned from a macro (the case PR #1 fixed)', async () => {
		const app = new App()
			.use(prometheusPlugin())
			.macro({
				teapot: () => ({
					async resolve() {
						return fail(418)
					}
				})
			})
			.get('/macro', () => 'ok', { teapot: true })

		const res = await app.handle(req('/macro'))

		expect(res.status).toBe(418)
		expect(countsFor(await scrape(app), '/macro')).toEqual({ '418': 1 })
	})

	it("app's own error handler changes the status", async () => {
		// Common pattern: reformat validation errors and answer 400
		const app = new App()
			.use(prometheusPlugin())
			.onError(({ code, set }) => {
				if (code === 'VALIDATION') {
					set.status = 400
					return { message: 'bad input' }
				}
			})
			.post('/users', () => 'ok', {
				body: t.Object({ name: t.String() })
			})

		const res = await app.handle(
			req('/users', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}'
			})
		)

		expect(res.status).toBe(400)
		expect(countsFor(await scrape(app), '/users')).toEqual({ '400': 1 })
	})

	it("app's async error handler sets the status after awaiting", async () => {
		// e.g. report to an error tracker, then answer 503. The status must
		// be read after the handler finishes, not when the error is thrown
		const app = new App()
			.use(prometheusPlugin())
			.onError(async ({ set }) => {
				await Bun.sleep(20)
				set.status = 503
				return 'unavailable'
			})
			.get('/flaky', () => {
				throw new Error('down')
			})

		const res = await app.handle(req('/flaky'))
		await Bun.sleep(30)

		expect(res.status).toBe(503)
		expect(countsFor(await scrape(app), '/flaky')).toEqual({ '503': 1 })
	})

	it('records the status and route of a raw Response', async () => {
		const app = new App()
			.use(prometheusPlugin())
			.get('/users/:name', () => new Response(null, { status: 204 }))

		const res = await app.handle(req('/users/alice'))

		expect(res.status).toBe(204)
		expect(countsFor(await scrape(app), '/users/:name')).toEqual({
			'204': 1
		})
	})

	it('keeps the final status when an app handles a missing route', async () => {
		const app = new App().use(prometheusPlugin()).onError(({ code }) => {
			if (code === 'NOT_FOUND')
				return new Response('gone', { status: 410 })
		})

		const res = await app.handle(req('/missing'))

		expect(res.status).toBe(410)
		expect(countsFor(await scrape(app), '/missing')).toEqual({ '410': 1 })
	})

	it('ignores a numeric code in a normal response body', async () => {
		const app = new App()
			.use(prometheusPlugin())
			.get('/result', () => ({ code: 123 }))

		const res = await app.handle(req('/result'))

		expect(res.status).toBe(200)
		expect(countsFor(await scrape(app), '/result')).toEqual({ '200': 1 })
	})

	it('successful request', async () => {
		const app = new App().use(prometheusPlugin()).get('/ok', () => 'ok')

		await app.handle(req('/ok'))

		expect(countsFor(await scrape(app), '/ok')).toEqual({ '200': 1 })
	})
})
