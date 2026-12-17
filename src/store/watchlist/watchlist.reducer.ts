import type {AnyAction} from 'redux';
import {createTransform} from 'redux-persist';
import {WATCHLIST_MAX_ASSETS} from '../../constants/watchlist';
import {
  DEFAULT_WATCHLIST,
  buildCoinCatalog,
  isPriceAlertSelector,
  isWatchlistImage,
  watchlistCoin,
  watchlistId,
} from './coins';
import {SupportedCurrencyOptions} from '../../constants/SupportedCurrencyOptions';
import type {
  AlertContextState,
  MarketVersion,
  WatchlistCoin,
  WatchlistState,
} from './watchlist.models';

const initialCatalog = buildCoinCatalog(SupportedCurrencyOptions, {
  tokenOptionsByAddress: {},
  tokenDataByAddress: {},
});
export const initialWatchlistState: WatchlistState = {
  items: DEFAULT_WATCHLIST.slice(0, WATCHLIST_MAX_ASSETS).map(
    symbol => initialCatalog.fromSelector({coin: symbol})!,
  ),
  contexts: {},
  order: 0,
  priceAlertsEnabled: true,
  permissionPromptShown: false,
  permissionAllowed: undefined,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const validId = (id: unknown): id is string =>
  typeof id === 'string' && (id.startsWith('coin:') || id.startsWith('token:'));

const hasText = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim();

const isMarketVersion = (value: unknown): value is MarketVersion =>
  isRecord(value) &&
  hasText(value.source) &&
  typeof value.updatedAt === 'number' &&
  Number.isSafeInteger(value.updatedAt) &&
  value.updatedAt > 0;

// Re-key ticker-based rows and each identity's queued work using their stored
// contracts. This must work before the token catalog or market metadata loads.
export const resetLegacyWatchlistState = (state: unknown): WatchlistState => {
  const saved = isRecord(state) ? state : {};
  const fresh = (): WatchlistState => ({
    ...initialWatchlistState,
    items: initialWatchlistState.items.map(watchlistCoin),
    contexts: {},
    priceAlertsEnabled:
      typeof saved.priceAlertsEnabled === 'boolean'
        ? saved.priceAlertsEnabled
        : initialWatchlistState.priceAlertsEnabled,
    permissionPromptShown:
      typeof saved.permissionPromptShown === 'boolean'
        ? saved.permissionPromptShown
        : initialWatchlistState.permissionPromptShown,
  });
  if (!Array.isArray(saved.items) || !isRecord(saved.contexts)) return fresh();
  const rows = new Map<string, string>();
  const items: WatchlistCoin[] = [];
  let changed = false;
  for (const item of saved.items) {
    if (
      !isRecord(item) ||
      !validId(item.id) ||
      !isPriceAlertSelector(item.selector)
    )
      return fresh();
    const id = watchlistId(item.selector);
    changed ||= item.id !== id;
    rows.set(item.id, id);
    const {selector, symbol, name, image, marketVersion} = item;
    const version = isMarketVersion(marketVersion) ? marketVersion : undefined;
    changed ||= marketVersion !== undefined && !version;
    const identity = {
      id,
      selector,
      ...(version ? {marketVersion: version} : {}),
    };
    if (hasText(symbol) && hasText(name) && isWatchlistImage(image)) {
      items.push({...identity, name, symbol, image});
      continue;
    }
    // Restore the display fields together without changing the saved selector
    // or discarding any queued alert operations.
    changed = true;
    const known = initialCatalog.fromSelector(selector);
    if (known) {
      items.push({...known, ...identity});
    } else if (hasText(symbol)) {
      // Token lists load after rehydration and will refresh these fields.
      items.push({
        ...identity,
        symbol,
        name: hasText(name) ? name : symbol,
        image: isWatchlistImage(image) ? image : {uri: ''},
      });
    }
  }

  const contexts: WatchlistState['contexts'] = {};
  for (const [key, value] of Object.entries(saved.contexts)) {
    if (
      !isRecord(value) ||
      !isRecord(value.alerts) ||
      !isRecord(value.intents) ||
      !isRecord(value.pendingRemovals)
    )
      return fresh();
    const current = value as unknown as AlertContextState;
    const ids = new Map(rows);
    // Unresolved rules can be restored by the next list response. Keep the
    // user's rows, other rules and queued work if one selector is malformed.
    const unresolved = Array.isArray(current.unresolved)
      ? current.unresolved.filter(isPriceAlertSelector)
      : [];
    changed ||=
      !Array.isArray(current.unresolved) ||
      unresolved.length !== current.unresolved.length;
    const next: AlertContextState = {
      ...current,
      unresolved,
      alerts: {},
      intents: {},
      pendingRemovals: {},
    };
    for (const [oldId, entry] of Object.entries(current.alerts)) {
      if (!validId(oldId) || !isPriceAlertSelector(entry?.alert))
        return fresh();
      const id = watchlistId(entry.alert);
      ids.set(oldId, id);
      changed ||= oldId !== id;
      next.alerts[id] = entry;
    }
    for (const [keyForRemoval, removal] of Object.entries(
      current.pendingRemovals,
    )) {
      if (!validId(removal?.itemId) || !isPriceAlertSelector(removal.selector))
        return fresh();
      const itemId = watchlistId(removal.selector);
      // The old queue could schedule a duplicate cleanup solely because two
      // tickers matched. Let the next list restore those alerts instead.
      if (removal.scope === 'selector' && removal.itemId !== itemId) {
        changed = true;
        continue;
      }
      if (!ids.has(removal.itemId)) ids.set(removal.itemId, itemId);
      changed ||= removal.itemId !== itemId;
      next.pendingRemovals[keyForRemoval] = {...removal, itemId};
    }
    for (const [oldId, intent] of Object.entries(current.intents)) {
      if (!validId(oldId)) return fresh();
      next.intents[ids.get(oldId) ?? oldId] = intent;
    }
    contexts[key] = next;
  }
  const original = saved as unknown as WatchlistState;
  return changed ? {...original, items, contexts} : original;
};

export const watchlistPersistTransform = createTransform<
  WatchlistState,
  WatchlistState
>(state => state, resetLegacyWatchlistState, {whitelist: ['WATCHLIST']});

export const needsDefaultOrder = ({items, defaultOrderSet}: WatchlistState) =>
  !defaultOrderSet &&
  items.length === initialWatchlistState.items.length &&
  items.every(
    (item, index) =>
      item.id === initialWatchlistState.items[index].id &&
      isRecord(item.selector) &&
      'coin' in item.selector &&
      item.selector.coin === DEFAULT_WATCHLIST[index],
  );

export const watchlistReducer = (
  state = initialWatchlistState,
  action: AnyAction,
): WatchlistState => {
  if (action.type !== 'WATCHLIST/UPDATE') return state;
  const next: WatchlistState = action.payload;
  // Once customized, even a list manually reordered back to the defaults is user-owned.
  return next.defaultOrderSet || needsDefaultOrder(next)
    ? next
    : {...next, defaultOrderSet: true};
};

export const updateWatchlist = (payload: WatchlistState) => ({
  type: 'WATCHLIST/UPDATE' as const,
  payload,
});
