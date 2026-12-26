// A stand-in for the model: a local Responses API that asks for one shell command
// (FAKE_CMD, default `echo hi`) and then says "done". With FAKE_EDIT ({file, from, to}) it
// edits that file at the first request, as an agent's own work would. FAKE_TOKENS ("<1st>,<2nd>,…")
// is the total_tokens each response reports (default 15; the last figure goes on): the fill a session's log shows. FAKE_CALLS
// (default 1) is how many commands it asks for before it says "done". FAKE_CODE_MODE=1 asks through code mode's `exec`. FAKE_ARGS (JSON) is added to the command's arguments. FAKE_ASK (JSON): it asks the user with that instead (request_user_input, or the tool FAKE_ASK_TOOL names, `<namespace>.<tool>` for one in a namespace). FAKE_FAIL=<n>: the n-th request and every later one is answered 400. Writes each request's body to
// <dir>/req-<n>.json. Started by codex.test.mjs; prints its port.
import http from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
const dir = process.argv[2]
let n = 0
const askTool = t => t.includes('.') ? { namespace: t.split('.')[0], name: t.split('.')[1] } : { name: t }
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d })
  req.on('end', () => {
    if (!req.url.includes('/responses')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[],"models":[]}'); return }
    const k = ++n
    writeFileSync(`${dir}/req-${k}.json`, body)
    if (process.env.FAKE_FAIL && k >= Number(process.env.FAKE_FAIL)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"no","type":"invalid_request_error"}}'); return }
    const edit = JSON.parse(process.env.FAKE_EDIT || 'null')
    if (k === 1 && edit) writeFileSync(edit.file, readFileSync(edit.file, 'utf8').replace(edit.from, edit.to))
    const ran = (JSON.parse(body).input ?? []).filter(i => /call_output/.test(i.type ?? '')).length >= Number(process.env.FAKE_CALLS || 1)
    const cmd = process.env.FAKE_CMD || 'echo hi'
    const item = ran
      ? { type: 'message', role: 'assistant', id: `m${k}`, content: [{ type: 'output_text', text: 'done' }] }
      // FAKE_CODE_MODE=1: the command goes through code mode's `exec` (JavaScript calling tools.exec_command), as real models do.
      : process.env.FAKE_ASK
        ? { type: 'function_call', id: `f${k}`, call_id: `c${k}`, ...(process.env.FAKE_ASK_TOOL ? askTool(process.env.FAKE_ASK_TOOL) : { namespace: 'message_user', name: 'request_user_input' }), arguments: process.env.FAKE_ASK }
      : process.env.FAKE_CODE_MODE
        ? { type: 'custom_tool_call', id: `f${k}`, call_id: `c${k}`, name: 'exec', input: `text((await tools.exec_command({ cmd: ${JSON.stringify(cmd)} })).output)\n` }
        : { type: 'function_call', id: `f${k}`, call_id: `c${k}`, name: 'exec_command', arguments: JSON.stringify({ cmd, ...JSON.parse(process.env.FAKE_ARGS || '{}') }) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`)
    send('response.created', { response: { id: `r${k}` } })
    send('response.output_item.done', { output_index: 0, item })
    const figures = (process.env.FAKE_TOKENS || '15').split(',').map(Number)
    const total = figures[Math.min(k, figures.length) - 1]
    send('response.completed', { response: { id: `r${k}`, usage: { input_tokens: total - 5, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: total } } })
    res.end()
  })
})
// A string, not console.log of a number: in a terminal node colours a number, and the codes would end up in Codex's config.
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`))
