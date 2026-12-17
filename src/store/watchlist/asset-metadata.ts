import axios from 'axios';
import {MMKV} from 'react-native-mmkv';
import {BASE_MARKET_DATA_URL} from '../../constants/config';
import {BitpaySupportedTokens} from '../../constants/currencies';
import {coinSymbol, selectorKey} from './coins';
import type {WatchlistCoin} from './watchlist.models';

export type AssetMetadata = Record<
  string,
  {
    marketId?: string;
    marketCapUsd: number | null;
    isStableCoin: boolean;
    isRehypothecated?: boolean;
  }
>;

const url = `${BASE_MARKET_DATA_URL}/v1/assetmetadata/`;
const checkedAtKey = url + ':checkedAt';
const cacheMs = 5 * 60 * 1000;
type Snapshot = {assets: AssetMetadata; updatedAt?: number};
let storage: MMKV | undefined;
const marketStorage = () =>
  (storage ??= new MMKV({id: 'bitpay.asset-metadata.v1'}));
let hydrated = false;
let cached: Snapshot | undefined;
let checkedAt = 0;
let pending: Promise<AssetMetadata | undefined> | undefined;

const validSnapshot = (data: Snapshot | undefined): data is Snapshot => {
  const assets = data?.assets;
  if (
    !assets ||
    typeof assets !== 'object' ||
    Array.isArray(assets) ||
    (data.updatedAt !== undefined && !Number.isFinite(data.updatedAt))
  )
    return false;
  const entries = Object.values(assets);
  return (
    entries.length > 0 &&
    entries.every(
      entry =>
        typeof entry?.isStableCoin === 'boolean' &&
        (entry.marketCapUsd === null || Number.isFinite(entry.marketCapUsd)),
    )
  );
};

async function requestMetadata(path: string) {
  try {
    const {data} = await axios.get<Snapshot>(path, {timeout: 10000});
    if (validSnapshot(data)) return data;
  } catch {
    // A cold or older BWS can still serve the verified token lists.
  }
}

// Only public market data lives here. Keep local and production BWS snapshots separate.
export const cachedAssetMetadata = () => {
  if (!hydrated) {
    hydrated = true;
    try {
      const raw = marketStorage().getString(url);
      const snapshot = raw && JSON.parse(raw);
      if (validSnapshot(snapshot)) {
        cached = snapshot;
        checkedAt = marketStorage().getNumber(checkedAtKey) ?? 0;
      }
    } catch {
      // An unreadable cache must not prevent a network refresh.
    }
  }
  return cached?.assets;
};

async function refreshMetadata() {
  // Both scopes share a publication timestamp. Check the small native response
  // before downloading the full catalog again.
  let current: Snapshot | undefined;
  if (cached?.updatedAt !== undefined) {
    const latest = await requestMetadata(url + '?scope=native');
    if (!latest) return cached.assets;
    if (latest.updatedAt === cached.updatedAt) current = cached;
  }

  const next = current ?? (await requestMetadata(url));
  if (!next) return cached?.assets;
  if (
    cached?.updatedAt !== undefined &&
    next.updatedAt !== undefined &&
    next.updatedAt < cached.updatedAt
  ) {
    return cached.assets;
  }
  const changed =
    next.updatedAt === undefined || next.updatedAt !== cached?.updatedAt;
  if (changed) cached = next;
  checkedAt = Date.now();
  try {
    const disk = marketStorage();
    if (changed) disk.set(url, JSON.stringify(next));
    disk.set(checkedAtKey, checkedAt);
    // MMKV reserves several times the snapshot size on large writes.
    if (changed) disk.trim();
  } catch {
    // Keep the in-memory snapshot even if persistence fails.
  }
  return cached?.assets;
}

export const fetchAssetMetadata = async (scope: 'native' | 'all') => {
  if (scope === 'all') cachedAssetMetadata();
  const age = Date.now() - checkedAt;
  if (cached && checkedAt > 0 && age >= 0 && age < cacheMs)
    return cached.assets;
  if (scope === 'native')
    return (await requestMetadata(url + '?scope=native'))?.assets;

  pending ??= refreshMetadata().finally(() => {
    pending = undefined;
  });
  return pending;
};

// Rank the exact contract used by the watchlist. A ticker can identify unrelated assets.
export const orderByMarketCap = <T extends WatchlistCoin>(
  coins: T[],
  assets?: AssetMetadata,
): T[] => {
  // A built-in row can span chains, including contracts absent from the wallet defaults.
  const builtInStablecoins = new Set(
    Object.values(BitpaySupportedTokens)
      .filter(token => token.properties.isStableCoin)
      .map(token => coinSymbol(token.coin)),
  );
  return coins
    .map(coin => {
      const key = selectorKey(coin.selector);
      const market = assets?.[key];
      const cap = market?.marketCapUsd;
      return {
        coin,
        stable:
          market?.isStableCoin ??
          ('builtin' in coin.image &&
            builtInStablecoins.has(coinSymbol(coin.symbol))),
        cap:
          typeof cap === 'number' && Number.isFinite(cap) && cap >= 0
            ? cap
            : -1,
      };
    })
    .sort((a, b) => Number(a.stable) - Number(b.stable) || b.cap - a.cap)
    .map(row => row.coin);
};
