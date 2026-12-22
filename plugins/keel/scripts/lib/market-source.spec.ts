// lib/market-source.mjs: which marketplace sources Keel uses, and the ways its clone reaches one.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { cloneUrl, marketplaceArg, repoKey, sourceFromText, urlTries, withoutSignIn } from './market-source.mjs'

test('only git and GitHub sources; nothing git could read as an option or another transport', () => {
  assert.equal(cloneUrl({ source: 'github', repo: 'a/b' }), 'https://github.com/a/b.git')
  assert.equal(cloneUrl({ source: 'git', url: 'git@github.com:a/b.git' }), 'https://github.com/a/b.git')
  assert.equal(cloneUrl({ source: 'git', url: 'git@gitlab.example.com:a/b.git' }), 'git@gitlab.example.com:a/b.git')
  for (const url of ['-u@host:/x', '--upload-pack=x', 'ext::sh -c id', 'file:///x', '/x', 'https://-x', 'git@host:-x', 'git@github.com:a/b c', '']) {
    assert.equal(marketplaceArg({ source: 'git', url }), null, url)
  }
  for (const repo of ['-a/b', 'a/-b', 'a', 'a/b/c', '../b']) assert.equal(marketplaceArg({ source: 'github', repo }), null, repo)
  assert.equal(cloneUrl({ source: 'directory', path: '/x' }), null)
})

test('sourceFromText: owner/repo or a git URL', () => {
  assert.deepEqual(sourceFromText('a/b'), { source: 'github', repo: 'a/b' })
  assert.deepEqual(sourceFromText('https://github.com/a/b'), { source: 'git', url: 'https://github.com/a/b' })
  assert.deepEqual(sourceFromText('a/.claude-plugins'), { source: 'github', repo: 'a/.claude-plugins' })
  assert.equal(sourceFromText('nowhere'), null)
  assert.equal(sourceFromText('https://me:secret@x.org/a.git'), null, 'a sign-in never goes to the shared store')
  assert.equal(withoutSignIn("fatal: 'https://me:secret@x.org/a.git' and http://t@y/z"), "fatal: 'https://x.org/a.git' and http://y/z")
  assert.equal(repoKey('git@github.com:A/b.git'), repoKey('https://github.com/a/b'))
  assert.notEqual(repoKey('https://github.com/a/b'), repoKey('https://github.com/a/c'))
})

test('urlTries: the git config, gh alone (no other helper stores its token), SSH; github.com only', () => {
  const t = urlTries('https://github.com/a/b.git', '/opt/it\'s/gh')
  assert.deepEqual(t.map((x) => x.how), ['HTTPS', 'HTTPS with gh', 'SSH'])
  assert.deepEqual(t[0].args, [])
  assert.ok(t[1].args.includes('credential.helper=') && t[1].args.includes('credential.https://github.com.helper='))
  assert.equal(t[1].args.at(-1), `credential.https://github.com.helper=!'/opt/it'\\''s/gh' auth git-credential`)
  assert.equal(t[2].url, 'git@github.com:a/b.git')
  assert.deepEqual(urlTries('https://github.com/a/b', null).map((x) => x.how), ['HTTPS', 'SSH'])
  assert.deepEqual(urlTries('https://x.org/a.git', '/gh').map((x) => x.how), ['HTTPS'])
})
