/**
 * 子会话树构建的测试。
 *
 * 夹具是手写的 header 列表，形状对齐 `SessionPersistenceSnapshot.header`
 * （`id` / `parentSession` / `createdAt` / `delegationDepth` / `origin`）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDescendants, summarizeChildren } from '../lib/tree.js';

/** 造一个会话快照。 */
function snap(id, parentSession, createdAt = 0, depth = parentSession === undefined ? 0 : 1) {
  return { header: { id, ...(parentSession === undefined ? {} : { parentSession }), createdAt, delegationDepth: depth, origin: depth > 0 ? 'subagent' : undefined } };
}

test('没有子会话时返回空数组', () => {
  assert.deepEqual(buildDescendants([snap('root'), snap('other')], 'root'), []);
});

test('单层子会话按创建时间升序', () => {
  const snapshots = [snap('root'), snap('c2', 'root', 200), snap('c1', 'root', 100)];
  const descendants = buildDescendants(snapshots, 'root');
  assert.deepEqual(descendants.map((item) => item.id), ['c1', 'c2']);
  assert.deepEqual(descendants.map((item) => item.depth), [1, 1]);
  assert.equal(descendants[0].parentId, 'root');
});

test('只收自己的后代，别家的子会话不算进来', () => {
  const snapshots = [snap('root'), snap('a'), snap('a1', 'a'), snap('b1', 'b')];
  assert.deepEqual(buildDescendants(snapshots, 'root').map((item) => item.id), []);
  assert.deepEqual(buildDescendants(snapshots, 'a').map((item) => item.id), ['a1']);
});

test('深层后代（目前本机还没有，但按递归实现）', () => {
  const snapshots = [snap('root'), snap('c', 'root', 1), snap('gc', 'c', 2, 2)];
  const descendants = buildDescendants(snapshots, 'root');
  assert.deepEqual(descendants.map((item) => [item.id, item.depth]), [['c', 1], ['gc', 2]]);
});

test('脏数据里的环不会死循环（可达的环也只走一遍）', () => {
  const snapshots = [
    snap('root'),
    snap('x', 'root', 1),
    snap('y', 'x', 2, 2),
    { header: { id: 'z', parentSession: 'y', createdAt: 3 } },
    { header: { id: 'x', parentSession: 'z', createdAt: 4 } }, // 与已有的 x 成环
  ];
  const descendants = buildDescendants(snapshots, 'root');
  assert.deepEqual(descendants.map((item) => item.id), ['x', 'y', 'z']);
});

test('同一会话被重复列出时只算一次', () => {
  const snapshots = [snap('root'), snap('c', 'root', 1), snap('c', 'root', 1)];
  assert.equal(buildDescendants(snapshots, 'root').length, 1);
});

test('缺失 header 的快照被跳过', () => {
  assert.deepEqual(buildDescendants([null, {}, { header: null }, snap('root')], 'root'), []);
});

test('汇总：金额与调用数累加，并统计运行中的子会话数', () => {
  const summary = summarizeChildren([
    { microFen: 100_000_000, calls: 10, running: false },
    { microFen: 50_000_000, calls: 5, running: true },
    { microFen: 0, calls: 0 },
  ]);
  assert.deepEqual(summary, { microFen: 150_000_000, calls: 15, count: 3, running: 1 });
});

test('汇总：空列表与脏字段不炸', () => {
  assert.deepEqual(summarizeChildren([]), { microFen: 0, calls: 0, count: 0, running: 0 });
  assert.deepEqual(summarizeChildren([{ microFen: Number.NaN }, null]).microFen, 0);
});
