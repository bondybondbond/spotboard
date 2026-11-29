// #250: card size lives in the card's ⋯ menu beside List format: two radio groups that must not affect each
// other. dashboard.js is a UI script that can't be loaded whole, so run the real menu markup and the real
// menu functions (cut from source) in jsdom. Layout, real key presses and Tab order are the real-Chrome run's job.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { JSDOM } from 'jsdom'

const src = fs.readFileSync(new URL('../public/dashboard.js', import.meta.url), 'utf8')

function slice(fromMarker, toMarker) {
  const from = src.indexOf(fromMarker)
  const to = src.indexOf(toMarker, from + 1)
  assert.ok(from > 0 && to > from, `${fromMarker} markers moved in dashboard.js`)
  return src.slice(from, to)
}
const menuMarkup = slice('<div class="card-menu-wrap">', "${component.lastOutcome === 'failed' ? buildErrorBannerHTML")
const menuCode = slice('function normalisedListFormat(', '// 📊 GA4: Clear session flag')

function makeCard({ listable = true, ...fields } = {}) {
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' })
  const w = dom.window
  const component = { id: 'c1', url: 'https://example.com/', ...fields }
  const sync = { 'comp-c1': { ...component, selector: 'main', board: 'b1' } }
  const events = []
  Object.assign(w, {
    component,
    chrome: {
      runtime: { getManifest: () => ({ version: '0.0.0' }) },
      storage: { sync: {
        get: (keys, cb) => cb(Object.fromEntries([].concat(keys).map(k => [k, sync[k]]))),
        set: (items, cb) => { Object.assign(sync, items); cb && cb() }
      } }
    },
    ListFormat: { normaliseListFormat: f => (f === 'bullets' || f === 'numbered' ? f : 'off'), hasListableItems: () => listable, applyListFormat() {} },
    GA4: { sendEvent: (name, params) => events.push({ name, ...params }) },
    getEngagementTime: () => 100, formatRelativeTime: () => '', fixRelativeUrls() {}, removeCursorStyles() {}, cleanupDuplicates: html => html
  })
  w.eval(menuCode)
  const card = w.document.createElement('div')
  card.className = `component-card size-${component.cardSize || '1x1'}${component.refreshPaused ? ' paused' : ''}`
  card.innerHTML = w.eval("const relativeTime = 'now';`" + menuMarkup + '`') + '<div class="component-content"></div>'
  w.document.body.appendChild(card)
  w.finishCardContent(card, component)
  w.wireCardMenu(card, component)
  const $ = css => card.querySelector(css)
  const radios = group => [...card.querySelectorAll(`.card-menu-seg-${group} [role="radio"]`)]
  return {
    w, card, component, sync, events, $, radios,
    open: () => $('.card-menu-btn').click(),
    focused: () => w.document.activeElement.dataset.size || w.document.activeElement.dataset.format,
    key: k => w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })),
    checked: group => radios(group).filter(b => b.getAttribute('aria-checked') === 'true').map(b => b.dataset.size || b.dataset.format),
    tabStop: group => radios(group).filter(b => b.tabIndex === 0).map(b => b.dataset.size || b.dataset.format)
  }
}

test('picking a size reshapes the card, keeps paused, closes the menu, stores only cardSize and sends one event', async () => {
  const c = makeCard({ cardSize: '2x1', refreshPaused: true, listFormat: 'bullets' })
  const before = { ...c.sync['comp-c1'] }
  c.open()
  c.$('[data-size="2x2"]').click()
  await new Promise(r => setImmediate(r))
  assert.equal(c.card.className, 'component-card paused size-2x2')
  assert.equal(c.$('.card-menu').hidden, true)
  assert.equal(c.w.document.activeElement, c.$('.card-menu-btn'))
  assert.deepEqual({ ...c.sync['comp-c1'] }, { ...before, cardSize: '2x2' })
  assert.deepEqual(c.checked('size'), ['2x2'])
  assert.deepEqual(c.checked('format'), ['bullets'])
  assert.deepEqual(c.events, [{ name: 'card_size_changed', old_size: '2x1', new_size: '2x2', extension_version: '0.0.0' }])
})

test('each size shows its grid picture (filled squares = space taken) beside its number; a click on the picture picks it', () => {
  const c = makeCard()
  const filled = b => [...b.querySelectorAll('svg rect')].map(r => (r.getAttribute('fill') === '#667eea' ? 1 : 0)).join('')
  assert.deepEqual(c.radios('size').map(filled), ['1000', '1100', '1010', '1111']) // top-left, top-right, bottom-left, bottom-right
  assert.deepEqual(c.radios('size').map(b => b.textContent), ['1×1', '2×1', '1×2', '2×2'])
  assert.ok(c.radios('size').every(b => b.querySelector('svg').getAttribute('aria-hidden') === 'true'))
  c.open()
  c.$('[data-size="1x2"] rect').dispatchEvent(new c.w.MouseEvent('click', { bubbles: true }))
  assert.deepEqual(c.checked('size'), ['1x2'])
  assert.ok(c.card.classList.contains('size-1x2'))
})

test('size arrows only move: nothing applied, the tab stop follows focus, and returns to the selected size on leaving', () => {
  const c = makeCard()
  c.open()
  c.$('[data-size="1x1"]').focus()
  c.key('ArrowRight'); c.key('ArrowDown')
  assert.equal(c.focused(), '1x2')
  assert.deepEqual(c.tabStop('size'), ['1x2'])
  assert.deepEqual(c.checked('size'), ['1x1'])
  assert.equal(c.card.className, 'component-card size-1x1')
  assert.equal(c.$('.card-menu').hidden, false)
  assert.equal(c.events.length, 0)
  c.$('[data-format="off"]').focus()
  assert.deepEqual(c.tabStop('size'), ['1x1'])
  c.$('[data-size="1x1"]').focus(); c.key('ArrowLeft')
  assert.equal(c.focused(), '2x2', 'wraps inside the size row')
})

test('format arrows still move and select, inside their own row, and never touch the size', () => {
  const c = makeCard({ cardSize: '1x2' })
  c.open()
  assert.equal(c.focused(), 'off')
  c.key('ArrowLeft')
  assert.equal(c.focused(), 'numbered')
  assert.deepEqual(c.checked('format'), ['numbered'])
  assert.deepEqual(c.tabStop('format'), ['numbered'])
  assert.deepEqual(c.checked('size'), ['1x2'])
  assert.deepEqual(c.tabStop('size'), ['1x2'])
})

test('no list in the card: List format greyed out, every size usable, focus lands on the selected size', () => {
  const c = makeCard({ listable: false, cardSize: '2x1' })
  c.open()
  assert.deepEqual(c.radios('format').map(b => b.disabled), [true, true, true])
  assert.deepEqual(c.radios('size').map(b => b.disabled), [false, false, false, false])
  assert.equal(c.focused(), '2x1')
})

test('a missing or unknown stored size shows 1×1 selected', () => {
  for (const cardSize of [undefined, '9x9']) assert.deepEqual(makeCard({ cardSize }).checked('size'), ['1x1'])
})
