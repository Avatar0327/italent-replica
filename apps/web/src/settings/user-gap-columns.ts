import { m } from './messages.js';
/** 原站列结构；现有用户接口不提供这些字段。只保留空占位，不把合成值拼到真实用户上。
 *  只有列标题和宽度、没有合成数据，不算替身，生产构建照常保留（DEC-1281）。 */
export const internalUserGaps = [
  { key: 'loginPhone', title: m.loginPhone, width: 128 },
  { key: 'contactPhone', title: m.contactPhone, width: 128 },
  { key: 'department', title: m.department, width: 128 },
  { key: 'job', title: m.job, width: 128 },
  { key: 'employeeCode', title: m.employeeCode, width: 128 },
  { key: 'hireDate', title: m.hireDate, width: 93 },
  { key: 'manager', title: m.manager, width: 118 },
];
