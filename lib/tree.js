/**
 * 子会话树的纯函数层。
 *
 * 一个「对话」在磁盘上不是一条日志：Agent Teams / subagent 每派一个子任务就新建一个
 * 独立会话，header 里用 `parentSession` 指回父会话（本机实测 132 个会话里 81 个是子会话，
 * `delegationDepth` 目前只有 0 和 1，但这里按任意深度写）。
 *
 * 所以「这个对话花了多少」= 本会话 + 它全部后代会话。这层只做图运算，不碰任何 I/O，
 * 便于用伪造的 header 列表跑测试。
 *
 * @module dsh-cost-meter/tree
 */

/** 树的最深层数保护：防止脏数据里出现环导致死循环。 */
const MAX_DEPTH = 8;

/**
 * 从会话快照里建出以 `rootId` 为根的后代列表（广度优先、同层按创建时间升序）。
 *
 * @param snapshots - `SessionPersistenceSnapshot[]`（每项含 `header`）。
 * @param rootId - 根会话 id。
 * @returns `[{ id, header, depth, parentId }]`，不含根自身；无后代时为空数组。
 */
export function buildDescendants(snapshots, rootId) {
  const childrenOf = new Map();
  for (const snapshot of snapshots) {
    const header = snapshot?.header;
    if (header === undefined || header === null) continue;
    const parentId = header.parentSession;
    if (typeof parentId !== 'string' || parentId === '') continue;
    const list = childrenOf.get(parentId) ?? [];
    list.push(header);
    childrenOf.set(parentId, list);
  }
  for (const list of childrenOf.values()) {
    list.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
  }

  const seen = new Set([rootId]);
  const queue = [{ id: rootId, depth: 0 }];
  const descendants = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current.depth >= MAX_DEPTH) continue;
    for (const header of childrenOf.get(current.id) ?? []) {
      if (seen.has(header.id)) continue;
      seen.add(header.id);
      descendants.push({ id: header.id, header, depth: current.depth + 1, parentId: current.id });
      queue.push({ id: header.id, depth: current.depth + 1 });
    }
  }
  return descendants;
}

/**
 * 汇总一组子会话的费用条目。
 *
 * @param items - `[{ microFen, calls, running, ... }]`。
 * @returns `{ microFen, calls, count, running }`。
 */
export function summarizeChildren(items) {
  let microFen = 0;
  let calls = 0;
  let running = 0;
  for (const item of items) {
    microFen += Number.isFinite(item?.microFen) ? item.microFen : 0;
    calls += Number.isFinite(item?.calls) ? item.calls : 0;
    if (item?.running === true) running += 1;
  }
  return { microFen, calls, count: items.length, running };
}
