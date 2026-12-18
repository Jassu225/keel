import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  dedupe, dispositionName, downloadUploads, fileNameFor, findUploads, isUploadUrl, kindOfName, kindOfType,
  safeName, selectFiles, uploadFile,
} from './linear-files.js'

const U = 'https://uploads.linear.app/org1/aaa-111/bbb-222'
const V = 'https://uploads.linear.app/org1/ccc-333/ddd-444'
const W = 'https://uploads.linear.app/org1/eee-555/fff-666'

test('isUploadUrl: https on uploads.linear.app only', () => {
  assert.equal(isUploadUrl(U), true)
  assert.equal(isUploadUrl('http://uploads.linear.app/x'), false)
  assert.equal(isUploadUrl('https://uploads.linear.app.evil.com/x'), false)
  assert.equal(isUploadUrl('https://evil.com/uploads.linear.app/x'), false)
  assert.equal(isUploadUrl('not a url'), false)
})

test('findUploads: images, links and bare URLs, in order, once each; names and kinds from the markdown', () => {
  const text = `Look ![Screenshot 2026.png](${U}) and [report.pdf](${V}).\nAlso ${W} and again ![](${U}) and https://example.com/x.png`
  const found = findUploads(text, 'description', 'description')
  assert.deepEqual(found.map(f => f.url), [U, V, W])
  assert.equal(found[0].name, 'Screenshot 2026.png')
  assert.equal(found[0].kind, 'image')
  assert.equal(found[0].id, 'bbb-222')
  assert.equal(found[1].kind, 'pdf')
  assert.equal(found[2].name, undefined)
  assert.equal(found[2].kind, undefined)
  // an image with no extension in its alt text is still an image
  assert.equal(findUploads(`![shot](${W})`, 'comments', 'c')[0].kind, 'image')
  assert.deepEqual(findUploads(undefined, 'description', 'd'), [])
})

test('dedupe keeps the first source of a URL', () => {
  const a = findUploads(`![a.png](${U})`, 'description', 'description')
  const b = findUploads(`![a.png](${U}) ${V}`, 'comments', 'comment')
  assert.deepEqual(dedupe([...a, ...b]).map(f => f.source), ['description', 'comment'])
})

test('kinds from content types and names', () => {
  assert.equal(kindOfType('image/png'), 'image')
  assert.equal(kindOfType('video/quicktime'), 'video')
  assert.equal(kindOfType('application/pdf; charset=binary'), 'pdf')
  assert.equal(kindOfType('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), 'document')
  assert.equal(kindOfType('text/csv'), 'document')
  assert.equal(kindOfType('application/octet-stream'), 'other')
  assert.equal(kindOfName('clip.MOV'), 'video')
  assert.equal(kindOfName('notes.docx'), 'document')
  assert.equal(kindOfName('no extension'), undefined)
})

test('selectFiles: by type, area, name, id and position; unknown kinds pass a type filter', () => {
  const files = [
    ...findUploads(`![a.png](${U}) [b.pdf](${V})`, 'description', 'description'),
    ...findUploads(W, 'comments', 'comment x'),
  ]
  assert.deepEqual(selectFiles(files, { types: ['image'] }).map(f => f.n), [1, 3])
  assert.deepEqual(selectFiles(files, { from: ['comments'] }).map(f => f.n), [3])
  assert.deepEqual(selectFiles(files, { name: 'B.P' }).map(f => f.n), [2])
  assert.deepEqual(selectFiles(files, { name: 'fff' }).map(f => f.n), [3])
  assert.deepEqual(selectFiles(files, { ids: ['ddd-444'] }).map(f => f.n), [2])
  assert.deepEqual(selectFiles(files, { pick: [1, 3] }).map(f => f.n), [1, 3])
  assert.deepEqual(selectFiles(files, { types: ['pdf'], from: ['description'] }).map(f => f.n), [2])
  assert.equal(selectFiles(files, {}).length, 3)
})

test('file names: link text, then the server, then the id; extension from the type; never a path', () => {
  const [a] = findUploads(`![Screen shot.png](${U})`, 'description', 'd')
  assert.equal(fileNameFor(a, 0, 'image/png'), '01-Screen shot.png')
  const bare = uploadFile(W, 'comments', 'c')
  assert.equal(fileNameFor(bare, 1, 'image/jpeg'), '02-fff-666.jpg')
  assert.equal(fileNameFor(bare, 2, 'application/pdf', 'attachment; filename="Q4 plan.pdf"'), '03-Q4 plan.pdf')
  assert.equal(dispositionName(`attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`), 'résumé.pdf')
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd')
  assert.equal(safeName('...'), 'file')
  const evil = uploadFile(V, 'description', 'd', '../../x.png')
  assert.ok(!fileNameFor(evil, 0, 'image/png').includes('/'))
})

type Call = { url: string; auth?: string }

function fakeFetch(routes: Record<string, (auth?: string) => Response>, calls: Call[]) {
  return async (url: string, init?: { headers?: Record<string, string> }) => {
    const auth = init?.headers?.Authorization
    calls.push({ url, auth })
    const r = routes[url]
    return r ? r(auth) : new Response('nope', { status: 404 })
  }
}

test('downloadUploads: saves with the key, sends it to uploads.linear.app only, follows redirects without it', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lf-')), 'out')
  const calls: Call[] = []
  const fetchImpl = fakeFetch({
    [U]: () => new Response(Buffer.from('PNG'), { headers: { 'content-type': 'image/png' } }),
    [V]: () => new Response(null, { status: 302, headers: { location: 'https://storage.example.com/signed?x=1' } }),
    'https://storage.example.com/signed?x=1': () => new Response('PDF', { headers: { 'content-type': 'application/pdf' } }),
  }, calls)
  const files = [...findUploads(`![a.png](${U}) [b](${V})`, 'description', 'description')]
  const r = await downloadUploads(files, dir, 'lin_api_KEY', { fetchImpl })
  assert.equal(r[0].path, join(dir, '01-a.png'))
  assert.equal(readFileSync(r[0].path!, 'utf8'), 'PNG')
  assert.equal(r[1].path, join(dir, '02-b.pdf'))
  assert.equal(r[1].kind, 'pdf')
  assert.deepEqual(calls.map(c => c.auth), ['lin_api_KEY', 'lin_api_KEY', undefined])
})

test('downloadUploads: beforeWrite sees each final path, and a refusal (a throw) leaves the file unwritten and is that file\'s error', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lf-')), 'out')
  const fetchImpl = fakeFetch({ [U]: () => new Response(Buffer.from('PNG'), { headers: { 'content-type': 'image/png' } }) }, [])
  const files = [...findUploads(`![a.png](${U})`, 'description', 'description')]
  const seen: string[] = []
  const r = await downloadUploads(files, dir, 'k', { fetchImpl, beforeWrite: p => { seen.push(p); throw new Error('refused') } })
  assert.deepEqual(seen, [join(dir, '01-a.png')])
  assert.equal(r[0].error, 'refused')
  assert.equal(r[0].path, undefined)
  assert.equal(existsSync(join(dir, '01-a.png')), false)
})

test('downloadUploads: a 401 retries as Bearer; errors and type skips are per file', async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lf-')), 'out')
  const calls: Call[] = []
  const fetchImpl = fakeFetch({
    [U]: auth => auth === 'Bearer tok' ? new Response('ok', { headers: { 'content-type': 'video/mp4' } }) : new Response('', { status: 401 }),
    [W]: () => new Response('PNG', { headers: { 'content-type': 'image/png' } }),
  }, calls)
  const files = [uploadFile(U, 'description', 'd'), uploadFile(V, 'description', 'd'), uploadFile(W, 'comments', 'c')]
  const r = await downloadUploads(files, dir, 'tok', { fetchImpl, types: ['image'] })
  assert.equal(r[0].skipped, 'video, not image')
  assert.equal(r[0].path, undefined)
  assert.equal(r[1].error, 'HTTP 404')
  assert.ok(r[2].path && existsSync(r[2].path))
  assert.deepEqual(calls.filter(c => c.url === U).map(c => c.auth), ['tok', 'Bearer tok'])
  // a non-Linear URL is never fetched
  const n = calls.length
  const bad = await downloadUploads([{ ...uploadFile(U, 'description', 'd'), url: 'https://evil.com/x' }], dir, 'tok', { fetchImpl })
  assert.match(bad[0].error!, /not fetched/)
  assert.equal(calls.length, n)
})
