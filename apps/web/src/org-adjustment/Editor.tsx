import { Button, Col, Row, Space, Tree, type TreeDataNode } from 'antd';
import { PageState } from '../foundation/PageState.js';
import { RemoteContent, useRemote } from '../org/page-support.js';
import { labels, text } from './messages.js';
import { detailPath, previewRows, type PreviewNode } from './model.js';
import { NodeName } from './Preview.js';

function metric(label: string, value: number | null | undefined, delta = false) {
  if (typeof value !== 'number') return null;
  return <span>{`${label} ${delta && value > 0 ? '+' : ''}${value}`}</span>;
}

function treeNode(node: PreviewNode): TreeDataNode {
  const { key, positionDelta, establishment, establishmentDelta, children } = node;
  return {
    key,
    title: (
      <Space wrap>
        <NodeName node={node} />
        {metric(text.positionDelta, positionDelta, true)}
        {metric(text.establishment, establishment)}
        {metric(text.establishmentDelta, establishmentDelta, true)}
      </Space>
    ),
    children: children.map(treeNode),
  };
}

export function Editor({ id, back }: { id: string; back(): void }) {
  const preview = useRemote<{ roots: PreviewNode[]; effectiveDate?: string }>(`${detailPath(id)}/preview`);
  const data = preview.data;
  return (
    <div className="oa-detail" role="region" aria-label={text.editorTitle}>
      <div className="oa-section-heading">
        <h2>{text.editorTitle}</h2>
        <Button onClick={back}>{text.back}</Button>
      </div>
      <Row gutter={16}>
        <Col span={16}>
          <section aria-label={text.preview}>
            <h3>
              {text.preview} {data?.effectiveDate && `${labels.effectiveDate} ${data.effectiveDate}`}
            </h3>
            <RemoteContent state={preview}>
              {data?.roots.length ? (
                <Tree defaultExpandAll selectable={false} treeData={previewRows(data.roots, false).map(treeNode)} />
              ) : (
                <PageState kind="empty" />
              )}
            </RemoteContent>
          </section>
        </Col>
        <Col span={8}>
          <section aria-label={text.action}>
            <h3>{text.action}</h3>
          </section>
        </Col>
      </Row>
    </div>
  );
}
