"use strict";

// Synthetic fixtures only. No connector, encrypted files, credentials or writes.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {createHash} = require("node:crypto");
const {applyIncomeUpdates, FinancesIncomeError} = require("./finances_income.cjs");
const U = require("./update_finances.cjs");
const clone = value => JSON.parse(JSON.stringify(value));
const sha = value => createHash("sha256").update(value).digest("hex");

function fixture() {
  const previous = {asOf: "2026-01-15", holdings: [{ticker: "DEMO", value: 40}],
    performance: {totalGain: 6, items: [{label: "现金利息/已止盈收益", kind: "cash_income_group", gain: 118.58}]},
    trading: {DEMO: {orders: []}}, historyStatus: {state: "current-trades", asOf: "2025-10-31"}};
  const rows = [
    {accountId: "synthetic-broker", sourceId: "inc-div-1", date: "2025-11-15", kind: "dividend", amountCents: 1234},
    {accountId: "synthetic-broker", sourceId: "inc-int-1", date: "2026-01-30", kind: "cash_interest", amountCents: 3272}
  ];
  const snapshot = {fetchedAt: "2026-02-01T12:00:00Z", accounts: [{id: "synthetic-broker", type: "brokerage"}],
    incomeUpdates: {version: 1, source: "Finances", fetchedAt: "2026-02-01T12:00:00Z", sourceAsOf: null,
      dateBasis: "provider-settlement-date", allPagesFetched: true, queriedFrom: null,
      historyFromInception: false, accountIds: ["synthetic-broker"], rows}};
  return {previous, snapshot};
}
function apply(previous, snapshot) { return applyIncomeUpdates(clone(previous), previous, snapshot); }
function rejects(code, alter) {
  const {previous, snapshot} = fixture(); const next = clone(previous);
  alter({previous, next, snapshot}); const before = clone(next);
  assert.throws(() => applyIncomeUpdates(next, previous, snapshot),
    e => e instanceof FinancesIncomeError && e.code === code && e.message === code);
  assert.deepEqual(next, before, "failed merge must not partially mutate the candidate");
}

test("bootstrap records dated income with a digest-locked audit and touches nothing else", () => {
  const {previous, snapshot} = fixture(), saved = clone(previous), source = clone(snapshot);
  const next = apply(previous, snapshot);
  assert.deepEqual(next.income, [
    {id: sha(JSON.stringify(["synthetic-broker", "inc-div-1"])), date: "2025-11-15", amount: 12.34, kind: "dividend", label: "股息"},
    {id: sha(JSON.stringify(["synthetic-broker", "inc-int-1"])), date: "2026-01-30", amount: 32.72, kind: "cash_interest", label: "现金利息"}
  ]);
  assert.equal(next.incomeSync.version, 1);
  assert.equal(next.incomeSync.coverageStart, "2025-11-15");
  assert.equal(next.incomeSync.historyFromInception, false);
  assert.equal(next.incomeSync.incomeDatesInvented, false);
  assert.equal(next.incomeSync.records.length, 2);
  const first = next.incomeSync.records.find(r => r.id === next.income[0].id);
  assert.equal(first.digest, sha(JSON.stringify({date: "2025-11-15", kind: "dividend", amountCents: 1234})));
  assert.equal(JSON.stringify(next.incomeSync).includes("synthetic-broker"), false, "audit stores hashes, not raw account ids");
  for (const key of ["asOf", "holdings", "performance", "trading", "historyStatus"]) assert.deepEqual(next[key], previous[key]);
  assert.deepEqual(previous, saved); assert.deepEqual(snapshot, source);
});

test("repeat application is idempotent and later windows only append", () => {
  const {previous, snapshot} = fixture();
  const first = apply(previous, snapshot);
  assert.deepEqual(apply(first, snapshot), first);
  const more = clone(snapshot);
  more.fetchedAt = "2026-03-01T12:00:00Z"; more.incomeUpdates.fetchedAt = more.fetchedAt;
  more.incomeUpdates.rows.push({accountId: "synthetic-broker", sourceId: "inc-div-2", date: "2026-02-12", kind: "dividend", amountCents: 572});
  const second = apply(first, more);
  assert.equal(second.income.length, 3);
  assert.deepEqual(second.income.slice(0, 2), first.income);
  assert.equal(second.income[2].amount, 5.72);
  assert.equal(second.incomeSync.coverageStart, "2025-11-15");
  assert.equal(second.incomeSync.records.length, 3);
});

test("changed economics for an accepted record are rejected", () => {
  const {previous, snapshot} = fixture(); const first = apply(previous, snapshot);
  const tampered = clone(snapshot); tampered.incomeUpdates.rows[0].amountCents += 1;
  const next = clone(first), before = clone(next);
  assert.throws(() => applyIncomeUpdates(next, first, tampered), e => e.code === "INCOME_SYNCED_SOURCE_CHANGED");
  assert.deepEqual(next, before);
});

test("a previously accepted record missing from the next window is rejected", () => {
  const {previous, snapshot} = fixture(); const first = apply(previous, snapshot);
  const shrunk = clone(snapshot); shrunk.incomeUpdates.rows = shrunk.incomeUpdates.rows.slice(1);
  assert.throws(() => applyIncomeUpdates(clone(first), first, shrunk), e => e.code === "INCOME_SYNCED_SOURCE_CHANGED");
});

test("a stored entry that no longer matches its source row is rejected", () => {
  const {previous, snapshot} = fixture(); const first = apply(previous, snapshot);
  first.income[0].amount += 1;
  assert.throws(() => applyIncomeUpdates(clone(first), first, snapshot), e => e.code === "INCOME_SYNCED_RECORD_CHANGED");
});

test("pre-existing unaudited income cannot be adopted silently", () => {
  const {previous, snapshot} = fixture();
  previous.income = [{id: "a".repeat(64), date: "2025-01-01", amount: 1, kind: "dividend", label: "股息"}];
  assert.throws(() => applyIncomeUpdates(clone(previous), previous, snapshot), e => e.code === "INCOME_UNAUDITED_ENTRY");
});

// ---- user-confirmed records (snapshot.confirmedIncome) ----
const CONFIRMED_ROW = {accountId: "synthetic-broker", sourceId: "user-confirmed:demo-interest", date: "2026-01-20", kind: "cash_interest", amountCents: 300000};
function withConfirmed(snapshot, rows = [CONFIRMED_ROW]) {
  const s = clone(snapshot); s.confirmedIncome = {version: 1, rows: clone(rows)}; return s;
}

test("user-confirmed record merges into the same audit machinery with the cash-interest label", () => {
  const {previous, snapshot} = fixture();
  const next = apply(previous, withConfirmed(snapshot));
  assert.equal(next.income.length, 3);
  const entry = next.income.find(e => e.date === "2026-01-20");
  assert.deepEqual(entry, {id: sha(JSON.stringify(["synthetic-broker", "user-confirmed:demo-interest"])),
    date: "2026-01-20", amount: 3000, kind: "cash_interest", label: "现金利息"});
  assert.equal(next.incomeSync.records.length, 3);
  const audit = next.incomeSync.records.find(r => r.id === entry.id);
  assert.equal(audit.digest, sha(JSON.stringify({date: "2026-01-20", kind: "cash_interest", amountCents: 300000})));
  assert.equal(next.incomeSync.incomeDatesInvented, false);
  for (const key of ["asOf", "holdings", "performance", "trading", "historyStatus"]) assert.deepEqual(next[key], previous[key]);
});

test("confirmed record merge is idempotent on repeat application", () => {
  const {previous, snapshot} = fixture();
  const first = apply(previous, withConfirmed(snapshot));
  assert.deepEqual(apply(first, withConfirmed(snapshot)), first);
});

test("dropping or editing a confirmed record in a later snapshot is rejected", () => {
  const {previous, snapshot} = fixture();
  const first = apply(previous, withConfirmed(snapshot));
  assert.throws(() => applyIncomeUpdates(clone(first), first, snapshot), e => e.code === "INCOME_SYNCED_SOURCE_CHANGED");
  assert.throws(() => applyIncomeUpdates(clone(first), first, withConfirmed(snapshot, [])), e => e.code === "INCOME_SYNCED_SOURCE_CHANGED");
  const edited = withConfirmed(snapshot, [{...CONFIRMED_ROW, amountCents: 300001}]);
  assert.throws(() => applyIncomeUpdates(clone(first), first, edited), e => e.code === "INCOME_SYNCED_SOURCE_CHANGED");
});

test("confirmed records cannot substitute for the provider source window", () => {
  const {previous, snapshot} = fixture();
  const first = apply(previous, withConfirmed(snapshot));
  const confirmedOnly = {fetchedAt: snapshot.fetchedAt, accounts: snapshot.accounts,
    confirmedIncome: {version: 1, rows: [clone(CONFIRMED_ROW)]}};
  assert.throws(() => applyIncomeUpdates(clone(first), first, confirmedOnly), e => e.code === "INCOME_SOURCE_REQUIRED");
});

test("a manual payload entry is still rejected even when a confirmed record is supplied", () => {
  const {previous, snapshot} = fixture();
  previous.income = [{id: "b".repeat(64), date: "2026-01-20", amount: 3000, kind: "cash_interest", label: "现金利息"}];
  assert.throws(() => applyIncomeUpdates(clone(previous), previous, withConfirmed(snapshot)), e => e.code === "INCOME_UNAUDITED_ENTRY");
});

test("confirmed rows are validated with the same discipline as provider rows", () => {
  rejects("INCOME_UNSUPPORTED_KIND", ({snapshot}) => { snapshot.confirmedIncome = {version: 1, rows: [{...CONFIRMED_ROW, kind: "external_in"}]}; });
  rejects("INCOME_INVALID_MONEY", ({snapshot}) => { snapshot.confirmedIncome = {version: 1, rows: [{...CONFIRMED_ROW, amountCents: 0}]}; });
  rejects("INCOME_FUTURE_DATE", ({snapshot}) => { snapshot.confirmedIncome = {version: 1, rows: [{...CONFIRMED_ROW, date: "2026-02-02"}]}; });
  rejects("INCOME_UNSUPPORTED_ROW", ({snapshot}) => { snapshot.confirmedIncome = {version: 1, rows: [{...CONFIRMED_ROW, note: "extra"}]}; });
  rejects("INCOME_ACCOUNT_SCOPE_MISMATCH", ({snapshot}) => { snapshot.confirmedIncome = {version: 1, rows: [{...CONFIRMED_ROW, accountId: "synthetic-other"}]}; });
  rejects("INCOME_INCOMPLETE_SOURCE", ({snapshot}) => { snapshot.confirmedIncome = {version: 2, rows: [clone(CONFIRMED_ROW)]}; });
});

test("absent updates are a no-op only while the channel was never established", () => {
  const {previous, snapshot} = fixture();
  const bare = clone(snapshot); delete bare.incomeUpdates;
  const next = apply(previous, bare);
  assert.equal(next.income, undefined); assert.equal(next.incomeSync, undefined);
  const established = apply(previous, snapshot);
  assert.throws(() => applyIncomeUpdates(clone(established), established, bare), e => e.code === "INCOME_SOURCE_REQUIRED");
});

test("row and envelope validation fails closed", () => {
  rejects("INCOME_UNSUPPORTED_KIND", ({snapshot}) => { snapshot.incomeUpdates.rows[0].kind = "external_in"; });
  rejects("INCOME_INVALID_MONEY", ({snapshot}) => { snapshot.incomeUpdates.rows[0].amountCents = 0; });
  rejects("INCOME_INVALID_MONEY", ({snapshot}) => { snapshot.incomeUpdates.rows[0].amountCents = -500; });
  rejects("INCOME_FUTURE_DATE", ({snapshot}) => { snapshot.incomeUpdates.rows[0].date = "2026-02-02"; });
  rejects("INCOME_DUPLICATE_SOURCE_ID", ({snapshot}) => { snapshot.incomeUpdates.rows.push(clone(snapshot.incomeUpdates.rows[0])); });
  rejects("INCOME_UNSUPPORTED_ROW", ({snapshot}) => { snapshot.incomeUpdates.rows[0].ticker = "DEMO"; });
  rejects("INCOME_COVERAGE_MUST_BE_WINDOWED", ({snapshot}) => { snapshot.incomeUpdates.historyFromInception = true; });
  rejects("INCOME_INCOMPLETE_SOURCE", ({snapshot}) => { snapshot.incomeUpdates.allPagesFetched = false; });
  rejects("INCOME_ACCOUNT_SCOPE_MISMATCH", ({snapshot}) => { snapshot.incomeUpdates.accountIds = ["synthetic-other"]; });
  rejects("INCOME_ACCOUNT_SCOPE_MISMATCH", ({snapshot}) => { snapshot.accounts = [{id: "synthetic-broker", type: "brokerage"}, {id: "synthetic-bank", type: "brokerage"}]; });
});

test("annual window note renders only from incomeSync coverage metadata", () => {
  const vm = require("node:vm");
  const page = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const fn = page.match(/^    function renderAnnualIncomeNote\([^]*?^    }/m);
  assert.ok(fn, "renderAnnualIncomeNote must exist in the page");
  const appended = [];
  const context = vm.createContext({
    state: {raw: {incomeSync: {historyFromInception: false, coverageStart: "2025-10-31"}}},
    $: id => id === "annualNotes" ? {appendChild: node => appended.push(node)} : null,
    document: {createElement: () => ({textContent: ""})}
  });
  vm.runInContext(fn[0], context);
  context.renderAnnualIncomeNote();
  assert.equal(appended.length, 1);
  assert.match(appended[0].textContent, /2025-10-31/);
  assert.match(appended[0].textContent, /窗口期/);
  // No coverage metadata (pre-channel data) renders nothing.
  context.state.raw = {};
  context.renderAnnualIncomeNote();
  assert.equal(appended.length, 1);
});

// ---- integration with the asset builder (the daily path's payload) ----
const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const now = Date.parse("2026-10-18T03:00:00Z");
const policy = {accountIds: ["synthetic-broker", "synthetic-bank"]};
function oldData() { return {asOf: "2026-10-09", currency: "USD", holdings: [{ticker: "CASH", type: "cash", value: 1000}, {ticker: "DEMO", type: "stock", shares: 5, value: 100, costBasis: 75}], performance: {totalCurrentValue: 1100, totalPrincipal: 1000, totalGain: 100, totalReturnPct: 10, items: [{label: "CD interest", kind: "cash_interest", gain: 25}, {label: "other legacy", kind: "other_income", gain: 75}]}, trading: {DEMO: {prices: [{date: "2025-01-02", close: 15}, {date: "2025-12-31", close: 18}, {date: "2026-10-09", close: 20}], orders: [{date: "2025-01-02", side: "buy", shares: 5, price: 15}]}}}; }
function assetSnapshot() {
  const proof = {complete: true, allPagesFetched: true, sourceDateStatus: "unknown", updatedAt: null};
  return {schemaVersion: 2, mode: "assets", source: "Finances", currency: "USD", fetchedAt: "2026-10-18T02:00:00Z",
    coverage: {accountsComplete: true, allPagesFetched: true, accountIds: clone(policy.accountIds)},
    accounts: [{id: "synthetic-broker", type: "brokerage", currency: "USD", cashCents: 100000, securitiesCents: 15000, totalCents: 115000, coverage: {balances: clone(proof), holdings: clone(proof)}}, {id: "synthetic-bank", type: "checking", currency: "USD", cashCents: 50000, securitiesCents: 0, totalCents: 50000, coverage: {balances: clone(proof), holdings: clone(proof)}}],
    positions: [{accountId: "synthetic-broker", ticker: "DEMO", type: "stock", shares: 5, valueCents: 15000, priceAsOf: "2026-10-17"}],
    reconciliation: {independentSourceTotals: true, totalValueCents: 165000, cashCents: 150000},
    incomeUpdates: {version: 1, source: "Finances", fetchedAt: "2026-10-18T02:00:00Z", sourceAsOf: null,
      dateBasis: "provider-settlement-date", allPagesFetched: true, queriedFrom: null, historyFromInception: false,
      accountIds: ["synthetic-broker"], rows: [
        {accountId: "synthetic-broker", sourceId: "inc-2026-div", date: "2026-10-10", kind: "dividend", amountCents: 1234},
        {accountId: "synthetic-broker", sourceId: "inc-2026-int", date: "2026-10-12", kind: "cash_interest", amountCents: 500}]}};
}

test("asset builder merges income, preserves performance, and the page counts it in the annual view", () => {
  const previous = oldData(), snapshot = assetSnapshot();
  const data = U.buildAssetPayload(snapshot, previous, {html, now, policy});
  assert.equal(data.income.length, 2);
  assert.equal(data.incomeSync.records.length, 2);
  assert.equal(data.incomeSync.coverageStart, "2026-10-10");
  assert.deepEqual(data.performance, previous.performance, "headline performance is not the income channel's to change");
  const ui = U.browserContract(html);
  ui.state.raw = data; ui.state.data = ui.normalizeData(clone(data)); ui.state.marketPrices = null;
  const summary = ui.computeAnnualSummary();
  assert.equal(summary.incomeCount, 2);
  assert.equal(summary.years.find(y => y.year === 2026).income, 17.34);
  // A second identical build is a business-data no-op (daily "unchanged").
  const again = U.buildAssetPayload(assetSnapshot(), data, {html, now, policy});
  assert.deepEqual(U.businessData(again), U.businessData(data));
  // Dropping the channel after establishment fails instead of freezing silently.
  const dropped = assetSnapshot(); delete dropped.incomeUpdates;
  assert.throws(() => U.buildAssetPayload(dropped, data, {html, now, policy}), {message: "INCOME_SOURCE_REQUIRED"});
});

test("asset builder carries a confirmed record into the annual view without touching performance", () => {
  const previous = oldData(), snapshot = assetSnapshot();
  snapshot.confirmedIncome = {version: 1, rows: [
    {accountId: "synthetic-broker", sourceId: "user-confirmed:demo", date: "2026-10-15", kind: "cash_interest", amountCents: 300000}]};
  const data = U.buildAssetPayload(snapshot, previous, {html, now, policy});
  assert.equal(data.income.length, 3);
  assert.equal(data.incomeSync.records.length, 3);
  assert.deepEqual(data.performance, previous.performance, "headline performance is not the income channel's to change");
  const ui = U.browserContract(html);
  ui.state.raw = data; ui.state.data = ui.normalizeData(clone(data)); ui.state.marketPrices = null;
  const summary = ui.computeAnnualSummary();
  assert.equal(summary.years.find(y => y.year === 2026).income, 3017.34);
  const again = U.buildAssetPayload(snapshot, data, {html, now, policy});
  assert.deepEqual(U.businessData(again), U.businessData(data));
  // Dropping the confirmed input after acceptance fails instead of losing it.
  assert.throws(() => U.buildAssetPayload(assetSnapshot(), data, {html, now, policy}), {message: "INCOME_SYNCED_SOURCE_CHANGED"});
});
