import { Button, Descriptions, Empty, Space, Tag } from 'antd';
import { useId, useState, type ReactNode } from 'react';
import { PERSONNEL_OBJECT, SUBSETS } from '@italent/domain';
import { usePermissions } from '../foundation/Permissions.js';
import { PageState } from '../foundation/PageState.js';
import { DecisionNote } from '../foundation/DecisionNote.js';
import type { PageResult } from '../foundation/client.js';
import { ReadPanel } from './ReadPanel.js';
import { useRead } from './useRead.js';
import { useSubsetAccess, type ProfileSubset } from './useSubsetAccess.js';
import { displayValue, fieldValue, profileSections, recordPeriod, type Row } from './model.js';
import { m, subsetLabels } from './messages.js';
import type { ObjectPermission } from '../foundation/permission-model.js';
import { EMPLOYMENT_TYPE_FIELD, employmentTypeLabel } from '../employment-types/labels.js';
import { RecordDelete, RecordEdit, SubsetCreate, SubsetRowCommands } from './EditCommands.js';
import { usePersonnelCustomFields } from './custom-fields.js';
import { customText, flattenCustom, type CustomDefinition } from './custom-model.js';
import { ProvinceName } from '../shared/ProvinceField.js';

export function FieldGrid({
  row,
  fields,
  allowed,
  custom,
}: {
  row: Record<string, unknown>;
  fields: string[];
  allowed: readonly string[];
  /** F-474-6c：自定义字段按定义显示（有查看权就显示，未填写时是占位而不是隐藏）。 */
  custom?: Readonly<Record<string, CustomDefinition>>;
}) {
  const visible = fields.filter((key) => allowed.includes(key) && (Object.hasOwn(row, key) || !!custom?.[key]));
  return visible.length ? (
    <Descriptions
      column={2}
      size="small"
      colon={false}
      items={visible.map((key) => ({
        key,
        label: custom?.[key]?.name ?? m.labels[key],
        children: custom?.[key] ? (
          customText(custom[key], row[key])
        ) : key === 'nativeRegionCode' || key === 'placeRegionCode' ? (
          <ProvinceName value={row[key]} />
        ) : key === EMPLOYMENT_TYPE_FIELD ? (
          employmentTypeLabel(row)
        ) : (
          fieldValue(key, row[key], 'long')
        ),
      }))}
    />
  ) : (
    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={m.noFields} />
  );
}
/** 原站“人员信息”每个分区右上角有“收起”，收起后只留标题栏。 */
function CollapsibleSection({
  id,
  title,
  extra,
  children,
}: {
  id: string;
  title: string;
  extra?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <section className="staff-section" id={id} aria-label={title}>
      <header className="staff-section-header">
        <h3 className="staff-section-title">{title}</h3>
        {extra}
        <Button type="link" size="small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? m.collapse : m.expand}
        </Button>
      </header>
      {open && children}
    </section>
  );
}

/** 原站“人员信息”页签：基本信息与各子集纵向排列，右侧档案导航点击后滚动到对应分区。 */
export function PersonnelProfile({
  row,
  employeeId,
  recordRefresh,
}: {
  row: Row;
  employeeId: string;
  recordRefresh?: number;
}) {
  const prefix = useId();
  const [active, setActive] = useState<string>();
  const permission = usePermissions(PERSONNEL_OBJECT);
  const allowed = permission.snapshot.objects[PERSONNEL_OBJECT]?.viewableFields ?? [];
  const access = useSubsetAccess();
  const custom = usePersonnelCustomFields();
  const flat = flattenCustom(row);
  // 基本信息分区也要计入可见的自定义字段：只有 custom:<id> 查看权（预置字段仅 id、revision）的身份同样看得到（P2-3）。
  const sections = profileSections.filter(
    (section) =>
      section.fields.some((key) => allowed.includes(key)) || (section.key === 'basic' && custom.keys.length > 0),
  );
  const kinds = Object.keys(access.data ?? {}) as ProfileSubset[];
  const anchors = [
    ...sections.map(({ key, title }) => ({ key, title })),
    ...kinds.map((kind) => ({ key: kind, title: subsetLabels[kind] })),
  ];
  const anchor = (key: string) => `${prefix}-${key}`;
  return (
    <div className="staff-profile">
      <div className="staff-profile-content">
        {sections.map((section) => (
          <CollapsibleSection key={section.key} id={anchor(section.key)} title={section.title}>
            <FieldGrid
              row={flat}
              fields={section.key === 'basic' ? [...section.fields, ...custom.keys] : section.fields}
              allowed={allowed}
              custom={custom.byKey}
            />
          </CollapsibleSection>
        ))}
        {access.error !== undefined ? (
          <PageState kind="error" error={access.error} retry={access.refresh} />
        ) : (
          access.loading && <PageState kind="loading" />
        )}
        {kinds.map((kind) => (
          <SubsetRows
            key={`${employeeId}/${kind}/${kind === 'jobhistory' ? (recordRefresh ?? 0) : 0}`}
            id={anchor(kind)}
            employeeId={employeeId}
            kind={kind}
            permission={access.data![kind]!}
          />
        ))}
      </div>
      <nav aria-label={m.profileNav}>
        {anchors.map(({ key, title }) => (
          <Button
            type="text"
            key={key}
            className={key === active ? 'is-active' : ''}
            aria-current={key === active ? 'location' : undefined}
            onClick={() => {
              setActive(key);
              document.getElementById(anchor(key))?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            }}
          >
            {title}
          </Button>
        ))}
      </nav>
    </div>
  );
}

export function PageButtons({
  page,
  count,
  loading,
  onChange,
}: {
  page: number;
  count: number;
  loading: boolean;
  onChange(page: number): void;
}) {
  return (
    <div className="staff-pagination">
      <span>{m.recordCount(count)}</span>
      <Space>
        <Button disabled={loading || page === 1} onClick={() => onChange(page - 1)}>
          {m.previous}
        </Button>
        <span>{page}</span>
        <Button disabled={loading || count < 15} onClick={() => onChange(page + 1)}>
          {m.next}
        </Button>
      </Space>
    </div>
  );
}
/** 原站当前任职标“生效中”，青绿色字、浅绿底、绿边（非 antd 蓝色）；历史记录为默认灰色。 */
function RecordTag({ current }: { current: boolean }) {
  if (current) return <Tag className="staff-current-tag">{m.current}</Tag>;
  return <Tag>{m.historical}</Tag>;
}
export function EmploymentRecords({ employeeId, onDeleted }: { employeeId: string; onDeleted?(): void }) {
  const [page, setPage] = useState(1);
  const object = 'TenantBase.EmploymentRecord';
  const permission = usePermissions(object);
  const grant = permission.snapshot.objects[object];
  const allowed = grant?.viewableFields ?? [];
  const result = useRead<PageResult<Row>>(
    `/api/tenant/employment/employees/${encodeURIComponent(employeeId)}` + `/records?page=${page}&pageSize=15`,
  );
  return (
    <>
      <DecisionNote id="personnel-records" />
      <p className="staff-muted">{m.chainHint}</p>
      <ReadPanel {...result} empty={!result.data?.items.length && m.noRecords}>
        <div className="staff-records">
          {(result.data?.items ?? []).map((row) => (
            <section className="staff-record" key={row.id}>
              <header>
                <strong>
                  {allowed.includes('kind') ? (m.kinds[String(row.kind)] ?? displayValue(row.kind)) : m.records}
                </strong>
                <span>
                  {recordPeriod({
                    effectiveDate: allowed.includes('effectiveDate') ? row.effectiveDate : undefined,
                    stopDate: allowed.includes('stopDate') ? row.stopDate : undefined,
                  })}
                </span>
                {allowed.includes('isCurrent') && typeof row.isCurrent === 'boolean' && (
                  <RecordTag current={row.isCurrent} />
                )}
                <RecordEdit record={row} permission={grant} saved={result.refresh} />
                <RecordDelete
                  record={row}
                  permission={grant}
                  refresh={result.refresh}
                  saved={() => {
                    result.refresh();
                    onDeleted?.();
                  }}
                />
              </header>
              <FieldGrid row={row} allowed={allowed} fields={['staffId', 'entryDate', 'employeeStatus']} />
              <FieldGrid
                row={(row.fields ?? {}) as Record<string, unknown>}
                allowed={allowed}
                fields={[
                  'departmentId',
                  'companyId',
                  'postId',
                  'positionId',
                  'levelId',
                  'directManagerId',
                  'employmentType',
                  'place',
                  'placeRegionCode',
                ]}
              />
            </section>
          ))}
        </div>
      </ReadPanel>
      <p className="staff-muted">{m.referenceHint}</p>
      <PageButtons page={page} count={result.data?.items.length ?? 0} loading={result.loading} onChange={setPage} />
    </>
  );
}

function SubsetRows({
  id,
  employeeId,
  kind,
  permission,
}: {
  id: string;
  employeeId: string;
  kind: ProfileSubset;
  permission: ObjectPermission;
}) {
  const [page, setPage] = useState(1);
  const definition = SUBSETS[kind];
  const result = useRead<PageResult<Row>>(
    `/api/tenant/personnel/employees/${encodeURIComponent(employeeId)}` + `/subsets/${kind}?page=${page}&pageSize=15`,
  );
  const fields = definition.fields.map((field) => field.code).filter((key) => m.labels[key]);
  return (
    <CollapsibleSection
      id={id}
      title={subsetLabels[kind]}
      extra={<SubsetCreate employeeId={employeeId} kind={kind} permission={permission} saved={result.refresh} />}
    >
      <ReadPanel {...result} empty={!result.data?.items.length && m.noSubset(subsetLabels[kind])}>
        {(result.data?.items ?? []).map((row) => (
          <div className="staff-subset-row" key={row.id}>
            <FieldGrid row={row} fields={fields} allowed={permission.viewableFields} />
            <SubsetRowCommands
              employeeId={employeeId}
              kind={kind}
              permission={permission}
              row={row}
              saved={result.refresh}
            />
          </div>
        ))}
      </ReadPanel>
      <PageButtons page={page} count={result.data?.items.length ?? 0} loading={result.loading} onChange={setPage} />
    </CollapsibleSection>
  );
}
