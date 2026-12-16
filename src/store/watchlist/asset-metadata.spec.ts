import axios from 'axios';
import {cachedAssetMetadata, fetchAssetMetadata} from './asset-metadata';

jest.mock('axios');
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
  get.mockReset();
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
