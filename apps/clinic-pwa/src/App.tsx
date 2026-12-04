import { useEffect } from 'react';
import {
  BS_DATASET_METADATA,
  adToBs,
  getClinicBusinessDateAd,
  getNepalFiscalYearBs,
} from '@dpms/bs-calendar';
import { FEATURE_FLAGS, FeatureFlagKey } from '@dpms/shared';
import { useClinicSessionStore } from './store/sessionStore';

const NAV_MODULES: ReadonlyArray<{ label: string; flag: FeatureFlagKey; release: string }> = [
  { label: 'Reception & 5-Way Lookup', flag: 'FEAT_CORE_PMS_5WAY_LOOKUP', release: 'R1' },
  { label: '2-Way Visit Confirmation', flag: 'FEAT_2WAY_VISIT_CONFIRM', release: 'R1' },
  { label: 'Wall QR Staging Queue', flag: 'FEAT_WALL_QR_SELF_CHECKIN', release: 'R2' },
  { label: 'Patient Portal Admin', flag: 'FEAT_CLIENT_PATIENT_PORTAL', release: 'R2' },
  { label: 'RVG Sensor Bridge', flag: 'FEAT_RVG_FOLDER_BRIDGE', release: 'R2' },
  { label: 'External Lab Portal', flag: 'FEAT_EXTERNAL_LAB_PORTAL', release: 'R3' },
  { label: 'FIFO Inventory & PO/GRN', flag: 'FEAT_FIFO_INVENTORY_PO_GRN', release: 'R3' },
  { label: 'Specialist Commissions', flag: 'FEAT_SPECIALIST_COMMISSIONS', release: 'R3' },
  { label: 'Dynamic QR Gateways', flag: 'FEAT_DYNAMIC_QR_WEBHOOKS', release: 'R2' },
  { label: 'Multi-Branch Roll-Up', flag: 'FEAT_MULTI_BRANCH_ROLLUP', release: 'R3' },
];

export function App() {
  const { isOnline, setOnline, entitlements, canUseFeature, hasValidOfflineLease } =
    useClinicSessionStore();

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [setOnline]);

  const todayAd = getClinicBusinessDateAd(new Date());
  let todayBs = 'Out of provisional dataset range';
  let fiscalYearBs = 'N/A';
  try {
    todayBs = adToBs(todayAd);
    fiscalYearBs = getNepalFiscalYearBs(todayBs);
  } catch {
    // Explicit unsupported-date handling per FR-PLAT-04
  }

  return (
    <div className="dpms-shell">
      <aside className="dpms-sidebar">
        <div className="dpms-brand">
          <strong>DPMS Clinic</strong>
          <span className="dpms-badge">V4.1 · R0 Shell</span>
        </div>
        <nav aria-label="Feature-gated clinic modules">
          <p className="dpms-nav-title">Enabled Modules</p>
          <ul>
            {NAV_MODULES.filter((m) => canUseFeature(m.flag, 'NEW_WORK')).map((m) => (
              <li key={m.flag}>
                <span>{m.label}</span>
                <small>{m.release}</small>
              </li>
            ))}
          </ul>
        </nav>
      </aside>

      <main className="dpms-main">
        <header className="dpms-header">
          <div>
            <h1>R0 Platform Foundation Workspace</h1>
            <p className="dpms-subtitle">
              Clinic Business Date (Asia/Kathmandu): <strong>{todayBs} BS</strong> ({todayAd} AD) ·
              Nepal FY <strong>{fiscalYearBs}</strong>
            </p>
          </div>
          <div className="dpms-status-pills">
            <span className={isOnline ? 'pill pill-ok' : 'pill pill-warn'}>
              {isOnline ? 'Online' : 'Offline Mode'}
            </span>
            <span className={hasValidOfflineLease() ? 'pill pill-ok' : 'pill pill-muted'}>
              {hasValidOfflineLease() ? 'Offline Lease Active' : 'No Offline Lease'}
            </span>
          </div>
        </header>

        <section className="dpms-grid">
          <article className="dpms-card">
            <h2>Tenant Entitlements (FR-PLAT-01 / FR-PLAT-03)</h2>
            <dl>
              <dt>License Status</dt>
              <dd>{entitlements?.licenseStatus ?? 'MISSING'}</dd>
              <dt>Active Staff Seat Cap</dt>
              <dd>{entitlements?.maxActiveUsers ?? 0} seats</dd>
              <dt>Role Seat Caps</dt>
              <dd>
                <code>{JSON.stringify(entitlements?.roleSeatLimits ?? 'FLEXIBLE_POOL')}</code>
              </dd>
              <dt>Dental Chairs / Branches</dt>
              <dd>
                {entitlements?.maxDentalChairs ?? 0} chairs · {entitlements?.maxBranches ?? 0}{' '}
                branch(es)
              </dd>
            </dl>
          </article>

          <article className="dpms-card">
            <h2>BS/AD Calendar Dataset (FR-PLAT-04 / D11)</h2>
            <dl>
              <dt>Dataset Version</dt>
              <dd>{BS_DATASET_METADATA.datasetVersion}</dd>
              <dt>Supported BS Range</dt>
              <dd>
                {BS_DATASET_METADATA.minBsDate} to {BS_DATASET_METADATA.maxBsDate}
              </dd>
              <dt>Provenance</dt>
              <dd>{BS_DATASET_METADATA.provenance}</dd>
              <dt>Checksum</dt>
              <dd>
                <code>{BS_DATASET_METADATA.checksum}</code>
              </dd>
            </dl>
          </article>

          <article className="dpms-card dpms-card-wide">
            <h2>Per-Tenant Feature-Flag Matrix ({FEATURE_FLAGS.length} Flags)</h2>
            <div className="flag-list">
              {FEATURE_FLAGS.map((flag) => {
                const enabled = canUseFeature(flag, 'NEW_WORK');
                return (
                  <div key={flag} className={enabled ? 'flag-item flag-on' : 'flag-item flag-off'}>
                    <code>{flag}</code>
                    <span>{enabled ? 'ENABLED' : 'DISABLED'}</span>
                  </div>
                );
              })}
            </div>
          </article>
        </section>
      </main>
    </div>
  );
}
