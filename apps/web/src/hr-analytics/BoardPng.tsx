import { Alert, Button } from 'antd';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { BoardTooLarge, boardPng } from './board-png.js';
import { pngFileName, sameVersion } from './board-png-model.js';
import { m } from './messages.js';

export interface BoardProps {
  title: string;
  today: string;
  refresh(): void;
}
type Status = 'idle' | 'busy' | 'failed' | 'too-large';
interface BoardState {
  data?: { hasDataPermission: boolean };
  read: { loading: boolean; error?: unknown };
  filters: unknown;
  inline: { data?: unknown; loading: boolean; error?: unknown };
  forbidden: boolean;
  login: boolean;
  noScope: boolean;
}

/** 看板内只在组件本地的显示状态（如编制表分页）变化时登记一次，纳入捕获版本（§5.2 第 3 条）。 */
const DisplayChanged = createContext<() => void>(() => {});
export const useBoardDisplayChanged = () => useContext(DisplayChanged);

const boxSize = (node: Element) => {
  const rect = node.getBoundingClientRect();
  return `${rect.width}x${rect.height}`;
};

function saveFile(blob: Blob, name: string, urls: Set<string>) {
  const url = URL.createObjectURL(blob);
  urls.add(url);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // 保留到浏览器接管文件，卸载时统一释放（同 hr-reports/report-file.ts）。
  setTimeout(() => {
    if (urls.delete(url)) URL.revokeObjectURL(url);
  }, 1000);
}

// 空范围、查询或内嵌表未就绪时停用。有范围的真实零值仍可保存（§5.2）。
function captureReady(board: BoardState) {
  return (
    !!board.data?.hasDataPermission &&
    !board.read.loading &&
    !board.read.error &&
    !board.inline.loading &&
    !board.inline.error &&
    !board.forbidden &&
    !board.login &&
    !board.noScope
  );
}

/**
 * 整板 PNG 下载（docs/08_设计/R2-T10 §5.2，DEC-708）：只用当前成功且仍有效的显示版本；
 * 生成期间显示版本、授权状态、滚动或尺寸变化都丢弃结果，不送出半张图或旧条件文件。
 */
export function useBoardPng(title: string, board: BoardState) {
  const session = useSession();
  const { snapshot } = usePermissions();
  const root = useRef<HTMLDivElement>(null);
  const run = useRef<AbortController | null>(null);
  const urls = useRef(new Set<string>());
  const [status, setStatus] = useState<Status>('idle');
  // 本地显示代次：分页等不经回执的显示变化，同样使生成中的结果作废。
  const [generation, displayChanged] = useReducer((value: number) => value + 1, 0);
  const ready = Boolean(session.tenantId && session.identityKey) && captureReady(board);
  const version = [
    board.data,
    board.filters,
    board.inline.data,
    session.tenantId,
    session.userId,
    session.identityKey,
    snapshot,
    generation,
    ready,
  ];
  const shown = useRef({ version, ready });

  useLayoutEffect(() => {
    const changed = !sameVersion(shown.current.version, version);
    shown.current = { version, ready };
    if (!changed) return;
    if (run.current) run.current.abort();
    else setStatus('idle');
  });
  useLayoutEffect(() => {
    const downloads = urls.current;
    return () => {
      run.current?.abort();
      run.current = null;
      for (const url of downloads) URL.revokeObjectURL(url);
      downloads.clear();
    };
  }, []);

  async function download() {
    const node = root.current;
    if (!node || run.current || !shown.current.ready) return;
    const active = new AbortController();
    run.current = active;
    setStatus('busy');
    const started = shown.current.version;
    const size = boxSize(node);
    const abort = () => active.abort();
    const scrolled = (event: Event) => {
      if (event.target instanceof Node && node.contains(event.target)) abort();
    };
    document.addEventListener('scroll', scrolled, true);
    window.addEventListener('resize', abort);
    let next: Status = 'idle';
    try {
      const blob = await boardPng(node, active.signal);
      const current = shown.current;
      if (active.signal.aborted || !current.ready || !sameVersion(started, current.version) || boxSize(node) !== size)
        throw new DOMException('stale', 'AbortError');
      if (blob.type !== 'image/png' || blob.size === 0) throw new Error('invalid png');
      saveFile(blob, pngFileName(title, new Date(), session.timezone), urls.current);
    } catch (error) {
      // 因停用（换版本、拒绝、登录失效）而丢弃时回到空闲，不再叠加失败提示。
      if (sameVersion(started, shown.current.version) && shown.current.ready) {
        next = error instanceof BoardTooLarge ? 'too-large' : 'failed';
      }
    } finally {
      document.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('resize', abort);
    }
    // 卸载或已被新一次操作取代时不再回写状态。
    if (run.current !== active) return;
    run.current = null;
    setStatus(next);
  }

  return { root, ready, status, download, displayChanged };
}

type BoardPng = ReturnType<typeof useBoardPng>;

const FAILURES: Partial<Record<Status, string>> = { failed: m.png.failed, 'too-large': m.png.tooLarge };

function BoardPngDownload({ png }: { png: BoardPng }) {
  const busy = png.status === 'busy';
  const failure = FAILURES[png.status];
  return (
    <div className="hr-board-png-actions" data-board-png="exclude">
      {busy && <span role="status">{m.png.busy}</span>}
      {failure && <Alert type="error" role="alert" showIcon message={failure} />}
      <Button disabled={!png.ready || busy} onClick={() => void png.download()}>
        {m.png.download}
      </Button>
    </div>
  );
}

/** 捕获根：标题栏与看板内容；页签、决策提示、抽屉与弹层都在根外（§5.2 第 2 条）。 */
export function BoardFrame({ heading, png, children }: { heading: string; png: BoardPng; children: ReactNode }) {
  return (
    <div ref={png.root as RefObject<HTMLDivElement>} className="hr-board-png">
      <header className="page-heading">
        <h1>{heading}</h1>
        <BoardPngDownload png={png} />
      </header>
      <DisplayChanged.Provider value={png.displayChanged}>{children}</DisplayChanged.Provider>
    </div>
  );
}
