import type { Express, Request, Response } from 'express';
import type {
  FinanceAddress,
  FinanceCatalogItem,
  FinanceCatalogItemInput,
  FinanceCustomer,
  FinanceCustomerInput,
  WafeqImportCandidate,
  FinanceInvoice,
  FinanceLine,
  FinanceLineInput,
  FinanceOverview,
  FinanceQuote,
  FinanceDocumentType,
  FinanceQuoteInput,
  FinanceSeller,
  FinanceSettings,
} from '../../shared/finance.js';
import {
  completeSeller,
  documentLanguage,
  financeDocumentTypes,
  zeroLineDocumentTypes,
} from '../../shared/finance.js';
import { todayInRiyadh, type AsyncDb } from '../database.js';
import type { CustomerStatement } from '../../shared/ledger.js';
import { decryptSensitive, encryptSensitive } from '../administration/security.js';
import type { Actor } from '../administration/service.js';
import {
  actorOrThrow,
  idempotent as coreIdempotent,
  newId,
  registerRoute,
  requireRecord,
  versionValue,
} from '../administration/common.js';
import type { RequireActor } from '../administration/common.js';
import { fault } from '../administration/validation.js';
import {
  WafeqApiError,
  WafeqClient,
  isUncertainTransportError,
  type WafeqClientLike as WafeqProvider,
  type WafeqContact,
  type WafeqInvoiceResult,
} from '../integrations/wafeq.js';
export type { WafeqClientLike } from '../integrations/wafeq.js';
import { autoPostInvoice, customerStatement } from './ledger.js';
import { isOfficialInvoice, isOfficialQr, officialQrFromPdf, ZatcaQrError } from './zatca-qr.js';
import { qrDataUrl } from './qr-image.js';
import { registerLedger } from './ledger-routes.js';
import { invoicePdf, quotePdf } from './pdf.js';
import { htmlToPdf } from './chromium-pdf.js';
import { invoiceHtml, quoteHtml, statementHtml } from './document-html.js';

export type FinanceAccessOptions = { privateMode: boolean; allowedActorId?: string };
export function canAccessFinance(actor: Actor, access: FinanceAccessOptions): boolean {
  return (
    access.privateMode === true &&
    typeof access.allowedActorId === 'string' &&
    access.allowedActorId.length > 0 &&
    actor.id === access.allowedActorId
  );
}
type Options = {
  db: AsyncDb;
  requireActor: RequireActor;
  privateMode?: boolean;
  allowedActorId?: string;
  createClient?: (apiKey: string) => WafeqProvider;
};
type CustomerRow = {
  id: string;
  owner_id: string;
  version: number;
  customer_ciphertext: string;
  created_at: string;
  wafeq_id: string | null;
  sync_status: 'not_synced' | 'synced' | 'error';
  sync_message: string | null;
};
type CatalogRow = {
  id: string;
  version: number;
  description: string;
  unit_price: string;
  tax_rate_bps: number;
  tax_reason: string;
  active: number | boolean;
  created_at: string;
};
const catalogItem = (row: CatalogRow): FinanceCatalogItem => ({
  id: row.id,
  version: row.version,
  description: row.description,
  unitPrice: row.unit_price,
  taxRateBps: Number(row.tax_rate_bps),
  taxReason: row.tax_reason,
  active: row.active === true || Number(row.active) === 1,
  createdAt: row.created_at,
});
type QuoteRow = {
  id: string;
  owner_id: string;
  customer_id: string;
  number: string;
  version: number;
  status: 'draft' | 'converted';
  quote_ciphertext: string;
  created_at: string;
  invoice_id: string | null;
};
export type InvoiceRow = {
  id: string;
  owner_id: string;
  quote_id: string;
  number: string;
  version: number;
  invoice_ciphertext: string;
  created_at: string;
};
type OperationRow = {
  id: string;
  idempotency_key: string;
  report_idempotency_key: string;
  state: string;
  provider_id: string | null;
  lease_until?: string | null;
};
const emptyAddress = (): FinanceAddress => ({ line: '', city: '', postalCode: '', country: 'SA' });
const emptySeller = (): FinanceSeller => ({
  name: '',
  vatNumber: '',
  commercialRegistration: '',
  address: emptyAddress(),
});
export const now = () => new Date().toISOString();
const denied = () =>
  fault(403, 'FINANCE_ACCESS_DENIED', 'لا تملك صلاحية الوصول إلى المعاينة المالية.');
function owner(actor: Actor, access: FinanceAccessOptions) {
  if (!canAccessFinance(actor, access)) throw denied();
  return actor.id;
}
export function safeJson<T>(ciphertext: string, context: string): T {
  try {
    return JSON.parse(decryptSensitive(ciphertext, context)) as T;
  } catch (error) {
    if ((error as { status?: number }).status) throw error;
    throw fault(500, 'FINANCE_DATA_INVALID', 'تعذر قراءة بيانات المعاينة.');
  }
}
function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
export function dateValue(value: unknown): string {
  if (!validDate(value)) throw fault(400, 'INVALID_DATE', 'أدخل تاريخًا صحيحًا.');
  return value;
}
export function routeId(value: string | string[]): string {
  if (typeof value !== 'string') throw fault(400, 'INVALID_ID', 'معرّف المورد غير صالح.');
  return value;
}
export function text(value: unknown, max: number, code = 'INVALID_INPUT'): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw fault(400, code, 'تحقق من الحقول المطلوبة.');
  return value.trim();
}
export function optionalText(value: unknown, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max)
    throw fault(400, 'INVALID_INPUT', 'تحقق من الحقول النصية.');
  return value.trim();
}
function addressValue(value: unknown, saudiOnly = false): FinanceAddress {
  const a = requireRecord(value);
  const country = a.country === undefined ? 'SA' : a.country;
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || (saudiOnly && country !== 'SA'))
    throw fault(
      400,
      'INVALID_ADDRESS',
      saudiOnly ? 'عنوان المنشأة يكون في السعودية.' : 'اختر دولة صحيحة للعنوان.',
    );
  return {
    line: text(a.line, 200),
    city: text(a.city, 100),
    // Saudi addresses carry a postal code; many countries have none.
    postalCode: country === 'SA' ? text(a.postalCode, 20) : optionalText(a.postalCode, 20),
    country,
    ...(a.district === undefined ? {} : { district: optionalText(a.district, 100) }),
    ...(a.buildingNumber === undefined
      ? {}
      : { buildingNumber: optionalText(a.buildingNumber, 20) }),
    ...(a.additionalNumber === undefined
      ? {}
      : { additionalNumber: optionalText(a.additionalNumber, 20) }),
  };
}
export function validateVat(value: unknown, optional = true): string {
  const vat = optionalText(value, 15);
  if ((!optional && !vat) || (vat && !/^3\d{13}3$/.test(vat)))
    throw fault(
      400,
      'INVALID_VAT',
      'رقم ضريبة القيمة المضافة يجب أن يتكون من 15 رقمًا ويبدأ وينتهي بـ3.',
    );
  return vat;
}
function customerInput(value: unknown): FinanceCustomerInput {
  const x = requireRecord(value);
  // Email is optional (owner, 2026-11-16): an empty value is stored as '' and never sent to Wafeq.
  // A value that is entered must still be a valid address.
  const email = optionalText(x.email, 254);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw fault(400, 'INVALID_EMAIL', 'البريد الإلكتروني غير صحيح؛ صحّحه أو اتركه فارغًا.');
  const address = addressValue(x.address);
  if (x.language !== undefined && x.language !== 'ar' && x.language !== 'en')
    throw fault(400, 'INVALID_LANGUAGE', 'لغة المستندات غير صالحة.');
  return {
    name: text(x.name, 200),
    email,
    // A Saudi VAT number has a fixed shape; a foreign tax ID is kept as written.
    vatNumber: address.country === 'SA' ? validateVat(x.vatNumber) : optionalText(x.vatNumber, 30),
    address,
    ...(x.language === undefined ? {} : { language: x.language }),
    ...(x.nameEnglish === undefined ? {} : { nameEnglish: optionalText(x.nameEnglish, 200) }),
    ...(x.type === undefined
      ? {}
      : {
          type:
            x.type === 'business' || x.type === 'individual'
              ? x.type
              : (() => {
                  throw fault(400, 'INVALID_CUSTOMER_TYPE', 'نوع العميل غير صالح.');
                })(),
        }),
    ...(x.commercialRegistration === undefined
      ? {}
      : { commercialRegistration: optionalText(x.commercialRegistration, 30) }),
    ...(x.phone === undefined ? {} : { phone: optionalText(x.phone, 30) }),
    ...(x.mobile === undefined ? {} : { mobile: optionalText(x.mobile, 30) }),
    ...(x.notes === undefined ? {} : { notes: optionalText(x.notes, 1000) }),
  };
}
function sellerInput(value: unknown): FinanceSeller {
  const x = requireRecord(value);
  let bankAccount: FinanceSeller['bankAccount'];
  if (x.bankAccount !== undefined) {
    const b = requireRecord(x.bankAccount);
    const iban = optionalText(b.iban, 50).replace(/\s/g, '').toUpperCase();
    if (iban && !validSaudiIban(iban))
      throw fault(400, 'INVALID_BANK_IBAN', 'أدخل رقم IBAN سعوديًا صحيح الصيغة.');
    bankAccount = {
      beneficiaryName: optionalText(b.beneficiaryName, 200),
      bankName: optionalText(b.bankName, 120),
      accountNumber: optionalText(b.accountNumber, 34),
      iban,
    };
  }
  return {
    name: text(x.name, 200),
    vatNumber: validateVat(x.vatNumber),
    commercialRegistration: optionalText(x.commercialRegistration, 30),
    address: addressValue(x.address, true),
    ...(x.nameEnglish === undefined ? {} : { nameEnglish: optionalText(x.nameEnglish, 200) }),
    ...(x.addressEnglish === undefined
      ? {}
      : { addressEnglish: optionalText(x.addressEnglish, 300) }),
    ...(bankAccount === undefined ? {} : { bankAccount }),
  };
}
function validSaudiIban(iban: string): boolean {
  if (!/^SA\d{22}$/.test(iban)) return false;
  const rearranged = `${iban.slice(4)}${iban.slice(0, 2).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))}${iban.slice(2, 4)}`;
  let remainder = 0;
  for (const digit of rearranged) remainder = (remainder * 10 + Number(digit)) % 97;
  return remainder === 1;
}
function decimal(value: unknown, maxScale: number, code: string): bigint {
  if (
    typeof value !== 'string' ||
    !new RegExp(`^(?:0|[1-9]\\d{0,8})(?:\\.\\d{1,${maxScale}})?$`).test(value)
  )
    throw fault(400, code, 'صيغة المبلغ أو الكمية غير صالحة.');
  const [whole, fraction = ''] = value.split('.');
  return (
    BigInt(whole) * 10n ** BigInt(maxScale) +
    BigInt((fraction + '0'.repeat(maxScale)).slice(0, maxScale))
  );
}
function lineItems(value: unknown): FinanceLine[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100)
    throw fault(400, 'INVALID_LINES', 'أضف بندًا واحدًا على الأقل.');
  return value.map((raw) => {
    const x = requireRecord(raw),
      description = text(x.description, 300);
    const quantityScaled = decimal(x.quantity, 3, 'INVALID_QUANTITY');
    const priceHalalas = decimal(x.unitPrice, 2, 'INVALID_PRICE');
    if (quantityScaled <= 0n || priceHalalas <= 0n)
      throw fault(400, 'INVALID_AMOUNT', 'يجب أن تكون الكمية والسعر أكبر من صفر.');
    if (x.taxRateBps !== 0 && x.taxRateBps !== 1500)
      throw fault(400, 'INVALID_TAX_RATE', 'اختر 15% أو صفرًا للمعاينة.');
    const taxReason = optionalText(x.taxReason, 300);
    if (x.taxRateBps === 0 && !taxReason)
      throw fault(400, 'TAX_REASON_REQUIRED', 'اذكر سبب اختيار نسبة صفر في المعاينة.');
    // quantity is thousandths and unit price is halalas. Round line subtotal to halalas, then tax half-up.
    const subtotal = (quantityScaled * priceHalalas + 500n) / 1000n;
    const tax = (subtotal * BigInt(x.taxRateBps) + 5000n) / 10000n;
    const total = subtotal + tax;
    if (total > BigInt(Number.MAX_SAFE_INTEGER))
      throw fault(400, 'AMOUNT_TOO_LARGE', 'قيمة البند تتجاوز الحد المدعوم.');
    return {
      description,
      quantity: x.quantity as string,
      unitPrice: x.unitPrice as string,
      taxRateBps: x.taxRateBps,
      taxReason,
      subtotalHalalas: Number(subtotal),
      taxHalalas: Number(tax),
      totalHalalas: Number(total),
    };
  });
}
function amounts(lines: FinanceLine[]) {
  const sum = (selector: (line: FinanceLine) => number) =>
    lines.reduce((total, line) => total + BigInt(selector(line)), 0n);
  const subtotal = sum((line) => line.subtotalHalalas),
    tax = sum((line) => line.taxHalalas),
    total = sum((line) => line.totalHalalas),
    max = BigInt(Number.MAX_SAFE_INTEGER);
  if (subtotal > max || tax > max || total > max)
    throw fault(400, 'AMOUNT_TOO_LARGE', 'إجمالي العرض يتجاوز الحد المدعوم.');
  return {
    subtotalHalalas: Number(subtotal),
    taxHalalas: Number(tax),
    totalHalalas: Number(total),
  };
}
function quoteLines(input: FinanceQuoteInput): FinanceLine[] {
  const lines = lineItems(input.lines);
  if (
    zeroLineDocumentTypes.includes(input.documentType ?? 'standard') &&
    lines.some((line) => line.taxRateBps !== 0)
  )
    throw fault(
      400,
      'ZERO_RATED_LINES_REQUIRED',
      'هذا النوع بلا ضريبة؛ اجعل كل البنود بنسبة صفر مع ذكر السبب.',
    );
  return lines;
}
function catalogInput(value: unknown): FinanceCatalogItemInput {
  const [line] = lineItems([{ ...requireRecord(value), quantity: '1' }]);
  return {
    description: line.description,
    unitPrice: line.unitPrice,
    taxRateBps: line.taxRateBps,
    taxReason: line.taxRateBps === 0 ? line.taxReason : '',
  };
}
function quoteInput(value: unknown): FinanceQuoteInput {
  const x = requireRecord(value),
    issueDate = dateValue(x.issueDate),
    validUntil = dateValue(x.validUntil);
  if (validUntil < issueDate)
    throw fault(400, 'INVALID_DATE_RANGE', 'تاريخ الانتهاء يسبق تاريخ الإصدار.');
  if (!Array.isArray(x.lines)) throw fault(400, 'INVALID_LINES', 'صيغة البنود غير صالحة.');
  const documentType = x.documentType === undefined ? 'standard' : x.documentType;
  if (!financeDocumentTypes.includes(documentType as FinanceDocumentType))
    throw fault(400, 'INVALID_DOCUMENT_TYPE', 'نوع المستند غير صالح.');
  if (x.language !== undefined && x.language !== 'ar' && x.language !== 'en')
    throw fault(400, 'INVALID_LANGUAGE', 'لغة المستند غير صالحة.');
  return {
    customerId: text(x.customerId, 80),
    documentType: documentType as FinanceDocumentType,
    ...(x.language === undefined ? {} : { language: x.language }),
    title: text(x.title, 200),
    issueDate,
    validUntil,
    notes: optionalText(x.notes, 2000),
    lines: x.lines as FinanceLineInput[],
  };
}
async function nextNumber(
  db: AsyncDb,
  ownerId: string,
  entity: 'quotes' | 'invoices',
  prefix: 'HR-Q' | 'HR-INV',
): Promise<string> {
  const row = (
    await db.read<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM finance_${entity} WHERE owner_id=?`,
      [ownerId],
    )
  )[0];
  const count = Number(row?.n ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count >= 999999)
    throw fault(409, 'NUMBER_SEQUENCE_EXHAUSTED', 'وصل ترقيم المعاينة إلى الحد المتاح.');
  return `${prefix}-${String(count + 1).padStart(6, '0')}`;
}
async function readCustomer(db: AsyncDb, ownerId: string, id: string): Promise<FinanceCustomer> {
  const row = (
    await db.read<CustomerRow>('SELECT * FROM finance_customers WHERE owner_id=? AND id=?', [
      ownerId,
      id,
    ])
  )[0];
  if (!row) throw fault(404, 'CUSTOMER_NOT_FOUND', 'العميل غير موجود.');
  return {
    ...safeJson<FinanceCustomerInput>(row.customer_ciphertext, `finance:customer:${row.id}`),
    id: row.id,
    version: row.version,
    createdAt: row.created_at,
    wafeqId: row.wafeq_id,
    syncStatus: row.sync_status,
    ...(row.sync_message ? { syncMessage: row.sync_message } : {}),
  };
}
function customerSnapshot(customer: FinanceCustomer): FinanceCustomerInput {
  const {
    id: _id,
    version: _version,
    createdAt: _createdAt,
    wafeqId: _wafeqId,
    syncStatus: _syncStatus,
    syncMessage: _syncMessage,
    ...input
  } = customer;
  return input;
}
async function readQuote(db: AsyncDb, ownerId: string, id: string): Promise<FinanceQuote> {
  const row = (
    await db.read<QuoteRow>('SELECT * FROM finance_quotes WHERE owner_id=? AND id=?', [ownerId, id])
  )[0];
  if (!row) throw fault(404, 'QUOTE_NOT_FOUND', 'عرض السعر غير موجود.');
  const quote = safeJson<FinanceQuote>(row.quote_ciphertext, `finance:quote:${row.id}`);
  return { ...quote, documentType: quote.documentType ?? 'standard' };
}
/**
 * A cancelled quote keeps `draft` in its status column (the column's CHECK predates cancelling);
 * the encrypted snapshot is the record. Every later write is fenced by the version it bumped.
 */
function quoteCancelled(row: QuoteRow): boolean {
  return (
    safeJson<FinanceQuote>(row.quote_ciphertext, `finance:quote:${row.id}`).status === 'cancelled'
  );
}
async function readCatalogItem(
  db: AsyncDb,
  ownerId: string,
  id: string,
): Promise<FinanceCatalogItem> {
  const row = (
    await db.read<CatalogRow>('SELECT * FROM finance_catalog_items WHERE owner_id=? AND id=?', [
      ownerId,
      id,
    ])
  )[0];
  if (!row) throw fault(404, 'CATALOG_ITEM_NOT_FOUND', 'البند المحفوظ غير موجود.');
  return catalogItem(row);
}
export async function readInvoice(
  db: AsyncDb,
  ownerId: string,
  id: string,
): Promise<FinanceInvoice> {
  const row = (
    await db.read<InvoiceRow>('SELECT * FROM finance_invoices WHERE owner_id=? AND id=?', [
      ownerId,
      id,
    ])
  )[0];
  if (!row) throw fault(404, 'INVOICE_NOT_FOUND', 'الفاتورة غير موجودة.');
  return safeJson<FinanceInvoice>(row.invoice_ciphertext, `finance:invoice:${row.id}`);
}
export async function getSettings(
  db: AsyncDb,
  ownerId: string,
  privateMode: boolean,
): Promise<FinanceSettings> {
  const row = (
    await db.read<{
      version: number;
      seller_ciphertext: string;
      organization_ciphertext: string | null;
      revenue_account_id: string;
      standard_tax_rate_id: string;
      zero_tax_rate_id: string;
    }>(
      'SELECT version,seller_ciphertext,organization_ciphertext,revenue_account_id,standard_tax_rate_id,zero_tax_rate_id FROM finance_settings WHERE owner_id=?',
      [ownerId],
    )
  )[0];
  const key = (
    await db.read<{ owner_id: string }>(
      'SELECT owner_id FROM finance_provider_credentials WHERE owner_id=?',
      [ownerId],
    )
  )[0];
  return {
    // The private workspace issues for one company; its registered details back any empty field.
    seller: ((saved) => (privateMode ? completeSeller(saved) : saved))(
      row
        ? safeJson<FinanceSeller>(row.seller_ciphertext, `finance:seller:${ownerId}`)
        : emptySeller(),
    ),
    version: row?.version ?? 1,
    mode: privateMode ? 'private' : 'preview',
    apiKeyConfigured: !!key,
    canStoreApiKey: privateMode,
    canSync: privateMode && !!key,
    connectionMessage: key
      ? 'اتصال وافق محفوظ؛ استخدم اختبار الاتصال للتحقق من الحالة.'
      : 'أدخل مفتاح وافق للتحقق من المؤسسة وربطه.',
    organization: row?.organization_ciphertext
      ? safeJson<{ id: string; name: string }>(
          row.organization_ciphertext,
          `finance:organization:${ownerId}`,
        )
      : null,
    revenueAccountId: row?.revenue_account_id ?? '',
    standardTaxRateId: row?.standard_tax_rate_id ?? '',
    zeroTaxRateId: row?.zero_tax_rate_id ?? '',
  };
}
async function storedClient(
  db: AsyncDb,
  ownerId: string,
  createClient?: (key: string) => WafeqProvider,
): Promise<WafeqProvider> {
  const row = (
    await db.read<{ api_key_ciphertext: string }>(
      'SELECT api_key_ciphertext FROM finance_provider_credentials WHERE owner_id=?',
      [ownerId],
    )
  )[0];
  if (!row) throw fault(503, 'WAFEQ_NOT_CONNECTED', 'لم يتم إعداد اتصال وافق.');
  let key: string;
  try {
    key = decryptSensitive(row.api_key_ciphertext, `finance:api-key:${ownerId}`);
  } catch {
    throw fault(503, 'WAFEQ_CREDENTIAL_UNAVAILABLE', 'تعذر قراءة بيانات اتصال وافق.');
  }
  return (createClient ?? ((value: string) => new WafeqClient(value)))(key);
}
const OPERATION_LEASE_MS = 5 * 60_000;
async function reserveOperation(
  db: AsyncDb,
  ownerId: string,
  type: 'customer' | 'invoice',
  resourceId: string,
  /** Runs in the reservation transaction, before the operation is written. */
  guard?: (tx: AsyncDb) => Promise<void>,
): Promise<OperationRow> {
  return db.transaction(async (tx) => {
    const found = (
      await tx.read<OperationRow>(
        'SELECT id,idempotency_key,report_idempotency_key,state,provider_id,lease_until FROM finance_provider_operations WHERE owner_id=? AND resource_type=? AND resource_id=?',
        [ownerId, type, resourceId],
      )
    )[0];
    if (found?.state === 'complete') return found;
    const at = now(),
      // Covers a whole bounded sync: lookup, create, recovery lookup and report at their
      // client timeouts (20 + 60 + 20 + 60 s), with room to spare.
      leaseUntil = new Date(Date.now() + OPERATION_LEASE_MS).toISOString();
    if (found?.state === 'in_flight' && found.lease_until && found.lease_until > at)
      throw fault(409, 'WAFEQ_SYNC_IN_PROGRESS', 'توجد مزامنة جارية لهذا السجل؛ انتظر اكتمالها.');
    if (guard) await guard(tx);
    if (found) {
      await tx.execute(
        "UPDATE finance_provider_operations SET state='in_flight',lease_until=?,updated_at=? WHERE owner_id=? AND id=?",
        [leaseUntil, at, ownerId, found.id],
      );
      return { ...found, state: 'in_flight', lease_until: leaseUntil };
    }
    const id = newId(),
      key = newId(),
      reportKey = newId(),
      createdAt = now();
    await tx.execute(
      "INSERT INTO finance_provider_operations(id,owner_id,resource_type,resource_id,idempotency_key,report_idempotency_key,state,lease_until,created_at,updated_at) VALUES(?,?,?,?,?,?,'in_flight',?,?,?)",
      [id, ownerId, type, resourceId, key, reportKey, leaseUntil, createdAt, createdAt],
    );
    return {
      id,
      idempotency_key: key,
      report_idempotency_key: reportKey,
      state: 'in_flight',
      provider_id: null,
      lease_until: leaseUntil,
    };
  });
}
function providerFailure(error: unknown) {
  const safeCode = error instanceof WafeqApiError ? error.code : 'provider_unavailable';
  if (isUncertainTransportError(error))
    return {
      safeCode,
      syncMessage: `لم يصل رد وافق (${safeCode})، وقد يكون الطلب وصلها. لا تنشئ مستندًا بديلًا؛ أعد المحاولة من هنا، فالنظام يبحث عنه في وافق أولًا.`,
    };
  return { safeCode, syncMessage: `تعذر إكمال المزامنة (${safeCode}).` };
}
async function setCustomerSync(
  db: AsyncDb,
  actor: Actor,
  row: CustomerRow,
  wafeqId: string | null,
  status: 'not_synced' | 'synced' | 'error',
  syncMessage?: string,
) {
  const current = safeJson<FinanceCustomerInput>(
    row.customer_ciphertext,
    `finance:customer:${row.id}`,
  );
  const updated: FinanceCustomer = {
    ...current,
    id: row.id,
    version: row.version + 1,
    createdAt: row.created_at,
    wafeqId,
    syncStatus: status,
    ...(syncMessage ? { syncMessage } : {}),
  };
  await db.transaction(async (tx) => {
    const result = await tx.execute(
      'UPDATE finance_customers SET version=?,customer_ciphertext=?,updated_at=?,wafeq_id=?,sync_status=?,sync_message=? WHERE owner_id=? AND id=? AND version=?',
      [
        updated.version,
        encryptSensitive(JSON.stringify(current), `finance:customer:${row.id}`),
        now(),
        wafeqId,
        status,
        syncMessage ?? null,
        actor.id,
        row.id,
        row.version,
      ],
    );
    if (result.rowCount !== 1)
      throw fault(
        409,
        'VERSION_CONFLICT',
        'تغير سجل العميل أثناء المزامنة؛ حدّث البيانات ثم أعد المحاولة.',
      );
    await audited(
      tx,
      actor,
      'finance_customer',
      row.id,
      status === 'synced' ? 'sync_completed' : 'sync_failed',
      updated.version,
    );
  });
  return updated;
}
function mappedInvoiceStatus(status: 'pending' | 'cleared' | 'rejected' | 'unknown'): {
  status: FinanceInvoice['status'];
  zatcaStatus: FinanceInvoice['zatcaStatus'];
  canDownload: boolean;
} {
  if (status === 'cleared') return { status: 'cleared', zatcaStatus: 'cleared', canDownload: true };
  if (status === 'pending')
    return { status: 'pending', zatcaStatus: 'pending', canDownload: false };
  if (status === 'rejected')
    return { status: 'rejected', zatcaStatus: 'rejected', canDownload: false };
  return { status: 'reconciliation_required', zatcaStatus: 'unknown', canDownload: false };
}
/** Response extra when the official QR could not be stored; the invoice itself is unchanged. */
function qrNoticeBody(code: string | undefined) {
  return code
    ? {
        qrNotice: {
          code,
          message:
            'الفاتورة معتمدة، لكن تعذر حفظ رمز التحقق الرسمي من ملف وافق؛ أعد «تحديث حالة التحقق» لاحقًا.',
        },
      }
    : {};
}
/** Invoice fields that record what Wafeq said about the tax authority, kept for reconciliation. */
function taxAuthorityFields(result: WafeqInvoiceResult): Partial<FinanceInvoice> {
  return {
    ...(result.taxAuthorityStatus ? { taxAuthorityStatus: result.taxAuthorityStatus } : {}),
    ...(result.reportedAt ? { taxAuthorityReportedAt: result.reportedAt } : {}),
  };
}
/**
 * Records a tax authority verdict change (for example reconciliation_required → cleared) as its
 * own audit event, next to the generic provider_status_updated one written by the snapshot update.
 */
async function auditTaxVerdict(
  db: AsyncDb,
  actor: Actor,
  before: FinanceInvoice['status'],
  after: FinanceInvoice,
  source: 'report' | 'refresh',
) {
  if (before === after.status || !['cleared', 'rejected'].includes(after.status)) return;
  await audited(
    db,
    actor,
    'finance_invoice',
    after.id,
    after.status === 'cleared' ? 'tax_authority_cleared' : 'tax_authority_rejected',
    after.version,
    {
      from: before,
      to: after.status,
      source,
      ...(after.taxAuthorityStatus ? { wafeqStatus: after.taxAuthorityStatus } : {}),
    },
  );
}
/**
 * Wafeq's official PDF for an invoice: the encrypted cached copy when there is one, otherwise a
 * read-only GET of /invoices/{id}/download/, cached for next time.
 */
async function officialInvoicePdf(
  db: AsyncDb,
  ownerId: string,
  invoice: FinanceInvoice,
  client: WafeqProvider,
): Promise<Buffer> {
  const artifact = (
    await db.read<{ content_ciphertext: string }>(
      "SELECT content_ciphertext FROM finance_private_artifacts WHERE owner_id=? AND invoice_id=? AND artifact_type='pdf'",
      [ownerId, invoice.id],
    )
  )[0];
  if (artifact)
    return Buffer.from(
      decryptSensitive(artifact.content_ciphertext, `finance:artifact:${invoice.id}:pdf`),
      'base64',
    );
  if (!invoice.wafeqId) throw new ZatcaQrError('no_wafeq_invoice');
  const bytes = await client.getInvoicePdf(invoice.wafeqId);
  await db.execute(
    "INSERT INTO finance_private_artifacts(owner_id,invoice_id,artifact_type,content_ciphertext,created_at) VALUES(?,?,'pdf',?,?) ON CONFLICT(owner_id,invoice_id,artifact_type) DO NOTHING",
    [
      ownerId,
      invoice.id,
      encryptSensitive(bytes.toString('base64'), `finance:artifact:${invoice.id}:pdf`),
      now(),
    ],
  );
  return bytes;
}
/**
 * A cleared invoice without a QR takes the official one from Wafeq's PDF (GET only; nothing is
 * reported again; the verified PDF also refreshes the cached copy). The QR is stored only when it
 * decodes as a Phase 2 TLV whose invoice number, seller VAT number, total and VAT match this
 * invoice. Any failure leaves the invoice as it was and is returned as a notice code; it never
 * fails the surrounding sync or refresh.
 */
async function backfillOfficialQr(
  db: AsyncDb,
  actor: Actor,
  invoice: FinanceInvoice,
  client: WafeqProvider,
): Promise<{ invoice: FinanceInvoice; qrNotice?: string }> {
  if (!['cleared', 'reported'].includes(invoice.status) || invoice.qrCode || !invoice.wafeqId)
    return { invoice };
  let qr: string;
  try {
    // Always the current document from Wafeq (one GET), never a cached copy that may predate it.
    const pdf = await client.getInvoicePdf(invoice.wafeqId);
    qr = officialQrFromPdf(pdf, invoice).qr;
    await db.execute(
      "INSERT INTO finance_private_artifacts(owner_id,invoice_id,artifact_type,content_ciphertext,created_at) VALUES(?,?,'pdf',?,?) ON CONFLICT(owner_id,invoice_id,artifact_type) DO UPDATE SET content_ciphertext=excluded.content_ciphertext,created_at=excluded.created_at",
      [
        actor.id,
        invoice.id,
        encryptSensitive(pdf.toString('base64'), `finance:artifact:${invoice.id}:pdf`),
        now(),
      ],
    );
  } catch (error) {
    const code = error instanceof ZatcaQrError ? error.code : 'official_pdf_unavailable';
    console.warn(`Official QR not stored for invoice ${invoice.id} (${code})`);
    return { invoice, qrNotice: code };
  }
  const updated = await updateInvoiceSnapshot(db, actor, invoice, { qrCode: qr });
  await audited(db, actor, 'finance_invoice', invoice.id, 'official_qr_stored', updated.version, {
    source: 'wafeq_pdf_embedded_zatca_xml',
  });
  return { invoice: updated };
}
async function updateInvoiceSnapshot(
  db: AsyncDb,
  actor: Actor,
  current: FinanceInvoice,
  changes: Partial<FinanceInvoice>,
  providerId?: string,
  auditDetails: Record<string, string> = {},
) {
  const next = {
    ...current,
    ...changes,
    version: current.version + 1,
    wafeqId: providerId ?? current.wafeqId,
  };
  await db.transaction(async (tx) => {
    const result = await tx.execute(
      'UPDATE finance_invoices SET number=?,version=version+1,invoice_ciphertext=? WHERE owner_id=? AND id=? AND version=?',
      [
        next.number,
        encryptSensitive(JSON.stringify(next), `finance:invoice:${next.id}`),
        actor.id,
        next.id,
        current.version,
      ],
    );
    if (result.rowCount !== 1)
      throw fault(409, 'VERSION_CONFLICT', 'تغيرت الفاتورة أثناء المزامنة؛ أعد قراءة الحالة.');
    await audited(
      tx,
      actor,
      'finance_invoice',
      '' + next.id,
      'provider_status_updated',
      next.version,
      auditDetails,
    );
  });
  return next;
}
/**
 * Another invoice of the same customer with the same total that has already gone to Wafeq (or
 * started to), if any. Drafts and cancelled invoices never left the system and do not count.
 */
async function sentTwinInvoice(
  db: AsyncDb,
  ownerId: string,
  customerId: string,
  invoice: FinanceInvoice,
): Promise<{ id: string; number: string } | null> {
  const rows = await db.read<{ id: string; reserved: string | null }>(
    "SELECT i.id, o.id AS reserved FROM finance_invoices i JOIN finance_quotes q ON q.owner_id=i.owner_id AND q.id=i.quote_id LEFT JOIN finance_provider_operations o ON o.owner_id=i.owner_id AND o.resource_type='invoice' AND o.resource_id=i.id WHERE i.owner_id=? AND q.customer_id=? AND i.id<>?",
    [ownerId, customerId, invoice.id],
  );
  for (const row of rows) {
    const other = await readInvoice(db, ownerId, row.id);
    // A reserved send counts even while its snapshot still says draft.
    if (other.status === 'cancelled' || other.status === 'rejected') continue;
    if (other.status === 'draft' && !row.reserved) continue;
    if (other.totalHalalas === invoice.totalHalalas) return { id: other.id, number: other.number };
  }
  return null;
}
const DUPLICATE_BLOCKED = Symbol('duplicate invoice send blocked');
const invoiceCancelled = () =>
  fault(409, 'INVOICE_CANCELLED', 'الفاتورة ملغاة ولا يمكن إصدارها أو إرسالها.');
function sendErr(res: Response, error: unknown) {
  const e = error as { status?: number; code?: string; message?: string };
  res.status(e.status ?? 500).json({
    error: {
      code: e.code ?? 'INTERNAL_ERROR',
      message: e.status ? e.message : 'تعذر إكمال العملية.',
    },
  });
}
function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => {
    void handler(req, res).catch((e) => sendErr(res, e));
  };
}
export function audited(
  db: AsyncDb,
  actor: Actor,
  kind: string,
  id: string,
  action: string,
  version: number,
  details: Record<string, string> = {},
) {
  return db.execute(
    'INSERT INTO administration_events(id,resource_type,resource_id,actor_id,actor_role,action,reason,details_json,resource_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    [
      newId(),
      kind,
      id,
      actor.id,
      actor.role,
      action,
      'Finance preview action',
      JSON.stringify(details),
      version,
      now(),
    ],
  );
}
export function requireFinance(actor: Actor, access: FinanceAccessOptions) {
  actorOrThrow(actor);
  owner(actor, access);
}
export function idempotent<T>(
  db: AsyncDb,
  actor: Actor,
  action: string,
  key: string | undefined,
  payload: unknown,
  operation: (tx: AsyncDb) => Promise<{ marker: { type: string; id: string }; result: T }>,
  replay: (tx: AsyncDb, marker: { type: string; id: string }) => Promise<T>,
) {
  return coreIdempotent(db, actor, action, key, payload, replay, operation);
}

export function registerFinance(
  app: Express,
  { db, requireActor, privateMode = false, allowedActorId, createClient }: Options,
) {
  const access = { privateMode, allowedActorId };
  const clientFactory = createClient ?? ((apiKey: string) => new WafeqClient(apiKey));
  const auth = (req: Request) => requireActor(req);
  registerRoute(app, 'get', '/api/finance', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const ownerId = actor.id;
    const cRows = await db.read<CustomerRow>(
      'SELECT * FROM finance_customers WHERE owner_id=? ORDER BY created_at DESC',
      [ownerId],
    );
    const qRows = await db.read<QuoteRow>(
      'SELECT * FROM finance_quotes WHERE owner_id=? ORDER BY created_at DESC',
      [ownerId],
    );
    const iRows = await db.read<InvoiceRow>(
      'SELECT * FROM finance_invoices WHERE owner_id=? ORDER BY created_at DESC',
      [ownerId],
    );
    const customers = await Promise.all(cRows.map((r) => readCustomer(db, ownerId, r.id)));
    const quotes = await Promise.all(qRows.map((r) => readQuote(db, ownerId, r.id)));
    const invoices = await Promise.all(iRows.map((r) => readInvoice(db, ownerId, r.id)));
    const settings = await getSettings(db, ownerId, privateMode);
    const catalog = (
      await db.read<CatalogRow>(
        'SELECT * FROM finance_catalog_items WHERE owner_id=? ORDER BY created_at DESC',
        [ownerId],
      )
    ).map(catalogItem);
    const result: FinanceOverview = { customers, catalog, quotes, invoices, settings };
    res.json(result);
  });
  registerRoute(app, 'get', '/api/finance/settings', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    res.json({ settings: await getSettings(db, actor.id, privateMode) });
  });
  registerRoute(app, 'patch', '/api/finance/settings', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const b = requireRecord(req.body),
      version = versionValue(b.version),
      seller = sellerInput(b.seller);
    const revenueAccountId = optionalText(b.revenueAccountId, 120),
      standardTaxRateId = optionalText(b.standardTaxRateId, 120),
      zeroTaxRateId = optionalText(b.zeroTaxRateId, 120);
    const result = await idempotent<{ settings: FinanceSettings }>(
      db,
      actor,
      'finance.settings',
      req.get('idempotency-key'),
      { version, seller, revenueAccountId, standardTaxRateId, zeroTaxRateId },
      async (tx) => {
        const row = (
          await tx.read<{ version: number }>(
            'SELECT version FROM finance_settings WHERE owner_id=?',
            [actor.id],
          )
        )[0];
        if ((row?.version ?? 1) !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغيرت الإعدادات؛ حدّث الصفحة ثم أعد المحاولة.');
        const next = version + 1;
        const cipher = encryptSensitive(JSON.stringify(seller), `finance:seller:${actor.id}`);
        if (row) {
          const changed = await tx.execute(
            'UPDATE finance_settings SET version=?,seller_ciphertext=?,revenue_account_id=?,standard_tax_rate_id=?,zero_tax_rate_id=?,updated_at=? WHERE owner_id=? AND version=?',
            [
              next,
              cipher,
              revenueAccountId,
              standardTaxRateId,
              zeroTaxRateId,
              now(),
              actor.id,
              version,
            ],
          );
          if (changed.rowCount !== 1)
            throw fault(
              409,
              'VERSION_CONFLICT',
              'تغيرت الإعدادات أثناء الحفظ؛ حدّث الصفحة ثم أعد المحاولة.',
            );
        } else
          await tx.execute(
            'INSERT INTO finance_settings(owner_id,version,seller_ciphertext,revenue_account_id,standard_tax_rate_id,zero_tax_rate_id,updated_at) VALUES(?,?,?,?,?,?,?)',
            [actor.id, next, cipher, revenueAccountId, standardTaxRateId, zeroTaxRateId, now()],
          );
        await audited(tx, actor, 'finance_settings', actor.id, 'seller_updated', next);
        return {
          marker: { type: 'settings', id: actor.id },
          result: { settings: await getSettings(tx, actor.id, privateMode) },
        };
      },
      async (tx) => ({ settings: await getSettings(tx, actor.id, privateMode) }),
    );
    res.json(result);
  });
  registerRoute(app, 'post', '/api/finance/settings/api-key', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    if (!privateMode)
      throw fault(409, 'PRIVATE_FINANCE_REQUIRED', 'إعداد الربط متاح في النسخة الخاصة فقط.');
    const b = requireRecord(req.body),
      apiKey = text(b.apiKey, 2000);
    // Require the request key, but never persist a hash or payload for this secret-bearing route.
    if (!req.get('idempotency-key')?.trim())
      throw fault(400, 'IDEMPOTENCY_KEY_REQUIRED', 'أرسل مفتاح منع تكرار صالحًا.');
    const organization = await clientFactory(apiKey).getOrganization();
    const keyCipher = encryptSensitive(apiKey, `finance:api-key:${actor.id}`),
      orgCipher = encryptSensitive(
        JSON.stringify(organization),
        `finance:credential-organization:${actor.id}`,
      );
    await db.transaction(async (tx) => {
      const previous = (
        await tx.read<{ organization_ciphertext: string }>(
          'SELECT organization_ciphertext FROM finance_provider_credentials WHERE owner_id=?',
          [actor.id],
        )
      )[0];
      if (previous) {
        const current = safeJson<{ id: string; name: string }>(
          previous.organization_ciphertext,
          `finance:credential-organization:${actor.id}`,
        );
        if (current.id !== organization.id)
          throw fault(409, 'WAFEQ_ORGANIZATION_MISMATCH', 'المفتاح الجديد ينتمي إلى مؤسسة مختلفة.');
      }
      await tx.execute(
        'INSERT INTO finance_provider_credentials(owner_id,api_key_ciphertext,organization_ciphertext,updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET api_key_ciphertext=excluded.api_key_ciphertext,organization_ciphertext=excluded.organization_ciphertext,updated_at=excluded.updated_at',
        [actor.id, keyCipher, orgCipher, now()],
      );
      const s = (
        await tx.read<{
          version: number;
          seller_ciphertext: string;
          revenue_account_id: string;
          standard_tax_rate_id: string;
          zero_tax_rate_id: string;
        }>(
          'SELECT version,seller_ciphertext,revenue_account_id,standard_tax_rate_id,zero_tax_rate_id FROM finance_settings WHERE owner_id=?',
          [actor.id],
        )
      )[0];
      if (s)
        await tx.execute(
          'UPDATE finance_settings SET organization_ciphertext=?,updated_at=? WHERE owner_id=?',
          [
            encryptSensitive(JSON.stringify(organization), `finance:organization:${actor.id}`),
            now(),
            actor.id,
          ],
        );
      else
        await tx.execute(
          'INSERT INTO finance_settings(owner_id,version,seller_ciphertext,organization_ciphertext,updated_at) VALUES(?,1,?,?,?)',
          [
            actor.id,
            encryptSensitive(JSON.stringify(emptySeller()), `finance:seller:${actor.id}`),
            encryptSensitive(JSON.stringify(organization), `finance:organization:${actor.id}`),
            now(),
          ],
        );
      await audited(tx, actor, 'finance_settings', actor.id, 'provider_key_saved', s?.version ?? 1);
    });
    res.json({ settings: await getSettings(db, actor.id, privateMode) });
  });
  registerRoute(app, 'post', '/api/finance/settings/test', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const client = await storedClient(db, actor.id, clientFactory),
      organization = await client.getOrganization();
    const saved = (
      await db.read<{ organization_ciphertext: string }>(
        'SELECT organization_ciphertext FROM finance_provider_credentials WHERE owner_id=?',
        [actor.id],
      )
    )[0];
    if (!saved) throw fault(503, 'WAFEQ_NOT_CONNECTED', 'لم يتم إعداد اتصال وافق.');
    const bound = safeJson<{ id: string; name: string }>(
      saved.organization_ciphertext,
      `finance:credential-organization:${actor.id}`,
    );
    if (bound.id !== organization.id)
      throw fault(409, 'WAFEQ_ORGANIZATION_MISMATCH', 'المفتاح المحفوظ يشير إلى مؤسسة مختلفة.');
    res.json({ settings: await getSettings(db, actor.id, privateMode) });
  });
  // Moving the workspace to another Wafeq organization. Saving a key keeps refusing a different
  // organization; only this owner-only route does it, and only when the caller names the new
  // organization the key belongs to. Every local customer link points at the old organization,
  // so the links reset in the same transaction and each customer syncs again through
  // `/customers/:id/sync`, which looks its contact up by external id before creating it.
  registerRoute(app, 'post', '/api/finance/settings/switch-organization', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    if (!privateMode)
      throw fault(409, 'PRIVATE_FINANCE_REQUIRED', 'إعداد الربط متاح في النسخة الخاصة فقط.');
    const b = requireRecord(req.body),
      apiKey = text(b.apiKey, 2000),
      confirmed = typeof b.confirmOrganizationId === 'string' ? b.confirmOrganizationId.trim() : '';
    // Like the key route: the request key is required but never stored with this secret payload.
    if (!req.get('idempotency-key')?.trim())
      throw fault(400, 'IDEMPOTENCY_KEY_REQUIRED', 'أرسل مفتاح منع تكرار صالحًا.');
    const organization = await clientFactory(apiKey).getOrganization();
    const boundOrganization = async (tx: AsyncDb) => {
      const row = (
        await tx.read<{ organization_ciphertext: string }>(
          'SELECT organization_ciphertext FROM finance_provider_credentials WHERE owner_id=?',
          [actor.id],
        )
      )[0];
      if (!row)
        throw fault(
          409,
          'WAFEQ_NOT_CONNECTED',
          'لا يوجد ربط سابق بوافق؛ احفظ المفتاح من «الاتصال بوافق» مباشرة.',
        );
      return safeJson<{ id: string; name: string }>(
        row.organization_ciphertext,
        `finance:credential-organization:${actor.id}`,
      );
    };
    const previous = await boundOrganization(db);
    if (previous.id === organization.id)
      throw fault(
        409,
        'WAFEQ_SAME_ORGANIZATION',
        'المفتاح يتبع المؤسسة المرتبطة نفسها؛ استخدم «حفظ المفتاح» لتحديثه.',
      );
    if (confirmed !== organization.id) {
      res.status(409).json({
        error: {
          code: 'WAFEQ_SWITCH_CONFIRMATION_REQUIRED',
          message: `المفتاح يتبع مؤسسة أخرى في وافق (${organization.name}). أكّد معرّفها للانتقال إليها.`,
        },
        switch: { from: previous, to: organization },
      });
      return;
    }
    const result = await db.transaction(async (tx) => {
      // Re-read under the transaction so a concurrent save or switch cannot be overwritten.
      const current = await boundOrganization(tx);
      if (current.id !== previous.id)
        throw fault(
          409,
          'VERSION_CONFLICT',
          'تغير ربط وافق أثناء الطلب؛ حدّث الصفحة ثم أعد المحاولة.',
        );
      // Documents already sent to the old organization stay there; moving would orphan them.
      const invoiceOperations = await tx.read<{ n: number | string }>(
        "SELECT COUNT(*) AS n FROM finance_provider_operations WHERE owner_id=? AND resource_type<>'customer'",
        [actor.id],
      );
      const invoiceRows = await tx.read<InvoiceRow>(
        'SELECT * FROM finance_invoices WHERE owner_id=?',
        [actor.id],
      );
      const sentInvoices = invoiceRows.filter((row) => {
        const invoice = safeJson<FinanceInvoice>(
          row.invoice_ciphertext,
          `finance:invoice:${row.id}`,
        );
        return (
          !!invoice.wafeqId ||
          (invoice.zatcaStatus !== undefined && invoice.zatcaStatus !== 'not_submitted')
        );
      }).length;
      if (Number(invoiceOperations[0]?.n ?? 0) > 0 || sentInvoices > 0)
        throw fault(
          409,
          'WAFEQ_SWITCH_BLOCKED',
          'توجد فواتير أُرسلت إلى مؤسسة وافق الحالية؛ لا يمكن الانتقال دون معالجتها.',
        );
      const at = now();
      const busy = await tx.read<{ n: number | string }>(
        "SELECT COUNT(*) AS n FROM finance_provider_operations WHERE owner_id=? AND resource_type='customer' AND state='in_flight' AND lease_until IS NOT NULL AND lease_until>?",
        [actor.id, at],
      );
      if (Number(busy[0]?.n ?? 0) > 0)
        throw fault(
          409,
          'WAFEQ_SYNC_IN_PROGRESS',
          'توجد مزامنة جارية؛ انتظر اكتمالها ثم أعد المحاولة.',
        );
      const customers = await tx.read<CustomerRow>(
        'SELECT * FROM finance_customers WHERE owner_id=? ORDER BY created_at',
        [actor.id],
      );
      for (const row of customers) {
        // The snapshot holds only the customer's own details; drop any provider fields an older
        // record might carry so the columns stay the single source of the link.
        const snapshot = safeJson<Record<string, unknown>>(
          row.customer_ciphertext,
          `finance:customer:${row.id}`,
        );
        delete snapshot.wafeqId;
        delete snapshot.syncStatus;
        delete snapshot.syncMessage;
        const changed = await tx.execute(
          "UPDATE finance_customers SET version=?,customer_ciphertext=?,updated_at=?,wafeq_id=NULL,sync_status='not_synced',sync_message=NULL WHERE owner_id=? AND id=? AND version=?",
          [
            row.version + 1,
            encryptSensitive(JSON.stringify(snapshot), `finance:customer:${row.id}`),
            at,
            actor.id,
            row.id,
            row.version,
          ],
        );
        if (changed.rowCount !== 1)
          throw fault(409, 'VERSION_CONFLICT', 'تغير أحد العملاء أثناء الانتقال؛ أعد المحاولة.');
        await audited(
          tx,
          actor,
          'finance_customer',
          row.id,
          'provider_link_reset',
          row.version + 1,
        );
      }
      const cleared = await tx.execute(
        "DELETE FROM finance_provider_operations WHERE owner_id=? AND resource_type='customer'",
        [actor.id],
      );
      await tx.execute(
        'UPDATE finance_provider_credentials SET api_key_ciphertext=?,organization_ciphertext=?,updated_at=? WHERE owner_id=?',
        [
          encryptSensitive(apiKey, `finance:api-key:${actor.id}`),
          encryptSensitive(
            JSON.stringify(organization),
            `finance:credential-organization:${actor.id}`,
          ),
          at,
          actor.id,
        ],
      );
      // Account and tax-rate ids belong to the old organization; they must be chosen again.
      const settingsRow = (
        await tx.read<{ version: number }>(
          'SELECT version FROM finance_settings WHERE owner_id=?',
          [actor.id],
        )
      )[0];
      const organizationCipher = encryptSensitive(
        JSON.stringify(organization),
        `finance:organization:${actor.id}`,
      );
      if (settingsRow)
        await tx.execute(
          "UPDATE finance_settings SET version=version+1,organization_ciphertext=?,revenue_account_id='',standard_tax_rate_id='',zero_tax_rate_id='',updated_at=? WHERE owner_id=?",
          [organizationCipher, at, actor.id],
        );
      else
        await tx.execute(
          'INSERT INTO finance_settings(owner_id,version,seller_ciphertext,organization_ciphertext,updated_at) VALUES(?,1,?,?,?)',
          [
            actor.id,
            encryptSensitive(JSON.stringify(emptySeller()), `finance:seller:${actor.id}`),
            organizationCipher,
            at,
          ],
        );
      const reset = { customers: customers.length, operations: cleared.rowCount ?? 0 };
      await tx.execute(
        'INSERT INTO administration_events(id,resource_type,resource_id,actor_id,actor_role,action,reason,details_json,resource_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          newId(),
          'finance_settings',
          actor.id,
          actor.id,
          actor.role,
          'provider_organization_switched',
          'Wafeq organization switch confirmed by the finance owner',
          JSON.stringify({ from: current.id, to: organization.id, ...reset }),
          (settingsRow?.version ?? 0) + 1,
          at,
        ],
      );
      return reset;
    });
    res.json({
      settings: await getSettings(db, actor.id, privateMode),
      organization,
      reset: result,
    });
  });
  registerRoute(app, 'post', '/api/finance/customers', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const input = customerInput(req.body);
    const customer = await idempotent<{ id: string }>(
      db,
      actor,
      'finance.customer.create',
      req.get('idempotency-key'),
      input,
      async (tx) => {
        const id = newId(),
          createdAt = now(),
          cipher = encryptSensitive(JSON.stringify(input), `finance:customer:${id}`);
        await tx.execute(
          'INSERT INTO finance_customers(id,owner_id,version,customer_ciphertext,created_at,updated_at) VALUES(?,?,1,?,?,?)',
          [id, actor.id, cipher, createdAt, createdAt],
        );
        await audited(tx, actor, 'finance_customer', id, 'created', 1);
        return { marker: { type: 'customer', id }, result: { id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.status(201).json({ customer: await readCustomer(db, actor.id, customer.id) });
  });
  registerRoute(app, 'patch', '/api/finance/customers/:id', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const b = requireRecord(req.body),
      version = versionValue(b.version),
      input = customerInput(b);
    const saved = await idempotent<{ id: string }>(
      db,
      actor,
      `finance.customer.update:${routeId(req.params.id)}`,
      req.get('idempotency-key'),
      { version, input },
      async (tx) => {
        const row = (
          await tx.read<CustomerRow>('SELECT * FROM finance_customers WHERE owner_id=? AND id=?', [
            actor.id,
            routeId(req.params.id),
          ])
        )[0];
        if (!row) throw fault(404, 'CUSTOMER_NOT_FOUND', 'العميل غير موجود.');
        if (row.sync_status === 'synced')
          throw fault(
            409,
            'SYNCED_CUSTOMER_IMMUTABLE',
            'لا يمكن تعديل العميل بعد مزامنته مع وافق.',
          );
        const operation = (
          await tx.read<{ state: string }>(
            "SELECT state FROM finance_provider_operations WHERE owner_id=? AND resource_type='customer' AND resource_id=?",
            [actor.id, row.id],
          )
        )[0];
        if (operation)
          throw fault(
            409,
            'CUSTOMER_SYNC_UNCERTAIN',
            'تعذر حسم حالة العميل في وافق؛ أكمل المصالحة قبل تعديل بياناته.',
          );
        if (row.version !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغير العميل؛ حدّث الصفحة ثم أعد المحاولة.');
        const next = version + 1;
        const cipher = encryptSensitive(JSON.stringify(input), `finance:customer:${row.id}`);
        const changed = await tx.execute(
          'UPDATE finance_customers SET version=?,customer_ciphertext=?,updated_at=? WHERE owner_id=? AND id=? AND version=?',
          [next, cipher, now(), actor.id, row.id, version],
        );
        if (changed.rowCount !== 1)
          throw fault(409, 'VERSION_CONFLICT', 'تغير العميل؛ حدّث الصفحة ثم أعد المحاولة.');
        await audited(tx, actor, 'finance_customer', row.id, 'updated', next);
        return { marker: { type: 'customer', id: row.id }, result: { id: row.id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.json({ customer: await readCustomer(db, actor.id, saved.id) });
  });
  // Import of the customers already saved in Wafeq. Both routes only read from the provider.
  // A contact is treated as already present when a local customer is linked to it, was the source
  // of it, or shares its VAT number or exact name.
  // Which Wafeq contacts the saved customers already cover. Read again inside the import
  // transaction and extended as rows are inserted, so one request cannot add the same name or
  // VAT number twice.
  const saudi = (country: string) => !country || /^(sa|sau|saudi arabia)$/i.test(country);
  /** ISO alpha-2 code of a provider country, or null when it cannot be read as one. */
  const countryCode = (country: string) =>
    saudi(country)
      ? 'SA'
      : /^[a-z]{2}$/i.test(country.trim())
        ? country.trim().toUpperCase()
        : null;
  const localCoverage = async (reader: AsyncDb, ownerId: string) => {
    const rows = await reader.read<CustomerRow>(
      'SELECT * FROM finance_customers WHERE owner_id=?',
      [ownerId],
    );
    const linked = new Set<string>(),
      ids = new Set<string>(),
      vats = new Set<string>(),
      names = new Set<string>();
    const key = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase();
    for (const row of rows) {
      const saved = safeJson<FinanceCustomerInput>(
        row.customer_ciphertext,
        `finance:customer:${row.id}`,
      );
      ids.add(row.id);
      if (row.wafeq_id) linked.add(row.wafeq_id);
      if (saved.vatNumber) vats.add(saved.vatNumber);
      names.add(key(saved.name));
    }
    return {
      has: (contact: WafeqContact) =>
        linked.has(contact.id) ||
        ids.has(contact.externalId) ||
        (!!contact.vatNumber && vats.has(contact.vatNumber)) ||
        names.has(key(contact.name)),
      add: (contact: WafeqContact) => {
        linked.add(contact.id);
        if (contact.vatNumber) vats.add(contact.vatNumber);
        names.add(key(contact.name));
      },
    };
  };
  const wafeqCandidates = async (ownerId: string) => {
    const client = await storedClient(db, ownerId, clientFactory);
    let contacts: WafeqContact[];
    try {
      contacts = await client.listCustomers();
    } catch (error) {
      const code = error instanceof WafeqApiError ? error.code : 'provider_unavailable';
      throw fault(503, 'WAFEQ_UNAVAILABLE', `تعذرت قراءة العملاء من وافق (${code}).`);
    }
    const seen = new Set<string>();
    const covered = await localCoverage(db, ownerId);
    return contacts
      .filter((c) => !seen.has(c.id) && seen.add(c.id))
      .map((contact) => ({
        contact,
        status: (!countryCode(contact.country)
          ? 'unsupported'
          : covered.has(contact)
            ? 'exists'
            : 'new') as WafeqImportCandidate['status'],
      }));
  };
  registerRoute(app, 'get', '/api/finance/wafeq/customers', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const contacts: WafeqImportCandidate[] = (await wafeqCandidates(actor.id)).map(
      ({ contact, status }) => ({
        id: contact.id,
        name: contact.name,
        vatNumber: contact.vatNumber,
        email: contact.email,
        city: contact.address.city,
        status,
      }),
    );
    res.set('cache-control', 'private, no-store').json({ contacts });
  });
  registerRoute(app, 'post', '/api/finance/wafeq/customers/import', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const body = requireRecord(req.body);
    if (
      !Array.isArray(body.ids) ||
      body.ids.length < 1 ||
      body.ids.length > 5000 ||
      body.ids.some((id) => typeof id !== 'string' || !id || id.length > 255)
    )
      throw fault(400, 'INVALID_INPUT', 'اختر عميلًا واحدًا على الأقل للاستيراد.');
    const wanted = new Set(body.ids as string[]);
    // The data comes from Wafeq again here, never from the browser, and before the transaction
    // so that no provider call is made while it is open.
    const chosen = (await wafeqCandidates(actor.id)).filter((c) => wanted.has(c.contact.id));
    const result = await idempotent<{ imported: number; skipped: number }>(
      db,
      actor,
      'finance.customer.import-wafeq',
      req.get('idempotency-key'),
      { ids: [...wanted].sort() },
      async (tx) => {
        let imported = 0;
        const covered = await localCoverage(tx, actor.id);
        for (const { contact, status } of chosen) {
          if (status !== 'new' || covered.has(contact)) continue;
          covered.add(contact);
          const id = newId(),
            createdAt = now();
          const input: FinanceCustomerInput = {
            name: contact.name,
            email: contact.email,
            vatNumber: contact.vatNumber,
            address: {
              line: contact.address.line,
              city: contact.address.city,
              postalCode: contact.address.postalCode,
              country: countryCode(contact.country) ?? 'SA',
              ...(contact.address.district ? { district: contact.address.district } : {}),
              ...(contact.address.buildingNumber
                ? { buildingNumber: contact.address.buildingNumber }
                : {}),
              ...(contact.address.additionalNumber
                ? { additionalNumber: contact.address.additionalNumber }
                : {}),
            },
            type: 'business',
            ...(countryCode(contact.country) === 'SA' ? {} : { language: 'en' as const }),
            ...(contact.nameEnglish ? { nameEnglish: contact.nameEnglish } : {}),
            ...(contact.phone ? { phone: contact.phone } : {}),
          };
          await tx.execute(
            "INSERT INTO finance_customers(id,owner_id,version,customer_ciphertext,created_at,updated_at,wafeq_id,sync_status) VALUES(?,?,1,?,?,?,?,'synced')",
            [
              id,
              actor.id,
              encryptSensitive(JSON.stringify(input), `finance:customer:${id}`),
              createdAt,
              createdAt,
              contact.id,
            ],
          );
          await audited(tx, actor, 'finance_customer', id, 'imported_from_wafeq', 1);
          imported++;
        }
        const counts = { imported, skipped: wanted.size - imported };
        return { marker: { type: 'customer_import', id: JSON.stringify(counts) }, result: counts };
      },
      async (_tx, m) => JSON.parse(m.id) as { imported: number; skipped: number },
    );
    res.status(201).json(result);
  });
  registerRoute(app, 'post', '/api/finance/customers/:id/sync', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      body = requireRecord(req.body),
      version = versionValue(body.version);
    if (!req.get('idempotency-key')?.trim())
      throw fault(400, 'IDEMPOTENCY_KEY_REQUIRED', 'أرسل مفتاح منع تكرار صالحًا.');
    const initial = (
      await db.read<CustomerRow>('SELECT * FROM finance_customers WHERE owner_id=? AND id=?', [
        actor.id,
        id,
      ])
    )[0];
    if (!initial) throw fault(404, 'CUSTOMER_NOT_FOUND', 'العميل غير موجود.');
    if (initial.sync_status === 'synced' && initial.wafeq_id) {
      res.json({ customer: await readCustomer(db, actor.id, id) });
      return;
    }
    const priorOperation = (
      await db.read<OperationRow>(
        "SELECT id,idempotency_key,report_idempotency_key,state,provider_id FROM finance_provider_operations WHERE owner_id=? AND resource_type='customer' AND resource_id=?",
        [actor.id, id],
      )
    )[0];
    if (priorOperation?.state === 'complete' && priorOperation.provider_id) {
      const customer = await setCustomerSync(
        db,
        actor,
        initial,
        priorOperation.provider_id,
        'synced',
      );
      res.json({ customer });
      return;
    }
    if (!priorOperation && initial.version !== version)
      throw fault(409, 'VERSION_CONFLICT', 'تغير العميل؛ حدّث الصفحة ثم أعد المحاولة.');
    const client = await storedClient(db, actor.id, createClient);
    // Claim the customer's version in the same transaction that records the operation, so an
    // edit committed after `initial` was read cannot be sent or marked synced from a stale copy.
    const operation = await reserveOperation(db, actor.id, 'customer', id, async (tx) => {
      const claimed = await tx.execute(
        'UPDATE finance_customers SET version=version+1,updated_at=? WHERE owner_id=? AND id=? AND version=?',
        [now(), actor.id, id, initial.version],
      );
      if (claimed.rowCount !== 1)
        throw fault(409, 'VERSION_CONFLICT', 'تغير العميل؛ حدّث الصفحة ثم أعد المحاولة.');
    });
    const reserved = (
      await db.read<CustomerRow>('SELECT * FROM finance_customers WHERE owner_id=? AND id=?', [
        actor.id,
        id,
      ])
    )[0];
    const input = safeJson<FinanceCustomerInput>(
      reserved.customer_ciphertext,
      `finance:customer:${id}`,
    );
    let created: { id: string };
    try {
      const found = await client.findCustomerByExternalId(id);
      created = found ?? (await client.createCustomer(input, id, operation.idempotency_key));
    } catch (error) {
      const safe = providerFailure(error);
      // A definite rejection (Wafeq answered 4xx, e.g. a field failed validation) created
      // nothing, so the next attempt gets a fresh idempotency key: Wafeq may otherwise replay the
      // stored rejection for the old key even after the payload is fixed. Timeouts, 5xx, 409 and
      // 429 stay uncertain and keep the key, and every retry looks the contact up first.
      const rejected =
        error instanceof WafeqApiError &&
        error.status !== null &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 409, 425, 429].includes(error.status);
      await db.execute(
        rejected
          ? "UPDATE finance_provider_operations SET state='reconciliation_required',idempotency_key=?,lease_until=NULL,updated_at=? WHERE owner_id=? AND id=?"
          : "UPDATE finance_provider_operations SET state='reconciliation_required',lease_until=NULL,updated_at=? WHERE owner_id=? AND id=?",
        rejected ? [newId(), now(), actor.id, operation.id] : [now(), actor.id, operation.id],
      );
      const customer = await setCustomerSync(
        db,
        actor,
        reserved,
        reserved.wafeq_id,
        'error',
        safe.syncMessage,
      );
      res.status(503).json({
        error: {
          code: 'WAFEQ_SYNC_UNCERTAIN',
          message: 'تعذر تأكيد مزامنة العميل؛ أعد المحاولة للتحقق من وافق.',
        },
        customer,
      });
      return;
    }
    await db.execute(
      "UPDATE finance_provider_operations SET state='complete',provider_id=?,lease_until=NULL,updated_at=? WHERE owner_id=? AND id=?",
      [created.id, now(), actor.id, operation.id],
    );
    const customer = await setCustomerSync(db, actor, reserved, created.id, 'synced');
    res.json({ customer });
  });
  registerRoute(app, 'post', '/api/finance/catalog', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const input = catalogInput(req.body);
    const item = await idempotent<{ id: string }>(
      db,
      actor,
      'finance.catalog.create',
      req.get('idempotency-key'),
      input,
      async (tx) => {
        const id = newId(),
          createdAt = now();
        await tx.execute(
          'INSERT INTO finance_catalog_items(id,owner_id,version,description,unit_price,tax_rate_bps,tax_reason,active,created_at,updated_at) VALUES(?,?,1,?,?,?,?,1,?,?)',
          [
            id,
            actor.id,
            input.description,
            input.unitPrice,
            input.taxRateBps,
            input.taxReason,
            createdAt,
            createdAt,
          ],
        );
        await audited(tx, actor, 'finance_catalog_item', id, 'created', 1);
        return { marker: { type: 'catalog_item', id }, result: { id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.status(201).json({ item: await readCatalogItem(db, actor.id, item.id) });
  });
  registerRoute(app, 'patch', '/api/finance/catalog/:id', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const b = requireRecord(req.body),
      version = versionValue(b.version),
      input = catalogInput(b);
    if (typeof b.active !== 'boolean')
      throw fault(400, 'INVALID_ACTIVE', 'حدد إن كان البند متاحًا للإدراج.');
    const active = b.active;
    const saved = await idempotent<{ id: string }>(
      db,
      actor,
      `finance.catalog.update:${routeId(req.params.id)}`,
      req.get('idempotency-key'),
      { version, input, active },
      async (tx) => {
        const current = await readCatalogItem(tx, actor.id, routeId(req.params.id));
        if (current.version !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغير البند؛ حدّث الصفحة ثم أعد المحاولة.');
        const next = version + 1;
        await tx.execute(
          'UPDATE finance_catalog_items SET version=?,description=?,unit_price=?,tax_rate_bps=?,tax_reason=?,active=?,updated_at=? WHERE owner_id=? AND id=? AND version=?',
          [
            next,
            input.description,
            input.unitPrice,
            input.taxRateBps,
            input.taxReason,
            active ? 1 : 0,
            now(),
            actor.id,
            current.id,
            version,
          ],
        );
        await audited(
          tx,
          actor,
          'finance_catalog_item',
          current.id,
          current.active && !active ? 'archived' : 'updated',
          next,
        );
        return { marker: { type: 'catalog_item', id: current.id }, result: { id: current.id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.json({ item: await readCatalogItem(db, actor.id, saved.id) });
  });
  registerRoute(app, 'post', '/api/finance/quotes', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const input = quoteInput(req.body);
    const quote = await idempotent<{ id: string }>(
      db,
      actor,
      'finance.quote.create',
      req.get('idempotency-key'),
      input,
      async (tx) => {
        const customer = await readCustomer(tx, actor.id, input.customerId);
        const seller = await getSettings(tx, actor.id, privateMode).then((x) => x.seller);
        const lines = quoteLines(input),
          totals = amounts(lines),
          id = newId(),
          createdAt = now(),
          number = await nextNumber(tx, actor.id, 'quotes', 'HR-Q');
        const snapshot: FinanceQuote = {
          ...input,
          documentType: input.documentType ?? 'standard',
          language: input.language ?? customer.language ?? 'ar',
          id,
          number,
          version: 1,
          status: 'draft',
          currency: 'SAR',
          customer: customerSnapshot(customer),
          seller,
          lines,
          ...totals,
          invoiceId: null,
          createdAt,
        };
        await tx.execute(
          'INSERT INTO finance_quotes(id,owner_id,customer_id,number,version,status,quote_ciphertext,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?,?)',
          [
            id,
            actor.id,
            customer.id,
            number,
            'draft',
            encryptSensitive(JSON.stringify(snapshot), `finance:quote:${id}`),
            createdAt,
            createdAt,
          ],
        );
        await audited(tx, actor, 'finance_quote', id, 'created', 1);
        return { marker: { type: 'quote', id }, result: { id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.status(201).json({ quote: await readQuote(db, actor.id, quote.id) });
  });
  registerRoute(app, 'patch', '/api/finance/quotes/:id', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const b = requireRecord(req.body),
      version = versionValue(b.version),
      input = quoteInput(b);
    const saved = await idempotent<{ id: string }>(
      db,
      actor,
      `finance.quote.update:${routeId(req.params.id)}`,
      req.get('idempotency-key'),
      { version, input },
      async (tx) => {
        const row = (
          await tx.read<QuoteRow>('SELECT * FROM finance_quotes WHERE owner_id=? AND id=?', [
            actor.id,
            routeId(req.params.id),
          ])
        )[0];
        if (!row) throw fault(404, 'QUOTE_NOT_FOUND', 'عرض السعر غير موجود.');
        if (row.status !== 'draft')
          throw fault(409, 'QUOTE_IMMUTABLE', 'لا يمكن تعديل عرض السعر بعد تحويله.');
        if (quoteCancelled(row))
          throw fault(409, 'QUOTE_CANCELLED', 'عرض السعر ملغي ولا يمكن تعديله.');
        if (row.version !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغير عرض السعر؛ حدّث الصفحة ثم أعد المحاولة.');
        const customer = await readCustomer(tx, actor.id, input.customerId);
        const seller = (await getSettings(tx, actor.id, privateMode)).seller;
        const lines = quoteLines(input),
          totals = amounts(lines),
          next = version + 1;
        const snapshot: FinanceQuote = {
          ...input,
          documentType: input.documentType ?? 'standard',
          language: input.language ?? customer.language ?? 'ar',
          id: row.id,
          number: row.number,
          version: next,
          status: 'draft',
          currency: 'SAR',
          customer: customerSnapshot(customer),
          seller,
          lines,
          ...totals,
          invoiceId: null,
          createdAt: row.created_at,
        };
        await tx.execute(
          "UPDATE finance_quotes SET customer_id=?,version=?,quote_ciphertext=?,updated_at=? WHERE owner_id=? AND id=? AND version=? AND status='draft'",
          [
            customer.id,
            next,
            encryptSensitive(JSON.stringify(snapshot), `finance:quote:${row.id}`),
            now(),
            actor.id,
            row.id,
            version,
          ],
        );
        await audited(tx, actor, 'finance_quote', row.id, 'updated', next);
        return { marker: { type: 'quote', id: row.id }, result: { id: row.id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.json({ quote: await readQuote(db, actor.id, saved.id) });
  });
  registerRoute(app, 'post', '/api/finance/quotes/:id/convert', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const b = requireRecord(req.body),
      version = versionValue(b.version),
      issueDate = dateValue(b.issueDate),
      dueDate = dateValue(b.dueDate),
      requestedType = b.invoiceType,
      purchaseOrder = optionalText(b.purchaseOrder, 120);
    if (
      requestedType !== undefined &&
      requestedType !== 'standard' &&
      requestedType !== 'simplified'
    )
      throw fault(400, 'INVALID_INVOICE_TYPE', 'نوع الفاتورة غير صالح.');
    if (dueDate < issueDate)
      throw fault(400, 'INVALID_DATE_RANGE', 'تاريخ الاستحقاق يسبق تاريخ الإصدار.');
    const invoice = await idempotent<{ id: string }>(
      db,
      actor,
      `finance.quote.convert:${routeId(req.params.id)}`,
      req.get('idempotency-key'),
      { version, issueDate, dueDate, invoiceType: requestedType, purchaseOrder },
      async (tx) => {
        const row = (
          await tx.read<QuoteRow>('SELECT * FROM finance_quotes WHERE owner_id=? AND id=?', [
            actor.id,
            routeId(req.params.id),
          ])
        )[0];
        if (!row) throw fault(404, 'QUOTE_NOT_FOUND', 'عرض السعر غير موجود.');
        const prior = (
          await tx.read<InvoiceRow>(
            'SELECT * FROM finance_invoices WHERE owner_id=? AND quote_id=?',
            [actor.id, row.id],
          )
        )[0];
        if (prior) return { marker: { type: 'invoice', id: prior.id }, result: { id: prior.id } };
        if (row.status !== 'draft')
          throw fault(409, 'QUOTE_IMMUTABLE', 'عرض السعر غير قابل للتحويل مرة أخرى.');
        if (quoteCancelled(row))
          throw fault(409, 'QUOTE_CANCELLED', 'عرض السعر ملغي ولا يمكن تحويله إلى فاتورة.');
        if (row.version !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغير عرض السعر؛ حدّث الصفحة ثم أعد المحاولة.');
        const q = await readQuote(tx, actor.id, row.id);
        // The invoice type is fixed when the quote is prepared, so its line taxes already match.
        const invoiceType = q.documentType === 'simplified' ? 'simplified' : 'standard';
        if (requestedType !== undefined && requestedType !== invoiceType)
          throw fault(
            409,
            'INVOICE_TYPE_MISMATCH',
            'نوع الفاتورة يُحدد في عرض السعر؛ عدّل العرض لتغييره.',
          );
        const currentCustomer = await readCustomer(tx, actor.id, q.customerId);
        if (JSON.stringify(customerSnapshot(currentCustomer)) !== JSON.stringify(q.customer))
          throw fault(
            409,
            'QUOTE_SNAPSHOT_STALE',
            'تغيرت بيانات العميل؛ حدّث عرض السعر قبل تحويله.',
          );
        const currentSeller = (await getSettings(tx, actor.id, privateMode)).seller;
        if (JSON.stringify(currentSeller) !== JSON.stringify(q.seller))
          throw fault(
            409,
            'SELLER_SNAPSHOT_STALE',
            'تغيرت بيانات البائع؛ حدّث عرض السعر قبل تحويله.',
          );
        const id = newId(),
          createdAt = now(),
          next = version + 1,
          invoiceSequence = await nextNumber(tx, actor.id, 'invoices', 'HR-INV');
        const snapshot: FinanceInvoice = {
          id,
          number: invoiceSequence,
          quoteId: row.id,
          quoteNumber: row.number,
          title: q.title,
          version: 1,
          issueDate,
          dueDate,
          status: 'draft',
          invoiceType,
          documentType: q.documentType,
          ...(q.language ? { language: q.language } : {}),
          ...(purchaseOrder ? { purchaseOrder } : {}),
          currency: 'SAR',
          customer: q.customer,
          seller: q.seller,
          lines: q.lines,
          notes: q.notes,
          subtotalHalalas: q.subtotalHalalas,
          taxHalalas: q.taxHalalas,
          totalHalalas: q.totalHalalas,
          wafeqId: null,
          zatcaStatus: 'not_submitted',
          qrCode: null,
          canDownload: false,
          canDownloadXml: false,
          createdAt,
        };
        await tx.execute(
          'INSERT INTO finance_invoices(id,owner_id,quote_id,number,version,invoice_ciphertext,created_at) VALUES(?,?,?,?,1,?,?)',
          [
            id,
            actor.id,
            row.id,
            snapshot.number,
            encryptSensitive(JSON.stringify(snapshot), `finance:invoice:${id}`),
            createdAt,
          ],
        );
        const converted = { ...q, status: 'converted' as const, version: next, invoiceId: id };
        await tx.execute(
          "UPDATE finance_quotes SET status='converted',invoice_id=?,version=?,quote_ciphertext=?,updated_at=? WHERE owner_id=? AND id=? AND version=? AND status='draft'",
          [
            id,
            next,
            encryptSensitive(JSON.stringify(converted), `finance:quote:${row.id}`),
            createdAt,
            actor.id,
            row.id,
            version,
          ],
        );
        await audited(tx, actor, 'finance_invoice', id, 'draft_created', 1);
        return { marker: { type: 'invoice', id }, result: { id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.status(201).json({ invoice: await readInvoice(db, actor.id, invoice.id) });
  });
  registerRoute(app, 'post', '/api/finance/quotes/:id/cancel', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      version = versionValue(requireRecord(req.body).version);
    await idempotent<{ id: string }>(
      db,
      actor,
      `finance.quote.cancel:${id}`,
      req.get('idempotency-key'),
      { version },
      async (tx) => {
        const row = (
          await tx.read<QuoteRow>('SELECT * FROM finance_quotes WHERE owner_id=? AND id=?', [
            actor.id,
            id,
          ])
        )[0];
        if (!row) throw fault(404, 'QUOTE_NOT_FOUND', 'عرض السعر غير موجود.');
        const quote = await readQuote(tx, actor.id, id);
        if (quote.status === 'cancelled') return { marker: { type: 'quote', id }, result: { id } };
        if (row.status !== 'draft')
          throw fault(
            409,
            'QUOTE_IMMUTABLE',
            'عرض السعر تحوّل إلى فاتورة؛ ألغِ مسودة الفاتورة بدلًا منه.',
          );
        if (row.version !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغير عرض السعر؛ حدّث الصفحة ثم أعد المحاولة.');
        const next = version + 1;
        const cancelled: FinanceQuote = {
          ...quote,
          status: 'cancelled',
          version: next,
          cancelledAt: now(),
        };
        const result = await tx.execute(
          "UPDATE finance_quotes SET version=?,quote_ciphertext=?,updated_at=? WHERE owner_id=? AND id=? AND version=? AND status='draft'",
          [
            next,
            encryptSensitive(JSON.stringify(cancelled), `finance:quote:${id}`),
            now(),
            actor.id,
            id,
            version,
          ],
        );
        if (result.rowCount !== 1)
          throw fault(409, 'VERSION_CONFLICT', 'تغير عرض السعر؛ حدّث الصفحة ثم أعد المحاولة.');
        await audited(tx, actor, 'finance_quote', id, 'cancelled', next);
        return { marker: { type: 'quote', id }, result: { id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.json({ quote: await readQuote(db, actor.id, id) });
  });
  registerRoute(app, 'post', '/api/finance/invoices/:id/cancel', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      version = versionValue(requireRecord(req.body).version);
    await idempotent<{ id: string }>(
      db,
      actor,
      `finance.invoice.cancel:${id}`,
      req.get('idempotency-key'),
      { version },
      async (tx) => {
        const invoice = await readInvoice(tx, actor.id, id);
        if (invoice.status === 'cancelled')
          return { marker: { type: 'invoice', id }, result: { id } };
        // Only a draft that never left the system: once a send was reserved, the provider may hold it.
        const sent = (
          await tx.read<{ id: string }>(
            "SELECT id FROM finance_provider_operations WHERE owner_id=? AND resource_type='invoice' AND resource_id=?",
            [actor.id, id],
          )
        )[0];
        if (invoice.status !== 'draft' || invoice.wafeqId || sent)
          throw fault(
            409,
            'INVOICE_NOT_CANCELLABLE',
            'لا تُلغى من هنا إلا مسودة الفاتورة التي لم تُرسل إلى وافق.',
          );
        if (invoice.version !== version)
          throw fault(409, 'VERSION_CONFLICT', 'تغيرت الفاتورة؛ حدّث الصفحة ثم أعد المحاولة.');
        const cancelled: FinanceInvoice = {
          ...invoice,
          status: 'cancelled',
          version: version + 1,
          cancelledAt: now(),
        };
        const result = await tx.execute(
          'UPDATE finance_invoices SET version=version+1,invoice_ciphertext=? WHERE owner_id=? AND id=? AND version=?',
          [
            encryptSensitive(JSON.stringify(cancelled), `finance:invoice:${id}`),
            actor.id,
            id,
            version,
          ],
        );
        if (result.rowCount !== 1)
          throw fault(409, 'VERSION_CONFLICT', 'تغيرت الفاتورة؛ حدّث الصفحة ثم أعد المحاولة.');
        await audited(tx, actor, 'finance_invoice', id, 'cancelled', version + 1);
        return { marker: { type: 'invoice', id }, result: { id } };
      },
      async (_tx, m) => ({ id: m.id }),
    );
    res.json({ invoice: await readInvoice(db, actor.id, id) });
  });
  registerRoute(app, 'post', '/api/finance/invoices/:id/sync', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      body = requireRecord(req.body);
    const expectedVersion = versionValue(body.version);
    if (!req.get('idempotency-key')?.trim())
      throw fault(400, 'IDEMPOTENCY_KEY_REQUIRED', 'أرسل مفتاح منع تكرار صالحًا.');
    const invoice = await readInvoice(db, actor.id, id);
    const priorOperation = (
      await db.read<OperationRow>(
        "SELECT id,idempotency_key,report_idempotency_key,state,provider_id FROM finance_provider_operations WHERE owner_id=? AND resource_type='invoice' AND resource_id=?",
        [actor.id, id],
      )
    )[0];
    if (invoice.status === 'cancelled') throw invoiceCancelled();
    if (invoice.wafeqId && (!priorOperation || priorOperation.state === 'complete')) {
      if (invoice.status === 'cleared' && !invoice.qrCode) {
        const client = await storedClient(db, actor.id, clientFactory).catch(() => null);
        const filled = client
          ? await backfillOfficialQr(db, actor, invoice, client)
          : { invoice, qrNotice: 'wafeq_not_connected' };
        res.json({ invoice: filled.invoice, ...qrNoticeBody(filled.qrNotice) });
        return;
      }
      res.json({ invoice });
      return;
    }
    if (!priorOperation && invoice.version !== expectedVersion)
      throw fault(409, 'VERSION_CONFLICT', 'تغيرت الفاتورة؛ حدّث الصفحة ثم أعد المحاولة.');
    if (invoice.invoiceType === 'simplified' || invoice.customer.type === 'individual')
      throw fault(
        409,
        'WAFEQ_INVOICE_TYPE_UNSUPPORTED',
        'نوع الفاتورة المبسطة أو العميل الفردي غير مدعوم في موصل وافق الحالي.',
      );
    if (!invoice.seller.name || !/^3\d{13}3$/.test(invoice.seller.vatNumber))
      throw fault(
        409,
        'SELLER_PROFILE_REQUIRED',
        'أكمل اسم البائع ورقم ضريبته الصحيح قبل إرسال الفاتورة إلى وافق.',
      );
    const quote = (
      await db.read<QuoteRow>('SELECT * FROM finance_quotes WHERE owner_id=? AND id=?', [
        actor.id,
        invoice.quoteId,
      ])
    )[0];
    if (!quote) throw fault(409, 'QUOTE_NOT_FOUND', 'عرض السعر المرتبط بالفاتورة غير موجود.');
    const quoteSnapshot = safeJson<FinanceQuote>(
      quote.quote_ciphertext,
      `finance:quote:${quote.id}`,
    );
    const customerRow = (
      await db.read<CustomerRow>('SELECT * FROM finance_customers WHERE owner_id=? AND id=?', [
        actor.id,
        quoteSnapshot.customerId,
      ])
    )[0];
    if (!customerRow || customerRow.sync_status !== 'synced' || !customerRow.wafeq_id)
      throw fault(409, 'CUSTOMER_SYNC_REQUIRED', 'زامن العميل مع وافق قبل إنشاء الفاتورة.');
    const currentCustomer = await readCustomer(db, actor.id, customerRow.id);
    if (JSON.stringify(customerSnapshot(currentCustomer)) !== JSON.stringify(invoice.customer))
      throw fault(
        409,
        'CUSTOMER_SNAPSHOT_STALE',
        'تغيرت بيانات العميل بعد إصدار المسودة؛ راجع نسخة الفاتورة قبل المزامنتها.',
      );
    const currentSeller = (await getSettings(db, actor.id, privateMode)).seller;
    if (JSON.stringify(currentSeller) !== JSON.stringify(invoice.seller))
      throw fault(
        409,
        'SELLER_SNAPSHOT_STALE',
        'تغيرت بيانات البائع بعد إصدار المسودة؛ راجع نسخة الفاتورة قبل المزامنتها.',
      );
    const settings = (
      await db.read<{
        revenue_account_id: string;
        standard_tax_rate_id: string;
        zero_tax_rate_id: string;
      }>(
        'SELECT revenue_account_id,standard_tax_rate_id,zero_tax_rate_id FROM finance_settings WHERE owner_id=?',
        [actor.id],
      )
    )[0];
    if (!settings?.revenue_account_id || !settings.standard_tax_rate_id)
      throw fault(
        409,
        'WAFAQ_MAPPINGS_REQUIRED',
        'أكمل ربط حساب الإيراد ونسبة الضريبة القياسية في الإعدادات.',
      );
    if (invoice.lines.some((line) => line.taxRateBps === 0))
      throw fault(
        409,
        'ZERO_TAX_INVOICE_UNSUPPORTED',
        'إصدار الفواتير ذات الضريبة الصفرية غير مدعوم حاليًا؛ لم يُرسل أي طلب إلى وافق.',
      );
    // A second invoice for the same customer and total, sent while the first one is still in
    // Wafeq, is the usual sign of a re-issued document (2026-12-08: HR-INV-000007 repeated
    // HR-INV-000006 after a timeout). Until Wafeq has confirmed this invoice (first send, or a
    // retry after an uncertain create), sending stops until the finance owner confirms it.
    // The check runs inside the reservation transaction (serialized on both backends), so two
    // concurrent sends of twin drafts cannot both pass it.
    const client = await storedClient(db, actor.id, clientFactory);
    let twin: { id: string; number: string } | null = null;
    const operation = await reserveOperation(db, actor.id, 'invoice', id, async (tx) => {
      if ((await readInvoice(tx, actor.id, id)).status === 'cancelled') throw invoiceCancelled();
      if (invoice.wafeqId) return;
      twin = await sentTwinInvoice(tx, actor.id, quoteSnapshot.customerId, invoice);
      if (twin && body.confirmDuplicateOf !== twin.number) throw DUPLICATE_BLOCKED;
    }).catch((error: unknown) => {
      if (error === DUPLICATE_BLOCKED) return null;
      throw error;
    });
    if (!operation) {
      const found = twin as { id: string; number: string } | null;
      res.status(409).json({
        error: {
          code: 'POSSIBLE_DUPLICATE_INVOICE',
          message: `أُرسلت إلى وافق الفاتورة ${found?.number} للعميل نفسه وبالمبلغ نفسه. إن كانت هذه فاتورة مستقلة فأكّد الإرسال، وإلا فأكمل ${found?.number} ولا ترسل هذه.`,
        },
        duplicateOf: found,
      });
      return;
    }
    let current = await updateInvoiceSnapshot(db, actor, invoice, {
      status: 'syncing',
      zatcaStatus: 'pending',
      canDownload: false,
      canDownloadXml: false,
      qrCode: null,
      syncMessage: undefined,
    });
    const failSync = async (
      error: unknown,
      snapshot: FinanceInvoice,
      stage: 'create' | 'report',
    ) => {
      const safe = providerFailure(error);
      // The stage and Wafeq's error code go to the audit trail in plain text, so a stuck invoice
      // can be diagnosed without decrypting its snapshot. Neither carries customer data.
      const updated = await updateInvoiceSnapshot(
        db,
        actor,
        snapshot,
        {
          status: 'reconciliation_required',
          zatcaStatus: 'unknown',
          canDownload: false,
          qrCode: null,
          canDownloadXml: false,
          syncMessage: safe.syncMessage,
        },
        undefined,
        {
          stage,
          wafeqError: safe.safeCode,
          ...(error instanceof WafeqApiError && error.status !== null
            ? { httpStatus: String(error.status) }
            : {}),
        },
      );
      await db.execute(
        "UPDATE finance_provider_operations SET state='reconciliation_required',lease_until=NULL,updated_at=? WHERE owner_id=? AND id=?",
        [now(), actor.id, operation.id],
      );
      res.status(503).json({
        error: {
          code: 'WAFEQ_SYNC_UNCERTAIN',
          message: 'تعذر تأكيد حالة الفاتورة؛ استخدم تحديث الحالة قبل إعادة المحاولة.',
        },
        invoice: updated,
      });
    };
    let created;
    try {
      const found = await client.findInvoiceByExternalId(id);
      if (found) created = found;
      else {
        try {
          created = await client.createInvoice(
            current,
            {
              revenueAccountId: settings.revenue_account_id,
              standardTaxRateId: settings.standard_tax_rate_id,
              zeroTaxRateId: settings.zero_tax_rate_id,
            },
            customerRow.wafeq_id,
            operation.idempotency_key,
          );
        } catch (createError) {
          // The create may have been saved although its answer was lost: look it up once more
          // by our own id before calling the attempt uncertain.
          if (!isUncertainTransportError(createError)) throw createError;
          const recovered = await client.findInvoiceByExternalId(id).catch(() => null);
          if (!recovered) throw createError;
          created = recovered;
        }
      }
    } catch (error) {
      await failSync(error, current, 'create');
      return;
    }
    current = await updateInvoiceSnapshot(
      db,
      actor,
      current,
      { number: created.number ?? current.number },
      created.id,
    );
    let reported;
    try {
      reported = await client.reportInvoice(created.id, operation.report_idempotency_key);
    } catch (error) {
      // A definite rejection of the report (4xx other than 408/409/425/429) sent nothing to the
      // tax authority. Wafeq replays a stored answer for a reused key, so the next attempt asks
      // with a fresh key and sees the invoice's current state (2026-12-09: HR-INV-000007 was
      // reported from Wafeq after its outage, yet every retry here got the same 400). Reporting
      // never creates a document, so a new key cannot duplicate the invoice.
      if (
        error instanceof WafeqApiError &&
        error.status !== null &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 409, 425, 429].includes(error.status)
      )
        await db.execute(
          'UPDATE finance_provider_operations SET report_idempotency_key=?,updated_at=? WHERE owner_id=? AND id=?',
          [newId(), now(), actor.id, operation.id],
        );
      await failSync(error, current, 'report');
      return;
    }
    const mapped = mappedInvoiceStatus(reported.status);
    const updated = await updateInvoiceSnapshot(
      db,
      actor,
      current,
      {
        ...mapped,
        ...taxAuthorityFields(reported),
        number: reported.number ?? current.number,
        qrCode: mapped.status === 'cleared' ? reported.qrCode : null,
        ...(mapped.status === 'cleared' ? {} : { canDownloadXml: false }),
      },
      reported.id,
    );
    await auditTaxVerdict(db, actor, invoice.status, updated, 'report');
    await db.execute(
      'UPDATE finance_provider_operations SET state=?,provider_id=?,lease_until=NULL,updated_at=? WHERE owner_id=? AND id=?',
      [
        reported.status === 'unknown' ? 'reconciliation_required' : 'complete',
        reported.id,
        now(),
        actor.id,
        operation.id,
      ],
    );
    await autoPostInvoice(db, actor, updated);
    const filled = await backfillOfficialQr(db, actor, updated, client);
    res.json({ invoice: filled.invoice, ...qrNoticeBody(filled.qrNotice) });
  });
  // Wafeq refuses to report an invoice again once it is reported (2026-12-09: HR-INV-000007 was
  // reported from Wafeq after its outage; every report here then answered 400 `invalid`), and its
  // invoice read carries no tax verdict. The finance owner confirms what Wafeq shows, and the
  // confirmation is accepted only when Wafeq's official PDF embeds the signed ZATCA XML whose QR
  // matches this invoice's number, seller VAT number, total and VAT. Nothing is sent to Wafeq.
  registerRoute(app, 'post', '/api/finance/invoices/:id/confirm-reported', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      body = requireRecord(req.body),
      expectedVersion = versionValue(body.version);
    if (!req.get('idempotency-key')?.trim())
      throw fault(400, 'IDEMPOTENCY_KEY_REQUIRED', 'أرسل مفتاح منع تكرار صالحًا.');
    const invoice = await readInvoice(db, actor.id, id);
    if (invoice.status === 'cleared') {
      res.json({ invoice });
      return;
    }
    if (invoice.status !== 'reconciliation_required' || !invoice.wafeqId)
      throw fault(
        409,
        'CONFIRMATION_NOT_APPLICABLE',
        'التأكيد اليدوي متاح فقط لفاتورة موجودة في وافق وتحتاج إلى مطابقة.',
      );
    if (invoice.version !== expectedVersion)
      throw fault(409, 'VERSION_CONFLICT', 'تغيرت الفاتورة؛ حدّث الصفحة ثم أعد المحاولة.');
    const client = await storedClient(db, actor.id, clientFactory);
    let qr: string, pdf: Buffer;
    try {
      const remote = await client.getInvoice(invoice.wafeqId);
      if (remote.number && remote.number !== invoice.number)
        throw new ZatcaQrError('invoice_number_mismatch');
      pdf = await client.getInvoicePdf(invoice.wafeqId);
      qr = officialQrFromPdf(pdf, invoice).qr;
    } catch (error) {
      const code =
        error instanceof ZatcaQrError
          ? error.code
          : error instanceof WafeqApiError
            ? error.code
            : 'official_pdf_unavailable';
      throw fault(
        409,
        'OFFICIAL_QR_NOT_VERIFIED',
        `لم يُقبل التأكيد: ملف وافق الرسمي لا يحمل رمز الهيئة المطابق لهذه الفاتورة (${code}). تحقق أن وافق تُظهر «تم التبليغ» ثم أعد المحاولة.`,
      );
    }
    await db.execute(
      "INSERT INTO finance_private_artifacts(owner_id,invoice_id,artifact_type,content_ciphertext,created_at) VALUES(?,?,'pdf',?,?) ON CONFLICT(owner_id,invoice_id,artifact_type) DO UPDATE SET content_ciphertext=excluded.content_ciphertext,created_at=excluded.created_at",
      [
        actor.id,
        invoice.id,
        encryptSensitive(pdf.toString('base64'), `finance:artifact:${invoice.id}:pdf`),
        now(),
      ],
    );
    const updated = await updateInvoiceSnapshot(db, actor, invoice, {
      status: 'cleared',
      zatcaStatus: 'cleared',
      canDownload: true,
      qrCode: qr,
      taxAuthorityStatus: 'REPORTED',
      syncMessage: undefined,
    });
    await audited(db, actor, 'finance_invoice', id, 'tax_authority_cleared', updated.version, {
      from: invoice.status,
      to: 'cleared',
      source: 'owner_confirmation',
      evidence: 'wafeq_pdf_embedded_zatca_xml',
    });
    await db.execute(
      "UPDATE finance_provider_operations SET state='complete',provider_id=?,lease_until=NULL,updated_at=? WHERE owner_id=? AND resource_type='invoice' AND resource_id=? AND state='reconciliation_required'",
      [invoice.wafeqId, now(), actor.id, id],
    );
    await autoPostInvoice(db, actor, updated);
    res.json({ invoice: updated });
  });
  registerRoute(app, 'post', '/api/finance/invoices/:id/refresh', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      invoice = await readInvoice(db, actor.id, id);
    if (!invoice.wafeqId)
      throw fault(409, 'WAFEQ_INVOICE_REQUIRED', 'لا توجد فاتورة وافق لمراجعة حالتها.');
    if (invoice.status === 'cancelled') throw invoiceCancelled();
    const client = await storedClient(db, actor.id, clientFactory);
    // A cleared invoice only lacks its QR: take it from Wafeq's PDF with GETs, never a new report.
    if (invoice.status === 'cleared' && !invoice.qrCode) {
      const filled = await backfillOfficialQr(db, actor, invoice, client);
      res.json({ invoice: filled.invoice, ...qrNoticeBody(filled.qrNotice) });
      return;
    }
    let result: WafeqInvoiceResult;
    try {
      result = await client.getInvoice(invoice.wafeqId);
    } catch {
      throw fault(503, 'WAFEQ_REFRESH_FAILED', 'تعذر تحديث حالة الفاتورة من وافق.');
    }
    // Wafeq's invoice read (GET /invoices/{id}/) carries only the accounting status; the tax
    // authority result comes back from the report action. With no verdict in the read, a known
    // local verdict is kept rather than regressed to reconciliation_required.
    if (result.status === 'unknown' && invoice.status !== 'syncing') {
      res.json({
        invoice,
        notice: {
          code: 'WAFEQ_TAX_STATUS_NOT_IN_READ',
          message:
            invoice.status === 'reconciliation_required'
              ? 'قراءة الفاتورة من وافق لا تتضمن حالة الهيئة؛ استخدم «إعادة محاولة المزامنة» لقراءة نتيجة التبليغ بالمفتاح نفسه.'
              : 'قراءة الفاتورة من وافق لا تتضمن حالة الهيئة؛ بقيت الحالة المسجلة كما هي.',
        },
      });
      return;
    }
    const mapped = mappedInvoiceStatus(result.status);
    const updated = await updateInvoiceSnapshot(db, actor, invoice, {
      ...mapped,
      ...taxAuthorityFields(result),
      number: result.number ?? invoice.number,
      qrCode: mapped.status === 'cleared' ? result.qrCode : null,
      ...(mapped.status === 'cleared' ? {} : { canDownloadXml: false }),
      syncMessage: undefined,
    });
    await auditTaxVerdict(db, actor, invoice.status, updated, 'refresh');
    if (result.status !== 'unknown')
      await db.execute(
        "UPDATE finance_provider_operations SET state='complete',provider_id=?,lease_until=NULL,updated_at=? WHERE owner_id=? AND resource_type='invoice' AND resource_id=? AND state='reconciliation_required'",
        [invoice.wafeqId, now(), actor.id, id],
      );
    await autoPostInvoice(db, actor, updated);
    const filled = await backfillOfficialQr(db, actor, updated, client);
    res.json({ invoice: filled.invoice, ...qrNoticeBody(filled.qrNotice) });
  });
  registerRoute(app, 'get', '/api/finance/invoices/:id/pdf', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const id = routeId(req.params.id),
      invoice = await readInvoice(db, actor.id, id);
    if (invoice.status !== 'cleared' || !invoice.wafeqId || !invoice.canDownload)
      throw fault(409, 'ARTIFACT_UNAVAILABLE', 'ملف PDF متاح بعد تأكيد قبول الفاتورة.');
    let bytes: Buffer;
    try {
      bytes = await officialInvoicePdf(
        db,
        actor.id,
        invoice,
        await storedClient(db, actor.id, clientFactory),
      );
    } catch {
      throw fault(503, 'WAFEQ_PDF_UNAVAILABLE', 'تعذر جلب ملف PDF من وافق.');
    }
    res
      .status(200)
      .type('application/pdf')
      .set('content-disposition', `attachment; filename="${id}.pdf"`)
      .send(bytes);
  });
  registerRoute(app, 'get', '/api/finance/invoices/:id/qr', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const invoice = await readInvoice(db, actor.id, routeId(req.params.id));
    if (invoice.status !== 'cleared' || invoice.zatcaStatus !== 'cleared')
      throw fault(409, 'ARTIFACT_UNAVAILABLE', 'رمز QR الرسمي لا يتاح قبل تأكيد الاعتماد.');
    if (!invoice.qrCode || !isOfficialQr(invoice))
      throw fault(409, 'ARTIFACT_UNAVAILABLE', 'رمز QR الرسمي لم يُحفظ بعد؛ حدّث حالة التحقق.');
    // The stored ZATCA TLV, drawn as an SVG image for the in-app paper's <img>.
    const svg = decodeURIComponent(qrDataUrl(invoice.qrCode).split(',', 2)[1]);
    res.status(200).type('image/svg+xml').set('cache-control', 'private, no-store').send(svg);
  });
  const loadStatement = async (
    req: Request,
    ownerId: string,
  ): Promise<{ statement: CustomerStatement; customer: FinanceCustomer }> => {
    const customer = await readCustomer(db, ownerId, routeId(req.params.id));
    const bound = (name: string) =>
      typeof req.query[name] === 'string' && req.query[name] ? dateValue(req.query[name]) : null;
    const from = bound('from'),
      to = bound('to') ?? todayInRiyadh();
    if (from && from > to)
      throw fault(400, 'INVALID_DATE_RANGE', 'بداية الفترة يجب ألا تتجاوز نهايتها.');
    const statement: CustomerStatement = {
      customer: customerSnapshot(customer),
      seller: (await getSettings(db, ownerId, privateMode)).seller,
      ...(await customerStatement(db, ownerId, customer.id, from, to)),
    };
    return { statement, customer };
  };
  registerRoute(app, 'get', '/api/finance/customers/:id/statement', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    res.json({ statement: (await loadStatement(req, actor.id)).statement });
  });
  // Server-rendered PDFs, printed by headless Chromium from the same paper and stylesheet as the
  // in-app preview (src/finance/paper.tsx). Without Chromium the earlier pdfkit layout is used and
  // the response says so in x-pdf-renderer. The official provider artifact stays on
  // GET /api/finance/invoices/:id/pdf.
  const sendPdf = (res: Response, name: string, pdf: { bytes: Buffer; renderer: string }) =>
    res
      .status(200)
      .type('application/pdf')
      .set('content-disposition', `attachment; filename="${name}.pdf"`)
      .set('cache-control', 'private, no-store')
      .set('x-pdf-renderer', pdf.renderer)
      .send(pdf.bytes);
  // The pdfkit layout is Arabic only, so an English document has no fallback: it answers 503
  // rather than coming out in the wrong language.
  const renderPdf = async (html: () => string, fallback: (() => Promise<Buffer>) | null) => {
    try {
      const bytes = await htmlToPdf(html());
      if (bytes) return { bytes, renderer: 'chromium' };
    } catch (error) {
      console.error('Chromium PDF render failed', error);
    }
    if (!fallback)
      throw fault(
        503,
        'PDF_RENDERER_UNAVAILABLE',
        'خدمة توليد PDF غير متاحة حاليًا؛ أعد المحاولة لاحقًا.',
      );
    return { bytes: await fallback(), renderer: 'pdfkit' };
  };
  // Same rule as the preview: a document frozen before the company details were complete borrows
  // the empty fields from the current settings.
  const documentSeller = async (ownerId: string, seller: FinanceSeller) =>
    completeSeller(seller, (await getSettings(db, ownerId, privateMode)).seller);
  registerRoute(app, 'get', '/api/finance/quotes/:id/document.pdf', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const quote = await readQuote(db, actor.id, routeId(req.params.id));
    const seller = await documentSeller(actor.id, quote.seller);
    const pdf = await renderPdf(
      () => quoteHtml(quote, seller),
      documentLanguage(quote) === 'en' ? null : () => quotePdf({ ...quote, seller }),
    );
    await audited(db, actor, 'finance_quote', quote.id, 'quote_pdf_exported', quote.version);
    sendPdf(res, quote.number.replace(/[^A-Za-z0-9_-]/g, '_'), pdf);
  });
  registerRoute(app, 'get', '/api/finance/invoices/:id/document.pdf', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const invoice = await readInvoice(db, actor.id, routeId(req.params.id));
    const seller = await documentSeller(actor.id, invoice.seller);
    // Cleared with a verified official QR: our paper is the tax invoice. The pdfkit fallback
    // cannot draw the QR, so an official invoice is never downgraded to it.
    const official = isOfficialInvoice(invoice);
    const pdf = await renderPdf(
      () => invoiceHtml(invoice, seller),
      official || documentLanguage(invoice) === 'en'
        ? null
        : () => invoicePdf({ ...invoice, seller }),
    );
    await audited(
      db,
      actor,
      'finance_invoice',
      invoice.id,
      official ? 'invoice_official_pdf_exported' : 'invoice_copy_pdf_exported',
      invoice.version,
    );
    sendPdf(
      res,
      `${invoice.number.replace(/[^A-Za-z0-9_-]/g, '_')}${official ? '' : '-internal'}`,
      pdf,
    );
  });
  // Same query as the preview: optional from, to defaults to today in Riyadh. Landscape A4.
  registerRoute(app, 'get', '/api/finance/customers/:id/statement.pdf', async (req, res) => {
    const actor = await auth(req);
    requireFinance(actor, access);
    const { statement, customer } = await loadStatement(req, actor.id);
    const bytes = await htmlToPdf(statementHtml(statement));
    if (!bytes)
      throw fault(503, 'PDF_RENDERER_UNAVAILABLE', 'خدمة توليد PDF لكشف الحساب غير متاحة حاليًا.');
    await audited(
      db,
      actor,
      'finance_customer',
      customer.id,
      'statement_pdf_exported',
      customer.version,
    );
    sendPdf(res, `statement-${statement.to}`.replace(/[^A-Za-z0-9_-]/g, '_'), {
      bytes,
      renderer: 'chromium',
    });
  });
  registerLedger(app, { db, requireActor, access });
}
