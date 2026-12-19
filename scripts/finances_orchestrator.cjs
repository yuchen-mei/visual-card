"use strict";

// Repo-owned user-confirmed income records (scripts/confirmed_income.json).
// The income channel folds these into its digest-locked audit on every run;
// see finances_income.cjs. The accountId is bound at snapshot-build time.
const CONFIRMED_INCOME = require("./confirmed_income.json");

// Runtime coordinator: inject the authenticated connector tools and the local
// fixed-program transport. This file cannot activate schedules or mint Git tokens.
(function install(root,factory){
 const api=factory();if(typeof module==="object"&&module.exports)module.exports=api;else root.VisualCardOrchestrator=api;
})(globalThis,function factory(){
 class OrchestrationError extends Error{constructor(code){super(code);this.code=code;}}
 function requireThat(ok,code){if(!ok)throw new OrchestrationError(code);}
 function errorCode(error){return typeof error?.code==="string"&&/^[A-Z_0-9]{1,80}$/.test(error.code)?error.code:"E_ORCHESTRATION";}
 const copy=value=>JSON.parse(JSON.stringify(value));
 const object=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);
 const canonical=value=>Array.isArray(value)?`[${value.map(canonical).join(",")}]`:object(value)?`{${Object.keys(value).sort().map(key=>JSON.stringify(key)+":"+canonical(value[key])).join(",")}}`:JSON.stringify(value);
 const same=(a,b)=>canonical(a)===canonical(b);
 const pretty=value=>JSON.stringify(value,null,2)+"\n";
 const MARKET_PATH="market.prices.json",RANGES_PATH="scripts/market_price_ranges.json";
 function coverStoredHistory(ranges,prices){
  // These dates control quote fetching, not drawdown strategy. Keep the active
  // ticker set fixed while ensuring future fetches retain every stored date.
  for(const ticker of Object.keys(ranges)){
   const first=prices[ticker]?.[0]?.date;
   if(first&&first<ranges[ticker])ranges[ticker]=first;
  }
 }
 function openingComparison(snapshot){
  const compared=copy(snapshot);
  // Brokerage summary balances are separately dated diagnostics. Holdings
  // valuation and every other account/coverage field still compare exactly.
  if(Array.isArray(compared.accounts))for(const account of compared.accounts)if(object(account)&&account.type==="brokerage")delete account.reportedBalance;
  return compared;
 }
 function openingOptions(deps){
  const authorization=deps.openingPositionAuthorization===undefined?undefined:copy(deps.openingPositionAuthorization);
  const ranges=deps.openingMarketRanges===undefined?undefined:copy(deps.openingMarketRanges);
  if(authorization===undefined){requireThat(ranges===undefined,"E_OPENING_AUTHORIZATION_REQUIRED");return {};}
  requireThat(object(authorization)&&Object.keys(authorization).sort().join(",")==="authorizationRef,historySha256,version"&&authorization.version===1
   &&typeof authorization.authorizationRef==="string"&&authorization.authorizationRef.trim().length>0&&authorization.authorizationRef.length<=512&&!/[\x00-\x1f\x7f]/.test(authorization.authorizationRef)
   &&typeof authorization.historySha256==="string"&&/^[a-f0-9]{64}$/.test(authorization.historySha256),"E_OPENING_AUTHORIZATION_INVALID");
  for(const name of ["readMarketBaseline","validateRanges","validateMarketData","parsePublicJSON","planRanges"])requireThat(typeof deps.market?.[name]==="function","E_OPENING_MARKET_DEPENDENCIES");
  if(ranges!==undefined)deps.market.validateRanges(ranges);
  return {authorization,ranges};
 }
 async function prepareOpeningMarket(baseline,requiredRanges,deps){
  const M=deps.market,base=copy(await M.readMarketBaseline(baseline.head,deps.publication));
  requireThat(base.head===baseline.head&&Array.isArray(base.files)&&base.files.length===2,"E_MARKET_BASELINE");
  const files=new Map();
  for(const file of base.files){
   requireThat(object(file)&&[MARKET_PATH,RANGES_PATH].includes(file.path)&&!files.has(file.path)&&typeof file.content==="string"
    &&typeof file.sha256==="string"&&/^[a-f0-9]{64}$/.test(file.sha256)&&await deps.hash(file.content)===file.sha256,"E_MARKET_BASELINE");
   files.set(file.path,file);
  }
  const oldMarket=files.get(MARKET_PATH),oldRanges=files.get(RANGES_PATH);
  const market=M.validateMarketData(M.parsePublicJSON(oldMarket.content)),ranges=M.validateRanges(M.parsePublicJSON(oldRanges.content));
  requireThat(same(market,base.market)&&same(ranges,base.ranges),"E_MARKET_BASELINE");
  const subset={};
  for(const [ticker,start] of Object.entries(requiredRanges||{}).sort(([a],[b])=>a<b?-1:a>b?1:0)){
   requireThat(start<=market.asOf,"E_OPENING_MARKET_RANGE");
   if(["SPY","QQQ"].includes(ticker)){
    requireThat(Object.hasOwn(ranges,ticker),"E_OPENING_PROTECTED_BENCHMARK");
    if(!Object.hasOwn(market.prices,ticker)||market.prices[ticker][0].date>start)subset[ticker]=start;
   }else if(!Object.hasOwn(ranges,ticker)||ranges[ticker]>start||!Object.hasOwn(market.prices,ticker))subset[ticker]=start;
  }
  const finalMarket=copy(market),finalRanges=copy(ranges);
  if(Object.keys(subset).length){
   requireThat(typeof deps.local.prepareMarket==="function","E_OPENING_MARKET_DEPENDENCIES");
   const refreshed=copy(await deps.local.prepareMarket({ranges:copy(subset),existingContent:oldMarket.content,end:market.asOf}));
   requireThat(refreshed.status==="validated"&&typeof refreshed.rangesContent==="string"&&typeof refreshed.marketContent==="string","E_OPENING_MARKET_RECEIPT");
   const observedRanges=M.validateRanges(M.parsePublicJSON(refreshed.rangesContent)),observed=M.validateMarketData(M.parsePublicJSON(refreshed.marketContent));
   requireThat(same(observedRanges,subset)&&observed.asOf===market.asOf,"E_OPENING_MARKET_RECEIPT");
   requireThat(Object.keys(observed.prices).every(ticker=>Object.hasOwn(market.prices,ticker)||Object.hasOwn(subset,ticker)),"E_OPENING_MARKET_SCOPE");
   for(const [ticker,rows] of Object.entries(market.prices))if(!Object.hasOwn(subset,ticker))requireThat(same(observed.prices[ticker],rows),"E_OPENING_MARKET_SCOPE");
   for(const [ticker,start] of Object.entries(subset)){
    requireThat(Array.isArray(observed.prices[ticker]),"E_OPENING_MARKET_RECEIPT");
    const oldRows=market.prices[ticker]||[],first=oldRows[0]?.date;
    // Provider overlap may be restated. Keep every stored date and close, and
    // accept only explicitly requested earlier history from this fetch.
    const earlier=observed.prices[ticker].filter(row=>row.date>=start&&(!first||row.date<first));
    finalMarket.prices[ticker]=[...earlier,...copy(oldRows)];
    if(!["SPY","QQQ"].includes(ticker))finalRanges[ticker]=Object.hasOwn(ranges,ticker)&&ranges[ticker]<start?ranges[ticker]:start;
   }
  }
  M.validateMarketData(finalMarket);coverStoredHistory(finalRanges,finalMarket.prices);M.validateRanges(finalRanges);
  const marketContent=same(finalMarket,market)?oldMarket.content:pretty(finalMarket);
  const rangesContent=same(finalRanges,ranges)?oldRanges.content:pretty(finalRanges);
  const marketSha256=await deps.hash(marketContent),rangesSha256=await deps.hash(rangesContent);
  requireThat(typeof marketSha256==="string"&&/^[a-f0-9]{64}$/.test(marketSha256)&&typeof rangesSha256==="string"&&/^[a-f0-9]{64}$/.test(rangesSha256),"E_OPENING_MARKET_HASH");
  return {market:finalMarket,ranges:finalRanges,marketContent,baselineFiles:copy(base.files),
   marketBinding:{baselineSha256:oldMarket.sha256,candidateSha256:marketSha256},
   changed:marketContent!==oldMarket.content||rangesContent!==oldRanges.content,
   files:[{path:RANGES_PATH,content:rangesContent,sha256:rangesSha256},{path:MARKET_PATH,content:marketContent,sha256:marketSha256}]};
 }
 async function completeOpeningEventMarket(opening,events,end,deps){
  const M=deps.market,plan=M.planRanges({ranges:copy(opening.ranges),prices:copy(opening.market.prices),events:copy(events)});
  const oldMarket=opening.baselineFiles.find(file=>file.path===MARKET_PATH),oldRanges=opening.baselineFiles.find(file=>file.path===RANGES_PATH);
  const originalMarket=M.parsePublicJSON(oldMarket.content),originalRanges=M.parsePublicJSON(oldRanges.content);
  const subset={},quoteAnchors={};
  for(const event of events){
   if(["SPY","QQQ"].includes(event.ticker))requireThat(Object.hasOwn(originalRanges,event.ticker),"E_OPENING_PROTECTED_BENCHMARK");
   if(event.kind==="closed")continue;
   const rows=opening.market.prices[event.ticker];
   // Benchmarks remain active; real earlier trades can require more historical
   // quotes and the final fetch range must cover those retained prices.
   let start=["SPY","QQQ"].includes(event.ticker)
    ? [plan.ranges[event.ticker],event.firstKnownBuyDate,...(rows?[rows[0].date]:[])].sort()[0]
    : plan.ranges[event.ticker];
   // A first provider settlement date need not have a daily close yet. Only a
   // wholly new symbol may request recent, real benchmark session dates as a
   // quote anchor; its own returned prices must independently prove coverage.
   // Existing histories and reopenings keep their original strict boundaries.
   if(event.kind==="opened"&&event.firstKnownBuyDate===event.date&&!rows
    &&!Object.hasOwn(originalMarket.prices,event.ticker)&&!Object.hasOwn(originalRanges,event.ticker)){
    const otherDates=new Set((originalMarket.prices.QQQ||[]).map(row=>row.date));
    const priorDates=(originalMarket.prices.SPY||[]).map(row=>row.date).filter(date=>otherDates.has(date)&&date<event.date
     &&Date.parse(`${event.date}T00:00:00Z`)-Date.parse(`${date}T00:00:00Z`)<=7*86400000);
    if(priorDates.length>=2){start=priorDates.at(-2);plan.ranges[event.ticker]=start;quoteAnchors[event.ticker]=event.date;}
   }
   if(!rows||rows[0].date>start||rows.at(-1).date<event.date)subset[event.ticker]=start;
  }
  const market=copy(opening.market);
  if(Object.keys(subset).length){
   requireThat(typeof deps.local.prepareMarket==="function"&&end>=market.asOf,"E_OPENING_MARKET_DEPENDENCIES");
   // The local fetcher binds this content to the immutable production file.
   // Keep the intermediate opening additions only in our in-memory merge.
   const refreshed=copy(await deps.local.prepareMarket({ranges:copy(subset),existingContent:oldMarket.content,end}));
   requireThat(refreshed.status==="validated"&&typeof refreshed.rangesContent==="string"&&typeof refreshed.marketContent==="string","E_OPENING_MARKET_RECEIPT");
   const ranges=M.validateRanges(M.parsePublicJSON(refreshed.rangesContent)),observed=M.validateMarketData(M.parsePublicJSON(refreshed.marketContent));
   // The latest real session can precede the UTC fetch date. It must still be
   // recent, and every requested series must cover its actual event below.
   const age=Date.parse(`${end}T00:00:00Z`)-Date.parse(`${observed.asOf}T00:00:00Z`);
   requireThat(same(ranges,subset)&&age>=0&&age<=7*86400000,"E_OPENING_MARKET_RECEIPT");
   requireThat(Object.keys(observed.prices).every(ticker=>Object.hasOwn(originalMarket.prices,ticker)||Object.hasOwn(subset,ticker)),"E_OPENING_MARKET_SCOPE");
   for(const [ticker,rows]of Object.entries(originalMarket.prices))if(!Object.hasOwn(subset,ticker))requireThat(same(observed.prices[ticker],rows),"E_OPENING_MARKET_SCOPE");
   let added=false;
   for(const [ticker,start]of Object.entries(subset)){
    const rows=observed.prices[ticker],event=events.find(event=>event.ticker===ticker);
    requireThat(Array.isArray(rows)&&rows.length>0&&rows[0].date===start&&rows.at(-1).date===observed.asOf,"E_OPENING_MARKET_RECEIPT");
    if(Object.hasOwn(quoteAnchors,ticker)){
     const prior=rows.filter(row=>row.date<=event.date).at(-1);
     requireThat(rows.length>=2&&prior&&Date.parse(`${event.date}T00:00:00Z`)-Date.parse(`${prior.date}T00:00:00Z`)<=7*86400000,"E_OPENING_MARKET_RECEIPT");
    }else requireThat(rows.at(-1).date>=event.date,"E_OPENING_MARKET_RECEIPT");
    const oldRows=market.prices[ticker]||[],dates=new Set(oldRows.map(row=>row.date));
    const extra=observed.prices[ticker].filter(row=>row.date>=start&&row.date<=end&&!dates.has(row.date));
    market.prices[ticker]=[...copy(oldRows),...extra].sort((a,b)=>a.date.localeCompare(b.date));
    if(extra.length)added=true;
   }
   if(added){market.asOf=observed.asOf;market.generatedAt=observed.generatedAt;}
  }
  M.validateMarketData(market);coverStoredHistory(plan.ranges,market.prices);M.validateRanges(plan.ranges);
  const marketContent=same(market,originalMarket)?oldMarket.content:same(market,opening.market)?opening.marketContent:pretty(market);
  const rangesContent=same(plan.ranges,originalRanges)?oldRanges.content:pretty(plan.ranges);
  const marketSha256=await deps.hash(marketContent),rangesSha256=await deps.hash(rangesContent);
  requireThat([marketSha256,rangesSha256].every(value=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value)),"E_OPENING_MARKET_HASH");
  return {...opening,market,ranges:copy(plan.ranges),marketContent,
   marketBinding:{baselineSha256:oldMarket.sha256,candidateSha256:marketSha256},
   changed:marketContent!==oldMarket.content||rangesContent!==oldRanges.content,
   files:[{path:RANGES_PATH,content:rangesContent,sha256:rangesSha256},{path:MARKET_PATH,content:marketContent,sha256:marketSha256}]};
 }
 function validateLocalReceipt(prepared,request,baseline,market){
  requireThat(prepared?.operationId===request.operationId&&prepared.expectedHead===baseline.head&&prepared.baselineSha256===baseline.sha256,"E_LOCAL_RECEIPT");
  if(market)requireThat(prepared.validatedMarketSha256===market.marketBinding.candidateSha256,"E_OPENING_MARKET_BINDING");
 }
 // Private raw IDs come from the live response only after matching an independent
 // approved hash set. New/missing asset accounts require review, never auto-adopt.
 async function approvedScope(linked,accountHashes,source,hash){
  requireThat(Array.isArray(accountHashes)&&accountHashes.length>0&&new Set(accountHashes).size===accountHashes.length&&accountHashes.every(h=>/^[a-f0-9]{64}$/.test(h)),"E_APPROVED_SCOPE_REQUIRED");
  accountHashes=[...accountHashes];
  const raw=copy(source.unwrapFinancesResponse(linked,"institutions"));
  const accounts=raw.institutions.flatMap(i=>i.accounts||[]).filter(a=>["investment","depository"].includes(a.type));
  const observed=await Promise.all(accounts.map(a=>hash(a.account_id)));
  requireThat(new Set(observed).size===observed.length&&observed.length===accountHashes.length&&observed.every(h=>accountHashes.includes(h)),"E_ACCOUNT_SCOPE_CHANGED");
  return accounts;
 }
 async function readHoldings(accounts,deps){
  const holdingsResponses=[];
  for(const account of accounts.filter(a=>a.type==="investment")){
   let cursor;const seen=new Set();
   for(let page=0;page<50;page++){
    const query={query_type:"investment_holdings",account_id:account.account_id,limit:500,...(cursor?{cursor}:{})};
    const submitted=copy(query);
    const response=copy(await deps.finances.query({queries:[copy(query)]}));holdingsResponses.push({queries:[submitted],response});
    const result=deps.source.unwrapFinancesResponse(response,"results").results;
    requireThat(result.length===1&&result[0].index===0&&!result[0].is_error,"E_HOLDINGS_QUERY");
    const payload=result[0].result;
    if(payload?.has_more===false){requireThat(payload.next_cursor===null||payload.next_cursor===undefined,"E_PAGINATION");cursor=null;break;}
    requireThat(payload?.has_more===true&&typeof payload.next_cursor==="string"&&payload.next_cursor.length>0&&!seen.has(payload.next_cursor),"E_PAGINATION");
    seen.add(payload.next_cursor);cursor=payload.next_cursor;
   }
   requireThat(cursor===null,"E_PAGINATION_LIMIT");
  }
  return holdingsResponses;
 }
 async function runIteration(request,deps){
  let phase="preflight";
  try{
   requireThat(request&&Object.keys(request).every(k=>["operationId","accountHashes","publish"].includes(k)),"E_REQUEST");
   request=copy(request);
   requireThat(typeof request.operationId==="string"&&/^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/.test(request.operationId),"E_OPERATION_ID");
   requireThat(request.publish===undefined||typeof request.publish==="boolean","E_PUBLISH_FLAG");
   for(const name of ["hash","now"])requireThat(typeof deps?.[name]==="function","E_DEPENDENCIES");
   requireThat(typeof deps?.finances?.getLinkedAccounts==="function"&&typeof deps.finances.query==="function"&&typeof deps.local?.prepare==="function"&&typeof deps.source?.normalizeAssetSnapshot==="function"&&typeof deps.source?.normalizeTradeUpdates==="function"&&typeof deps.publisher?.readBaseline==="function"&&typeof deps.publisher.publishData==="function","E_DEPENDENCIES");
   const opening=openingOptions(deps);
   const separation=deps.currentSnapshotLedgerSeparation===undefined?undefined:copy(deps.currentSnapshotLedgerSeparation);
   if(separation!==undefined)requireThat(object(separation)&&Object.keys(separation).sort().join(",")==="authorizationRef,version"&&separation.version===1
    &&typeof separation.authorizationRef==="string"&&separation.authorizationRef.trim().length>0&&separation.authorizationRef.length<=512&&!/[\x00-\x1f\x7f]/.test(separation.authorizationRef),"E_CURRENT_SNAPSHOT_AUTHORIZATION_INVALID");
   phase="github_read";
   const baseline=copy(await deps.publisher.readBaseline(deps.publication));
   phase="finances_read";
   const linked=copy(await deps.finances.getLinkedAccounts({}));
   const accounts=await approvedScope(linked,request.accountHashes,deps.source,deps.hash);
   const holdingsResponses=await readHoldings(accounts,deps);
   const policy={accountIds:accounts.map(a=>a.account_id)};
   if(opening.authorization!==undefined)policy.openingPositionAuthorization=copy(opening.authorization);
   if(separation!==undefined)policy.currentSnapshotLedgerSeparation=copy(separation);
   if(deps.positionAccountHashes!==undefined){
    const scope=copy(deps.positionAccountHashes),investment=accounts.filter(a=>a.type==="investment");
    requireThat(Array.isArray(scope)&&scope.length===1&&scope.every(h=>/^[a-f0-9]{64}$/.test(h)),"E_POSITION_SCOPE");
    requireThat(investment.length===1&&await deps.hash(investment[0].account_id)===scope[0],"E_POSITION_SCOPE");
    policy.positionAccountIds=investment.map(a=>a.account_id);
   }
   const snapshot=deps.source.normalizeAssetSnapshot({linkedAccounts:linked,holdingsResponses,fetchedAt:new Date(deps.now()).toISOString(),baselineSha256:baseline.sha256,policy});
   const openingStartSnapshot=opening.authorization===undefined?undefined:openingComparison(snapshot);
   const transactionResponses=[];
   const investmentAccounts=accounts.filter(a=>a.type==="investment");
   for(const account of investmentAccounts){
    let cursor;const seen=new Set();
    for(let page=0;page<500;page++){
     const query={query_type:"investment_transactions",account_id:account.account_id,limit:20,order_by_field:"date",order_by_direction:"asc",...(cursor?{cursor}:{})};
     const response=copy(await deps.finances.query({queries:[copy(query)]}));
     transactionResponses.push({queries:[copy(query)],response});
     const results=deps.source.unwrapFinancesResponse(response,"results").results;
     requireThat(results.length===1&&results[0].index===0&&!results[0].is_error,"E_TRANSACTIONS_QUERY");
     const payload=results[0].result;
     if(payload?.has_more===false){requireThat(payload.next_cursor===null||payload.next_cursor===undefined,"E_PAGINATION");cursor=null;break;}
     requireThat(payload?.has_more===true&&typeof payload.next_cursor==="string"&&payload.next_cursor.length>0&&!seen.has(payload.next_cursor),"E_PAGINATION");
     seen.add(payload.next_cursor);cursor=payload.next_cursor;
    }
    requireThat(cursor===null,"E_PAGINATION_LIMIT");
   }
   snapshot.tradeUpdates=deps.source.normalizeTradeUpdates({transactionResponses,policy:{accountIds:investmentAccounts.map(a=>a.account_id)},fetchedAt:snapshot.fetchedAt});
   if(typeof deps.source.normalizeLedgerTransactions==="function"){
    // Same complete transaction window, second consumer: the dated income
    // channel. The ledger normalizer fails closed on any row it cannot
    // classify exactly, so an unclassifiable cash row stops the iteration
    // instead of silently dropping income the annual view must count.
    const ledger=deps.source.normalizeLedgerTransactions({transactionResponses,policy:{accountIds:investmentAccounts.map(a=>a.account_id)},fetchedAt:snapshot.fetchedAt});
    snapshot.incomeUpdates={version:1,source:"Finances",fetchedAt:ledger.fetchedAt,sourceAsOf:ledger.sourceAsOf,
     dateBasis:ledger.dateBasis,allPagesFetched:ledger.allPagesFetched,queriedFrom:ledger.queriedFrom,
     historyFromInception:false,accountIds:copy(ledger.accountIds),
     rows:ledger.transactions.filter(t=>t.kind==="dividend"||t.kind==="cash_interest")
      .map(t=>({accountId:t.accountId,sourceId:t.id,date:t.date,kind:t.kind,amountCents:t.amountCents}))};
    // User-confirmed income records are re-supplied on every run from the
    // repo-owned config, bound to the single in-scope brokerage account.
    // With any other account shape the input is left absent, and the income
    // channel then fails closed if a confirmed record was ever accepted.
    if(ledger.accountIds.length===1&&CONFIRMED_INCOME?.version===1&&Array.isArray(CONFIRMED_INCOME.records)){
     snapshot.confirmedIncome={version:1,rows:CONFIRMED_INCOME.records.map(r=>({accountId:ledger.accountIds[0],
      sourceId:r.sourceId,date:r.date,kind:r.kind,amountCents:r.amountCents}))};
    }
   }
   let openingMarket;
   if(opening.authorization!==undefined){
    const endingLinked=copy(await deps.finances.getLinkedAccounts({}));
    const endingAccounts=await approvedScope(endingLinked,request.accountHashes,deps.source,deps.hash);
    const endingHoldings=await readHoldings(endingAccounts,deps);
    const endingSnapshot=deps.source.normalizeAssetSnapshot({linkedAccounts:endingLinked,holdingsResponses:endingHoldings,fetchedAt:snapshot.fetchedAt,baselineSha256:baseline.sha256,policy:copy(policy)});
    // This detects changes between reads; it is not evidence of a source time.
    requireThat(same(openingStartSnapshot,openingComparison(endingSnapshot)),"E_SOURCE_SNAPSHOT_CHANGED_DURING_READ");
    phase="market_preparation";openingMarket=await prepareOpeningMarket(baseline,opening.ranges,deps);
   }
   const prepareArgs=()=>({operationId:request.operationId,baseline:copy(baseline),snapshot:copy(snapshot),policy:copy(policy),
    ...(openingMarket?{marketContent:openingMarket.marketContent,marketBinding:copy(openingMarket.marketBinding)}:{})});
   let plannedEvents;
   if(openingMarket&&deps.positionAccountHashes!==undefined){
    phase="local_validation";
    requireThat(typeof deps.market.validateEvents==="function"&&typeof deps.release?.publishRelease==="function","E_POSITION_RECEIPT");
    const planned=copy(await deps.local.prepare({...prepareArgs(),planOnly:true}));
    validateLocalReceipt(planned,request,baseline,openingMarket);
    requireThat(planned.status==="planned"&&planned.publishable===false&&planned.candidateCreated===false
     &&["content","candidatePath","validatedSha256"].every(key=>!Object.hasOwn(planned,key)),"E_POSITION_PLAN_RECEIPT");
    plannedEvents=copy(deps.market.validateEvents(planned.positionEvents));
    phase="market_preparation";
    openingMarket=await completeOpeningEventMarket(openingMarket,plannedEvents,snapshot.fetchedAt.slice(0,10),deps);
   }
   phase="local_validation";
   const prepared=copy(await deps.local.prepare(prepareArgs()));
   validateLocalReceipt(prepared,request,baseline,openingMarket);
   let events=[];
   if(deps.positionAccountHashes!==undefined){
    requireThat(typeof deps.market?.validateEvents==="function"&&typeof deps.release?.publishRelease==="function"&&Array.isArray(prepared.positionEvents),"E_POSITION_RECEIPT");
    events=copy(deps.market.validateEvents(prepared.positionEvents));
   }else requireThat(prepared.positionEvents===undefined,"E_POSITION_SCOPE");
   if(plannedEvents!==undefined)requireThat(same(events,plannedEvents),"E_POSITION_PLAN_CHANGED");
   if(prepared.status==="unchanged"){
    requireThat(events.length===0,"E_POSITION_RECEIPT");
    requireThat(!openingMarket?.changed,"E_OPENING_MARKET_WITHOUT_DATA_CHANGE");
    return {status:"unchanged",notify:false,operationId:request.operationId};
   }
   requireThat(prepared.status==="validated"&&typeof prepared.content==="string"&&await deps.hash(prepared.content)===prepared.validatedSha256,"E_LOCAL_RECEIPT");
   requireThat(!openingMarket?.changed||(prepared.content!==baseline.content&&prepared.validatedSha256!==baseline.sha256),"E_OPENING_MARKET_WITHOUT_DATA_CHANGE");
   let files;
   if(openingMarket?.changed){
    requireThat(typeof deps.release?.publishRelease==="function","E_OPENING_MARKET_DEPENDENCIES");
    files=[{path:"data.enc.json",content:prepared.content,sha256:prepared.validatedSha256},...openingMarket.files];
   }
   if(events.length&&!openingMarket){
    phase="market_preparation";
    const marketBase=copy(await deps.market.readMarketBaseline(baseline.head,deps.publication));
    requireThat(marketBase.head===baseline.head,"E_MARKET_BASELINE");
    const plan=deps.market.planRanges({ranges:copy(marketBase.ranges),prices:copy(marketBase.market.prices),events:copy(events)});
    if(plan.changed){
     requireThat(typeof deps.local.prepareMarket==="function","E_DEPENDENCIES");
     const refreshed=copy(await deps.local.prepareMarket({ranges:copy(plan.ranges),existingContent:marketBase.files.find(f=>f.path==="market.prices.json").content,end:snapshot.fetchedAt.slice(0,10)}));
     requireThat(refreshed.status==="validated"&&typeof refreshed.rangesContent==="string"&&typeof refreshed.marketContent==="string","E_MARKET_RECEIPT");
     const ranges=deps.market.validateRanges(JSON.parse(refreshed.rangesContent)),market=deps.market.validateMarketData(JSON.parse(refreshed.marketContent));
     requireThat(JSON.stringify(Object.entries(ranges).sort())===JSON.stringify(Object.entries(plan.ranges).sort()),"E_MARKET_RECEIPT");
     // Retain every known historical date, including all closed securities.
     for(const [ticker,rows] of Object.entries(marketBase.market.prices)){
      const dates=new Set((market.prices[ticker]||[]).map(row=>row.date));
      requireThat(rows.every(row=>dates.has(row.date)),"E_MARKET_HISTORY_LOSS");
     }
     files=[{path:"data.enc.json",content:prepared.content,sha256:prepared.validatedSha256}];
     for(const [path,content] of [["scripts/market_price_ranges.json",refreshed.rangesContent],["market.prices.json",refreshed.marketContent]]){
      const old=marketBase.files.find(file=>file.path===path);
      requireThat(old&&await deps.hash(old.content)===old.sha256,"E_MARKET_BASELINE");
      if(content!==old.content)files.push({path,content,sha256:await deps.hash(content)});
     }
    }
   }
   phase=request.publish===true?"publication":"publication_preflight";
   const result=files
    ? await deps.release.publishRelease({operationId:request.operationId,expectedHead:baseline.head,expectedSourceHashes:Object.fromEntries(files.map(file=>[file.path,file.sha256])),files,publish:request.publish===true},deps.publication)
    : await deps.publisher.publishData({operationId:request.operationId,expectedHead:baseline.head,expectedCipherSha256:baseline.sha256,content:prepared.content,validatedSha256:prepared.validatedSha256,publish:request.publish===true},deps.publication);
   if(["published","validated","dry_run","unchanged"].includes(result.status))return {...result,operationId:request.operationId,notify:result.status==="published"&&events.length>0,...(events.length?{positionEvents:events,eventsReady:result.status==="published"}:{})};
   return {...result,operationId:request.operationId,phase,notify:true};
  }catch(error){return {status:"failed",operationId:request?.operationId,phase,code:errorCode(error),notify:true,productionPreserved:!["publication"].includes(phase)};}
 }
 return {runIteration,approvedScope,OrchestrationError};
});
