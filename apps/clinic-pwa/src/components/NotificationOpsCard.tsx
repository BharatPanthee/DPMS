import { FormEvent, useCallback, useId, useState } from 'react';
import {
  ApiClientError,
  NotificationChannel,
  NotificationDeliveryDto,
  NotificationTemplateKey,
  clinicApi,
} from '../api/client';

export interface NotificationOpsCardProps {
  tenantId: string | null;
  accessToken: string | null;
  isOnline: boolean;
  emailEngineEnabled: boolean;
  canDispatch: boolean;
}

const TEMPLATE_OPTIONS: Array<{
  key: NotificationTemplateKey;
  label: string;
  defaultCategory: 'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS';
}> = [
  { key: 'APPOINTMENT_ACK', label: 'Appointment Booked (.ics)', defaultCategory: 'APPOINTMENT_REMINDERS' },
  { key: 'APPOINTMENT_CONFIRMED', label: 'Appointment Confirmed (.ics)', defaultCategory: 'APPOINTMENT_REMINDERS' },
  { key: 'APPOINTMENT_CANCELLED', label: 'Appointment Cancelled (.ics)', defaultCategory: 'APPOINTMENT_REMINDERS' },
  { key: 'REMINDER_T24H', label: '24-Hour Reminder', defaultCategory: 'APPOINTMENT_REMINDERS' },
  { key: 'RECEIPT_ISSUED', label: 'Payment Receipt Issued', defaultCategory: 'BILLING_RECEIPTS' },
  { key: 'RX_ISSUED', label: 'Prescription Ready (Portal Link)', defaultCategory: 'CLINICAL_DOCUMENTS' },
  { key: 'CONSENT_SIGNED', label: 'Signed Consent Ready', defaultCategory: 'CLINICAL_DOCUMENTS' },
  { key: 'RECALL_6M', label: '6-Month Hygiene Recall', defaultCategory: 'APPOINTMENT_REMINDERS' },
];

export function isSafeManualDeepLink(url: string | null | undefined): url is string {
  if (!url) return false;
  return url.startsWith('https://wa.me/') || url.startsWith('viber://chat?');
}

function statusPillClass(status: NotificationDeliveryDto['status']): string {
  if (status === 'DELIVERED' || status === 'PROVIDER_ACCEPTED') return 'pill pill-ok';
  if (status === 'FAILED' || status === 'BOUNCED' || status === 'SUPPRESSED' || status === 'UNKNOWN_OUTCOME') {
    return 'pill pill-warn';
  }
  return 'pill pill-muted';
}

export function NotificationOpsCard({
  tenantId,
  accessToken,
  isOnline,
  emailEngineEnabled,
  canDispatch,
}: NotificationOpsCardProps) {
  const patientInputId = useId();
  const templateSelectId = useId();
  const categorySelectId = useId();
  const localeSelectId = useId();
  const visitWhenInputId = useId();

  const [patientId, setPatientId] = useState('');
  const [templateKey, setTemplateKey] = useState<NotificationTemplateKey>('APPOINTMENT_ACK');
  const [category, setCategory] = useState<'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS'>(
    'APPOINTMENT_REMINDERS',
  );
  const [locale, setLocale] = useState<'en' | 'ne'>('en');
  const [visitDateBs, setVisitDateBs] = useState('2083-01-15');
  const [visitTimeLocal, setVisitTimeLocal] = useState('10:30 AM');
  const [channels, setChannels] = useState<Record<NotificationChannel, boolean>>({
    EMAIL: true,
    SMS: true,
    WHATSAPP_DEEPLINK: true,
    VIBER_DEEPLINK: false,
  });

  const [deliveries, setDeliveries] = useState<NotificationDeliveryDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDeliveries = useCallback(async () => {
    if (!accessToken || !tenantId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await clinicApi.listNotificationDeliveries(accessToken, {
        patientId: patientId.trim() || undefined,
        limit: 25,
      });
      setDeliveries(res.deliveries);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load notification deliveries.');
    } finally {
      setBusy(false);
    }
  }, [accessToken, tenantId, patientId]);

  const toggleChannel = (ch: NotificationChannel) => {
    setChannels((prev) => ({ ...prev, [ch]: !prev[ch] }));
  };

  const handleDispatch = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !tenantId) {
      setError('Sign in to dispatch clinic notifications.');
      return;
    }
    const requestedChannels = (Object.keys(channels) as NotificationChannel[]).filter((c) => channels[c]);
    if (requestedChannels.length === 0) {
      setError('Select at least one notification channel.');
      return;
    }

    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const now = new Date();
      const startUtc = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const endUtc = new Date(startUtc.getTime() + 30 * 60 * 1000);
      const includeIcs =
        templateKey === 'APPOINTMENT_ACK' ||
        templateKey === 'APPOINTMENT_CONFIRMED' ||
        templateKey === 'APPOINTMENT_CANCELLED';

      const res = await clinicApi.enqueueNotificationIntent(accessToken, {
        patientId: patientId.trim(),
        sourceEventType: 'RECEPTION_DESK_DISPATCH',
        category,
        templateKey,
        locale,
        requestedChannels,
        payloadJson: {
          visitDateBs: visitDateBs.trim() || undefined,
          visitTimeLocal: visitTimeLocal.trim() || undefined,
          startUtcIso: includeIcs ? startUtc.toISOString() : undefined,
          endUtcIso: includeIcs ? endUtc.toISOString() : undefined,
        },
        icsUid: includeIcs ? `appt-${crypto.randomUUID()}@dpms.clinic.np` : null,
        icsSequence: includeIcs ? 0 : null,
        dispatchImmediately: true,
        idempotencyKey: `notif-${crypto.randomUUID()}`,
      });

      const summary = (res.dispatchedResults ?? res.deliveries)
        .map((d) => `${d.channel}: ${d.status}`)
        .join(' · ');
      setFeedback(`Dispatched intent ${res.intentId.slice(0, 8)} (${summary}).`);
      const list = await clinicApi.listNotificationDeliveries(accessToken, { limit: 25 });
      setDeliveries(list.deliveries);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to dispatch notification.');
    } finally {
      setBusy(false);
    }
  };

  const handleRetryChannel = async (deliveryId: string) => {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      const res = await clinicApi.retryNotificationDelivery(accessToken, deliveryId, true);
      setFeedback(`Retried ${res.channel} delivery: ${res.status}.`);
      const list = await clinicApi.listNotificationDeliveries(accessToken, { limit: 25 });
      setDeliveries(list.deliveries);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Retry failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReconcile = async (deliveryId: string) => {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      const res = await clinicApi.reconcileNotificationDelivery(accessToken, deliveryId);
      setFeedback(`Reconciled ${res.channel}: ${res.status}.`);
      const list = await clinicApi.listNotificationDeliveries(accessToken, { limit: 25 });
      setDeliveries(list.deliveries);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Reconciliation failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="dpms-card dpms-card-wide">
      <div className="dpms-card-head">
        <h2>Parallel Multi-Channel Notification Desk (FR-COM-01 / US-P1-008 &amp; US-P1-009)</h2>
        <div className="dpms-btn-row">
          <span className={emailEngineEnabled ? 'pill pill-ok' : 'pill pill-muted'}>
            Email Engine: {emailEngineEnabled ? 'ENABLED' : 'ADD-ON OFF'}
          </span>
          <button
            type="button"
            className="dpms-btn-secondary"
            disabled={!accessToken || !isOnline || busy}
            onClick={() => void loadDeliveries()}
          >
            Refresh Deliveries
          </button>
        </div>
      </div>

      <p className="dpms-help">
        Dispatches independent Email (with RFC 5545 .ics + guardian fallback), Nepal SMS (Sparrow/Aakash with atomic
        Unicode segment metering), and 1-click WhatsApp/Viber deep-links recorded strictly as <code>MANUAL_SHARE</code>{' '}
        (0 SMS credits, zero clinical PHI in previews).
      </p>

      {feedback && (
        <p className="dpms-alert dpms-alert-ok" role="status" aria-live="polite">
          {feedback}
        </p>
      )}
      {error && (
        <p className="dpms-alert dpms-alert-error" role="alert">
          {error}
        </p>
      )}

      <form className="dpms-stack" onSubmit={handleDispatch}>
        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={patientInputId}>Patient UUID</label>
            <input
              id={patientInputId}
              type="text"
              required
              placeholder="Paste patient UUID from Reception card…"
              value={patientId}
              onChange={(e) => setPatientId(e.target.value)}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={templateSelectId}>Template</label>
            <select
              id={templateSelectId}
              value={templateKey}
              onChange={(e) => {
                const next = e.target.value as NotificationTemplateKey;
                setTemplateKey(next);
                const opt = TEMPLATE_OPTIONS.find((t) => t.key === next);
                if (opt) setCategory(opt.defaultCategory);
              }}
            >
              {TEMPLATE_OPTIONS.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          <div className="dpms-field">
            <label htmlFor={categorySelectId}>Consent Category</label>
            <select
              id={categorySelectId}
              value={category}
              onChange={(e) =>
                setCategory(e.target.value as 'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS')
              }
            >
              <option value="APPOINTMENT_REMINDERS">Appointment Reminders</option>
              <option value="BILLING_RECEIPTS">Billing &amp; Receipts</option>
              <option value="CLINICAL_DOCUMENTS">Clinical Documents (Verified Only)</option>
            </select>
          </div>
          <div className="dpms-field">
            <label htmlFor={localeSelectId}>Language</label>
            <select
              id={localeSelectId}
              value={locale}
              onChange={(e) => setLocale(e.target.value as 'en' | 'ne')}
            >
              <option value="en">English (en)</option>
              <option value="ne">नेपाली Devanagari (ne)</option>
            </select>
          </div>
        </div>

        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={visitWhenInputId}>Visit BS Date &amp; Time (Optional)</label>
            <div className="dpms-btn-row">
              <input
                id={visitWhenInputId}
                type="text"
                value={visitDateBs}
                onChange={(e) => setVisitDateBs(e.target.value)}
                placeholder="2083-01-15"
              />
              <input
                type="text"
                aria-label="Visit Local Time"
                value={visitTimeLocal}
                onChange={(e) => setVisitTimeLocal(e.target.value)}
                placeholder="10:30 AM"
              />
            </div>
          </div>

          <div className="dpms-field">
            <span>Channels (Parallel Independent Execution)</span>
            <div className="dpms-btn-row">
              <label>
                <input
                  type="checkbox"
                  checked={channels.EMAIL}
                  onChange={() => toggleChannel('EMAIL')}
                />{' '}
                Email (.ics)
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={channels.SMS}
                  onChange={() => toggleChannel('SMS')}
                />{' '}
                Nepal SMS
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={channels.WHATSAPP_DEEPLINK}
                  onChange={() => toggleChannel('WHATSAPP_DEEPLINK')}
                />{' '}
                WhatsApp (Manual Share)
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={channels.VIBER_DEEPLINK}
                  onChange={() => toggleChannel('VIBER_DEEPLINK')}
                />{' '}
                Viber (Manual Share)
              </label>
            </div>
          </div>

          <div className="dpms-field dpms-field-action">
            <button
              type="submit"
              className="dpms-btn-primary"
              disabled={!accessToken || !isOnline || !canDispatch || busy}
            >
              {busy ? 'Dispatching…' : 'Dispatch Parallel Notification'}
            </button>
          </div>
        </div>
      </form>

      {deliveries.length > 0 && (
        <div className="dpms-draft-list">
          {deliveries.map((d) => (
            <div key={d.deliveryId} className="dpms-draft-row">
              <div>
                <strong>{d.channel}</strong> · {d.templateKey} ({d.locale}) ·{' '}
                <span>{d.patientName || d.patientId.slice(0, 8)}</span>
                {d.destinationNormalized && (
                  <>
                    {' '}
                    → <code>{d.destinationNormalized}</code>
                  </>
                )}
                {d.channel === 'SMS' && <small> · {d.billableSegments} SMS seg</small>}
                {d.suppressionReason && (
                  <div>
                    <small>{d.suppressionReason}</small>
                  </div>
                )}
                {d.lastError && (
                  <div>
                    <small>{d.lastError}</small>
                  </div>
                )}
              </div>

              <div className="dpms-btn-row">
                <span className={statusPillClass(d.status)}>{d.status}</span>
                {d.status === 'MANUAL_SHARE' && isSafeManualDeepLink(d.deepLinkUrl) && (
                  <a
                    href={d.deepLinkUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="dpms-btn-secondary"
                  >
                    {d.channel === 'WHATSAPP_DEEPLINK'
                      ? 'Open WhatsApp (MANUAL_SHARE)'
                      : 'Open Viber (MANUAL_SHARE)'}
                  </a>
                )}
                {(d.status === 'FAILED' || d.status === 'QUEUED') && (
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    disabled={busy || !isOnline}
                    onClick={() => void handleRetryChannel(d.deliveryId)}
                  >
                    Retry {d.channel}
                  </button>
                )}
                {d.status === 'UNKNOWN_OUTCOME' && (
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    disabled={busy || !isOnline}
                    onClick={() => void handleReconcile(d.deliveryId)}
                  >
                    Reconcile
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}
