import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { trimLogFd } from '../src/logcap.js'

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'logcap-')), 'agent.log')

test('un registro por debajo del tope no se toca', () => {
  const f = tmpFile()
  fs.writeFileSync(f, 'una\ndos\n')
  const fd = fs.openSync(f, 'a+')
  try {
    assert.deepEqual(trimLogFd(fd, { maxBytes: 100, keepBytes: 10 }), { trimmed: false })
    assert.equal(fs.readFileSync(f, 'utf8'), 'una\ndos\n')
  } finally { fs.closeSync(fd) }
})

test('pasado el tope se queda con las últimas líneas enteras, y lo que se escribe después va detrás', () => {
  const f = tmpFile()
  const lines = Array.from({ length: 200 }, (_, i) => `line ${String(i).padStart(3, '0')}`)
  fs.writeFileSync(f, lines.join('\n') + '\n')
  // Como lo abre quien lanza el agente: en modo «añadir».
  const fd = fs.openSync(f, 'a+')
  try {
    const r = trimLogFd(fd, { maxBytes: 1000, keepBytes: 100 })
    assert.equal(r.trimmed, true)
    fs.writeSync(fd, 'after\n')
    const out = fs.readFileSync(f, 'utf8').split('\n')
    assert.match(out[0], /^\[remote-agent\] log trimmed: it was \d+ bytes/)
    // Ninguna línea cortada: todas son enteras y son las últimas.
    const kept = out.slice(1, -2)
    assert.ok(kept.length > 0)
    for (const l of kept) assert.match(l, /^line \d{3}$/)
    assert.equal(kept[kept.length - 1], 'line 199')
    assert.equal(out[out.length - 2], 'after')
    assert.ok(fs.statSync(f).size < 200)
  } finally { fs.closeSync(fd) }
})

