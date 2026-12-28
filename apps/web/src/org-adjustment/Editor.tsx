import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useAdjustmentAccess, useTransferVisible } from './commands.js';
import { useOrgCreate } from './org-create.js';
import { TransferItems } from './TransferItems.js';
import { PositionEditor, type Items } from './PositionItems.js';
import { Button, Col, Row, Space, Table, Tree, type TreeDataNode } from 'antd';
import { useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { allColumns, outcomes, useRoleColumns } from './DetailSections.js';
import { ChangeActions, useChangeActions } from './ChangeActions.js';
import { CreateActions, type Props } from './CreateActions.js';
import { EditorActions, useDrag } from './EditorActions.js';
import { PageState } from '../foundation/PageState.js';
import { RemoteContent, useRemote } from '../org/page-support.js';
import { labels, text } from './messages.js';
import { detailPath, display, previewRows, type Detail, type OrgItem, type PreviewNode } from './model.js';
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
  const views = useViews(row);
  const { list, switchView, preview } = views;
  const showPreview = !list && !views.position && !views.transfer;
  const data = preview.data;
  const roots = previewRows(data?.roots ?? [], false);
  const props = { row, roots, selected, refresh, preview };
  const { drag, modal } = useDrag(props);
  return (
    <div className="oa-detail" role="region" aria-label={text.editorTitle}>
      <div className="oa-section-heading">
        <h2>{text.editorTitle}</h2>
        <Space>
          <Button type={showPreview ? 'primary' : 'default'} onClick={() => switchView(false)}>
            {text.previewView}
          </Button>
          <Button type={list ? 'primary' : 'default'} onClick={() => switchView(true)}>
            {text.listView}
          </Button>
          {views.visible && (
            <Button type={views.position ? 'primary' : 'default'} onClick={() => switchView(true, 'position')}>
              {text.positionView}
            </Button>
          )}
          {views.people && (
            <Button type={views.transfer ? 'primary' : 'default'} onClick={() => switchView(true, 'transfer')}>
              {text.transferView}
            </Button>
          )}
        </Space>
        <Button onClick={back}>{text.back}</Button>
      </div>
      {views.transfer && (
        <TransferItems key={views.snapshot.revision} editor={props} row={views.snapshot} remote={views.remote} />
      )}
      {views.position && <PositionEditor {...props} remote={views.remote} />}
      {list && <OrgList {...props} views={views} />}
      {showPreview && renderPreview()}
    </div>
  );

  function renderPreview() {
    return (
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
    );
  }
}

function useViews(row: Detail) {
  const { id } = row;
  const [snapshot, setSnapshot] = useState(row);
  const [params, setParams] = useSearchParams();
  const { field } = useAdjustmentAccess();
  const visible = ORG_ADJUSTMENT_SECTION_FIELDS.positionItems.some((key) => field(key).visible);
  const people = useTransferVisible();
  const transfer = people && params.get('view') === 'transfer';
  const position = visible && params.get('view') === 'position';
  const list = params.get('view') === 'org';
  const tree = useRemote<{ roots: PreviewNode[]; effectiveDate?: string }>(detailPath(id) + '/preview');
  // 仅当前分区可以复用核对区重读的整张列表，避免切换视图后串行。
  const [edited, setEdited] = useState<Items & { section: string }>();
  const view = params.get('view');
  const matching = edited?.section === view ? edited : undefined;
  const requested = position || list || (transfer && (snapshot.sections.transfer?.count ?? 0) > 0);
  const rows = useRemote<Items>(requested && !matching ? detailPath(id) + '/items/' + view : null);
  const remote = matching ? { ...rows, data: matching } : rows;
  const switchView = (show: boolean, target = 'org') => {
    if (transfer && target === 'transfer') return;
    setEdited(undefined);
    if (show && params.get('view') !== target) remote.refresh();
    const next = new URLSearchParams(params);
    if (show) next.set('view', target);
    else next.delete('view');
    setParams(next, { replace: true });
  };
  const editRead = useRef(0);
  const preview = {
    editRead,
    // 列表返回前无法排除暂存明细的目标。
    data: requested && !remote.data ? undefined : tree.data,
    loading: remote.loading || tree.loading,
    error: remote.error ?? tree.error,
    refresh(items?: OrgItem[], section = 'org', latest?: Detail) {
      if (latest?.sections) setSnapshot(latest);
      setEdited(Array.isArray(items) ? { items, section } : undefined);
      remote.refresh();
      tree.refresh();
    },
  };
  return { snapshot, transfer, people, list, visible, position, switchView, preview, tree, remote };
}

function OrgList(props: Props & { views: ReturnType<typeof useViews> }) {
  const [changing, setChanging] = useState(false);
  const { remote, tree } = props.views;
  const { form } = useOrgCreate(props.row, props.refresh, props.preview, false);
  const retry = form.status === 'conflict' ? form.reload : tree.refresh;
  const roles = useRoleColumns();
  const list = remote.data?.items ?? [];
  const { buttons, editButton } = useChangeActions({ ...props, list, onOpen: setChanging });
  const actions = (item: OrgItem) => (
    <Space>
      {editButton(item)}
      <EditorActions {...props} list={list} item={item} />
    </Space>
  );
  return (
    <section aria-label={text.listView}>
      <Space wrap className="oa-preview-controls">
        <CreateActions {...props} list={list} hideStatus={changing} />
        {buttons}
      </Space>
      {!!tree.error && <PageState kind="error" error={tree.error} retry={retry} />}
      <RemoteContent state={remote}>
        <Table<OrgItem>
          rowKey="id"
          size="small"
          pagination={false}
          dataSource={list}
          columns={[
            { title: text.adjustType, dataIndex: 'adjustTypeLabel', render: display },
            ...allColumns,
            ...roles,
            ...outcomes,
            { title: text.action, render: (_, item) => actions(item) },
          ]}
          scroll={{ x: 'max-content' }}
        />
      </RemoteContent>
    </section>
  );
}
