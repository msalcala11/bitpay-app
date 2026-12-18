import {PriceAlertsError, type PriceAlertsApi} from '../../api/price-alerts';
import type {
  PriceAlert,
  PriceAlertPreferences,
  PriceAlertRegistration,
} from '../../api/price-alerts/price-alerts.types';
import {alertCurrency} from './coins';

type Preferences = {
  externalUserId?: string;
  pushEnabled?: boolean;
  priceAlertsEnabled: boolean;
};

// A missing device ID clears an old installation's destination. Read the
// account and permission again after waiting for the native SDK.
export async function updateRegistration(
  api: Pick<PriceAlertsApi, 'register'>,
  previous: PriceAlertRegistration | undefined,
  deviceId: () => Promise<string | null>,
  current: () => Preferences | undefined,
  explicitEnabled?: boolean,
) {
  const brazeDeviceId = await deviceId();
  const values = current();
  if (!values || values.pushEnabled === undefined) return;
  if (!values.externalUserId) throw new PriceAlertsError('MISSING_BRAZE_ID');
  const desired: Partial<PriceAlertPreferences> = {
    externalUserId: values.externalUserId,
    brazeDeviceId,
    pushEnabled: values.pushEnabled,
  };
  // Existing opt-ins belong to BWS. Only the user's toggle can change them.
  if (!previous?.registered || explicitEnabled !== undefined)
    desired.priceAlertsEnabled = explicitEnabled ?? values.priceAlertsEnabled;
  const changes: Partial<PriceAlertPreferences> = {};
  for (const key of Object.keys(desired) as (keyof PriceAlertPreferences)[]) {
    if (!previous?.registered || previous[key] !== desired[key])
      Object.assign(changes, {[key]: desired[key]});
  }
  if (!Object.keys(changes).length) return previous;
  return api.register(changes);
}

export type RegistrationChange = {
  // Only a still-current Save may create a registration for the first time.
  canCreate?: () => boolean;
  enabled?: boolean;
};

// Coalesce updates while a single registration PUT is in flight. Only keep
// the most recent requested settings, never a list of mutations to replay.
export class RegistrationWriter {
  confirmed?: PriceAlertRegistration;
  private pending?: RegistrationChange;
  private running?: Promise<void>;

  update(
    change: RegistrationChange,
    send: (next: RegistrationChange) => Promise<void>,
  ) {
    this.pending = {...this.pending, ...change};
    this.running ??= Promise.resolve().then(async () => {
      try {
        while (this.pending) {
          const next = this.pending;
          this.pending = undefined;
          try {
            await send(next);
          } catch (error) {
            if (!this.pending) throw error;
          }
        }
      } finally {
        this.running = undefined;
      }
    });
    return this.running;
  }
}

// Currency follows the device preference. Keep both the exact selector and
// the server-confirmed threshold when updating that preference.
export function updateAlertCurrency(
  api: Pick<PriceAlertsApi, 'save'>,
  alert: PriceAlert,
  currency: string,
) {
  return api.save(alert, alert.thresholdPct, alertCurrency(currency));
}
