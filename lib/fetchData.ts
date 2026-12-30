/*
  DATA FETCHING UTILITY

  This file handles fetching CSV data from your published Google Sheet.

  HOW IT WORKS:
  1. Google Sheets can "publish" a spreadsheet as a CSV file (a simple text format)
  2. We fetch that CSV file from the published URL
  3. We parse (convert) the CSV text into JavaScript objects we can work with

  Think of it like downloading an Excel file and reading its contents,
  but all happening automatically in the browser!
*/

import { parseEdoSheet, withEdoColumn, withEdoSeriesColumns, EDO_TICKER, type EdoData } from './edo.ts';
import { DAILY_BUCKETS, type DailyAllocInput } from './allocation.ts';

// The base URL for your published Google Sheet
const SHEET_BASE_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQ1Q5jNM3Qq52UZwmQyRQrG_YER6-RNnagk2GG9Os65kFPtkNTpNtZywaoMEV8w_xDDuu0eRdEoPWgn/pub';

// URLs for each tab (sheet) in the spreadsheet
// gid=0 is the first tab (price data), gid=166035960 is the lookup table
// gid=2044431115 is the Years tab (annual portfolio summary data)
//
// IMPORTANT — these prices are ADJUSTED CLOSE, so they are TOTAL-RETURN series:
// dividends are already inside them. Eight columns say so in their ticker (the `TR`
// suffix: ES3TR, CFATR, CLRTR, MBHTR, KMLMTR, BW20TR, BM40TR, BS80TR); the rest are
// accumulating UCITS share classes (IWDA, CSPX, VWRA, EIMI, DTLA...) that reinvest
// distributions inside the fund. Either way the price already contains the income.
//
// So every return computed from this sheet — CAGR, volatility, Sharpe, correlation,
// beta, drawdown — is a TOTAL return, not a price return. Do NOT "correct" any of
// them by adding the ledger's dividends on top; that would count the income twice.
// The ledger's dividend rows are the CASH that reached your account, which is a
// separate fact and is what the Positions and Cash tabs use.
//
// Adjusted close back-adjusts HISTORY (recent prices are the real ones), so a
// historical price here can sit below what you actually paid on the day for a
// high-yielding holding. That is expected, not a data error.
const DATA_SHEET_URL = `${SHEET_BASE_URL}?gid=0&output=csv`;
const LOOKUP_SHEET_URL = `${SHEET_BASE_URL}?gid=166035960&output=csv`;
const YEARS_SHEET_URL = `${SHEET_BASE_URL}?gid=2044431115&output=csv`;
// NOTE: the old "Open" (gid=1760382748) and "Exit" (gid=2134130819) tabs were deleted
// in Aug 2026. Open positions and closed round trips are now DERIVED from the full
// ledger below by lib/positions.ts. Do not re-add fetches for them: a deleted tab
// answers 400 on every request, which cost ~800ms each and used up two of the six
// connections the browser will open to a single host.
// gid=882618775 is the Daily tab (daily portfolio NAV + inflation indices per currency)
const DAILY_SHEET_URL = `${SHEET_BASE_URL}?gid=882618775&output=csv`;
// gid=378728363 is the Transactions tab — the COMPLETE ledger: every buy, sell, dividend,
// interest payment, cash inflow and transfer since 2014. This is what the Positions tab is
// built from now; open positions and closed round trips are DERIVED from it rather than
// read from the hand-maintained Open/Exit tabs.
const LEDGER_SHEET_URL = `${SHEET_BASE_URL}?gid=378728363&output=csv`;
// gid=145431423 is the Portfolios tab — ready-made portfolios (name + assets + weights)
// offered in the Backtest tab's "Preset" dropdown
const PORTFOLIOS_SHEET_URL = `${SHEET_BASE_URL}?gid=145431423&output=csv`;
// gid=1035374877 is the EDO tab — Polish 10-year inflation-linked savings bonds: every series'
// terms plus a month-end value grid. Read by lib/edo.ts, which turns it into the "EDO" asset.
const EDO_SHEET_URL = `${SHEET_BASE_URL}?gid=1035374877&output=csv`;

// Type definitions - these describe the shape of our data
// (TypeScript uses these to catch errors and provide autocomplete)

// ---- Shared CSV parsing helpers ----
// These are used by all three sheet parsers (Years, Closed, Transactions)
// to read values from CSV rows by column name.
type ColIndex = { [key: string]: number };

/** Build a column-name → index map from CSV headers */
function buildColIndex(headers: string[]): ColIndex {
  const idx: ColIndex = {};
  headers.forEach((h, i) => { idx[h] = i; });
  return idx;
}

/** Read a numeric value from a CSV row by column name (handles commas, %, negatives) */
function csvReadNum(colIndex: ColIndex, values: string[], colName: string): number {
  const idx = colIndex[colName];
  if (idx === undefined || idx >= values.length) return 0;
  const raw = values[idx].trim();
  if (!raw) return 0;
  const clean = raw.replace(/,/g, '').replace(/%/g, '');
  const num = parseFloat(clean);
  return isNaN(num) ? 0 : num;
}

/** Read a string value from a CSV row by column name */
function csvReadStr(colIndex: ColIndex, values: string[], colName: string): string {
  const idx = colIndex[colName];
  if (idx === undefined || idx >= values.length) return '';
  return values[idx].trim();
}

export interface AssetRow {
  date: string;                    // e.g., "2020-01-31"
  [assetName: string]: number | string;  // e.g., { "SPY": 320.45, "BND": 85.23 }
}

// Lookup table entry - maps ticker symbol to friendly name plus currency info
export interface AssetLookup {
  ticker: string;           // e.g., "SPY"
  name: string;             // e.g., "S&P 500 ETF"
  currency: string;         // e.g., "USD", "SGD", "PLN"
  fx: string;               // e.g., "USDPLN", "SGDPLN", "" for PLN assets
  assetClass: string;       // e.g., "Equities", "Fixed Income", "Alternatives"
  assetSubcategory: string; // e.g., "US Stocks", "Emerging Markets", "Gold" — finer grouping within asset class
  // Markets tab instructions (columns 7-9). One entry per Markets section the row appears in;
  // an empty list (blank or "-" in the sheet) means "leave this row out of the Markets tab".
  snapshots?: SnapshotPlacement[];
  // Markets "Country" view (column 10, SnapshotCountry): the country this row belongs to, written
  // as its currency code ("PLN", "USD"...). '' = not part of any country page.
  snapshotCountry?: string;
  // Column 11, SnapshotCountryOrder: row order on that country page (smaller first). null = not given.
  snapshotCountryOrder?: number | null;
  // "PortfolioClass" column (found by header, wherever it sits): the class this asset is shown
  // under in YOUR portfolio views — the Markets Holdings page, and the Positions tab while its
  // "Group M&C" toggle is on — e.g. "Metals & Crypto" for gold, silver and crypto, which the
  // standard Asset Class files elsewhere. '' (blank or "-") = use Asset Class.
  portfolioClass?: string;
  // "Exposure" column (found by header, optional): what the asset gives you exposure to, in the
  // user's own words ("World", "Poland", "EM", "Gold"...). ETFs swapped for one another share a
  // label, so the Positions tab's Value by Month-end chart can follow e.g. "World equities" across
  // the swaps. '' (blank or "-") = not given.
  exposure?: string;
}

// Where one Lookup row appears in the Markets tab. A row can appear in several sections: the
// sheet cells hold comma-separated lists that pair up BY POSITION, so
//   SnapshotCategory "Assets, Factor" · SnapshotSubCategory "Equities, World" · Order "4, 1"
// means: in Assets, under Equities, 4th row — AND in Factor, under World, 1st row.
export interface SnapshotPlacement {
  category: string;      // which Markets section, e.g. "Assets", "Factor"
  subcategory: string;   // group inside that section, e.g. "Equities"; '' if not given
  order: number | null;  // row order inside its group (1 = first); null if not given
}

// Annual portfolio summary data from the "Years" sheet
// Contains contributions, profits, cumulative values, FX rates, and returns per year
// Column names from the actual spreadsheet:
//   Date, Month, Year, Start Amount, Contributions, Profit, End Amount,
//   Contr Cumulative, Profit Cumulative,
//   USD End Period, USD AVG, USD Start Period,
//   SGD End Period, SGD AVG, SGD Start Period,
//   CHF End Period, CHF AVG, EUR End Period, EUR AVG, EUR Start Period,
//   Return PLN, Return USD, Return SGD
export interface YearsRow {
  date: string;              // Year label (e.g., "2019")
  contributions: number;     // Amount contributed that year (PLN)
  profit: number;            // Profit/loss that year (PLN) — can be negative
  contrCumulative: number;   // Total contributions to date (PLN)
  profitCumulative: number;  // Total profit to date (PLN) — can be negative
  endAmount: number;         // End-of-year portfolio value (PLN)
  startAmount: number;       // Start-of-year portfolio value (PLN)
  startUsdPln: number;       // Start-of-period USD/PLN rate
  startSgdPln: number;       // Start-of-period SGD/PLN rate
  startEurPln: number;       // Start-of-period EUR/PLN rate
  startChfPln: number;       // Start-of-period CHF/PLN rate
  avgUsdPln: number;         // Average USD/PLN exchange rate for the year
  endUsdPln: number;         // End-of-period USD/PLN rate
  avgEurPln: number;         // Average EUR/PLN exchange rate
  endEurPln: number;         // End-of-period EUR/PLN rate
  avgChfPln: number;         // Average CHF/PLN exchange rate
  endChfPln: number;         // End-of-period CHF/PLN rate
  avgSgdPln: number;         // Average SGD/PLN exchange rate
  endSgdPln: number;         // End-of-period SGD/PLN rate
  returnPln: number;         // Annual return in PLN (%) — can be negative
  returnUsd: number;         // Annual return in USD (%) — can be negative
  returnSgd: number;         // Annual return in SGD (%) — can be negative
}

// Closed position (buy/sell transaction) from the "Closed" sheet
// Each row represents one buy-sell cycle for a particular asset
// The same ticker can appear multiple times (multiple buy/sell transactions)
// Column names from the actual spreadsheet:
//   Inv Date, Div date, Holding Period (D), Holding Period (Y), Ticker, Asset,
//   Total #shares bought, Total #shares sold, # Shares Sold, Buy Price, Buy Comm.,
//   Initial Cost, Sell price, Sell Comm., Value after fee, Cum. Dividend, Total tax,
//   Proceeds from Sale, Final Net Value incl Div
export interface ClosedPositionRow {
  invDate: string;              // Investment (buy) date
  divDate: string;              // Divestment (sale) date
  holdingPeriodDays: number;    // How many days the position was held
  holdingPeriodYears: number;   // How many years the position was held (decimal)
  ticker: string;               // Ticker symbol (e.g., "GLD")
  asset: string;                // Asset name (e.g., "Gold ETF")
  totalSharesBought: number;    // Total shares bought across all transactions for this asset
  totalSharesSold: number;      // Total shares sold across all transactions for this asset
  sharesSold: number;           // Shares sold in THIS specific transaction
  buyPrice: number;             // Price per share at purchase
  buyCommission: number;        // Commission paid on the buy
  initialCost: number;          // Total cost of the purchase (price × shares + commission)
  sellPrice: number;            // Price per share at sale
  sellCommission: number;       // Commission paid on the sell
  valueAfterFee: number;        // Sale proceeds minus sell commission
  cumDividend: number;          // Cumulative dividends received during holding
  totalTax: number;             // Total tax paid on the transaction
  proceedsFromSale: number;     // Net proceeds from sale after tax
  finalNetValue: number;        // Final net value including dividends
  // When the rows come from the ledger, the individual dividend payments behind
  // `cumDividend`, with their real dates. The old Exit tab could not supply these —
  // it only stored a lifetime total — which is why year-by-year views had to smear
  // that total evenly across the holding period. Left undefined by the legacy parser
  // so those views can fall back to smearing.
  incomeEvents?: { date: string; amount: number }[];
  // Units this round trip lost to fees paid IN UNITS while it was held (see UnitFee).
  // `sharesSold` is what was left to sell AFTER those fees, so the units originally
  // bought are sharesSold + the sum of these. Absent or empty for almost every row.
  unitFees?: UnitFee[];
  // Computed fields (calculated during parsing):
  totalReturn: number;          // finalNetValue - initialCost (profit/loss in currency)
  totalReturnPct: number;       // (totalReturn / initialCost) × 100
  cagr: number;                 // Compound annual growth rate (%); held under a year = plain total return %
}

// Flow type constants — the three kinds of transactions in the "Data" sheet
export const FLOW_PURCHASE = 'Purchase of Asset';
export const FLOW_SALE = 'Proceeds from Sale';
export const FLOW_DIVIDEND = 'Dividend';
export type FlowType = typeof FLOW_PURCHASE | typeof FLOW_SALE | typeof FLOW_DIVIDEND;

// Raw transaction row from the "Data" sheet (gid=1857187976)
// Contains every purchase, dividend, and sale for all assets
// The same ticker can appear many times — one row per event
export interface TransactionRow {
  date: string;       // Transaction date (normalized to YYYY-MM-DD)
  fx: string;         // Currency code (e.g., "SGD", "USD")
  qty: number;        // Number of shares (fractional values supported)
  commAbs: number;    // Commission in absolute currency (from "Comm/adj" column)
  commBps: number;    // Commission in basis points (from "Comm (bps)" column)
  amount: number;     // Total cost (purchases), dividend received (dividends), or sale proceeds (sales)
  asset: string;      // Asset name (e.g., "Nikko AM-STC Asia REIT")
  flow: FlowType;     // "Purchase of Asset", "Dividend", or "Proceeds from Sale"
  ticker: string;     // Ticker symbol (e.g., "CFATR")
  account: string;    // Brokerage/bank account where the asset was held (e.g., "Saxo", "mBank")
  // Which CASH account paid for this purchase — the ledger's "Flow from account:".
  // `account` above is where the shares ended up ("IB ETF"), which is a different
  // thing from where the money came from ("Interactive Brokers"). The By Account
  // breakdown groups on this so a broker's holdings and its cash land on one bar.
  // Optional because the legacy parser had no such column.
  fundedFrom?: string;
  // Units this purchase has since lost to fees paid IN UNITS (see UnitFee). On these
  // rows `qty` is what was BOUGHT (so amount / qty is the real price paid), and the
  // units still held are qty minus the sum of these. Absent for almost every row.
  unitFees?: UnitFee[];
}

/**
 * A fee paid by giving up units instead of cash.
 *
 * Some platforms (Endowus, from 2026) charge their fee by quietly selling a sliver of
 * the fund you hold. No cash moves, but you own fewer units afterwards. The ledger
 * records it as a "Fees" row that names the fund (not "Cash") and carries the number of
 * units taken. The money you put in is unchanged, so the cost of the holding stays the
 * same and the fee shows up as a smaller value, the way a fund's own expense ratio does.
 */
export interface UnitFee {
  date: string;    // when the units were taken
  qty: number;     // how many units left
  amount: number;  // what they were worth then, in the holding's currency (the fee itself)
}

/** Sum of the units given up to fees, optionally only those taken on or before `upTo`. */
export const unitFeeQty = (fees: UnitFee[] | undefined, upTo?: string): number => {
  let s = 0;
  if (fees) for (const f of fees) if (upTo === undefined || f.date <= upTo) s += f.qty;
  return s;
};

/**
 * Units a purchase row still holds: what was bought less anything given up to fees paid
 * in units. Pass `upTo` (YYYY-MM-DD) for the count held on that day instead of today.
 */
export const heldQty = (t: TransactionRow, upTo?: string): number => t.qty - unitFeeQty(t.unitFees, upTo);

// Daily NAV row from the "Daily" sheet (gid=882618775)
// Contains one entry per calendar day with portfolio NAV per share in three currencies
// and a cumulative inflation index (base 100 at 2019-12-16) for each currency.
export interface DailyNavRow {
  date: string;     // e.g., "2019-12-16"
  navPln: number;   // "NW Price"  — NAV per share in PLN  (starts at ~100)
  navUsd: number;   // "Price USD" — NAV per share in USD
  navSgd: number;   // "Price SGD" — NAV per share in SGD
  inflPln: number;  // "InflPLN"   — cumulative inflation index, base 100
  inflUsd: number;  // "InflUSD"   — cumulative inflation index, base 100
  inflSgd: number;  // "InflSGD"   — cumulative inflation index, base 100
  ddPln: number;    // "NW DD"     — daily drawdown in PLN (0 to -100)
  ddUsd: number;    // "DD USD"    — daily drawdown in USD (0 to -100)
  ddSgd: number;    // "DD SGD"    — daily drawdown in SGD (0 to -100)
  // "Net Worth PLN" — the whole portfolio's value that day. Optional: a copy saved on a phone
  // before this field existed has none. Used to check the Years sheet's year-end figures.
  nwPln?: number;
  // CHF has no price/drawdown columns of its own in the sheet, so both are derived here
  // from the PLN NAV and the sheet's daily CHFPLN rate. 0 = no CHFPLN rate for that day.
  navChf: number;   // NW Price ÷ CHFPLN — NAV per share in CHF
  ddChf: number;    // drawdown from the all-time CHF peak, in % (only meaningful when navChf > 0)
  // How much sits in each bucket that day (PLN Cash, USD EQ, Gold...), each in its own currency,
  // plus the zloty exchange rates — what the Asset Allocation chart is built from (lib/allocation.ts).
  alloc?: DailyAllocInput;
}

// ---------------------------------------------------------------------------
// THE LEDGER (Transactions tab)
// ---------------------------------------------------------------------------
// One row per event. Unlike the old Open/Exit tabs, nothing here is pre-computed:
// whether a position is open, closed or half-sold has to be worked out by walking
// the rows in date order. See lib/positions.ts for that.
export interface LedgerRow {
  date: string;        // normalized to YYYY-MM-DD (the sheet writes YYYY/MM/DD)
  currency: string;    // "SGD", "USD", "PLN"
  qty: number;         // share/unit count (0 when the sheet leaves it blank)
  price: number;       // per-unit price
  amount: number;      // cash value of the event, in `currency`.
                       // NOTE: commission is ALREADY inside this figure — a purchase's
                       // Amount is qty x price PLUS commission, a sale's is qty x price
                       // MINUS it. Never add or subtract `commission` from this again.
  commission: number;  // "Comm /adj" — absolute commission paid, in `currency`
  commissionBps: number; // "Comm (bps)" — the sheet's own bps figure
  costBasis: number;   // the sheet's own cost basis for a sale (0 when absent)
  asset: string;       // full asset name — the reliable grouping key
  ticker: string;      // may be blank; "UST T-Bill" is reused by two different bills
  flow: string;        // see LEDGER_FLOW_* below
  account: string;     // "Flow to account:"  — where the money ARRIVED
  // "Flow from account:" — where the money LEFT. Together with `account` this makes
  // the sheet double-entry: every row moves `amount` out of `from` and into `account`.
  // Only lib/cash.ts uses it (to rebuild per-account cash balances); the position
  // replay in lib/positions.ts cares only about the destination.
  from: string;
  remarks: string;
}

// Flow types seen in the ledger. Only the first four touch a position; the rest are
// cash bookkeeping (moving money between accounts, contributions, fees).
export const LEDGER_PURCHASE = 'Purchase of Asset';
export const LEDGER_SALE     = 'Proceeds from Sale';
export const LEDGER_DIVIDEND = 'Dividend';
export const LEDGER_INTEREST = 'Interest';   // coupon on savings bonds — income, like a dividend
export const LEDGER_INFLOW   = 'Inflow';     // usually cash, but ALSO how some holdings were acquired
// Usually a cash fee (Asset = "Cash"). When the Asset is a holding instead, it is a fee
// paid in units of that holding: see UnitFee.
export const LEDGER_FEES     = 'Fees';

export interface ParsedData {
  data: AssetRow[];           // Array of rows, each with date and asset prices
  assets: string[];           // List of asset names found in the CSV
  lookup: AssetLookup[];      // Lookup table with ticker-to-name mappings
  yearsData: YearsRow[];      // Annual portfolio summary (from Years sheet)
  dailyData: DailyNavRow[];   // Daily NAV + inflation data (from Daily sheet)
  ledgerData: LedgerRow[];    // Full transaction ledger (from Transactions sheet)
  presetPortfolios: PresetPortfolio[];  // Ready-made portfolios (from Portfolios sheet)
  edo: EdoData | null;        // EDO bond series + value grid (from EDO sheet); null if it failed to load
  // Lookup columns whose header wasn't found and that were read by position instead (shown as a
  // banner). Optional: a copy saved before this field existed simply has none.
  lookupWarnings?: string[];
}

// One ready-made portfolio from the "Portfolios" sheet (gid=145431423),
// e.g. "Global 60/40" = VWRA 60 + VDTA 40
export interface PresetPortfolio {
  name: string;                                  // "PortolioName" column
  assets: { asset: string; weight: number }[];   // AssetName1/AssetWeight1, AssetName2/AssetWeight2, ...
}

/**
 * The CSV reader for this app: turns raw text straight into rows of fields.
 *
 * Several sheets have column headers containing line breaks ("Price\nValue",
 * "Inv\nDate"), so a header can span three physical lines. Splitting the file on "\n"
 * first would shred those. This walks the text character by character instead,
 * tracking whether it is inside quotes, so a newline only ends a row when it is
 * genuinely outside a quoted field.
 *
 * Blank rows are dropped, matching what the sheets actually contain. A row of bare
 * delimiters (",,,,") is NOT blank — it survives, because the trailing summary blocks
 * some sheets carry look like that and the callers filter them out themselves.
 *
 * @param csvText   the entire file
 * @param delimiter usually a comma; Google occasionally exports tab-separated
 */
function parseCSVRows(csvText: string, delimiter: string = ','): string[][] {
  const text = csvText.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [], cur = '', inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      // A doubled quote inside a quoted field is a literal quote character
      if (inQuotes && text[i + 1] === '"') { cur += '"'; i++; } else inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      row.push(cur); cur = '';
    } else if (ch === '\n' && !inQuotes) {
      row.push(cur); rows.push(row); row = []; cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur);
  rows.push(row);
  return rows.filter(r => r.length > 1 || r[0].trim() !== '');
}

/**
 * Parses the Transactions tab into LedgerRow objects.
 *
 * Only rows with a real YYYY/MM/DD date are kept — the sheet ends with a few
 * summary/total rows that would otherwise parse as garbage.
 *
 * Numbers arrive formatted for humans ("20,359.00"), so commas and spaces are
 * stripped before parsing.
 */
export function parseLedger(csvText: string): LedgerRow[] {
  const rows = parseCSVRows(csvText);
  if (rows.length < 2) {
    console.warn('Transactions sheet is empty or has no data rows');
    return [];
  }

  // Collapse whitespace in headers so "Price\nValue" matches as "Price\ Value"
  const headers = rows[0].map(h => (h || '').replace(/\s+/g, ' ').trim());
  const col = (name: string) => headers.findIndex(h => h.toLowerCase().startsWith(name.toLowerCase()));
  const iDate = col('Date'), iCurr = col('Curr'), iQty = col('Qty'), iPrice = col('Price'),
        iAmount = col('Amount'), iCost = col('Cost Basis'), iAsset = col('Asset'),
        iComm = col('Comm /'), iCommBps = col('Comm ('),
        iFlow = col('Flow'), iTicker = col('Ticker'), iTo = col('Flow to account'),
        iFrom = col('Flow from account'),
        iRemarks = col('Remarks');

  const num = (v: string | undefined): number => {
    const x = parseFloat((v || '').replace(/[",\s]/g, ''));
    return isFinite(x) ? x : 0;
  };
  const cell = (r: string[], i: number) => (i >= 0 ? (r[i] || '').trim() : '');

  const out: LedgerRow[] = [];
  for (const r of rows.slice(1)) {
    const rawDate = cell(r, iDate);
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(rawDate)) continue;  // skips the trailing summary block
    out.push({
      date: rawDate.replace(/\//g, '-'),
      currency: cell(r, iCurr),
      qty: num(r[iQty]),
      price: num(r[iPrice]),
      amount: num(r[iAmount]),
      commission: num(r[iComm]),
      // The sheet quotes commission in bps of the gross trade (qty x price). Where it
      // left the column blank but a commission exists, work it out the same way so the
      // two agree — 17.04 on a 4,545 trade is 37.49 bps either way.
      commissionBps: num(r[iCommBps]) || (num(r[iComm]) && num(r[iQty]) * num(r[iPrice])
        ? (num(r[iComm]) / (num(r[iQty]) * num(r[iPrice]))) * 10000 : 0),
      costBasis: num(r[iCost]),
      asset: cell(r, iAsset),
      ticker: cell(r, iTicker),
      flow: cell(r, iFlow),
      account: cell(r, iTo),
      from: cell(r, iFrom),
      remarks: cell(r, iRemarks),
    });
  }
  return out;
}

// How long we are willing to wait for ONE attempt at one tab, and how many
// attempts we make before giving up. See fetchSheet() below for why this exists.
const SHEET_TIMEOUT_MS = 15000;
const SHEET_ATTEMPTS = 3;

/**
 * Fetches one sheet tab, but refuses to wait forever.
 *
 * WHY THIS EXISTS — the bug it fixes:
 * Google's "publish to web" CSV endpoint does not always answer. Perhaps one
 * request in seven simply goes quiet: it does not return an error, it does not
 * return a 404, it just never replies. A plain `fetch()` has NO time limit, so
 * it waits for that reply essentially forever. Because we ask for five tabs at
 * once, the odds of at least one going quiet are better than even — and if the
 * silent one is a tab we cannot do without, the whole app sits on
 * "Fetching data from Google Sheets..." until the page is manually reloaded.
 * That is what "the app stopped working" looked like.
 *
 * The cure is a kitchen timer. We start the request AND a 15-second timer. If
 * the timer wins, we cancel the request and simply ask again — a retry almost
 * always comes back in about a second, because the stall is a hiccup on
 * Google's side rather than anything being wrong with the sheet.
 *
 * `AbortController` is the browser's standard "cancel this request" handle:
 * we hand its `signal` to fetch, and calling `.abort()` makes that fetch throw
 * instead of hanging.
 *
 * @param url        the published-CSV URL for one tab
 * @param label      human-readable tab name, used only in log messages
 * @returns the successful Response
 * @throws Error if every attempt times out or fails
 */
/**
 * Thrown when a sheet tab could not be fetched after every attempt. `noAnswer` is true when not one
 * attempt got any reply (network failure or timeout every time), i.e. most likely no internet
 * connection; false when Google did answer, just with a server error. The app shows the first as a
 * calm "Offline" line and the second as an error (PortfolioBacktester.tsx, loadDataFromSheet).
 */
export class SheetUnreachableError extends Error {
  // Written out in full (not as `readonly noAnswer` in the constructor's parameters) because Node's
  // quick TypeScript mode, which runs the lib/ tests, does not support that shorthand.
  readonly noAnswer: boolean;
  constructor(message: string, noAnswer: boolean) {
    super(message);
    this.noAnswer = noAnswer;
    this.name = 'SheetUnreachableError';
  }
}

async function fetchSheet(url: string, label: string): Promise<Response> {
  let lastProblem = 'unknown error';
  let gotReply = false; // did any attempt get an answer (even an error page) from Google?

  for (let attempt = 1; attempt <= SHEET_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SHEET_TIMEOUT_MS);

    try {
      const response = await fetch(url, { cache: 'no-cache', signal: controller.signal });

      // A reply arrived in time — success, or a server-side problem worth retrying.
      if (response.ok) return response;

      gotReply = true;
      lastProblem = `HTTP ${response.status} ${response.statusText}`;

      // 4xx means the request itself is wrong (deleted tab, unpublished sheet).
      // Retrying cannot fix that, so hand the response back and let the caller
      // report it. 429 (rate limited) and 5xx ARE worth another try.
      if (response.status < 500 && response.status !== 429) return response;
    } catch (err) {
      // Either our timer fired (AbortError) or the network genuinely failed.
      lastProblem = controller.signal.aborted
        ? `no reply within ${SHEET_TIMEOUT_MS / 1000}s`
        : String(err);
    } finally {
      // Always stop the timer, or a successful fetch would still be "cancelled"
      // 15 seconds later and leave a stray timer running.
      clearTimeout(timer);
    }

    if (attempt < SHEET_ATTEMPTS) {
      console.warn(`${label} sheet: ${lastProblem} — retrying (${attempt + 1}/${SHEET_ATTEMPTS})...`);
      // Wait a moment before retrying, a little longer each time, so we do not
      // hammer an endpoint that may be throttling us.
      await new Promise(r => setTimeout(r, 800 * attempt));
    }
  }

  throw new SheetUnreachableError(`${label} sheet unreachable after ${SHEET_ATTEMPTS} attempts (${lastProblem})`, !gotReply);
}

/**
 * Reads a tab's text, retrying while Google answers with its placeholder "Loading..." instead of
 * the data. It does that a lot right after the spreadsheet is edited (measured Oct 2026: the price
 * tab answered "Loading..." 6 times in a row, the EDO tab ~30% of the time, in bursts of up to
 * four over ~3 seconds). The placeholder comes back instantly, so quick retries just land inside
 * the same burst: wait 1.5s, 3s, 4.5s... (~22s at worst over 6 attempts), each time with a URL of
 * its own so no cache can hand back the placeholder again.
 *
 * ONLY the placeholder is retried here. No answer at all means fetchSheet has already made its
 * own 3 timed attempts, and a 4xx means the tab is gone or unpublished — asking again cannot help
 * either, and stacking retries on fetchSheet's could hold up the whole load for minutes.
 *
 * Returns the text of the last answer: the real data, or whatever came back ('' for no answer,
 * the placeholder if every attempt was one), for the caller to report or ignore exactly as before.
 */
async function sheetTextWithRetry(first: Response | null, url: string, label: string, attempts = 6): Promise<string> {
  let res = first;
  for (let attempt = 1; ; attempt++) {
    if (!res || !res.ok) return '';
    // The connection can also drop halfway through the text: that is "no answer" too
    const text = await res.text().catch(err => {
      throw new SheetUnreachableError(`${label} sheet: the connection dropped while reading it (${err})`, true);
    });
    if (text.trim() !== 'Loading...' || attempt === attempts) return text;
    console.log(`${label} sheet not ready ("Loading..."), retrying (${attempt + 1}/${attempts})...`);
    await new Promise(r => setTimeout(r, 1500 * attempt));
    res = await fetchSheet(`${url}&retry=${Date.now()}`, label).catch(() => null);
  }
}

/**
 * Fetches and parses CSV data from both Google Sheet tabs.
 * - Tab 1: Raw price data
 * - Tab 2: Lookup table (ticker -> asset name)
 *
 * @returns Promise containing the parsed data, list of assets, and lookup table
 * @throws Error if fetch fails or data is invalid
 */
export async function fetchSheetData(): Promise<ParsedData> {
  // The small Portfolios tab starts loading now, alongside the rest; it is awaited near the end
  const presetsRequest = fetchSheet(PORTFOLIOS_SHEET_URL, 'Portfolios').catch(() => null);
  // The EDO tab too (~1-4s, so it is done long before the Daily tab). Optional: if it fails,
  // the app loads normally, just without the EDO asset and page. Its "Loading..." retries start
  // right away as well, so their waiting overlaps the slow Daily tab instead of following it.
  const edoTextRequest = fetchSheet(EDO_SHEET_URL, 'EDO').catch(() => null)
    .then(res => sheetTextWithRetry(res, EDO_SHEET_URL, 'EDO')).catch(() => '');
  // Fetch all seven sheets in parallel for speed
  const [dataResponse, lookupResponse, yearsResponse, dailyResponse, ledgerResponse] = await Promise.all([
    fetchSheet(DATA_SHEET_URL, 'Price data'),
    fetchSheet(LOOKUP_SHEET_URL, 'Lookup table'),
    fetchSheet(YEARS_SHEET_URL, 'Years').catch(() => null), // Years sheet is optional — don't break the app if it fails
    fetchSheet(DAILY_SHEET_URL, 'Daily').catch(() => null),  // Daily NAV sheet is optional too
    fetchSheet(LEDGER_SHEET_URL, 'Transactions').catch(() => null), // Full ledger — powers the Positions tab
  ]);

  // Check if core fetches were successful
  if (!dataResponse.ok) {
    throw new Error(`Failed to fetch price data: ${dataResponse.status} ${dataResponse.statusText}`);
  }
  if (!lookupResponse.ok) {
    throw new Error(`Failed to fetch lookup table: ${lookupResponse.status} ${lookupResponse.statusText}`);
  }

  // Get CSV text from responses
  // (Retrying while Google answers "Loading..." — see sheetTextWithRetry. These two tabs are the
  // core of the app: one placeholder here used to fail the whole load with "Not enough data in CSV".)
  const [dataCsvText, lookupCsvText] = await Promise.all([
    sheetTextWithRetry(dataResponse, DATA_SHEET_URL, 'Price data'),
    sheetTextWithRetry(lookupResponse, LOOKUP_SHEET_URL, 'Lookup table'),
  ]);

  // Parse core CSVs
  const { data, assets } = parseSheetData(dataCsvText);
  const { lookup, warnings: lookupWarnings } = parseLookupTable(lookupCsvText);

  // Parse Years sheet if it loaded successfully (wrapped in try/catch so it can't break the app)
  let yearsData: YearsRow[] = [];
  try {
    if (yearsResponse && yearsResponse.ok) {
      const yearsCsvText = await yearsResponse.text();
      yearsData = parseYearsData(yearsCsvText);
      console.log(`Years sheet: parsed ${yearsData.length} rows`);
    }
  } catch (err) {
    console.warn('Failed to parse Years sheet (non-fatal):', err);
  }

  // Parse Daily NAV sheet if it loaded successfully
  let dailyData: DailyNavRow[] = [];
  try {
    if (!dailyResponse) {
      console.warn('Daily sheet fetch threw (returned null) — retrying once...');
      // Retry once since it might have been throttled during the parallel fetch
      const retryDaily = await fetchSheet(DAILY_SHEET_URL, 'Daily').catch(() => null);
      if (retryDaily && retryDaily.ok) {
        const dailyCsvText = await retryDaily.text();
        dailyData = parseDailyData(dailyCsvText);
        console.log(`Daily sheet (retry): parsed ${dailyData.length} rows`);
      } else {
        console.warn('Daily sheet retry also failed:', retryDaily?.status);
      }
    } else if (!dailyResponse.ok) {
      console.warn('Daily sheet non-OK status:', dailyResponse.status);
    } else {
      const dailyCsvText = await dailyResponse.text();
      dailyData = parseDailyData(dailyCsvText);
      console.log(`Daily sheet: parsed ${dailyData.length} rows`);
    }
  } catch (err) {
    console.warn('Failed to parse Daily sheet (non-fatal):', err);
  }

  // Parse the full ledger (Transactions tab). Same optional + retry pattern as the
  // others: Google sometimes answers "Loading..." when several tabs are pulled at once.
  let ledgerData: LedgerRow[] = [];
  try {
    let ledgerCsv = '';
    if (ledgerResponse && ledgerResponse.ok) ledgerCsv = await ledgerResponse.text();
    let retries = 0;
    while ((!ledgerCsv || ledgerCsv.trim() === 'Loading...' || ledgerCsv.trim().length < 50) && retries < 3) {
      retries++;
      console.log(`Transactions (ledger) sheet returned "${ledgerCsv.trim().substring(0, 20)}", retrying (${retries}/3)...`);
      await new Promise(r => setTimeout(r, 1000 * retries));
      const retry = await fetchSheet(LEDGER_SHEET_URL, 'Transactions').catch(() => null);
      if (retry && retry.ok) ledgerCsv = await retry.text();
    }
    if (ledgerCsv && ledgerCsv.trim() !== 'Loading...' && ledgerCsv.trim().length >= 50) {
      ledgerData = parseLedger(ledgerCsv);
      console.log(`Transactions (ledger) sheet: parsed ${ledgerData.length} rows`);
    } else {
      console.warn('Transactions (ledger) sheet still empty after retries');
    }
  } catch (err) {
    console.warn('Failed to parse Transactions (ledger) sheet (non-fatal):', err);
  }

  // Preset portfolios (Portfolios tab). Optional — its request was started at the top,
  // in parallel with the others; if Google answered with its "Loading..." placeholder,
  // or the request failed outright, ask again up to twice.
  let presetPortfolios: PresetPortfolio[] = [];
  try {
    let presetsCsv = '';
    let res = await presetsRequest;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (res && res.ok) presetsCsv = await res.text();
      if (presetsCsv && presetsCsv.trim() !== 'Loading...') break;   // got the real sheet
      // A 4xx means the tab is gone or unpublished; asking again cannot fix that, and every
      // retry here would hold up the whole page load by another second or two.
      if (res && !res.ok && res.status < 500) break;
      if (attempt === 3) break;
      await new Promise(r => setTimeout(r, 1000 * attempt));
      res = await fetchSheet(PORTFOLIOS_SHEET_URL, 'Portfolios').catch(() => null);
    }
    if (presetsCsv && presetsCsv.trim() !== 'Loading...') {
      presetPortfolios = parsePresetPortfolios(presetsCsv);
      console.log(`Portfolios sheet: parsed ${presetPortfolios.length} preset(s)`);
    } else {
      console.warn('Portfolios sheet unavailable — the Preset dropdown will be empty');
    }
  } catch (err) {
    console.warn('Failed to parse Portfolios sheet (non-fatal):', err);
  }

  // EDO tab. Its request was started at the top. If it parsed, EDO becomes an ordinary price
  // column ("EDO", one chain bought at the first row and rolled at each maturity — see
  // lib/edo.ts), so every tab can pick it like any other asset.
  let edo: EdoData | null = null;
  let pricedData = data;
  try {
    // Retried while Google answers "Loading..." (see sheetTextWithRetry): without it an unlucky
    // refresh silently lost EDO — and with it the price of any EDO bond held in Positions / Holdings.
    const edoCsv = await edoTextRequest;
    if (edoCsv && edoCsv.trim() !== 'Loading...') edo = parseEdoSheet(parseCSVRows(edoCsv));
    if (edo) {
      pricedData = withEdoColumn(data, edo);
      // A single series named in the Lookup tab (e.g. "EDO0734", a bond actually held) also gets
      // its own price column, so Positions and Holdings can value it.
      const seriesTickers = lookup.map(l => l.ticker).filter(t => edo!.values.has(t));
      pricedData = withEdoSeriesColumns(pricedData, edo, seriesTickers);
      seriesTickers.forEach(t => { if (!assets.includes(t)) assets.push(t); });
      if (!assets.includes(EDO_TICKER)) assets.push(EDO_TICKER);
      console.log(`EDO sheet: parsed ${edo.series.length} series over ${edo.months.length} months`);
    } else {
      console.warn('EDO sheet unavailable — the EDO asset and page will be missing');
    }
  } catch (err) {
    console.warn('Failed to parse EDO sheet (non-fatal):', err);
  }

  console.log(`Lookup table has ${lookup.length} assets: ${lookup.map(l => l.ticker).join(', ')}`);

  return { data: pricedData, assets, lookup, yearsData, dailyData, ledgerData, presetPortfolios, edo, lookupWarnings };
}

/**
 * Parses the "Portfolios" sheet (gid=145431423) into preset portfolios.
 *
 * Layout: one portfolio per row — a name column, then pairs of columns
 * AssetName1, AssetWeight1, AssetName2, AssetWeight2, ... There can be any number of
 * pairs: the parser keeps reading AssetName<n> while that column exists, so adding an
 * AssetName6/AssetWeight6 pair to the sheet just works.
 *
 * A pair is skipped if it has no asset name or a zero/blank weight — so a stray weight
 * typed next to an empty name cannot sneak into the portfolio.
 */
function parsePresetPortfolios(csvText: string): PresetPortfolio[] {
  const lines = parseCSVRows(csvText.trim());
  if (lines.length < 2) return [];

  const headers = lines[0].map(h => h.replace(/\s+/g, ' ').trim());
  // The sheet's header is spelled "PortolioName"; accept the correct spelling too,
  // so fixing the typo in the sheet later doesn't break anything.
  const nameCol = headers.findIndex(h => h === 'PortolioName' || h === 'PortfolioName');
  if (nameCol < 0) {
    console.warn('Portfolios sheet: no PortfolioName column found');
    return [];
  }

  const presets: PresetPortfolio[] = [];
  for (let i = 1; i < lines.length; i++) {
    const values = lines[i];
    const name = (values[nameCol] || '').trim();
    if (!name) continue;   // blank row
    // The name is what the dropdown selects by, so two rows with one name can't both work
    if (presets.some(p => p.name === name)) {
      console.warn(`Portfolios sheet: "${name}" appears more than once — keeping the first`);
      continue;
    }

    const assets: { asset: string; weight: number }[] = [];
    for (let n = 1; headers.includes(`AssetName${n}`); n++) {
      const asset  = (values[headers.indexOf(`AssetName${n}`)] || '').trim();
      const weight = parseFloat((values[headers.indexOf(`AssetWeight${n}`)] || '').replace(/[%\s]/g, '').replace(',', '.'));
      if (asset && isFinite(weight) && weight !== 0) assets.push({ asset, weight });
    }
    if (assets.length > 0) presets.push({ name, assets });
  }
  return presets;
}

/**
 * Parses the Lookup tab (ticker -> asset name, currency, FX ticker, asset class, subcategory, and
 * the Markets / PortfolioClass columns).
 *
 * EVERY column is found by its HEADER NAME, so columns can be inserted or moved anywhere in the
 * sheet without shifting data into the wrong field. The match forgives case, spaces and
 * punctuation ("Asset Class" = "asset class" = "AssetClass"), but must otherwise be the whole
 * header: "Name #char" is not "Name".
 *
 * If a header isn't found (renamed, or deleted), the column's usual position is used instead, so
 * a sheet with its usual layout keeps working — AND a warning is returned, which the app shows
 * as a banner, because reading by position after a column was moved would quietly give wrong
 * figures. Optional columns (PortfolioClass) have no fallback and no warning: missing = unused.
 *
 *   Header                     usual position  e.g.
 *   Ticker                     A               "SPY"
 *   Name                       B               "S&P 500 ETF"
 *   Currency                   C               "USD", "SGD", "PLN"
 *   FX                         D               "USDPLN", or empty for PLN assets
 *   Asset Class                E               "Equities", "Fixed Income", "Alternatives"
 *   Asset Subcategory          F               "Basic", "Factor"
 *   SnapshotCategory ... SnapshotCountryOrder   G-K (Markets tab layout)
 *   PortfolioClass             (optional)      "Metals & Crypto"
 *
 * Exported for its tests (lib/fetchData.test.mjs).
 */
export function parseLookupTable(csvText: string): { lookup: AssetLookup[]; warnings: string[] } {
  const lines = csvText.trim().split('\n');
  const warnings: string[] = [];

  if (lines.length < 2) {
    console.warn('Lookup table is empty or has no data rows');
    return { lookup: [], warnings };
  }

  // Auto-detect delimiter
  const delimiter = lines[0].includes('\t') ? '\t' : ',';

  // Headers compared with case, spaces and punctuation removed (see the note above)
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const headers = parseCSVLine(lines[0].trim(), delimiter).map(norm);
  const letter = (i: number) => String.fromCharCode(65 + i);   // 0 -> "A" (the sheet has < 26 columns)
  // A column's index by its header; `fallback` = its usual position (-1 = optional column)
  const colOf = (name: string, fallback: number) => {
    const i = headers.indexOf(norm(name));
    if (i >= 0) return i;
    if (fallback >= 0) {
      const msg = `Lookup tab: no "${name}" column header found, so column ${letter(fallback)} is being read as ${name}. ` +
        `Check the header row (was it renamed or moved?).`;
      console.warn(msg);
      warnings.push(msg);
    }
    return fallback;
  };
  const COL_TICKER = colOf('Ticker', 0);
  const COL_NAME = colOf('Name', 1);
  const COL_CURRENCY = colOf('Currency', 2);
  const COL_FX = colOf('FX', 3);
  const COL_ASSET_CLASS = colOf('Asset Class', 4);
  const COL_ASSET_SUBCATEGORY = colOf('Asset Subcategory', 5);
  const COL_SNAP_CATEGORY = colOf('SnapshotCategory', 6);
  const COL_SNAP_SUBCATEGORY = colOf('SnapshotSubCategory', 7);
  const COL_SNAP_ORDER = colOf('SnapshotSubCategoryOrder', 8);
  const COL_SNAP_COUNTRY = colOf('SnapshotCountry', 9);
  const COL_SNAP_COUNTRY_ORDER = colOf('SnapshotCountryOrder', 10);
  // No fallback position: if the sheet has no PortfolioClass column, every row uses Asset Class.
  const COL_PORTFOLIO_CLASS = colOf('PortfolioClass', -1);
  // Optional too: no Exposure column = no exposure groups
  const COL_EXPOSURE = colOf('Exposure', -1);

  const lookup: AssetLookup[] = [];

  // Skip header row (line 0), parse data rows
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const values = parseCSVLine(line, delimiter);
    if (values.length < 2) continue;

    // One cell by column index; '' when the row is shorter than that
    const cell = (i: number) => (i >= 0 && values.length > i ? values[i].trim() : '');
    const ticker = cell(COL_TICKER);
    const name = cell(COL_NAME);
    // Currency defaults to "PLN" if not specified
    const currency = values.length > COL_CURRENCY ? cell(COL_CURRENCY) : 'PLN';
    // FX ticker, asset class and subcategory default to empty strings
    const fx = cell(COL_FX);
    const assetClass = cell(COL_ASSET_CLASS);
    const assetSubcategory = cell(COL_ASSET_SUBCATEGORY);
    // Markets tab columns 7-9 (SnapshotCategory, SnapshotSubCategory, SnapshotSubCategoryOrder).
    // Each cell may hold a comma-separated list; item N of each list belongs together (see
    // SnapshotPlacement). A "-" means "not included", so it is treated exactly like a blank.
    const snapList = (i: number): string[] =>
      (values.length > i ? values[i] : '').split(',').map(v => v.trim()).map(v => (v === '-' ? '' : v));
    const categories = snapList(COL_SNAP_CATEGORY);
    const subcategories = snapList(COL_SNAP_SUBCATEGORY);
    const orders = snapList(COL_SNAP_ORDER);
    const snapshots: SnapshotPlacement[] = [];
    categories.forEach((category, k) => {
      if (!category) return; // a blank slot in the list places the row nowhere
      const orderNum = parseFloat(orders[k] ?? '');
      snapshots.push({
        category,
        subcategory: subcategories[k] ?? '',
        order: isNaN(orderNum) ? null : orderNum,
      });
    });

    // Column 10, SnapshotCountry: a single currency code; "-" counts as blank.
    const snapshotCountry = (snapList(COL_SNAP_COUNTRY)[0] || '').toUpperCase();
    // Column 11, SnapshotCountryOrder: a single number; blank or "-" = no order given.
    const countryOrderNum = parseFloat(snapList(COL_SNAP_COUNTRY_ORDER)[0] || '');
    const snapshotCountryOrder = isNaN(countryOrderNum) ? null : countryOrderNum;
    // PortfolioClass: a single class name; blank or "-" = fall back to Asset Class.
    const portfolioClass = COL_PORTFOLIO_CLASS >= 0 ? (snapList(COL_PORTFOLIO_CLASS)[0] || '') : '';
    // Exposure: one label; blank or "-" = not given. Taken whole (a label may contain a comma).
    const exposureRaw = cell(COL_EXPOSURE);
    const exposure = exposureRaw === '-' ? '' : exposureRaw;

    if (ticker && name) {
      lookup.push({ ticker, name, currency, fx, assetClass, assetSubcategory, snapshots, snapshotCountry, snapshotCountryOrder, portfolioClass, exposure });
    }
  }

  return { lookup, warnings };
}

/**
 * Parses a single line of CSV, handling quoted values correctly.
 *
 * CSV files can have commas INSIDE values if they're wrapped in quotes.
 * For example: "Company, Inc.",500
 * This function handles that complexity.
 *
 * @param line - A single line from the CSV file
 * @param delimiter - The separator character (usually comma)
 * @returns Array of values from that line
 */
function parseCSVLine(line: string, delimiter: string = ','): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;  // Tracks if we're inside a quoted section

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const nextChar = line[i + 1];

    if (char === '"') {
      if (inQuotes && nextChar === '"') {
        // Two quotes in a row = escaped quote (include one quote in output)
        current += '"';
        i++; // Skip the next quote
      } else {
        // Toggle whether we're inside quotes
        inQuotes = !inQuotes;
      }
    } else if (char === delimiter && !inQuotes) {
      // We hit a delimiter outside of quotes = end of this field
      result.push(current);
      current = '';
    } else {
      // Regular character, just add it
      current += char;
    }
  }

  // Don't forget the last field (after the last comma)
  result.push(current);

  return result;
}

/**
 * Parses the "Years" sheet CSV into YearsRow objects.
 *
 * This parser is different from parseSheetData because:
 * - It maps columns by header name (not position), so column order doesn't matter
 * - It allows NEGATIVE numbers (needed for Profit and Return columns)
 * - It handles percentage signs (e.g., "12.5%" → 12.5)
 *
 * @param csvText - The raw CSV content from the Years sheet
 * @returns Array of YearsRow objects, one per year
 */
function parseYearsData(csvText: string): YearsRow[] {
  const lines = csvText.trim().split('\n');

  if (lines.length < 2) {
    console.warn('Years sheet is empty or has no data rows');
    return [];
  }

  const delimiter = lines[0].includes('\t') ? '\t' : ',';
  const headers = parseCSVLine(lines[0], delimiter).map(h => h.trim());

  const colIndex = buildColIndex(headers);
  const readNum = (values: string[], colName: string) => csvReadNum(colIndex, values, colName);

  const rows: YearsRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const values = parseCSVLine(line, delimiter);

    // First column is the date/year
    const dateIdx = colIndex['Date'] ?? 0;
    const date = values[dateIdx]?.trim() || '';
    if (!date) continue;

    rows.push({
      date,
      contributions:    readNum(values, 'Contributions'),
      profit:           readNum(values, 'Profit'),
      contrCumulative:  readNum(values, 'Contr Cumulative'),
      profitCumulative: readNum(values, 'Profit Cumulative'),
      endAmount:        readNum(values, 'End Amount'),
      startAmount:      readNum(values, 'Start Amount'),
      startUsdPln:      readNum(values, 'USD Start Period'),
      startSgdPln:      readNum(values, 'SGD Start Period'),
      startEurPln:      readNum(values, 'EUR Start Period'),
      startChfPln:      readNum(values, 'CHF Start Period'),
      avgUsdPln:        readNum(values, 'USD AVG'),
      endUsdPln:        readNum(values, 'USD End Period'),
      avgEurPln:        readNum(values, 'EUR AVG'),
      endEurPln:        readNum(values, 'EUR End Period'),
      avgChfPln:        readNum(values, 'CHF AVG'),
      endChfPln:        readNum(values, 'CHF End Period'),
      avgSgdPln:        readNum(values, 'SGD AVG'),
      endSgdPln:        readNum(values, 'SGD End Period'),
      returnPln:        readNum(values, 'Return PLN'),
      returnUsd:        readNum(values, 'Return USD'),
      returnSgd:        readNum(values, 'Return SGD'),
    });
  }

  return rows;
}

/**
 * Normalizes various date formats (e.g., "1/15/2020", "2020-01-15", "01/15/2020")
 * into a consistent YYYY-MM-DD format that matches our price data.
 *
 * @param dateStr - A date string in any common format
 * @returns Normalized date string in YYYY-MM-DD format, or original if parsing fails
 */
function normalizeDate(dateStr: string): string {
  if (!dateStr) return '';
  const trimmed = dateStr.trim();

  // Already in YYYY-MM-DD format
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  // Try parsing with Date constructor (handles most formats)
  const parsed = new Date(trimmed);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, '0');
    const d = String(parsed.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return trimmed; // Return as-is if we can't parse it
}

/**
 * Converts raw CSV text into structured data.
 *
 * @param csvText - The raw CSV file content
 * @returns Parsed data with array of rows and list of asset names
 */
function parseSheetData(csvText: string): { data: AssetRow[]; assets: string[] } {
  // Split the file into lines
  const lines = csvText.trim().split('\n');

  if (lines.length < 2) {
    throw new Error('Not enough data in CSV (need header + at least 1 data row)');
  }

  // Auto-detect if this is tab-separated or comma-separated
  const delimiter = lines[0].includes('\t') ? '\t' : ',';

  // Parse the header row (first line) to get column names
  const headerValues = parseCSVLine(lines[0], delimiter);
  const numColumns = headerValues.length;

  // Build list of asset columns (everything except the first "date" column)
  const assetColumns: string[] = [];
  const assetColumnIndices: { [key: string]: number } = {};

  for (let i = 1; i < headerValues.length; i++) {
    const header = headerValues[i].trim();
    if (header && header.length > 0) {
      assetColumns.push(header);
      assetColumnIndices[header] = i;  // Remember which column each asset is in
    }
  }

  if (assetColumns.length === 0) {
    throw new Error('No asset columns found in CSV. First column should be date, rest should be assets.');
  }

  console.log(`Found ${assetColumns.length} assets: ${assetColumns.join(', ')}`);

  // Parse each data row
  const data: AssetRow[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;  // Skip empty lines

    const values = parseCSVLine(line, delimiter);

    // Pad with empty strings if row is shorter than header
    while (values.length < numColumns) {
      values.push('');
    }

    if (values.length < 2) continue;  // Need at least date + 1 asset

    const dateStr = values[0].trim();
    if (!dateStr) continue;  // Skip rows without a date

    // Build the row object starting with the date
    const row: AssetRow = { date: dateStr };

    // Add each asset's value to the row
    assetColumns.forEach((asset) => {
      const colIndex = assetColumnIndices[asset];
      if (colIndex >= values.length) return;

      const rawValue = values[colIndex].trim();
      if (!rawValue) return;  // Skip empty values

      // Remove commas from numbers (e.g., "1,234.56" -> "1234.56")
      const cleanValue = rawValue.replace(/,/g, '');
      const value = parseFloat(cleanValue);

      // Keep any real number, including 0 and negatives.
      //
      // This used to require `value > 0`, which quietly deleted real data: the sheet's macro
      // columns hold interest rates, and a rate of zero or below is a fact, not a gap. It was
      // costing 109 of RATE_CH's 202 months (the whole Swiss negative-rate era), 98 of RATE_JP
      // and 76 of RATE_EU — all indistinguishable from a blank cell by the time anything read
      // them. A genuinely empty cell is still skipped above, before we get here, so "missing"
      // and "zero" stay tellable apart.
      //
      // Consumers were NOT broadened with it: the price-history readers still apply their own
      // `> 0` test, so backtests, Positions and the Graphs tab behave exactly as before. Only
      // the Monthly tab, which asks for these values explicitly, shows them.
      if (isFinite(value)) {
        row[asset] = value;
      }
    });

    // Only include rows that have at least one asset value
    if (Object.keys(row).length > 1) {
      data.push(row);
    }
  }

  if (data.length === 0) {
    throw new Error('No valid data rows found in CSV');
  }

  console.log(`Parsed ${data.length} rows of data`);

  return { data, assets: assetColumns };
}

/**
 * Today's date as "YYYY-MM-DD" in the user's LOCAL time zone.
 * (lib/edo's todayIso() is UTC, which in Singapore still says yesterday until 8am.)
 */
export const localTodayIso = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

/**
 * Parses the "Daily" sheet CSV (gid=882618775) into DailyNavRow objects.
 *
 * This sheet has multiline column headers (e.g., "NW\nPrice"), so it uses the
 * quote-aware parseCSVRows() plus header normalization (collapse whitespace into a
 * single space), the same way the ledger parser does.
 *
 * Relevant columns (after normalization):
 *   Date       — calendar date (YYYY-MM-DD)
 *   NW Price   — portfolio NAV per share in PLN (starts at 100.00)
 *   Price USD  — portfolio NAV per share in USD
 *   Price SGD  — portfolio NAV per share in SGD
 *   InflPLN    — cumulative inflation index for PLN (base 100)
 *   InflUSD    — cumulative inflation index for USD (base 100)
 *   InflSGD    — cumulative inflation index for SGD (base 100)
 *
 * @param csvText - Raw CSV content from the Daily sheet
 * @returns Array of DailyNavRow objects, one per calendar day
 */
function parseDailyData(csvText: string): DailyNavRow[] {
  // Quote-aware reader, because this sheet's headers contain embedded newlines.
  // Parse as comma-separated first; if that yields a single column the export was
  // tab-separated, so read it again that way.
  let lines = parseCSVRows(csvText.trim());
  if (lines.length > 0 && lines[0].length === 1 && lines[0][0].includes('\t')) {
    lines = parseCSVRows(csvText.trim(), '\t');
  }

  if (lines.length < 2) {
    console.warn('Daily sheet is empty or has no data rows');
    return [];
  }

  // Normalize headers: collapse any whitespace (newlines, extra spaces) to a single space
  const headers = lines[0].map(h => h.replace(/\s+/g, ' ').trim());

  console.log('Daily sheet headers:', headers.join(' | '));

  const colIndex = buildColIndex(headers);
  const readNum = (values: string[], colName: string) => csvReadNum(colIndex, values, colName);
  const readStr = (values: string[], colName: string) => csvReadStr(colIndex, values, colName);

  const rows: DailyNavRow[] = [];
  // Running all-time high of the CHF NAV, for its drawdown. Same definition the sheet uses
  // for "DD USD" (checked: rebuilding DD USD this way matches the sheet to within rounding).
  let chfPeak = 0;

  // The sheet pre-fills the coming week's rows with the latest value repeated. Those are not
  // history yet, so they are dropped here — otherwise every chart (and the menu's "Data as of"
  // date) would run a flat line into the future.
  const today = localTodayIso();

  for (let i = 1; i < lines.length; i++) {
    const values = lines[i];

    const date = readStr(values, 'Date');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue; // Skip non-date rows
    if (date > today) continue; // Skip pre-filled future rows (see above)

    const navPln = readNum(values, 'NW Price');
    if (navPln <= 0) continue; // Skip rows with no valid PLN NAV

    // CHF NAV = PLN NAV converted at that day's CHFPLN rate (the same way Price USD is the
    // PLN NAV ÷ USDPLN). A blank rate leaves it at 0, which the charts treat as "no data".
    const chfPln = readNum(values, 'CHFPLN');
    const navChf = chfPln > 0 ? navPln / chfPln : 0;
    if (navChf > chfPeak) chfPeak = navChf;
    const ddChf  = navChf > 0 ? (navChf / chfPeak - 1) * 100 : 0;

    rows.push({
      date,
      navPln,
      navChf,
      ddChf,
      navUsd:  readNum(values, 'Price USD'),
      navSgd:  readNum(values, 'Price SGD'),
      inflPln: readNum(values, 'InflPLN'),
      inflUsd: readNum(values, 'InflUSD'),
      inflSgd: readNum(values, 'InflSGD'),
      ddPln:   readNum(values, 'NW DD'),
      ddUsd:   readNum(values, 'DD USD'),
      ddSgd:   readNum(values, 'DD SGD'),
      // "4,605,091 zł": the reader strips the commas and parseFloat stops at the space
      nwPln:   readNum(values, 'Net Worth PLN'),
      alloc: {
        date,
        buckets: Object.fromEntries(DAILY_BUCKETS.map(b => [b.col, readNum(values, b.col)])),
        usdPln: readNum(values, 'USDPLN'),
        sgdPln: readNum(values, 'SGDPLN'),
        chfPln,
      },
    });
  }

  return rows;
}
