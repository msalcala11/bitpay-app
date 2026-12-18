import type {WatchlistCoin, WatchlistState} from './watchlist.models';
import {groupsFor} from './watchlist.groups';
import {getCoinCatalog} from './coin-registry';
import {isPriceAlertSelector, selectorKey} from './coins';

export const watchlistProperties = (state: WatchlistState, key: string) => {
  // Skip incomplete snapshots instead of reporting misleading counts.
  const assets: string[] = [];
  if (state.items.some(item => !isPriceAlertSelector(item?.selector))) return;
  for (const {coin: item} of groupsFor(state, getCoinCatalog(), key)) {
    if (typeof item?.symbol !== 'string' || !item.symbol.trim()) return;
    assets.push(item.symbol.toLowerCase());
  }
  const context = state.contexts[key];
  // Restored rules can arrive before their token list. Count each active rule
  // once, including paused alerts, and exclude pending deletions.
  const active = new Set<string>();
  if (context) {
    if (!Array.isArray(context.unresolved)) return;
    const alerts = Object.values(context.alerts).map(entry => entry?.alert);
    for (const alert of [...alerts, ...context.unresolved]) {
      if (!isPriceAlertSelector(alert)) return;
      const id = selectorKey(alert);
      if (!context.pendingRemovals[id]) active.add(id);
    }
  }
  return {
    watchlist_assets: assets,
    watchlist_count: assets.length,
    price_alert_count: active.size,
    price_alerts_enabled: state.priceAlertsEnabled,
  };
};

export type WatchlistProperties = NonNullable<
  ReturnType<typeof watchlistProperties>
>;

// BWS uses the native coin code or the token's market symbol for Triggered.
// A token list can abbreviate that symbol or omit spaces.
export const priceAlertCoin = (coin: WatchlistCoin, marketSymbol?: string) =>
  ('coin' in coin.selector
    ? coin.selector.coin
    : marketSymbol || coin.symbol
  ).toLowerCase();
