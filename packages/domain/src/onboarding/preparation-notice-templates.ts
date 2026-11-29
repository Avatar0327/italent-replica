/**
 * 入职准备事项站内消息模板（R2-T01 §8）。模板码存在 approval_notifications.template_code，事项名快照在 payload.name，
 * 读取消息列表时用这里的目录渲染标题 / 正文，收件人看到说明文字而不是模板码（DEC-045）。
 * 事项名取登记时的快照，之后事项改名不影响已发出的消息；快照缺失时正文为 null，不输出未替换的占位符。
 */
interface PreparationNoticeTemplate {
  readonly title: string;
  readonly body: string;
}

export const PREPARATION_NOTICE_TEMPLATES: Readonly<Record<string, PreparationNoticeTemplate>> = {
  onboarding_preparation_todo: {
    title: '您有一项入职准备待办',
    body: '请办理入职准备事项「{name}」。',
  },
  onboarding_preparation_urge: {
    title: '入职准备事项催办',
    body: '入职准备事项「{name}」尚未办理，请尽快处理。',
  },
  onboarding_preparation_revoked: {
    title: '入职准备待办已由他人办理',
    body: '入职准备事项「{name}」已由其他办理人完成，您无需再处理。',
  },
  onboarding_preparation_closed: {
    title: '入职准备待办已关闭',
    body: '入职准备事项「{name}」已因入职信息变化或入职办理结束而关闭，您无需再处理。',
  },
  onboarding_preparation_rescheduled: {
    title: '入职准备待办已调整',
    body: '入职准备事项「{name}」因入职信息变化已重新安排，请以最新待办为准。',
  },
};

export interface RenderedPreparationNotice {
  readonly title: string;
  readonly body: string | null;
  readonly sender: null;
}

/** 模板码不在目录里返回 null；名称快照缺失时只有正文为 null。名称用回调替换，`$&`、`$1` 等按原文保留。 */
export function renderPreparationNotice(
  templateCode: string | null,
  payload: Readonly<Record<string, unknown>> | null,
): RenderedPreparationNotice | null {
  const template = templateCode ? PREPARATION_NOTICE_TEMPLATES[templateCode] : undefined;
  if (!template) return null;
  const name = payload?.['name'];
  const body = typeof name === 'string' && name !== '' ? template.body.replace('{name}', () => name) : null;
  return { title: template.title, body, sender: null };
}
