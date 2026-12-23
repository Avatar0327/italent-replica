import { Button, Col, Row, Space, Tree, type TreeDataNode } from 'antd';
import { useState } from 'react';
import { ChangeActions } from './ChangeActions.js';
import { CreateActions } from './CreateActions.js';
import { EditorActions, useDrag } from './EditorActions.js';
import { PageState } from '../foundation/PageState.js';
import { RemoteContent, useRemote } from '../org/page-support.js';
import { labels, text } from './messages.js';
import { detailPath, previewRows, type Detail, type PreviewNode } from './model.js';
import { NodeName } from './Preview.js';

function metric(label: string, value: number | null | undefined, delta = false) {
  if (typeof value !== 'number') return null;
  return <span>{`${label} ${delta && value > 0 ? '+' : ''}${value}`}</span>;
}

function treeNode(node: PreviewNode, drag: ReturnType<typeof useDrag>['drag']): TreeDataNode {
  const { key, positionDelta, establishment, establishmentDelta, children } = node;
  return {
    key,
    title: (
      <Space wrap {...drag(node)}>
        <NodeName node={node} />
        {metric(text.positionDelta, positionDelta, true)}
        {metric(text.establishment, establishment)}
        {metric(text.establishmentDelta, establishmentDelta, true)}
      </Space>
    ),
    children: children.map((child) => treeNode(child, drag)),
  };
}

export function Editor({ row, back, refresh }: { row: Detail; back(): void; refresh(): void }) {
  const [selected, select] = useState<string>();
  const [changing, setChanging] = useState(false);
  const preview = useRemote<{ roots: PreviewNode[]; effectiveDate?: string }>(`${detailPath(row.id)}/preview`);
  const data = preview.data;
  const roots = previewRows(data?.roots ?? [], false);
  const props = { row, roots, selected, refresh, preview };
  const { drag, modal } = useDrag(props);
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
                <Tree
                  defaultExpandAll
                  selectedKeys={selected ? [selected] : []}
                  onSelect={(keys) => select(keys[0]?.toString())}
                  treeData={roots.map((node) => treeNode(node, drag))}
                />
              ) : (
                <PageState kind="empty" />
              )}
            </RemoteContent>
          </section>
        </Col>
        <Col span={8}>
          <section aria-label={text.action}>
            <h3>{text.action}</h3>
            <Space direction="vertical">
              <CreateActions {...props} hideStatus={changing || !!modal} />
              <ChangeActions {...props} onOpen={setChanging} />
              <EditorActions {...props} />
              {modal}
            </Space>
          </section>
        </Col>
      </Row>
    </div>
  );
}
