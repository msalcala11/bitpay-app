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
import {reviewSheet} from './alert-form';
import {WATCHLIST_MAX_ASSETS} from '../../constants/watchlist';
import {
  alertCurrency,
  selectorKey,
  watchlistId,
  watchlistCoin,
  type CoinCatalog,
} from './coins';
import {groupsFor, removalMembers} from './watchlist.groups';
import {
  RegistrationWriter,
  type RegistrationChange,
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
  private readonly writers = new Map<string, RegistrationWriter>();
  constructor(private readonly deps: Dependencies) {}

  private writer(key: string) {
    let writer = this.writers.get(key);
    if (!writer) {
      writer = new RegistrationWriter();
      this.writers.set(key, writer);
    }
    return writer;
  }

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

  private updateContext(
    key: string,
    patch: Partial<AlertContextState>,
    changes: Partial<WatchlistState> = {},
  ) {
    const state = this.deps.read();
    this.deps.write({
      ...state,
      ...changes,
      contexts: {...state.contexts, [key]: {...this.context(key), ...patch}},
    });
  }

  // One active request per signing identity. Conflicting operations fail fast;
  // a late completion cannot update the state of a replacement request.
  private async run<T>(
    status: 'loading' | 'preferences' | 'saving' | 'deleting',
    work: (req: AlertRequest, api: Api) => Promise<T>,
    targetId?: string,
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
    const req: AlertRequest = {
      ...(changed ? {} : previous),
      key,
      user,
      status,
      targetId,
    };
    this.deps.write({
      ...state,
      request: req,
      activeContext: key,
      ...(changed && previous ? {alertSheet: undefined} : {}),
    });
    const finish = (next: Partial<AlertRequest>) => {
      if (this.current(req))
        this.deps.write({
          ...this.deps.read(),
          request: {...req, ...next, targetId: undefined},
        });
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
    } finally {
      const latest = this.deps.environment();
      if (
        status !== 'loading' &&
        latest.context === key &&
        latest.externalUserId === user &&
        (latest.pushEnabled !== pushEnabled || latest.currency !== currency)
      )
        void this.preferencesChanged();
    }
  }

  private async register(key: string, change: RegistrationChange = {}) {
    const writer = this.writer(key);
    await writer.update(change, async ({canCreate, enabled}) => {
      if (this.deps.environment().context !== key) return;
      const previous = writer.confirmed ?? this.context(key).registration;
      if (!previous?.registered && !canCreate?.()) return;
      const api = this.deps.api();
      let registration;
      try {
        registration = await updateRegistration(
          api,
          previous,
          this.deps.getBrazeDeviceId,
          () => {
            const env = this.deps.environment();
            if (
              env.context !== key ||
              (!previous?.registered && !canCreate?.())
            )
              return;
            return {
              ...env,
              priceAlertsEnabled: this.deps.read().priceAlertsEnabled,
            };
          },
          enabled,
        );
      } catch (error) {
        // A lost response may have applied the toggle. Read it back without
        // repeating the write or disturbing an unrelated rule operation.
        if (
          !priceAlertsError(error).outcomeUnknown ||
          this.deps.environment().context !== key
        )
          throw error;
        registration = (await api.list()).registration;
      }
      if (!registration || registration === previous) return;
      // Retain an old destination's acknowledgement for the next comparison,
      // even when the UI is already showing the replacement account.
      writer.confirmed = registration;
      const active = this.deps.environment();
      if (
        active.context === key &&
        registration.registered &&
        registration.externalUserId === active.externalUserId
      ) {
        this.updateContext(
          key,
          {registration},
          {priceAlertsEnabled: registration.priceAlertsEnabled},
        );
      }
    });
    if (
      (!change.canCreate && change.enabled === undefined) ||
      this.deps.environment().context !== key
    )
      return;
    const confirmed = writer.confirmed ?? this.context(key).registration;
    if (
      !confirmed?.registered ||
      confirmed.externalUserId !== this.deps.environment().externalUserId ||
      (change.enabled !== undefined &&
        confirmed.priceAlertsEnabled !== change.enabled)
    )
      throw new PriceAlertsError('PRICE_ALERTS_REQUEST_FAILED');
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
      if (req.status !== 'ready' && req.status !== 'error') {
        if (mode === 'preferences' && req.status !== 'disabled')
          await this.preferencesChanged();
        return;
      }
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
        const writer = this.writer(key);
        const before = writer.confirmed;
        const response: PriceAlertsResponse = await api.list();
        if (!this.current(request)) return;
        // A registration acknowledged since this read started wins over its stale snapshot.
        if (writer.confirmed === before)
          writer.confirmed = response.registration;
        const registration = writer.confirmed ?? response.registration;
        const {alerts} = response;
        const latest = this.deps.read();
        this.deps.write(
          applyRules(
            registration.registered
              ? {...latest, priceAlertsEnabled: registration.priceAlertsEnabled}
              : latest,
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
    if (!key) return;
    if (pushEnabled !== undefined) {
      try {
        await this.register(key);
      } catch {
        /* Next device refresh will retry. */
      }
    }
    if (
      this.deps.environment().context !== key ||
      this.deps.read().request?.status !== 'ready' ||
      !Object.values(this.context(key).alerts).some(
        ({alert}) => alert.code !== alertCurrency(currency),
      )
    )
      return;
    try {
      await this.run('preferences', async (req, api) => {
        for (const [id, {alert}] of Object.entries(this.context(key).alerts)) {
          if (
            !this.current(req) ||
            this.deps.environment().currency !== currency
          )
            return;
          if (alert.code === alertCurrency(currency)) continue;
          const saved = await updateAlertCurrency(api, alert, currency);
          if (!this.current(req)) return;
          if (selectorKey(saved) !== selectorKey(alert))
            throw new PriceAlertsError(
              'PRICE_ALERTS_REQUEST_FAILED',
              undefined,
              true,
            );
          const alerts = {...this.context(key).alerts, [id]: {alert: saved}};
          this.updateContext(key, {alerts});
        }
      });
    } catch {
      /* Foreground refresh will retry preference changes. */
    }
  }

  async setEnabled(enabled: boolean) {
    const key = this.deps.environment().context;
    if (!key || !this.context(key).registration?.registered) {
      if (
        ['loading', 'saving'].includes(this.deps.read().request?.status ?? '')
      )
        throw new PriceAlertsError('NOT_READY');
      this.deps.write({...this.deps.read(), priceAlertsEnabled: enabled});
      return;
    }
    await this.register(key, {enabled});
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
        const reviewed = reviewSheet(current, this.deps.catalog());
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
      await this.register(req.key, {canCreate: () => this.current(req)});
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
      const latest = this.deps.read();
      const items = latest.items.some(item => item.id === coin.id)
        ? latest.items
        : [...latest.items, watchlistCoin(coin)];
      const alerts = {
        ...this.context(req.key).alerts,
        [coin.id]: {alert: saved},
      };
      this.updateContext(
        req.key,
        {alerts},
        {
          items,
          ...(sheet && latest.alertSheet === sheet
            ? {alertSheet: {...sheet, saved: true}}
            : {}),
        },
      );
      return saved;
    });
  }

  async turnOff(coin: WatchlistCoin, removeRow = false) {
    const state = this.deps.read(),
      key = this.deps.environment().context;
    const context = key && this.context(key);
    const alert = context ? context.alerts[coin.id]?.alert : undefined;
    const members = removalMembers(state, this.deps.catalog(), coin.id);
    const remaining = () => {
      const current = this.deps.read();
      const stillGrouped = removalMembers(
        current,
        this.deps.catalog(),
        coin.id,
      );
      return current.items.filter(
        item => !(members.includes(item.id) && stillGrouped.includes(item.id)),
      );
    };
    if (!alert) {
      if (!removeRow) return;
      if (
        !state.request ||
        !this.current(state.request) ||
        state.request.uncertain ||
        (state.request.status !== 'disabled' &&
          (!context ||
            !context.registration ||
            !['ready', 'error'].includes(state.request.status)))
      )
        throw new PriceAlertsError('NOT_READY');
      this.deps.write({...state, items: remaining()});
      return;
    }
    return this.run(
      'deleting',
      async (req, api) => {
        const result = await api.remove(alert);
        if (!this.current(req)) return;
        if (result?.disabled !== true)
          throw new PriceAlertsError(
            'PRICE_ALERTS_REQUEST_FAILED',
            undefined,
            true,
          );
        const alerts = {...this.context(req.key).alerts};
        delete alerts[coin.id];
        this.updateContext(
          req.key,
          {alerts},
          removeRow ? {items: remaining()} : {},
        );
        return alert;
      },
      coin.id,
    );
  }

  remove(coin: WatchlistCoin) {
    return this.turnOff(coin, true);
  }
}
