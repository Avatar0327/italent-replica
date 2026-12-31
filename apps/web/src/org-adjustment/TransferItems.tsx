import { Space, type TableColumnsType } from 'antd';
import { usePermissions } from '../foundation/Permissions.js';
import { ReferenceName } from '../job/ReferenceName.js';
import { pageText } from '../job/messages.js';
import { PersonName } from '../org/PersonFields.js';
import { useRemote, type RemoteState } from '../org/page-support.js';
import { catalogPath, inputs, people, type TransferOptions } from './TransferFields.js';
import type { TransferCatalog } from '../transfer/types.js';
import { jobReferences } from '../transfer/messages.js';
import { flat } from './ChangeActions.js';
import { useAdjustmentAccess } from './commands.js';
import { useCreateAccess, type Props } from './CreateActions.js';
import { executionColumns } from './DetailSections.js';
import { EditorActions } from './EditorActions.js';
import { text } from './messages.js';
import {
  detailPath,
  isDeactivationTransfer,
  itemValues,
  missing,
  retargetFields,
  type Detail,
  type OrgItem,
} from './model.js';
import { itemsTable, PositionEditor, type Items } from './PositionItems.js';
import { linkageColumns } from './TransferLinkage.js';

const labels = text.transferFields;
const record = 'TenantBase.EmploymentRecord';
const hidden = pageText.hiddenReference;
const follows: Record<string, string> = {
  transferTypeCode: 'employeeId',
  dottedManagerId: 'directManagerId',
  positionItemId: 'positionId',
  departmentItemId: 'departmentId',
  originalDepartmentName: 'departmentId',
};
const extras = ['withEstablishment', 'dutyTransfer', 'trial', 'adjustSalary', 'contractChange'];
interface Input {
  row: Detail;
  remote: RemoteState<Items>;
  editor?: Props;
  positions?: Items;
  orgs?: Items;
}

export function TransferItems(props: Input) {
  const { editor, row, remote } = props;
  const { field } = useAdjustmentAccess();
  const { snapshot, can } = usePermissions(editor ? record : undefined);
  const employment = snapshot.objects[record];
  const { field: job } = useCreateAccess(true);
  const access = (key: string) => field('transferItems.' + (follows[key] ?? key));
  const write = employment?.dataOperations.create === true && !employment.summary && can('Transfer.Hr');
  const allowed = write && access('employeeId').editable && access('departmentId').editable;
  const editable = write && inputs.some((key) => key !== 'employeeId' && access(key).editable);
  // 重读只重挂列表和它的名称查询。弹窗与可写版本仍属于同一张原单。
  const table: TransferOptions['table'] = (editButton) => (
    <TransferTable
      key={row.revision}
      {...props}
      access={access}
      allowed={allowed}
      editButton={editable && editButton}
    />
  );
  if (!editor) return table();
  const showLocal = access('positionId').visible && ['name', 'orgId', 'adjustType'].every((key) => job(key).visible);
  const local = access('positionId').visible && (job('name').visible || job('postId').visible);
  const path = local && row.sections.position?.count ? detailPath(row.id) + '/items/position' : null;
  const transfer = { allowed, access, showLocal, path, table, revision: row.revision, job };
  return <PositionEditor {...editor} remote={remote} transfer={transfer} />;
}

type TableProps = Input &
  Pick<TransferOptions, 'allowed' | 'access'> & {
    editButton?: false | ((item: OrgItem) => React.ReactNode);
  };

function TransferTable({ row, remote, editor, positions, orgs, access, allowed, editButton }: TableProps) {
  const { field: job } = useCreateAccess(true);
  const { field: org, dateVisible } = useCreateAccess();
  const date = dateVisible ? row.effectiveDate : undefined;
  const rows = remote.data?.items ?? [];
  const codes = rows.some(
    (r) => (r.transferTypeCode && access('employeeId').visible) || (r.reasonCode && access('reasonCode').visible),
  );
  const catalog = useRemote<TransferCatalog>(date && codes ? catalogPath + date : null).data;
  const localJobs = access('positionId').visible && job('name').visible && row.sections.position?.count;
  const lookup = editor && localJobs && rows.some((r) => r.positionItemId);
  const local = useRemote<Items>(lookup ? detailPath(row.id) + '/items/position' : null);
  const jobs = (positions ?? local.data)?.items;
  const canRetarget = editButton && retargetFields.some((key) => access(key).editable);
  const needSources = canRetarget && rows.some(isDeactivationTransfer);
  const sources = useRemote<Items>(needSources ? detailPath(row.id) + '/items/org' : null);
  const departments = editor
    ? flat(editor.roots).map((n) => ({ id: n.itemId, name: n.mark === 'deactivated' ? null : n.name }))
    : orgs?.items;

  function render(key: string, item: OrgItem) {
    if (!access(key).visible) return missing;
    const values = itemValues(item, 'transfer');
    const value = values[key];
    if (key === 'departmentId' && values.departmentItemId) {
      const dept = departments?.find((d) => d.id === values.departmentItemId);
      return org('name').visible ? (dept?.name ?? hidden) : hidden;
    }
    if (key === 'departmentId') return (values.departmentName as string) || (value ? hidden : missing);
    if (key === 'originalDepartmentName') return (value as string) || (values.originalDepartmentId ? hidden : missing);
    if (key === 'positionId' && item.positionItemId) {
      const position = jobs?.find((j) => j.id === item.positionItemId);
      return localJobs ? (position?.name ?? hidden) : hidden;
    }
    if (!value || typeof value !== 'string') return missing;
    if (people.includes(key)) return <PersonName id={value} />;
    const kind = jobReferences[key];
    if (kind) return date ? <ReferenceName kind={kind} id={value} date={date} hideDisabled /> : missing;
    const entries = key === 'reasonCode' ? catalog?.reasons : catalog?.types;
    return entries?.find((c) => c.code === value)?.name ?? hidden;
  }

  const columns: TableColumnsType<OrgItem> = Object.entries(labels).map(([key, title]) => ({
    title,
    render: (_, item) => render(key, item),
  }));
  columns.push(
    {
      title: text.source,
      render: (_, item) => {
        if (item.generatedByItemId === null) return text.manual;
        return item.generatedByItemId ? text.generated : missing;
      },
    },
    ...executionColumns,
    ...linkageColumns(rows, access),
  );
  if (!editor) return itemsTable(remote, columns, text.transferItems);

  function canEdit(item: OrgItem) {
    if (item.generatedByItemId === null) return true;
    if (!canRetarget || !isDeactivationTransfer(item)) return false;
    // DEC-1572②：只有明确读到关闭才能排除，来源缺失、在途或失败均交服务端判断。
    const source = sources.data?.items.find((org) => org.id === item.generatedByItemId);
    return source?.batchTransfer !== false;
  }
  function removable(item: OrgItem) {
    if (!allowed || item.generatedByItemId !== null) return false;
    // 删除按旧值验权。被裁剪的可选项和虚线经理的清空意图只能由服务端判定。
    return Object.entries(item).every(([key, value]) => {
      if (!value || !(key in labels || key in follows || extras.includes(key))) return true;
      return access(key).editable;
    });
  }
  columns.push({
    title: text.action,
    render: (_, item) => (
      <Space wrap>
        {editButton && canEdit(item) && editButton(item)}
        {removable(item) && <EditorActions {...editor} section="transfer" item={item} canRemove />}
      </Space>
    ),
  });
  return itemsTable(remote, columns);
}
