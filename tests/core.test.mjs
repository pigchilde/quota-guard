import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  classifyMetricWindow, classifyWorkspaceCategory, createEmptyConfigV2,
  DEFAULT_ACCOUNT_POLICY_V2, DEFAULT_GUARD_SETTINGS_V2, DEFAULT_PROVIDER_POLICY,
  normalizeThresholdRule
} from '../src/types.ts'

test('manifest settings agree with safe startup defaults and launch scope', () => {
  const { contributes } = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url)))
  assert.deepEqual(contributes.hooks, [{ event: 'agent.launch.before' }])
  const settings = Object.fromEntries(contributes.settings.map(s => [s.key, s.default]))
  assert.deepEqual(settings, DEFAULT_GUARD_SETTINGS_V2)
  assert.deepEqual(contributes.settings.find(s => s.key === 'language').enum, ['auto', 'zh-CN', 'en'])
  assert.equal(DEFAULT_PROVIDER_POLICY.mode, 'monitor_only')
  assert.equal(DEFAULT_ACCOUNT_POLICY_V2.allowSwitchIn, false)
  assert.equal(DEFAULT_ACCOUNT_POLICY_V2.crossWorkspaceConfirmed, false)
  const { global } = createEmptyConfigV2()
  assert.deepEqual([global.defaultShortWindowPercent, global.defaultLongWindowPercent].map(
    ({ warning, protect, reserve }) => [warning, protect, reserve]
  ), [[35, 30, 10], [20, 15, 10]])
})

test('invalid durations never imply a short window', () => {
  for (const duration of [null, NaN, Infinity, 0, -1]) {
    for (const fallback of ['none', 'short', 'long']) {
      assert.equal(classifyMetricWindow(duration, fallback), fallback)
    }
  }
  assert.equal(classifyMetricWindow(480, 'none'), 'short')
  assert.equal(classifyMetricWindow(481, 'none'), 'long')
})

test('threshold ordering and caps survive malformed inputs', () => {
  const values = [NaN, Infinity, -1, 0, 9.5, 80, 91, 101]
  for (const warning of values) for (const protect of values) for (const reserve of values) {
    const raw = { warning, protect, reserve }
    const p = normalizeThresholdRule({ ...raw, unit: '%' })
    assert.ok(0 <= p.reserve && p.reserve <= p.protect && p.protect <= p.warning)
    assert.ok(p.reserve <= 80 && p.protect <= 90 && p.warning <= 95)
    const s = normalizeThresholdRule({ ...raw, unit: 'currency' }, 'lower_is_better')
    assert.ok(0 <= s.warning && s.warning <= s.protect && s.protect <= s.reserve && Number.isFinite(s.reserve))
  }
})

test('personal grants require a recognized plan and no contradictory organization signal', () => {
  for (const label of ['Personal', 'Personal (Plus)', '  PERSONAL (Pro)  ', 'Personal (Free)', 'Personal( Go )', 'Personal(Plus)']) {
    assert.equal(classifyWorkspaceCategory(label), 'personal')
    assert.notEqual(classifyWorkspaceCategory(label, 'enterprise'), 'personal')
  }
  for (const label of ['Personalytics', 'Personal Studio', 'Personal Team', 'Personal (Enterprise)',
    'Personal (Custom)', 'Acme', 'Team', 'Personal' + ' '.repeat(100000) + 'Business']) {
    assert.equal(classifyWorkspaceCategory(label, 'consumer'), 'organization')
  }
  for (let i = 0; i < 10000; i++) {
    assert.equal(classifyWorkspaceCategory(`Personal Team ${i}`), 'organization')
  }
  for (const auth of ['consumer', 'personal']) assert.equal(classifyWorkspaceCategory(' ', auth), 'personal')
  for (const auth of ['enterprise', 'organization', 'workspace']) {
    assert.equal(classifyWorkspaceCategory(null, auth), 'organization')
  }
  for (const auth of [undefined, 'other']) assert.equal(classifyWorkspaceCategory(null, auth), 'unknown')
})
