/** 登录名口径（B-01 设计 §4.1，F-498）：登录名就是 users.email，输入 trim 后转小写，与库里的 CHECK 一致。 */
export const normalizeLoginName = (input: string): string => input.trim().toLowerCase();

const VIRTUAL_SUFFIX = '@virtualaccount.invalid';

/**
 * F-498：空登录名没有输入能匹配；0211 为离职导入生成的虚拟登录名（`@virtualaccount.invalid`）即使 active、
 * 有凭据、密码正确也不可登录，也不能被发放设密链接。登录与发放两条路径都调这一个函数。
 */
export function isLoginNameUsable(email: string | null | undefined): boolean {
  const name = normalizeLoginName(email ?? '');
  return name !== '' && !name.endsWith(VIRTUAL_SUFFIX);
}
