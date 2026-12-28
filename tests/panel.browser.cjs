// Optional UI regression checks: node tests/panel.browser.cjs (requires Playwright, Chrome and esbuild).
// Only the worker bridge is simulated. No settings, plugin storage or live accounts are touched.
const { chromium } = require('playwright')
const { buildSync } = require('esbuild')
const assert = require('node:assert/strict')
const { resolve } = require('node:path')

async function run() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (err) => errors.push(err.message))
    page.setDefaultTimeout(5000)
    await page.route('https://panel.test/**', (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/src/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html><head></head><body></body></html>'
        })
      if (path === '/assets/icon.png' || path === '/src/panel.css')
        return route.fulfill({ path: resolve(path.slice(1)) })
      return route.abort()
    })
    await page.goto('https://panel.test/src/')
    const bundle = (entry, globalName) =>
      buildSync({ entryPoints: [entry], bundle: true, globalName, write: false }).outputFiles[0].text
    await page.addScriptTag({ content: bundle('tests/snapshot.ts', 'fixture') })
    await page.evaluate(() => {
      const snap = (window.snap = fixture.makeSnapshot())
      window.calls = []
      snap.config.mode = 'auto_protect'
      snap.accounts.reverse()
      snap.logs.unshift({
        ...snap.logs[0],
        level: 'warning',
        title: '额度预警',
        detail: '预警：5h 剩余 18%',
        maskedEmail: 'alic***@example.com'
      })
      window.orca = {
        plugin: {
          on(name, handler) {
            window.push = () => handler(structuredClone(snap))
          },
          async request(name, input) {
            calls.push([name, input])
            if (name === 'guard.setMode') snap.config.mode = input.mode
            if (name === 'guard.setMonitoringEnabled') snap.config.monitoringEnabled = input.enabled
            if (name === 'guard.setPause')
              snap.config.globalPausedUntil = input.preset === 'none' ? null : Date.now() + 60000
            if (name === 'guard.updateAccountPolicy')
              Object.assign(snap.accounts.find((a) => a.id === input.accountId).policy, input.patch)
            if (name === 'guard.clearLogs') snap.logs = []
            return structuredClone(snap)
          }
        }
      }
    })
    await page.addScriptTag({ content: bundle('src/panel.ts', 'guardPanel') })
    await page.waitForFunction(
      () =>
        document.querySelector('header img')?.naturalWidth > 0 &&
        getComputedStyle(document.querySelector('nav')).display === 'flex'
    )
    const click = (selector) => page.locator(selector).first().click()
    const tab = async (i) => click('nav button:nth-child(' + i + ')')
    assert.equal(await page.locator('.hero h1').textContent(), 'alic***@example.com')
    for (const width of [504, 390, 320, 280]) {
      await page.setViewportSize({ width, height: 820 })
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle('dark', dark),
        width === 320
      )
      for (const idx of [1, 2, 3, 4]) {
        await tab(idx)
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth),
          width,
          'overflow ' + width + ' / ' + idx
        )
        if (process.env.SHOTS)
          await page.screenshot({
            path: resolve(process.env.SHOTS, width + '-' + idx + '.png'),
            fullPage: true
          })
      }
    }
    await page.setViewportSize({ width: 504, height: 840 })
    await tab(1)
    await page.selectOption('.pause select', '30m')
    await page.selectOption('.pause select', 'none')
    await click('.monitor .toggle')
    await click('.monitor .toggle')
    await click('.foot button')
    await click('.seg button')
    assert.match(await page.locator('.mode').textContent(), /仅监控/)
    await click('.seg button:last-child')
    const slider = page.locator('input[type=range]').first()
    const box = await slider.boundingBox()
    const y = box.y + box.height / 2
    await page.mouse.move(box.x + box.width * 0.5, y)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.8, y, { steps: 6 })
    await page.evaluate(() => push())
    await page.waitForTimeout(320)
    assert.equal(
      await page.evaluate(() => calls.some((c) => c[0] === 'guard.updateAccountPolicy')),
      false
    )
    await page.mouse.move(box.x + box.width * 0.9, y, { steps: 5 })
    const expected = Number(await slider.inputValue())
    assert.ok(expected > 50)
    await page.mouse.up()
    await page.waitForTimeout(320)
    assert.equal(await slider.inputValue(), String(expected))
    const writes = await page.evaluate(() => calls.filter((c) => c[0] === 'guard.updateAccountPolicy'))
    assert.equal(writes.length, 1)
    assert.equal(writes[0][1].patch.sessionWarningPercent, expected)
    await click('.shut .expand')
    assert.match(await page.locator('.open strong').textContent(), /owne/)
    await click('.open .toggle')
    assert.equal(await page.locator('.slide').count(), 6)
    await tab(3)
    await click('.summary button')
    await tab(4)
    await click('.filters button:nth-child(2)')
    assert.equal(await page.locator('.event').count(), 1)
    await click('.clear')
    await click('.notice .link')
    assert.equal(await page.locator('.event').count(), 1)
    await click('.clear')
    await click('.notice .btn')
    assert.match(await page.locator('.empty').textContent(), /暂无保护记录/)
    await tab(1)
    await page.evaluate(() => {
      Object.assign(snap.accounts[2], {
        state: 'breached',
        stateReason: '额度已越线',
        latchedProtected: true
      })
      snap.workingCodexAgents = [{ title: '<img src=x>', workspace: 'sample' }]
      push()
    })
    assert.match(await page.locator('.task').textContent(), /<img src=x>/)
    assert.equal(await page.locator('.task img').count(), 0)
    await page.evaluate(() => {
      Object.assign(snap, { accounts: [], cliOk: false, cliError: 'runtime unavailable' })
      push()
    })
    assert.match(await page.locator('.banner').textContent(), /runtime unavailable/)
    assert.deepEqual(errors, [])
    console.log('Panel browser checks passed')
  } finally {
    await browser.close()
  }
}
run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
