/// <reference lib="dom" />
/**
 * 前端验收测试收尾：清掉 antd message 提示并断言提示节点清零（F-587 抽出，F-590 三处共用）。
 * 提示有两种挂法：
 * - 静态 message（import { message } from 'antd'）挂在 antd 自己的 React 根里，卸测试根、清 body 都卸不掉它；
 * - App.useApp() 的 message 挂在测试根里的 App 组件下，卸测试根时随之卸载。
 * 所以必须在卸测试根之后调用：剩下的只可能是静态提示，这里把它清掉；仍有节点即判红。
 * message.destroy() 只让提示转入离场；happy-dom 不跑 CSS 动画，离场结束事件不会自己来，提示的 Notice 一直挂着，
 * 它的 3 秒自动关闭定时器也就一直不清；测试环境销毁（删掉全局 window）后它才到期，就留下
 * “ReferenceError: window is not defined” 未处理错误（F-587）。这里补发离场结束事件让离场走完，
 * Notice 卸载时清掉自己的定时器（rc-notification 默认 pauseOnHover，卸载即 clearTimeout）。
 * 静态提示的容器挂在 body 上、之后复用：用到静态提示的文件只清提示、不清 body，否则后续用例的提示渲染到已脱离的容器。
 * 离场等待用真实时间片：用了假定时器的文件先恢复真实定时器再调用。
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect } from 'vitest';

const requireWeb = createRequire(resolve('apps/web/package.json'));
const { act } = requireWeb('react');
// 静态 message 的 holder 在首次调用静态 API（含 destroy）时才建，建时要用 React 19 兼容补丁的渲染函数；
// 不装补丁 antd 报“[antd: compatible]”，静态提示也渲染不出来，清零断言只读到空列表（F-590 r1 P3-1）。
// 与入口 main.tsx、F568 同一份补丁；Node 的 require 缓存保证重复加载只生效一次。
requireWeb('@ant-design/v5-patch-for-react-19');
const { message } = requireWeb('antd');

export async function clearMessages() {
  await act(async () => message.destroy());
  const notices = () => Array.from(document.querySelectorAll('.ant-message-notice-wrapper'));
  // 离场要先走到 active 步骤（按动画帧推进）才认结束事件，所以逐个时间片补发，直到节点全部移除。
  for (let tick = 0; tick < 50 && notices().length > 0; tick += 1)
    await act(async () => {
      for (const node of notices()) node.dispatchEvent(new Event('animationend'));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
  expect(notices(), '提示节点未清零，自动关闭定时器会残留到环境销毁后').toEqual([]);
}
