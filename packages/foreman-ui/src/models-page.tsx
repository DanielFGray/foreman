/**
 * The Models page at `/models`: the ladder's levels, the reviewers and the
 * models available to either, as one board (`foreman/models-board`). A card
 * moves by a drop: a mouse drags it onto a zone; a tap or Enter picks it, and
 * a second tap or Enter on a lit zone drops it there. Each drop sends its
 * writes one at a time and stops at the first refusal, whose reason the page
 * shows; the board is read again after each write.
 */
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { Cause, Exit } from "effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import {
  columnsOf,
  dropsOf,
  thinkingWrite,
  type Candidate,
  type Card,
  type Column,
  type Drop,
  type ModelBoard,
  type ModelWrite,
  type Zone,
} from "foreman/models-board";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { reasonOf } from "./reason.ts";
import { candidatesAtom, MODELS_KEYS, modelsAtom, UiRpc } from "./rpc.ts";

export const ModelsPage = () => {
  const board = useAtomValue(modelsAtom);
  const candidates = useAtomValue(candidatesAtom);
  return (
    <div className="app app-wide" data-testid="models-page">
      <Link className="back" to="/">
        ← dashboard
      </Link>
      <header className="header">
        <h1>Models</h1>
        <span className="muted">who writes, who reviews</span>
      </header>
      {AsyncResult.isSuccess(board) ? (
        <Board
          board={board.value}
          candidates={AsyncResult.isSuccess(candidates) ? candidates.value : []}
          catalog={
            AsyncResult.isFailure(candidates)
              ? `The catalog is unreachable: ${reasonOf(candidates.cause)}`
              : AsyncResult.isSuccess(candidates)
                ? null
                : "Reading the catalog…"
          }
        />
      ) : AsyncResult.isFailure(board) ? (
        <p className="problem" role="alert">
          Could not read the registry: {Cause.pretty(board.cause)}
        </p>
      ) : (
        <p className="muted">Reading the registry…</p>
      )}
    </div>
  );
};

/** A drag that has not yet moved this far is a tap. */
const DRAG_SLOP = 5;

const Board = ({
  board,
  candidates,
  catalog,
}: {
  readonly board: ModelBoard;
  readonly candidates: ReadonlyArray<Candidate>;
  /** Why the catalog's candidates are missing, or null when they are listed. */
  readonly catalog: string | null;
}) => {
  const [picks, setPicks] = useState<ReadonlyMap<string, number>>(new Map());
  const columns = useMemo(() => columnsOf(board, candidates, picks), [board, candidates, picks]);
  const [picked, setPicked] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const { busy, problem, send } = useModelWrites();

  const card = picked === null ? undefined : cardIn(columns, picked);
  const drops = useMemo(
    () =>
      new Map(
        card === undefined
          ? []
          : dropsOf(card, columns, board).map((drop) => [zoneId(drop.zone), drop]),
      ),
    [card, columns, board],
  );

  const drop = (target: Drop | undefined) => {
    setPicked(null);
    setHover(null);
    if (target !== undefined) void send(target.writes);
  };

  useEffect(() => {
    if (picked === null) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPicked(null);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [picked]);

  const zone = (id: string, children: ReactNode, className: string, label: string) => (
    <Zone
      id={id}
      target={drops.get(id)}
      hover={hover === id}
      className={className}
      label={label}
      onDrop={drop}
    >
      {children}
    </Zone>
  );
  const row = (column: Column) =>
    zone(
      column.key,
      column.kind === "available" ? (
        <Available column={column} catalog={catalog} picked={picked}>
          {cardView}
        </Available>
      ) : (
        <Row column={column}>{column.cards.map(cardView)}</Row>
      ),
      "board-row",
      column.label,
    );

  const cardView = (one: Card) => (
    <CardView
      key={one.key}
      card={one}
      picked={picked === one.key}
      busy={busy}
      onPick={() => setPicked((now) => (now === one.key ? null : one.key))}
      onTap={(x, y) => {
        // A tap on a card inside a lit zone drops the picked card there; a
        // tap anywhere else picks this card (or puts the picked one back).
        const target = drops.get(zoneAt(x, y) ?? "");
        if (picked !== null && picked !== one.key && target !== undefined) drop(target);
        else setPicked((now) => (now === one.key ? null : one.key));
      }}
      onDrag={(x, y) => {
        setPicked(one.key);
        setHover(zoneAt(x, y));
      }}
      onDrop={(x, y) => drop(drops.get(zoneAt(x, y) ?? ""))}
      onThinking={() => {
        const next = thinkingWrite(one);
        if (next !== undefined) void send([next]);
      }}
      onRoute={() =>
        one.kind === "model" &&
        setPicks((now) =>
          new Map(now).set(one.identity, ((now.get(one.identity) ?? 0) + 1) % one.routes.length),
        )
      }
    />
  );

  const levels = columns.filter((column) => column.kind === "level");
  const gap = (at: number) =>
    zone(
      `gap:${at}`,
      <span className="board-gap-label">new level here</span>,
      "board-gap",
      "a new level",
    );

  return (
    <div className={`board${picked === null ? "" : " board-picking"}`} data-testid="models-board">
      <p className="muted board-hint">
        {picked === null
          ? "Drag a card, or tap it, then tap where it goes."
          : `Moving ${card?.name ?? picked}: tap a lit place, or press Escape.`}
      </p>
      {problem === null ? null : (
        <p className="problem" role="alert" data-testid="models-problem">
          {problem}
        </p>
      )}
      <section className="board-section" aria-label="Ladder">
        {levels.length === 0 ? gap(0) : null}
        {levels.map((column, at) => (
          <div key={column.key}>
            {gap(at)}
            {row(column)}
            {at === levels.length - 1 ? gap(at + 1) : null}
          </div>
        ))}
      </section>
      {columns
        .filter((column) => column.kind !== "level")
        .map((column) => (
          <section className="board-section" aria-label={column.label} key={column.key}>
            {row(column)}
          </section>
        ))}
    </div>
  );
};

/**
 * Sends a drop's writes one at a time, each telling the board read to run
 * again, and stops at the first refusal, which `problem` then holds.
 */
const useModelWrites = () => {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const write = useAtomSet(UiRpc.mutation("ModelsWrite"), { mode: "promiseExit" });
  const send = useCallback(
    async (writes: ReadonlyArray<ModelWrite>) => {
      setBusy(true);
      setProblem(null);
      for (const one of writes) {
        const exit = await write({ payload: { write: one }, reactivityKeys: MODELS_KEYS });
        if (Exit.isFailure(exit)) {
          setProblem(reasonOf(exit.cause));
          break;
        }
      }
      setBusy(false);
    },
    [write],
  );
  return { busy, problem, send };
};

/** A place a card can be dropped: lit, and a button, while the picked card can go there. */
const Zone = ({
  id,
  target,
  hover,
  className,
  label,
  onDrop,
  children,
}: {
  readonly id: string;
  readonly target: Drop | undefined;
  readonly hover: boolean;
  readonly className: string;
  readonly label: string;
  readonly onDrop: (target: Drop) => void;
  readonly children: ReactNode;
}) => {
  if (target === undefined) {
    return (
      <div className={className} data-zone={id} data-testid={`zone-${id}`}>
        {children}
      </div>
    );
  }
  return (
    <div
      className={`${className} zone-open${hover ? " zone-hover" : ""}`}
      data-zone={id}
      data-testid={`zone-${id}`}
      role="button"
      tabIndex={0}
      aria-label={`Drop on ${label}`}
      onClick={() => onDrop(target)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onDrop(target);
        }
      }}
    >
      {children}
    </div>
  );
};

const Row = ({ column, children }: { readonly column: Column; readonly children: ReactNode }) => (
  <>
    <h2 className="board-label">
      {column.label}
      {column.kind === "level" ? null : (
        <span className="muted board-count">{column.cards.length}</span>
      )}
    </h2>
    <div className="board-cards">
      {column.cards.length === 0 ? <span className="muted board-empty">none</span> : children}
    </div>
  </>
);

/**
 * Available, one group per provider. A group shows the operator's own cards
 * (disabled rungs and registered models) and folds the catalog's candidates,
 * which can run to hundreds, behind a count.
 */
const Available = ({
  column,
  catalog,
  picked,
  children,
}: {
  readonly column: Extract<Column, { readonly kind: "available" }>;
  readonly catalog: string | null;
  readonly picked: string | null;
  readonly children: (card: Card) => ReactNode;
}) => {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const isCandidate = (one: Card) => one.kind === "model" && one.candidate !== undefined;
  return (
    <>
      <h2 className="board-label">{column.label}</h2>
      <div className="board-groups">
        {catalog === null ? null : (
          <p className="muted" data-testid="catalog-note">
            {catalog}
          </p>
        )}
        {column.groups.map((group) => {
          const own = group.cards.filter((one) => !isCandidate(one));
          const offered = group.cards.filter(isCandidate);
          const shown = open.has(group.key) || offered.some((one) => one.key === picked);
          return (
            <div className="board-group" key={group.key} data-testid={`group-${group.label}`}>
              <h3 className="board-group-head">{group.label}</h3>
              <div className="board-cards">
                {own.map(children)}
                {shown ? offered.map(children) : null}
                {offered.length === 0 ? null : (
                  <button
                    type="button"
                    className="board-more"
                    onClick={(event) => {
                      event.stopPropagation();
                      setOpen((now) => {
                        const next = new Set(now);
                        if (shown) next.delete(group.key);
                        else next.add(group.key);
                        return next;
                      });
                    }}
                  >
                    {shown ? "hide the catalog's" : `${offered.length} more in the catalog`}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
};

/**
 * One card. A mouse press that moves past `DRAG_SLOP` drags it; any shorter
 * press, or a touch, is a tap. Touch does not drag, so a finger on a card
 * still scrolls the page.
 */
const CardView = ({
  card,
  picked,
  busy,
  onPick,
  onTap,
  onDrag,
  onDrop,
  onThinking,
  onRoute,
}: {
  readonly card: Card;
  readonly picked: boolean;
  readonly busy: boolean;
  readonly onPick: () => void;
  readonly onTap: (x: number, y: number) => void;
  readonly onDrag: (x: number, y: number) => void;
  readonly onDrop: (x: number, y: number) => void;
  readonly onThinking: () => void;
  readonly onRoute: () => void;
}) => {
  const press = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const control = (event: { readonly target: EventTarget }) =>
    event.target instanceof Element && event.target.closest("button") !== null;
  return (
    <div
      className={`board-card board-card-${card.kind}${picked ? " board-card-picked" : ""}`}
      data-testid={`card-${card.key}`}
      role="button"
      tabIndex={0}
      aria-pressed={picked}
      aria-disabled={busy}
      onPointerDown={(event) => {
        if (busy || event.button !== 0 || control(event)) return;
        press.current = { x: event.clientX, y: event.clientY, moved: false };
        if (event.pointerType === "mouse") event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const at = press.current;
        if (at === null || event.pointerType !== "mouse") return;
        if (!at.moved && Math.hypot(event.clientX - at.x, event.clientY - at.y) < DRAG_SLOP) return;
        at.moved = true;
        onDrag(event.clientX, event.clientY);
      }}
      onPointerUp={(event) => {
        const at = press.current;
        press.current = null;
        if (at === null) return;
        if (at.moved) onDrop(event.clientX, event.clientY);
        else onTap(event.clientX, event.clientY);
      }}
      onPointerCancel={() => {
        press.current = null;
      }}
      // The zone around the card must not read the card's tap as its own.
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (busy || event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onPick();
        }
      }}
    >
      <span className="board-card-head">
        <span className="board-card-name">{card.name}</span>
        <CardControl card={card} busy={busy} onThinking={onThinking} onRoute={onRoute} />
      </span>
      {card.model === card.name ? null : <span className="muted board-card-id">{card.model}</span>}
      <CardMeta card={card} />
    </div>
  );
};

/**
 * The one button a card holds, in its top corner, away from where a tap to
 * pick the card lands: a rung's or a reviewer's thinking level, or the next
 * harness of a model that runs in several.
 */
const CardControl = ({
  card,
  busy,
  onThinking,
  onRoute,
}: {
  readonly card: Card;
  readonly busy: boolean;
  readonly onThinking: () => void;
  readonly onRoute: () => void;
}) => {
  if (card.kind === "model") {
    return card.routes.length > 1 ? (
      <button
        type="button"
        className="board-chip"
        title="Show another harness that runs this model"
        data-testid={`route-${card.key}`}
        onClick={(event) => {
          event.stopPropagation();
          onRoute();
        }}
      >
        {card.harness} ⇄
      </button>
    ) : null;
  }
  return (
    <button
      type="button"
      className="board-chip"
      title="Step the thinking level"
      data-testid={`thinking-${card.key}`}
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation();
        onThinking();
      }}
    >
      thinking {card.thinking ?? "default"}
    </button>
  );
};

/** A card's harness (unless its control shows it), where it came from, and a rung's record. */
const CardMeta = ({ card }: { readonly card: Card }) => (
  <span className="board-card-meta">
    {card.kind === "model" && card.routes.length > 1 ? null : (
      <span className="board-chip">
        {card.kind === "model"
          ? card.harness
          : card.kind === "rung"
            ? card.rung.harness
            : card.reviewer.harness}
      </span>
    )}
    {card.kind === "model" && card.candidate !== undefined ? (
      <span className="muted">catalog</span>
    ) : null}
    {card.kind === "rung" ? <RungRecord rung={card.rung} /> : null}
  </span>
);

/** A rung's state, and how its slices landed. */
const RungRecord = ({ rung }: { readonly rung: Extract<Card, { kind: "rung" }>["rung"] }) => (
  <span className="muted">
    {rung.state}
    {rung.slices === 0 ? "" : ` · ${rung.succeeded}/${rung.slices} landed`}
    {rung.author ? "" : " · author off"}
  </span>
);

const zoneId = (zone: Zone): string => (zone.kind === "gap" ? `gap:${zone.at}` : zone.key);

/** The zone under a point, by its `data-zone`. */
const zoneAt = (x: number, y: number): string | null =>
  document.elementFromPoint(x, y)?.closest("[data-zone]")?.getAttribute("data-zone") ?? null;

const cardIn = (columns: ReadonlyArray<Column>, key: string): Card | undefined =>
  columns.flatMap((column) => column.cards).find((one) => one.key === key);
