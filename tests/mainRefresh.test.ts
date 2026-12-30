import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshMain, parseMainRoute } from '../src/services/mainRefresh';

const main = 'session-11111111-1234-1234-1234-123456789abc';
const target = 'session-22222222-1234-1234-1234-123456789abc';
const before = { main, generation: 1, sessions: [main] };
const id = '11111111-1234-1234-1234-123456789abc';
const next = { main: target, previous: main, generation: 2, sessions: [main, target], refreshId: id };
const tick = async () => {};

test('lost reply polls without submitting a second switch', async () => {
  const calls: string[] = [];
  const result = await refreshMain(before, id, async (endpoint, args) => {
    calls.push(endpoint);
    if (calls.length === 1) {
      assert.deepEqual(args, { id, main, generation: 1, confirm: true });
      throw Error('lost');
    }
    return calls.length === 2 ? before : next;
  }, tick);
  assert.equal(result.main, target);
  assert.deepEqual(calls, ['xiaojing/refresh', 'xiaojing/route', 'xiaojing/route']);
});
test('unavailable, concurrent and incomplete switches do not redirect', async () => {
  assert.throws(() => parseMainRoute({ ...next, sessions: [main] }));
  await assert.rejects(refreshMain(before, id, async () => ({...before, status:'busy'}), tick), /忙/);
  await assert.rejects(refreshMain(before, id, async () => ({...before, error:{id,reason:'failed'}}), tick), /未完成/);
  await assert.rejects(refreshMain(before, id, async () => ({...next,refreshId:'other'}), tick), /变更/);
});
