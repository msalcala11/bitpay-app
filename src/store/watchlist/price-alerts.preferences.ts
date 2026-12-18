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
) {
  const brazeDeviceId = await deviceId();
  const values = current();
  if (!values || values.pushEnabled === undefined) return;
  if (!values.externalUserId) throw new PriceAlertsError('MISSING_BRAZE_ID');
  const desired: PriceAlertPreferences = {
    externalUserId: values.externalUserId,
    brazeDeviceId,
    pushEnabled: values.pushEnabled,
    priceAlertsEnabled: values.priceAlertsEnabled,
  };
  const changes: Partial<PriceAlertPreferences> = {};
  for (const key of Object.keys(desired) as (keyof PriceAlertPreferences)[]) {
    if (!previous?.registered || previous[key] !== desired[key])
      Object.assign(changes, {[key]: desired[key]});
  }
  if (!Object.keys(changes).length) return previous;
  return api.register(changes);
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
