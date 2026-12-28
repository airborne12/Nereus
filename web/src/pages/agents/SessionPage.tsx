import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../../api/agents.ts';
import { ContextLossPanel } from '../../components/agents/ContextLossPanel.tsx';
import { Lanes } from '../../components/agents/Lanes.tsx';
import { Outcome } from '../../components/agents/Outcome.tsx';
import { CutPane, StepPane, TurnPane } from '../../components/agents/Pane.tsx';
import { ReviewDialog } from '../../components/agents/ReviewDialog.tsx';
import { RiskPane } from '../../components/agents/RiskPane.tsx';
import { SqlDialog } from '../../components/agents/SqlDialog.tsx';
import { TimelinePane } from '../../components/agents/TimelinePane.tsx';
import { evidenceKey } from '../../lib/agents/overview.ts';
import { blockOf } from '../../lib/agents/chat.ts';
import { duration, num, plural, stamp, text, timeOf, tokens } from '../../lib/agents/format.ts';
import {
  type Branch, branchKey, buildTree, type Item, itemsKey, itemsOf, type JumpKind, jumpTargets, type LaneRow, laneRows, nextTarget, pagesToRead, reveal,
  rowKeyOf, STEPS_PAGE, type Tree,
} from '../../lib/agents/lanes.ts';
import { memoryUrl } from '../../lib/agents/memories.ts';
import { sessionName, sessionUrl } from '../../lib/agents/pages.ts';
import { eventKey, riskAt, riskKey, riskMarks, riskRowKey } from '../../lib/agents/risks.ts';
import { parseMarks, parseSel, type Selection, selKey, stepKey, turnKey } from '../../lib/agents/select.ts';
import type { Go } from '../../Root.tsx';
import type { From } from './TablePage.tsx';

/** What the right side reads for the selection. */
type Detail = { key: string } & (
  | { kind: 'turn'; answer: api.TurnAnswer }
  | { kind: 'step'; answer: api.StepAnswer; older: api.Row[] }
  | { kind: 'cut'; answer: api.CompactionAnswer }
  | { kind: 'error'; message: string });

/** Where a selection sits: its branch, its turn, and the ordinal of its model call (null for a turn). */
interface Place { sid: string; turn: number; stepNo: number | null }

const JUMPS: { kind: JumpKind; noun: string }[] = [
  { kind: 'failed', noun: 'failed call' }, { kind: 'command', noun: 'failed command' }, { kind: 'repeated', noun: 'repeated call' },
  { kind: 'compaction', noun: 'compaction' }, { kind: 'subagent', noun: 'sub-agent' },
];

const toggled = (set: ReadonlySet<string>, key: string): Set<string> => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};

/** Whether the contexts of a tree come from request logs. */
function exactness(tree: Tree): string {
  const known = [...tree.branches.values()].flatMap((b) => b.turns).map((t) => t.exact).filter((e): e is boolean => e !== null);
  if (!known.length) return '';
  return known.every(Boolean) ? 'contexts exact' : known.some(Boolean) ? 'contexts partly inferred' : 'contexts inferred';
}

/** The session page: one line of facts, the trajectory as lanes on the left, the selection as a chat on the right. */
export function SessionPage({ id, search, go, admin }: { id: string; search: string; go: Go; admin: boolean }) {
  const [tree, setTree] = useState<Tree | null>(null);
  const [treeSql, setTreeSql] = useState<api.Statement[]>([]);
  const [stepsSql, setStepsSql] = useState<api.Statement[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [rowsByTurn, setRowsByTurn] = useState<ReadonlyMap<string, api.Row[]>>(new Map());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const [review, setReview] = useState(false);
  const [saved, setSaved] = useState<api.Row | null>(null);
  const [timelineSql, setTimelineSql] = useState<api.Statement[]>([]);
  const [extraSql, setExtraSql] = useState<api.Statement[]>([]);
  const [showAmnesia, setShowAmnesia] = useState(() => new URLSearchParams(search).get('amnesia') === '1');
  // The risks the safety rules found in the tree, and the rules, as the tree answer brought them.
  const [risks, setRisks] = useState<{ list: api.Risk[]; cut: boolean; rules: api.RuleInfo[] }>({ list: [], cut: false, rules: [] });
  const [wrote, setWrote] = useState<NonNullable<api.TreeAnswer['memories']>>([]);
  // What the callbacks of the lanes read; the rows keep one identity, so they are not drawn again.
  const live = useRef({ tree, rows: rowsByTurn, reading: new Map<string, Promise<void>>(), places: new Map<string, Place>() });
  // The items of each turn, kept until that turn's rows change, so reading one turn does not rebuild the others.
  const built = useRef(new WeakMap<api.Row[], Item[]>());
  live.current.tree = tree;

  useEffect(() => {
    const ac = new AbortController();
    api.tree(id, ac.signal).then((a) => {
      const t = buildTree(a);
      const grouped = (a.steps ?? []).reduce((m, r) => {
        const k = itemsKey(text(r.session_id), num(r.turn));
        return m.set(k, [...(m.get(k) ?? []), r]);
      }, new Map<string, api.Row[]>());
      live.current.rows = grouped;
      setRowsByTurn(grouped);
      // A small tree opens with its whole structure visible.
      if (a.openAll) setOpen(new Set([...t.main.turns.map((x) => turnKey(x.sid, x.no)), ...[...t.branches.values()].filter((b) => b.parent !== null).map((b) => branchKey(b.sid))]));
      setTreeSql(a.sql);
      setRisks({ list: a.risks ?? [], cut: a.risksCut ?? false, rules: a.rules ?? [] });
      setWrote(a.memories ?? []);
      setTree(t);
    }, (e: Error) => { if (!ac.signal.aborted) setError(e.message); });
    return () => ac.abort();
  }, [id]);

  /** Reads the pages of a turn still missing so that its first `steps` steps are on screen. */
  const ensure = useCallback((sid: string, turn: number, steps: number): Promise<void> => {
    const key = itemsKey(sid, turn);
    const next = (live.current.reading.get(key) ?? Promise.resolve()).then(async () => {
      const total = live.current.tree?.branches.get(sid)?.turns.find((t) => t.no === turn)?.steps ?? 0;
      const have = (live.current.rows.get(key) ?? []).filter((r) => r.kind === 'llm_call').length;
      const offsets = pagesToRead(have, steps, total);
      if (!offsets.length) return;
      const answers = await Promise.all(offsets.map((o) => api.turnSteps(sid, turn, o)));
      const rows = new Map(live.current.rows).set(key, [...(live.current.rows.get(key) ?? []), ...answers.flatMap((a) => a.steps)]);
      live.current.rows = rows;
      setRowsByTurn(rows);
      setStepsSql(answers[answers.length - 1]!.sql);
    }).catch((e: Error) => setError(e.message));
    live.current.reading.set(key, next);
    return next;
  }, []);

  const items = useMemo(() => new Map<string, Item[]>([...rowsByTurn].map(([k, rows]) => {
    const known = built.current.get(rows) ?? itemsOf(rows);
    built.current.set(rows, known);
    return [k, known];
  })), [rowsByTurn]);
  const targets = useMemo(() => new Map(JUMPS.map((j) => [j.kind, tree ? jumpTargets(tree, j.kind) : []])), [tree]);
  const rows = useMemo(() => (tree ? laneRows(tree, { items, open }) : []), [tree, items, open]);
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const param = params.get('sel');
  const timeline = params.get('view') === 'timeline';
  // The rows a match of a pattern marks; they stay marked while the selection moves.
  const marksParam = params.get('marks');
  // The risk the address names, when the tree has it. While it is shown, its events are what is marked.
  const riskParam = params.get('risk');
  const riskNo = useMemo(() => riskAt(risks.list, riskParam), [risks, riskParam]);
  const risk = riskNo >= 0 ? risks.list[riskNo]! : null;
  const marks = useMemo(() => (risk ? riskMarks(risk) : parseMarks(marksParam)), [risk, marksParam]);
  const marksId = risk ? `risk:${riskKey(risk)}` : marksParam;
  // A mark in a sub-agent's turn falls on the row that stands for the sub-agent.
  const marked = useMemo(() => new Set(marks.map((m) => (tree ? rowKeyOf(tree, m.key) : m.key))), [marks, tree]);
  // A resumed transcript can begin with model activity before any user input.
  // Keep that prelude addressable, but open on the first actual request.
  const opening = tree?.main.turns.find((t) => t.userInput.trim()) ?? tree?.main.turns[0];
  const sel: Selection | null = parseSel(param) ?? (opening ? { kind: 'turn', sid: opening.sid, turn: opening.no } : null);
  const key = sel ? selKey(sel) : null;

  const select = useCallback((k: string) => go(sessionUrl(id, k, marksParam), { replace: true }), [go, id, marksParam]);
  const onSelect = useCallback((row: LaneRow) => select(row.key), [select]);
  const onTwist = useCallback((k: string) => {
    setOpen((prev) => toggled(prev, k));
    const t = live.current.tree;
    const turn = parseSel(k);
    // Opening a turn or a sub-agent branch reads its first steps.
    if (turn?.kind === 'turn') void ensure(turn.sid, turn.turn, STEPS_PAGE);
    else t?.branches.get(k.slice(2))?.turns.forEach((x) => void ensure(x.sid, x.no, STEPS_PAGE));
  }, [ensure]);
  const onMore = useCallback((sid: string, turn: number) => {
    const have = (live.current.rows.get(itemsKey(sid, turn)) ?? []).filter((r) => r.kind === 'llm_call').length;
    void ensure(sid, turn, have + STEPS_PAGE);
  }, [ensure]);

  // What the right side reads for the selection.
  useEffect(() => {
    setExtraSql([]);
    if (!sel || !key) return;
    const ac = new AbortController();
    const done = (d: Detail) => { if (!ac.signal.aborted) setDetail(d); };
    const fail = (e: Error) => done({ key, kind: 'error', message: e.message });
    if (sel.kind === 'turn') api.turn(sel.sid, sel.turn, ac.signal).then((answer) => done({ key, kind: 'turn', answer }), fail);
    else if (sel.kind === 'step') api.step(sel.sid, sel.seq, 0, ac.signal).then((answer) => done({ key, kind: 'step', answer, older: [] }), fail);
    else api.compaction(sel.sid, sel.seq, ac.signal).then((answer) => done({ key, kind: 'cut', answer }), fail);
    return () => ac.abort();
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!showAmnesia && sel?.kind !== 'cut') setExtraSql([]);
  }, [showAmnesia, sel?.kind]);

  // Where the selection sits, as soon as it is known: from a jump, from the rows on screen, or from what the right side read.
  const place: Place | null = useMemo(() => {
    if (!sel || !key) return null;
    if (sel.kind === 'turn') return { sid: sel.sid, turn: sel.turn, stepNo: null };
    const hint = live.current.places.get(key);
    if (hint) return hint;
    const row = rows.find((r) => r.key === key);
    if (row?.type === 'step') return { sid: row.step.sid, turn: row.step.turn, stepNo: row.step.no };
    if (detail?.key !== key) return null;
    const e = detail.kind === 'step' ? detail.answer.step : detail.kind === 'cut' ? detail.answer.event : null;
    return e ? { sid: sel.sid, turn: num(e.turn), stepNo: num(e.step) } : null;
  }, [key, detail, rows]); // eslint-disable-line react-hooks/exhaustive-deps

  // A selection opens the way to itself once, when it is made; closing a row afterwards is left alone.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (!tree || !key || shown.current === key) return;
    // A selection that already has a row needs no way opened: opening its turn would push it out of the window.
    if (rows.some((r) => r.key === key)) {
      shown.current = key;
      return;
    }
    if (!place) return;
    shown.current = key;
    const way = reveal(tree, place);
    if (way.open.length) setOpen((prev) => new Set([...prev, ...way.open]));
    way.load.forEach((l) => void ensure(l.sid, l.turn, l.steps));
  }, [tree, key, place, rows, ensure]);

  // The marked rows are opened once, when the page gets them.
  const opened = useRef<string | null>(null);
  useEffect(() => {
    if (!tree || !marksId || opened.current === marksId) return;
    opened.current = marksId;
    const ways = marks.map((m) => reveal(tree, m));
    setOpen((prev) => new Set([...prev, ...ways.flatMap((w) => w.open)]));
    ways.flatMap((w) => w.load).forEach((l) => void ensure(l.sid, l.turn, l.steps));
  }, [tree, marksId, marks, ensure]);

  // Showing a risk keeps the selection; choosing a row afterwards leaves the view of the risk.
  const showRisk = (at: number) => go(sessionUrl(id, param, null, riskKey(risks.list[at]!)), { replace: true });
  const leaveRisk = () => go(sessionUrl(id, param, marksParam), { replace: true });

  const jump = (kind: JumpKind) => {
    if (!tree) return;
    const target = nextTarget(targets.get(kind) ?? [], key);
    if (!target) return;
    live.current.places.set(target.key, { sid: target.sid, turn: target.turn, stepNo: target.stepNo });
    select(target.key);
  };
  const older = () => {
    if (detail?.kind !== 'step' || !sel || sel.kind !== 'step') return;
    setLoadingOlder(true);
    api.step(sel.sid, sel.seq, detail.answer.input.length + detail.older.length).then(
      (a) => setDetail((d) => (d && d.key === detail.key && d.kind === 'step' ? { ...d, older: [...d.older, ...a.input] } : d)),
      (e: Error) => setError(e.message),
    ).finally(() => setLoadingOlder(false));
  };

  const from = window.history.state as From | null;
  const back = <button type="button" className="ag-back" onClick={() => go(from?.from ?? '/agents/sessions', { state: from?.parent })}>← {from?.label ?? 'Sessions'}</button>;
  if (error && !tree) return <div className="ag-spage"><header className="ag-shead"><div className="ag-stitle">{back}<h1>Session</h1></div></header><div className="error" role="alert">{error}</div></div>;
  if (!tree) return <div className="ag-spage"><header className="ag-shead"><div className="ag-stitle">{back}<h1>Session</h1></div></header><div className="empty">Loading…</div></div>;

  const m = { ...tree.main.row, ...saved };
  const name = sessionName({ ...m, first_input: opening?.userInput || m.first_input });
  const evidence = evidenceKey(m);
  const started = timeOf(m.started_at);
  const ended = timeOf(m.last_event_at);
  const totalIn = num(m.input_tokens) + num(m.cache_read_tokens) + num(m.cache_write_tokens);
  const cacheHitPct = totalIn > 0 ? Math.round((100 * num(m.cache_read_tokens)) / totalIn) : null;
  const counts: Record<JumpKind, number> = {
    command: [...tree.branches.values()].reduce((n, b) => b.turns.reduce((sum, t) => sum + (t.commands?.failed ?? 0), n), 0),
    failed: num(m.tool_errors), repeated: tree.marks.filter((x) => x.repeated).length, compaction: num(m.compactions), subagent: num(m.subagents),
  };
  const branch = sel ? tree.branches.get(sel.sid) : undefined;
  const inner = branch !== undefined && branch.parent !== null;
  const spawn = inner ? tree.spawns.get(branch.sid) : undefined;
  const fresh = detail?.key === key ? detail : null;
  const stepNo = fresh?.kind === 'step' ? num(fresh.answer.step.step) : null;
  const turnNo = sel?.kind === 'turn' ? sel.turn : place?.turn ?? null;
  const turn = branch?.turns.find((t) => t.no === turnNo);
  const focus = num(params.get('event')) || (sel?.kind === 'step' ? sel.seq : 0);
  const output = fresh?.kind === 'step' ? fresh.answer.output.map(blockOf) : [];
  const anchors = risk
    ? risk.steps.filter((s) => s.kind === 'reply' || (s.kind === 'call' && s.call != null))
        .map((s) => ({ key: eventKey(risk.session_id, s), label: `Flagged · Step ${s.step} · ${s.what}`, preview: s.target }))
        .filter((a, i, all) => all.findIndex((b) => b.key === a.key) === i)
    : branch && fresh?.kind === 'step' && sel?.kind === 'step' && stepNo
      ? [{ key: stepKey(branch.sid, sel.seq), label: `Selected · ${inner ? branch.name : 'Main'} · Step ${stepNo}`,
          preview: output.filter((b) => b.role === 'assistant' && b.kind === 'text').map((b) => b.text).join(' ') }]
      : turn?.lastCall && sel?.kind === 'turn'
        ? [{ key: stepKey(turn.sid, turn.lastCall), label: `${inner ? branch?.name : 'Main'} · Last step of turn ${turn.no} · Step ${turn.firstStep + turn.steps - 1}` }]
        : [];
  const shownKey = (risk && riskRowKey(risk)) ?? key;
  const childAt = (callSeq: number): Branch | null => [...tree.branches.values()].find((b) => b.parent === sel?.sid && b.parentSeq === callSeq) ?? null;

  return (
    <div className="ag-spage">
      <header className="ag-shead">
        <div className="ag-stitle">
          {back}<h1 title={name}>{name}</h1><code title="session_id">{tree.main.sid}</code>
          <span className="ag-head-tools">
            <Outcome value={m.outcome} />
            {!risk && key && <button type="button" disabled={!turn} aria-pressed={timeline}
              onClick={() => go(sessionUrl(id, key, marksParam) + (timeline ? '' : '&view=timeline'), { replace: true })}>
              {timeline ? 'Conversation' : 'Waterfall & OTel'}
            </button>}
            {(counts.compaction > 0 || counts.repeated > 0) && (
              <button type="button" aria-pressed={showAmnesia} onClick={() => setShowAmnesia(!showAmnesia)}>
                Context X-Ray
              </button>
            )}
            <button type="button" className="rv-open" aria-haspopup="dialog" onClick={() => setReview(true)}>{admin ? 'Mark outcome' : 'View outcome'}</button>
            <button type="button" disabled={!!key && !fresh} aria-haspopup="dialog" onClick={() => setShowSql(true)}>SQL</button>
          </span>
        </div>
        <p className="ag-sfacts">
          {started !== null && ended !== null ? `${stamp(started)} to ${stamp(ended)} · ` : ''}{duration(num(m.active_us))} active · {plural(num(m.turns), 'turn')} · {plural(num(m.steps), 'step')} · {plural(num(m.tool_calls), 'tool call')}
          {' · '}{m.input_tokens == null || m.output_tokens == null ? 'token usage incomplete' :
            <>{tokens(totalIn + num(m.output_tokens))} tokens{cacheHitPct !== null ? ` (${cacheHitPct}% cache hit)` : ''} · peak window {tokens(num(m.peak_ctx_tokens))}</>}
          {m.service_name ? ` · ${text(m.service_name)}` : ''}{m.environment ? ` · ${text(m.environment)}` : ''}
          {m.model ? ` · ${text(m.model)}` : ''}{m.user_id ? ` · ${text(m.user_id)}` : ''}
        </p>
        {text(m.reason) && <div className="rv-summary">
          {evidence && <button className="ov-link" onClick={() => select(evidence)}>{m.evidence_session_id !== tree.main.sid ? 'Sub-agent · ' : ''}Step {text(m.evidence_step)}</button>}
          <span className="ov-clip" title={text(m.reason)}>{text(m.reason)}</span>
          {!!num(m.training) && <span className="ov-approved">Approved for training</span>}
        </div>}
        {m.outcome === 'outdated' && <p className="ov-warn">The capture changed. A new review is required to reuse this task.</p>}
        {wrote.length > 0 && (
          <p className="ag-wrote">{wrote.map((w) => (
            <button type="button" key={`${w.agent}\n${w.scope}\n${w.name}`} onClick={() => go(memoryUrl(w), { state: { from: sessionUrl(id, param, marksParam), label: 'Session' } satisfies From })}>Wrote memory {w.name}</button>
          ))}</p>
        )}
        {(risks.list.length > 0 || JUMPS.some((j) => counts[j.kind] > 0)) && (
          <p className="ag-jump">
            {/* Safety risks come first: they are what a reader of the session must not miss. */}
            {risks.list.length > 0 && (
              <button type="button" className={`ag-riskb${risk ? ' on' : ''}`} aria-pressed={risk !== null} onClick={() => (risk ? leaveRisk() : showRisk(0))}>
                {plural(risks.list.length, 'safety risk')}{risks.cut ? ' and more' : ''}
              </button>
            )}
            {JUMPS.some((j) => counts[j.kind] > 0) && <>Jump to{JUMPS.filter((j) => counts[j.kind] > 0).map((j) => (
              <button type="button" key={j.kind} onClick={() => jump(j.kind)}
                title={j.kind === 'command' ? 'Visit each turn with failed commands. Tool results are counted separately.' : undefined}>
                {plural(counts[j.kind], j.noun)}
              </button>
            ))}</>}
            {tree.marksCut && <span>Only the first 2,000 of these places are known to this page.</span>}
          </p>
        )}
        {!risk && marks.length > 0 && <p className="ag-matched">{plural(marks.length, 'event')} of a pattern match marked on the left.</p>}
      </header>
      {error && <div className="error" role="alert">{error}</div>}
      <div className="ag-sbody">
        {/* While a risk is shown, the lanes stand at the event it is keyed by. */}
        <Lanes rows={rows} selected={shownKey ? rowKeyOf(tree, shownKey) : null} marked={marked} scale={tree.scale} main={tree.main.sid} onSelect={onSelect} onTwist={onTwist} onMore={onMore} />
        {risk ? (
          <RiskPane key={riskKey(risk)} risk={risk} at={riskNo} total={risks.list.length} rule={risks.rules.find((r) => r.id === risk.rule)}
            agent={tree.branches.get(risk.session_id)?.parent ? tree.branches.get(risk.session_id)!.name : ''} onShow={showRisk} onOpen={select} />
        ) : timeline && branch && turn ? (
          <TimelinePane key={key} branch={branch} turn={turn.no} focus={focus} select={select} childAt={childAt} setSql={setTimelineSql} go={go} />
        ) : (
        <div className="ag-pane" key={key}>
          {sel && sel.kind !== 'turn' && (
            <p className="ag-crumbs">
              {spawn && <><button type="button" onClick={() => select(turnKey(spawn.sid, spawn.turn))}>Turn {spawn.turn}</button> › <button type="button" onClick={() => select(stepKey(spawn.sid, spawn.parentSeq ?? spawn.seq))}>Step {spawn.step} · {branch?.name}</button></>}
              {!inner && turnNo !== null && <button type="button" onClick={() => select(turnKey(sel.sid, turnNo))}>Turn {turnNo}</button>}
            </p>
          )}
          <h2>
            {!sel ? 'No turns' : sel.kind === 'turn' ? `${inner ? `${branch?.name}: turn` : 'Turn'} ${sel.turn}` : sel.kind === 'cut' ? 'Compaction' : `Step${stepNo === null ? '' : ` ${stepNo}`}`}
            {output.some((b) => b.role === 'tool' && b.failed) && <b className="bad">failed</b>}
            {output.some((b) => b.call?.repeatOf !== null && b.call?.repeatOf !== undefined) && <b className="warn">repeated</b>}
          </h2>
          {!sel && <div className="ag-notice">This session has no turns.</div>}
          {sel && !fresh && <div className="ag-notice">Loading…</div>}
          {fresh?.kind === 'error' && <div className="error" role="alert">{fresh.message}</div>}
          {fresh?.kind === 'turn' && sel?.kind === 'turn' && (
            <TurnPane turn={branch?.turns.find((t) => t.no === sel.turn)} answer={fresh.answer} inner={inner} open={open.has(turnKey(sel.sid, sel.turn))}
              onTwist={inner ? null : () => onTwist(turnKey(sel.sid, sel.turn))} />
          )}
          {fresh?.kind === 'step' && (
            <StepPane answer={fresh.answer} older={fresh.older} onOlder={older} loadingOlder={loadingOlder} childOf={childAt}
              isOpen={(b) => open.has(branchKey(b.sid))} onTwist={(b) => onTwist(branchKey(b.sid))} go={go} onSql={setExtraSql} />
          )}
          {fresh?.kind === 'cut' && <CutPane answer={fresh.answer} sessionId={tree.main.sid} select={select} onSql={setExtraSql} />}
          {showAmnesia && sel?.kind !== 'cut' && (
            <ContextLossPanel sessionId={tree.main.sid} select={select} onSql={setExtraSql} />
          )}
        </div>
        )}
      </div>
      {showSql && <SqlDialog statements={[...treeSql, ...stepsSql, ...(fresh && fresh.kind !== 'error' ? fresh.answer.sql : []), ...(timeline ? timelineSql : []), ...extraSql]} onClose={() => setShowSql(false)} />}
      {review && <ReviewDialog root={m} admin={admin} anchors={anchors} onClose={() => setReview(false)}
        onSave={(r) => { setSaved(r); setReview(false); }} jump={(key) => { setReview(false); select(key); }} />}
    </div>
  );
}
