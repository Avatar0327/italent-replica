import { Button } from 'antd';
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { HR_STRUCTURE_TOP_INSTITUTIONS } from '@italent/domain';
import { PageState } from '../foundation/PageState.js';
import { cellText } from '../hr-reports/model.js';
import { pointId, type BoardPoint } from './board-interaction.js';
import { BoardChart, MapPlaceholder } from './BoardCharts.js';
import { BoardDetailDrawer, BoardGroupSelector } from './BoardDetailDrawer.js';
import { BoardExport } from './BoardExport.js';
import { BoardLinkage, CardLinkage } from './BoardLinkage.js';
import { BoardReadFeedback } from './ReadState.js';
import { StructureFilters } from './StructureFilters.js';
import { BoardFrame, useBoardPng, type BoardProps } from './BoardPng.js';
import { m } from './messages.js';
import {
  structureCards,
  structureDetailTable,
  structureDetailUrl,
  structureOverviewUrl,
  type StructureCard,
  type StructureDetail,
  type StructureOverview,
} from './structure-model.js';
import { useBoardRead } from './useBoardRead.js';
import './hr-structure.css';

interface StructureTarget {
  card: StructureCard;
  group?: string;
}

function Card({
  card,
  open,
  points: linkage,
  toggle,
  focus,
}: {
  card: StructureCard;
  open?: () => void;
  points: readonly BoardPoint[];
  toggle?(point: BoardPoint): void;
  focus: RefObject<string | undefined>;
}) {
  const { code, name, body, text, points, ratio, wholeCount, linkable } = card;
  const count = cellText('value', wholeCount);
  let content;
  if (body === 'map') {
    content = <MapPlaceholder />;
  } else if (body === 'stat') {
    content = (
      <>
        <strong>{text}</strong>
        {code !== '6.01' && <span>{m.rawDetailCount(count)}</span>}
      </>
    );
  } else {
    content = (
      <>
        <p className="hr-structure-chart-summary">
          {ratio ? m.hitCount(count) : m.peopleCount(count)}
          {code === '6.04' && ` · ${m.topInstitutions(HR_STRUCTURE_TOP_INSTITUTIONS)}`}
        </p>
        <BoardChart
          kind={body}
          points={points}
          maximum={ratio ? 1 : undefined}
          action={({ key, label }) => {
            if (!toggle || !linkable.has(key)) return;
            const point = { source: code, sourceLabel: name, group: key, label };
            const id = pointId(point);
            return {
              pressed: linkage.some((item) => pointId(item) === id),
              press: () => {
                focus.current = id;
                toggle(point);
              },
              restoreFocus: (button) => {
                if (!button || focus.current !== id) return;
                focus.current = undefined;
                button.focus({ preventScroll: true });
              },
            };
          }}
        />
      </>
    );
  }
  return (
    <article className={`hr-structure-card hr-structure-${body}`} aria-label={name}>
      <header>
        <h2>
          {name}
          {toggle && body !== 'map' && body !== 'stat' && (
            <span className="hr-structure-light" role="img" aria-label={m.linkage} title={m.linkage}>
              💡
            </span>
          )}
        </h2>
        {body !== 'map' && (
          <Button type="link" aria-label={m.viewDetails} data-board-png="exclude" disabled={!open} onClick={open}>
            {m.viewDetails}
          </Button>
        )}
      </header>
      {code !== '6.09' && code !== '6.10' && <CardLinkage points={linkage.filter(({ source }) => source !== code)} />}
      {content}
    </article>
  );
}

type StructureRead = ReturnType<typeof useBoardRead<StructureTarget, StructureOverview, StructureDetail>>;

function StructureDetails({ board }: { board: StructureRead }) {
  const { data, detail, selected, waiting, points } = board;
  if (!selected) return null;
  const validDetail = selected.open && data?.hasDataPermission && detail.data?.hasDataPermission;
  return (
    <BoardDetailDrawer
      title={selected.target.card.name}
      asOf={selected.asOf}
      read={detail}
      table={detail.data?.hasDataPermission ? structureDetailTable(detail.data) : undefined}
      missing={m.componentMissing}
      controls={
        data?.hasDataPermission && (
          <>
            <BoardGroupSelector
              group={selected.target.group}
              options={selected.target.card.points}
              disabled={waiting}
              change={(group) => board.changeDetail({ ...selected, target: { ...selected.target, group }, page: 1 })}
            />
            {validDetail && (
              <BoardExport
                key={detail.key}
                disabled={waiting}
                url={structureDetailUrl(
                  selected.target.card.code,
                  { ...board.filters, asOf: selected.asOf },
                  undefined,
                  selected.target.group,
                  points,
                )}
                fileName={`hr-structure-${selected.target.card.code}-${selected.asOf}.csv`}
                reject={board.rejectRead}
              />
            )}
          </>
        )
      }
      waiting={waiting}
      drawer={board.detailDrawer}
      changePage={(page) => board.changeDetail({ ...selected, page })}
      retry={() => board.changeDetail(selected)}
    />
  );
}

export function StructureBoard({ title, today, refresh }: BoardProps) {
  const board = useBoardRead<StructureTarget, StructureOverview, StructureDetail>(
    { asOf: today },
    structureOverviewUrl,
    ({ target, asOf, page }, filters, points) =>
      structureDetailUrl(target.card.code, { ...filters, asOf }, page, target.group, points),
    'structure',
    undefined,
    true,
  );
  const { data, read, waiting, forbidden, points } = board;
  const png = useBoardPng(title, board);
  const focus = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (data || forbidden || read.error) focus.current = undefined;
  }, [data, forbidden, read.error]);
  if (board.login)
    return (
      <BoardFrame heading={title} png={png}>
        <PageState kind="login" />
      </BoardFrame>
    );
  return (
    <BoardFrame heading={title} png={png}>
      <div className="list-card hr-dashboard-filters">
        <StructureFilters
          asOf={data?.asOf ?? board.filters.asOf ?? today}
          applied={data && board.filters}
          busy={read.loading}
          forbidden={forbidden}
          waiting={waiting}
          apply={board.apply}
          memory={board.memory}
          reject={board.rejectRead}
        />
        {data && <p className="hr-dashboard-date">{m.asOf(data.asOf)}</p>}
        <BoardLinkage points={points} disabled={waiting} remove={board.togglePoint} clear={board.clearPoints} />
      </div>
      <div className="list-card hr-dashboard-scope">
        <p>{m.structureScope}</p>
      </div>
      <BoardReadFeedback board={board} refresh={refresh} />
      {data && (
        <div className="hr-structure-grid">
          {structureCards(data).map((card) => {
            const active = !waiting && data.hasDataPermission && card.body !== 'map';
            return (
              <Card
                key={card.code}
                card={card}
                points={points}
                toggle={active ? board.togglePoint : undefined}
                focus={focus}
                open={active ? () => board.changeDetail({ target: { card }, asOf: data.asOf, page: 1 }) : undefined}
              />
            );
          })}
        </div>
      )}
      <StructureDetails board={board} />
    </BoardFrame>
  );
}
