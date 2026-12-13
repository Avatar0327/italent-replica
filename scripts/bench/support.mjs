import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// StaffPage 的默认分页与 employeeQuery 的姓名筛选。
export function staffPath(page, name) {
  const params = new URLSearchParams({ page, pageSize: 15 });
  if (name) params.set('employeeName', name);
  return 'personnel/employees?' + params;
}

export function checkPage({ page, items }, expected, ids, filter) {
  assert.equal(page, expected);
  assert.equal(items.length, 15);
  if (filter) assert(items.every((x) => x.name === filter));
  else assert.deepEqual(items.map((x) => x.id).sort(), ids.slice((page - 1) * 15, page * 15).sort());
}

export function checkTree({ roots, total }, ids) {
  const flatten = (nodes) => nodes.flatMap((node) => [node.id, ...flatten(node.children)]);
  const actual = flatten(roots);
  assert.equal(total, 300);
  assert.equal(new Set(actual).size, 300);
  assert.deepEqual(actual.sort(), [...ids].sort());
}

export async function withDatabase(url, connect, work) {
  const name = 'italent_t_' + randomUUID().replaceAll('-', '');
  const target = new URL(url);
  target.pathname = '/' + name;
  const admin = connect(url, { max: 1 });
  try {
    const query = admin.db.$client;
    await query`CREATE DATABASE ${query(name)}`;
    try {
      const handle = connect(target.href, { max: 5 });
      try {
        await handle.migrate();
        await work(handle.db);
      } finally {
        await handle.close();
      }
    } finally {
      await query`DROP DATABASE IF EXISTS ${query(name)} WITH (FORCE)`;
    }
  } finally {
    await admin.close();
  }
}
