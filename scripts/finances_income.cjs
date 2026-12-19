"use strict";

// Merge only verified, dated income records (dividends and cash interest)
// delivered by the full-ledger source channel (normalizeLedgerTransactions),
// plus any user-confirmed records the orchestrator re-supplies every run via
// snapshot.confirmedIncome (see the confirmed-records block below).
// Append-only and digest-locked, in the same audit style as
// finances_trades.cjs: every previously accepted record must reappear in the
// next complete source window with identical economics, every stored entry
// must still match its source row, and nothing already recorded is ever
// rewritten or removed. This module owns exactly two fields — data.income
// and data.incomeSync. It never touches headline performance: the
// user-confirmed cash_income_group aggregate stays an undated cumulative
// figure under applyUserConfirmedReturnMethod, while income[] carries only
// real provider dates and feeds the dated annual view. Because the headline
// total is anchored independently (confirmed principal vs current value),
// counting the same dollars in the annual view cannot double-count them in
// the cumulative view.
const crypto = require("node:crypto");
class FinancesIncomeError extends Error {
  constructor(code) { super(code); this.name = "FinancesIncomeError"; this.code = code; }
}
function check(ok, code) { if (!ok) throw new FinancesIncomeError(code); }
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const copy = value => JSON.parse(JSON.stringify(value));
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const encoded = value => JSON.stringify(value);
const hashPattern = /^[a-f0-9]{64}$/;
function date(value) {
  check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value), "INCOME_INVALID_DATE");
  const time = Date.parse(value + "T00:00:00Z");
  check(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value, "INCOME_INVALID_DATE");
  return value;
}
function identifier(value) {
  check(typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value), "INCOME_INVALID_ID");
  return value;
}
const KINDS = ["dividend", "cash_interest"];
const LABELS = { dividend: "股息", cash_interest: "现金利息" };
function rowEconomics(row) {
  return { date: row.date, kind: row.kind, amountCents: row.amountCents };
}
function entryOf(id, row) {
  return { id, date: row.date, amount: row.amountCents / 100, kind: row.kind, label: LABELS[row.kind] };
}
function entryMatches(entry, id, row) {
  const expected = entryOf(id, row);
  return encoded(Object.keys(entry).sort()) === encoded(Object.keys(expected).sort())
    && Object.entries(expected).every(([key, value]) => entry[key] === value);
}

function applyIncomeUpdates(next, previous, snapshot) {
  check(record(next) && record(previous) && record(snapshot), "INCOME_INVALID_INPUT");
  const updates = snapshot.incomeUpdates;
  const confirmed = snapshot.confirmedIncome;
  if (updates === undefined) {
    // User-confirmed records ride this channel; they can never substitute
    // for the provider source window that revalidates every other record.
    check(confirmed === undefined, "INCOME_SOURCE_REQUIRED");
    check(previous.incomeSync === undefined, "INCOME_SOURCE_REQUIRED");
    return next;
  }
  check(record(updates) && updates.version === 1 && updates.allPagesFetched === true
    && Array.isArray(updates.rows) && Array.isArray(updates.accountIds), "INCOME_INCOMPLETE_SOURCE");
  // The channel's coverage is a provider window, never inception. Claiming
  // more history than the source holds is exactly the failure this fixes.
  check(updates.historyFromInception === false, "INCOME_COVERAGE_MUST_BE_WINDOWED");
  check(updates.dateBasis === undefined || updates.dateBasis === "provider-settlement-date", "INCOME_UNSUPPORTED_DATE_BASIS");
  check(updates.sourceAsOf === null || typeof updates.sourceAsOf === "string", "INCOME_INVALID_SOURCE_DATE");
  if (updates.sourceAsOf !== null) date(updates.sourceAsOf);
  check(updates.queriedFrom === null || typeof updates.queriedFrom === "string", "INCOME_INVALID_QUERY_WINDOW");
  if (updates.queriedFrom !== null) date(updates.queriedFrom);
  check(Array.isArray(snapshot.accounts), "INCOME_ACCOUNT_SCOPE_REQUIRED");
  const accounts = updates.accountIds.map(identifier).sort();
  const brokerage = snapshot.accounts.filter(a => a?.type === "brokerage").map(a => identifier(a.id)).sort();
  check(accounts.length > 0 && new Set(accounts).size === accounts.length && encoded(accounts) === encoded(brokerage), "INCOME_ACCOUNT_SCOPE_MISMATCH");
  const accountHashes = accounts.map(hash).sort();
  const prior = previous.incomeSync;
  if (prior !== undefined) {
    check(record(prior) && prior.version === 1 && prior.historyFromInception === false
      && prior.incomeDatesInvented === false && prior.dateBasis === "provider-settlement-date"
      && Array.isArray(prior.records) && encoded(prior.accountHashes) === encoded(accountHashes), "INCOME_SYNC_AUDIT_INVALID");
    if (prior.coverageStart !== null) date(prior.coverageStart);
  }
  check(previous.income === undefined || Array.isArray(previous.income), "INCOME_LEGACY_INVALID");
  const oldEntries = previous.income || [];
  check(new Set(oldEntries.map(e => e?.id)).size === oldEntries.length, "INCOME_LEGACY_INVALID");
  const sourceDay = date(String(snapshot.fetchedAt || "").slice(0, 10));
  const window = new Map();
  const required = ["accountId", "amountCents", "date", "kind", "sourceId"].sort();
  const addRow = (row, providerWindow) => {
    check(record(row) && accounts.includes(identifier(row.accountId)), "INCOME_ACCOUNT_SCOPE_MISMATCH");
    check(encoded(Object.keys(row).sort()) === encoded(required), "INCOME_UNSUPPORTED_ROW");
    date(row.date); identifier(row.sourceId);
    check(KINDS.includes(row.kind), "INCOME_UNSUPPORTED_KIND");
    check(Number.isSafeInteger(row.amountCents) && row.amountCents > 0, "INCOME_INVALID_MONEY");
    check(row.date <= sourceDay, "INCOME_FUTURE_DATE");
    if (providerWindow) {
      check(updates.sourceAsOf === null || row.date <= updates.sourceAsOf, "INCOME_FUTURE_DATE");
      if (updates.queriedFrom !== null) check(row.date >= updates.queriedFrom, "INCOME_ROW_BEFORE_QUERY_WINDOW");
    }
    const id = hash(encoded([row.accountId, row.sourceId]));
    check(!window.has(id), "INCOME_DUPLICATE_SOURCE_ID");
    window.set(id, { row, digest: hash(encoded(rowEconomics(row))) });
  };
  for (const row of updates.rows) addRow(row, true);
  // User-confirmed records (income that reached the account inside a larger
  // transfer the provider classifies as a deposit, so no provider income row
  // exists) are re-supplied by the orchestrator on every run from a
  // repo-owned config and folded into the same window/audit machinery: same
  // row discipline, same id/digest, same reappearance requirement — once one
  // is accepted, dropping or editing it fails exactly like a changed provider
  // row (and its absence fails via the audit reappearance check above). The
  // provider query-window bounds (sourceAsOf / queriedFrom) do not apply;
  // the record's date is the real settlement date of the underlying
  // transfer, not an invented date, so incomeDatesInvented stays false.
  if (confirmed !== undefined) {
    check(record(confirmed) && confirmed.version === 1 && Array.isArray(confirmed.rows)
      && encoded(Object.keys(confirmed).sort()) === encoded(["rows", "version"]), "INCOME_INCOMPLETE_SOURCE");
    for (const row of confirmed.rows) addRow(row, false);
  }
  const synced = new Map();
  for (const entry of prior?.records || []) {
    check(record(entry) && hashPattern.test(entry.id) && hashPattern.test(entry.digest) && !synced.has(entry.id), "INCOME_SYNC_AUDIT_INVALID");
    const observed = window.get(entry.id);
    check(observed && observed.digest === entry.digest, "INCOME_SYNCED_SOURCE_CHANGED");
    const stored = oldEntries.filter(e => e.id === entry.id);
    check(stored.length === 1 && entryMatches(stored[0], entry.id, observed.row), "INCOME_SYNCED_RECORD_CHANGED");
    synced.set(entry.id, entry.digest);
  }
  // income[] is fully owned by this channel: a stored entry with no audit
  // record behind it is indistinguishable from an invented one.
  check(oldEntries.every(e => synced.has(e.id)), "INCOME_UNAUDITED_ENTRY");
  const additions = [...window.entries()].filter(([id]) => !synced.has(id));
  const income = [...oldEntries.map(e => copy(e)), ...additions.map(([id, { row }]) => entryOf(id, row))]
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const coverageStart = income.length ? income[0].date : null;
  if (prior !== undefined && prior.coverageStart !== null) {
    // The window may grow backwards only if the source itself republishes an
    // earlier first page; a later start would mean history silently shrank.
    check(coverageStart !== null && coverageStart <= prior.coverageStart, "INCOME_COVERAGE_REGRESSED");
  }
  const incomeSync = {
    version: 1, coverageStart, accountHashes,
    records: [...window.entries()].map(([id, entry]) => ({ id, digest: entry.digest })).sort((a, b) => a.id.localeCompare(b.id)),
    queriedFrom: updates.queriedFrom, sourceAsOf: updates.sourceAsOf, allPagesFetched: true,
    dateBasis: "provider-settlement-date", historyFromInception: false, incomeDatesInvented: false
  };
  // Commit only after every source/audit check passes. No balances, prices,
  // orders, performance totals or frozen history are assigned here.
  next.income = income;
  next.incomeSync = incomeSync;
  return next;
}

module.exports = { FinancesIncomeError, applyIncomeUpdates };
