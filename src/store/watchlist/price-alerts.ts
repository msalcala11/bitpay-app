import {
  PriceAlertsError,
  priceAlertsError,
  type PriceAlertsApi,
} from '../../api/price-alerts';
import type {
  PriceAlert,
  PriceAlertThreshold,
  PriceAlertsResponse,
} from '../../api/price-alerts/price-alerts.types';
import {WATCHLIST_MAX_ASSETS} from '../../constants/watchlist';
import {
  alertCurrency,
  findWatchlistRow,
  selectorKey,
  watchlistId,
  watchlistCoin,
  type CoinCatalog,
} from './coins';
import {groupsFor, moveWatchlistGroup} from './watchlist.groups';
import {
  updateRegistration,
  updateAlertCurrency,
} from './price-alerts.preferences';
import {
  emptyAlertContext,
  type AlertContextState,
  type AlertRequest,
  type WatchlistCoin,
  type WatchlistState,
} from './watchlist.models';

export interface AlertEnvironment {
  context?: string;
  externalUserId?: string;
  pushEnabled?: boolean;
  currency: string;
}
type Api = Pick<PriceAlertsApi, 'list' | 'register' | 'save' | 'remove'>;
interface Dependencies {
  read: () => WatchlistState;
  write: (state: WatchlistState) => void;
  catalog: () => CoinCatalog;
  environment: () => AlertEnvironment;
  api: () => Api;
  getBrazeDeviceId: () => Promise<string | null>;
}

export function alertTarget(
  state: WatchlistState,
  catalog: CoinCatalog,
  requested: WatchlistCoin,
  key?: string,
) {
  const visible = groupsFor(state, catalog, key).map(group => group.coin);
  return findWatchlistRow(catalog, visible, requested.selector) ?? requested;
}

export const sameRule = (a?: PriceAlert, b?: PriceAlert) =>
  a === b ||
  (!!a &&
    !!b &&
    selectorKey(a) === selectorKey(b) &&
    a.thresholdPct === b.thresholdPct &&
    a.code === b.code);

// The sheet owns a specific contract and the rule the user reviewed.
// An incoming list or market change can ask for review, never redirect a write.
function reviewSheet(
  state: WatchlistState,
  catalog: CoinCatalog,
  draftThreshold?: PriceAlertThreshold,
) {
  const sheet = state.alertSheet;
  if (!sheet?.open || sheet.saved) return state;
  const coin = alertTarget(state, catalog, sheet.requested ?? sheet.coin);
  const expected = state.activeContext
    ? state.contexts[state.activeContext]?.alerts[coin.id]?.alert
    : undefined;
  if (coin.id === sheet.coin.id && sameRule(expected, sheet.expected))
    return state;
  return {
    ...state,
    alertSheet: {
      ...sheet,
      coin,
      expected,
      isEdit: !!expected,
      draftThreshold: expected ? undefined : draftThreshold,
      nonce: sheet.nonce + 1,
    },
  };
}

function applyRules(
  state: WatchlistState,
  key: string,
  context: AlertContextState,
  catalog: CoinCatalog,
) {
  const items = state.items.map(
    item => catalog.fromSelector(item.selector) ?? item,
  );
  const known = new Set(items.map(item => item.id));
  const alerts: AlertContextState['alerts'] = {};
  const unresolved: PriceAlert[] = [];
  for (const rule of [
    ...Object.values(context.alerts).map(entry => entry.alert),
    ...context.unresolved,
  ]) {
    const id = watchlistId(rule);
    if (!known.has(id)) {
      const coin = catalog.fromSelector(rule);
      if (!coin) {
        unresolved.push(rule);
        continue;
      }
      items.push(coin);
      known.add(id);
    }
    alerts[id] = {alert: rule};
  }
  return reviewSheet(
    {
      ...state,
      items,
      contexts: {...state.contexts, [key]: {...context, alerts, unresolved}},
    },
    catalog,
  );
}

export class PriceAlerts {
  constructor(private readonly deps: Dependencies) {}
  private current(req: AlertRequest) {
    const env = this.deps.environment();
    return (
      this.deps.read().request === req &&
      env.context === req.key &&
      env.externalUserId === req.user
    );
  }
  private context(key: string) {
    return this.deps.read().contexts[key] ?? emptyAlertContext();
  }

  // One active request per signing identity. Conflicting operations fail fast;
  // a late completion cannot update the state of a replacement request.
  private async run<T>(
    status: 'loading' | 'preferences' | 'saving' | 'deleting',
    work: (req: AlertRequest, api: Api) => Promise<T>,
  ) {
    const {
      context: key,
      externalUserId: user,
      pushEnabled,
      currency,
    } = this.deps.environment();
    const state = this.deps.read();
    const previous = state.request;
    if (
      !key ||
      (status !== 'loading' &&
        (!previous || previous.status !== 'ready' || !this.current(previous)))
    )
      throw new PriceAlertsError('NOT_READY');
    const changed = previous?.key !== key || previous.user !== user;
    const req: AlertRequest = {...(changed ? {} : previous), key, user, status};
    this.deps.write({
      ...state,
      request: req,
      activeContext: key,
      ...(changed && previous ? {alertSheet: undefined} : {}),
    });
    const finish = (next: Partial<AlertRequest>) => {
      if (this.current(req))
        this.deps.write({...this.deps.read(), request: {...req, ...next}});
    };
    try {
      if (!this.current(req)) return;
      const value = await work(req, this.deps.api());
      if (!this.current(req)) return;
      finish({
        status: 'ready',
        uncertain: false,
        checkedAt: status === 'loading' ? Date.now() : req.checkedAt,
      });
      // A device preference can change while another request owns the write slot.
      const latest = this.deps.environment();
      if (
        status !== 'loading' &&
        (latest.pushEnabled !== pushEnabled || latest.currency !== currency)
      )
        void this.preferencesChanged();
      return value;
    } catch (cause) {
      if (!this.current(req)) return;
      const error = priceAlertsError(cause);
      const uncertain =
        req.uncertain || (status !== 'loading' && error.outcomeUnknown);
      finish({
        status:
          error.code === 'PRICE_ALERTS_DISABLED'
            ? 'disabled'
            : status === 'loading' ||
              uncertain ||
              error.code === 'PRICE_ALERTS_UNREGISTERED'
            ? 'error'
            : 'ready',
        uncertain,
      });
      // An unacknowledged write may have landed. Only re-read, never replay it.
      if (
        status !== 'loading' &&
        (uncertain || error.code === 'PRICE_ALERTS_UNREGISTERED')
      ) {
        void this.sync('recover');
      }
      throw error;
    }
  }

  private async register(
    req: AlertRequest,
    api: Api,
    enabled = this.deps.read().priceAlertsEnabled,
  ) {
    const previous = this.context(req.key).registration;
    const registration = await updateRegistration(
      api,
      previous,
      this.deps.getBrazeDeviceId,
      () =>
        this.current(req)
          ? {...this.deps.environment(), priceAlertsEnabled: enabled}
          : undefined,
    );
    if (!this.current(req)) return;
    if (
      !registration?.registered ||
      registration.priceAlertsEnabled !== enabled
    )
      throw new PriceAlertsError('PRICE_ALERTS_REQUEST_FAILED');
    if (registration !== previous) {
      const state = this.deps.read();
      this.deps.write({
        ...state,
        contexts: {
          ...state.contexts,
          [req.key]: {...this.context(req.key), registration},
        },
      });
    }
  }

  async sync(mode: 'refresh' | 'preferences' | 'recover' = 'refresh') {
    const {context: key, externalUserId: user} = this.deps.environment();
    const state = this.deps.read();
    if (!key) {
      if (state.request)
        this.deps.write({
          ...state,
          request: undefined,
          activeContext: undefined,
          alertSheet: undefined,
        });
      return;
    }
    const req = state.request;
    if (req?.key === key && req.user === user) {
      if (req.status !== 'ready' && req.status !== 'error') return;
      if (
        req.status === 'ready' &&
        req.checkedAt &&
        Date.now() - req.checkedAt < 60000
      ) {
        if (mode === 'preferences') await this.preferencesChanged();
        return;
      }
    }
    try {
      const loaded = await this.run('loading', async (request, api) => {
        const {registration, alerts}: PriceAlertsResponse = await api.list();
        if (!this.current(request)) return;
        this.deps.write(
          applyRules(
            this.deps.read(),
            key,
            {registration, alerts: {}, unresolved: alerts},
            this.deps.catalog(),
          ),
        );
        return true;
      });
      if (loaded && mode !== 'recover') await this.preferencesChanged();
    } catch {
      /* Keep the confirmed snapshot for display. Retry on foreground or explicit refresh. */
    }
  }

  async preferencesChanged() {
    const {context: key, pushEnabled, currency} = this.deps.environment();
    if (
      !key ||
      pushEnabled === undefined ||
      !this.context(key).registration?.registered ||
      this.deps.read().request?.status !== 'ready'
    )
      return;
    try {
      await this.run('preferences', async (req, api) => {
        await this.register(req, api);
        for (const [id, {alert}] of Object.entries(this.context(key).alerts)) {
          if (
            !this.current(req) ||
            this.deps.environment().currency !== currency
          )
            return;
          if (alert.code === alertCurrency(currency)) continue;
          const saved = await updateAlertCurrency(api, alert, currency);
          if (!this.current(req)) return;
          const context = this.context(key);
          const state = this.deps.read();
          this.deps.write(
            reviewSheet(
              {
                ...state,
                contexts: {
                  ...state.contexts,
                  [key]: {
                    ...context,
                    alerts: {...context.alerts, [id]: {alert: saved}},
                  },
                },
              },
              this.deps.catalog(),
            ),
          );
        }
      });
    } catch {
      /* Foreground refresh will retry preference changes. */
    }
  }

  async setEnabled(enabled: boolean) {
    const key = this.deps.environment().context;
    if (
      this.deps.read().request &&
      this.deps.read().request?.status !== 'ready'
    )
      throw new PriceAlertsError('NOT_READY');
    if (!key || !this.context(key).registration?.registered) {
      this.deps.write({...this.deps.read(), priceAlertsEnabled: enabled});
      return;
    }
    await this.run('preferences', async (req, api) => {
      await this.register(req, api, enabled);
      if (this.current(req))
        this.deps.write({...this.deps.read(), priceAlertsEnabled: enabled});
    });
  }

  add(coin: WatchlistCoin) {
    const state = this.deps.read(),
      catalog = this.deps.catalog();
    if (
      state.items.some(item => item.id === coin.id) ||
      findWatchlistRow(catalog, state.items, coin.selector)
    )
      return false;
    if (groupsFor(state, catalog).length >= WATCHLIST_MAX_ASSETS)
      throw new PriceAlertsError('WATCHLIST_FULL');
    this.deps.write({...state, items: [...state.items, watchlistCoin(coin)]});
    return true;
  }

  reorder(id: string, to: number) {
    const state = this.deps.read();
    const move = moveWatchlistGroup(state, this.deps.catalog(), id, to);
    if (!move) return;
    this.deps.write({...state, items: move.items});
    return move.event;
  }

  catalogChanged() {
    const state = this.deps.read(),
      catalog = this.deps.catalog();
    const key = this.deps.environment().context;
    this.deps.write(
      key
        ? applyRules(state, key, this.context(key), catalog)
        : {
            ...state,
            items: state.items.map(
              item => catalog.fromSelector(item.selector) ?? item,
            ),
          },
    );
  }

  async save(coin: WatchlistCoin, threshold: PriceAlertThreshold) {
    const state = this.deps.read(),
      sheet = state.alertSheet;
    const env = this.deps.environment();
    if (env.pushEnabled === undefined) throw new PriceAlertsError('NOT_READY');
    const valid = () => {
      const current = this.deps.read();
      if (sheet) {
        if (
          !sheet.open ||
          sheet.saved ||
          sheet.coin.id !== coin.id ||
          sheet.identity !== this.deps.environment().context ||
          current.alertSheet?.nonce !== sheet.nonce ||
          !current.alertSheet.open
        )
          return false;
        const reviewed = reviewSheet(current, this.deps.catalog(), threshold);
        if (reviewed !== current) {
          this.deps.write(reviewed);
          return false;
        }
      }
      if (
        !current.items.some(item => item.id === coin.id) &&
        groupsFor(current, this.deps.catalog()).length >= WATCHLIST_MAX_ASSETS
      )
        throw new PriceAlertsError('WATCHLIST_FULL');
      return true;
    };
    if (!valid()) return;
    return this.run('saving', async (req, api) => {
      await this.register(req, api);
      if (!this.current(req) || !valid()) return;
      const saved = await api.save(
        coin.selector,
        threshold,
        alertCurrency(this.deps.environment().currency),
      );
      if (!this.current(req)) return;
      if (!saved || selectorKey(saved) !== selectorKey(coin.selector))
        throw new PriceAlertsError(
          'PRICE_ALERTS_REQUEST_FAILED',
          undefined,
          true,
        );
      const latest = this.deps.read(),
        context = this.context(req.key);
      const items = latest.items.some(item => item.id === coin.id)
        ? latest.items
        : [...latest.items, watchlistCoin(coin)];
      this.deps.write({
        ...latest,
        items,
        contexts: {
          ...latest.contexts,
          [req.key]: {
            ...context,
            alerts: {...context.alerts, [coin.id]: {alert: saved}},
          },
        },
        ...(sheet && latest.alertSheet === sheet
          ? {alertSheet: {...sheet, saved: true}}
          : {}),
      });
      return saved;
    });
  }

  async turnOff(coin: WatchlistCoin, removeRow = false) {
    const state = this.deps.read(),
      key = this.deps.environment().context;
    const context = key && this.context(key);
    const alert = context ? context.alerts[coin.id]?.alert : undefined;
    const group = groupsFor(state, this.deps.catalog(), key).find(
      g => g.coin.id === coin.id,
    );
    const members = new Set(group?.members.map(item => item.id) ?? [coin.id]);
    const remaining = () =>
      this.deps.read().items.filter(item => !members.has(item.id));
    if (!alert) {
      if (!removeRow) return;
      if (
        !context ||
        !context.registration ||
        !state.request ||
        !this.current(state.request) ||
        state.request.uncertain ||
        !['ready', 'error'].includes(state.request.status)
      )
        throw new PriceAlertsError('NOT_READY');
      this.deps.write({...state, items: remaining()});
      return;
    }
    return this.run('deleting', async (req, api) => {
      const result = await api.remove(alert);
      if (!this.current(req)) return;
      if (result?.disabled !== true)
        throw new PriceAlertsError(
          'PRICE_ALERTS_REQUEST_FAILED',
          undefined,
          true,
        );
      const latest = this.deps.read(),
        confirmed = this.context(req.key);
      const alerts = {...confirmed.alerts};
      delete alerts[coin.id];
      this.deps.write({
        ...latest,
        items: removeRow ? remaining() : latest.items,
        contexts: {...latest.contexts, [req.key]: {...confirmed, alerts}},
      });
      return alert;
    });
  }

  remove(coin: WatchlistCoin) {
    return this.turnOff(coin, true);
  }
}
