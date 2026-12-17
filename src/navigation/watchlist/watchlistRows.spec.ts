import {
  buildWatchlistRows,
  watchlistImage,
  watchlistAsset,
} from './watchlistRows';
import buildHomeExchangeRateItems from '../tabs/home/homeExchangeRates';
import {buildCoinCatalog} from '../../store/watchlist/coins';
import {
  initialWatchlistState,
  resetLegacyWatchlistState,
} from '../../store/watchlist/watchlist.reducer';
import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';
import {
  getFiatRateSeriesCacheKey,
  type FiatRateSeriesCache,
  type Rates,
} from '../../store/rate/rate.models';
import {TOKEN_PRICE_REFERENCE_MAX_AGE_MS} from '../../store/wallet/effects/rates/tokenPriceGuard';
jest.mock('../tabs/home/homeExchangeRates', () => jest.fn(() => []));
jest.mock('../../utils/helper-methods', () => ({
  getCurrencyAbbreviation: (name: string) => name,
  calculatePercentageDifference: (current: number, previous: number) =>
    ((current - previous) / previous) * 100,
}));
jest.mock('../../utils/portfolio/displayCurrency', () => ({
  getAssetCurrentDisplayQuoteRate: ({
    rates,
    tokenAddress,
    currencyAbbreviation,
  }: any) => rates[tokenAddress || currencyAbbreviation]?.[0]?.rate,
}));

it('renders the Home row when only Bitcoin’s ID and selector survived persistence', () => {
  const {items} = resetLegacyWatchlistState({
    ...initialWatchlistState,
    items: [{id: 'coin:btc', selector: {coin: 'btc'}}],
  });
  const rows = buildWatchlistRows(items, {}, {}, 'USD', {});
  expect(rows[0]).toMatchObject({
    id: 'coin:btc',
    currencyName: 'Bitcoin',
    currencyAbbreviation: 'BTC',
    img: watchlistImage(initialWatchlistState.items[0]),
  });
});

it.each([undefined, null, 42, 'bad', {uri: 42}])(
  'falls back to an empty image if a runtime row has invalid image data %p',
  image => {
    expect(watchlistImage({image} as any)).toBe('');
  },
);

it('preserves the app’s built-in price and change calculation', () => {
  const catalog = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenOptionsByAddress: {},
    tokenDataByAddress: {},
  });
  (buildHomeExchangeRateItems as jest.Mock).mockReturnValueOnce([
    {
      currencyAbbreviation: 'btc',
      chain: 'btc',
      currentPrice: 123,
      average: 4.5,
    },
  ]);
  const rows = buildWatchlistRows(
    [catalog.fromSelector({coin: 'btc'})!],
    {},
    {},
    'USD',
    {},
  );
  expect(rows[0]).toMatchObject({
    currentPrice: 123,
    average: 4.5,
    currencyName: 'Bitcoin',
  });
});

describe('exact-asset built-in row prices', () => {
  const catalog = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenOptionsByAddress: {},
    tokenDataByAddress: {},
  });
  const usdc = catalog.fromSelector({coin: 'usdc'})!;
  const eth = catalog.fromSelector({coin: 'eth'})!;
  const polygon = SupportedCurrencyOptions.find(
    option =>
      option.currencyAbbreviation === 'usdc.e' && option.chain === 'matic',
  )!;
  const solana = SupportedCurrencyOptions.find(
    option => option.currencyAbbreviation === 'usdc' && option.chain === 'sol',
  )!;
  const rate = (value: number) => [
    {code: 'USD', rate: value, name: 'US Dollar', ts: 0, fetchedOn: 0},
  ];
  const precomputed = (asset = watchlistAsset(usdc), extra = {}) => ({
    ...asset,
    currentPrice: 123,
    average: 4.5,
    ...extra,
  });

  it.each([true, false])(
    'prices restored Polygon USDC.e from its own asset (precomputed: %s)',
    hasPrecomputed => {
      const coin = catalog.fromSelector({
        chain: 'matic',
        tokenAddress: polygon.tokenAddress!,
      })!;
      const ethereum = watchlistAsset(usdc).tokenAddress!;
      const builtIn = [
        precomputed(watchlistAsset(usdc), {currentPrice: 1.2, average: 20}),
      ];
      if (hasPrecomputed)
        builtIn.push(
          precomputed(watchlistAsset(coin), {
            currentPrice: 0.9,
            average: -10,
          }),
        );
      (buildHomeExchangeRateItems as jest.Mock).mockReturnValueOnce(builtIn);
      const [row] = buildWatchlistRows(
        [coin],
        {
          [ethereum]: rate(1.2),
          [polygon.tokenAddress!]: rate(0.9),
        },
        {[ethereum]: rate(1), [polygon.tokenAddress!]: rate(1)},
        'USD',
        {},
      );
      expect(row.currentPrice).toBe(0.9);
      expect(row.average).toBeCloseTo(-10);
    },
  );

  it.each([usdc, eth])(
    'preserves the exact built-in result for $symbol',
    coin => {
      (buildHomeExchangeRateItems as jest.Mock).mockReturnValueOnce([
        precomputed(watchlistAsset(coin)),
      ]);
      const key =
        watchlistAsset(coin).tokenAddress || coin.symbol.toLowerCase();
      const [row] = buildWatchlistRows(
        [coin],
        {[key]: rate(4)},
        {[key]: rate(2)},
        'USD',
        {},
      );
      expect(row).toMatchObject({currentPrice: 123, average: 4.5});
    },
  );

  it.each([4, undefined])(
    'falls back for a built-in token without an exact result (price: %s)',
    price => {
      const coin = catalog.fromSelector({
        chain: 'matic',
        tokenAddress: polygon.tokenAddress!,
      })!;
      (buildHomeExchangeRateItems as jest.Mock).mockReturnValueOnce([
        precomputed(),
      ]);
      const rates: Rates =
        price === undefined ? {} : {[polygon.tokenAddress!]: rate(price)};
      const [row] = buildWatchlistRows(
        [coin],
        rates,
        {[polygon.tokenAddress!]: rate(2)},
        'USD',
        {},
      );
      expect(row.currentPrice).toBe(price);
      expect(row.average).toBe(price === undefined ? undefined : 100);
    },
  );

  it.each([
    [
      'same address on a different chain',
      usdc,
      {...watchlistAsset(usdc), chain: 'matic'},
      false,
    ],
    [
      'EVM address case',
      usdc,
      {
        ...watchlistAsset(usdc),
        tokenAddress: watchlistAsset(usdc).tokenAddress!.toUpperCase(),
      },
      true,
    ],
    [
      'same Solana address case',
      catalog.fromSelector({chain: 'sol', tokenAddress: solana.tokenAddress!})!,
      {...solana},
      true,
    ],
    [
      'different Solana address case',
      catalog.fromSelector({chain: 'sol', tokenAddress: solana.tokenAddress!})!,
      {...solana, tokenAddress: solana.tokenAddress!.toLowerCase()},
      false,
    ],
    [
      'token versus main coin',
      eth,
      {...watchlistAsset(eth), tokenAddress: '0xlookalike'},
      false,
    ],
    [
      'main coins on different chains',
      eth,
      {...watchlistAsset(eth), chain: 'base'},
      false,
    ],
    [
      'main coin versus token',
      usdc,
      {...watchlistAsset(usdc), tokenAddress: undefined},
      false,
    ],
  ] as const)('matches exact identity: %s', (_, coin, candidate, matches) => {
    (buildHomeExchangeRateItems as jest.Mock).mockReturnValueOnce([
      precomputed(candidate),
    ]);
    const asset = watchlistAsset(coin);
    const key = asset.tokenAddress || asset.currencyAbbreviation;
    const [row] = buildWatchlistRows(
      [coin],
      {[key]: rate(4)},
      {[key]: rate(2)},
      'USD',
      {},
    );
    expect(row.currentPrice).toBe(matches ? 123 : 4);
    expect(row.average).toBe(matches ? 4.5 : 100);
  });

  it.each([
    {currentPrice: 123, average: undefined},
    {currentPrice: undefined, average: 4.5},
  ])('keeps both values from one exact built-in result: %j', values => {
    (buildHomeExchangeRateItems as jest.Mock).mockReturnValueOnce([
      precomputed(watchlistAsset(usdc), values),
    ]);
    const key = watchlistAsset(usdc).tokenAddress!;
    const [row] = buildWatchlistRows(
      [usdc],
      {[key]: rate(4)},
      {[key]: rate(2)},
      'USD',
      {},
    );
    expect(row).toMatchObject(values);
  });
});
it('keeps stablecoins, and listed unheld tokens with their own images and missing-price placeholders', () => {
  const catalog = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenDataByAddress: {},
    tokenOptionsByAddress: {
      '0xabc_e': {
        name: 'Listed token',
        symbol: 'LIST',
        address: '0xabc',
        decimals: 18,
        logoURI: 'https://example.test/list.png',
      },
    },
  });
  const coin = catalog.fromSelector({chain: 'eth', tokenAddress: '0xabc'})!;
  const rows = buildWatchlistRows(
    [catalog.fromSelector({coin: 'usdc'})!, coin],
    {},
    {},
    'USD',
    {},
  );
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({
    currencyName: 'Listed token',
    currencyAbbreviation: 'LIST',
    tokenAddress: '0xabc',
    img: 'https://example.test/list.png',
  });
  expect(rows[1].currentPrice).toBeUndefined();
  expect(rows[1].average).toBeUndefined();
  expect(watchlistImage(coin)).toBe('https://example.test/list.png');
});

describe('watchlist chart-price fallback', () => {
  const now = Date.UTC(2026, 11, 16, 19, 45);
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const recent = now - 3 * 60 * 1000;
  const ape = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenOptionsByAddress: {},
    tokenDataByAddress: {},
  }).fromSelector({coin: 'ape'})!;
  const token = {
    id: 'coin:sample',
    name: 'Sample',
    symbol: 'SAMPLE',
    image: {uri: ''},
    selector: {chain: 'eth', tokenAddress: '0xAbC'},
  };
  const series = (start: number, end: number) => ({
    fetchedOn: now,
    points: [
      {ts: dayAgo, rate: start},
      {ts: recent, rate: end},
    ],
  });
  const row = (
    history: FiatRateSeriesCache,
    rates: Rates = {},
    previous: Rates = {},
  ) => buildWatchlistRows([token], rates, previous, 'USD', history)[0];
  const key = getFiatRateSeriesCacheKey('USD', 'sample', '1D', token.selector);
  const spot = (rate: number) => ({
    '0xAbC': [{code: 'USD', rate, name: 'US Dollar', ts: now, fetchedOn: now}],
  });

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(now);
    (buildHomeExchangeRateItems as jest.Mock).mockReturnValue([]);
  });
  afterEach(() => jest.restoreAllMocks());

  it('prices built-in and listed tokens without wallet quotes in the requested fiat currency', () => {
    const cache = {
      [getFiatRateSeriesCacheKey('EUR', 'ape', '1D', watchlistAsset(ape))]:
        series(4, 5),
      'EUR:sample:1D:eth:0xabc': series(8, 6),
      [key]: series(20, 30),
    };
    const rows = buildWatchlistRows([ape, token], {}, {}, 'EUR', cache);
    expect(rows[0]).toMatchObject({currentPrice: 5, average: 25});
    expect(rows[1]).toMatchObject({currentPrice: 6, average: -25});
  });

  it('keeps live values and uses the live price when only the 24h change is missing', () => {
    const cache = {[key]: series(4, 5)};
    expect(row(cache, spot(6), spot(8))).toMatchObject({
      currentPrice: 6,
      average: -25,
    });
    expect(row(cache, spot(6))).toMatchObject({currentPrice: 6, average: 50});
  });

  it('shows a price without inventing a change from a single point or short history', () => {
    const latest = {ts: recent, rate: 5};
    for (const points of [[latest], [{ts: now - 3600000, rate: 4}, latest]]) {
      const result = row({[key]: {fetchedOn: now, points}});
      expect(result.currentPrice).toBe(5);
      expect(result.average).toBeUndefined();
    }
    expect(row({[key]: series(5, 5)}).average).toBe(0);
  });

  it('ignores stale or invalid quotes even when the history was just fetched', () => {
    for (const last of [
      {ts: now - TOKEN_PRICE_REFERENCE_MAX_AGE_MS - 1, rate: 9},
      {ts: now + 60000, rate: 9},
      {ts: recent, rate: 0},
      {ts: recent, rate: NaN},
      {ts: recent, rate: Infinity},
    ]) {
      const result = row({
        [key]: {fetchedOn: now, points: [{ts: dayAgo, rate: 4}, last]},
      });
      expect(result.currentPrice).toBeUndefined();
      expect(result.average).toBeUndefined();
    }
  });

  it('allows one missed sample at the boundaries and rounds the change like other watchlist rows', () => {
    const points = [
      {ts: dayAgo + 5 * 60 * 1000, rate: 3},
      {ts: now - TOKEN_PRICE_REFERENCE_MAX_AGE_MS, rate: 4},
    ];
    expect(row({[key]: {fetchedOn: now, points}})).toMatchObject({
      currentPrice: 4,
      average: 33.33,
    });
  });

  it('never borrows rates from another contract, chain, fiat currency or ticker-only entry', () => {
    const result = row({
      'USD:sample:1D:eth:0xdef': series(1, 2),
      'USD:sample:1D:base:0xabc': series(1, 3),
      'EUR:sample:1D:eth:0xabc': series(1, 4),
      'USD:sample:1D': series(1, 5),
    });
    expect(result.currentPrice).toBeUndefined();
    expect(result.average).toBeUndefined();
  });

  it('keeps case-sensitive Solana mints separate', () => {
    const sol = {...token, selector: {chain: 'sol', tokenAddress: 'MintAb'}};
    const [result] = buildWatchlistRows([sol], {}, {}, 'USD', {
      'USD:sample:1D:sol:MintAb': series(2, 3),
      'USD:sample:1D:sol:mintab': series(1, 4),
    });
    expect(result).toMatchObject({currentPrice: 3, average: 50});
  });
});

it('prices the chosen exact token even when another contract shares its ticker', () => {
  const row = {
    id: 'coin:shared',
    name: 'Token A',
    symbol: 'SHARED',
    image: {uri: 'a.png'},
    selector: {chain: 'matic', tokenAddress: '0xb'},
  };
  const rows = buildWatchlistRows(
    [row],
    {
      '0xb': [{code: 'USD', rate: 4, name: 'US Dollar', ts: 0, fetchedOn: 0}],
      '0xa': [{code: 'USD', rate: 99, name: 'US Dollar', ts: 0, fetchedOn: 0}],
    },
    {'0xb': [{code: 'USD', rate: 2, name: 'US Dollar', ts: 0, fetchedOn: 0}]},
    'USD',
    {},
  );
  expect(rows[0]).toMatchObject({
    tokenAddress: '0xb',
    chain: 'matic',
    currentPrice: 4,
    average: 100,
  });
});

it('opens the EURC row asset with the application abbreviation euroc', () => {
  const catalog = buildCoinCatalog(SupportedCurrencyOptions, {
    tokenDataByAddress: {},
    tokenOptionsByAddress: {},
  });
  const row = catalog.fromSelector({coin: 'eurc'})!;
  expect(watchlistAsset(row, catalog)).toMatchObject({
    currencyAbbreviation: 'euroc',
    chain: 'eth',
    tokenAddress:
      row.selector && 'tokenAddress' in row.selector
        ? row.selector.tokenAddress
        : undefined,
  });
});
