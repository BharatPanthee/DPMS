import { FormEvent, useEffect, useId, useState } from 'react';
import { ApiClientError, clinicApi } from '../api/client';

export interface PublicQrCheckinPageProps {
  initialPublicCode: string;
  onNavigate: (path: string) => void;
}

export function PublicQrCheckinPage({ initialPublicCode, onNavigate }: PublicQrCheckinPageProps) {
  const codeId = useId();
  const nameId = useId();
  const genderId = useId();
  const ageId = useId();
  const phoneId = useId();
  const toleId = useId();
  const painId = useId();
  const complaintId = useId();

  const [publicCode, setPublicCode] = useState(initialPublicCode);
  const [standeeInfo, setStandeeInfo] = useState<{
    clinicName: string;
    branchName: string;
    standeeTitle: string;
  } | null>(null);
  const [locale, setLocale] = useState<'en' | 'ne'>('en');

  const [fullName, setFullName] = useState('');
  const [gender, setGender] = useState<'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED'>('UNDISCLOSED');
  const [ageYears, setAgeYears] = useState('');
  const [phone, setPhone] = useState('');
  const [tole, setTole] = useState('');
  const [painScore, setPainScore] = useState('');
  const [chiefComplaint, setChiefComplaint] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ stagingId: string; confirmationMessage: string } | null>(null);

  useEffect(() => {
    setPublicCode(initialPublicCode);
  }, [initialPublicCode]);

  useEffect(() => {
    const trimmed = publicCode.trim();
    if (!trimmed || trimmed.length < 8) {
      setStandeeInfo(null);
      return;
    }
    let cancelled = false;
    clinicApi
      .fetchPublicQrStandee(trimmed)
      .then((info) => {
        if (!cancelled) {
          setStandeeInfo(info);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setStandeeInfo(null);
          setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Standee code not found.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [publicCode]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!publicCode.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await clinicApi.submitPublicQrCheckin(publicCode.trim(), {
        locale,
        fullName: fullName.trim(),
        gender,
        estimatedAgeValue: Number(ageYears),
        estimatedAgeUnit: 'YEARS',
        phone: phone.trim() || undefined,
        tole: tole.trim() || undefined,
        chiefComplaint: chiefComplaint.trim() || undefined,
        painScore: painScore === '' ? null : Number(painScore),
      });
      setSubmitted({ stagingId: res.stagingId, confirmationMessage: res.confirmationMessage });
      setFullName('');
      setAgeYears('');
      setPhone('');
      setTole('');
      setPainScore('');
      setChiefComplaint('');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Could not submit check-in.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dpms-public-shell">
      <header className="dpms-public-topbar">
        <div className="dpms-brand-identity">
          <strong>{standeeInfo ? standeeInfo.clinicName : 'DPMS Lobby Self Check-In'}</strong>
          <span className="pill pill-ok">No App or Login Required</span>
        </div>
        <div className="dpms-btn-row">
          <button
            type="button"
            className={locale === 'en' ? 'dpms-btn-primary' : 'dpms-btn-secondary'}
            onClick={() => setLocale('en')}
          >
            English
          </button>
          <button
            type="button"
            className={locale === 'ne' ? 'dpms-btn-primary' : 'dpms-btn-secondary'}
            onClick={() => setLocale('ne')}
          >
            नेपाली
          </button>
          <button type="button" className="dpms-btn-secondary" onClick={() => onNavigate('/reception')}>
            Staff Desk →
          </button>
        </div>
      </header>

      <main className="dpms-public-container">
        <article className="dpms-card">
          <div className="dpms-card-head">
            <div>
              <h1 className="dpms-page-h1">
                {standeeInfo
                  ? `${standeeInfo.branchName} — ${standeeInfo.standeeTitle}`
                  : locale === 'ne'
                    ? 'वाक-इन सेल्फ चेक-इन'
                    : 'Walk-In Lobby Self Check-In'}
              </h1>
              <p className="dpms-help">
                {locale === 'ne'
                  ? 'आफ्नो विवरण भर्नुहोस्। रिसेप्सनले रुजु गरेपछि तपाईंको टोकन नम्बर जारी हुनेछ।'
                  : 'Complete this quick form on your phone. Reception will review your entry and issue your waiting token.'}
              </p>
            </div>
          </div>

          {!initialPublicCode && (
            <div className="dpms-field" style={{ marginBottom: 14 }}>
              <label htmlFor={codeId}>Wall QR Standee Code</label>
              <input
                id={codeId}
                type="text"
                placeholder="qr_..."
                value={publicCode}
                onChange={(e) => {
                  setPublicCode(e.target.value);
                  setSubmitted(null);
                }}
              />
            </div>
          )}

          {error && (
            <p className="dpms-alert dpms-alert-error" role="alert">
              {error}
            </p>
          )}

          {submitted ? (
            <div className="dpms-alert dpms-alert-ok" role="status">
              <strong>{locale === 'ne' ? 'विवरण प्राप्त भयो!' : 'Check-In Submitted to Reception!'}</strong>
              <p style={{ margin: '6px 0' }}>{submitted.confirmationMessage}</p>
              <small>
                Reference: <code>{submitted.stagingId.slice(0, 8)}</code>
              </small>
              <div style={{ marginTop: 12 }}>
                <button type="button" className="dpms-btn-secondary" onClick={() => setSubmitted(null)}>
                  {locale === 'ne' ? 'अर्को बिरामी दर्ता गर्नुहोस्' : 'Submit Another Family Member'}
                </button>
              </div>
            </div>
          ) : (
            <form className="dpms-form" onSubmit={handleSubmit}>
              <div className="dpms-field">
                <label htmlFor={nameId}>{locale === 'ne' ? 'पूरा नाम *' : 'Full Name *'}</label>
                <input
                  id={nameId}
                  type="text"
                  required
                  placeholder={locale === 'ne' ? 'उदाहरण: सीता गुरुङ' : 'e.g., Sita Gurung'}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                />
              </div>

              <div className="dpms-field-row">
                <div className="dpms-field">
                  <label htmlFor={genderId}>{locale === 'ne' ? 'लिङ्ग' : 'Gender'}</label>
                  <select
                    id={genderId}
                    value={gender}
                    onChange={(e) => setGender(e.target.value as 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED')}
                  >
                    <option value="FEMALE">{locale === 'ne' ? 'महिला' : 'Female'}</option>
                    <option value="MALE">{locale === 'ne' ? 'पुरुष' : 'Male'}</option>
                    <option value="OTHER">{locale === 'ne' ? 'अन्य' : 'Other'}</option>
                    <option value="UNDISCLOSED">{locale === 'ne' ? 'खुलाउन नचाहेको' : 'Prefer not to say'}</option>
                  </select>
                </div>

                <div className="dpms-field">
                  <label htmlFor={ageId}>{locale === 'ne' ? 'अनुमानित उमेर (वर्ष) *' : 'Age (Years) *'}</label>
                  <input
                    id={ageId}
                    type="number"
                    min={0}
                    max={125}
                    required
                    placeholder="34"
                    value={ageYears}
                    onChange={(e) => setAgeYears(e.target.value)}
                  />
                </div>
              </div>

              <div className="dpms-field-row">
                <div className="dpms-field">
                  <label htmlFor={phoneId}>{locale === 'ne' ? 'मोबाइल नम्बर' : 'Mobile Number'}</label>
                  <input
                    id={phoneId}
                    type="tel"
                    placeholder="98XXXXXXXX"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>

                <div className="dpms-field">
                  <label htmlFor={toleId}>{locale === 'ne' ? 'टोल / स्थान' : 'Tole / Locality'}</label>
                  <input
                    id={toleId}
                    type="text"
                    placeholder={locale === 'ne' ? 'बानेश्वर' : 'Baneshwor'}
                    value={tole}
                    onChange={(e) => setTole(e.target.value)}
                  />
                </div>
              </div>

              <div className="dpms-field-row">
                <div className="dpms-field">
                  <label htmlFor={painId}>
                    {locale === 'ne' ? 'दुखाइको स्तर (०–१०, ऐच्छिक)' : 'Pain Level (0–10, Optional)'}
                  </label>
                  <input
                    id={painId}
                    type="number"
                    min={0}
                    max={10}
                    placeholder="0–10"
                    value={painScore}
                    onChange={(e) => setPainScore(e.target.value)}
                  />
                </div>

                <div className="dpms-field">
                  <label htmlFor={complaintId}>
                    {locale === 'ne' ? 'मुख्य समस्या' : 'Reason for Visit / Chief Complaint'}
                  </label>
                  <input
                    id={complaintId}
                    type="text"
                    placeholder={locale === 'ne' ? 'दाँत दुखेको / नियमित जाँच' : 'Toothache, scaling, consultation…'}
                    value={chiefComplaint}
                    onChange={(e) => setChiefComplaint(e.target.value)}
                  />
                </div>
              </div>

              <button type="submit" className="dpms-btn-primary" disabled={busy || !publicCode.trim()}>
                {busy
                  ? locale === 'ne'
                    ? 'पठाउँदै…'
                    : 'Submitting…'
                  : locale === 'ne'
                    ? 'रिसेप्सनमा पठाउनुहोस्'
                    : 'Submit Self Check-In'}
              </button>
            </form>
          )}
        </article>
      </main>
    </div>
  );
}
