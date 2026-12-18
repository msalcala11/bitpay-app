import axios from 'axios';
import {cachedAssetMetadata, fetchAssetMetadata} from './asset-metadata';
import {groupWatchlist} from './watchlist.groups';
import {PriceAlertQueue} from './price-alerts.queue';
import {
  initialWatchlistState,
  resetLegacyWatchlistState,
} from './watchlist.reducer';
import {findWatchlistRow, selectorKey} from './coins';
import type {WatchlistState} from './watchlist.models';

jest.mock('axios');
const mockDisk = new Map<string, string | number>();
const mockTrim = jest.fn();
const mockWrite = jest.fn((key: string, value: string | number) =>
  mockDisk.set(key, value),
);
jest.mock('react-native-mmkv', () => ({
  MMKV: jest.fn(() => ({
    getString: (key: string) => mockDisk.get(key),
    getNumber: (key: string) => mockDisk.get(key),
    set: mockWrite,
    trim: mockTrim,
  })),
}));
jest.mock('../../constants/config', () => ({
  ...jest.requireActual('../../constants/config'),
  BASE_MARKET_DATA_URL: 'https://test.example/bws/api',
}));

const endpoint = 'https://test.example/bws/api/v1/assetmetadata/';
const btc = {marketCapUsd: 200, isStableCoin: false};
const full = {
  'native:btc': btc,
  'token:eth:0xabc': {marketCapUsd: null, isStableCoin: true},
};
const get = jest.mocked(axios.get);
beforeEach(() => {
  mockDisk.clear();
  mockWrite.mockClear();
  mockTrim.mockClear();
  get.mockReset();
});

// Start a new JS session without clearing the simulated MMKV files.
const restart = () => {
  let cache!: typeof import('./asset-metadata');
  let registry!: typeof import('./coin-registry');
  jest.isolateModules(() => {
    cache = require('./asset-metadata');
    registry = require('./coin-registry');
  });
  return {...cache, ...registry};
};

it('rehydrates full metadata on restart and keeps the same catalog when the BWS version is unchanged', async () => {
  jest.useFakeTimers();
  try {
    get.mockResolvedValueOnce({data: {updatedAt: 12, assets: full}});
    await restart().loadCoinMarkets();
    const next = restart();
    await next.loadCoinMarkets();
    const catalog = next.getCoinCatalog();
    expect(catalog.metadata).toEqual(full);
    expect(get).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(300001);
    get.mockResolvedValueOnce({
      data: {updatedAt: 12, assets: {'native:btc': btc}},
    });
    await Promise.all([next.loadCoinMarkets(), next.loadCoinMarkets()]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith(
      endpoint + '?scope=native',
      expect.anything(),
    );
    expect(next.getCoinCatalog()).toBe(catalog);
    expect(
      mockWrite.mock.calls.filter(([key]) => key === endpoint),
    ).toHaveLength(1);
    expect(mockTrim).toHaveBeenCalledTimes(1);
    expect(await restart().fetchAssetMetadata('all')).toEqual(full);
    expect(get).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
  }
});

it('publishes stale disk data immediately, then replaces it only after the newer full response arrives', async () => {
  mockDisk.set(endpoint, JSON.stringify({updatedAt: 1, assets: full}));
  const newer = {...full, 'native:eth': {...btc, marketCapUsd: 999}};
  let finish!: (value: any) => void;
  const delayed = new Promise(resolve => {
    finish = resolve;
  });
  get
    .mockResolvedValueOnce({data: {updatedAt: 2, assets: {'native:btc': btc}}})
    .mockReturnValueOnce(delayed as any);
  const session = restart();
  session.getCoinCatalog();
  const changed = jest.fn();
  const unsubscribe = session.subscribeCoinCatalog(changed);
  const refresh = session.loadCoinMarkets();
  expect(session.getCoinCatalog().metadata).toEqual(full);
  expect(changed).toHaveBeenCalledTimes(1);
  finish({data: {updatedAt: 2, assets: newer}});
  await refresh;
  expect(get.mock.calls.map(([path]) => path)).toEqual([
    endpoint + '?scope=native',
    endpoint,
  ]);
  expect(session.getCoinCatalog().metadata).toBe(newer);
  expect(changed).toHaveBeenCalledTimes(2);
  expect(mockTrim).toHaveBeenCalledTimes(1);
  expect(restart().cachedAssetMetadata()).toEqual(newer);
  unsubscribe();
});

it('retains the last snapshot on offline, invalid or outdated refreshes', async () => {
  mockDisk.set(endpoint, JSON.stringify({updatedAt: 3, assets: full}));
  const session = restart();
  const saved = session.cachedAssetMetadata();
  expect(saved).toEqual(full);
  get.mockRejectedValueOnce(new Error('offline'));
  expect(await session.fetchAssetMetadata('all')).toBe(saved);
  for (const data of [
    {assets: []},
    {updatedAt: 4, assets: {'native:btc': null}},
    {updatedAt: 2, assets: {'native:btc': btc}},
  ]) {
    get
      .mockResolvedValueOnce({
        data: {updatedAt: 4, assets: {'native:btc': btc}},
      })
      .mockResolvedValueOnce({data});
    expect(await session.fetchAssetMetadata('all')).toBe(saved);
  }
  expect(mockWrite).not.toHaveBeenCalled();
  expect(mockTrim).not.toHaveBeenCalled();
});

it('recovers from damaged MMKV data and keeps working if storage is unavailable', async () => {
  mockDisk.set(endpoint, '{broken');
  mockWrite.mockImplementationOnce(() => {
    throw new Error('full');
  });
  get.mockResolvedValueOnce({data: {updatedAt: 1, assets: full}});
  const session = restart();
  expect(session.cachedAssetMetadata()).toBeUndefined();
  expect(await session.fetchAssetMetadata('all')).toBe(full);
  expect(await session.fetchAssetMetadata('all')).toBe(full);
  expect(get).toHaveBeenCalledTimes(1);
});

it('requests only native coins when seeding and leaves the full catalog unloaded', async () => {
  get.mockResolvedValueOnce({data: {assets: {'native:btc': btc}}});
  expect(await fetchAssetMetadata('native')).toEqual({'native:btc': btc});
  expect(get).toHaveBeenCalledWith(
    endpoint + '?scope=native',
    expect.anything(),
  );
  expect(cachedAssetMetadata()).toBeUndefined();
});

it('allows retries after an unavailable or malformed response', async () => {
  get
    .mockRejectedValueOnce({response: {status: 503}})
    .mockResolvedValueOnce({data: {assets: []}});
  expect(await fetchAssetMetadata('all')).toBeUndefined();
  expect(await fetchAssetMetadata('all')).toBeUndefined();
  expect(get).toHaveBeenCalledTimes(2);
  expect(cachedAssetMetadata()).toBeUndefined();
});

it('shares a full request across mounts and keeps the last good snapshot while offline', async () => {
  jest.useFakeTimers();
  try {
    get.mockResolvedValueOnce({data: {assets: full}});
    const first = fetchAssetMetadata('all');
    expect(await fetchAssetMetadata('all')).toBe(full);
    expect(await first).toBe(full);
    expect(await fetchAssetMetadata('all')).toBe(full);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(endpoint, expect.anything());
    jest.advanceTimersByTime(5 * 60 * 1000);
    get.mockRejectedValueOnce(new Error('offline'));
    expect(await fetchAssetMetadata('all')).toBe(full);
    expect(get).toHaveBeenCalledTimes(2);
    expect(cachedAssetMetadata()).toBe(full);
  } finally {
    jest.useRealTimers();
  }
});

it('retries a failed snapshot write even if the next native check confirms the same version', async () => {
  jest.useFakeTimers();
  try {
    const old = {updatedAt: 10, assets: full};
    const newer = {...full, 'native:btc': {...btc, marketCapUsd: 300}};
    const native = {updatedAt: 20, assets: {'native:btc': newer['native:btc']}};
    mockDisk.set(endpoint, JSON.stringify(old));
    mockWrite.mockImplementationOnce(() => {
      throw new Error('MMKV write failed');
    });
    get
      .mockResolvedValueOnce({data: native})
      .mockResolvedValueOnce({data: {updatedAt: 20, assets: newer}})
      .mockResolvedValueOnce({data: native});

    const session = restart();
    expect(await session.fetchAssetMetadata('all')).toBe(newer);
    expect(mockDisk.get(endpoint)).toBe(JSON.stringify(old));
    jest.advanceTimersByTime(300001);
    expect(await session.fetchAssetMetadata('all')).toBe(newer);
    expect(await restart().fetchAssetMetadata('all')).toEqual(newer);
    expect(get).toHaveBeenCalledTimes(3);
  } finally {
    jest.useRealTimers();
  }
});

it('revalidates a disk snapshot whose version disagrees with its last freshness check', async () => {
  get.mockResolvedValueOnce({data: {updatedAt: 20, assets: full}});
  await restart().loadCoinMarkets();
  mockDisk.set(
    endpoint,
    JSON.stringify({updatedAt: 10, assets: {'native:btc': btc}}),
  );
  get
    .mockResolvedValueOnce({data: {updatedAt: 20, assets: {'native:btc': btc}}})
    .mockResolvedValueOnce({data: {updatedAt: 20, assets: full}});
  expect(await restart().fetchAssetMetadata('all')).toEqual(full);
  expect(get).toHaveBeenCalledTimes(3);
});

it.each([10, 15, undefined])(
  'retries a full snapshot at version %s after seeing a newer native version',
  async updatedAt => {
    mockDisk.set(endpoint, JSON.stringify({updatedAt: 10, assets: full}));
    const session = restart();
    const native = {updatedAt: 20, assets: {'native:btc': btc}};
    const saved = session.cachedAssetMetadata();
    get
      .mockResolvedValueOnce({data: native})
      .mockResolvedValueOnce({data: {updatedAt, assets: {'native:btc': btc}}})
      .mockResolvedValueOnce({data: native})
      .mockResolvedValueOnce({data: {updatedAt: 21, assets: full}});
    expect(await session.fetchAssetMetadata('all')).toBe(saved);
    expect(mockWrite).not.toHaveBeenCalled();
    expect(await session.fetchAssetMetadata('all')).toBe(full);
    expect(get).toHaveBeenCalledTimes(4);
  },
);

it('respects the native version observed during initial seeding before the full request', async () => {
  const session = restart();
  const native = {updatedAt: 20, assets: {'native:btc': btc}};
  get
    .mockResolvedValueOnce({data: native})
    .mockResolvedValueOnce({data: {updatedAt: 10, assets: full}})
    .mockResolvedValueOnce({data: {updatedAt: 20, assets: full}});
  expect(await session.fetchAssetMetadata('native')).toBe(native.assets);
  expect(await session.fetchAssetMetadata('all')).toBeUndefined();
  expect(mockWrite).not.toHaveBeenCalled();
  expect(await session.fetchAssetMetadata('all')).toBe(full);
});

it.each([10, undefined])(
  'uses newer persisted caps when native version %s arrives before hydration',
  async updatedAt => {
    const {items} = initialWatchlistState;
    const defaults = Object.fromEntries(
      items.map(item => [selectorKey(item.selector), btc]),
    );
    defaults['native:eth'] = {...btc, marketCapUsd: 300};
    const assets = {...defaults, 'native:btc': {...btc, marketCapUsd: 500}};
    mockDisk.set(endpoint, JSON.stringify({updatedAt: 20, assets}));
    const session = restart();
    get.mockResolvedValueOnce({data: {updatedAt, assets: defaults}});
    const seeded = await session.fetchAssetMetadata('native');
    expect(session.orderByMarketCap(items, seeded)[0].id).toBe('coin:btc');
    expect(get).toHaveBeenCalledTimes(1);
  },
);

it('seeds native defaults offline even if the request starts before deferred hydration', async () => {
  mockDisk.set(endpoint, JSON.stringify({updatedAt: 10, assets: full}));
  get.mockRejectedValue(new Error('offline'));
  const session = restart();
  const seed = session.fetchAssetMetadata('native');
  await session.loadCoinMarkets();
  expect((await seed)?.['native:btc']).toEqual(btc);
  expect(mockWrite).not.toHaveBeenCalled();
});

describe('reconciling watched contracts against cached markets', () => {
  const ethereum = {
    chain: 'eth',
    tokenAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  };
  const polygon = {
    chain: 'matic',
    tokenAddress: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174',
  };
  const usdc = {marketId: 'usd-coin', marketCapUsd: 300, isStableCoin: true};
  const markets = (polygonMarket: string) => ({
    'native:btc': btc,
    ['token:eth:' + ethereum.tokenAddress]: usdc,
    ['token:matic:' + polygon.tokenAddress]: {...usdc, marketId: polygonMarket},
  });
  const merged = {updatedAt: 10, assets: markets('usd-coin')};
  const split = {updatedAt: 20, assets: markets('bridged-usdc')};
  const native = (updatedAt: number) => ({
    data: {updatedAt, assets: {'native:btc': btc}},
  });
  const watchlist = (
    session: ReturnType<typeof restart>,
    items: WatchlistState['items'] = [],
  ) => {
    let state: WatchlistState = {...initialWatchlistState, items, contexts: {}};
    const list = jest.fn(async () => ({
      registration: {registered: false as const},
      alerts: [],
    }));
    const remove = jest.fn();
    const queue = new PriceAlertQueue({
      catalog: session.getCoinCatalog,
      read: () => state,
      write: value => {
        state = value;
      },
      environment: () => ({context: 'a', pushEnabled: false, currency: 'USD'}),
      getBrazeDeviceId: async () => null,
      api: () => ({list, remove, register: jest.fn(), save: jest.fn()}),
    });
    return {
      queue,
      list,
      remove,
      get items() {
        return state.items;
      },
    };
  };

  beforeEach(() => {
    mockDisk.set(endpoint, JSON.stringify(merged));
  });

  const saveWithFailedCacheWrite = async (
    first: ReturnType<typeof restart>,
  ) => {
    mockWrite.mockImplementationOnce(() => {
      throw new Error('MMKV write failed');
    });
    get.mockResolvedValueOnce(native(20)).mockResolvedValueOnce({data: split});
    await first.loadCoinMarkets();
    const original = watchlist(first);
    for (const selector of [ethereum, polygon]) {
      expect(
        original.queue.add(first.getCoinCatalog().fromSelector(selector)!),
      ).toBe(true);
    }
    expect(original.items).toHaveLength(2);
    return JSON.parse(
      JSON.stringify(original.items),
    ) as WatchlistState['items'];
  };

  it('preserves both contracts across a restart after the split could not be persisted', async () => {
    const saved = await saveWithFailedCacheWrite(restart());
    const session = restart();
    const restored = watchlist(session, saved);
    const unsubscribe = session.subscribeCoinCatalog(() =>
      restored.queue.catalogChanged(),
    );
    get.mockResolvedValueOnce(native(20)).mockResolvedValueOnce({data: split});
    const refresh = session.loadCoinMarkets();
    expect(session.getCoinCatalog().metadata).toEqual(merged.assets);
    expect(restored.items).toEqual(saved);
    await refresh;
    unsubscribe();
    expect(session.getCoinCatalog().metadata).toEqual(split.assets);
    expect(restored.items).toEqual(saved);
  });

  it('rejects an older native confirmation after restarting with a failed full snapshot write', async () => {
    const saved = await saveWithFailedCacheWrite(restart());
    const session = restart();
    const restored = watchlist(session, saved);
    const unsubscribe = session.subscribeCoinCatalog(() =>
      restored.queue.catalogChanged(),
    );
    try {
      get
        .mockResolvedValueOnce(native(10))
        .mockResolvedValueOnce({data: split});
      await session.loadCoinMarkets();
      expect(restored.items).toEqual(saved);
      expect(
        findWatchlistRow(session.getCoinCatalog(), [saved[0]], polygon),
      ).toBeUndefined();
      await restored.queue.sync();
      expect(restored.items).toEqual(saved);
    } finally {
      unsubscribe();
    }
  });

  it('records a newer native version even when the full request fails without rebuilding the catalog', async () => {
    const first = restart();
    get
      .mockResolvedValueOnce(native(20))
      .mockRejectedValueOnce(new Error('offline'));
    await first.loadCoinMarkets();
    const original = watchlist(first);
    for (const selector of [ethereum, polygon]) {
      expect(
        original.queue.add(first.getCoinCatalog().fromSelector(selector)!),
      ).toBe(true);
    }
    const session = restart();
    get.mockResolvedValueOnce(native(10));
    await session.loadCoinMarkets();
    const restored = watchlist(session, original.items);
    await restored.queue.sync();
    expect(restored.items).toEqual(original.items);
    expect(
      findWatchlistRow(session.getCoinCatalog(), [original.items[0]], polygon),
    ).toBeUndefined();
  });

  it('ignores a higher version from another BWS endpoint and drops damaged version data', async () => {
    const session = restart();
    get.mockResolvedValueOnce(native(10));
    await session.loadCoinMarkets();
    const catalog = session.getCoinCatalog();
    const [first, second] = [ethereum, polygon].map(
      selector => catalog.fromSelector(selector)!,
    );
    const saved = resetLegacyWatchlistState({
      ...initialWatchlistState,
      items: [
        {
          ...first,
          marketVersion: {
            source: 'https://other.example/v1/assetmetadata/',
            updatedAt: 30,
          },
        },
        {...second, marketVersion: {source: endpoint, updatedAt: '40'}},
      ],
    });
    expect(saved.items[1]).not.toHaveProperty('marketVersion');
    const restored = watchlist(session, saved.items);
    restored.queue.catalogChanged();
    expect(restored.items.map(item => item.selector)).toEqual([
      ethereum,
      polygon,
    ]);
    expect(
      groupWatchlist(restored.items, session.getCoinCatalog()).map(
        group => group.coin.selector,
      ),
    ).toEqual([ethereum]);
  });

  it('keeps the saved version across display repairs and resumes merging when BWS catches up', async () => {
    jest.useFakeTimers();
    try {
      const saved = await saveWithFailedCacheWrite(restart());
      const state = resetLegacyWatchlistState({
        ...initialWatchlistState,
        items: saved.map(item => ({...item, image: undefined})),
      });
      const session = restart();
      const restored = watchlist(session, state.items);
      const unsubscribe = session.subscribeCoinCatalog(() =>
        restored.queue.catalogChanged(),
      );
      get
        .mockResolvedValueOnce(native(10))
        .mockResolvedValueOnce({data: merged});
      await session.loadCoinMarkets();
      expect(restored.items).toHaveLength(2);
      jest.advanceTimersByTime(300001);
      get.mockReset();
      get
        .mockResolvedValueOnce(native(30))
        .mockResolvedValueOnce({data: {...merged, updatedAt: 30}});
      await session.loadCoinMarkets();
      unsubscribe();
      expect(restored.items.map(item => item.selector)).toEqual([
        ethereum,
        polygon,
      ]);
      expect(
        groupWatchlist(restored.items, session.getCoinCatalog()).map(
          group => group.coin.selector,
        ),
      ).toEqual([ethereum]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps both contracts if a failed write leaves the previous version inside its cache window', async () => {
    get.mockResolvedValueOnce(native(10));
    await restart().loadCoinMarkets();

    // A new launch sees the split during native seeding before reading the full cache.
    const first = restart();
    get.mockResolvedValueOnce(native(20));
    await first.fetchAssetMetadata('native');
    const saved = await saveWithFailedCacheWrite(first);

    const session = restart();
    const restored = watchlist(session, saved);
    const unsubscribe = session.subscribeCoinCatalog(() =>
      restored.queue.catalogChanged(),
    );
    get.mockClear();
    await session.loadCoinMarkets();
    unsubscribe();
    expect(get).not.toHaveBeenCalled();
    expect(session.getCoinCatalog().metadata).toEqual(merged.assets);
    expect(restored.items).toEqual(saved);
  });

  it('keeps both contracts when alert sync finishes before the version check, without a catalog listener', async () => {
    const session = restart();
    const saved = [ethereum, polygon].map(
      s => session.getCoinCatalog().fromSelector(s)!,
    );
    const restored = watchlist(session, saved);
    let finish!: (value: ReturnType<typeof native>) => void;
    get
      .mockReturnValueOnce(
        new Promise(resolve => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({data: split});
    const refresh = session.loadCoinMarkets();
    await restored.queue.sync();
    expect(restored.list).toHaveBeenCalledTimes(1);
    expect(restored.remove).not.toHaveBeenCalled();
    const afterSync = restored.items;
    finish(native(20));
    await refresh;
    expect(afterSync).toEqual(saved);
    expect(restored.items).toEqual(saved);
  });

  it('stops merging as soon as a confirmed version expires, even before the next refresh starts', async () => {
    jest.useFakeTimers();
    try {
      const session = restart();
      get.mockResolvedValueOnce(native(10));
      await session.loadCoinMarkets();
      const catalog = session.getCoinCatalog();
      const saved = [ethereum, polygon].map(
        selector => catalog.fromSelector(selector)!,
      );
      const restored = watchlist(session, saved);
      jest.advanceTimersByTime(300001);
      await restored.queue.sync();
      expect(restored.list).toHaveBeenCalledTimes(1);
      expect(restored.items).toEqual(saved);
    } finally {
      jest.useRealTimers();
    }
  });

  it('defers grouping offline and reconciles once when the same version is confirmed without rebuilding', async () => {
    const session = restart();
    const saved = [ethereum, polygon].map(
      s => session.getCoinCatalog().fromSelector(s)!,
    );
    const restored = watchlist(session, saved);
    const changed = jest.fn(() => restored.queue.catalogChanged());
    const unsubscribe = session.subscribeCoinCatalog(changed);
    get.mockRejectedValueOnce(new Error('offline'));
    await session.loadCoinMarkets();
    const catalog = session.getCoinCatalog();
    expect(restored.items).toEqual(saved);
    changed.mockClear();
    get.mockResolvedValueOnce(native(10));
    await Promise.all([session.loadCoinMarkets(), session.loadCoinMarkets()]);
    unsubscribe();
    expect(session.getCoinCatalog()).toBe(catalog);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(restored.items).toEqual(
      saved.map(item => ({
        ...item,
        marketVersion: {source: endpoint, updatedAt: 10},
      })),
    );
    expect(groupWatchlist(restored.items, catalog)).toHaveLength(1);
  });

  it('advances an existing row only on confirmation even when its display data has not loaded', async () => {
    const session = restart();
    const selector = {chain: 'eth', tokenAddress: '0xmissing'};
    const row = {
      id: selectorKey(selector),
      name: 'Missing',
      symbol: 'TEST',
      image: {uri: ''},
      selector,
    };
    const restored = watchlist(session, [row]);
    const stop = session.subscribeCoinCatalog(() =>
      restored.queue.catalogChanged(),
    );
    try {
      get
        .mockResolvedValueOnce(native(20))
        .mockResolvedValueOnce({data: merged});
      await session.loadCoinMarkets();
      expect(session.getCoinCatalog().isMetadataConfirmed()).toBe(false);
      expect(restored.items).toEqual([row]);
      get.mockResolvedValueOnce(native(20)).mockResolvedValueOnce({
        data: {...split, assets: {...split.assets, [row.id]: usdc}},
      });
      await session.loadCoinMarkets();
      expect(session.getCoinCatalog().fromSelector(selector)).toBeUndefined();
      expect(restored.items).toEqual([
        {...row, marketVersion: {source: endpoint, updatedAt: 20}},
      ]);
    } finally {
      stop();
    }
  });

  it('retains contracts added before a newer market split arrives and fails to persist', async () => {
    const first = restart();
    const original = watchlist(first);
    const unsubscribe = first.subscribeCoinCatalog(() =>
      original.queue.catalogChanged(),
    );
    try {
      let finish!: (response: ReturnType<typeof native>) => void;
      get
        .mockReturnValueOnce(
          new Promise(resolve => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce({data: split});
      const refresh = first.loadCoinMarkets();
      const catalog = first.getCoinCatalog();
      expect(catalog.isMetadataConfirmed()).toBe(false);
      for (const selector of [ethereum, polygon]) {
        expect(original.queue.add(catalog.fromSelector(selector)!)).toBe(true);
      }
      mockWrite.mockImplementationOnce(() => {
        throw new Error('MMKV write failed');
      });
      finish(native(20));
      await refresh;
      expect(first.getCoinCatalog().metadata).toEqual(split.assets);
      expect(original.items.map(item => item.marketVersion)).toEqual([
        {source: endpoint, updatedAt: 20},
        {source: endpoint, updatedAt: 20},
      ]);
    } finally {
      unsubscribe();
    }

    const saved = resetLegacyWatchlistState(
      JSON.parse(
        JSON.stringify({
          ...initialWatchlistState,
          items: original.items,
        }),
      ),
    );
    const next = restart();
    const restored = watchlist(next, saved.items);
    const stop = next.subscribeCoinCatalog(() =>
      restored.queue.catalogChanged(),
    );
    try {
      get
        .mockResolvedValueOnce(native(10))
        .mockResolvedValueOnce({data: split});
      await next.loadCoinMarkets();
      expect(restored.items.map(item => item.selector)).toEqual([
        ethereum,
        polygon,
      ]);
      expect(restored.items).toEqual(saved.items);
    } finally {
      stop();
    }
  });
});
