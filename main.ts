import { BPS, runBars, type BarsState, type BuyInput } from './vendor/makefun-bars.ts';

/** Trailing bars used to rank momentum for accumulation buys. */
const LOOKBACK_BARS = 24;
/** Accumulate every this many bars. */
const ACCUM_EVERY = 45;
/** Fixed notional per accumulation buy (micro-USDC). */
const ACCUM_SLICE = 5_000_000n; // 5 USDC
/** Fraction of cash deployed as core buy-and-hold on batch 0. */
const CORE_FRACTION = 85n; // 85%
/** Stop accumulating this many bars before the window ends. */
const STOP_AFTER = 300;
/** Wide-open slippage so fills are not rejected on the slippage leg. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Each symbol's latest close as of every batch (null before its first bar), by seq. */
const closes = new Map<string, (bigint | null)[]>();
/** Whether the core buy-and-hold has been deployed. */
let coreDeployed = false;

await runBars({
  onHello(_state) {
    // nothing needed
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const cs = closes.get(symbol) ?? [];
      cs.push(state.close(symbol));
      closes.set(symbol, cs);
    }
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;

    // ---- Core buy-and-hold on batch 0: deploy CORE_FRACTION equally across the universe ----
    if (batch.seq === 0 && !coreDeployed) {
      coreDeployed = true;
      const syms = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (syms.length === 0) return [];
      const coreCash = (state.cash * CORE_FRACTION) / 100n;
      const slice = coreCash / BigInt(syms.length);
      if (slice < minNotional) return [];
      return syms.map((symbol) => {
        const room = byWeight - (state.positions.get(symbol)
          ? state.value(symbol, state.positions.get(symbol)!.qty)
          : 0n);
        let s = slice;
        if (room < s) s = room;
        if (s < minNotional) return null as unknown as BuyInput;
        return { side: 'buy', symbol, notional_quote_units: s, max_slippage_bps: MAX_SLIPPAGE_BPS };
      }).filter((o): o is BuyInput => o !== null);
    }
    if (batch.seq === 0) return [];

    // ---- Accumulation: buy the strongest momentum symbol from reserve cash ----
    if (batch.seq % ACCUM_EVERY !== 0) return [];
    if (batch.seq > 1440 - STOP_AFTER) return [];
    if (state.cash < minNotional) return [];
    // need lookback history
    if (batch.seq < LOOKBACK_BARS) return [];

    const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const cs = closes.get(symbol)!;
      const now = cs[batch.seq];
      const then = cs[batch.seq - LOOKBACK_BARS];
      if (now === null || now === undefined || then === null || then === undefined) continue;
      if (now <= then) continue;
      ranked.push({ symbol, now, then });
    }
    if (ranked.length === 0) return [];
    ranked.sort((a, b) => {
      const l = a.now * b.then;
      const r = b.now * a.then;
      return l > r ? -1 : l < r ? 1 : 0;
    });
    const symbol = ranked[0].symbol;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const room = byWeight - heldValue;
    let slice = ACCUM_SLICE;
    if (room < slice) slice = room;
    if (slice < minNotional) return [];
    if (state.cash < slice) slice = state.cash;
    if (slice < minNotional) return [];
    return [{ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});
