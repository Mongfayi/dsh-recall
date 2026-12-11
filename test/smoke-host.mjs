// Host-half smoke test: mount the recall plugin against a real Session and
// stubbed agents/sessions/webServer services, then drive the captured /recall
// handler through success and refusal paths.
import { Context } from '@deepseek-ai/cordis'
import { Session, KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { assertReleasedV4Relationships } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { isAppendSurfaceEvent as frameworkIsAppendSurfaceEvent, isSurfaceEligibleType } from '@deepseek-ai/dsh-session/surface'
import * as plugin from '../lib/index.js'

// ── contract: the host inlines the framework's surface semantics so the
// installed bundle needs no runtime dependency; this test pins the mirror to
// the framework helpers, so a DSH release that widens the message-producing
// event set fails HERE instead of silently skipping recallable messages
{
	for (const type of KNOWN_SESSION_EVENT_TYPES) {
		const eligible = isSurfaceEligibleType(type)
		if (plugin.SURFACE_EVENT_TYPES.has(type) !== eligible) {
			throw new Error(`surface mirror drifted for ${type}: plugin=${String(plugin.SURFACE_EVENT_TYPES.has(type))} framework=${String(eligible)}`)
		}
		const event = { type, surfaceOp: 'append' }
		if (plugin.isAppendSurfaceEvent(event) !== frameworkIsAppendSurfaceEvent(event)) {
			throw new Error(`append detection drifted for ${type}`)
		}
	}
	if (plugin.isAppendSurfaceEvent({ type: 'user/message', surfaceOp: 'replace' })) {
		throw new Error('replace surface op must not count as append')
	}
	console.log('surface mirror contract OK')
}

// ── build a real session with one complete turn ──────────────────────────
function buildSession() {
	const s = Session.create('session-smoke')
	s.append('turn/start', { turn: 1 })
	const user = s.append('user/message', {
		turn: 1,
		id: 'smoke-user-1',
		role: 'user',
		source: { kind: 'user' },
		content: [{ type: 'text', text: 'hello' }],
	}, { surfaceOp: 'append' })
	s.append('step/start', { turn: 1, step: 1 })
	const assistant = s.append('assistant/message', {
		turn: 1,
		step: 1,
		message: {
			id: 'smoke-assistant-1',
			role: 'assistant',
			source: { kind: 'model', provider: 'p', model: 'm' },
			content: [{ type: 'text', text: 'hi' }],
		},
		// 0.2.x restore contract (`assertAssistantSettlementShape`): an
		// assistant/message must carry numeric turn/step AND an array `stream`
		stream: [],
	}, { surfaceOp: 'append' })
	// a completed turn closes its step, then the turn: a recall right after
	// `turn/end` is the idle case the tombstone must survive
	s.append('step/end', { turn: 1, step: 1 })
	s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
	return { s, user, assistant }
}

// ── mount the plugin with stubbed services ───────────────────────────────
const ctx = new Context()
let captured = null
let flushed = 0
const { s, user, assistant } = buildSession()
const agent = { session: s, status: 'idle' }
ctx.provide('webServer', {
	register(route) { captured = route },
})
ctx.provide('sessions', {
	flush: async () => { flushed += 1; return true },
})
ctx.provide('agents', {
	get: (id) => (id === s.id ? agent : void 0),
})
await ctx.plugin(plugin)

if (!captured) throw new Error('webServer.register was never called')
if (captured.kind !== 'prefix' || captured.path !== '/recall') throw new Error('route misregistered: ' + JSON.stringify(captured))

// tiny fake res
function fakeRes() {
	let status = 0
	let body = null
	return {
		res: {
			writeHead(s, h) { status = s; this.headers = h },
			end(b) { body = b },
		},
		get status() { return status },
		get body() { return body },
		json() { return JSON.parse(body) },
	}
}
const post = (payload) => {
	const r = fakeRes()
	const body = JSON.stringify(payload)
	const req = {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		on(ev, cb) {
			if (ev === 'data' && body !== '') cb(Buffer.from(body))
			if (ev === 'end') cb()
			if (ev === 'error') { /* never */ }
		},
		destroy() {},
	}
	return captured.handler(req, r.res).then(() => r)
}

// 0) a non-JSON content type (the shape a cross-origin simple request takes)
// is refused before the body is even read -> 415
const plain = fakeRes()
await captured.handler({
	method: 'POST',
	headers: { 'content-type': 'text/plain;charset=UTF-8' },
	on(ev, cb) { if (ev === 'end') cb() },
	destroy() {},
}, plain.res)
if (plain.status !== 415) throw new Error('text/plain request must be refused with 415, got ' + plain.status)
console.log('content-type guard OK')

// 1) success by messageId (recall the assistant reply)
let r = await post({ sessionId: s.id, messageId: assistant.data.message.id })
console.log('by messageId:', r.status, JSON.stringify(r.json()))
if (r.status !== 200 || r.json().ok !== true || r.json().value.boundary !== assistant.seq) throw new Error('recall by messageId failed')
if (flushed !== 1) throw new Error('flush not called')

// 2) duplicate recall of the same message -> recall-rejected / 422
r = await post({ sessionId: s.id, messageId: assistant.data.message.id })
console.log('double recall:', r.status, JSON.stringify(r.json()))
if (r.status !== 422 || r.json().error.code !== 'recall-rejected') throw new Error('double recall not rejected')

// 3) success by boundary (recall the user message -> whole turn removed)
r = await post({ sessionId: s.id, boundary: user.seq })
console.log('by boundary:', r.status, JSON.stringify(r.json()))
if (r.status !== 200 || r.json().value.boundary !== user.seq) throw new Error('recall by boundary failed')

// 4) unknown message id -> message-not-found / 404
r = await post({ sessionId: s.id, messageId: 'no-such-id' })
console.log('unknown message:', r.status, JSON.stringify(r.json()))
if (r.status !== 404 || r.json().error.code !== 'message-not-found') throw new Error('unknown message mapping failed')

// 5) unknown session -> session-not-found / 404
r = await post({ sessionId: 'session-ghost', messageId: 'x' })
console.log('unknown session:', r.status, JSON.stringify(r.json()))
if (r.status !== 404 || r.json().error.code !== 'session-not-found') throw new Error('unknown session mapping failed')

// 6) agent busy -> agent-busy / 409
agent.status = 'running'
r = await post({ sessionId: s.id, boundary: user.seq })
console.log('agent busy:', r.status, JSON.stringify(r.json()))
if (r.status !== 409 || r.json().error.code !== 'agent-busy') throw new Error('busy mapping failed')
agent.status = 'idle'

// 7) missing sessionId -> BAD_REQUEST / 400
r = await post({})
console.log('missing sessionId:', r.status, JSON.stringify(r.json()))
if (r.status !== 400 || r.json().error.code !== 'BAD_REQUEST') throw new Error('bad request mapping failed')

// 8) non-message boundary -> message-not-found / 404
r = await post({ sessionId: s.id, boundary: 0 })
console.log('non-message boundary:', r.status, JSON.stringify(r.json()))
if (r.status !== 404) throw new Error('non-message boundary mapping failed')

// 9) GET -> 405
const g = fakeRes()
await captured.handler({ method: 'GET', url: '/recall' }, g.res)
console.log('GET status:', g.status)
if (g.status !== 405) throw new Error('method not allowed failed')

// 10) derived history excludes the recalled range. The last tombstone is
// itself an empty user/message, which projects to one empty user message;
// every shipped adapter drops empty user content, so the model-visible
// history still holds nothing the model can act on.
const derived = s.deriveMessages()
console.log('derived after recalls:', derived.map((m) => m.id).join(',') || '(empty)')
if (derived.length !== 1 || derived[0].content.length !== 0) throw new Error('derived history must hold exactly the empty tombstone after both recalls')

// 11) the recall is a durable, append-only tombstone: an empty `user/message`
// surface replacement carrying data.recall — the log keeps every original event
// (`session.log` is the 0.2.x log field; the old `session.events` accessor is gone)
const log = s.log
const tombstone = log.find((e) => e.data?.recall !== void 0)
if (!tombstone) throw new Error('no recall tombstone in the log')
if (tombstone.type !== 'user/message' || tombstone.surfaceOp?.op !== 'replace') throw new Error('tombstone must be a user/message surface replacement')
// the client scopes recalled ranges by session; the host must carry the id
if (tombstone.data.recall.sessionId !== s.id) throw new Error('tombstone must stamp the owning sessionId: ' + JSON.stringify(tombstone.data.recall))
if (tombstone.data.content.length !== 0) throw new Error('tombstone must carry empty content')
// 0.2.0-rc.2 renamed the positional bounds to startSeq/endSeq and requires the
// tombstone's source list to cover every shadowed surface node
if (typeof tombstone.surfaceOp.startSeq !== 'number' || typeof tombstone.surfaceOp.endSeq !== 'number') throw new Error('tombstone must use the startSeq/endSeq replace shape')
if (!Array.isArray(tombstone.sourceEventSeqs) || tombstone.sourceEventSeqs.length === 0) throw new Error('tombstone must cite its shadowed source events')
// lifecycle: the whole log must still satisfy the v4 turn/step relationships —
// this is the check 0.2.2 added to every durable read, and the one a
// system/message tombstone appended at idle fails
assertReleasedV4Relationships({ header: { id: s.id }, inheritedEventCount: 0, events: log }, KNOWN_SESSION_EVENT_TYPES)
if (log.length !== 8) throw new Error(`log must stay append-only; expected 8 events, got ${log.length}`)
// 12) the durable log is still self-consistent: replaying it through the shipped
// seed validator (Session.create) must accept every event we appended
const replayed = Session.create('session-smoke-replay', [...log])
if (replayed.deriveMessages().length !== 1 || replayed.deriveMessages()[0].content.length !== 0) throw new Error('replayed history should hold exactly the empty tombstone after both recalls')
// the second recall swallowed the first tombstone's position too, so the
// replayed surface holds exactly the LAST tombstone node
const lastTombstone = log.filter((e) => e.data?.recall !== void 0).at(-1)
if (replayed.surface.nodes.length !== 1 || replayed.surface.nodes[0] !== lastTombstone.seq) throw new Error('replayed surface should hold exactly the last tombstone')

console.log('\nHOST SMOKE OK')
