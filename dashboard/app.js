(function () {
  'use strict';

  const radar = window.RADAR;
  const root = document.getElementById('app');
  if (!radar || !Array.isArray(radar.rows)) {
    root.innerHTML = '<div class="noscript-box">Missing window.RADAR dataset (../data.js).</div>';
    return;
  }

  const state = {
    tab: 'board', // 'board' | 'live' | 'model' | 'compare'
    search: '',
    category: 'ALL',
    chain: 'ALL',
    cohort: 'all', // 'all' | 'watchlist' | 'early'
    sortKey: 'rank',
    sortDir: 'asc',
    selectedSlug: null,
    compareSlugs: [],
    checkedSteps: Object.create(null),
    simPrior: radar.config.prior_weight,
    simMomAmp: radar.config.momentum_amplitude,
    simMatSpan: radar.config.maturity_span,
  };

  const rowBySlug = new Map(radar.rows.map((r) => [r.slug, r]));
  const catMultMap = new Map(radar.category_multiples.map((c) => [c.category, c]));
  const maxImplied = Math.max(...radar.rows.map((r) => r.implied_value_usd), 1);

  const categoryCounts = new Map();
  const chainCounts = new Map();
  for (const r of radar.rows) {
    categoryCounts.set(r.category, (categoryCounts.get(r.category) || 0) + 1);
    for (const c of r.chains) {
      chainCounts.set(c, (chainCounts.get(c) || 0) + 1);
    }
  }
  const sortedCategories = [...categoryCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const sortedChains = [...chainCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const totalBoardTvl = radar.rows.reduce((s, r) => s + r.tvl_usd, 0);
  const totalImplied = radar.rows.reduce((s, r) => s + r.implied_value_usd, 0);
  const topRow = radar.rows[0];

  function esc(val) {
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtUsd(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    const abs = Math.abs(n);
    if (abs >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (abs >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    return '$' + Math.round(n).toLocaleString('en-US');
  }

  function fmtFullUsd(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    return '$' + Math.round(n).toLocaleString('en-US');
  }

  function fmtPct(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '<span class="flat">n/a</span>';
    const cls = v > 0.05 ? 'pos' : v < -0.05 ? 'neg' : 'flat';
    const sign = v > 0 ? '+' : '';
    return `<span class="${cls}">${sign}${v.toFixed(1)}%</span>`;
  }

  function fmtMult(v) {
    return Number.isFinite(v) ? v.toFixed(3) + 'x' : '—';
  }

  function filteredRows() {
    const q = state.search.trim().toLowerCase();
    const list = radar.rows.filter((r) => {
      if (state.cohort === 'watchlist' && !r.on_watchlist) return false;
      if (state.cohort === 'early' && r.on_watchlist) return false;
      if (state.category !== 'ALL' && r.category !== state.category) return false;
      if (state.chain !== 'ALL' && !r.chains.includes(state.chain)) return false;
      if (q) {
        const hay = `${r.name} ${r.slug} ${r.category} ${r.chains.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const dir = state.sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      let cmp = 0;
      switch (state.sortKey) {
        case 'rank':
          cmp = a.rank - b.rank;
          break;
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'category':
          cmp = a.category.localeCompare(b.category);
          break;
        case 'chains':
          cmp = (a.chains[0] || '').localeCompare(b.chains[0] || '') || a.chains.length - b.chains.length;
          break;
        case 'tvl':
          cmp = a.tvl_usd - b.tvl_usd;
          break;
        case 'change_7d':
          cmp = (a.change_7d ?? -9999) - (b.change_7d ?? -9999);
          break;
        case 'mult':
          cmp = a.category_multiple - b.category_multiple;
          break;
        case 'implied':
          cmp = a.implied_value_usd - b.implied_value_usd;
          break;
        default:
          cmp = a.rank - b.rank;
      }
      return cmp * dir || a.rank - b.rank;
    });
    return list;
  }

  function sortHeader(key, label, numClass) {
    const isSorted = state.sortKey === key;
    const arrow = isSorted ? (state.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
    const cls = `sortable${numClass ? ' num' : ''}${isSorted ? ' sorted' : ''}`;
    return `<th class="${cls}" data-sort="${key}">${label}${arrow}</th>`;
  }

  function renderHeader() {
    return `
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" stroke-width="2">
              <circle cx="12" cy="12" r="9" stroke-opacity="0.35"/>
              <circle cx="12" cy="12" r="5" stroke-opacity="0.65"/>
              <path d="M12 12 L19 6" stroke-linecap="round"/>
              <circle cx="12" cy="12" r="1.6" fill="#34d399" stroke="none"/>
            </svg>
          </div>
          <div>
            <h1>TOKEN LAUNCH RADAR</h1>
            <p class="brand-sub">Pre-token DeFi valuation &amp; protocol-specific farm playbooks (live tokens strictly excluded from board)</p>
          </div>
        </div>
        <div class="topbar-right">
          <span class="meta-pill">as_of ${esc(radar.as_of)} · ${radar.total_scanned} scanned · ${radar.watchlist_size} WL + ${radar.early_size} early</span>
          <nav class="tabs" aria-label="Views">
            <button class="tab-btn${state.tab === 'board' ? ' active' : ''}" data-tab="board">Launch Board (${radar.board_size})</button>
            <button class="tab-btn${state.tab === 'live' ? ' active' : ''}" data-tab="live">Live Comps (${radar.live_token_total})</button>
            <button class="tab-btn${state.tab === 'model' ? ' active' : ''}" data-tab="model">Model Lab</button>
            <button class="tab-btn${state.tab === 'compare' ? ' active' : ''}" data-tab="compare">Compare (${state.compareSlugs.length}/3)</button>
          </nav>
        </div>
      </header>
    `;
  }

  function renderKpis() {
    const cfg = radar.config;
    return `
      <section class="kpi-grid" aria-label="Summary metrics">
        <div class="kpi-card">
          <div class="kpi-label">Ranked Pre-Token Board</div>
          <div class="kpi-value">${radar.board_size}</div>
          <div class="kpi-sub">${radar.watchlist_size} watchlist (&ge;${fmtUsd(radar.floor_usd)}) + ${radar.early_size} early</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Tracked Pre-Token TVL</div>
          <div class="kpi-value">${fmtUsd(totalBoardTvl)}</div>
          <div class="kpi-sub">Across ${sortedCategories.length} categories &amp; ${sortedChains.length} chains</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Implied Launch FDV Sum</div>
          <div class="kpi-value">${fmtUsd(totalImplied)}</div>
          <div class="kpi-sub">Rank #1: ${esc(topRow.name)} (${fmtUsd(topRow.implied_value_usd)})</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Live Cohort Baseline</div>
          <div class="kpi-value">${fmtMult(cfg.global_median_multiple)}</div>
          <div class="kpi-sub">Global median Mcap/TVL (${radar.live_token_total} live excluded)</div>
        </div>
      </section>
    `;
  }

  function renderModelSummaryStrip() {
    const c = radar.config;
    const reg = radar.regression;
    return `
      <section class="model-banner" aria-label="How the radar values a launch">
        <div class="model-banner-head">
          <span class="model-banner-title">How the radar values a launch (${esc(c.version)})</span>
          <code class="model-eq">Implied FDV = Blend(Model A, Model B) × Chains × 7d Momentum × Maturity</code>
        </div>
        <div class="model-factors">
          <div class="factor-chip">
            <strong>1. Model A — Sector Multiple</strong>
            <span>Empirical-Bayes median Mcap/TVL of live peers per category shrunk toward ${fmtMult(c.global_median_multiple)} (k=${c.prior_weight}), clamped [${c.min_multiple}x, ${c.max_multiple}x], times TVL.</span>
          </div>
          <div class="factor-chip">
            <strong>2. Model B — Regression Committee</strong>
            <span>Three log-log fits on ${reg.sample_size} live launches, averaged in log space: OLS (log(FDV) = ${reg.intercept.toFixed(2)} + ${reg.slope.toFixed(2)}·log(TVL), R² ${reg.r2.toFixed(2)}) with mean category offsets, OLS with median offsets, and an L1 median regression (${reg.l1_intercept.toFixed(2)} + ${reg.l1_slope.toFixed(2)}·log(TVL)). Blend is the geometric mean, weights ${c.blend_weight_a}/${c.blend_weight_b}.</span>
          </div>
          <div class="factor-chip">
            <strong>3. Chains, Momentum, Maturity</strong>
            <span>Chain factor 1 + ${c.chain_factor_per_chain}×extra chains (cap +${(c.chain_factor_per_chain * c.chain_factor_max_extra_chains).toFixed(2)}); momentum 1 + ${c.momentum_amplitude}·tanh(7d/${c.momentum_scale}); maturity ${c.maturity_base} + ${c.maturity_span}·(1 − exp(−age/${c.maturity_half_life})).</span>
          </div>
          <div class="factor-chip">
            <strong>4. Confidence Band</strong>
            <span>From Model B committee residual percentiles (×${reg.band_low_mult.toFixed(2)} / ×${reg.band_high_mult.toFixed(2)}). Only protocols with null gecko_id, symbol &amp; mcap_usd are ranked. Click a row for full math + steps.</span>
          </div>
        </div>
      </section>
    `;
  }

  function renderBoardTab() {
    const visible = filteredRows();
    const filtTvl = visible.reduce((s, r) => s + r.tvl_usd, 0);
    const filtVal = visible.reduce((s, r) => s + r.implied_value_usd, 0);

    const catOptions = sortedCategories
      .map(([cat, count]) => `<option value="${esc(cat)}"${state.category === cat ? ' selected' : ''}>${esc(cat)} (${count})</option>`)
      .join('');
    const chainOptions = sortedChains
      .map(([ch, count]) => `<option value="${esc(ch)}"${state.chain === ch ? ' selected' : ''}>${esc(ch)} (${count})</option>`)
      .join('');

    const rowsHtml = visible.length === 0
      ? `<tr><td colspan="10" class="empty-state">No pre-token protocols match the current filters.</td></tr>`
      : visible.map((r) => {
          const barPct = Math.max(3, Math.round((r.implied_value_usd / maxImplied) * 100));
          const chainsShown = r.chains.slice(0, 2).map((c) => `<span class="chain-tag">${esc(c)}</span>`).join('');
          const extraChains = r.chains.length > 2 ? `<span class="chain-tag">+${r.chains.length - 2}</span>` : '';
          const badge = r.on_watchlist
            ? '<span class="badge badge-wl" title="Watchlist >= $50M TVL">WL</span>'
            : '<span class="badge badge-early" title="Early pre-token < $50M TVL">EARLY</span>';
          const uncertainty = r.implied_low_usd > 0 ? (r.implied_high_usd / r.implied_low_usd).toFixed(1) + '×' : '—';
          const inCompare = state.compareSlugs.includes(r.slug);
          return `
            <tr data-slug="${esc(r.slug)}" class="${state.selectedSlug === r.slug ? 'selected-row' : ''}">
              <td class="rank-num${r.rank <= 10 ? ' rank-top' : ''}">#${r.rank}</td>
              <td>
                <div class="proto-cell">
                  <div class="proto-head">
                    <span class="proto-name">${esc(r.name)}</span>
                    ${badge}
                  </div>
                  <span class="proto-slug">${esc(r.slug)}</span>
                </div>
              </td>
              <td><span class="cat-pill">${esc(r.category)}</span></td>
              <td><div class="chain-list">${chainsShown}${extraChains}</div></td>
              <td class="num mono-val">${fmtUsd(r.tvl_usd)}</td>
              <td class="num mono-val">${fmtPct(r.change_7d)}</td>
              <td class="num mono-val">${fmtMult(r.category_multiple)}</td>
              <td class="num implied-cell">
                ${fmtUsd(r.implied_value_usd)}
                <div class="val-bar-track"><div class="val-bar-fill" style="width:${barPct}%"></div></div>
              </td>
              <td class="num mono-val" title="Confidence band ${fmtUsd(r.implied_low_usd)} – ${fmtUsd(r.implied_high_usd)}">${uncertainty}</td>
              <td class="num">
                <button class="farm-btn" type="button" data-open="${esc(r.slug)}">Farm (${r.farm_details.length})</button>
                <button class="cmp-btn${inCompare ? ' in-compare' : ''}" type="button" data-cmp="${esc(r.slug)}" title="Add to comparison (max 3)">${inCompare ? 'Cmp ✓' : 'Cmp +'}</button>
              </td>
            </tr>
          `;
        }).join('');

    const compareTray = state.compareSlugs.length === 0 ? '' : `
      <section class="compare-tray" aria-label="Comparison selection">
        <span>Comparing:</span>
        ${state.compareSlugs.map((s) => {
          const cr = rowBySlug.get(s);
          return `<span class="cmp-chip">${esc(cr ? cr.name : s)} <button type="button" class="cmp-x" data-uncmp="${esc(s)}" aria-label="Remove">×</button></span>`;
        }).join('')}
        <button type="button" class="farm-btn" data-tab="compare">View comparison</button>
        <button type="button" class="reset-btn" id="cmpClearBtn">Clear</button>
      </section>
    `;

    return `
      ${renderModelSummaryStrip()}
      ${compareTray}
      <section class="toolbar" aria-label="Board filters">
        <div class="search-wrap">
          <input id="searchInput" class="search-input" type="search" placeholder="Search protocol, slug, category, chain..." value="${esc(state.search)}" aria-label="Search protocols">
        </div>
        <select id="catSelect" class="filter-select" aria-label="Filter by category">
          <option value="ALL">All Categories (${sortedCategories.length})</option>
          ${catOptions}
        </select>
        <select id="chainSelect" class="filter-select" aria-label="Filter by chain">
          <option value="ALL">All Chains (${sortedChains.length})</option>
          ${chainOptions}
        </select>
        <div class="seg-group" role="group" aria-label="Cohort filter">
          <button type="button" class="seg-btn${state.cohort === 'all' ? ' active' : ''}" data-cohort="all">All (${radar.board_size})</button>
          <button type="button" class="seg-btn${state.cohort === 'watchlist' ? ' active' : ''}" data-cohort="watchlist">Watchlist (${radar.watchlist_size})</button>
          <button type="button" class="seg-btn${state.cohort === 'early' ? ' active' : ''}" data-cohort="early">Early &lt;$50M (${radar.early_size})</button>
        </div>
        <button id="resetBtn" class="reset-btn" type="button">Reset</button>
        <div class="toolbar-status">
          <span>Showing ${visible.length} of ${radar.board_size} pre-token protocols</span>
          <span>Filtered TVL: ${fmtUsd(filtTvl)} · Filtered Implied FDV: ${fmtUsd(filtVal)}</span>
        </div>
      </section>
      <section class="table-card">
        <div class="table-scroll">
          <table class="radar-table">
            <thead>
              <tr>
                ${sortHeader('rank', 'Rank', false)}
                ${sortHeader('name', 'Protocol', false)}
                ${sortHeader('category', 'Category', false)}
                ${sortHeader('chains', 'Chains', false)}
                ${sortHeader('tvl', 'TVL', true)}
                ${sortHeader('change_7d', '7d Δ', true)}
                ${sortHeader('mult', 'Sector Mult', true)}
                ${sortHeader('implied', 'Implied FDV', true)}
                <th class="num" title="Confidence band width (high / low)">Band</th>
                <th class="num">Plan</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderLiveTab() {
    const liveRowsHtml = radar.live_benchmarks.map((p, idx) => `
      <tr>
        <td class="rank-num">${idx + 1}</td>
        <td>
          <div class="proto-cell">
            <div class="proto-head">
              <span class="proto-name">${esc(p.name)}</span>
              ${p.symbol ? `<span class="badge badge-wl">${esc(p.symbol)}</span>` : ''}
            </div>
            <span class="proto-slug">${esc(p.slug)}</span>
          </div>
        </td>
        <td><span class="cat-pill">${esc(p.category)}</span></td>
        <td class="num mono-val">${fmtUsd(p.tvl_usd)}</td>
        <td class="num mono-val">${fmtUsd(p.mcap_usd)}</td>
        <td class="num mono-val">${p.mcap_tvl_ratio !== null ? p.mcap_tvl_ratio.toFixed(3) + 'x' : '—'}</td>
        <td class="num mono-val">${fmtPct(p.change_7d)}</td>
      </tr>
    `).join('');

    const multRowsHtml = radar.category_multiples
      .filter((m) => m.sample_size > 0 || categoryCounts.has(m.category))
      .map((m) => `
        <tr>
          <td>${esc(m.category)}</td>
          <td class="num mono-val">${m.sample_size}</td>
          <td class="num mono-val">${m.raw_median !== null ? m.raw_median.toFixed(3) + 'x' : 'prior'}</td>
          <td class="num mono-val pos">${m.multiple.toFixed(3)}x</td>
        </tr>
      `).join('');

    return `
      <div class="panel-grid">
        <section class="panel-card">
          <h2>Live Token Benchmarks (Excluded from Launch Board)</h2>
          <p class="lead">Top ${radar.live_benchmarks.length} of ${radar.live_token_total} token-bearing protocols in the snapshot. Their market caps calibrate sector multiples, and none appear on the pre-token radar.</p>
          <div class="table-scroll">
            <table class="radar-table">
              <thead>
                <tr>
                  <th>#</th><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Mcap</th><th class="num">Mcap/TVL</th><th class="num">7d Δ</th>
                </tr>
              </thead>
              <tbody>${liveRowsHtml}</tbody>
            </table>
          </div>
        </section>
        <section class="panel-card">
          <h2>Derived Category Multiples (Empirical Bayes)</h2>
          <p class="lead">Each sector median shrinks toward the global live median (${fmtMult(radar.config.global_median_multiple)}) with prior weight k=${radar.config.prior_weight}, preventing small-sample distortion.</p>
          <div class="table-scroll">
            <table class="radar-table">
              <thead>
                <tr>
                  <th>Category</th><th class="num">Comps</th><th class="num">Raw Med</th><th class="num">Shrunk</th>
                </tr>
              </thead>
              <tbody>${multRowsHtml}</tbody>
            </table>
          </div>
        </section>
      </div>
    `;
  }

  function simulateValue(r) {
    const cat = catMultMap.get(r.category);
    const gMed = radar.config.global_median_multiple;
    let mult = gMed;
    if (cat && cat.sample_size > 0 && cat.raw_median !== null) {
      const clampedRaw = Math.min(radar.config.raw_clamp_max, Math.max(radar.config.raw_clamp_min, cat.raw_median));
      mult = (cat.sample_size * clampedRaw + state.simPrior * gMed) / (cat.sample_size + state.simPrior);
      mult = Math.min(radar.config.max_multiple, Math.max(radar.config.min_multiple, mult));
    }
    const g = Math.min(radar.config.growth_cap, Math.max(radar.config.growth_floor, r.change_7d ?? 0));
    const mom = 1 + state.simMomAmp * Math.tanh(g / radar.config.momentum_scale);
    const age = r.age_days ?? radar.config.unknown_age_days;
    const mat = radar.config.maturity_base + state.simMatSpan * (1 - Math.exp(-age / radar.config.maturity_half_life));
    return Math.max(1, Math.round(r.tvl_usd * mult * mom * mat));
  }

  function renderScatterSvg() {
    const reg = radar.regression;
    const W = 560;
    const H = 300;
    const ML = 52;
    const MR = 12;
    const MT = 12;
    const MB = 32;
    const live = radar.live_benchmarks.filter((p) => p.tvl_usd > 0 && p.mcap_usd > 0)
      .map((p) => ({ x: Math.log(p.tvl_usd), y: Math.log(p.mcap_usd), live: true }));
    const pre = radar.rows.filter((r) => r.tvl_usd > 0)
      .map((r) => ({ x: Math.log(r.tvl_usd), y: Math.log(r.implied_value_usd), live: false }));
    const all = [...live, ...pre];
    if (all.length === 0) return '';
    let xMin = Math.min(...all.map((d) => d.x));
    let xMax = Math.max(...all.map((d) => d.x));
    let yMin = Math.min(...all.map((d) => d.y));
    let yMax = Math.max(...all.map((d) => d.y));
    const xPad = (xMax - xMin) * 0.05 || 1;
    const yPad = (yMax - yMin) * 0.05 || 1;
    xMin -= xPad; xMax += xPad; yMin -= yPad; yMax += yPad;
    const sx = (x) => ML + ((x - xMin) / (xMax - xMin)) * (W - ML - MR);
    const sy = (y) => H - MB - ((y - yMin) / (yMax - yMin)) * (H - MT - MB);
    const lineX1 = xMin;
    const lineX2 = xMax;
    const lineY1 = reg.intercept + reg.slope * lineX1;
    const lineY2 = reg.intercept + reg.slope * lineX2;
    const ticks = [0.25, 0.55, 0.85].map((f) => {
      const xv = xMin + f * (xMax - xMin);
      const yv = yMin + f * (yMax - yMin);
      return { x: sx(xv), y: sy(yv), xl: fmtUsd(Math.exp(xv)), yl: fmtUsd(Math.exp(yv)) };
    });
    const dots = all.map((d) => `<circle cx="${sx(d.x).toFixed(1)}" cy="${sy(d.y).toFixed(1)}" r="3" fill="${d.live ? '#22d3ee' : '#34d399'}" fill-opacity="0.7"/>`).join('');
    const tickSvg = ticks.map((t) => `
      <line x1="${t.x.toFixed(1)}" y1="${MT}" x2="${t.x.toFixed(1)}" y2="${H - MB}" stroke="#1e293b"/>
      <line x1="${ML}" y1="${t.y.toFixed(1)}" x2="${W - MR}" y2="${t.y.toFixed(1)}" stroke="#1e293b"/>
      <text x="${t.x.toFixed(1)}" y="${H - MB + 16}" fill="#94a3b8" font-size="9" text-anchor="middle">${t.xl}</text>
      <text x="${ML - 6}" y="${(t.y + 3).toFixed(1)}" fill="#94a3b8" font-size="9" text-anchor="end">${t.yl}</text>`).join('');
    return `
      <svg viewBox="0 0 ${W} ${H}" class="scatter-svg" role="img" aria-label="Log TVL versus log FDV scatter with regression line">
        ${tickSvg}
        <line x1="${sx(lineX1).toFixed(1)}" y1="${sy(lineY1).toFixed(1)}" x2="${sx(lineX2).toFixed(1)}" y2="${sy(lineY2).toFixed(1)}" stroke="#f59e0b" stroke-width="1.5" stroke-dasharray="5 3"/>
        ${dots}
        <text x="${ML}" y="${H - 4}" fill="#94a3b8" font-size="9">log TVL →</text>
        <text x="${W - MR}" y="${H - 4}" fill="#94a3b8" font-size="9" text-anchor="end">cyan: live launches · green: pre-token predictions</text>
      </svg>
    `;
  }

  function renderModelTab() {
    const reg = radar.regression;
    const c = radar.config;
    const offsetRows = reg.category_offsets
      .filter((o) => o.sample_size > 0)
      .map((o) => `
        <tr>
          <td>${esc(o.category)}</td>
          <td class="num mono-val">${o.sample_size}</td>
          <td class="num mono-val">${o.offset >= 0 ? '+' : ''}${o.offset.toFixed(3)}</td>
          <td class="num mono-val">${Math.exp(o.offset).toFixed(2)}×</td>
        </tr>
      `).join('');

    const labHtml = `
      <div class="panel-grid">
        <section class="panel-card">
          <h2>Model B — Robust Committee of Log-Log Fits (live cohort, n=${reg.sample_size})</h2>
          <p class="lead">Three fits of log(FDV) on log(TVL) + shrunk category offset — OLS with mean offsets, OLS with median offsets, and an L1 (median) regression — averaged in log space. A wider model search (per-category slopes, splines, k-NN, boosted stumps, stacking) found no exploitable signal beyond log(TVL) + category, so the committee cuts estimator variance instead. Fit at runtime on the snapshot's own token-bearing protocols; nothing is hardcoded. A primary-chain adjustment then shifts each prediction by 0.75 × the shrunk mean committee residual of past launches whose first-listed chain (chains[0]) matches the protocol's own, shrunk toward zero with prior weight k = 4, so a protocol inherits the systematic premium or discount of its native chain. An iterated median correction then refits the blend's own residuals in nine further passes — the first on the primary chain alone at weight 0.5, then eight passes over every chain in a protocol's chain list at weight 0.25 each — where every pass shifts a protocol by the average, across the chains that pass scores, of shrunk median residuals (prior weight k = 8) left by the passes before it, so chain effects are re-estimated robustly from medians and re-centred pass after pass instead of being applied once from a single mean.</p>
          <div class="table-scroll">
            <table class="radar-table">
              <tbody>
                <tr><td>Intercept (a, OLS)</td><td class="num mono-val">${reg.intercept.toFixed(4)}</td></tr>
                <tr><td>Slope (b, OLS)</td><td class="num mono-val">${reg.slope.toFixed(4)}</td></tr>
                <tr><td>Intercept / slope (L1 fit)</td><td class="num mono-val">${reg.l1_intercept.toFixed(4)} / ${reg.l1_slope.toFixed(4)}</td></tr>
                <tr><td>R² (base OLS fit)</td><td class="num mono-val">${reg.r2.toFixed(4)}</td></tr>
                <tr><td>Blend weights (A / B)</td><td class="num mono-val">${c.blend_weight_a} / ${c.blend_weight_b} (geometric)</td></tr>
                <tr><td>Band multipliers (residual p10 / p90)</td><td class="num mono-val">×${reg.band_low_mult.toFixed(3)} / ×${reg.band_high_mult.toFixed(3)}</td></tr>
                <tr><td>Offset shrinkage prior (k)</td><td class="num mono-val">${c.regression_prior_weight}, clamped ±${c.regression_offset_clamp} log units</td></tr>
                <tr><td>Holdout MAE log error — Model A</td><td class="num mono-val">${radar.validation.mae_model_a.toFixed(3)}</td></tr>
                <tr><td>Holdout MAE log error — Model B</td><td class="num mono-val">${radar.validation.mae_model_b.toFixed(3)}</td></tr>
                <tr><td>Holdout MAE log error — shipped blend</td><td class="num mono-val">${radar.validation.mae_blend.toFixed(3)} (${radar.validation.folds}-fold, n=${radar.validation.cohort_size})</td></tr>
              </tbody>
            </table>
          </div>
          <h2 style="margin-top:18px">Category Intercept Offsets (Model B, OLS component)</h2>
          <div class="table-scroll">
            <table class="radar-table">
              <thead><tr><th>Category</th><th class="num">Comps</th><th class="num">Offset (log)</th><th class="num">Factor</th></tr></thead>
              <tbody>${offsetRows}</tbody>
            </table>
          </div>
        </section>
        <section class="panel-card">
          <h2>TVL → FDV Scatter (log-log)</h2>
          <p class="lead">Each live launch (cyan) anchors the regression (dashed). Pre-token predictions (green) are the blended Model A+B values before chain, momentum and maturity factors.</p>
          ${renderScatterSvg()}
        </section>
      </div>
    `;

    const preview = radar.rows
      .slice(0, 12)
      .map((r) => ({ row: r, simVal: simulateValue(r) }))
      .sort((a, b) => b.simVal - a.simVal);

    const simRows = preview.map((item, idx) => {
      const deltaPct = ((item.simVal - item.row.implied_value_usd) / item.row.implied_value_usd) * 100;
      return `
        <tr>
          <td class="rank-num">#${idx + 1}</td>
          <td>${esc(item.row.name)} <span class="proto-slug">(#${item.row.rank})</span></td>
          <td class="num mono-val">${fmtUsd(item.row.tvl_usd)}</td>
          <td class="num mono-val">${fmtUsd(item.row.implied_value_usd)}</td>
          <td class="num mono-val">${fmtUsd(item.simVal)}</td>
          <td class="num mono-val">${fmtPct(deltaPct)}</td>
        </tr>
      `;
    }).join('');

    return `
      ${renderModelSummaryStrip()}
      ${labHtml}
      <div class="panel-grid">
        <section class="panel-card">
          <h2>Interactive Sensitivity Sandbox (Model A leg)</h2>
          <p class="lead">Adjust prior shrinkage, 7d momentum weight, and maturity spread to inspect how rankings respond without touching board.json.</p>
          <div class="slider-row">
            <div class="slider-head"><span>Empirical-Bayes Prior Weight (k)</span><strong class="mono-val">${state.simPrior}</strong></div>
            <input id="simPrior" type="range" min="0" max="12" step="1" value="${state.simPrior}">
          </div>
          <div class="slider-row">
            <div class="slider-head"><span>7d Momentum Amplitude</span><strong class="mono-val">${state.simMomAmp.toFixed(2)}</strong></div>
            <input id="simMomAmp" type="range" min="0" max="0.6" step="0.05" value="${state.simMomAmp}">
          </div>
          <div class="slider-row">
            <div class="slider-head"><span>Maturity Span</span><strong class="mono-val">${state.simMatSpan.toFixed(2)}</strong></div>
            <input id="simMatSpan" type="range" min="0" max="0.8" step="0.05" value="${state.simMatSpan}">
          </div>
          <button id="simResetBtn" class="reset-btn" type="button">Restore Model Defaults</button>
        </section>
        <section class="panel-card">
          <h2>Top-12 Live Sensitivity Re-Rank</h2>
          <p class="lead">Comparing published model values against your adjusted parameters.</p>
          <div class="table-scroll">
            <table class="radar-table">
              <thead>
                <tr><th>Sim</th><th>Protocol</th><th class="num">TVL</th><th class="num">Model</th><th class="num">Sim FDV</th><th class="num">Diff</th></tr>
              </thead>
              <tbody>${simRows}</tbody>
            </table>
          </div>
        </section>
      </div>
    `;
  }

  function renderCompareTab() {
    const chosen = state.compareSlugs.map((s) => rowBySlug.get(s)).filter(Boolean);
    if (chosen.length === 0) {
      return `
        <section class="panel-card">
          <h2>Compare Protocols</h2>
          <p class="lead">Pick up to 3 protocols on the Launch Board with the "Cmp +" button on each row, then return here for a side-by-side breakdown of both valuation models, every factor, the confidence band, and the opening farm step.</p>
        </section>
      `;
    }
    const metric = (label, fn) => `
      <tr><td>${label}</td>${chosen.map((r) => `<td class="num mono-val">${fn(r)}</td>`).join('')}</tr>
    `;
    return `
      <section class="panel-card">
        <h2>Side-by-Side Comparison</h2>
        <p class="lead">All figures come from the same blended model run; ordering on the board uses the point estimate, the band shows how wide the regression residuals run for launches of this size.</p>
        <div class="table-scroll">
          <table class="radar-table cmp-table">
            <thead>
              <tr><th>Metric</th>${chosen.map((r) => `<th class="num">${esc(r.name)} <span class="proto-slug">(#${r.rank})</span></th>`).join('')}</tr>
            </thead>
            <tbody>
              ${metric('Cohort', (r) => (r.on_watchlist ? 'Watchlist' : 'Early'))}
              ${metric('Category', (r) => esc(r.category))}
              ${metric('Chains', (r) => esc(r.chains.join(', ') || '—'))}
              ${metric('TVL', (r) => fmtFullUsd(r.tvl_usd))}
              ${metric('7d TVL Change', (r) => fmtPct(r.change_7d))}
              ${metric('Model A (sector multiple)', (r) => fmtUsd(r.model_a_value_usd))}
              ${metric('Model B (regression)', (r) => fmtUsd(r.model_b_value_usd))}
              ${metric('Sector Multiple', (r) => fmtMult(r.category_multiple))}
              ${metric('Chain Factor', (r) => fmtMult(r.chain_factor))}
              ${metric('Momentum Factor', (r) => fmtMult(r.momentum_factor))}
              ${metric('Maturity Factor', (r) => fmtMult(r.maturity_factor))}
              ${metric('Implied FDV', (r) => fmtFullUsd(r.implied_value_usd))}
              ${metric('Confidence Band', (r) => `${fmtUsd(r.implied_low_usd)} – ${fmtUsd(r.implied_high_usd)}`)}
              ${metric('Band Width', (r) => (r.implied_low_usd > 0 ? (r.implied_high_usd / r.implied_low_usd).toFixed(1) + '×' : '—'))}
              ${metric('First Farm Step', (r) => esc(r.farm_details[0] ? r.farm_details[0].action : '—'))}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderDrawer() {
    if (!state.selectedSlug) return '';
    const r = rowBySlug.get(state.selectedSlug);
    if (!r) return '';

    const idx = radar.rows.findIndex((x) => x.slug === r.slug);
    const prevSlug = idx > 0 ? radar.rows[idx - 1].slug : null;
    const nextSlug = idx >= 0 && idx < radar.rows.length - 1 ? radar.rows[idx + 1].slug : null;
    const badge = r.on_watchlist
      ? '<span class="badge badge-wl">Watchlist (&ge;$50M)</span>'
      : '<span class="badge badge-early">Early (&lt;$50M)</span>';
    const chainPills = r.chains.map((c) => `<span class="chain-tag">${esc(c)}</span>`).join('');
    const ageLabel = r.age_days !== null ? `${r.age_days} days (${r.listed_at})` : `Unknown (uses ${radar.config.unknown_age_days}d prior)`;

    const stepsHtml = r.farm_details.map((s, i) => {
      const key = `${r.slug}:${i}`;
      const done = Boolean(state.checkedSteps[key]);
      return `
        <div class="step-card${done ? ' checked' : ''}" data-step-key="${esc(key)}">
          <div class="step-head">
            <input type="checkbox" class="step-check" data-check="${esc(key)}" ${done ? 'checked' : ''} aria-label="Mark step ${i + 1} complete">
            <span class="step-num">0${i + 1}</span>
            <p class="step-action">${esc(s.action)}</p>
          </div>
          <div class="step-meta">
            <span class="step-pill">Cost: ${esc(s.cost)}</span>
            <span class="step-pill">Time: ${esc(s.time)}</span>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="drawer-backdrop" id="drawerBackdrop" role="presentation">
        <aside class="drawer-panel" role="dialog" aria-modal="true" aria-label="${esc(r.name)} detail and farm plan">
          <div class="drawer-top">
            <div>
              <div class="proto-head">
                <span class="rank-num rank-top">Rank #${r.rank}</span>
                ${badge}
                <span class="cat-pill">${esc(r.category)}</span>
              </div>
              <h2 class="drawer-title">${esc(r.name)}</h2>
              <div class="proto-slug">${esc(r.slug)} · ${r.chains.length} chain${r.chains.length === 1 ? '' : 's'}</div>
              <div class="chain-list" style="margin-top:8px">${chainPills}</div>
            </div>
            <div class="drawer-nav">
              <button type="button" class="icon-btn" id="prevProtoBtn" ${prevSlug ? `data-nav="${esc(prevSlug)}"` : 'disabled'}>&larr; Prev</button>
              <button type="button" class="icon-btn" id="nextProtoBtn" ${nextSlug ? `data-nav="${esc(nextSlug)}"` : 'disabled'}>Next &rarr;</button>
              <button type="button" class="icon-btn" id="closeDrawerBtn" aria-label="Close detail view">Close</button>
            </div>
          </div>

          <div class="detail-metrics">
            <div class="metric-box"><div class="k">Protocol TVL</div><div class="v">${fmtFullUsd(r.tvl_usd)}</div></div>
            <div class="metric-box"><div class="k">Implied Launch FDV</div><div class="v" style="color:var(--accent)">${fmtFullUsd(r.implied_value_usd)}</div></div>
            <div class="metric-box"><div class="k">7-Day TVL Change</div><div class="v">${fmtPct(r.change_7d)}</div></div>
            <div class="metric-box"><div class="k">Pre-Token Operating Age</div><div class="v" style="font-size:13.5px">${esc(ageLabel)}</div></div>
          </div>

          <section class="breakdown-card">
            <h3>Implied-Value Model Breakdown (blend ${esc(radar.config.version)})</h3>
            <div class="eq-grid">
              <div class="eq-step">
                <div class="ek">Base TVL</div>
                <div class="ev">${fmtUsd(r.tvl_usd)}</div>
                <div class="es">Snapshot TVL</div>
              </div>
              <div class="eq-step">
                <div class="ek">Model A</div>
                <div class="ev">${fmtUsd(r.model_a_value_usd)}</div>
                <div class="es">Sector mult ${fmtMult(r.category_multiple)} (${r.category_sample_size} comps)</div>
              </div>
              <div class="eq-step">
                <div class="ek">Model B</div>
                <div class="ev">${fmtUsd(r.model_b_value_usd)}</div>
                <div class="es">Log-log regression + category offset</div>
              </div>
              <div class="eq-step">
                <div class="ek">Chain Factor</div>
                <div class="ev">${fmtMult(r.chain_factor)}</div>
                <div class="es">${r.chains.length} chain${r.chains.length === 1 ? '' : 's'} live</div>
              </div>
              <div class="eq-step">
                <div class="ek">7d Momentum</div>
                <div class="ev">${fmtMult(r.momentum_factor)}</div>
                <div class="es">From change_7d</div>
              </div>
              <div class="eq-step">
                <div class="ek">Maturity</div>
                <div class="ev">${fmtMult(r.maturity_factor)}</div>
                <div class="es">From listed_at</div>
              </div>
            </div>
            <p class="lead" style="margin-top:10px">Confidence band (Model B residual percentiles): <strong class="mono-val">${fmtFullUsd(r.implied_low_usd)} – ${fmtFullUsd(r.implied_high_usd)}</strong></p>
          </section>

          <section class="steps-section">
            <h3>Concrete Farm Plan (${r.farm_details.length} Steps)</h3>
            ${stepsHtml}
          </section>
        </aside>
      </div>
    `;
  }

  function render() {
    const activeEl = document.activeElement;
    const preserveSearchFocus = activeEl && activeEl.id === 'searchInput';
    const selStart = preserveSearchFocus ? activeEl.selectionStart : null;

    let body = renderHeader() + renderKpis();
    if (state.tab === 'board') body += renderBoardTab();
    else if (state.tab === 'live') body += renderLiveTab();
    else if (state.tab === 'compare') body += renderCompareTab();
    else body += renderModelTab();
    body += renderDrawer();

    root.innerHTML = body;

    if (preserveSearchFocus) {
      const inp = document.getElementById('searchInput');
      if (inp) {
        inp.focus();
        if (selStart !== null) inp.setSelectionRange(selStart, selStart);
      }
    }
    bindEvents();
  }

  function bindEvents() {
    for (const btn of root.querySelectorAll('[data-tab]')) {
      btn.addEventListener('click', () => {
        state.tab = btn.getAttribute('data-tab');
        render();
      });
    }

    const searchInput = document.getElementById('searchInput');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.search = e.target.value;
        render();
      });
    }

    const catSelect = document.getElementById('catSelect');
    if (catSelect) {
      catSelect.addEventListener('change', (e) => {
        state.category = e.target.value;
        render();
      });
    }

    const chainSelect = document.getElementById('chainSelect');
    if (chainSelect) {
      chainSelect.addEventListener('change', (e) => {
        state.chain = e.target.value;
        render();
      });
    }

    for (const btn of root.querySelectorAll('[data-cohort]')) {
      btn.addEventListener('click', () => {
        state.cohort = btn.getAttribute('data-cohort');
        render();
      });
    }

    const resetBtn = document.getElementById('resetBtn');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        state.search = '';
        state.category = 'ALL';
        state.chain = 'ALL';
        state.cohort = 'all';
        state.sortKey = 'rank';
        state.sortDir = 'asc';
        render();
      });
    }

    for (const th of root.querySelectorAll('th[data-sort]')) {
      th.addEventListener('click', () => {
        const key = th.getAttribute('data-sort');
        if (state.sortKey === key) {
          state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          state.sortKey = key;
          state.sortDir = key === 'tvl' || key === 'implied' || key === 'change_7d' || key === 'mult' ? 'desc' : 'asc';
        }
        render();
      });
    }

    for (const tr of root.querySelectorAll('tr[data-slug]')) {
      tr.addEventListener('click', () => {
        state.selectedSlug = tr.getAttribute('data-slug');
        render();
      });
    }

    for (const btn of root.querySelectorAll('[data-open]')) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.selectedSlug = btn.getAttribute('data-open');
        render();
      });
    }

    for (const btn of root.querySelectorAll('[data-cmp]')) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const slug = btn.getAttribute('data-cmp');
        const idx = state.compareSlugs.indexOf(slug);
        if (idx >= 0) state.compareSlugs.splice(idx, 1);
        else if (state.compareSlugs.length < 3) state.compareSlugs.push(slug);
        render();
      });
    }
    for (const btn of root.querySelectorAll('[data-uncmp]')) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const slug = btn.getAttribute('data-uncmp');
        state.compareSlugs = state.compareSlugs.filter((s) => s !== slug);
        render();
      });
    }
    const cmpClearBtn = document.getElementById('cmpClearBtn');
    if (cmpClearBtn) {
      cmpClearBtn.addEventListener('click', () => {
        state.compareSlugs = [];
        render();
      });
    }

    const simPrior = document.getElementById('simPrior');
    if (simPrior) {
      simPrior.addEventListener('input', (e) => {
        state.simPrior = Number(e.target.value);
        render();
      });
    }
    const simMomAmp = document.getElementById('simMomAmp');
    if (simMomAmp) {
      simMomAmp.addEventListener('input', (e) => {
        state.simMomAmp = Number(e.target.value);
        render();
      });
    }
    const simMatSpan = document.getElementById('simMatSpan');
    if (simMatSpan) {
      simMatSpan.addEventListener('input', (e) => {
        state.simMatSpan = Number(e.target.value);
        render();
      });
    }
    const simResetBtn = document.getElementById('simResetBtn');
    if (simResetBtn) {
      simResetBtn.addEventListener('click', () => {
        state.simPrior = radar.config.prior_weight;
        state.simMomAmp = radar.config.momentum_amplitude;
        state.simMatSpan = radar.config.maturity_span;
        render();
      });
    }

    const closeBtn = document.getElementById('closeDrawerBtn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        state.selectedSlug = null;
        render();
      });
    }
    const backdrop = document.getElementById('drawerBackdrop');
    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) {
          state.selectedSlug = null;
          render();
        }
      });
    }
    for (const navBtn of root.querySelectorAll('[data-nav]')) {
      navBtn.addEventListener('click', () => {
        state.selectedSlug = navBtn.getAttribute('data-nav');
        render();
      });
    }
    for (const chk of root.querySelectorAll('[data-check]')) {
      chk.addEventListener('change', (e) => {
        const key = chk.getAttribute('data-check');
        state.checkedSteps[key] = e.target.checked;
        render();
      });
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.selectedSlug) {
      state.selectedSlug = null;
      render();
    }
  });

  render();
})();
