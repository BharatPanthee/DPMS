/**
 * DPMS V4.1 Localized Notification Templates (EN/NE), RFC 5545 Calendar (.ics) Generator &
 * Sanitized WhatsApp/Viber Deep-Link Composer
 * (US-P1-008 #35, US-P1-009 #36 / FR-COM-01..03 / INTEGRATIONS.md §§2–3).
 *
 * Privacy invariant (INTEGRATIONS.md §§2–3):
 *  - Clinical diagnoses, medications, and unnecessary PHI MUST NOT appear in SMS previews,
 *    .ics subjects/descriptions, or WhatsApp/Viber deep-link URLs.
 */

export type NotificationLocale = 'en' | 'ne';

export type NotificationTemplateKey =
  | 'WAITLIST_SLOT_OFFER'
  | 'APPOINTMENT_ACK'
  | 'APPOINTMENT_CONFIRMED'
  | 'APPOINTMENT_CANCELLED'
  | 'REMINDER_T24H'
  | 'CONSENT_SIGNED'
  | 'RX_ISSUED'
  | 'RECEIPT_ISSUED'
  | 'RECALL_6M'
  | 'OTP_VERIFICATION';

export interface RenderedNotification {
  localeUsed: NotificationLocale;
  subject: string;
  emailTextBody: string;
  smsTextBody: string;
  manualShareText: string;
}

export interface IcsEventInput {
  uid: string;
  sequence: number;
  method: 'REQUEST' | 'CANCEL';
  status: 'TENTATIVE' | 'CONFIRMED' | 'CANCELLED';
  startUtcIso: string;
  endUtcIso: string;
  clinicName: string;
  branchAddress?: string | null;
  summary?: string;
  dtStampUtcIso?: string;
}

function escapeIcsText(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function formatIcsUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid ICS timestamp: ${iso}`);
  }
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}Z`;
}

/**
 * Generates a standards-compliant RFC 5545 `.ics` file with stable UID, increasing SEQUENCE,
 * UTC DTSTART/DTEND, escaped text, and ZERO clinical diagnosis/medication details (INTEGRATIONS.md §3).
 */
export function buildIcsCalendarFile(input: IcsEventInput): {
  filename: string;
  contentType: string;
  content: string;
} {
  const dtStamp = formatIcsUtc(input.dtStampUtcIso || new Date().toISOString());
  const dtStart = formatIcsUtc(input.startUtcIso);
  const dtEnd = formatIcsUtc(input.endUtcIso);
  const summary = escapeIcsText(
    input.summary || `Dental Appointment — ${input.clinicName}`,
  );
  const location = escapeIcsText(input.branchAddress || input.clinicName);
  const description = escapeIcsText(
    input.status === 'CANCELLED'
      ? `Your dental appointment at ${input.clinicName} has been cancelled.`
      : `Dental clinic visit at ${input.clinicName}. Please arrive 10 minutes early.`,
  );

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//DPMS Nepal//Clinic Appointment Calendar//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${input.method}`,
    'BEGIN:VEVENT',
    `UID:${escapeIcsText(input.uid)}`,
    `SEQUENCE:${Math.max(0, Math.floor(input.sequence))}`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART:${dtStart}`,
    `DTEND:${dtEnd}`,
    `STATUS:${input.status}`,
    `SUMMARY:${summary}`,
    `LOCATION:${location}`,
    `DESCRIPTION:${description}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ];

  return {
    filename: `appointment-${input.uid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'visit'}.ics`,
    contentType: `text/calendar; charset=utf-8; method=${input.method}`,
    content: lines.join('\r\n'),
  };
}

function safeStr(val: unknown, fallback = ''): string {
  if (typeof val !== 'string') return fallback;
  return val.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Renders localized EN/NE notification copy with explicit fallback to 'en'.
 * Intentionally omits clinical diagnoses or drug names from SMS/deep-link previews (INTEGRATIONS.md §2).
 */
export function renderLocalizedNotification(params: {
  templateKey: NotificationTemplateKey;
  locale?: string | null;
  clinicName: string;
  patientName: string;
  variables?: Record<string, unknown>;
}): RenderedNotification {
  const localeUsed: NotificationLocale = params.locale === 'ne' ? 'ne' : 'en';
  const clinic = safeStr(params.clinicName, 'DPMS Clinic');
  const patient = safeStr(params.patientName, 'Patient');
  const vars = params.variables || {};
  const dateBs = safeStr(vars.visitDateBs, '');
  const timeLocal = safeStr(vars.visitTimeLocal, '');
  const confirmUrl = safeStr(vars.confirmationUrl, '');
  const portalUrl = safeStr(vars.portalDocumentUrl, '');
  const receiptNo = safeStr(vars.receiptNumber, '');
  const otpCode = safeStr(vars.otpCode, '');
  const visitWhen = [dateBs, timeLocal].filter(Boolean).join(' ') || 'your scheduled time';

  switch (params.templateKey) {
    case 'WAITLIST_SLOT_OFFER': {
      const msg = localeUsed === 'ne'
        ? `${clinic}: ${patient}, पहिलेको अपोइन्टमेन्ट समय (${visitWhen}) उपलब्ध छ। बुक गर्न: ${confirmUrl}`
        : `${clinic}: Hello ${patient}, an earlier appointment (${visitWhen}) is available. Claim this slot: ${confirmUrl}`;
      return { localeUsed, subject: `${clinic} — Earlier Appointment Available`, emailTextBody: msg, smsTextBody: msg, manualShareText: msg };
    }

    case 'APPOINTMENT_ACK':
      if (localeUsed === 'ne') {
        const msg = `${clinic}: नमस्ते ${patient}, तपाईंको अपोइन्टमेन्ट (${visitWhen}) दर्ता भएको छ।${confirmUrl ? ` पुष्टि: ${confirmUrl}` : ''}`;
        return {
          localeUsed,
          subject: `${clinic} — अपोइन्टमेन्ट दर्ता`,
          emailTextBody: `${msg}\n\nकैलेंडर फाइल (.ics) संलग्न गरिएको छ।`,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      {
        const msg = `${clinic}: Hello ${patient}, your appointment (${visitWhen}) is booked.${confirmUrl ? ` Confirm: ${confirmUrl}` : ''}`;
        return {
          localeUsed,
          subject: `${clinic} — Appointment Booked`,
          emailTextBody: `${msg}\n\nA calendar invite (.ics) is attached.`,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }

    case 'APPOINTMENT_CONFIRMED':
      if (localeUsed === 'ne') {
        const msg = `${clinic}: ${patient}, तपाईंको अपोइन्टमेन्ट (${visitWhen}) पुष्टि भयो।`;
        return {
          localeUsed,
          subject: `${clinic} — अपोइन्टमेन्ट पुष्टि`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      {
        const msg = `${clinic}: Hello ${patient}, your appointment (${visitWhen}) is confirmed.`;
        return {
          localeUsed,
          subject: `${clinic} — Appointment Confirmed`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }

    case 'APPOINTMENT_CANCELLED':
      if (localeUsed === 'ne') {
        const msg = `${clinic}: ${patient}, तपाईंको अपोइन्टमेन्ट (${visitWhen}) रद्द गरिएको छ। पुनः समय मिलाउन क्लिनिकमा सम्पर्क गर्नुहोस्।`;
        return {
          localeUsed,
          subject: `${clinic} — अपोइन्टमेन्ट रद्द`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      {
        const msg = `${clinic}: Hello ${patient}, your appointment (${visitWhen}) was cancelled. Contact the clinic to reschedule.`;
        return {
          localeUsed,
          subject: `${clinic} — Appointment Cancelled`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }

    case 'REMINDER_T24H':
      if (localeUsed === 'ne') {
        const msg = `${clinic}: सम्झना — ${patient}, भोलि (${visitWhen}) तपाईंको अपोइन्टमेन्ट छ।${confirmUrl ? ` पुष्टि: ${confirmUrl}` : ''}`;
        return {
          localeUsed,
          subject: `${clinic} — भोलिको अपोइन्टमेन्ट सम्झना`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      {
        const msg = `${clinic}: Reminder for ${patient} — your appointment is tomorrow (${visitWhen}).${confirmUrl ? ` Confirm: ${confirmUrl}` : ''}`;
        return {
          localeUsed,
          subject: `${clinic} — Appointment Reminder`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }

    case 'CONSENT_SIGNED':
    case 'RX_ISSUED': {
      const docTypeEn = params.templateKey === 'RX_ISSUED' ? 'prescription' : 'signed consent';
      const docTypeNe = params.templateKey === 'RX_ISSUED' ? 'प्रेस्क्रिप्सन' : 'सहमति पत्र';
      // Zero clinical details in SMS or deep-link preview; direct to authenticated portal link
      if (localeUsed === 'ne') {
        const msg = `${clinic}: ${patient} को ${docTypeNe} तयार छ। सुरक्षित रूपमा हेर्न:${portalUrl ? ` ${portalUrl}` : ' क्लिनिक डेस्कमा सम्पर्क गर्नुहोस्।'}`;
        return {
          localeUsed,
          subject: `${clinic} — तपाईंको ${docTypeNe} उपलब्ध छ`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      const msg = `${clinic}: Your ${docTypeEn} is ready.${portalUrl ? ` View securely: ${portalUrl}` : ' Please collect your copy at the clinic desk.'}`;
      return {
        localeUsed,
        subject: `${clinic} — Your ${docTypeEn} is ready`,
        emailTextBody: msg,
        smsTextBody: msg,
        manualShareText: msg,
      };
    }

    case 'RECEIPT_ISSUED': {
      const ref = receiptNo ? ` (${receiptNo})` : '';
      if (localeUsed === 'ne') {
        const msg = `${clinic}: धन्यवाद ${patient}, तपाईंको रसिद${ref} जारी भएको छ।${portalUrl ? ` ${portalUrl}` : ''}`;
        return {
          localeUsed,
          subject: `${clinic} — भुक्तानी रसिद${ref}`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      const msg = `${clinic}: Thank you ${patient}, your receipt${ref} has been issued.${portalUrl ? ` ${portalUrl}` : ''}`;
      return {
        localeUsed,
        subject: `${clinic} — Payment Receipt${ref}`,
        emailTextBody: msg,
        smsTextBody: msg,
        manualShareText: msg,
      };
    }

    case 'RECALL_6M':
      if (localeUsed === 'ne') {
        const msg = `${clinic}: नमस्ते ${patient}, तपाईंको नियमित दन्त परीक्षणको समय भएको छ। अपोइन्टमेन्टको लागि सम्पर्क गर्नुहोस्।`;
        return {
          localeUsed,
          subject: `${clinic} — नियमित दन्त परीक्षण सम्झना`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }
      {
        const msg = `${clinic}: Hello ${patient}, it is time for your routine dental checkup. Contact us to book a convenient slot.`;
        return {
          localeUsed,
          subject: `${clinic} — Routine Dental Checkup Reminder`,
          emailTextBody: msg,
          smsTextBody: msg,
          manualShareText: msg,
        };
      }

    case 'OTP_VERIFICATION':
    default: {
      const msg =
        localeUsed === 'ne'
          ? `${clinic}: तपाईंको सत्यापन कोड ${otpCode || '******'} हो। ५ मिनेटभित्र प्रयोग गर्नुहोस्। कसैसँग साझा नगर्नुहोस्।`
          : `${clinic}: Your verification code is ${otpCode || '******'}. Valid for 5 minutes. Do not share this code.`;
      return {
        localeUsed,
        subject: `${clinic} — Verification Code`,
        emailTextBody: msg,
        smsTextBody: msg,
        manualShareText: msg,
      };
    }
  }
}

/**
 * Builds a sanitized 1-click WhatsApp (`https://wa.me/977...`) or Viber (`viber://...`) deep link
 * for reception desk operators (US-P1-009 / FR-COM-01).
 * Deep links open a user-controlled composer and MUST always be recorded as `MANUAL_SHARE`, never `DELIVERED`.
 */
export function buildManualShareDeepLink(
  channel: 'WHATSAPP_DEEPLINK' | 'VIBER_DEEPLINK',
  normalizedNepalPhone: string,
  messageText: string,
): string {
  const digits = normalizedNepalPhone.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) {
    throw new Error('Valid normalized phone number is required for WhatsApp/Viber deep links.');
  }
  const e164NoPlus = digits.length === 10 && /^(98|97|96)/.test(digits) ? `977${digits}` : digits;
  const encodedText = encodeURIComponent(messageText.slice(0, 600));
  if (channel === 'WHATSAPP_DEEPLINK') {
    return `https://wa.me/${e164NoPlus}?text=${encodedText}`;
  }
  return `viber://chat?number=%2B${e164NoPlus}&draft=${encodedText}`;
}
