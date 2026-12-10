# Token Launch Radar v6 — Judge-Facing Presentation Overhaul

v6 changes **only how the radar looks and reads**. The valuation model, its
predictions, and every number on the board are exactly v5's.

## What changed (presentation only, all inside `dashboard/`)

1. **Compact method strip replaces the tall model banner.** The four verbose
   factor cards became a two-row strip: the valuation equation, one-line
   summaries of Model A, Model B, the chain adjustment and the confidence
   band — plus a new validation chip that puts the cross-validated holdout
   MAE on the first screen: `Holdout MAE (5-fold, n=119): A 1.839 · B 1.482 ·
   Blend 1.481`. The board table now starts ~110px higher, so the first
   screenshot shows five full rows instead of four.
2. **The Band column became a real confidence-band visual.** Instead of a
   bare width multiple (`55.3×`), every row shows its low – high range in
   dollars with a range bar positioned on the board-wide log scale and a dot
   marking the point estimate inside the band.
3. **TVL gained a relative bar, ranks gained medals, momentum gained
   direction.** Each TVL cell carries a bar relative to the board maximum;
   ranks #1–#3 carry gold/silver/bronze dots; the 7d change carries a ▲/▼
   direction arrow; the row action reads `Farm plan (n)`. KPI cards now
   carry computed context: watchlist TVL share (80% of tracked TVL) and the
   board's median implied FDV.
4. **The detail drawer explains itself.** The breakdown card adds a
   board-wide log-scale band chart with Low/High labels, a board-context
   line (TVL rank and share of the board's combined implied FDV), and
   centred factor bars (0.70x–1.30x axis, 1.00x midpoint) under the Chain,
   Momentum and Maturity factors. The duplicated `blend blend-v5` heading
   was fixed.
5. **Copy tightened throughout.** Sharper brand subtitle; the Model Lab
   methodology prose condensed to its load-bearing facts (committee design,
   primary-chain offset, 9-pass iterated median correction) so the full
   parameter table and the TVL→FDV scatter fit the Model Lab screenshot.
   All four screenshots were regenerated against the new layout.

Dashboard source: 60,408 bytes total (cap 63,000; v5 was 59,971).

## What deliberately did NOT change

- `lib/model.ts` is byte-identical to v5 (md5 `fe024c5f6c5e8118cf6301d37e427318`):
  the blend-v5 model with primary-chain adjustment and the 9-pass iterated
  median chain correction is untouched, as are `main.ts` and
  `vendor/makefun-board.ts`.
- `board.json` and `data.js` produced by v6 are byte-identical to v5's:
  same 217 rows, same ranks, values, bands, watchlist (40/40) and farm steps.
- Shipped-code holdout MAE is unchanged: blend **1.4811** (A 1.8392,
  B 1.4825; 5-fold, n=119).

## QC summary

- `--verify`: 7/7 PASS (row bounds, unique slugs, watchlist 40/40, ranks
  1..217, monotonic values, band brackets on every row, farm-step bounds).
- Two consecutive runs produce byte-identical output, dossier included.
- Render check: 217 board rows and 40 watchlist rows rendered, **0 console
  errors**; all four screenshots regenerated and under the size cap.
