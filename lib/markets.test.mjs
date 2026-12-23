// Tests for the "vs World" view of the Markets tab (versusWorld in lib/markets.ts), on small
// made-up prices. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReturnMatrix, versusWorld, summariseMatrix } from './markets.ts';

const close = (actual, expected, digits = 9) =>
  assert.ok(Math.abs(actual - expected) < 10 ** -digits, `${actual} is not ≈ ${expected}`);

// World goes 100 → 110 in USD while the dollar goes 4.00 → 3.60 PLN, so in zloty World is
// 400 → 396 (-1%). WIG gains 20% in zloty. NEW only has prices from November.
const data = [
  { date: '2026-10-31', IWDA: 100, WIG: 50, USDPLN: 4 },
  { date: '2026-11-30', IWDA: 100, WIG: 50, USDPLN: 4, NEW: 10 },
  { date: '2026-12-31', IWDA: 110, WIG: 60, USDPLN: 3.6, NEW: 10.5 },
];
const asset = (ticker, name, currency, order, assetClass = 'Equities', subcategory = 'Countries') =>
  ({ ticker, name, currency, assetClass, snapshots: [{ category: 'Assets', subcategory, order }] });
const lookup = [
  asset('IWDA', 'MSCI World', 'USD', 3),
  asset('WIG', 'WIG', 'PLN', 1),
  asset('NEW', 'New fund', 'USD', 2),
  asset('USDPLN', 'USD/PLN', 'PLN', 1, 'Currencies', 'FX'),
];
const build = currency => versusWorld(buildReturnMatrix(data, lookup, currency, 'Assets'), data, lookup, currency);
const row = (m, ticker) => m.sections[0].rows.find(r => r.ticker === ticker);

test('Native compares each asset with World in the asset\'s own currency', () => {
  const m = build('Native');
  close(row(m, 'WIG').returns['1M'], 20 - -1);   // both in PLN, not 20 - 10
  close(row(m, 'NEW').returns['1M'], 5 - 10);    // both in USD
  assert.equal(row(m, 'WIG').vsWorld['1M'].currency, 'PLN');
});

test('a chosen currency applies to both sides', () => {
  const m = build('USD');
  close(row(m, 'WIG').returns['1M'], ((60 / 3.6) / (50 / 4) - 1) * 100 - 10);
});

test('Max measures World over the asset\'s own history', () => {
  const later = data.map((r, i) => (i === 0 ? { ...r, IWDA: 50 } : r)); // World doubled before NEW existed
  const m = versusWorld(buildReturnMatrix(later, lookup, 'Native', 'Assets'), later, lookup, 'Native');
  close(row(m, 'NEW').returns.Max, 5 - 10);
});

test('too little history stays empty instead of becoming a made-up gap', () => {
  assert.equal(row(build('Native'), 'NEW').returns['3M'], null);
});

test('World opens the section with its own returns, FX is left out, and the tiles skip World', () => {
  const m = build('Native');
  assert.deepEqual(m.sections.map(s => s.name), ['Countries']);
  assert.deepEqual(m.sections[0].rows.map(r => r.ticker), ['IWDA', 'WIG', 'NEW']);
  close(row(m, 'IWDA').returns['1M'], 10);
  const s = summariseMatrix(m, '1M');
  assert.equal(s.total, 2);
  assert.equal(s.positive, 1);
  assert.equal(s.leader.name, 'WIG');
});

test('no MSCI World in the Lookup tab: no table, so the page can say why', () => {
  const without = lookup.filter(a => a.ticker !== 'IWDA');
  assert.equal(versusWorld(buildReturnMatrix(data, without, 'Native', 'Assets'), data, without, 'Native'), null);
});

test('EDO: the trend line follows the bond its gap is measured on, not the sheet\'s long chain', () => {
  // The sheet's one EDO column rises 50% a month; a bond bought at any window's start earns 1%.
  // World gains 10% in dollars in December, and EDO is set in dollars here to keep the sums plain.
  const rows = data.map((r, i) => ({ ...r, EDO: 100 * 1.5 ** i }));
  const withEdo = [...lookup, asset('EDO', 'EDO', 'USD', 4)];
  const reanchor = (ticker, start, rs) => {
    if (ticker !== 'EDO') return null;
    const from = rs.findIndex(r => r.date === start);
    return rs.map((_, i) => (i < from ? null : 100 * 1.01 ** (i - from)));
  };
  const base = buildReturnMatrix(rows, withEdo, 'Native', 'Assets', reanchor);
  for (const period of ['1M', 'Max', '5Y']) { // 5Y is longer than the data, so it uses all of it
    const edo = row(versusWorld(base, rows, withEdo, 'Native', period, reanchor), 'EDO');
    const c = edo.vsWorld[period] ?? edo.vsWorld.Max;
    assert.ok(c.asset < c.world);
    close(edo.spark.at(-1) / edo.spark[0], (1 + c.asset / 100) / (1 + c.world / 100));
  }
});

test('the trend line rises when the asset beats World', () => {
  const { spark } = row(build('Native'), 'WIG');
  close(spark.at(-1) / spark.at(-2), 1.2 / 0.99);
});
