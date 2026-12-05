import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { bsToAd, getClinicBusinessDateAd, adToBs } from '@dpms/bs-calendar';
import { DatabaseService } from '../../common/db/database.service';
import { AuditService } from '../audit/audit.service';

/**
 * Nepal IRD Tax Profile & Per-Branch Print/Letterhead Configuration Service (FR-PLAT-04 / US-P0-009 / #14).
 *
 * - Validates 9-digit Nepal PAN/VAT numbers (required for VAT_13_PCT mode).
 * - Enforces V4.1 D01/D02 approval gate (`PENDING_D01_D02_APPROVAL`): never auto-certifies production IRD issuance.
 * - Versions every tax/print change via immutable `tenant_settings_versions` so prior documents are never mutated.
 * - Supports per-branch pre-printed Rx letterhead margins (`top_margin_mm`, `bottom_margin_mm`) with tenant default fallback.
 */

export type TaxMode = 'PAN_EXEMPT' | 'VAT_13_PCT';
export type CbmsReportingStatus = 'NOT_REQUIRED' | 'SANDBOX' | 'PENDING_IRD_APPROVAL';
export type ReceiptPaperSize = '80MM_THERMAL' | 'A5_HALF_SHEET';
export type RxPrintMode = 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY';
export type RxPaperSize = 'A4' | 'A5';

export interface ResolvedPrintLayout {
  receiptPaperSize: ReceiptPaperSize;
  rxPrintMode: RxPrintMode;
  rxPaperSize: RxPaperSize;
  letterheadTopMarginMm: number;
  letterheadBottomMarginMm: number;
  cssVariables: {
    '--rx-top-margin-mm': string;
    '--rx-bottom-margin-mm': string;
  };
  source: 'BRANCH_OVERRIDE' | 'TENANT_DEFAULT';
}

export interface TaxProfileSnapshot {
  legalName: string;
  taxIdentifier: string | null;
  taxMode: TaxMode;
  taxProfileStatus: string;
  effectiveFromBsDate: string;
  effectiveFromAdDate: string;
  cbmsReportingStatus: CbmsReportingStatus;
}

const NEPAL_PAN_REGEX = /^\d{9}$/;

@Injectable()
export class TenantTaxPrintService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async getResolvedSettings(tenantId: string, branchId?: string) {
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const [latestRes, leRes, branchRes] = await Promise.all([
        client.query(
          `SELECT settings_version, settings_json, branding_json, created_at_utc
             FROM tenant_settings_versions
            WHERE tenant_id = $1
            ORDER BY settings_version DESC
            LIMIT 1`,
          [tenantId],
        ),
        client.query(
          `SELECT id, legal_name, tax_identifier, tax_profile_status, version
             FROM legal_entities
            WHERE tenant_id = $1 AND is_active = TRUE
            ORDER BY created_at_utc ASC
            LIMIT 1`,
          [tenantId],
        ),
        branchId
          ? client.query(
              `SELECT id, name, code, branch_config
                 FROM branches
                WHERE tenant_id = $1 AND id = $2 AND is_active = TRUE`,
              [tenantId, branchId],
            )
          : Promise.resolve({ rowCount: 0, rows: [] }),
      ]);

      if (branchId && branchRes.rowCount === 0) {
        throw new NotFoundException({ code: 'BRANCH_NOT_FOUND', message: 'Branch not found in tenant.' });
      }

      const settingsVersion = latestRes.rowCount ? Number(latestRes.rows[0].settings_version) : 0;
      const settings = (latestRes.rows[0]?.settings_json || {}) as Record<string, unknown>;
      const le = leRes.rows[0];
      const branchPrint = (branchRes.rows[0]?.branch_config?.printLayout || null) as
        | Partial<ResolvedPrintLayout>
        | null;

      const topMm = Number(branchPrint?.letterheadTopMarginMm ?? settings.letterheadTopMarginMm ?? 38);
      const bottomMm = Number(branchPrint?.letterheadBottomMarginMm ?? settings.letterheadBottomMarginMm ?? 22);

      const printLayout: ResolvedPrintLayout = {
        receiptPaperSize: (branchPrint?.receiptPaperSize ?? settings.receiptPaperSize ?? '80MM_THERMAL') as ReceiptPaperSize,
        rxPrintMode: (branchPrint?.rxPrintMode ?? settings.rxPrintMode ?? 'FULL_BRANDED_HEADER') as RxPrintMode,
        rxPaperSize: (branchPrint?.rxPaperSize ?? settings.rxPaperSize ?? 'A5') as RxPaperSize,
        letterheadTopMarginMm: topMm,
        letterheadBottomMarginMm: bottomMm,
        cssVariables: {
          '--rx-top-margin-mm': `${topMm}mm`,
          '--rx-bottom-margin-mm': `${bottomMm}mm`,
        },
        source: branchPrint ? 'BRANCH_OVERRIDE' : 'TENANT_DEFAULT',
      };

      const savedTax = (settings.taxProfile || {}) as Partial<TaxProfileSnapshot>;
      const todayAd = getClinicBusinessDateAd(new Date());
      let todayBs = '2083-01-01';
      try {
        todayBs = adToBs(todayAd);
      } catch {
        // Fallback outside supported BS bounds
      }

      const taxProfile: TaxProfileSnapshot = {
        legalName: (le?.legal_name as string) || savedTax.legalName || '',
        taxIdentifier: (le?.tax_identifier as string | null) ?? savedTax.taxIdentifier ?? null,
        taxMode: (savedTax.taxMode ?? 'PAN_EXEMPT') as TaxMode,
        taxProfileStatus: (le?.tax_profile_status as string) || 'PENDING_D01_D02_APPROVAL',
        effectiveFromBsDate: savedTax.effectiveFromBsDate || todayBs,
        effectiveFromAdDate: savedTax.effectiveFromAdDate || todayAd,
        cbmsReportingStatus: (savedTax.cbmsReportingStatus ?? 'PENDING_IRD_APPROVAL') as CbmsReportingStatus,
      };

      return {
        settingsVersion,
        settings,
        taxProfile,
        printLayout,
      };
    });
  }

  async updateTaxProfile(params: {
    tenantId: string;
    actorId: string | null;
    legalName: string;
    taxIdentifier?: string | null;
    taxMode: TaxMode;
    effectiveFromBsDate?: string;
    cbmsReportingStatus?: CbmsReportingStatus;
    requestId: string;
  }) {
    const cleanId = params.taxIdentifier ? params.taxIdentifier.trim() : null;
    if (params.taxMode === 'VAT_13_PCT' && (!cleanId || !NEPAL_PAN_REGEX.test(cleanId))) {
      throw new BadRequestException({
        code: 'INVALID_PAN_VAT_NUMBER',
        message: 'A valid 9-digit Nepal PAN/VAT registration number is required for VAT_13_PCT tax mode.',
      });
    }
    if (cleanId && !NEPAL_PAN_REGEX.test(cleanId)) {
      throw new BadRequestException({
        code: 'INVALID_PAN_VAT_NUMBER',
        message: 'Nepal PAN/VAT identifier must be exactly 9 digits.',
      });
    }

    const todayAd = getClinicBusinessDateAd(new Date());
    let effectiveFromBsDate = params.effectiveFromBsDate?.trim();
    let effectiveFromAdDate = todayAd;
    if (effectiveFromBsDate) {
      try {
        effectiveFromAdDate = bsToAd(effectiveFromBsDate);
      } catch (err) {
        throw new BadRequestException({
          code: 'INVALID_EFFECTIVE_BS_DATE',
          message: err instanceof Error ? err.message : 'Invalid effectiveFromBsDate.',
        });
      }
    } else {
      effectiveFromBsDate = adToBs(todayAd);
    }

    const cbmsStatus: CbmsReportingStatus =
      params.cbmsReportingStatus ?? (params.taxMode === 'VAT_13_PCT' ? 'PENDING_IRD_APPROVAL' : 'NOT_REQUIRED');

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:tenant_settings:${params.tenantId}`,
      ]);

      const leRes = await client.query(
        `SELECT id, version
           FROM legal_entities
          WHERE tenant_id = $1 AND is_active = TRUE
          ORDER BY created_at_utc ASC
          LIMIT 1
            FOR UPDATE`,
        [params.tenantId],
      );
      if (leRes.rowCount === 0) {
        throw new NotFoundException({ code: 'LEGAL_ENTITY_NOT_FOUND', message: 'Active legal entity not found.' });
      }
      const leId = leRes.rows[0].id as string;

      // V4.1 D01/D02 gate: updating tax profile always sets PENDING_D01_D02_APPROVAL until legal/tax approval
      const taxProfileStatus = 'PENDING_D01_D02_APPROVAL';
      await client.query(
        `UPDATE legal_entities
            SET legal_name = $3,
                tax_identifier = $4,
                tax_profile_status = $5,
                version = version + 1
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, leId, params.legalName.trim(), cleanId, taxProfileStatus],
      );

      const latest = await client.query(
        `SELECT settings_version, settings_json, branding_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [params.tenantId],
      );
      const nextVersion = latest.rowCount ? Number(latest.rows[0].settings_version) + 1 : 1;
      const taxProfile: TaxProfileSnapshot = {
        legalName: params.legalName.trim(),
        taxIdentifier: cleanId,
        taxMode: params.taxMode,
        taxProfileStatus,
        effectiveFromBsDate,
        effectiveFromAdDate,
        cbmsReportingStatus: cbmsStatus,
      };
      const mergedSettings = {
        ...(latest.rows[0]?.settings_json || {}),
        taxProfile,
      };

      await client.query(
        `INSERT INTO tenant_settings_versions
           (tenant_id, settings_version, settings_json, branding_json, changed_by_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          params.tenantId,
          nextVersion,
          JSON.stringify(mergedSettings),
          JSON.stringify(latest.rows[0]?.branding_json || {}),
          params.actorId,
        ],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: params.requestId,
        entityType: 'legal_entity_tax_profile',
        entityId: leId,
        operation: 'UPDATE_TAX_PROFILE',
        change: {
          settingsVersion: nextVersion,
          taxMode: params.taxMode,
          taxProfileStatus,
          effectiveFromBsDate,
          cbmsReportingStatus: cbmsStatus,
        },
      });

      return { settingsVersion: nextVersion, legalEntityId: leId, taxProfile };
    });
  }

  async updateBranchPrintConfig(params: {
    tenantId: string;
    branchId: string;
    actorId: string | null;
    receiptPaperSize?: ReceiptPaperSize;
    rxPrintMode?: RxPrintMode;
    rxPaperSize?: RxPaperSize;
    letterheadTopMarginMm?: number;
    letterheadBottomMarginMm?: number;
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `dpms:tenant_settings:${params.tenantId}`,
      ]);

      const br = await client.query(
        `SELECT id, branch_config
           FROM branches
          WHERE tenant_id = $1 AND id = $2 AND is_active = TRUE
            FOR UPDATE`,
        [params.tenantId, params.branchId],
      );
      if (br.rowCount === 0) {
        throw new NotFoundException({ code: 'BRANCH_NOT_FOUND', message: 'Branch not found in tenant.' });
      }

      const existingConfig = (br.rows[0].branch_config || {}) as Record<string, unknown>;
      const prevPrint = (existingConfig.printLayout || {}) as Record<string, unknown>;
      const nextPrintLayout = {
        ...prevPrint,
        ...(params.receiptPaperSize !== undefined ? { receiptPaperSize: params.receiptPaperSize } : {}),
        ...(params.rxPrintMode !== undefined ? { rxPrintMode: params.rxPrintMode } : {}),
        ...(params.rxPaperSize !== undefined ? { rxPaperSize: params.rxPaperSize } : {}),
        ...(params.letterheadTopMarginMm !== undefined
          ? { letterheadTopMarginMm: params.letterheadTopMarginMm }
          : {}),
        ...(params.letterheadBottomMarginMm !== undefined
          ? { letterheadBottomMarginMm: params.letterheadBottomMarginMm }
          : {}),
      };
      const nextBranchConfig = { ...existingConfig, printLayout: nextPrintLayout };

      await client.query(
        `UPDATE branches
            SET branch_config = $3, version = version + 1
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.branchId, JSON.stringify(nextBranchConfig)],
      );

      const latest = await client.query(
        `SELECT settings_version, settings_json, branding_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [params.tenantId],
      );
      const nextVersion = latest.rowCount ? Number(latest.rows[0].settings_version) + 1 : 1;
      const prevSettings = (latest.rows[0]?.settings_json || {}) as Record<string, unknown>;
      const prevBranchLayouts = (prevSettings.branchPrintLayouts || {}) as Record<string, unknown>;
      const mergedSettings = {
        ...prevSettings,
        branchPrintLayouts: {
          ...prevBranchLayouts,
          [params.branchId]: nextPrintLayout,
        },
      };

      await client.query(
        `INSERT INTO tenant_settings_versions
           (tenant_id, settings_version, settings_json, branding_json, changed_by_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          params.tenantId,
          nextVersion,
          JSON.stringify(mergedSettings),
          JSON.stringify(latest.rows[0]?.branding_json || {}),
          params.actorId,
        ],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: params.requestId,
        entityType: 'branch_print_config',
        entityId: params.branchId,
        operation: 'UPDATE_BRANCH_PRINT_CONFIG',
        change: { settingsVersion: nextVersion, printLayout: nextPrintLayout },
      });

      const topMm = Number(nextPrintLayout.letterheadTopMarginMm ?? 38);
      const bottomMm = Number(nextPrintLayout.letterheadBottomMarginMm ?? 22);
      return {
        settingsVersion: nextVersion,
        branchId: params.branchId,
        printLayout: {
          ...nextPrintLayout,
          cssVariables: {
            '--rx-top-margin-mm': `${topMm}mm`,
            '--rx-bottom-margin-mm': `${bottomMm}mm`,
          },
        },
      };
    });
  }
}
