'use client';

/*
  TABLES ON A PHONE: TWO LINES A ROW, THE REST BEHIND A TAP

  A phone is too narrow for a table with ten columns. So on a phone every table turns into a list:
  each row shows its name, its main figure and one or two more, and a tap opens a grey box with
  everything else. Same look as Cockpit's Checklist and Warranty lists (the user's pick of four
  mock-ups, 2026-12-30). Tables of months or years also show a strip of small coloured squares, so
  good and bad months can be seen without tapping.

  How to use it: wrap the table and say which columns go where, by the names in its header:

    <PhoneTable main="Value" sub={['Weight', ['Held', 'held ']]} side="Return %">
      <div className="overflow-x-auto"><table>...</table></div>
    </PhoneTable>

  On a desktop the table inside is drawn exactly as it is written, nothing added. On a phone it is
  not drawn at all: PhoneTable reads its rows and cells and draws the list from them. Think of it as
  a second way of reading the same page, not a second page. The figures, colours and clicks are the
  table's own, so the two can't disagree, and a column added to a table later appears on the phone
  by itself, in the box behind the tap.

  The pieces:
    PhoneTable   a whole table as a list (also its section headings, totals, sorting, tick boxes)
    PhoneRow     one row of such a list, for the two grids that aren't ordinary tables
                 (Return Map, Correlations)
    HeatTiles    small labelled coloured squares with a figure in each (the months of a year)
*/

import React, { useState, useSyncExternalStore } from 'react';
import { ChevronDown } from 'lucide-react';
import { PhoneChoice } from '@/components/PhoneSheet';
import { heatColor, heatTextOn } from '@/components/ui';

// Same width as Tailwind's "max-md:" classes and isPhoneScreen() (lib/savedSheet.ts), but live:
// the list and the table swap when the window crosses that width
const PHONE = '(max-width: 767px)';
const subscribePhone = (onChange: () => void) => {
  const mq = window.matchMedia(PHONE);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
};
export const usePhone = () => useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE).matches, () => false);

// A column: by its heading ("Value"), by a pattern where the heading changes (/^Current/), or by
// its place, counted from 0, where two columns share a heading
export type ColRef = string | RegExp | number;
// A figure on a row: a column, or [column, words before it, words after it]
export type Figure = ColRef | [ColRef, string] | [ColRef, string, string];

export interface PhoneTableSpec {
  name?: ColRef;             // the row's name; default: the first column with a heading
  namePre?: string;          // words before it ("Year " in front of a bare 1, 2, 3)
  before?: string[];         // headings that may come before the name column ("Signal" on Markets)
  main?: ColRef | ColRef[];  // the big figure, right of the name; a list = the first one not empty
  sub?: Figure[];            // small figures under the name
  side?: Figure;             // right of those, under the main figure
  tiles?: RegExp | string[]; // the month / year columns, drawn as coloured squares behind the tap
  strip?: boolean;           // ...and as a colour strip on the row itself
  oneLine?: boolean;         // years: name, strip and main figure on a single line
  scale?: number;            // the change (in %) that gets the deepest shade; default: the cell's own colour
  skip?: ColRef[];           // columns not worth repeating on a phone
  flip?: boolean;            // up is bad (interest rates, inflation): + in red, - in green
  nest?: boolean;            // rows without a name are parts of the row above, shown behind its tap
  link?: string;             // what a tap on the table's row or name does, as a link in the box
  linkOn?: string;           // the same for the row that is already selected
  scrollTo?: string;         // the id of what that link opens, brought into view
  groupRight?: Figure[];     // right side of a section's heading, taken from its Subtotal row
  groupColor?: (name: string) => string | undefined; // a section's dot
  note?: string;             // a line above the list, saying what an unlabelled figure or the squares are
  page?: number;             // long lists: this many rows, then a "Show more" button
}

/** The month columns of a "years x months" table */
export const PHONE_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ---------- Reading the table ---------- */

type AnyElement = React.ReactElement<Record<string, any>>;
const isElement = (n: React.ReactNode): n is AnyElement => React.isValidElement(n);

// The children of an element as a plain list, looking through <>...</> and lists, each with a key
// that stays the same between draws
const flat = (n: React.ReactNode, prefix = ''): { node: React.ReactNode; key: string }[] =>
  React.Children.toArray(n).flatMap((c, i) => {
    const key = `${prefix}${isElement(c) && c.key != null ? c.key : i}`;
    return isElement(c) && c.type === React.Fragment ? flat(c.props.children, `${key}/`) : [{ node: c, key }];
  });
const elements = (n: React.ReactNode, type?: string) =>
  flat(n).filter((c): c is { node: AnyElement; key: string } => isElement(c.node) && (!type || c.node.type === type));

const contains = (n: React.ReactNode, types: string[]): boolean =>
  elements(n).some(({ node }) => types.includes(node.type as string) || contains(node.props.children, types));

const LEFT_GAP = /(^|\s)m[lx]-/;
// What a cell says, as text. Pieces drawn apart (a value and its small "PLN") get a space between them.
const textOf = (n: React.ReactNode): string => {
  let out = '', afterElement = false;
  for (const { node } of flat(n)) {
    const el = isElement(node);
    if (el && node.type === 'sup') continue; // "5Y" with a raised "c": a footnote mark, not the name
    const t = el ? textOf(node.props.children) : String(node);
    // (a left margin is how a table sets a small remark apart from the words before it)
    const apart = (el && (node.type === 'div' || LEFT_GAP.test(node.props.className ?? ''))) || ((el || afterElement) && /[\d%]$/.test(out) && /^[A-Za-z(]/.test(t));
    out += (out && t && apart ? ' ' : '') + t;
    afterElement = el;
  }
  return out;
};
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const isBlank = (s: string) => /^[-–—]?$/.test(s);

interface Head {
  label: string; start: number; span: number; input?: AnyElement;
  sort?: () => void; dir?: 'asc' | 'desc';
  oneWay?: boolean; // sorts highest first only: a second tap goes back to the list's own order
}
interface Cell {
  start: number; span: number; text: string;
  node: React.ReactNode;     // the contents, without the wrappers that only size or colour them
  tone: string;              // the table's own text colour class, if it has one
  tint: string;              // its background class (a BUY / SELL label)
  style?: React.CSSProperties;
  click?: () => void;
  input?: AnyElement;        // a tick box
}
interface Row {
  key: string; cells: Cell[]; name: Cell | undefined; nameNode: React.ReactNode; nameText: string; extra: string[];
  total: boolean; selected: boolean; faded: boolean; tag?: string; click?: () => void; parts: Row[];
}
interface Block { key: string; block: React.ReactNode }
interface Group { key: string; name: string; heads: Head[]; items: (Row | Block)[]; subtotal?: Row }

const TONE = /^text-(?:green|red|amber|orange|yellow|purple|teal|blue)-\d{3}$/;
const TINT = /^bg-(?:green|red|amber|yellow|orange)-\d+$/;
const lastMatch = (cls: string, re: RegExp) => cls.split(/\s+/).filter(c => re.test(c)).pop() ?? '';

const readCell = (el: AnyElement, start: number): Cell => {
  let node: React.ReactNode = el.props.children;
  let cls: string = el.props.className ?? '';
  let style: React.CSSProperties = { ...el.props.style };
  let click: (() => void) | undefined;
  // Step inside a wrapper that holds everything (a heat square, a button around a name)
  for (;;) {
    const inside = flat(node).filter(c => c.node !== '');
    const only = inside.length === 1 ? inside[0].node : null;
    if (!isElement(only) || !['div', 'span', 'button'].includes(only.type as string)) break;
    if (only.type === 'button' && only.props.onClick) click = () => only.props.onClick();
    cls += ` ${only.props.className ?? ''}`;
    style = { ...style, ...only.props.style };
    node = only.props.children;
  }
  const input = elements(node, 'input')[0]?.node;
  return {
    start, span: el.props.colSpan ?? 1, text: input ? '' : clean(textOf(node)), node, style, click, input,
    tone: lastMatch(cls, TONE), tint: lastMatch(cls, TINT),
  };
};

const readHeads = (tr: AnyElement): Head[] => {
  let start = 0;
  return elements(tr.props.children).map(({ node: th }) => {
    const p = th.props, span = p.colSpan ?? 1;
    const head: Head = {
      label: clean(textOf(p.children)), start, span, input: elements(p.children, 'input')[0]?.node,
      // A heading that sorts: the shared SortableTh (it gets the sort as props), or a plain <th>
      ...(typeof p.onSort === 'function'
        ? { sort: () => p.onSort(p.col, p.numeric === false ? 'asc' : 'desc'), dir: p.sort?.col === p.col ? p.sort.dir : undefined }
        : p.onClick
        ? { sort: () => p.onClick(), oneWay: true, dir: /\bbg-blue-200\b/.test(p.className ?? '') ? 'desc' as const : undefined }
        : {}),
    };
    start += span;
    return head;
  });
};

const findHead = (heads: Head[], ref: ColRef) => (typeof ref === 'number' ? heads[ref]
  : heads.find(h => (typeof ref === 'string' ? h.label === ref : ref.test(h.label))));
const cellOf = (heads: Head[], row: Row, ref: ColRef): Cell | undefined => {
  const h = findHead(heads, ref);
  return h && row.cells.find(c => c.start <= h.start && h.start < c.start + c.span);
};

const readTable = (table: AnyElement, spec: PhoneTableSpec): Group[] => {
  const groups: Group[] = [];
  let heads: Head[] = [];
  let last: Row | undefined;
  const group = () => {
    if (!groups.length) groups.push({ key: 'all', name: '', heads, items: [] });
    return groups[groups.length - 1];
  };
  for (const { node: part, key: partKey } of elements(table.props.children)) {
    for (const { node: tr, key } of elements(part.props.children, 'tr')) {
      const kids = elements(tr.props.children);
      const rowKey = `${partKey}/${key}`;
      if (kids.length && kids.every(k => k.node.type !== 'td')) { // a header row...
        heads = readHeads(tr);
        if (part.type !== 'thead') {                              // ...inside the table: a new section
          const title = heads.find(h => h.label && !spec.before?.includes(h.label));
          groups.push({ key: rowKey, name: title?.label ?? '', heads, items: [] });
          last = undefined;
        }
        continue;
      }
      let start = 0;
      const cells = kids.map(k => { const c = readCell(k.node, start); start += c.span; return c; });
      if (cells.every(c => c.span > 1)) { // a chart or a note across the whole table, or an empty gap
        if (cells.some(c => c.text || contains(c.node, ['svg']) || elements(c.node).length)) {
          group().items.push({ key: rowKey, block: kids.map(k => <React.Fragment key={k.key}>{k.node.props.children} </React.Fragment>) });
        }
        continue;
      }
      const first = cells.find(c => c.text);
      const total = part.type === 'tfoot' || /^(sub)?total\b/i.test(first?.text ?? '');
      const nameHead = spec.name !== undefined ? findHead(heads, spec.name) : heads.find(h => h.label && !spec.before?.includes(h.label));
      const own = nameHead && cells.find(c => c.start <= nameHead.start && nameHead.start < c.start + c.span);
      const name = total ? first : own;
      // A name with a second line under it ("S&P 500" / "CSPX · USD"): the second line joins the small figures
      const lines = elements(name?.node, 'div');
      const two = lines.length > 1;
      const cls: string = tr.props.className ?? '';
      const row: Row = {
        key: rowKey, cells, name, total, parts: [],
        nameNode: two ? lines[0].node.props.children : name?.node,
        nameText: two ? clean(textOf(lines[0].node)) : name?.text ?? '',
        extra: two ? lines.slice(1).map(l => clean(textOf(l.node))) : [],
        selected: /(^|\s)bg-blue-50(\s|$)/.test(cls), faded: /(^|\s)opacity-40(\s|$)/.test(cls),
        tag: tr.props['data-tag'],
        click: tr.props.onClick ? () => tr.props.onClick() : name?.click,
      };
      if (!row.nameText && last) {
        if (spec.nest) { last.parts.push(row); continue; }
        row.nameNode = last.nameNode; row.nameText = last.nameText; // a name written once for several rows
      }
      if (/^subtotal\b/i.test(row.nameText)) group().subtotal = row;
      else last = row;
      group().items.push(row);
    }
  }
  // A Total written after the last section belongs to the whole table, not to that section: it gets
  // a nameless group of its own, so folding the section doesn't hide it
  const end = groups[groups.length - 1];
  if (end?.name) {
    const totals: Row[] = [];
    for (;;) {
      const item = end.items[end.items.length - 1];
      if (!item || !('cells' in item) || !item.total || item === end.subtotal) break;
      totals.unshift(item); end.items.pop();
    }
    if (totals.length) groups.push({ key: 'total', name: '', heads: end.heads, items: totals });
  }
  return groups;
};

/* ---------- Drawing the list ---------- */

const SIGNED = /^[+\-−]\s?[$€£]?\d/;
// A figure's colour: the table's own, else green for + and red for - (the other way round where up is bad)
const toneOf = (c: Cell, flip?: boolean) => c.tone || (SIGNED.test(c.text) && !/^[+\-−]?0(\.0+)?%?$/.test(c.text)
  ? (c.text[0] === '+') !== !!flip ? 'text-green-700' : 'text-red-700' : '');
// A cell written on two lines (a price, and under it the value), as a list of texts; else empty
const linesOf = (c: Cell): string[] => {
  const inside = flat(c.node).map(x => x.node);
  return inside.length > 0 && inside.every(x => isElement(x) && x.type === 'div' && !contains(x.props.children, ['div']))
    ? inside.map(x => clean(textOf(x))).filter(Boolean) : [];
};
// The contents as the table draws them (a small grey "PLN" stays small and grey), unless they are laid
// out with boxes (a bar with its figure), where only the text makes sense here
const contents = (c: Cell) => { const l = linesOf(c); return l.length ? l[0] : contains(c.node, ['div']) && c.text ? c.text : c.node; };

const heatOf = (c: Cell, scale?: number): string | undefined => {
  if (isBlank(c.text)) return undefined;
  const v = parseFloat(c.text.replace(/[,%+]/g, '').replace('−', '-'));
  if (scale && c.text.includes('%') && isFinite(v)) return heatColor(v / scale, 0.67);
  return (c.style?.backgroundColor ?? c.style?.background) as string | undefined;
};

export interface HeatTile { key: string; label: React.ReactNode; text: React.ReactNode; bg?: string }
/** Small labelled squares, each with its figure, e.g. the 12 months of a year in two rows of six. */
export function HeatTiles({ tiles, perRow }: { tiles: HeatTile[]; perRow?: number }) {
  const n = tiles.length;
  const cols = perRow ?? (n === 9 || n === 10 || n === 5 ? 5 : n === 13 || n === 14 || n === 7 ? 7 : 6);
  return (
    <div className="grid gap-x-1 gap-y-1.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {tiles.map(t => (
        <div key={t.key} className="min-w-0 text-center">
          <div className="text-[10.5px] leading-tight text-gray-500 truncate">{t.label}</div>
          <div className="rounded py-1 text-[11px] leading-tight tabular-nums text-gray-800 whitespace-nowrap overflow-hidden"
            style={t.bg ? { background: t.bg, color: heatTextOn(t.bg) } : undefined}>{t.text}</div>
        </div>
      ))}
    </div>
  );
}

export const Strip = ({ tiles }: { tiles: HeatTile[] }) => (
  <span className="flex-1 min-w-0 flex gap-px" aria-hidden="true">
    {tiles.map(t => <span key={t.key} className="flex-1 h-4 rounded-[2px] bg-gray-100" style={t.bg ? { background: t.bg } : undefined} />)}
  </span>
);

const Caret = ({ open }: { open: boolean }) => (
  <ChevronDown aria-hidden="true" className={`w-4 h-4 shrink-0 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
);

/** One row: two lines (or one), and with `detail` a tap that opens the grey box under it. */
export function PhoneRow({ title, main, sub, side, strip, oneLine, before, total, selected, faded, detail }: {
  title: React.ReactNode; main?: React.ReactNode; sub?: React.ReactNode; side?: React.ReactNode;
  strip?: React.ReactNode; oneLine?: boolean; before?: React.ReactNode;
  total?: boolean; selected?: boolean; faded?: boolean;
  detail?: () => React.ReactNode; // drawn only once opened, so a long list stays light
}) {
  const [open, setOpen] = useState(false);
  const top = (
    <span className="flex items-center justify-between gap-2">
      <span className={`min-w-0 flex items-center gap-1.5 ${oneLine ? 'shrink-0 min-w-[62px]' : ''}`}>
        <span className="min-w-0 flex items-center gap-1.5 [overflow-wrap:anywhere]">{title}</span>
        {detail && <Caret open={open} />}
      </span>
      {oneLine && strip}
      {main && <span className={`shrink-0 text-right tabular-nums ${oneLine ? 'min-w-[62px]' : ''}`}>{main}</span>}
    </span>
  );
  const lines = (
    <>
      <span className={`block text-sm leading-snug text-gray-900 ${total ? 'font-semibold' : 'font-medium'}`}>{top}</span>
      {!oneLine && (sub || side || strip) && (
        <span className="mt-0.5 flex items-center justify-between gap-2.5 text-xs text-gray-500 tabular-nums">
          {sub && <span className={strip ? 'shrink-0' : 'min-w-0'}>{sub}</span>}
          {strip}
          {side && <span className="shrink-0 ml-auto text-right font-medium">{side}</span>}
        </span>
      )}
    </>
  );
  const box = 'block w-full min-w-0 text-left px-2 py-2';
  return (
    <div className={`border-b border-gray-100 ${total ? 'bg-gray-100' : selected ? 'bg-blue-50' : ''} ${faded ? 'opacity-40' : ''}`}>
      <div className="flex items-center">
        {before && <span className="shrink-0 pl-2 pr-1 flex">{before}</span>}
        {detail
          ? <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className={box}>{lines}</button>
          : <div className={box}>{lines}</div>}
      </div>
      {open && detail && (
        <div className={`mx-1.5 mb-2 rounded-lg px-3 py-2.5 space-y-2.5 ${total || selected ? 'bg-white' : 'bg-gray-100'}`}>{detail()}</div>
      )}
    </div>
  );
}

const Facts = ({ facts }: { facts: { key: string; label: string; cell: Cell; tone: string }[] }) => (
  <div className="grid grid-cols-2 gap-x-4 gap-y-2">
    {facts.map(f => (
      <div key={f.key} className="min-w-0">
        <div className="text-[11px] leading-tight text-gray-500">{f.label}</div>
        <div className={`text-[13px] font-semibold tabular-nums [overflow-wrap:anywhere] ${f.tone || 'text-gray-800'}`}>
          {contents(f.cell)}
          {linesOf(f.cell).slice(1).map((l, i) => <div key={i} className="text-[11px] font-normal opacity-70">{l}</div>)}
        </div>
      </div>
    ))}
  </div>
);

function TableRow({ row, heads, spec }: { row: Row; heads: Head[]; spec: PhoneTableSpec }) {
  // (a cell stretched over several columns is a remark, not the figure of any one of them)
  const get = (ref: ColRef) => { const c = cellOf(heads, row, ref); return c && c.span === 1 && !isBlank(c.text) ? c : undefined; };
  const isTile = (h: Head) => (Array.isArray(spec.tiles) ? spec.tiles.includes(h.label) : spec.tiles?.test(h.label) ?? false);
  // Tile columns apart; a cell stretched over several columns (a total's label) is never a tile
  const tileCells = spec.tiles ? heads.filter(isTile).flatMap(h => {
    const c = row.cells.find(x => x.start === h.start && x.span === 1);
    return c ? [{ h, c }] : [];
  }) : [];
  const tiles: HeatTile[] = tileCells.map(({ h, c }) => (
    { key: String(h.start), label: h.label, text: isBlank(c.text) ? '–' : c.text.replace('%', ''), bg: heatOf(c, spec.scale) }));
  const used = new Set<Cell | undefined>([row.name, ...tileCells.map(t => t.c)]); // not repeated among the facts
  const onRow = new Set<Cell | undefined>([row.name]);                             // nor twice on the row

  // One figure on the row itself: a short word with a background (BUY) stays a small label
  const figure = (f: Figure, small: boolean) => {
    const [ref, pre = '', post = ''] = Array.isArray(f) ? f : [f];
    const c = get(ref);
    if (!c || onRow.has(c)) return null;
    used.add(c); onRow.add(c);
    if (small && c.text === '0') return null; // "0 shares" on a dividend says nothing
    const bg = heatOf(c);
    if (/^[A-Z]{3,5}$/.test(c.text) && (c.tint || bg)) {
      return <span className={`inline-block rounded px-1.5 text-[11px] font-semibold ${c.tint} ${c.tone}`}
        style={bg ? { background: bg, color: heatTextOn(bg) } : undefined}>{c.text}</span>;
    }
    return <>{pre && <span className="font-normal text-gray-500">{pre}</span>}<span className={small ? '' : toneOf(c, spec.flip)}>{small ? c.text : contents(c)}</span>{post}</>;
  };
  const mainRefs = spec.main === undefined ? [] : Array.isArray(spec.main) ? spec.main : [spec.main];
  const mainRef = mainRefs.find(r => { const c = get(r); return c && c !== row.name; });
  const main = mainRef !== undefined ? figure(mainRef, false) : null;
  const subs = [
    ...(row.tag ? [<span key="tag" className="rounded px-1.5 text-[11px] font-semibold bg-gray-200 text-gray-700">{row.tag}</span>] : []),
    ...row.extra.map((t, i) => <span key={`x${i}`}>{t}</span>),
    ...(spec.sub ?? []).map((f, i) => ({ i, el: figure(f, true) })).filter(x => x.el).map(x => <span key={x.i}>{x.el}</span>),
  ];
  // A cell with a small second line (a profit and its %): that line is the side figure if there is no other
  const mainLines = mainRef !== undefined ? linesOf(get(mainRef)!) : [];
  const side = spec.side !== undefined ? figure(spec.side, false)
    : mainLines.length > 1 ? <span className={toneOf(get(mainRef!)!, spec.flip)}>{mainLines.slice(1).join(' ')}</span> : null;
  // Sorted by a figure that isn't on the row: show it, or the order would look random
  const sorted = heads.find(h => h.dir && h.sort && h.label);
  const sortedBy = sorted && !spec.oneLine ? figure([sorted.start, `${sorted.label} `], true) : null;
  if (sortedBy) subs.unshift(<span key="sort" className="font-medium text-gray-700">{sortedBy}</span>);

  const skipped = (h?: Head) => !!h && !!spec.skip?.some(s => findHead([h], s) === h || (typeof s === 'number' && heads[s] === h));
  const rest = (r: Row, seen: Set<Cell | undefined>) => r.cells.flatMap(c => {
    const h = heads.find(x => x.start === c.start);
    const picture = contains(c.node, ['svg']);
    if (seen.has(c) || c.input || skipped(h) || c.text === 'Total' || (isBlank(c.text) && !picture)) return [];
    if (c.span > 1 || !h?.label) return c.text ? [{ key: String(c.start), label: '', cell: c, tone: '' }] : [];
    return [{ key: String(c.start), label: h.label, cell: c, tone: toneOf(c, spec.flip) }];
  });
  const more = rest(row, used);
  const facts = more.filter(f => f.label), notes = more.filter(f => !f.label);
  const link = row.click && !row.total ? (row.selected && spec.linkOn) || spec.link : undefined;
  const input = row.cells.find(c => c.input)?.input;
  const showTiles = tiles.some(t => t.text !== '–');

  const detail = facts.length || notes.length || row.parts.length || showTiles || link ? () => (
    <>
      {showTiles && <HeatTiles tiles={tiles} />}
      {notes.map(n => <div key={n.key} className="text-xs text-gray-600">{n.cell.text}</div>)}
      {facts.length > 0 && <Facts facts={facts} />}
      {/* The parts of this row (an asset's lots in the profit breakdown), each with its own figures */}
      {row.parts.map(p => {
        const seen = new Set<Cell | undefined>([p.name]);
        const label = p.cells.find(c => c.text);
        const amount = mainRefs.map(r => cellOf(heads, p, r)).find(c => c && !isBlank(c.text));
        seen.add(label); seen.add(amount);
        return (
          <div key={p.key} className="border-t border-gray-200 pt-2">
            <div className="flex justify-between gap-2 text-[13px] font-semibold text-gray-800 mb-1.5">
              <span>{label?.text}</span>
              {amount && <span className={`tabular-nums ${toneOf(amount, spec.flip)}`}>{amount.text}</span>}
            </div>
            <Facts facts={rest(p, seen).filter(f => f.label)} />
          </div>
        );
      })}
      {link && (
        <button type="button" className="block text-[13px] font-semibold text-gray-800 underline underline-offset-2"
          onClick={() => {
            row.click!();
            // What opened may take a moment to draw
            if (spec.scrollTo) setTimeout(() => document.getElementById(spec.scrollTo!)?.scrollIntoView({ block: 'start', behavior: 'instant' as ScrollBehavior }), 150);
          }}>
          {link} ›
        </button>
      )}
    </>
  ) : undefined;

  return (
    <PhoneRow
      title={<span className="min-w-0 flex items-center gap-1.5" style={row.name?.style?.color ? { color: row.name.style.color } : undefined}>{!row.total && spec.namePre}{row.nameNode}</span>}
      main={main}
      sub={subs.length ? subs.map((s, i) => <React.Fragment key={i}>{i > 0 && ' · '}{s}</React.Fragment>) : null}
      side={side}
      strip={spec.strip && tiles.some(t => t.bg) ? <Strip tiles={tiles} /> : spec.oneLine ? <span className="flex-1" /> : null}
      oneLine={spec.oneLine}
      before={input}
      total={row.total} selected={row.selected} faded={row.faded}
      detail={detail}
    />
  );
}

function Section({ group, spec }: { group: Group; spec: PhoneTableSpec }) {
  const [open, setOpen] = useState(true);
  const color = spec.groupColor?.(group.name);
  const count = group.items.filter(i => 'cells' in i && !i.total).length;
  const right = !group.subtotal ? [] : (spec.groupRight ?? []).flatMap(f => {
    const [ref, pre = '', post = ''] = Array.isArray(f) ? f : [f];
    const c = cellOf(group.heads, group.subtotal!, ref);
    return c && !isBlank(c.text) ? [`${pre}${c.text}${post}`] : [];
  });
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)}
        className="w-full flex items-center gap-2 px-2 py-2.5 bg-gray-100 border-b border-gray-200 text-left text-[13px] font-semibold text-gray-800">
        {color && <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />}
        <span className="min-w-0">{group.name} <span className="ml-1 font-medium text-gray-500">{count}</span></span>
        {/* Open, the Subtotal row below has the figures; folded, the heading does */}
        <span className="ml-auto shrink-0 text-xs text-gray-500 tabular-nums">{(open ? right.slice(-1) : right).join(' · ')}</span>
        <Caret open={open} />
      </button>
      {open && <Rows items={group.items} heads={group.heads} spec={spec} />}
    </div>
  );
}

const Rows = ({ items, heads, spec }: { items: (Row | Block)[]; heads: Head[]; spec: PhoneTableSpec }) => (
  <>
    {items.map(i => ('cells' in i
      ? <TableRow key={i.key} row={i} heads={heads} spec={spec} />
      : <div key={i.key} className="py-2 text-xs text-gray-500">{i.block}</div>))}
  </>
);

function PhoneList({ table, spec }: { table: AnyElement; spec: PhoneTableSpec }) {
  const [limit, setLimit] = useState(spec.page ?? Infinity);
  const groups = readTable(table, spec);
  const heads = groups[0]?.heads ?? [];
  const sorts = heads.filter(h => h.sort && h.label);
  const active = sorts.find(h => h.dir);
  const all = heads.find(h => h.input)?.input;
  const count = groups.reduce((n, g) => n + g.items.length, 0);
  return (
    <div>
      {spec.note && <p className="mb-1.5 text-[11px] text-gray-500">{spec.note}</p>}
      {/* The headings a desktop sorts by, as one box. A few rows need no sorting. */}
      {sorts.length > 0 && count > 8 && (
        <div className="flex mb-2">
          <PhoneChoice
            label="Sort by"
            subtitle={sorts[0].oneWay ? 'Highest first. Tap the same one again to undo' : 'Tap the same one again to reverse'}
            options={sorts.map(h => ({ value: String(h.start), label: h.label }))}
            selected={active ? String(active.start) : undefined}
            display={active ? `${active.label} ${active.dir === 'asc' ? '▲' : '▼'}` : 'List order'}
            onPick={v => sorts.find(h => String(h.start) === v)?.sort?.()}
          />
        </div>
      )}
      {/* "Tick all", from the heading of the tick-box column */}
      {all && <label className="flex items-center gap-2 px-2 py-2 border-b border-gray-200 text-xs text-gray-500">{all} All</label>}
      {groups.map(g => {
        if (g.name) return <Section key={g.key} group={g} spec={spec} />;
        // Long lists: the first rows and the totals, the rest behind "Show more"
        const rows = g.items.filter(i => !('cells' in i && i.total)), totals = g.items.filter(i => 'cells' in i && i.total);
        const left = rows.length - limit;
        return (
          <React.Fragment key={g.key}>
            <Rows items={rows.slice(0, limit)} heads={g.heads} spec={spec} />
            {left > 0 && (
              <button type="button" onClick={() => setLimit(l => l + (spec.page ?? 0) * 2)}
                className="w-full py-2.5 text-[13px] font-semibold text-gray-600 border-b border-gray-100">
                Show more ({left} left)
              </button>
            )}
            <Rows items={totals} heads={g.heads} spec={spec} />
          </React.Fragment>
        );
      })}
    </div>
  );
}

// The table inside whatever wraps it (its sideways-scrolling box)
const findTable = (n: React.ReactNode): AnyElement | undefined => {
  for (const { node } of elements(n)) {
    if (node.type === 'table') return node;
    const inside = findTable(node.props.children);
    if (inside) return inside;
  }
  return undefined;
};

/** A table that becomes a tap-to-open list on a phone. See the top of this file. */
export default function PhoneTable({ children, ...spec }: PhoneTableSpec & { children: React.ReactNode }) {
  const phone = usePhone();
  const table = phone ? findTable(children) : undefined;
  return table ? <PhoneList table={table} spec={spec} /> : <>{children}</>;
}
