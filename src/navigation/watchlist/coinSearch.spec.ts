import {indexWatchlistCoins, searchWatchlistCoins} from './coinSearch';
import {buildCoinCatalog} from '../../store/watchlist/coins';
import {
  orderByMarketCap,
  type AssetMetadata,
} from '../../store/watchlist/asset-metadata';
import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';

const token = (symbol: string, address: string, name = symbol) => ({
  name,
  symbol,
  address,
  decimals: 18,
  logoURI: name + '.png',
});
const catalog = buildCoinCatalog(SupportedCurrencyOptions, {
  tokenOptionsByAddress: {
    '0xabc_e': token('MET', '0xABC', 'Meta Coin'),
    '0xdef_m': token('MET', '0xDEF', 'Meta Coin'),
    '0xabc_m': token('MET', '0xABC', 'Another'),
    '0xfee_e': token('XUSDT', '0xFEE', 'Wrapped USDT'),
    MintAb_sol: token('SO', 'MintAb'),
    Mintab_sol: token('SO2', 'Mintab'),
    '0xabc_unknown': token('UNSUPPORTED', '0xABC'),
  },
  tokenDataByAddress: {},
});
const market = (marketCapUsd: number | null, isStableCoin = false) => ({
  marketCapUsd,
  isStableCoin,
});
const assets: AssetMetadata = {
  'native:btc': market(100),
  'token:eth:0xabc': market(80),
  'token:matic:0xabc': market(200, true),
  'token:matic:0xdef': market(900),
  'token:sol:MintAb': market(50),
  'token:sol:Mintab': market(null),
  'token:eth:0xunknown': market(5000),
};
const coins = orderByMarketCap(catalog.coins, assets);
const rows = indexWatchlistCoins(coins, []);
const find = (name: string) => coins.find(coin => coin.name === name)!;

it('orders the verified catalog using exact selectors and keeps unmapped and unpriced coins', () => {
  expect(coins.slice(0, 3).map(c => c.symbol)).toEqual(['BTC', 'MET', 'SO']);
  expect(coins[1].selector).toEqual({chain: 'eth', tokenAddress: '0xabc'});
  expect(coins.filter(c => c.name === 'Meta Coin')).toHaveLength(1);
  expect(coins).toHaveLength(catalog.coins.length);
  expect(find('UNSUPPORTED')).toBeUndefined();
  expect(coins.indexOf(find('SO2'))).toBeLessThan(
    coins.indexOf(find('Another')),
  );
  expect(coins.indexOf(find('Another'))).toBeLessThan(
    coins.indexOf(catalog.byId.get('coin:usdc')!),
  );
  expect(catalog.coins.map(c => c.displayKey)).not.toEqual(
    coins.map(c => c.displayKey),
  );
});

it('retains verified assets and puts known stablecoins last without BWS metadata', () => {
  const fallback = orderByMarketCap(catalog.coins);
  expect(fallback).toHaveLength(catalog.coins.length);
  expect(fallback.indexOf(catalog.byId.get('coin:usdc')!)).toBeGreaterThan(
    fallback.indexOf(find('Meta Coin')),
  );
  expect(fallback.indexOf(catalog.byId.get('coin:usdt')!)).toBeGreaterThan(
    fallback.indexOf(find('Wrapped USDT')),
  );
  expect(fallback[0].symbol).toEqual('BTC');
});

it('hides watched assets in browse and includes them in case- and whitespace-insensitive search', () => {
  const watched = indexWatchlistCoins(coins, [
    find('Meta Coin'),
    catalog.byId.get('coin:btc')!,
  ]);
  const browse = searchWatchlistCoins(watched, '  ');
  expect(browse.some(({coin}) => ['MET', 'BTC'].includes(coin.symbol))).toBe(
    false,
  );
  expect(searchWatchlistCoins(watched, 'mETa cOIn')).toEqual([
    expect.objectContaining({coin: find('Meta Coin'), watched: true}),
  ]);
  expect(searchWatchlistCoins(watched, 'btc')[0].watched).toBe(true);
  expect(searchWatchlistCoins(rows, 'no-such-coin')).toEqual([]);
  expect(searchWatchlistCoins(rows, 'euroc')[0].coin.id).toBe('coin:eurc');
  expect(searchWatchlistCoins(rows, 'matic')[0].coin.id).toBe('coin:pol');
  expect(
    searchWatchlistCoins(rows, 'usdt').map(row => row.coin.symbol),
  ).toEqual(['USDT', 'XUSDT']);
});

it('makes every result beyond the old browse and search limits available to FlatList', () => {
  const tokens = Array.from({length: 130}, (_, i) =>
    token('AAA' + i, '0x' + i),
  );
  const listed = buildCoinCatalog([], {
    tokenOptionsByAddress: Object.fromEntries(
      tokens.map(t => [t.address + '_e', t]),
    ),
    tokenDataByAddress: {},
  });
  const entries = indexWatchlistCoins(listed.coins, []);
  expect(searchWatchlistCoins(entries, '')).toHaveLength(130);
  expect(searchWatchlistCoins(entries, 'aaa')).toHaveLength(130);
  expect(searchWatchlistCoins(entries, 'aaa129')[0].coin.symbol).toBe('AAA129');
});
