// 密钥类环境变量的隔离与监测（甲-6a③-2 r3）。必须在被测模块之前导入，监测从收集阶段一直到 afterAll 清理。
// process.env 上的密钥类名字只读写内存里的临时覆盖层，绝不透传到真实环境；紧邻的调用方是测试文件本身时记为违规。
import { afterAll } from 'vitest';

const secretName = /(KEY|SECRET|PEPPER|HMAC|TOKEN|PASSWORD|SALT)/;
const original = process.env;
const overlay = new Map<string, string>();
export const violations: string[] = [];

function record(op: string, name: string | symbol): void {
  if (typeof name !== 'string' || !secretName.test(name)) return;
  const caller = (new Error().stack ?? '')
    .split('\n')
    .slice(1)
    .find((line) => !line.includes('key-env-guard'));
  if (caller?.includes('AC-SEC-jia6a3-key-inventory.test')) violations.push(`${op} ${name}`);
}

type Access = (op: string, name: string | symbol) => void;

/**
 * 以 base 为原环境造守卫代理；覆盖层与记录函数可注入，便于用合成环境单测（不碰真实 process.env）。
 * 代理目标是空对象、base 只留在闭包里：目标若是原环境，引擎的不变式检查会读它的属性描述符，触发原生环境读取。
 * 密钥类名字（及覆盖层已有的名字）只看覆盖层，其余名字显式委托给 base；描述符一律报 configurable，空目标才不抛错。
 */
export function makeGuardedEnv(base: NodeJS.ProcessEnv, layer: Map<string, string>, onAccess: Access) {
  const direct = (name: string | symbol): name is string =>
    typeof name === 'string' && (secretName.test(name) || layer.has(name));
  return new Proxy({} as NodeJS.ProcessEnv, {
    get: (_, name) => (onAccess('get', name), direct(name) ? layer.get(name) : Reflect.get(base, name)),
    has: (_, name) => (direct(name) ? layer.has(name) : Reflect.has(base, name)),
    set: (_, name, value) => {
      onAccess('set', name);
      return direct(name) ? Boolean(layer.set(name, String(value))) : Reflect.set(base, name, value);
    },
    deleteProperty: (_, name) => {
      onAccess('delete', name);
      return direct(name) ? (layer.delete(name), true) : Reflect.deleteProperty(base, name);
    },
    ownKeys: () => [...Reflect.ownKeys(base).filter((name) => !direct(name)), ...layer.keys()],
    getOwnPropertyDescriptor: (_, name) => {
      if (direct(name)) {
        return layer.has(name)
          ? { value: layer.get(name), writable: true, enumerable: true, configurable: true }
          : undefined;
      }
      const found = Reflect.getOwnPropertyDescriptor(base, name);
      return found && { ...found, configurable: true };
    },
    defineProperty: (_, name, descriptor) =>
      direct(name)
        ? Boolean(layer.set(name, String(descriptor.value)))
        : Reflect.defineProperty(base, name, descriptor),
  });
}

process.env = makeGuardedEnv(original, overlay, record);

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
