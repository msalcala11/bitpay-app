import type {PriceAlert} from '../../api/price-alerts/price-alerts.types';
import {findWatchlistRow, selectorKey, type CoinCatalog} from './coins';
import {groupsFor} from './watchlist.groups';
import type {WatchlistCoin, WatchlistState} from './watchlist.models';

function alertTarget(
  state: WatchlistState,
  catalog: CoinCatalog,
  requested: WatchlistCoin,
) {
  const visible = groupsFor(state, catalog).map(group => group.coin);
  return findWatchlistRow(catalog, visible, requested.selector) ?? requested;
}

export const sameRule = (a?: PriceAlert, b?: PriceAlert) =>
  a === b ||
  (!!a &&
    !!b &&
    selectorKey(a) === selectorKey(b) &&
    a.thresholdPct === b.thresholdPct &&
    a.code === b.code);

// The original asset is kept only for validation. API calls always use the
// exact contract and rule presented on this particular sheet.
let nextSheet = 0;
type Sheet = NonNullable<WatchlistState['alertSheet']>;
export function bindAlertSheet(
  state: WatchlistState,
  catalog: CoinCatalog,
  requested: WatchlistCoin,
  context: Sheet['context'],
  afterAdd = false,
): Sheet {
  const coin = alertTarget(state, catalog, requested);
  const expected = state.activeContext
    ? state.contexts[state.activeContext]?.alerts[coin.id]?.alert
    : undefined;
  return {
    requested,
    coin,
    identity: state.activeContext,
    expected,
    isEdit: !!expected,
    context,
    afterAdd,
    open: true,
    nonce: ++nextSheet,
  };
}

export function reviewSheet(state: WatchlistState, catalog: CoinCatalog) {
  const sheet = state.alertSheet;
  if (!sheet?.open || sheet.saved) return state;
  const next = bindAlertSheet(
    state,
    catalog,
    sheet.requested,
    sheet.context,
    sheet.afterAdd,
  );
  if (
    next.identity === sheet.identity &&
    next.coin.id === sheet.coin.id &&
    sameRule(next.expected, sheet.expected)
  )
    return state;
  if (!next.expected) next.draftThreshold = sheet.draftThreshold;
  return {...state, alertSheet: next};
}
