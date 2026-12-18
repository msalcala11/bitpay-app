import {groupWatchlist, moveWatchlistGroup} from './watchlist.groups';
import {buildCoinCatalog, selectorKey} from './coins';
import {initialWatchlistState} from './watchlist.reducer';
import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';

const eth = {
  chain: 'eth',
  tokenAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
};
const polygon = {
  chain: 'matic',
  tokenAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
};
const usd = {marketId: 'usd-coin', marketCapUsd: 100, isStableCoin: true};
const data = {tokenOptionsByAddress: {}, tokenDataByAddress: {}};
const merged = buildCoinCatalog(SupportedCurrencyOptions, data, {
  [selectorKey(eth)]: usd,
  [selectorKey(polygon)]: usd,
});
const a = merged.fromSelector(eth)!,
  b = merged.fromSelector(polygon)!,
  btc = initialWatchlistState.items[0];
const items = [a, btc, b];
const alert = (row: typeof a) => ({
  alert: {
    ...row.selector,
    assetKey: row.id,
    code: 'USD',
    thresholdPct: 5 as const,
  },
});

it('restores both original positions after a market split without rewriting a saved item', () => {
  const view = groupWatchlist(items, merged, {[b.id]: alert(b)});
  expect(view).toEqual([
    {coin: b, members: [a, b]},
    {coin: btc, members: [btc]},
  ]);
  const split = buildCoinCatalog(SupportedCurrencyOptions, data);
  expect(groupWatchlist(items, split).map(g => g.coin)).toEqual([a, btc, b]);
});
it('keeps two alerted contracts individually accessible in the same market', () => {
  const view = groupWatchlist(items, merged, {
    [a.id]: alert(a),
    [b.id]: alert(b),
  });
  expect(view.map(g => g.coin)).toEqual(items);
  expect(view.every(g => g.members.length === 1)).toBe(true);
});
it('reorders the entire visible group and reports visible positions', () => {
  const move = moveWatchlistGroup(
    {...initialWatchlistState, items},
    merged,
    a.id,
    1,
  )!;
  expect(move.items).toEqual([btc, a, b]);
  expect(move.event).toMatchObject({from_position: 1, to_position: 2});
  expect(items).toEqual([a, btc, b]);
});
