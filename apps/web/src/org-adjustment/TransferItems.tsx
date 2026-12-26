import type { TableColumnsType } from 'antd';
import { usePermissions } from '../foundation/Permissions.js';
import { ReferenceName } from '../job/ReferenceName.js';
import { pageText } from '../job/messages.js';
import { PersonName } from '../org/PersonFields.js';
import { useRemote, type RemoteState } from '../org/page-support.js';
import { TRANSFER_API } from '../transfer/api.js';
import { hrWriteAccess } from '../transfer/hr-form-model.js';
import type { TransferCatalog } from '../transfer/types.js';
import { jobReferences } from '../transfer/messages.js';
import { flat } from './ChangeActions.js';
import { useAdjustmentAccess } from './commands.js';
import { dateField, useCreateAccess, type Props } from './CreateActions.js';
import { executionColumns } from './DetailSections.js';
import { EditorActions } from './EditorActions.js';
import { text } from './messages.js';
import { detailPath, itemValues, missing, type Detail, type OrgItem } from './model.js';
import { useOrgCreate } from './org-create.js';
import { itemsTable, ItemStatus, type Items } from './PositionItems.js';

const labels = text.transferFields;
const record = 'TenantBase.EmploymentRecord';
const hidden = pageText.hiddenReference;
const people = ['employeeId', 'directManagerId', 'dottedManagerId'];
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

function TransferStatus({ row, refresh, preview }: Props) {
  const { dateVisible } = useCreateAccess();
  const { form, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  return <ItemStatus form={form} notice={notice} dates={dateField(form, dateVisible)} />;
}

export function TransferItems({ row, remote, editor, positions, orgs }: Input) {
  const { field } = useAdjustmentAccess();
  const permissions = usePermissions(editor ? record : undefined);
  const canDelete = permissions.can('Transfer.Hr') && hrWriteAccess(permissions.snapshot.objects[record]);
  const { field: job } = useCreateAccess(true);
  const { field: org } = useCreateAccess();
  const access = (key: string) => field('transferItems.' + (follows[key] ?? key));
  const date = field('effectiveDate').visible ? row.effectiveDate : undefined;
  const rows = remote.data?.items ?? [];
  const codes = rows.some(
    (r) => (r.transferTypeCode && access('employeeId').visible) || (r.reasonCode && access('reasonCode').visible),
  );
  const url = TRANSFER_API + '/catalog?initiator=hr&effectiveDate=';
  const catalog = useRemote<TransferCatalog>(date && codes ? url + date : null).data;
  const localJobs = access('positionId').visible && job('name').visible && row.sections.position?.count;
  const lookup = editor && localJobs && rows.some((r) => r.positionItemId);
  const local = useRemote<Items>(lookup ? detailPath(row.id) + '/items/position' : null);
  const jobs = (positions ?? local.data)?.items;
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
  );
  if (!editor) return itemsTable(remote, columns, text.transferItems);

  function removable(item: OrgItem) {
    if (!canDelete) return false;
    if (item.generatedByItemId !== null || !access('employeeId').editable || !access('departmentId').editable)
      return false;
    // 删除按旧值验权。被裁剪的可选项和虚线经理的清空意图只能由服务端判定。
    return Object.entries(item).every(([key, value]) => {
      if (!value || !(key in labels || key in follows || extras.includes(key))) return true;
      return access(key).editable;
    });
  }
  columns.push({
    title: text.action,
    render: (_, item) => removable(item) && <EditorActions {...editor} section="transfer" item={item} canRemove />,
  });
  return (
    <section aria-label={text.transferView}>
      <TransferStatus {...editor} />
      {itemsTable(remote, columns)}
    </section>
  );
}
