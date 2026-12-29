import { assert, describe, test } from 'orca/testing'
import { makeSnapshot } from '../tests/snapshot'
import {
  classifyLogCategory,
  debouncedDrafts,
  filterAccounts,
  formatWindowLabel,
  groupChecksV2,
  sortAccountsActiveFirst,
  thresholdDraftManager,
  timeText
} from './panel-model'

describe('Quota Guard 2.0 panel model', () => {
  test('orders active accounts first and filters by query / activeOnly', () => {
    const accounts = makeSnapshot().providers[0].accounts
    const reversed = [...accounts].reverse()
    const ordered = sortAccountsActiveFirst(reversed)
    assert.equal(ordered[0].isActive, true)
    assert.equal(filterAccounts(ordered, 'owne', false).length, 1)
    assert.equal(filterAccounts(ordered, '', true).length, 1)
  })

  test('groups checks by severity and classifies v2 log categories in zh-CN and en', () => {
    const snap = makeSnapshot()
    const grouped = groupChecksV2(snap.envCheck.items)
    assert.deepEqual(
      grouped.map((g) => g.status),
      ['danger', 'warning', 'manual', 'ok']
    )
    assert.equal(classifyLogCategory(snap.logs[0], 'zh-CN').label, '策略')
    assert.equal(classifyLogCategory(snap.logs[0], 'en').label, 'Policy')
  })

  test('formats dynamic windows and relative times in zh-CN and en', () => {
    assert.equal(
      formatWindowLabel(
        { label: 'Monthly', windowMinutes: 43200, windowClass: 'long', metricKey: 'monthly' },
        'zh-CN'
      ),
      '每月'
    )
    assert.equal(
      formatWindowLabel(
        { label: 'Custom', windowMinutes: 120, windowClass: 'short', metricKey: 'c' },
        'en'
      ),
      '2h'
    )
    const now = 1_800_000_000_000
    assert.equal(timeText(now - 2_000, false, now, 'zh-CN'), '刚刚')
    assert.equal(timeText(now - 2_000, false, now, 'en'), 'just now')
  })

  test('default thresholds keep the latest edit while an earlier save is pending', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const writes: number[] = []
    const settled: number[] = []
    const queue = debouncedDrafts<string, { warning: number }>(
      async (_key, value) => {
        writes.push(value.warning)
        await gate
      },
      (_key, value) => settled.push(value.warning)
    )
    queue.set('short', { warning: 36 })
    queue.flushAll()
    queue.set('short', { warning: 37 })
    queue.set('short', { warning: 38 })
    queue.flushAll()
    assert.deepEqual(writes, [36])
    assert.equal(queue.get('short')?.warning, 38)
    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(writes, [36, 38])
    assert.deepEqual(settled, [38])
    assert.equal(queue.get('short'), undefined)
  })

  test('batches per-account threshold drafts without losing newer edits', async () => {
    const writes: Array<[string, unknown]> = []
    let settles = 0
    const mgr = thresholdDraftManager(
      async (key, gt) => {
        writes.push([key, structuredClone(gt)])
        await new Promise((r) => setTimeout(r, 10))
      },
      () => settles++,
      15
    )
    const base = { warning: 35, protect: 30, reserve: 10, unit: '%' as const }
    mgr.edit('codex:host:a', 'default', 'session', base, 'warning', 45)
    mgr.edit('codex:host:a', 'default', 'session', base, 'protect', 25)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(writes.length, 1)
    assert.equal(settles, 1)
  })
})
