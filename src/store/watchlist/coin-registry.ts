import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';
import {tokenManager, type TokenData} from '../../managers/TokenManager';
import {cachedAssetMetadata, fetchAssetMetadata} from './asset-metadata';
import {buildCoinCatalog} from './coins';

let source: TokenData = {tokenOptionsByAddress: {}, tokenDataByAddress: {}};
let catalog = buildCoinCatalog(SupportedCurrencyOptions, source);
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;
const rebuild = (data: TokenData, metadata = catalog.metadata) => {
  if (
    metadata === catalog.metadata &&
    data.tokenOptionsByAddress === source.tokenOptionsByAddress &&
    data.tokenDataByAddress === source.tokenDataByAddress
  ) {
    return;
  }
  source = data;
  catalog = buildCoinCatalog(SupportedCurrencyOptions, data, metadata);
  listeners.forEach(listener => listener());
};
export const getCoinCatalog = () => {
  rebuild(tokenManager.getTokenOptions());
  return catalog;
};
export const subscribeCoinCatalog = (listener: () => void) => {
  if (!unsubscribe) {
    unsubscribe = tokenManager.subscribe(rebuild);
  }
  listeners.add(listener);
  rebuild(tokenManager.getTokenOptions());
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
};

// Publish the disk snapshot before waiting for a stale check. Token lists may
// finish loading on either side of the request.
export const loadCoinMarkets = async () => {
  const saved = cachedAssetMetadata();
  if (saved) rebuild(tokenManager.getTokenOptions(), saved);
  const metadata = await fetchAssetMetadata('all');
  if (metadata) rebuild(tokenManager.getTokenOptions(), metadata);
};
