import { Button } from 'antd';
import { pointId, type BoardPoint } from './board-interaction.js';
import { m } from './messages.js';

const pointLabel = ({ sourceLabel, label }: BoardPoint) => `${sourceLabel}：${label}`;

export function BoardLinkage({
  points,
  disabled,
  remove,
  clear,
}: {
  points: readonly BoardPoint[];
  disabled: boolean;
  remove(point: BoardPoint): void;
  clear(): void;
}) {
  if (!points.length) return null;
  return (
    <div className="hr-board-linkage" aria-label={m.linkage}>
      {points.map((point) => (
        <span className="hr-board-link-tag" key={pointId(point)}>
          {pointLabel(point)}
          <Button
            type="text"
            size="small"
            aria-label={m.removeLink(pointLabel(point))}
            data-board-png="exclude"
            disabled={disabled}
            onClick={() => remove(point)}
          >
            ×
          </Button>
        </span>
      ))}
      <Button size="small" data-board-png="exclude" disabled={disabled} onClick={clear}>
        {m.clearLinkage}
      </Button>
    </div>
  );
}

export function CardLinkage({ points }: { points: readonly BoardPoint[] }) {
  if (!points.length) return null;
  return (
    <p className="hr-board-card-linkage">
      {m.linkage} {points.map(pointLabel).join('；')}
    </p>
  );
}
