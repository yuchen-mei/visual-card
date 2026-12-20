# visual-card

Rendered Website: https://yuchen-mei.github.io/visual-card/

个人持仓可视化网站。投资数据以与网页兼容的密文保存，每日由管线用真实账户数据校验后更新。

## 所有权与维护（2026-12-19 起）

- 本网站的**开发、维护与数据更新已由久留美（Kurumi）完全接管**（用户 2026-12-19 正式授权）。原「外部开发者主导开发、久留美只负责数据同步」的分工取消，因分工而设的隔离门槛（同步方不得改代码、发布工具不得新建文件等）已拆除。
- 质量纪律保留为自我纪律，不因接管而放松：**测试全过才推、发布前快照、发布后 head/哈希/重放验收、无法解释的持仓/现金差异停下、PAT 401/403 停下**。凡动过页面的推送，须附 iPhone 宽度（约 390px）与桌面宽度两张渲染截图验收。

## 收益口径说明

网站同时呈现两个口径，含义不同、互不替代：

- **累计收益（首页 headline）**：当前总值 vs 用户确认本金 $370,000（`userConfirmedCapital`），由 `applyUserConfirmedReturnMethod` 锚定。其中「现金利息/已止盈收益」为累计聚合 $11,858.36（已止盈 $8,858.36 + 现金利息 $3,000，后者为用户确认的 CD 利息），是无日期的累计数，**不读** `income[]`，因此与年度视图不存在双重计数。
- **年度收益（年度收益区）**：逐年「期末市值 − 年初市值 − 当年净投入（买入 − 卖出）」的股票盈亏（卖出实现盈亏已含其中），**加上带日期的股息/现金利息记录**（`income[]`）；收益率 % 为 Modified Dietz，分子为股票盈亏 + 收入（2026-12-19 起）。
- **收入入账范围**：股息与现金利息自 **2025-10-31**（Plaid 交易窗口起点）起逐笔带真实日期入账，日期取自券商流水、无一编造（`incomeDatesInvented: false`）。**2025 年为自 2025-10-31 起的窗口期数据，非全年**，页面年度区有明确标注。窗口之前的收入不在 `income[]` 内（其累计影响保留在 headline 的聚合口径中）。
- 参考值（2026-12-19 发布数据）：累计收益 +$9,397.48（+2.62%）；2026 年初至今 **+$4,655.60（+2.82%）**，其中股票 −$2,708.91、收入 +$7,364.51（股息 $793.96 + 现金利息 $6,570.55）。收入 $7,364.51 中含两条用户确认记录（经 `scripts/confirmed_income.json` 正式入口入账）：美国银行 CD 利息 $3,000（2026-10-23）与未解释残差口径调整 $196.21（2026-12-19，标注为用户口径调整、非一笔真实利息流水）。差额说明同步更新：2026 对账差额中，Robinhood App 总值与 Plaid 余额差 $1,120.74 与现金利息应计/入账时点差约 $150.43 按用户决定**不做填补**、逐项列示；其余 $196.21 已按用户口径归入现金利息（即上述第二条确认记录）。券商 App 口径的 2026 YTD 为 +$2,926.77（Robinhood）；本站按用户口径计入 CD 利息 $3,000（Robinhood 将其作为入金剥离），故本站年度数高于券商口径属口径差异、非对账错误。

## 每日更新（当前运行方式）

- 每日 20:00（America/Los_Angeles）运行：从 Plaid（只读）读取 **Robinhood 券商账户（尾号 5353）+ Robinhood 储蓄账户（尾号 6507）** 的持仓、现金与交易，经仓库管线全套校验后发布。统计范围**不含任何支票账户**（含 BofA 与 Robinhood 的 checking）。
- 发布走专用细粒度 PAT 的 Git Data API 通道（helper `github_pat.py`，仓库外保管）：单文件单提交、期望-head 校验、fast-forward-only；发布前写 publish journal（intent），发布后核对 head、文件哈希与线上 raw 哈希，并以新基线重放一次期望 `unchanged`。通常只改 `data.enc.json`；行情文件确有变化时才同批提交 `market.prices.json`。
- 适配层、部署配置与调度状态不在本仓库内，单独保管。更新契约的权威说明见 [运行说明](docs/finances-update.md)。

## 架构与关键模块

数据流：Plaid（只读）→ 适配器组装快照 → 来源规范化与分类 → 交易/收入审计合并 → 资产构建 → 加密 `data.enc.json` → PAT 通道发布 → GitHub Pages 渲染。

| 模块 | 职责 |
| --- | --- |
| `scripts/finances_source.cjs` | 来源规范化：`normalizeTradeUpdates`（交易通道）与 `normalizeLedgerTransactions`（全账本分类器：buy/sell/dividend/cash_interest/external/transfer 分类，未知 kind fail-closed）。 |
| `scripts/finances_income.cjs` | 带日期收入的受审计合并通道（`applyIncomeUpdates`）：digest 锁定、只追加不改写、无审计背书的条目拒绝收编、通道建立后来源缺失即硬失败；强制窗口覆盖（`historyFromInception: false`）。 |
| `scripts/finances_trades.cjs` | 交易合并与审计（结算日口径），模式与收入通道同构。 |
| `scripts/update_finances.cjs` | 构建入口：`buildPayload` / `buildAssetPayload`、用户确认收益法 `applyUserConfirmedReturnMethod`、信封加解密与浏览器契约校验。 |
| `scripts/finances_orchestrator.cjs` | 编排：对同一份交易窗口同时组装 tradeUpdates 与 incomeUpdates。 |
| `index.html` / `index.preview.html` | 渲染层（两文件保持逐字节一致）：解密、持仓/收益/交易展示、年度收益计算（`computeAnnualSummary`，与管线复算口径一致）。 |
| `data.enc.json` | 加密账本，网站唯一数据源。信封格式 `{version, kdf: "PBKDF2-SHA256", iterations: 250000, cipher: "AES-256-GCM", salt, iv, ciphertext}`（base64）。**只能由管线重写**——`tradeSync` / `incomeSync` 的 id/digest 审计链绑定账户身份，手工编辑或外部工具重造会断裂审计链、令每日更新停机审查。 |
| `market.prices.json` | 行情价格数据，由 `.github/workflows/update-market-prices.yml` 与管线行情环节维护，不要手工改。 |
| `scripts/market_price_ranges.json` | 期初行情区间基线，管线的哈希绑定校验对象，不要改动。 |

## 开发纪律（接管后现行版）

- 改动 `scripts/finances_*.cjs`、`data.enc.json` 格式或收益公式前，先跑通全套测试（JS 28 文件 615 项 + Python 测试），并保证每日管线对现有 `data.enc.json` 能做无变化重放（`unchanged`）。
- 页面改动必须保留解密契约（同口令、同信封参数）与字段读取口径；改动后按所有权一节的截图纪律验收。
- `.nojekyll` 与 `.github/workflows/update-market-prices.yml` 保持原样：GitHub Pages 发布与行情自动更新依赖它们。
- 发布约定不变：绑定基线提交的单文件提交、期望-head 校验；head 被第三方推进（E_HEAD_MOVED）时停下按新基线重跑，绝不强推。
