// 密钥类环境变量的隔离与监测（甲-6a③-2 r3）。必须在被测模块之前导入，监测从收集阶段一直到 afterAll 清理。
// process.env 上的密钥类名字只读写内存里的临时覆盖层，绝不透传到真实环境；紧邻的调用方是测试文件本身时记为违规。
import { afterAll } from 'vitest';

const secretName = /(KEY|SECRET|PEPPER|HMAC|TOKEN|PASSWORD|SALT)/;
const original = process.env;
const overlay = new Map<string, string>();
export const violations: string[] = [];

const direct = (name: string | symbol) => typeof name === 'string' && (secretName.test(name) || overlay.has(name));
function record(op: string, name: string | symbol): void {
  if (typeof name !== 'string' || !secretName.test(name)) return;
  const caller = (new Error().stack ?? '')
    .split('\n')
    .slice(1)
    .find((line) => !line.includes('key-env-guard'));
  if (caller?.includes('AC-SEC-jia6a3-key-inventory.test')) violations.push(`${op} ${name}`);
}

process.env = new Proxy(original, {
  get: (target, name, receiver) => (
    record('get', name),
    direct(name) ? overlay.get(String(name)) : Reflect.get(target, name, receiver)
  ),
  has: (target, name) => (direct(name) ? overlay.has(String(name)) : Reflect.has(target, name)),
  set: (target, name, value, receiver) => {
    record('set', name);
    return direct(name)
      ? Boolean(overlay.set(String(name), String(value)))
      : Reflect.set(target, name, value, receiver);
  },
  deleteProperty: (target, name) => {
    record('delete', name);
    return direct(name) ? (overlay.delete(String(name)), true) : Reflect.deleteProperty(target, name);
  },
});

/** 每个用例前后调用：覆盖层清空，用例内按生产模式（缺密钥不随机补）跑。 */
export const resetKeyEnv = (active: boolean) => {
  overlay.clear();
  if (active) overlay.set('NODE_ENV', 'production');
};
export const setKeyEnv = (name: string, value: string | undefined) =>
  value === undefined ? overlay.delete(name) : overlay.set(name, value);
// 本模块的 afterAll 先于测试文件的注册、按栈顺序最后执行：测试文件自己的清理也在监测之内，之后才换回原引用并核对。
afterAll(() => {
  process.env = original;
  if (violations.length > 0) throw new Error(`测试文件碰了原环境里的密钥类变量：${violations.join(', ')}`);
});
