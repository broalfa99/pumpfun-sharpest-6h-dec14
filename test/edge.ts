// Local edge tests: synthetic batches only, no network. Run: node test/edge.ts
import { BotState } from '../vendor/makefun-bot.ts';
import { DipReversion } from '../strategy.ts';

const MINT = 'DipMint1111111111111111111111111111111111111';
let failures = 0;
function check(name: string, cond: boolean, detail = '') {
  console.log(`${cond ? 'ok' : 'FAIL'} - ${name}${detail ? ' ' + detail : ''}`);
  if (!cond) failures += 1;
}

function hello(): never {
  return {
    type: 'hello', protocol: 'agent-fun/replay/v2', seed: '42',
    universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 15 } },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  } as never;
}

// price p (lamports/token): virtual quote = p * 1e12, virtual tokens = 1e12
function trade(slot: number, mint: string, price: number, isBuy: boolean, quoteSol: number, realSol: number): never {
  return {
    event: 'TradeEvent', slot, signature: 'sig' + slot, block_time: null, chain_seq: slot,
    mint, sol_amount: String(Math.floor(quoteSol * 1e9)), token_amount: '1000', is_buy: isBuy,
    user: 'User111111111111111111111111111111111111111', timestamp: '0',
    virtual_sol_reserves: String(Math.floor(price * 1e12)), virtual_token_reserves: '1000000000000',
    real_sol_reserves: String(Math.floor(realSol * 1e9)), real_token_reserves: '1',
    fee_recipient: 'x', fee_basis_points: '95', fee: '0', creator: 'x', creator_fee_basis_points: '30',
    creator_fee: '0', track_volume: true, total_unclaimed_tokens: '0', total_claimed_tokens: '0',
    current_sol_volume: '0', last_update_timestamp: '0', ix_name: 'buy', mayhem_mode: false,
    cashback_fee_basis_points: '0', cashback: '0', buyback_fee_basis_points: '0', buyback_fee: '0',
    shareholders: [], quote_mint: 'So11111111111111111111111111111111111111112',
    quote_amount: String(Math.floor(quoteSol * 1e9)),
    virtual_quote_reserves: String(Math.floor(price * 1e12)),
    real_quote_reserves: String(Math.floor(realSol * 1e9)),
    holder_rewards_bps: '0', holder_rewards: '0', creator_fee_unclaimed: '0',
  } as never;
}

function batch(seq: number, slot: number, events: never[], positions: never[] = []): never {
  return {
    type: 'batch', seq, slot, events, marks: [], fills: [],
    account: { cash_lamports: '10000000000', positions },
  } as never;
}

// 1. Empty batch -> no orders, no crash.
{
  const s = new BotState(hello()); const strat = new DipReversion();
  const b = batch(0, 1000, []); s.applyBatch(b);
  check('empty batch yields no orders', strat.onBatch(s, b).length === 0);
}

// 2. Malformed / zero-reserve / duplicate events -> no crash, no orders.
{
  const s = new BotState(hello()); const strat = new DipReversion();
  // Note: null/non-object events crash the vendor shim itself before the
  // strategy sees them; the harness never sends those. Test in-protocol junk.
  const junk = [
    trade(1000, MINT, 0, true, 1, 0), // zero virtual quote
    trade(1000, MINT, 0.03, true, 1, 0), // zero real reserve
    trade(1000, MINT, 0.03, true, 1, 0), // exact duplicate
  ] as never[];
  const b = batch(0, 1000, junk); s.applyBatch(b);
  const orders = strat.onBatch(s, b);
  check('malformed/zero/duplicate events yield no orders', orders.length === 0, JSON.stringify(orders));
}

// 3. Established mint, deep dip, buy-flow bounce -> exactly one buy, sized
//    at or under 95% of the 1%-of-reserve cap.
{
  const s = new BotState(hello()); const strat = new DipReversion();
  let seq = 0; let lastOrders: unknown[] = [];
  // 80 trades near price 0.050 over 800 slots, real reserve 30 SOL.
  for (let i = 0; i < 120; i++) {
    const slot = 1000 + i * 10;
    const b = batch(seq++, slot, [trade(slot, MINT, 0.05, i % 3 !== 0, 0.5, 30)]);
    s.applyBatch(b); lastOrders = strat.onBatch(s, b);
  }
  check('no buy while price is at reference', lastOrders.length === 0);
  // Sell-off to 0.032 (-36%), then buyers step in: bounce to 0.0345.
  const path: Array<[number, boolean, number]> = [
    [0.045, false, 1.2], [0.04, false, 1.2], [0.036, false, 1.0], [0.032, false, 0.8],
    [0.0325, true, 0.9], [0.0335, true, 1.1], [0.0345, true, 1.3],
  ];
  let slot = 2200;
  const pathOrders: unknown[] = [];
  for (const [p, isBuy, q] of path) {
    slot += 10;
    const b = batch(seq++, slot, [trade(slot, MINT, p, isBuy, q, 28)]);
    s.applyBatch(b); pathOrders.push(...strat.onBatch(s, b));
  }
  lastOrders = pathOrders;
  const buys = (lastOrders as Array<{ side: string; quote_lamports?: bigint }>).filter((o) => o.side === 'buy');
  check('confirmed dip yields exactly one buy', buys.length === 1, JSON.stringify(lastOrders, (_, v) => typeof v === 'bigint' ? String(v) : v));
  if (buys.length === 1) {
    const cap = s.maxBuyLamports(MINT);
    check('ticket within 95% of size cap', (buys[0].quote_lamports ?? 0n) <= (cap * 95n) / 100n,
      `ticket=${buys[0].quote_lamports} cap=${cap}`);
    check('ticket at least 0.04 SOL', (buys[0].quote_lamports ?? 0n) >= 40_000_000n);
  }
  // Same mint again next batch: never re-bought.
  slot += 10;
  const b2 = batch(seq++, slot, [trade(slot, MINT, 0.035, true, 1.0, 28)]);
  s.applyBatch(b2);
  const again = strat.onBatch(s, b2).filter((o) => o.side === 'buy');
  check('same mint never re-bought', again.length === 0);
}

// 4. Determinism: same synthetic stream twice -> identical orders.
{
  const run = () => {
    const s = new BotState(hello()); const strat = new DipReversion();
    const out: string[] = []; let seq = 0;
    for (let i = 0; i < 120; i++) {
      const slot = 1000 + i * 10;
      const price = i < 80 ? 0.05 : 0.05 - (i - 80) * 0.0006;
      const b = batch(seq++, slot, [trade(slot, MINT, Math.max(price, 0.03), i % 2 === 0, 0.8, 30)]);
      s.applyBatch(b);
      out.push(JSON.stringify(strat.onBatch(s, b), (_, v) => typeof v === 'bigint' ? String(v) : v));
    }
    return out.join('\n');
  };
  check('deterministic on identical input', run() === run());
}

console.log(failures === 0 ? 'ALL EDGE TESTS PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
