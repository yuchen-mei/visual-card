"use strict";

// Dependency-free normalization for authenticated Finances tool responses. This
// module has no network, file, credential, logging, or clock access. Callers keep
// raw responses and this private snapshot out of Git and ordinary tool output.
class FinancesSourceError extends Error {
  constructor(code) { super(code); this.name = "FinancesSourceError"; this.code = code; }
}
function sourceRequire(ok, code) { if (!ok) throw new FinancesSourceError(code); }
function sourceId(value) {
  sourceRequire(typeof value === "string" && value.length > 0 && value.length <= 512, "SOURCE_INVALID_ID");
  return value;
}
function sourceSecurityId(value) {
  sourceRequire(typeof value === "string" && value.trim().length > 0 && value.length <= 200 && !/[\x00-\x1f\x7f]/.test(value), "SOURCE_INVALID_ID");
  return value;
}
function sourceDate(value) {
  sourceRequire(typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value), "SOURCE_INVALID_DATE");
  const time = Date.parse(`${value}T00:00:00Z`);
  sourceRequire(Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value, "SOURCE_INVALID_DATE");
  return value;
}
function sourceTimestamp(value) {
  sourceRequire(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value), "SOURCE_INVALID_TIMESTAMP");
  sourceDate(value.slice(0, 10));
  sourceRequire(Number.isFinite(Date.parse(value)), "SOURCE_INVALID_TIMESTAMP");
  return new Date(value).toISOString();
}
function sourceCents(value) {
  sourceRequire(typeof value === "number" && Number.isFinite(value) && value >= 0, "SOURCE_INVALID_MONEY");
  const cents = Math.round(value * 100);
  sourceRequire(Number.isSafeInteger(cents), "SOURCE_MONEY_OVERFLOW");
  return cents;
}
// Asset valuations may contain fractions of a cent. Work with their reported
// decimal representation; cost basis and transaction conversion stay unchanged.
function sourceAssetDecimal(value) {
  sourceRequire(typeof value === "number" && Number.isFinite(value) && value >= 0, "SOURCE_INVALID_MONEY");
  const [coefficient, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = coefficient.split(".");
  const scale = fraction.length - Number(exponent) - 2;
  const units = BigInt(whole + fraction);
  return { units: scale < 0 ? units * 10n ** BigInt(-scale) : units,
    denominator: 10n ** BigInt(Math.max(0, scale)) };
}
function sourceRoundAssetCents({units, denominator}) {
  const value = (units * 2n + denominator) / (denominator * 2n);
  sourceRequire(value <= BigInt(Number.MAX_SAFE_INTEGER), "SOURCE_MONEY_OVERFLOW");
  return Number(value);
}
function sourceAllocateAssetCents(items) {
  const rows = items.map(item => ({...item, decimal: sourceAssetDecimal(item.rawValue)}));
  const denominator = rows.reduce((largest, row) => row.decimal.denominator > largest ? row.decimal.denominator : largest, 1n);
  let total = 0n, floors = 0n;
  for (const row of rows) {
    const units = row.decimal.units * (denominator / row.decimal.denominator);
    row.cents = units / denominator; row.remainder = units % denominator;
    total += units; floors += row.cents;
  }
  const roundedTotal = sourceRoundAssetCents({units: total, denominator});
  // Allocate only fractions already present in the complete holdings sum.
  // The separately reported account balance never supplies an adjustment.
  const remaining = Number(BigInt(roundedTotal) - floors);
  rows.sort((a, b) => a.remainder === b.remainder
    ? (a.securityId < b.securityId ? -1 : a.securityId > b.securityId ? 1 : 0)
    : a.remainder > b.remainder ? -1 : 1);
  for (let index = 0; index < rows.length; index++) {
    if (index < remaining) {
      sourceRequire(rows[index].remainder > 0n, "SOURCE_ASSET_ROUNDING_INVALID");
      rows[index].cents++;
    }
    rows[index].cents = Number(rows[index].cents);
  }
  sourceRequire(sourceSum(rows.map(row => row.cents)) === roundedTotal, "SOURCE_ASSET_ROUNDING_INVALID");
  return rows;
}
function sourceSum(values) {
  return values.reduce((total, value) => {
    const next = total + value;
    sourceRequire(Number.isSafeInteger(next), "SOURCE_MONEY_OVERFLOW");
    return next;
  }, 0);
}
function sourceCurrency(row) {
  sourceRequire(row?.iso_currency_code === "USD" && (row.unofficial_currency_code === undefined || row.unofficial_currency_code === null), "SOURCE_UNSUPPORTED_CURRENCY");
}
function sourceComplete(coverage, dataset) {
  sourceRequire(coverage?.dataset === dataset && coverage.availability === "ready" && coverage.state === "complete" && coverage.is_complete_for_query === true, "SOURCE_INCOMPLETE_ACCOUNT_COVERAGE");
}
function unwrapFinancesResponse(value, expectedKey) {
  let current = value;
  for (let depth = 0; depth < 8; depth++) {
    sourceRequire(current && typeof current === "object" && !Array.isArray(current) && current.isError !== true, "SOURCE_TOOL_ERROR");
    if (Object.prototype.hasOwnProperty.call(current, expectedKey)) return current;
    if (current.structuredContent && typeof current.structuredContent === "object") { current = current.structuredContent; continue; }
    const texts = Array.isArray(current.content) ? current.content.filter(item => item?.type === "text" && typeof item.text === "string") : [];
    sourceRequire(texts.length === 1, "SOURCE_RESPONSE_SHAPE");
    try { current = JSON.parse(texts[0].text); } catch { throw new FinancesSourceError("SOURCE_RESPONSE_SHAPE"); }
  }
  throw new FinancesSourceError("SOURCE_RESPONSE_DEPTH");
}
function sourceBalanceProof(balances, fetchedAt) {
  let updatedAt = null, dateBasis = null;
  if (balances.balance_date !== undefined && balances.balance_date !== null) {
    updatedAt = `${sourceDate(balances.balance_date)}T00:00:00.000Z`;
    dateBasis = "balance_date";
  }
  // Record updates, connector sync times, and query times never date a balance.
  if (balances.last_updated_datetime_source === "source_reported") {
    updatedAt = sourceTimestamp(balances.last_updated_datetime);
    dateBasis = "source_reported";
  }
  if (updatedAt !== null) sourceRequire(Date.parse(updatedAt) <= Date.parse(fetchedAt) + 300000, "SOURCE_FUTURE_BALANCE_DATE");
  return { complete: true, allPagesFetched: true, updatedAt, sourceDateStatus: updatedAt === null ? "unknown" : "known", ...(dateBasis ? { dateBasis } : {}), basis: "observed_account_coverage" };
}
function sourceAccountType(account) {
  if (account.type === "investment" && account.subtype === "brokerage") return "brokerage";
  sourceRequire(account.type === "depository", "SOURCE_UNSUPPORTED_ACCOUNT_TYPE");
  if (account.subtype === "checking") return "checking";
  if (account.subtype === "savings") return "savings";
  sourceRequire(account.subtype === "cd" || account.subtype === "money market", "SOURCE_UNSUPPORTED_ACCOUNT_TYPE");
  return "cash";
}

// holdingsResponses is [{ queries: <exact submitted requests>, response: <raw
// tool result or unwrapped {results}> }]. The query is required because an empty
// page does not echo its account_id. Every cursor chain starts at null, keeps the
// same request shape, and ends at an observed has_more:false / next_cursor:null.
function normalizeAssetSnapshot({ linkedAccounts, holdingsResponses, fetchedAt, baselineSha256, policy } = {}) {
  const retrieved = sourceTimestamp(fetchedAt);
  sourceRequire(typeof baselineSha256 === "string" && /^[a-f0-9]{64}$/.test(baselineSha256), "SOURCE_INVALID_BASELINE_HASH");
  sourceRequire(Array.isArray(policy?.accountIds) && policy.accountIds.length > 0, "SOURCE_APPROVED_POLICY_REQUIRED");
  const approved = new Set(policy.accountIds.map(sourceId));
  sourceRequire(approved.size === policy.accountIds.length, "SOURCE_DUPLICATE_POLICY_ACCOUNT");
  const linked = unwrapFinancesResponse(linkedAccounts, "institutions");
  sourceRequire(Array.isArray(linked.institutions), "SOURCE_RESPONSE_SHAPE");
  const selected = new Map();
  for (const institution of linked.institutions) {
    sourceRequire(Array.isArray(institution?.accounts), "SOURCE_RESPONSE_SHAPE");
    for (const account of institution.accounts) {
      if (!approved.has(account?.account_id)) continue;
      sourceRequire(!selected.has(account.account_id), "SOURCE_DUPLICATE_ACCOUNT");
      sourceRequire(!institution.deleted_at && !institution.is_reset_tombstone, "SOURCE_DELETED_INSTITUTION");
      sourceComplete(institution.account_coverage, "accounts");
      const type = sourceAccountType(account);
      sourceCurrency(account.balances);
      const broker = type === "brokerage";
      const reportedTotal = broker && account.balances.current == null
        ? null : sourceRoundAssetCents(sourceAssetDecimal(account.balances.current));
      const reportedProof = sourceBalanceProof(account.balances, retrieved);
      const totalCents = broker ? 0 : reportedTotal;
      selected.set(account.account_id, {
        id: account.account_id, type, currency: "USD", totalCents,
        valuationBasis: broker ? "institution-holdings" : "account-balance",
        cashCents: broker ? 0 : totalCents, securitiesCents: 0,
        ...(broker ? {reportedBalance: {totalCents: reportedTotal, coverage: reportedProof}} : {}),
        coverage: {
          balances: broker
            ? {complete: true, allPagesFetched: true, updatedAt: null, sourceDateStatus: "unknown", basis: "complete_holdings_cash"}
            : reportedProof,
          holdings: { complete: true, allPagesFetched: true, updatedAt: null, sourceDateStatus: "unknown", basis: broker ? "observed_complete_holdings" : "depository_account_classification" }
        }
      });
    }
  }
  sourceRequire(selected.size === approved.size, "SOURCE_APPROVED_ACCOUNT_MISSING");
  sourceRequire(Array.isArray(holdingsResponses), "SOURCE_HOLDINGS_RESPONSES_REQUIRED");
  const pages = new Map();
  const stable = value => JSON.stringify(value, Object.keys(value).sort());
  const queryAllowed = new Set(["query_type", "account_id", "cursor", "limit", "order_by_field", "order_by_direction", "select_fields"]);
  const requiredFields = ["account_id", "security_id", "ticker_symbol", "is_cash_equivalent", "type", "quantity", "institution_price", "institution_value", "iso_currency_code"];
  const allowedFields = new Set([...requiredFields, "provider", "item_id", "account_name", "name", "subtype", "institution_price_as_of", "institution_price_datetime", "cost_basis", "unofficial_currency_code", "vested_quantity", "vested_value"]);
  for (const batch of holdingsResponses) {
    sourceRequire(Array.isArray(batch?.queries) && batch.queries.length > 0, "SOURCE_QUERY_CONTEXT_REQUIRED");
    const response = unwrapFinancesResponse(batch.response, "results");
    sourceRequire(Array.isArray(response.results) && response.results.length === batch.queries.length, "SOURCE_QUERY_RESULTS_MISSING");
    const indices = new Set();
    for (const result of response.results) {
      sourceRequire(Number.isSafeInteger(result?.index) && result.index >= 0 && result.index < batch.queries.length && !indices.has(result.index), "SOURCE_QUERY_INDEX_INVALID");
      indices.add(result.index);
      const query = batch.queries[result.index];
      sourceRequire(query && Object.keys(query).every(key => queryAllowed.has(key)) && query.query_type === "investment_holdings", "SOURCE_FILTERED_OR_UNSUPPORTED_QUERY");
      if (query.select_fields !== undefined && query.select_fields !== null) {
        sourceRequire(Array.isArray(query.select_fields) && requiredFields.every(field => query.select_fields.includes(field)) && query.select_fields.every(field => allowedFields.has(field)) && new Set(query.select_fields).size === query.select_fields.length, "SOURCE_INCOMPLETE_PROJECTION");
      }
      if (query.limit !== undefined) sourceRequire(Number.isSafeInteger(query.limit) && query.limit > 0, "SOURCE_INVALID_QUERY_LIMIT");
      if (query.order_by_field !== undefined && query.order_by_field !== null) sourceRequire(allowedFields.has(query.order_by_field), "SOURCE_INVALID_QUERY_ORDER");
      if (query.order_by_direction !== undefined && query.order_by_direction !== null) sourceRequire(["asc", "desc"].includes(query.order_by_direction), "SOURCE_INVALID_QUERY_ORDER");
      if (typeof query.account_id !== "string") sourceRequire(query.account_id && Object.keys(query.account_id).sort().join(",") === "op,val", "SOURCE_INVALID_ACCOUNT_FILTER");
      const accountId = typeof query.account_id === "string" ? query.account_id : query.account_id?.op === "eq" ? query.account_id.val : null;
      sourceId(accountId);
      sourceRequire(selected.get(accountId)?.type === "brokerage", "SOURCE_QUERY_ACCOUNT_MISMATCH");
      sourceRequire(result.query_type === "investment_holdings" && result.is_error === false, "SOURCE_HOLDINGS_QUERY_FAILED");
      const page = result.result;
      sourceRequire(page && Array.isArray(page.items) && typeof page.has_more === "boolean" && (page.next_cursor === null || typeof page.next_cursor === "string"), "SOURCE_HOLDINGS_PAGE_SHAPE");
      sourceRequire(page.has_more ? typeof page.next_cursor === "string" && page.next_cursor.length > 0 : page.next_cursor === null, "SOURCE_CURSOR_STATE_INVALID");
      const coverage = page.coverage || result.coverage;
      if (coverage) sourceRequire(coverage.availability === "ready" && coverage.is_complete_for_query === true && coverage.state === "complete", "SOURCE_INCOMPLETE_HOLDINGS_COVERAGE");
      const cursor = query.cursor ?? null;
      sourceRequire(cursor === null || (typeof cursor === "string" && cursor.length > 0), "SOURCE_CURSOR_STATE_INVALID");
      const base = { ...query, account_id: accountId }; delete base.cursor;
      const entries = pages.get(accountId) || new Map();
      sourceRequire(!entries.has(cursor), "SOURCE_DUPLICATE_PAGE");
      entries.set(cursor, { page, signature: stable(base) }); pages.set(accountId, entries);
    }
  }
  const positions = [];
  for (const account of selected.values()) {
    if (account.type !== "brokerage") continue;
    const entries = pages.get(account.id);
    sourceRequire(entries?.has(null), "SOURCE_HOLDINGS_FIRST_PAGE_MISSING");
    const visited = new Set(), securityIds = new Set(), tickers = new Set();
    const signature = entries.get(null).signature;
    let cursor = null, cashRows = 0;
    const values = [];
    while (true) {
      sourceRequire(!visited.has(cursor), "SOURCE_CURSOR_CYCLE");
      visited.add(cursor);
      const entry = entries.get(cursor);
      sourceRequire(entry && entry.signature === signature, "SOURCE_PAGE_MISSING_OR_QUERY_CHANGED");
      for (const row of entry.page.items) {
        sourceRequire(row?.account_id === account.id, "SOURCE_HOLDING_ACCOUNT_MISMATCH");
        const securityId = sourceSecurityId(row.security_id);
        sourceRequire(!securityIds.has(row.security_id), "SOURCE_DUPLICATE_SECURITY"); securityIds.add(row.security_id);
        sourceCurrency(row);
        const value = sourceRoundAssetCents(sourceAssetDecimal(row.institution_value));
        const type = typeof row.type === "string" ? row.type.toLowerCase() : "";
        sourceRequire(typeof row.is_cash_equivalent === "boolean", "SOURCE_CASH_CLASSIFICATION_MISSING");
        sourceRequire(!(type === "cash" && !row.is_cash_equivalent) && !(["equity", "stock", "etf"].includes(type) && row.is_cash_equivalent), "SOURCE_CASH_CLASSIFICATION_CONFLICT");
        if (row.is_cash_equivalent || type === "cash") {
          // Security valuation rounding must never move cash or buying power.
          const cashDecimal = sourceAssetDecimal(row.institution_value);
          sourceRequire(cashDecimal.units % cashDecimal.denominator === 0n, "SOURCE_CASH_SUBCENT_REQUIRES_REVIEW");
          if (row.quantity !== undefined && row.quantity !== null) sourceRequire(typeof row.quantity === "number" && Number.isFinite(row.quantity) && row.quantity >= 0, "SOURCE_INVALID_QUANTITY");
          if (row.institution_price !== undefined && row.institution_price !== null) sourceRequire(typeof row.institution_price === "number" && Number.isFinite(row.institution_price) && row.institution_price >= 0, "SOURCE_INVALID_PRICE");
          if (row.quantity != null && row.institution_price != null)
            sourceRequire(Math.abs(sourceCents(row.quantity * row.institution_price) - value) <= 1, "SOURCE_POSITION_VALUE_MISMATCH");
          values.push({securityId, rawValue: row.institution_value}); cashRows++; continue;
        }
        sourceRequire(["equity", "stock", "etf"].includes(type), "SOURCE_UNSUPPORTED_SECURITY_TYPE");
        sourceRequire(typeof row.ticker_symbol === "string" && /^[A-Z][A-Z0-9.-]{0,14}$/.test(row.ticker_symbol) && !["CASH", "CD"].includes(row.ticker_symbol), "SOURCE_INVALID_TICKER");
        sourceRequire(!tickers.has(row.ticker_symbol), "SOURCE_DUPLICATE_TICKER"); tickers.add(row.ticker_symbol);
        sourceRequire(typeof row.quantity === "number" && Number.isFinite(row.quantity) && row.quantity > 0, "SOURCE_INVALID_QUANTITY");
        sourceRequire(typeof row.institution_price === "number" && Number.isFinite(row.institution_price) && row.institution_price > 0, "SOURCE_INVALID_PRICE");
        sourceRequire(Math.abs(sourceCents(row.quantity * row.institution_price) - value) <= 1, "SOURCE_POSITION_VALUE_MISMATCH");
        const position = { accountId: account.id, securityId, ticker: row.ticker_symbol, type: type === "etf" ? "etf" : "stock", shares: row.quantity, valueCents: value };
        if (row.cost_basis !== null && row.cost_basis !== undefined) position.costBasisCents = sourceCents(row.cost_basis);
        let priceDate = null;
        if (row.institution_price_datetime !== null && row.institution_price_datetime !== undefined) {
          const timestamp = sourceTimestamp(row.institution_price_datetime);
          sourceRequire(Date.parse(timestamp) <= Date.parse(retrieved) + 300000, "SOURCE_FUTURE_PRICE_DATE");
          priceDate = timestamp.slice(0, 10);
        }
        if (row.institution_price_as_of !== null && row.institution_price_as_of !== undefined) priceDate = sourceDate(row.institution_price_as_of);
        if (priceDate) {
          sourceRequire(Date.parse(`${priceDate}T00:00:00Z`) <= Date.parse(retrieved), "SOURCE_FUTURE_PRICE_DATE");
          position.priceAsOf = priceDate;
        }
        values.push({securityId, rawValue: row.institution_value, position, markCents: sourceCents(row.quantity * row.institution_price)});
        positions.push(position);
      }
      if (!entry.page.has_more) break;
      cursor = entry.page.next_cursor;
    }
    sourceRequire(visited.size === entries.size, "SOURCE_ORPHAN_HOLDINGS_PAGE");
    sourceRequire(cashRows > 0, "SOURCE_EXPLICIT_CASH_HOLDING_REQUIRED");
    sourceRequire(cashRows === 1, "SOURCE_AMBIGUOUS_CASH_HOLDINGS");
    const cash = [], securities = [];
    for (const row of sourceAllocateAssetCents(values)) {
      if (row.position) {
        sourceRequire(Math.abs(row.markCents - row.cents) <= 1, "SOURCE_POSITION_VALUE_MISMATCH");
        row.position.valueCents = row.cents; securities.push(row.cents);
      } else cash.push(row.cents);
    }
    account.cashCents = sourceSum(cash); account.securitiesCents = sourceSum(securities);
    account.totalCents = sourceSum([account.cashCents, account.securitiesCents]);
  }
  const accounts = [...selected.values()].sort((a, b) => a.id.localeCompare(b.id));
  positions.sort((a, b) => a.accountId.localeCompare(b.accountId) || a.ticker.localeCompare(b.ticker));
  return {
    schemaVersion: 3, mode: "assets", source: "Finances", currency: "USD", fetchedAt: retrieved,
    previousCiphertextSha256: baselineSha256,
    coverage: { accountsComplete: true, allPagesFetched: true, accountIds: [...approved].sort() },
    accounts, positions,
    reconciliation: { basis: "holdings-and-depository-balances", independentSourceTotals: false,
      totalValueCents: sourceSum(accounts.map(account => account.totalCents)), cashCents: sourceSum(accounts.map(account => account.cashCents)) }
  };
}

// The caller supplies a policy containing only independently verified investment
// accounts. Exhausting these unfiltered query pages is not inception coverage.
// Provider `date` is its settlement date; order-initiation timestamps do not fill
// missing dates or establish a current source timestamp.
function normalizeTradeUpdates({ transactionResponses, policy, fetchedAt } = {}) {
  const retrieved = sourceTimestamp(fetchedAt);
  sourceRequire(Array.isArray(policy?.accountIds) && policy.accountIds.length > 0, "SOURCE_APPROVED_POLICY_REQUIRED");
  const approved = new Set(policy.accountIds.map(sourceId));
  sourceRequire(approved.size === policy.accountIds.length, "SOURCE_DUPLICATE_POLICY_ACCOUNT");
  sourceRequire(Array.isArray(transactionResponses), "SOURCE_TRANSACTION_RESPONSES_REQUIRED");
  const pages = new Map();
  const queryKeys = new Set(["query_type", "account_id", "cursor", "limit", "order_by_field", "order_by_direction", "select_fields"]);
  const requiredFields = ["account_id", "investment_transaction_id", "security_id", "date", "ticker_symbol", "is_cash_equivalent", "quantity", "price", "amount", "fees", "type", "subtype", "iso_currency_code"];
  const allowedFields = new Set([...requiredFields, "transaction_datetime", "cancel_transaction_id", "unofficial_currency_code"]);
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  for (const batch of transactionResponses) {
    sourceRequire(Array.isArray(batch?.queries) && batch.queries.length > 0, "SOURCE_QUERY_CONTEXT_REQUIRED");
    const response = unwrapFinancesResponse(batch.response, "results");
    sourceRequire(Array.isArray(response.results) && response.results.length === batch.queries.length, "SOURCE_QUERY_RESULTS_MISSING");
    const indices = new Set();
    for (const result of response.results) {
      sourceRequire(Number.isSafeInteger(result?.index) && result.index >= 0 && result.index < batch.queries.length && !indices.has(result.index), "SOURCE_QUERY_INDEX_INVALID");
      indices.add(result.index);
      const query = batch.queries[result.index];
      sourceRequire(query && typeof query === "object" && !Array.isArray(query) && Object.keys(query).every(key => queryKeys.has(key)) && query.query_type === "investment_transactions", "SOURCE_FILTERED_OR_UNSUPPORTED_QUERY");
      const accountId = sourceId(query.account_id);
      sourceRequire(approved.has(accountId), "SOURCE_QUERY_ACCOUNT_MISMATCH");
      sourceRequire(Number.isSafeInteger(query.limit) && query.limit >= 1 && query.limit <= 100, "SOURCE_INVALID_QUERY_LIMIT");
      sourceRequire(query.order_by_field === "date" && query.order_by_direction === "asc", "SOURCE_INVALID_QUERY_ORDER");
      if (query.select_fields !== undefined && query.select_fields !== null) {
        sourceRequire(Array.isArray(query.select_fields) && requiredFields.every(field => query.select_fields.includes(field)) && query.select_fields.every(field => allowedFields.has(field)) && new Set(query.select_fields).size === query.select_fields.length, "SOURCE_INCOMPLETE_PROJECTION");
      }
      sourceRequire(result.query_type === "investment_transactions" && result.is_error === false, "SOURCE_TRANSACTIONS_QUERY_FAILED");
      const page = result.result;
      sourceRequire(page && Array.isArray(page.items) && typeof page.has_more === "boolean" && (page.next_cursor === null || typeof page.next_cursor === "string"), "SOURCE_TRANSACTIONS_PAGE_SHAPE");
      sourceRequire(page.items.length <= query.limit, "SOURCE_PAGE_LIMIT_MISMATCH");
      sourceRequire(page.has_more ? typeof page.next_cursor === "string" && page.next_cursor.length > 0 : page.next_cursor === null, "SOURCE_CURSOR_STATE_INVALID");
      const cursor = query.cursor ?? null;
      sourceRequire(cursor === null || (typeof cursor === "string" && cursor.length > 0), "SOURCE_CURSOR_STATE_INVALID");
      const base = { ...query }; delete base.cursor;
      const entries = pages.get(accountId) || new Map();
      sourceRequire(!entries.has(cursor), "SOURCE_DUPLICATE_PAGE");
      entries.set(cursor, { page, signature: JSON.stringify(canonical(base)) }); pages.set(accountId, entries);
    }
  }
  const rows = [], transactionIds = new Set();
  const blockedKinds = new Set(["cancel", "cancelled", "canceled", "cancellation", "reversal", "corporate_action", "corporate action", "split", "stock_split", "stock split", "stocksplit", "reverse_split", "reverse split", "merger", "spinoff", "spin_off", "spin-off", "reorganization"]);
  // Exact Finances enum spelling; reinvestments and security-changing actions
  // deliberately remain unsupported instead of disappearing as cash activity.
  const ignoredSubtypes = {
    cash: new Set(["dividend", "qualified dividend", "non-qualified dividend", "interest", "interest receivable", "deposit", "withdrawal", "contribution", "distribution", "return of principal", "loan payment", "long-term capital gain", "short-term capital gain", "unqualified gain", "tax", "tax withheld", "non-resident tax"]),
    fee: new Set(["account fee", "fund fee", "legal fee", "management fee", "margin expense", "miscellaneous fee", "transfer fee", "trust fee"]),
    transfer: new Set(["transfer"])
  };
  for (const accountId of [...approved].sort()) {
    const entries = pages.get(accountId);
    sourceRequire(entries?.has(null), "SOURCE_TRANSACTIONS_FIRST_PAGE_MISSING");
    const visited = new Set(), signature = entries.get(null).signature;
    let cursor = null;
    while (true) {
      sourceRequire(!visited.has(cursor), "SOURCE_CURSOR_CYCLE"); visited.add(cursor);
      const entry = entries.get(cursor);
      sourceRequire(entry && entry.signature === signature, "SOURCE_PAGE_MISSING_OR_QUERY_CHANGED");
      for (const row of entry.page.items) {
        sourceRequire(row?.account_id === accountId, "SOURCE_TRANSACTION_ACCOUNT_MISMATCH");
        const id = sourceId(row.investment_transaction_id);
        sourceRequire(!transactionIds.has(id), "SOURCE_DUPLICATE_TRANSACTION"); transactionIds.add(id);
        sourceRequire(typeof row.type === "string" && typeof row.subtype === "string", "SOURCE_TRANSACTION_KIND_MISSING");
        sourceRequire(!blockedKinds.has(row.type) && !blockedKinds.has(row.subtype) && (row.cancel_transaction_id === undefined || row.cancel_transaction_id === null), "SOURCE_CANCEL_OR_CORPORATE_ACTION_UNSUPPORTED");
        const side = row.type;
        if (Object.prototype.hasOwnProperty.call(ignoredSubtypes, side)) {
          sourceRequire(ignoredSubtypes[side].has(row.subtype), "SOURCE_UNSUPPORTED_TRANSACTION_KIND");
          if (side === "transfer") {
            sourceRequire(row.quantity === undefined || row.quantity === null || (typeof row.quantity === "number" && Number.isFinite(row.quantity)), "SOURCE_INVALID_QUANTITY");
            const securityEvidence = row.is_cash_equivalent === false || (row.is_cash_equivalent !== true && ((typeof row.security_id === "string" && row.security_id.length > 0) || (typeof row.ticker_symbol === "string" && row.ticker_symbol.length > 0)));
            sourceRequire(!(row.quantity && securityEvidence), "SOURCE_SECURITY_TRANSFER_UNSUPPORTED");
          }
          continue;
        }
        sourceRequire((side === "buy" || side === "sell") && row.subtype === side, "SOURCE_UNSUPPORTED_TRADE_KIND");
        sourceRequire(row.is_cash_equivalent === false, "SOURCE_TRADE_CASH_CLASSIFICATION_INVALID");
        const securityId = sourceSecurityId(row.security_id);
        sourceCurrency(row);
        const date = sourceDate(row.date);
        sourceRequire(typeof row.ticker_symbol === "string" && /^[A-Z][A-Z0-9.-]{0,14}$/.test(row.ticker_symbol) && !["CASH", "CD"].includes(row.ticker_symbol), "SOURCE_INVALID_TICKER");
        sourceRequire(typeof row.quantity === "number" && Number.isFinite(row.quantity) && (side === "buy" ? row.quantity > 0 : row.quantity < 0), "SOURCE_TRADE_QUANTITY_SIGN_INVALID");
        sourceRequire(typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0, "SOURCE_INVALID_PRICE");
        sourceRequire(typeof row.amount === "number" && Number.isFinite(row.amount) && (side === "buy" ? row.amount > 0 : row.amount < 0), "SOURCE_TRADE_AMOUNT_SIGN_INVALID");
        const magnitude = sourceCents(Math.abs(row.amount));
        sourceRequire(magnitude > 0, "SOURCE_TRADE_AMOUNT_SIGN_INVALID");
        rows.push({ accountId, sourceId: id, securityId, date, ticker: row.ticker_symbol, side, shares: Math.abs(row.quantity), price: row.price, amountCents: side === "buy" ? magnitude : -magnitude, feesCents: sourceCents(row.fees) });
      }
      if (!entry.page.has_more) break;
      cursor = entry.page.next_cursor;
    }
    sourceRequire(visited.size === entries.size, "SOURCE_ORPHAN_TRANSACTIONS_PAGE");
  }
  rows.sort((a, b) => a.accountId.localeCompare(b.accountId) || a.date.localeCompare(b.date) || a.sourceId.localeCompare(b.sourceId));
  return { version: 1, source: "Finances", fetchedAt: retrieved, sourceAsOf: null, dateBasis: "provider-settlement-date", allPagesFetched: true, queriedFrom: null, historyFromInception: false, accountIds: [...approved].sort(), rows };
}

// Full-ledger normalization for a complete Finances investment export. Unlike
// normalizeTradeUpdates — whose post-cutoff trade channel contractually drops
// non-trade rows without validating their economics — this channel classifies
// every row into the ledger kinds the full-payload builder consumes (buy,
// sell, cash_interest, dividend, external_in, external_out). A ledger that
// silently drops cash movement can never reconcile, so any row that cannot be
// classified exactly fails closed instead of disappearing.
function normalizeLedgerTransactions({ transactionResponses, policy, fetchedAt } = {}) {
  const retrieved = sourceTimestamp(fetchedAt);
  sourceRequire(Array.isArray(policy?.accountIds) && policy.accountIds.length > 0, "SOURCE_APPROVED_POLICY_REQUIRED");
  const approved = new Set(policy.accountIds.map(sourceId));
  sourceRequire(approved.size === policy.accountIds.length, "SOURCE_DUPLICATE_POLICY_ACCOUNT");
  sourceRequire(Array.isArray(transactionResponses), "SOURCE_TRANSACTION_RESPONSES_REQUIRED");
  const pages = new Map();
  const queryKeys = new Set(["query_type", "account_id", "cursor", "limit", "order_by_field", "order_by_direction", "select_fields"]);
  const requiredFields = ["account_id", "investment_transaction_id", "security_id", "date", "ticker_symbol", "is_cash_equivalent", "quantity", "price", "amount", "fees", "type", "subtype", "iso_currency_code"];
  const allowedFields = new Set([...requiredFields, "transaction_datetime", "cancel_transaction_id", "unofficial_currency_code"]);
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  for (const batch of transactionResponses) {
    sourceRequire(Array.isArray(batch?.queries) && batch.queries.length > 0, "SOURCE_QUERY_CONTEXT_REQUIRED");
    const response = unwrapFinancesResponse(batch.response, "results");
    sourceRequire(Array.isArray(response.results) && response.results.length === batch.queries.length, "SOURCE_QUERY_RESULTS_MISSING");
    const indices = new Set();
    for (const result of response.results) {
      sourceRequire(Number.isSafeInteger(result?.index) && result.index >= 0 && result.index < batch.queries.length && !indices.has(result.index), "SOURCE_QUERY_INDEX_INVALID");
      indices.add(result.index);
      const query = batch.queries[result.index];
      sourceRequire(query && typeof query === "object" && !Array.isArray(query) && Object.keys(query).every(key => queryKeys.has(key)) && query.query_type === "investment_transactions", "SOURCE_FILTERED_OR_UNSUPPORTED_QUERY");
      const accountId = sourceId(query.account_id);
      sourceRequire(approved.has(accountId), "SOURCE_QUERY_ACCOUNT_MISMATCH");
      sourceRequire(Number.isSafeInteger(query.limit) && query.limit >= 1 && query.limit <= 100, "SOURCE_INVALID_QUERY_LIMIT");
      sourceRequire(query.order_by_field === "date" && query.order_by_direction === "asc", "SOURCE_INVALID_QUERY_ORDER");
      if (query.select_fields !== undefined && query.select_fields !== null) {
        sourceRequire(Array.isArray(query.select_fields) && requiredFields.every(field => query.select_fields.includes(field)) && query.select_fields.every(field => allowedFields.has(field)) && new Set(query.select_fields).size === query.select_fields.length, "SOURCE_INCOMPLETE_PROJECTION");
      }
      sourceRequire(result.query_type === "investment_transactions" && result.is_error === false, "SOURCE_TRANSACTIONS_QUERY_FAILED");
      const page = result.result;
      sourceRequire(page && Array.isArray(page.items) && typeof page.has_more === "boolean" && (page.next_cursor === null || typeof page.next_cursor === "string"), "SOURCE_TRANSACTIONS_PAGE_SHAPE");
      sourceRequire(page.items.length <= query.limit, "SOURCE_PAGE_LIMIT_MISMATCH");
      sourceRequire(page.has_more ? typeof page.next_cursor === "string" && page.next_cursor.length > 0 : page.next_cursor === null, "SOURCE_CURSOR_STATE_INVALID");
      const cursor = query.cursor ?? null;
      sourceRequire(cursor === null || (typeof cursor === "string" && cursor.length > 0), "SOURCE_CURSOR_STATE_INVALID");
      const base = { ...query }; delete base.cursor;
      const entries = pages.get(accountId) || new Map();
      sourceRequire(!entries.has(cursor), "SOURCE_DUPLICATE_PAGE");
      entries.set(cursor, { page, signature: JSON.stringify(canonical(base)) }); pages.set(accountId, entries);
    }
  }
  const rows = [], transactionIds = new Set();
  const blockedKinds = new Set(["cancel", "cancelled", "canceled", "cancellation", "reversal", "corporate_action", "corporate action", "split", "stock_split", "stock split", "stocksplit", "reverse_split", "reverse split", "merger", "spinoff", "spin_off", "spin-off", "reorganization"]);
  const cashIn = (base, kind, row) => {
    // Provider cash rows are signed by cash direction: a negative amount is
    // cash received into the account, a positive amount is cash paid out.
    sourceRequire(typeof row.amount === "number" && Number.isFinite(row.amount) && row.amount < 0, "SOURCE_LEDGER_SIGN_INVALID");
    const magnitude = sourceCents(-row.amount);
    sourceRequire(magnitude > 0, "SOURCE_LEDGER_AMOUNT_INVALID");
    rows.push({ ...base, kind, amountCents: magnitude });
  };
  const cashOut = (base, kind, row) => {
    sourceRequire(typeof row.amount === "number" && Number.isFinite(row.amount) && row.amount > 0, "SOURCE_LEDGER_SIGN_INVALID");
    const magnitude = sourceCents(row.amount);
    sourceRequire(magnitude > 0, "SOURCE_LEDGER_AMOUNT_INVALID");
    rows.push({ ...base, kind, amountCents: -magnitude });
  };
  for (const accountId of [...approved].sort()) {
    const entries = pages.get(accountId);
    sourceRequire(entries?.has(null), "SOURCE_TRANSACTIONS_FIRST_PAGE_MISSING");
    const visited = new Set(), signature = entries.get(null).signature;
    let cursor = null;
    while (true) {
      sourceRequire(!visited.has(cursor), "SOURCE_CURSOR_CYCLE"); visited.add(cursor);
      const entry = entries.get(cursor);
      sourceRequire(entry && entry.signature === signature, "SOURCE_PAGE_MISSING_OR_QUERY_CHANGED");
      for (const row of entry.page.items) {
        sourceRequire(row?.account_id === accountId, "SOURCE_TRANSACTION_ACCOUNT_MISMATCH");
        const id = sourceId(row.investment_transaction_id);
        sourceRequire(!transactionIds.has(id), "SOURCE_DUPLICATE_TRANSACTION"); transactionIds.add(id);
        sourceRequire(typeof row.type === "string" && typeof row.subtype === "string", "SOURCE_TRANSACTION_KIND_MISSING");
        sourceRequire(!blockedKinds.has(row.type) && !blockedKinds.has(row.subtype) && (row.cancel_transaction_id === undefined || row.cancel_transaction_id === null), "SOURCE_CANCEL_OR_CORPORATE_ACTION_UNSUPPORTED");
        sourceCurrency(row);
        const base = { accountId, id, date: sourceDate(row.date), status: "posted" };
        if (row.type === "buy" || row.type === "sell") {
          const side = row.type;
          sourceRequire(row.subtype === side, "SOURCE_UNSUPPORTED_TRADE_KIND");
          sourceRequire(row.is_cash_equivalent === false, "SOURCE_TRADE_CASH_CLASSIFICATION_INVALID");
          sourceSecurityId(row.security_id);
          sourceRequire(typeof row.ticker_symbol === "string" && /^[A-Z][A-Z0-9.-]{0,14}$/.test(row.ticker_symbol) && !["CASH", "CD"].includes(row.ticker_symbol), "SOURCE_INVALID_TICKER");
          sourceRequire(typeof row.quantity === "number" && Number.isFinite(row.quantity) && (side === "buy" ? row.quantity > 0 : row.quantity < 0), "SOURCE_TRADE_QUANTITY_SIGN_INVALID");
          sourceRequire(typeof row.price === "number" && Number.isFinite(row.price) && row.price > 0, "SOURCE_INVALID_PRICE");
          sourceRequire(typeof row.amount === "number" && Number.isFinite(row.amount) && (side === "buy" ? row.amount > 0 : row.amount < 0), "SOURCE_TRADE_AMOUNT_SIGN_INVALID");
          const magnitude = sourceCents(Math.abs(row.amount));
          sourceRequire(magnitude > 0, "SOURCE_TRADE_AMOUNT_SIGN_INVALID");
          sourceCents(row.fees);
          // The builder's sign convention is cash impact: buys are negative.
          rows.push({ ...base, kind: side, amountCents: side === "buy" ? -magnitude : magnitude, ticker: row.ticker_symbol, shares: Math.abs(row.quantity) });
        } else if (row.type === "cash" && ["dividend", "qualified dividend", "non-qualified dividend"].includes(row.subtype)) {
          cashIn(base, "dividend", row);
        } else if (row.type === "cash" && ["interest", "interest receivable"].includes(row.subtype)) {
          cashIn(base, "cash_interest", row);
        } else if (row.type === "cash" && ["deposit", "contribution"].includes(row.subtype)) {
          cashIn(base, "external_in", row);
        } else if (row.type === "cash" && row.subtype === "withdrawal") {
          cashOut(base, "external_out", row);
        } else if (row.type === "transfer" && row.subtype === "transfer") {
          // A transfer whose other leg is outside this export is an external
          // flow from this ledger's perspective. Pairing into the builder's
          // transfer kinds is only possible when both legs are present, and
          // the provider supplies no shared transfer id to pair by, so pairing
          // here would be inference. Security-bearing transfers stay blocked.
          sourceRequire(row.quantity === undefined || row.quantity === null || (typeof row.quantity === "number" && Number.isFinite(row.quantity)), "SOURCE_INVALID_QUANTITY");
          const securityEvidence = row.is_cash_equivalent === false || (row.is_cash_equivalent !== true && ((typeof row.security_id === "string" && row.security_id.length > 0) || (typeof row.ticker_symbol === "string" && row.ticker_symbol.length > 0)));
          sourceRequire(!(row.quantity && securityEvidence), "SOURCE_SECURITY_TRANSFER_UNSUPPORTED");
          if (typeof row.amount === "number" && Number.isFinite(row.amount) && row.amount < 0) cashIn(base, "external_in", row);
          else cashOut(base, "external_out", row);
        } else {
          // Fees, distributions, returns of principal, capital-gain credits,
          // taxes and every other kind have no representation in the builder's
          // ledger. Dropping one would silently break cash reconciliation.
          sourceRequire(false, "SOURCE_LEDGER_UNSUPPORTED_KIND");
        }
      }
      if (!entry.page.has_more) break;
      cursor = entry.page.next_cursor;
    }
    sourceRequire(visited.size === entries.size, "SOURCE_ORPHAN_TRANSACTIONS_PAGE");
  }
  // The builder orders the ledger by (date, sequence) and requires the pair
  // (account, date, sequence) to be unique, so sequence is assigned only after
  // a total sort by (date, account, id).
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.accountId.localeCompare(b.accountId) || a.id.localeCompare(b.id));
  const transactions = rows.map((row, sequence) => row.ticker !== undefined
    ? { accountId: row.accountId, id: row.id, date: row.date, kind: row.kind, amountCents: row.amountCents, status: row.status, sequence, ticker: row.ticker, shares: row.shares }
    : { accountId: row.accountId, id: row.id, date: row.date, kind: row.kind, amountCents: row.amountCents, status: row.status, sequence });
  return { version: 1, source: "Finances", fetchedAt: retrieved, sourceAsOf: null, dateBasis: "provider-settlement-date", allPagesFetched: true, queriedFrom: null, historyFromInception: false, accountIds: [...approved].sort(), transactions };
}

if (typeof module !== "undefined" && module.exports) module.exports = { FinancesSourceError, normalizeAssetSnapshot, normalizeTradeUpdates, normalizeLedgerTransactions, unwrapFinancesResponse };
