import {
  PriceAlertsError,
  priceAlertsError,
  type PriceAlertsApi,
} from '../../api/price-alerts';
import type {
  PriceAlert,
  PriceAlertPreferences,
  PriceAlertRegistration,
} from '../../api/price-alerts/price-alerts.types';
import {alertCurrency} from './coins';

type Fields = Partial<PriceAlertPreferences>;
type RegistrationApi = Pick<PriceAlertsApi, 'register' | 'list'>;

function changesFor(desired: Fields, previous?: PriceAlertRegistration) {
  const changes: Fields = {};
  for (const key of Object.keys(desired) as (keyof PriceAlertPreferences)[]) {
    if (!previous?.registered || previous[key] !== desired[key])
      Object.assign(changes, {[key]: desired[key]});
  }
  return changes;
}

// One writer per signing identity and endpoint. Cached data can establish that
// a registration exists, but only a verified snapshot can suppress a write.
export class RegistrationWriter {
  private tail = Promise.resolve();
  private verified = false;
  private version = 0;
  private snapshot?: PriceAlertRegistration;
  constructor(cached?: PriceAlertRegistration) {
    this.snapshot = cached;
  }

  get revision() {
    return this.version;
  }
  get registered() {
    return !!this.snapshot?.registered;
  }
  get confirmed() {
    return this.verified ? this.snapshot : undefined;
  }

  observe(revision: number, registration: PriceAlertRegistration) {
    if (revision === this.version) {
      this.snapshot = registration;
      this.verified = true;
      this.version++;
    }
    return this.snapshot ?? registration;
  }

  // Serialize PUTs, but settle each caller against its own acknowledgement.
  // Neither the device lookup nor a recovery GET holds the writer.
  async write(
    api: RegistrationApi,
    prepare: () => Fields | undefined,
    publish: (registration: PriceAlertRegistration) => void,
  ) {
    const operation = this.tail.then(async () => {
      const desired = prepare();
      if (!desired) return;
      const changes = changesFor(desired, this.confirmed);
      if (!Object.keys(changes).length)
        return {desired, registration: this.confirmed};
      let response: PriceAlertRegistration;
      try {
        response = await api.register(changes);
      } catch (cause) {
        if (!priceAlertsError(cause).outcomeUnknown) throw cause;
        this.verified = false;
        return {desired, recover: ++this.version};
      }
      const registration = this.observe(this.version, response);
      publish(registration);
      return {desired, registration};
    });
    this.tail = operation.then(
      () => {},
      () => {},
    );
    const result = await operation;
    if (!result) return;
    let registration = result.registration;
    if (result.recover !== undefined) {
      // The rule has not been submitted. Keep registration uncertainty separate
      // from an ambiguous PUT/DELETE of the rule itself.
      try {
        const read = await api.list();
        if (this.version === result.recover) {
          publish(this.observe(result.recover, read.registration));
        }
        registration = this.confirmed;
      } catch (cause) {
        const {code, status} = priceAlertsError(cause);
        throw new PriceAlertsError(code, status);
      }
    }
    if (
      !registration?.registered ||
      Object.keys(changesFor(result.desired, registration)).length
    )
      throw new PriceAlertsError('PRICE_ALERTS_REQUEST_FAILED');
    return registration;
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
