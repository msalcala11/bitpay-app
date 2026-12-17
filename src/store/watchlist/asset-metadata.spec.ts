import axios from 'axios';
import {cachedAssetMetadata, fetchAssetMetadata} from './asset-metadata';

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

it('seeds native defaults offline even if the request starts before deferred hydration', async () => {
  mockDisk.set(endpoint, JSON.stringify({updatedAt: 10, assets: full}));
  get.mockRejectedValue(new Error('offline'));
  const session = restart();
  const seed = session.fetchAssetMetadata('native');
  await session.loadCoinMarkets();
  expect((await seed)?.['native:btc']).toEqual(btc);
  expect(mockWrite).not.toHaveBeenCalled();
});
