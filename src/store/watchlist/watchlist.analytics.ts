import type {WatchlistCoin, WatchlistState} from './watchlist.models';
import {selectorKey} from './coins';

export const watchlistProperties = (state: WatchlistState, key: string) => {
  const context = state.contexts[key];
  // Restored rules can arrive before their token list. Count each active rule
  // once, including paused alerts, and exclude pending deletions.
  const active = new Set<string>();
  if (context) {
    const count = (selector: WatchlistCoin['selector']) => {
      const id = selectorKey(selector);
      if (!context.pendingRemovals[id]) active.add(id);
    };
    for (const entry of Object.values(context.alerts)) count(entry.alert);
    for (const alert of context.unresolved ?? []) count(alert);
  }
  return {
    watchlist_assets: state.items.map(item => item.symbol.toLowerCase()),
    watchlist_count: state.items.length,
    price_alert_count: active.size,
    price_alerts_enabled: state.priceAlertsEnabled,
  };
};

export type WatchlistProperties = ReturnType<typeof watchlistProperties>;

// BWS uses the native coin code or the token's market symbol for Triggered.
// A token list can abbreviate that symbol or omit spaces.
export const priceAlertCoin = (coin: WatchlistCoin, marketSymbol?: string) =>
  ('coin' in coin.selector
    ? coin.selector.coin
    : marketSymbol || coin.symbol
  ).toLowerCase();
