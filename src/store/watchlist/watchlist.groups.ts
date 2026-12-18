import {createSelector} from 'reselect';
import type {RootState} from '..';
import {getCoinCatalog} from './coin-registry';
import {findWatchlistRow, watchlistCoin, type CoinCatalog} from './coins';
import {WATCHLIST_MAX_ASSETS} from '../../constants/watchlist';
import {PriceAlertsError} from '../../api/price-alerts';
import type {
  AlertContextState,
  WatchlistCoin,
  WatchlistState,
} from './watchlist.models';

type Group = {coin: WatchlistCoin; members: WatchlistCoin[]};

// A market is a view of the user's ordered contracts. A provider merge or split
// must never rewrite membership. Each existing alert stays individually editable.
export function groupWatchlist(
  items: WatchlistCoin[],
  catalog: CoinCatalog,
  alerts?: AlertContextState['alerts'],
) {
  const groups: Group[] = [];
  const first = new Map<string, Group>();
  for (const item of items) {
    const key = catalog.groupKey(item.selector);
    const group = first.get(key);
    if (!group || (alerts?.[item.id] && alerts[group.coin.id])) {
      const entry = {coin: item, members: [item]};
      groups.push(entry);
      if (!group) first.set(key, entry);
    } else {
      group.members.push(item);
      if (alerts?.[item.id]) group.coin = item;
    }
  }
  return groups;
}

export const groupsFor = (
  state: WatchlistState,
  catalog: CoinCatalog,
  key = state.activeContext,
) =>
  groupWatchlist(
    state.items,
    catalog,
    key ? state.contexts[key]?.alerts : undefined,
  );

export const selectWatchlistItems = createSelector(
  (state: RootState) => state.WATCHLIST.items,
  ({WATCHLIST}: RootState) =>
    WATCHLIST.activeContext
      ? WATCHLIST.contexts[WATCHLIST.activeContext]?.alerts
      : undefined,
  () => getCoinCatalog(),
  (items, alerts, catalog) =>
    items.length < 2
      ? items
      : groupWatchlist(items, catalog, alerts).map(group => group.coin),
);

// Only an explicit removal can delete a group. Never use a stale alias to
// remove another contract or expand a removal while DELETE is in flight.
export function removalMembers(
  state: WatchlistState,
  catalog: CoinCatalog,
  id: string,
) {
  if (!catalog.isMetadataConfirmed()) return [id];
  const group = groupsFor(state, catalog).find(row => row.coin.id === id);
  return group?.members.map(item => item.id) ?? [id];
}

export const moveWatchlistGroup = (
  state: WatchlistState,
  catalog: CoinCatalog,
  id: string,
  to: number,
) => {
  const groups = groupsFor(state, catalog);
  const from = groups.findIndex(group => group.coin.id === id);
  const target = Math.max(0, Math.min(to, groups.length - 1));
  if (from < 0 || from === target) return;
  const [moved] = groups.splice(from, 1);
  groups.splice(target, 0, moved);
  return {
    items: groups.flatMap(group => group.members),
    event: {
      coin: moved.coin.symbol.toLowerCase(),
      from_position: from + 1,
      to_position: target + 1,
      moved_into_top_5: from >= 5 && target < 5,
    },
  };
};

export function addWatchlistItem(
  state: WatchlistState,
  catalog: CoinCatalog,
  coin: WatchlistCoin,
) {
  if (
    state.request?.status === 'saving' ||
    state.request?.status === 'deleting'
  )
    return;
  if (
    state.items.some(item => item.id === coin.id) ||
    findWatchlistRow(catalog, state.items, coin.selector)
  )
    return;
  if (groupsFor(state, catalog).length >= WATCHLIST_MAX_ASSETS)
    throw new PriceAlertsError('WATCHLIST_FULL');
  return [...state.items, watchlistCoin(coin)];
}
