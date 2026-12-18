import { Button } from 'antd';
import { useParams } from 'react-router';
import type { ReactNode } from 'react';
import { CONTRACT_BOARD_TOP_COMPANIES } from '@italent/domain';
import { DecisionNote } from '../foundation/DecisionNote.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { tenantDate } from '../foundation/dates.js';
import { AppliedFilters } from '../hr-reports/ReportFilters.js';
import { BoardChart } from './BoardCharts.js';
import { BoardDetailDrawer, BoardGroupSelector } from './BoardDetailDrawer.js';
import { BoardQueryFilters } from './BoardQueryFilters.js';
import { BoardReadFeedback } from './ReadState.js';
import { useContractFilterFields } from './ContractBoardFilters.js';
import {
  appliedContractFilters,
  contractCards,
  contractDetailTable,
  contractDetailUrl,
  contractOverviewUrl,
  initialContractFilters,
  validContractFilters,
  type ContractCard,
  type ContractDetail,
  type ContractOverview,
} from './contract-board-model.js';
import { BoardFrame, useBoardPng } from './BoardPng.js';
import { m } from './messages.js';
import { useBoardRead } from './useBoardRead.js';
import '../hr-reports/hr-reports.css';
import './hr-dashboard.css';
import './hr-structure.css';
import './hr-contract-board.css';

interface Target {
  card: ContractCard;
  group?: string;
}

function Card({ card, open }: { card: ContractCard; open?: (group?: string) => void }) {
  const grouped = card.kind === 'groups';
  const caption = grouped ? m.peopleCount(card.text) : card.text;
  return (
    <article aria-label={card.name} className={grouped ? 'hr-structure-card' : 'hr-dashboard-metric'}>
      <h3>{card.name}</h3>
      <Button
        type="link"
        className="hr-contract-count"
        aria-label={`${m.viewDetails}：${caption}`}
        disabled={!open}
        onClick={() => open?.()}
      >
        <strong>{caption}</strong>
        <span data-board-png="exclude">{m.viewDetails}</span>
      </Button>
      {card.code === 'signByCompany' && <p>{m.contract.topCompanies(CONTRACT_BOARD_TOP_COMPANIES)}</p>}
      {grouped && <BoardChart kind="bar" points={card.points} open={open} />}
    </article>
  );
}

function ContractSections({
  data,
  waiting,
  open,
}: {
  data: ContractOverview;
  waiting: boolean;
  open(target: Target, asOf: string): void;
}) {
  const cards = contractCards(data);
  const canOpen = data.hasDataPermission && !waiting;
  const renderCard = (card: ContractCard) => (
    <Card key={card.code} card={card} open={canOpen ? (group) => open({ card, group }, data.asOf) : undefined} />
  );
  return (
    <>
      <section className="hr-dashboard-section">
        <h2>{m.contract.changes}</h2>
        <p className="hr-contract-scope">{m.contract.changeScope}</p>
        <div className="hr-dashboard-cards">
          {cards.filter(({ code }) => code.startsWith('change')).map(renderCard)}
        </div>
      </section>
      <section className="hr-dashboard-section">
        <h2>{m.contract.signatures}</h2>
        <p className="hr-contract-scope">{m.contract.signingScope}</p>
        <div className="hr-contract-bars">{cards.filter(({ kind }) => kind === 'groups').map(renderCard)}</div>
        <p className="hr-contract-scope">{m.contract.expiringScope}</p>
        <div className="hr-dashboard-cards">{cards.filter(({ code }) => code === '3.1.17').map(renderCard)}</div>
      </section>
    </>
  );
}

function ContractBoard({ today, refresh }: { today: string; refresh(): void }) {
  const initial = initialContractFilters(today);
  const board = useBoardRead<Target, ContractOverview, ContractDetail>(
    initial,
    contractOverviewUrl,
    ({ target, asOf, page }, filters) => contractDetailUrl(target.card.code, { ...filters, asOf }, page, target.group),
    'contract',
  );
  const { data, read, detail, selected, waiting, forbidden } = board;
  const fields = useContractFilterFields(!forbidden && !board.login);
  const png = useBoardPng(m.contract.pngTitle, board);
  const frame = (children: ReactNode) => (
    <BoardFrame heading={m.contract.title} png={png}>
      {children}
    </BoardFrame>
  );
  if (board.login) return frame(<PageState kind="login" />);
  const applied = data && appliedContractFilters(board.filters, data.asOf);
  const open = (target: Target, asOf: string) => board.changeDetail({ target, asOf, page: 1 });
  return frame(
    <>
      {!forbidden && (
        <div className="list-card hr-dashboard-filters">
          <BoardQueryFilters
            fields={fields}
            memory={board.memory}
            busy={read.loading}
            applied={applied}
            submitDisabled={waiting}
            validate={(filters) => validContractFilters(filters, today)}
            apply={(filters, customDates) => board.apply({ ...filters, asOf: today }, customDates)}
          />
          {data && <p className="hr-dashboard-date">{m.asOf(data.asOf)}</p>}
        </div>
      )}
      <BoardReadFeedback board={board} refresh={refresh} />
      {data && <ContractSections data={data} waiting={waiting} open={open} />}
      {selected && (
        <BoardDetailDrawer
          title={selected.target.card.name}
          asOf={selected.asOf}
          read={detail}
          download={board.detailExport}
          table={detail.data?.hasDataPermission ? contractDetailTable(detail.data) : undefined}
          missing={m.componentMissing}
          controls={
            data?.hasDataPermission &&
            applied && (
              <>
                <AppliedFilters fields={fields} applied={applied} showDepartment={false} />
                <BoardGroupSelector
                  group={selected.target.group}
                  options={selected.target.card.points}
                  disabled={waiting}
                  change={(group) =>
                    board.changeDetail({ ...selected, target: { ...selected.target, group }, page: 1 })
                  }
                />
              </>
            )
          }
          waiting={waiting}
          drawer={board.detailDrawer}
          changePage={(page) => board.changeDetail({ ...selected, page })}
          retry={() => board.changeDetail(selected)}
        />
      )}
    </>,
  );
}

export function HrContractBoardPage() {
  const session = useSession();
  const { refresh } = usePermissions();
  const suffix = useParams()['*'];
  if (suffix) return <PageState kind="not-found" />;
  const today = session.today ?? tenantDate(new Date(), session.timezone);
  return (
    <section className="list-page hr-dashboard hr-contract-board">
      <DecisionNote id="hr-contract-board" />
      <ContractBoard
        key={JSON.stringify([session.tenantId, session.userId, session.identityKey, today])}
        today={today}
        refresh={refresh}
      />
    </section>
  );
}
