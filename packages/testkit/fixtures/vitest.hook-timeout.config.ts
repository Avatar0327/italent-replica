import root from '../../../vitest.config.js';

// 沿用根配置（含 hookTimeout 的环境变量解析），只把 include 换成夹具。
// 不能用 mergeConfig：它会把两份 include 数组拼起来，等于把整个仓库的测试都跑一遍。
export default { ...root, test: { ...root.test, include: ['packages/testkit/fixtures/*.fixture.ts'] } };
