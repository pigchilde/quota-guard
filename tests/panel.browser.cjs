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
      if (path === '/src/') {
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html><head></head><body></body></html>'
        })
      }
      if (path === '/assets/icon.png' || path === '/src/panel.css') {
        return route.fulfill({ path: resolve(path.slice(1)) })
      }
      return route.abort()
    })

    await page.goto('https://panel.test/src/')
    const bundle = (entry, globalName) =>
      buildSync({ entryPoints: [entry], bundle: true, globalName, write: false }).outputFiles[0].text
    await page.addScriptTag({ content: bundle('tests/snapshot.ts', 'fixture') })

    await page.evaluate(() => {
      const snap = (window.snap = fixture.makeSnapshot())
      window.calls = []
      window.orca = {
        plugin: {
          on(_name, handler) {
            window.push = () => handler(structuredClone(snap))
          },
          async request(name, input) {
            calls.push([name, input])
            if (name === 'guard.setGlobalPolicy') {
              if (window.holdThreshold && input.defaultShortWindowPercent) {
                window.holdThreshold = false
                await new Promise((resolve) => {
                  window.releaseThreshold = resolve
                })
              }
              Object.assign(snap.config.global, input)
              if (input.locale === 'en' || input.locale === 'zh-CN') snap.locale = input.locale
            }
            if (name === 'guard.setGlobalPause') {
              snap.config.global.globalPausedUntil = input.preset === 'none' ? null : Date.now() + 60000
            }
            if (name === 'guard.getAccountDetail') {
              const acc = snap.providers
                .flatMap((p) => p.accounts)
                .find((a) => a.accountKey === input.accountKey)
              return structuredClone({ ...acc, displayLabel: 'Full detail', summaryOnly: false })
            }
            if (name === 'guard.setProviderPause') {
              const prov = snap.providers.find((p) => p.providerId === input.providerId)
              prov.policy.pausedUntil = input.preset === 'none' ? null : Date.now() + 60000
            }
            if (name === 'guard.setProviderPolicy') {
              const prov = snap.providers.find((p) => p.providerId === input.providerId)
              if (prov) Object.assign(prov.policy, input.patch)
            }
            if (name === 'guard.setAccountPolicy') {
              for (const p of snap.providers) {
                const a = p.accounts.find((x) => x.accountKey === input.accountKey)
                if (a) Object.assign(a.policy, input.patch)
              }
            }
            if (name === 'guard.clearLogs') snap.logs = []
            if (name === 'guard.switchAccountNow') {
              return {
                ok: true,
                verifyState: 'confirmed_active',
                message: 'Switched',
                snapshot: structuredClone(snap)
              }
            }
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

    // Multi-provider sections visible (Codex, Antigravity multi-group, ZCode platform-level)
    assert.equal(await page.locator('.hero h1').textContent(), 'alic***@example.com')
    assert.ok((await page.locator('.provider-section').count()) >= 3)
    assert.ok((await page.locator('.quota-group').count()) >= 2)

    // Compatibility foldout shows Claude (configured_no_quota) calmly
    await click('.compat-toggle')
    assert.match(await page.locator('.compat-box').textContent(), /Claude/)

    // Responsive layout check across viewports and dark mode (no horizontal overflow)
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
      }
    }

    // Search input retains focus across worker snapshot pushes (IME/input stability)
    await page.setViewportSize({ width: 504, height: 840 })
    await tab(1)
    const search = page.locator('.search-input')
    await search.focus()
    await search.fill('ZCode')
    await page.evaluate(() => push())
    assert.equal(await page.evaluate(() => document.activeElement?.className), 'search-input')
    await search.fill('')

    // A later snapshot supersedes expanded detail, including policy and identity changes.
    await page.evaluate(() => {
      snap.providers[0].accounts[1].summaryOnly = true
      push()
    })
    await click('[data-key="detail:codex:host:acc-own"]')
    const own = page.locator('[data-account-key="codex:host:acc-own"]')
    assert.match(await own.textContent(), /Full detail/)
    await page.evaluate(() => {
      Object.assign(snap.providers[0].accounts[1], {
        summaryOnly: false,
        displayLabel: 'Updated account'
      })
      snap.providers[1].accounts[0].groups = []
      push()
    })
    assert.match(await own.textContent(), /Updated account/)
    assert.equal(await page.locator('.box .hero').count(), 0)
    await page.evaluate(() => {
      snap.providers[1].discoveryStatus = 'disconnected'
      snap.providers[1].policy.hidden = true
      push()
    })
    assert.equal(await page.locator('.compat-box [data-key="dismiss:antigravity"]').count(), 1)
    await page.setViewportSize({ width: 280, height: 820 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 280)
    await page.setViewportSize({ width: 504, height: 840 })
    await click('[data-key="unhide:antigravity"]')
    assert.equal(
      await page
        .locator('[data-provider-section="antigravity"] [data-key="dismiss:antigravity"]')
        .count(),
      1
    )

    // Policy tab: language switch to en & back, and threshold slider edit
    await tab(2)
    await page.selectOption('select[aria-label="界面语言"]', 'en')
    assert.match(await page.locator('nav').textContent(), /Overview/)
    await page.selectOption('select[aria-label="Language"]', 'zh-CN')
    assert.match(await page.locator('nav').textContent(), /概览/)

    const pause = page.locator('select[aria-label="Codex 平台暂停"]')
    const resume = pause.locator('option[value="none"]')
    assert.equal(await pause.locator('option').first().isDisabled(), true)
    assert.equal(await resume.count(), 0)
    await pause.selectOption('30m')
    assert.ok(await page.evaluate(() => snap.providers[0].policy.pausedUntil > Date.now()))
    assert.equal(await resume.count(), 1)
    assert.equal(await pause.locator('option').first().isDisabled(), true)
    await pause.selectOption('none')
    assert.equal(await page.evaluate(() => snap.providers[0].policy.pausedUntil), null)
    assert.equal(await resume.count(), 0)

    // Hold the first save while the user keeps typing and a stale snapshot arrives.
    await page.evaluate(() => {
      window.holdThreshold = true
    })
    for (const key of ['defaultShortWindowPercent', 'defaultLongWindowPercent']) {
      const slider = page.locator('[data-key="' + key + ':warning"]')
      const before = Number(await slider.inputValue())
      await slider.press('ArrowRight')
      const short = key === 'defaultShortWindowPercent'
      if (short) await page.waitForFunction(() => Boolean(window.releaseThreshold))
      await slider.press('ArrowRight')
      await slider.press('ArrowRight')
      await page.evaluate(() => push())
      assert.equal(Number(await slider.inputValue()), before + 3)
      if (short) await page.evaluate(() => window.releaseThreshold())
      await page.waitForFunction(({ key, expected }) => snap.config.global[key].warning === expected, {
        key,
        expected: before + 3
      })
      assert.equal(Number(await slider.inputValue()), before + 3)
      const writes = await page.evaluate(
        (key) => calls.filter(([name, input]) => name === 'guard.setGlobalPolicy' && input[key]).length,
        key
      )
      assert.equal(writes, short ? 2 : 1)
    }

    // A new spend rule must increase from warning to reserve. The focused
    // numeric editor survives a push and renders deferred changes on blur.
    await page.evaluate(() => {
      const group = snap.providers[0].accounts[0].groups[0]
      group.metrics.push({
        ...group.metrics[0],
        metricKey: 'api_spend',
        semantic: 'spend',
        direction: 'lower_is_better',
        threshold: null,
        unit: 'currency',
        currency: 'USD',
        windowMinutes: null,
        label: 'Spend'
      })
      push()
    })
    const numbers = page.locator('.num-input')
    assert.deepEqual(
      await numbers.evaluateAll((inputs) => inputs.map((n) => n.valueAsNumber)),
      [1, 5, 10]
    )
    await numbers.first().focus()
    await page.evaluate(() => {
      snap.providers[0].accounts[0].groups[0].metrics.at(-1).threshold = {
        warning: 20,
        protect: 40,
        reserve: 60,
        unit: 'currency',
        currency: 'USD'
      }
      push()
    })
    assert.equal(await numbers.first().inputValue(), '1')
    await numbers.first().blur()
    await page.waitForFunction(() => document.querySelector('.num-input')?.value === '20')
    await numbers.first().fill('25')
    await numbers.first().blur()
    await page.waitForFunction(() =>
      calls.some(
        ([name, input]) =>
          name === 'guard.setAccountPolicy' &&
          input.patch.groupThresholds?.default?.api_spend?.warning === 25
      )
    )

    // Checks & Logs tabs
    await tab(3)
    await click('.summary button')
    await tab(4)
    await page.evaluate(() => {
      snap.logs.push({ ...snap.logs[0], id: 'log-2', providerId: 'zcode', title: 'ZCode log' })
      push()
    })
    await click('[data-key="log-prov:zcode"]')
    await page.evaluate(() => {
      snap.logs.pop()
      push()
    })
    assert.match(await page.locator('article').textContent(), /更新备用账号/)
    await click('.clear')
    await click('.notice .btn')
    assert.match(await page.locator('.empty').textContent(), /暂无保护记录/)

    // Offline-with-cache & 0-account states + XSS safety
    await tab(1)
    await page.evaluate(() => {
      snap.workingAgents = [
        {
          sessionId: 's1',
          agent: 'codex',
          providerId: 'codex',
          title: '<img src=x>',
          workspace: 'ws',
          kind: 'chat'
        }
      ]
      snap.cliOk = false
      snap.cliError = 'runtime unavailable'
      push()
    })
    assert.match(await page.locator('.task').textContent(), /<img src=x>/)
    assert.equal(await page.locator('.task img').count(), 0)
    assert.match(await page.locator('.banner').textContent(), /runtime unavailable/)

    // 0-account state
    await page.evaluate(() => {
      snap.providers = []
      snap.workingAgents = []
      push()
    })
    assert.match(await page.locator('.empty').textContent(), /未检测到活跃平台/)

    assert.deepEqual(errors, [])
    console.log('Panel 2.0 browser checks passed')
  } finally {
    await browser.close()
  }
}

run().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
