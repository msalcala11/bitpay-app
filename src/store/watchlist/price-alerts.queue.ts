import {
  PriceAlertsError,
  priceAlertsError,
  normalizeSelector,
} from '../../api/price-alerts';
import type {PriceAlertsApi} from '../../api/price-alerts';
import type {
  PriceAlert,
  PriceAlertPreferences,
  PriceAlertSelector,
  PriceAlertsResponse,
  PriceAlertThreshold,
} from '../../api/price-alerts/price-alerts.types';
import {WATCHLIST_MAX_ASSETS} from '../../constants/watchlist';
import {
  alertCurrency,
  selectorKey,
  findWatchlistRow,
  watchlistCoin,
  watchlistId,
  type CoinCatalog,
} from './coins';
import {
  emptyAlertContext,
  type AlertContextState,
  type WatchlistCoin,
  type WatchlistState,
} from './watchlist.models';

export interface AlertEnvironment {
  // Undefined until persistence and signing identity are ready.
  context?: string;
  externalUserId?: string;
  pushEnabled: boolean | undefined;
  currency: string;
}

export interface AlertQueueDependencies {
  read: () => WatchlistState;
  write: (state: WatchlistState) => void;
  environment: () => AlertEnvironment;
  getBrazeDeviceId: () => Promise<string | null>;
  catalog: () => CoinCatalog;
  api: () => Pick<PriceAlertsApi, 'list' | 'register' | 'save' | 'remove'>;
  now?: () => number;
}

type Ticket = {key: string; generation: number};

// One instance per Redux store. Every network call, including nested recovery
// work, runs inside a context's serial tail. State is reread at each await.
export class PriceAlertQueue {
  private tails = new Map<string, Promise<unknown>>();
  private probes = new Set<string>();
  private initialized = new Set<string>();
  private syncing = new Map<string, Promise<void>>();
  private generation = 0;
  private active?: string;
  private desiredEnabled = new Map<string, boolean>();
  private pendingUserOrders = new Map<number, WatchlistCoin>();
  private permissionWaiters = new Set<{ticket: Ticket; resolve: () => void}>();

  constructor(private readonly deps: AlertQueueDependencies) {}

  permissionChanged() {
    for (const waiter of this.permissionWaiters) {
      if (
        !this.current(waiter.ticket) ||
        this.context(waiter.ticket).disabled ||
        this.deps.environment().pushEnabled !== undefined
      ) {
        this.permissionWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  private enqueueAfterPermission<T>(
    ticket: Ticket,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    if (
      this.deps.environment().pushEnabled !== undefined ||
      !this.current(ticket) ||
      this.context(ticket).disabled
    ) {
      return this.enqueue(ticket, task);
    }
    // Never hold the serial tail while waiting: launch list/recovery work must
    // still run. The caller has already recorded its original user order.
    return new Promise<void>(resolve =>
      this.permissionWaiters.add({ticket, resolve}),
    ).then(() => this.enqueue(ticket, task));
  }

  private activate(): Ticket | undefined {
    const key = this.deps.environment().context;
    if (key !== this.active) {
      this.active = key;
      this.generation++;
    }
    this.permissionChanged();
    if (!key) {
      return undefined;
    }
    const state = this.deps.read();
    if (!this.initialized.has(key)) {
      this.initialized.add(key);
      const context = {
        ...emptyAlertContext(),
        ...state.contexts[key],
        disabled: false,
      };
      this.deps.write({
        ...state,
        activeContext: key,
        contexts: {
          ...state.contexts,
          [key]: context,
        },
      });
    } else if (state.activeContext !== key) {
      this.deps.write({...state, activeContext: key});
    }
    return {key, generation: this.generation};
  }

  private current(ticket: Ticket) {
    return (
      this.deps.environment().context === ticket.key &&
      this.active === ticket.key &&
      this.generation === ticket.generation
    );
  }

  private context(ticket: Ticket) {
    return this.deps.read().contexts[ticket.key];
  }

  private patch(
    ticket: Ticket,
    update: (
      context: AlertContextState,
      state: WatchlistState,
    ) => Partial<AlertContextState>,
    saved?: Pick<WatchlistState, 'items' | 'alertSheet'>,
  ) {
    if (!this.current(ticket)) {
      return;
    }
    const state = this.deps.read();
    this.deps.write({
      ...state,
      ...saved,
      contexts: {
        ...state.contexts,
        [ticket.key]: {
          ...state.contexts[ticket.key],
          ...update(state.contexts[ticket.key], state),
        },
      },
    });
  }

  private enqueue<T>(
    ticket: Ticket,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    const result = (this.tails.get(ticket.key) || Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (!this.current(ticket) || this.context(ticket).disabled) {
          return undefined;
        }
        return task();
      });
    this.tails.set(
      ticket.key,
      result.catch(() => {}),
    );
    return result;
  }

  private async call<T>(
    ticket: Ticket,
    request: () => Promise<T>,
    selector?: PriceAlertSelector,
  ): Promise<T> {
    try {
      return await request();
    } catch (cause) {
      const error = priceAlertsError(cause);
      this.patch(ticket, context => ({
        ...(error.code === 'PRICE_ALERTS_DISABLED' ? {disabled: true} : {}),
        ...(error.outcomeUnknown && selector
          ? {
              unknownSelectors: {
                ...context.unknownSelectors,
                [selectorKey(selector)]: true,
              },
            }
          : {}),
      }));
      this.permissionChanged();
      throw error;
    }
  }

  private intent(
    ticket: Ticket,
    itemId: string,
    kind: 'save' | 'off' | 'remove',
  ) {
    const state = this.deps.read();
    const order = state.order + 1;
    this.deps.write({
      ...state,
      order,
      contexts: {
        ...state.contexts,
        [ticket.key]: {
          ...state.contexts[ticket.key],
          intents: {
            ...state.contexts[ticket.key].intents,
            [itemId]: {order, kind},
          },
        },
      },
    });
    return order;
  }

  private wanted(ticket: Ticket, id: string, order: number) {
    return (
      this.current(ticket) && this.context(ticket).intents[id]?.order === order
    );
  }

  private async registration(ticket: Ticket) {
    if (
      !this.current(ticket) ||
      this.deps.environment().pushEnabled === undefined
    ) {
      return;
    }
    const context = this.context(ticket);
    if (!context.attemptedSave && !context.registration?.registered) {
      return;
    }
    if (context.registrationUnknown) {
      await this.list(ticket);
      if (!this.current(ticket)) {
        return;
      }
    }
    // Only the current SDK can identify this installation. Never reuse the
    // server's last acknowledged device ID as the target after a restore.
    const brazeDeviceId = await this.deps.getBrazeDeviceId();
    if (!this.current(ticket)) {
      return;
    }
    const env = this.deps.environment();
    if (env.pushEnabled === undefined) {
      return;
    }
    if (!env.externalUserId) {
      throw new PriceAlertsError('MISSING_BRAZE_ID');
    }
    const values: PriceAlertPreferences = {
      externalUserId: env.externalUserId,
      brazeDeviceId,
      priceAlertsEnabled:
        this.desiredEnabled.get(ticket.key) ??
        this.deps.read().priceAlertsEnabled,
      pushEnabled: env.pushEnabled,
    };
    const previous = this.context(ticket).registration;
    const acknowledged = previous?.registered ? previous : undefined;
    const changes: Partial<PriceAlertPreferences> = {};
    for (const key of Object.keys(values) as (keyof PriceAlertPreferences)[]) {
      if (!acknowledged || values[key] !== acknowledged[key]) {
        Object.assign(changes, {[key]: values[key]});
      }
    }
    if (!Object.keys(changes).length) {
      return;
    }
    try {
      const registration = await this.call(ticket, () =>
        this.deps.api().register(changes),
      );
      this.patch(ticket, () => ({registration, registrationUnknown: false}));
    } catch (error) {
      if (priceAlertsError(error).outcomeUnknown) {
        this.patch(ticket, () => ({registrationUnknown: true}));
      }
      throw error;
    }
  }

  private async removals(ticket: Ticket) {
    const pending = Object.values(this.context(ticket).pendingRemovals).sort(
      (a, b) => a.order - b.order,
    );
    for (const removal of pending) {
      if (!this.current(ticket) || this.context(ticket).disabled) {
        return;
      }
      const key = selectorKey(removal.selector);
      if (this.context(ticket).pendingRemovals[key]?.order !== removal.order) {
        continue;
      }
      try {
        await this.call(
          ticket,
          () => this.deps.api().remove(removal.selector),
          removal.selector,
        );
        this.patch(ticket, context => {
          const pendingRemovals = {...context.pendingRemovals};
          const unknownSelectors = {...context.unknownSelectors};
          if (pendingRemovals[key]?.order === removal.order) {
            delete pendingRemovals[key];
            delete unknownSelectors[key];
          }
          return {pendingRemovals, unknownSelectors};
        });
      } catch {
        /* Retain the exact selector and retry on the next sync. */
      }
    }
  }

  // Save the publication with the contract, independently of the large MMKV snapshot.
  private savedCoin(coin: WatchlistCoin, catalog: CoinCatalog) {
    const row = watchlistCoin(coin);
    const current = catalog.getMarketVersion?.();
    const previous = coin.marketVersion;
    if (
      current &&
      (previous?.source !== current.source ||
        current.updatedAt > previous.updatedAt)
    ) {
      row.marketVersion = current;
    } else if (previous) {
      row.marketVersion = previous;
    }
    return row;
  }

  // A draft threshold is never consent to edit an existing alert. A new nonce
  // remounts the form with that alert's saved threshold and invalidates old callbacks.
  private reviewExistingAlert(state: WatchlistState, target: WatchlistCoin) {
    const sheet = state.alertSheet;
    if (
      !sheet?.open ||
      sheet.saved ||
      (sheet.isEdit && sheet.coin.id === target.id)
    )
      return state;
    const key = this.deps.environment().context;
    if (!key || !state.contexts[key]?.alerts[target.id]?.alert) return state;
    return {
      ...state,
      alertSheet: {
        ...sheet,
        coin: target,
        isEdit: true,
        nonce: sheet.nonce + 1,
      },
    };
  }

  // Coalesce rows when metadata arrives late. Keep an alerted contract in the
  // first position for its market. If two saved alerts now share a market,
  // keep both accessible until the user turns one off.
  private groupItems(state: WatchlistState): WatchlistState {
    const catalog = this.deps.catalog();
    // A stale market match is useful for browsing but could discard a saved contract.
    if (!catalog.isMetadataConfirmed(state.items)) return state;
    const contexts = Object.values(state.contexts);
    const pinned = ({id, selector}: WatchlistCoin) =>
      contexts.some(
        ctx =>
          ctx.alerts[id] ||
          this.pendingUserOrders.has(ctx.intents[id]?.order) ||
          ctx.unknownSelectors?.[selectorKey(selector)],
      );
    const positions = new Map<string, number>();
    const items: WatchlistCoin[] = [];
    for (const item of state.items) {
      const key = catalog.groupKey(item.selector);
      const index = positions.get(key);
      if (index === undefined) {
        positions.set(key, items.length);
        items.push(item);
      } else if (pinned(item)) {
        if (pinned(items[index])) items.push(item);
        else items[index] = item;
      }
    }
    const grouped =
      items.length === state.items.length ? state : {...state, items};
    const sheet = grouped.alertSheet;
    if (!sheet?.open || sheet.saved) return grouped;
    const target = findWatchlistRow(
      catalog,
      grouped.items,
      sheet.coin.selector,
    );
    return target && target.id !== sheet.coin.id
      ? this.reviewExistingAlert(grouped, target)
      : grouped;
  }

  private finishOrder(ticket: Ticket, order: number) {
    this.pendingUserOrders.delete(order);
    if (!this.current(ticket)) return;
    const state = this.deps.read();
    const grouped = this.groupItems(state);
    if (grouped !== state) this.deps.write(grouped);
  }

  private selectedCoin(coin: WatchlistCoin) {
    const state = this.deps.read();
    const catalog = this.deps.catalog();
    const row = findWatchlistRow(catalog, state.items, coin.selector);
    if (row) return row;
    if (!catalog.isMetadataConfirmed(state.items)) return coin;

    // A pending save has no row yet. Serialize equivalent saves on its original
    // contract so the latest threshold wins, even while waiting for permission.
    const context = this.deps.environment().context;
    const intents = context && state.contexts[context]?.intents;
    if (!intents || !this.pendingUserOrders.size) return coin;
    const key = catalog.groupKey(coin.selector);
    for (const [order, pending] of this.pendingUserOrders) {
      if (
        intents[pending.id]?.order === order &&
        catalog.groupKey(pending.selector) === key
      ) {
        return pending;
      }
    }
    return coin;
  }

  private reconcile(
    ticket: Ticket,
    response: PriceAlertsResponse,
    requestOrder: number,
    backendSnapshot = true,
  ) {
    if (!this.current(ticket)) {
      return;
    }
    const state = this.deps.read();
    const context = this.context(ticket);
    const catalog = this.deps.catalog();
    const items = [...state.items];
    const alerts: AlertContextState['alerts'] = backendSnapshot
      ? {}
      : {...context.alerts};
    const pendingRemovals = {...context.pendingRemovals};
    const unresolved: PriceAlert[] = [];
    const busy = (id: string) =>
      context.intents[id]?.order > requestOrder ||
      this.pendingUserOrders.has(context.intents[id]?.order);
    for (const [id, value] of Object.entries(context.alerts)) {
      if (busy(id)) alerts[id] = value;
    }
    // Every rule and removal belongs to one exact selector. A market match
    // alone must never retarget an edit or queue a DELETE for another contract.
    for (const alert of response.alerts) {
      const key = selectorKey(alert);
      const id = watchlistId(alert);
      if (pendingRemovals[key]) continue;
      const intent = context.intents[id];
      if (intent?.kind === 'remove') {
        pendingRemovals[key] = {
          itemId: id,
          selector: alert,
          order: intent.order,
        };
        continue;
      }
      if (busy(id)) continue;
      const index = items.findIndex(item => item.id === id);
      const display = catalog.fromSelector(alert);
      const coin = items[index] ?? display;
      if (!coin) {
        unresolved.push(alert);
        continue;
      }
      alerts[id] = {...(!backendSnapshot ? context.alerts[id] : {}), alert};
      const item = {
        ...this.savedCoin(coin, catalog),
        name: display?.name || coin.name,
        symbol: display?.symbol || coin.symbol,
        image: display?.image || coin.image,
        selector: normalizeSelector(alert),
      };
      if (index < 0) items.push(item);
      else items[index] = item;
    }
    // A list settles outcomes at its snapshot time only. Timed-out requests
    // might still arrive at the server later; no server ordering is assumed.
    const unknownSelectors = {...context.unknownSelectors};
    for (const key of Object.keys(unknownSelectors)) {
      if (backendSnapshot && !pendingRemovals[key]) {
        delete unknownSelectors[key];
      }
    }
    const intents = backendSnapshot
      ? Object.fromEntries(
          Object.entries(context.intents).filter(
            ([, intent]) =>
              intent.order > requestOrder ||
              this.pendingUserOrders.has(intent.order),
          ),
        )
      : context.intents;
    this.deps.write(
      this.groupItems({
        ...state,
        items,
        contexts: {
          ...state.contexts,
          [ticket.key]: {
            ...context,
            alerts,
            pendingRemovals,
            unresolved,
            unresolvedOrder: backendSnapshot
              ? requestOrder
              : context.unresolvedOrder,
            unknownSelectors,
            intents,
            ...(backendSnapshot
              ? {
                  registration: response.registration,
                  registrationUnknown: false,
                  attemptedSave:
                    context.attemptedSave || response.registration.registered,
                }
              : {}),
          },
        },
      }),
    );
  }

  private async list(ticket: Ticket) {
    const order = this.deps.read().order;
    const response = await this.call(ticket, () => this.deps.api().list());
    this.reconcile(ticket, response, order);
  }

  private async currencies(ticket: Ticket) {
    for (const [id, previous] of Object.entries(this.context(ticket).alerts)) {
      if (!this.current(ticket) || this.context(ticket).disabled) {
        return;
      }
      const context = this.context(ticket);
      const mirrored = context.alerts[id];
      if (
        !mirrored ||
        selectorKey(mirrored.alert) !== selectorKey(previous.alert)
      ) {
        continue;
      }
      const key = selectorKey(mirrored.alert);
      const intent = context.intents[id];
      const code = alertCurrency(this.deps.environment().currency);
      if (
        context.pendingRemovals[key] ||
        context.unknownSelectors[key] ||
        this.pendingUserOrders.has(intent?.order) ||
        (intent && intent.kind !== 'save') ||
        mirrored.alert.code === code
      ) {
        continue;
      }
      const order = this.deps.read().order;
      try {
        const saved = await this.call(
          ticket,
          () =>
            this.deps
              .api()
              .save(mirrored.alert, mirrored.alert.thresholdPct, code),
          mirrored.alert,
        );
        const latest = this.context(ticket);
        if (
          !this.current(ticket) ||
          latest.intents[id]?.order > order ||
          !latest.alerts[id] ||
          selectorKey(latest.alerts[id].alert) !== key ||
          latest.pendingRemovals[key]
        ) {
          continue;
        }
        this.patch(ticket, current => ({
          alerts: {...current.alerts, [id]: {alert: saved}},
        }));
      } catch {
        /* Background failures retry at sync. */
      }
    }
  }

  add(coin: WatchlistCoin) {
    const state = this.deps.read();
    const catalog = this.deps.catalog();
    if (
      findWatchlistRow(catalog, state.items, coin.selector) ||
      state.items.some(item => item.id === coin.id)
    ) {
      return false;
    }
    if (state.items.length >= WATCHLIST_MAX_ASSETS) {
      throw new PriceAlertsError('WATCHLIST_FULL');
    }
    this.deps.write({
      ...state,
      items: [...state.items, this.savedCoin(coin, catalog)],
    });
    return true;
  }

  reorder(id: string, to: number) {
    const state = this.deps.read();
    const from = state.items.findIndex(item => item.id === id);
    const target = Math.max(0, Math.min(to, state.items.length - 1));
    if (from < 0 || target === from) {
      return undefined;
    }
    const items = [...state.items];
    const [item] = items.splice(from, 1);
    items.splice(target, 0, item);
    this.deps.write({...state, items});
    return {
      coin: item.symbol.toLowerCase(),
      from_position: from + 1,
      to_position: target + 1,
      moved_into_top_5: from >= 5 && target < 5,
    };
  }

  remove(input: WatchlistCoin) {
    const coin = this.selectedCoin(input);
    const ticket = this.activate();
    const state = this.deps.read();
    const context = ticket ? this.context(ticket) : undefined;
    const alert = context?.alerts[coin.id]?.alert;
    const order = state.order + 1;
    const items = state.items.filter(item => item.id !== coin.id);
    const contexts = {...state.contexts};
    if (ticket && context) {
      const alerts = {...context.alerts};
      delete alerts[coin.id];
      const selector =
        alert ||
        state.items.find(item => item.id === coin.id)?.selector ||
        coin.selector;
      contexts[ticket.key] = {
        ...context,
        alerts,
        intents: {...context.intents, [coin.id]: {order, kind: 'remove'}},
        pendingRemovals: {
          ...context.pendingRemovals,
          ...(context.attemptedSave || context.registration?.registered
            ? {
                [selectorKey(selector)]: {
                  itemId: coin.id,
                  selector,
                  order,
                },
              }
            : {}),
        },
      };
    }
    this.deps.write({...state, items, order, contexts});
    if (ticket) {
      void this.enqueue(ticket, () => this.removals(ticket)).catch(() => {});
    }
    return alert;
  }

  save(input: WatchlistCoin, threshold: PriceAlertThreshold) {
    const coin = this.selectedCoin(input);
    const ticket = this.activate();
    if (!ticket) {
      return Promise.reject(new PriceAlertsError('NOT_READY'));
    }
    const state = this.deps.read();
    const sheet = state.alertSheet;
    const needsReview = (current: WatchlistState, target: WatchlistCoin) => {
      if (!sheet?.open) return false;
      if (
        sheet.saved ||
        sheet.coin.id !== input.id ||
        !current.alertSheet?.open ||
        current.alertSheet.nonce !== sheet.nonce
      )
        return true;
      const reviewed = this.reviewExistingAlert(current, target);
      if (reviewed === current) return false;
      this.deps.write(reviewed);
      return true;
    };
    if (needsReview(state, coin)) return Promise.resolve(undefined);
    if (
      !state.items.some(item => item.id === coin.id) &&
      state.items.length >= WATCHLIST_MAX_ASSETS
    ) {
      return Promise.reject(new PriceAlertsError('WATCHLIST_FULL'));
    }
    const selector = normalizeSelector(
      this.context(ticket).alerts[coin.id]?.alert ||
        state.items.find(item => item.id === coin.id)?.selector ||
        coin.selector,
    );
    const order = this.intent(ticket, coin.id, 'save');
    this.pendingUserOrders.set(order, coin);
    this.patch(ticket, () => ({attemptedSave: true}));
    return this.enqueueAfterPermission(ticket, async () => {
      if (!this.wanted(ticket, coin.id, order)) {
        return;
      }
      await this.registration(ticket);
      // A recovery list can settle the save's original intent. Preserve a
      // genuinely newer user action, but continue this still-wanted save.
      if (this.current(ticket) && !this.context(ticket).intents[coin.id]) {
        this.patch(ticket, current => ({
          intents: {
            ...current.intents,
            [coin.id]: {order, kind: 'save'},
          },
        }));
      }
      if (!this.wanted(ticket, coin.id, order)) {
        return;
      }
      await this.removals(ticket);
      if (!this.wanted(ticket, coin.id, order)) {
        return;
      }
      const beforeSave = this.deps.read();
      // Permission and registration can finish after a new catalog or alert list arrives.
      if (sheet?.open && needsReview(beforeSave, this.selectedCoin(input)))
        return;
      if (
        !beforeSave.items.some(item => item.id === coin.id) &&
        beforeSave.items.length >= WATCHLIST_MAX_ASSETS
      ) {
        throw new PriceAlertsError('WATCHLIST_FULL');
      }
      const saved = await this.call(
        ticket,
        () =>
          this.deps
            .api()
            .save(
              selector,
              threshold,
              alertCurrency(this.deps.environment().currency),
            ),
        selector,
      );
      if (!this.wanted(ticket, coin.id, order)) {
        return;
      }
      const latest = this.deps.read();
      const catalog = this.deps.catalog();
      const display = catalog.fromSelector(selector);
      const confirmedRow = (item: WatchlistCoin) => ({
        ...this.savedCoin(item, catalog),
        selector,
        name: display?.name || item.name,
        symbol: display?.symbol || item.symbol,
        image: display?.image || item.image,
      });
      const items = latest.items.some(item => item.id === coin.id)
        ? latest.items.map(item =>
            item.id === coin.id ? confirmedRow(item) : item,
          )
        : [...latest.items, confirmedRow(coin)];
      this.patch(
        ticket,
        current => {
          const pendingRemovals = {...current.pendingRemovals};
          const key = selectorKey(selector);
          if (pendingRemovals[key]?.order < order) {
            delete pendingRemovals[key];
          }
          const unknownSelectors = {...current.unknownSelectors};
          delete unknownSelectors[key];
          return {
            alerts: {...current.alerts, [coin.id]: {alert: saved}},
            pendingRemovals,
            unknownSelectors,
          };
        },
        {
          items,
          // A refresh during the success animation must not reopen this first save as an edit.
          ...(sheet?.open &&
            latest.alertSheet === sheet && {
              alertSheet: {...sheet, saved: true},
            }),
        },
      );
      return saved;
    }).finally(() => {
      this.finishOrder(ticket, order);
    });
  }

  turnOff(input: WatchlistCoin) {
    const coin = this.selectedCoin(input);
    const ticket = this.activate();
    if (!ticket) {
      return Promise.reject(new PriceAlertsError('NOT_READY'));
    }
    const alert = this.context(ticket).alerts[coin.id]?.alert;
    const order = this.intent(ticket, coin.id, 'off');
    this.pendingUserOrders.set(order, coin);
    return this.enqueue(ticket, async () => {
      if (!this.wanted(ticket, coin.id, order)) {
        return;
      }
      if (!alert) {
        return;
      }
      await this.call(ticket, () => this.deps.api().remove(alert), alert);
      if (!this.wanted(ticket, coin.id, order)) {
        return;
      }
      this.patch(ticket, context => {
        const alerts = {...context.alerts};
        const unknownSelectors = {...context.unknownSelectors};
        delete alerts[coin.id];
        delete unknownSelectors[selectorKey(alert)];
        return {alerts, unknownSelectors};
      });
      return alert;
    }).finally(() => {
      this.finishOrder(ticket, order);
    });
  }

  sync(): Promise<void> {
    const ticket = this.activate();
    if (!ticket || this.context(ticket).disabled) {
      return Promise.resolve();
    }
    if (this.syncing.has(ticket.key)) {
      return this.syncing.get(ticket.key)!;
    }
    const first = !this.probes.has(ticket.key);
    const context = this.context(ticket);
    const now = this.deps.now?.() ?? Date.now();
    if (
      !first &&
      ((!context.attemptedSave && !context.registration?.registered) ||
        now - (context.lastSync ?? -Infinity) < 60000)
    ) {
      return Promise.resolve();
    }
    this.probes.add(ticket.key);
    const work = this.enqueue(ticket, async () => {
      this.patch(ticket, () => ({lastSync: this.deps.now?.() ?? Date.now()}));
      await this.removals(ticket);
      if (!this.current(ticket) || this.context(ticket).disabled) {
        return;
      }
      await this.list(ticket);
      if (!this.current(ticket)) {
        return;
      }
      await this.registration(ticket);
      if (!this.current(ticket)) {
        return;
      }
      await this.currencies(ticket);
    })
      .catch(() => {})
      .then(() => {
        this.syncing.delete(ticket.key);
      });
    this.syncing.set(ticket.key, work);
    return work;
  }

  preferencesChanged() {
    const ticket = this.activate();
    if (!ticket || this.deps.environment().pushEnabled === undefined) {
      return Promise.resolve();
    }
    return this.enqueue(ticket, async () => {
      await this.registration(ticket);
      if (this.current(ticket)) {
        await this.currencies(ticket);
      }
    }).catch(() => {});
  }

  async setEnabled(enabled: boolean) {
    const ticket = this.activate();
    if (!ticket || !this.context(ticket).registration?.registered) {
      this.deps.write({...this.deps.read(), priceAlertsEnabled: enabled});
      return;
    }
    this.desiredEnabled.set(ticket.key, enabled);
    try {
      await this.enqueueAfterPermission(ticket, () =>
        this.registration(ticket),
      );
      if (
        this.current(ticket) &&
        this.context(ticket).registration?.registered
      ) {
        const acknowledged = this.context(ticket).registration;
        if (
          acknowledged?.registered &&
          acknowledged.priceAlertsEnabled === enabled
        ) {
          this.deps.write({...this.deps.read(), priceAlertsEnabled: enabled});
        } else {
          throw new PriceAlertsError('PRICE_ALERTS_REQUEST_FAILED');
        }
      }
    } finally {
      if (this.desiredEnabled.get(ticket.key) === enabled) {
        this.desiredEnabled.delete(ticket.key);
      }
    }
  }

  catalogChanged() {
    const state = this.deps.read();
    const catalog = this.deps.catalog();
    const confirmed = catalog.isMetadataConfirmed(state.items);
    const items = state.items.map(item => {
      // Rows added during the refresh must retain the confirmed version even
      // if the disk snapshot failed to update or the token list is still loading.
      const row = confirmed ? this.savedCoin(item, catalog) : item;
      const display = catalog.fromSelector(item.selector);
      return display
        ? {
            ...row,
            name: display.name,
            symbol: display.symbol,
            image: display.image,
          }
        : row;
    });
    this.deps.write(this.groupItems({...state, items}));
    const ticket = this.activate();
    if (!ticket) {
      return;
    }
    const context = this.context(ticket);
    if (!context.unresolved.length) {
      return;
    }
    this.reconcile(
      ticket,
      {
        registration: context.registration || {registered: false},
        alerts: context.unresolved,
      },
      context.unresolvedOrder ?? this.deps.read().order,
      false,
    );
  }
}
