import axios from 'axios';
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
const cacheMs = 5 * 60 * 1000;
let cached: {assets: AssetMetadata; expires: number} | undefined;
let pending: Promise<AssetMetadata | undefined> | undefined;

async function requestMetadata(path: string) {
  try {
    const {data} = await axios.get<{assets: AssetMetadata}>(path, {
      timeout: 10000,
    });
    const assets = data?.assets;
    if (
      assets &&
      typeof assets === 'object' &&
      !Array.isArray(assets) &&
      Object.keys(assets).length
    ) {
      return assets;
    }
  } catch {
    // A cold or older BWS can still serve the verified token lists.
  }
}

// Keep the full market snapshot out of Redux and fetch it on demand.
export const cachedAssetMetadata = () => cached?.assets;
export const fetchAssetMetadata = async (scope: 'native' | 'all') => {
  if (cached && Date.now() < cached.expires) return cached.assets;
  if (scope === 'native') return requestMetadata(url + '?scope=native');

  pending ??= requestMetadata(url)
    .then(assets => {
      if (assets) cached = {assets, expires: Date.now() + cacheMs};
      return cached?.assets;
    })
    .finally(() => {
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
