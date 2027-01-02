// Chat Completions stand-in. FAKE_CALLS: JSON array of {name, args}, asked one per request, then "done".
// A call with `woken: true` comes only in a new turn: before it the turn ends.
// FAKE_SUB_CALLS: the same for a subagent (a request whose tools lack Task, or one with FAKE_SUB_MARK in a user message: a
// generalPurpose subagent has Task too, and would start itself over and over). A request with under 2 tools is the title call: text only.
import http from 'node:http'
import { writeFileSync } from 'node:fs'
const dir = process.argv[2]
const calls = JSON.parse(process.env.FAKE_CALLS || '[]')
const subCalls = JSON.parse(process.env.FAKE_SUB_CALLS || '[]')
let n = 0
http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { writeFileSync(`${dir}/other-${Date.now()}.txt`, `${req.method} ${req.url}\n${body}`); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"object":"list","data":[]}'); return }
    const k = ++n
    writeFileSync(`${dir}/req-${k}.json`, body)
    const b = JSON.parse(body)
    const ran = b.messages.filter(m => m.role === 'tool').length
    const isSub = !!process.env.FAKE_SUB_MARK && b.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(process.env.FAKE_SUB_MARK))
    const names = (b.tools || []).map(t => t.function?.name)
    const next = names.length < 2 ? undefined : (names.includes('Task') && !isSub ? calls : subCalls)[ran]
    const c = next?.woken && b.messages.at(-1)?.role === 'tool' ? undefined : next
    const delta = c ? { role: 'assistant', tool_calls: [{ index: 0, id: `c${k}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] } : { role: 'assistant', content: 'done' }
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    const base = { id: `r${k}`, object: 'chat.completion.chunk', created: 1, model: 'fake' }
    if (!b.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: delta, finish_reason: c ? 'tool_calls' : 'stop' }], usage })); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`)
    send({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: c ? 'tool_calls' : 'stop' }], usage })
    res.end('data: [DONE]\n\n')
  })
}).listen(0, '127.0.0.1', function () { writeFileSync(`${dir}/port`, String(this.address().port)) })
