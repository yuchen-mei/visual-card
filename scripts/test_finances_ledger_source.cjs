#!/usr/bin/env node
"use strict";
// Synthetic ledger-classification checks only; no connector, secrets or private files.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { normalizeLedgerTransactions, FinancesSourceError } = require("./finances_source.cjs");
const copy = value => JSON.parse(JSON.stringify(value));
function row(id, type, subtype, extra = {}) {
  return { account_id: "synthetic-broker", investment_transaction_id: id, security_id: "synthetic-security", date: "2025-03-11", ticker_symbol: "SYNTH", is_cash_equivalent: false, quantity: 2, price: 10.125, amount: 20.25, fees: 0, type, subtype, iso_currency_code: "USD", ...extra };
}
function cashRow(id, subtype, amount) {
  return row(id, "cash", subtype, { security_id: null, ticker_symbol: null, is_cash_equivalent: null, quantity: null, price: null, amount });
}
function batch(items, extra = {}, paging = {}) {
  return { queries: [{ query_type: "investment_transactions", account_id: "synthetic-broker", limit: 20, order_by_field: "date", order_by_direction: "asc", ...extra }], response: { results: [{ index: 0, query_type: "investment_transactions", is_error: false, result: { items, has_more: false, next_cursor: null, ...paging } }] } };
}
function fixture() {
  return { transactionResponses: [batch([
    row("tx-buy", "buy", "buy"),
    row("tx-sell", "sell", "sell", { quantity: -2, amount: -20.25 }),
    cashRow("tx-dividend", "qualified dividend", -3.5),
    cashRow("tx-interest", "interest", -1.25),
    cashRow("tx-deposit", "deposit", -100),
    cashRow("tx-withdrawal", "withdrawal", 40),
    row("tx-transfer-in", "transfer", "transfer", { security_id: null, ticker_symbol: null, is_cash_equivalent: null, quantity: 0, price: null, amount: -7.5 }),
    row("tx-transfer-out", "transfer", "transfer", { security_id: null, ticker_symbol: null, is_cash_equivalent: null, quantity: 0, price: null, amount: 2.5 })
  ])], policy: { accountIds: ["synthetic-broker"] }, fetchedAt: "2025-03-12T12:00:00Z" };
}
const page = input => input.transactionResponses[0].response.results[0].result;
function fails(change, code) {
  const input = fixture(); change(input);
  assert.throws(() => normalizeLedgerTransactions(input), error => error instanceof FinancesSourceError && error.code === code && error.message === code);
}
function freeze(value) { if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }

test("classifies every ledger kind with builder sign conventions and total ordering", () => {
  const result = normalizeLedgerTransactions(fixture());
  assert.deepEqual(result, { version: 1, source: "Finances", fetchedAt: "2025-03-12T12:00:00.000Z", sourceAsOf: null, dateBasis: "provider-settlement-date", allPagesFetched: true, queriedFrom: null, historyFromInception: false, accountIds: ["synthetic-broker"], transactions: [
    { accountId: "synthetic-broker", id: "tx-buy", date: "2025-03-11", kind: "buy", amountCents: -2025, status: "posted", sequence: 0, ticker: "SYNTH", shares: 2 },
    { accountId: "synthetic-broker", id: "tx-deposit", date: "2025-03-11", kind: "external_in", amountCents: 10000, status: "posted", sequence: 1 },
    { accountId: "synthetic-broker", id: "tx-dividend", date: "2025-03-11", kind: "dividend", amountCents: 350, status: "posted", sequence: 2 },
    { accountId: "synthetic-broker", id: "tx-interest", date: "2025-03-11", kind: "cash_interest", amountCents: 125, status: "posted", sequence: 3 },
    { accountId: "synthetic-broker", id: "tx-sell", date: "2025-03-11", kind: "sell", amountCents: 2025, status: "posted", sequence: 4, ticker: "SYNTH", shares: 2 },
    { accountId: "synthetic-broker", id: "tx-transfer-in", date: "2025-03-11", kind: "external_in", amountCents: 750, status: "posted", sequence: 5 },
    { accountId: "synthetic-broker", id: "tx-transfer-out", date: "2025-03-11", kind: "external_out", amountCents: -250, status: "posted", sequence: 6 },
    { accountId: "synthetic-broker", id: "tx-withdrawal", date: "2025-03-11", kind: "external_out", amountCents: -4000, status: "posted", sequence: 7 }
  ] });
  // Cash impact of the whole ledger is internally consistent for a builder.
  assert.equal(result.transactions.reduce((sum, t) => sum + t.amountCents, 0), 10000 + 350 + 125 + 750 - 250 - 4000);
});

test("dividend and interest subtype spellings map to their own kinds", () => {
  for (const [subtype, kind] of [["dividend", "dividend"], ["qualified dividend", "dividend"], ["non-qualified dividend", "dividend"], ["interest", "cash_interest"], ["interest receivable", "cash_interest"], ["contribution", "external_in"]]) {
    const input = fixture(); page(input).items = [cashRow("tx-only", subtype, -2)];
    const result = normalizeLedgerTransactions(input);
    assert.equal(result.transactions.length, 1);
    assert.equal(result.transactions[0].kind, kind);
    assert.equal(result.transactions[0].amountCents, 200);
  }
});

test("unclassifiable cash kinds fail closed instead of disappearing", () => {
  for (const [type, subtype] of [["fee", "account fee"], ["fee", "miscellaneous fee"], ["cash", "distribution"], ["cash", "return of principal"], ["cash", "long-term capital gain"], ["cash", "short-term capital gain"], ["cash", "tax"], ["cash", "dividend reinvestment"]])
    fails(i => { page(i).items.push(row(`tx-extra-${subtype}`, type, subtype, { amount: -1 })); }, "SOURCE_LEDGER_UNSUPPORTED_KIND");
});

test("blocked kinds stay blocked in the ledger channel", () => {
  for (const kind of ["cancel", "stock_split", "merger", "spinoff"])
    fails(i => { page(i).items.push(row(`tx-blocked-${kind}`, "cash", kind, { amount: -1 })); }, "SOURCE_CANCEL_OR_CORPORATE_ACTION_UNSUPPORTED");
  fails(i => { page(i).items[0].cancel_transaction_id = "synthetic-canceled-order"; }, "SOURCE_CANCEL_OR_CORPORATE_ACTION_UNSUPPORTED");
});

test("cash sign discipline and missing economics are rejected", () => {
  fails(i => { page(i).items[2].amount = 3.5; }, "SOURCE_LEDGER_SIGN_INVALID");
  fails(i => { page(i).items[5].amount = -40; }, "SOURCE_LEDGER_SIGN_INVALID");
  fails(i => { page(i).items[2].amount = 0; }, "SOURCE_LEDGER_SIGN_INVALID");
  fails(i => { page(i).items[2].amount = null; }, "SOURCE_LEDGER_SIGN_INVALID");
  fails(i => { page(i).items[2].date = null; }, "SOURCE_INVALID_DATE");
  fails(i => { page(i).items[2].iso_currency_code = "EUR"; }, "SOURCE_UNSUPPORTED_CURRENCY");
});

test("security-bearing transfers stay blocked while cash transfers classify by sign", () => {
  fails(i => { page(i).items.push(row("tx-sec-transfer", "transfer", "transfer", { quantity: 2, amount: -5 })); }, "SOURCE_SECURITY_TRANSFER_UNSUPPORTED");
});

test("duplicate ids across kinds and incomplete pages fail closed", () => {
  fails(i => { page(i).items.push(cashRow("tx-buy", "interest", -1)); }, "SOURCE_DUPLICATE_TRANSACTION");
  fails(i => { page(i).has_more = true; page(i).next_cursor = "missing"; }, "SOURCE_PAGE_MISSING_OR_QUERY_CHANGED");
  fails(i => { i.transactionResponses[0].queries[0].limit = 500; }, "SOURCE_INVALID_QUERY_LIMIT");
});

test("ledger normalization is immutable and runs without Node facilities", () => {
  const input = freeze(fixture()), before = JSON.stringify(input), expected = normalizeLedgerTransactions(input);
  assert.equal(JSON.stringify(input), before);
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, "finances_source.cjs"), "utf8"), context);
  assert.deepEqual(copy(context.normalizeLedgerTransactions(input)), expected);
});
