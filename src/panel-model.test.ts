import { assert, describe, test } from 'orca/testing'
import { activeFirst, classifyLog, groupChecks, thresholdEdits, timeText } from './panel-model'
import { makeSnapshot } from '../tests/snapshot'

describe('Quota Guard panel', () => {
  test('shows the active account first without mutating worker data', () => {
    const { accounts } = makeSnapshot()
    accounts.reverse()
    assert.equal(activeFirst(accounts)[0].id, 'acc-friend-1')
    assert.equal(accounts[0].id, 'acc-own')
  })
  test('orders risks before manual checks and passed items', () => {
    const { envCheck } = makeSnapshot()
    const groups = groupChecks(envCheck.items)
    assert.deepEqual(
      groups.map((g) => g.items.length),
      [0, 1, 1, 1]
    )
    assert.equal(groups[1].items[0].id, 'system-default')
  })
  test('separates switches from recovery, warnings and changes to settings', () => {
    const item = makeSnapshot().logs[0]
    assert.equal(classifyLog(item), '设置')
    assert.equal(classifyLog({ ...item, level: 'warning' }), '预警')
    assert.equal(classifyLog({ ...item, title: '已手动切回备用账号', level: 'success' }), '切换')
    assert.equal(classifyLog({ ...item, title: '已解除保护', level: 'success' }), '恢复')
  })
  test('formats quota resets and elapsed times', () => {
    assert.equal(timeText(20, true, 21), '等待重置')
    assert.equal(timeText(3720000, true, 0), '1 小时 2 分后重置')
    assert.equal(timeText(0, false, 60000), '1 分钟前')
  })
  test('batches slider edits and keeps separate drafts per account', async () => {
    const saved: unknown[] = []
    const queue = thresholdEdits(
      async (id, p) => {
        saved.push([id, p])
      },
      () => {},
      10
    )
    queue.edit('one', 'sessionWarningPercent', 36)
    queue.edit('one', 'sessionWarningPercent', 37)
    queue.edit('two', 'sessionWarningPercent', 33)
    queue.edit('one', 'weeklyWarningPercent', 23)
    assert.equal(saved.length, 0)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(saved, [
      ['two', { sessionWarningPercent: 33 }],
      ['one', { sessionWarningPercent: 37, weeklyWarningPercent: 23 }]
    ])
    assert.equal(queue.drafts.size, 0)
  })
  test('a late response cannot erase a newer edit', async () => {
    const saved: unknown[] = []
    let done!: () => void
    const waiting = new Promise<void>((resolve) => {
      done = resolve
    })
    const queue = thresholdEdits(
      async (id, p) => {
        saved.push(p)
        await waiting
      },
      () => {}
    )
    queue.edit('one', 'sessionWarningPercent', 36)
    queue.flushAll()
    queue.edit('one', 'sessionWarningPercent', 39)
    queue.flushAll()
    assert.equal(saved.length, 1)
    done()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(saved, [{ sessionWarningPercent: 36 }, { sessionWarningPercent: 39 }])
    assert.equal(queue.drafts.size, 0)
  })
})
