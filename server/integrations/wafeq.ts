import type { FinanceCustomerInput, FinanceInvoice } from '../../shared/finance.js';

const BASE_URL = 'https://api.wafeq.com/v1/';
const REQUEST_TIMEOUT_MS = 12_000;
/**
 * The report action submits the document to the tax authority before it answers. On 2026-12-08
 * Wafeq held HR-INV-000006's report open for longer than the 12 s default on every attempt, so
 * the app only ever saw `timeout`. This step gets its own, longer budget; reads keep 12 s.
 */
const REPORT_TIMEOUT_MS = 45_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 12 * 1024 * 1024;

export interface WafeqOrganization {
  id: string;
  name: string;
}

export interface WafeqInvoiceResult {
  id: string;
  number?: string;
  status: 'pending' | 'cleared' | 'rejected' | 'unknown';
  /** Raw tax authority status as Wafeq returned it (upper case), e.g. REPORTED or PENDING. */
  taxAuthorityStatus?: string;
  /** When Wafeq says the document was reported to the tax authority (ISO timestamp). */
  reportedAt?: string;
  /** Base64 ZATCA TLV payload, only when Wafeq returns one in a documented-looking field. */
  qrCode: string | null;
}

export interface WafeqInvoiceMappings {
  revenueAccountId: string;
  standardTaxRateId: string;
  zeroTaxRateId: string;
}

/** A contact as saved in Wafeq, reduced to what a local customer record holds. */
export interface WafeqContact {
  id: string;
  name: string;
  nameEnglish: string;
  email: string;
  vatNumber: string;
  phone: string;
  address: {
    line: string;
    city: string;
    postalCode: string;
    district: string;
    buildingNumber: string;
    additionalNumber: string;
  };
  /** As returned by the provider; empty when it gives none. */
  country: string;
  externalId: string;
}

export interface WafeqClientLike {
  getOrganization(): Promise<WafeqOrganization>;
  /** Read-only: every contact that Wafeq does not mark as supplier-only. */
  listCustomers(): Promise<WafeqContact[]>;
  createCustomer(
    input: FinanceCustomerInput,
    externalId: string,
    idempotencyKey: string,
  ): Promise<{ id: string }>;
  getCustomer(id: string): Promise<{ id: string }>;
  findCustomerByExternalId(externalId: string): Promise<{ id: string } | null>;
  createInvoice(
    invoice: FinanceInvoice,
    mappings: WafeqInvoiceMappings,
    customerWafeqId: string,
    idempotencyKey: string,
  ): Promise<WafeqInvoiceResult>;
  findInvoiceByExternalId(externalId: string): Promise<WafeqInvoiceResult | null>;
  getInvoice(id: string): Promise<WafeqInvoiceResult>;
  reportInvoice(id: string, idempotencyKey: string): Promise<WafeqInvoiceResult>;
  getInvoicePdf(id: string): Promise<Buffer>;
}

/**
 * What a Wafeq 400 says about a document that already exists under the same document number:
 * `{"errors":[{"code":"duplicate","attr":"document.document_number","detail":"…«<uuid>»… «<status>»"}]}`.
 * Only the id and status word are kept; the rest of the body is never surfaced.
 */
export interface WafeqExistingDocument {
  /** Id of the e-invoicing document (a different object from the accounting invoice id). */
  id: string | null;
  /** Status word Wafeq printed for that document, e.g. `خطأ` or `ERROR`. */
  status: string | null;
}

export class WafeqApiError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly existingDocument: WafeqExistingDocument | null;

  constructor(
    code: string,
    status: number | null = null,
    existingDocument: WafeqExistingDocument | null = null,
  ) {
    super(`Wafeq request failed (${code}${status === null ? '' : `, HTTP ${status}`})`);
    this.name = 'WafeqApiError';
    this.status = status;
    this.code = code;
    this.existingDocument = existingDocument;
  }
}

type FetchLike = typeof fetch;
type JsonObject = Record<string, unknown>;

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function pathPart(value: string, label: string): string {
  if (!value || value.length > 255 || /[\u0000-\u0020/\\?#]/.test(value)) {
    throw new WafeqApiError(`invalid_${label}`);
  }
  return encodeURIComponent(value);
}

function assertIdempotencyKey(key: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) {
    throw new WafeqApiError('invalid_idempotency_key');
  }
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Maps a Wafeq tax authority status to the local verdict.
 *
 * The accounting report action documents only PENDING; its schema leaves `status` a free string.
 * The final values come from Wafeq's own e-invoicing engine, which the report action runs: its
 * documents end as REPORTED (accepted; standard invoices included) and Bahrain's as CLEARED, while
 * FAILED is a tax authority rejection. ERROR is a transmission problem that Wafeq retries, so it
 * stays unknown. Anything not listed here stays unknown and is never treated as clearance.
 */
const ACCEPTED_TAX_STATUSES = new Set([
  'REPORTED',
  'CLEARED',
  'REPORTED_WITH_WARNINGS',
  'CLEARED_WITH_WARNINGS',
]);
const REJECTED_TAX_STATUSES = new Set(['FAILED', 'REJECTED', 'NOT_CLEARED', 'NOT_REPORTED']);
const PENDING_TAX_STATUSES = new Set(['PENDING', 'PROCESSING', 'QUEUED']);
export function taxAuthorityVerdict(rawStatus: string | undefined): WafeqInvoiceResult['status'] {
  if (!rawStatus) return 'unknown';
  if (ACCEPTED_TAX_STATUSES.has(rawStatus)) return 'cleared';
  if (REJECTED_TAX_STATUSES.has(rawStatus)) return 'rejected';
  if (PENDING_TAX_STATUSES.has(rawStatus)) return 'pending';
  return 'unknown';
}

function rawTaxStatus(value: unknown): string | undefined {
  const raw = string(value)?.trim().toUpperCase();
  return raw && /^[A-Z][A-Z_]{0,39}$/.test(raw) ? raw : undefined;
}

function qrPayload(value: JsonObject): string | null {
  for (const key of ['qr_code_data', 'qr_code']) {
    const raw = string(value[key])?.trim();
    if (raw && raw.length <= 4000 && /^[A-Za-z0-9+/]{20,}={0,2}$/.test(raw)) return raw;
  }
  return null;
}

function timestamp(value: unknown): string | undefined {
  const raw = string(value);
  return raw && raw.length <= 40 && !Number.isNaN(Date.parse(raw)) ? raw : undefined;
}

/**
 * Reads an invoice or report response. A report response carries the tax authority result at
 * the top level ({status, reported_ts, metadata}). An invoice read carries only the accounting
 * status (DRAFT, SENT, FINALIZED), which is never a tax verdict; if Wafeq adds a `tax_authority`
 * object with the report shape, it is read the same way.
 */
function responseInvoice(value: unknown, isReportResponse = false): WafeqInvoiceResult {
  if (!isObject(value)) throw new WafeqApiError('invalid_response');
  const id = string(value.id);
  if (!id) throw new WafeqApiError('invalid_response');
  const taxAuthority = isReportResponse
    ? value
    : isObject(value.tax_authority)
      ? value.tax_authority
      : null;
  const rawStatus = taxAuthority
    ? rawTaxStatus(taxAuthority.status)
    : rawTaxStatus(value.tax_authority_status);
  const status = taxAuthorityVerdict(rawStatus);
  const reportedAt = taxAuthority ? timestamp(taxAuthority.reported_ts) : undefined;
  const qrCode =
    status === 'cleared' ? (taxAuthority && qrPayload(taxAuthority)) || qrPayload(value) : null;
  return {
    id,
    ...(string(value.invoice_number) ? { number: string(value.invoice_number) } : {}),
    status,
    ...(rawStatus ? { taxAuthorityStatus: rawStatus } : {}),
    ...(reportedAt ? { reportedAt } : {}),
    qrCode,
  };
}

function quantityNumber(value: string): number {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,3})?$/.test(value))
    throw new WafeqApiError('invalid_invoice_quantity');
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new WafeqApiError('invalid_invoice_quantity');
  return parsed;
}

function unitAmount(value: string): number {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(value))
    throw new WafeqApiError('invalid_invoice_amount');
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new WafeqApiError('invalid_invoice_amount');
  return parsed;
}

function listPage(value: unknown): { count: number; hasNext: boolean; results: JsonObject[] } {
  if (
    !isObject(value) ||
    !Number.isSafeInteger(value.count) ||
    (value.count as number) < 0 ||
    !(value.next === null || typeof value.next === 'string') ||
    !Array.isArray(value.results)
  ) {
    throw new WafeqApiError('invalid_response');
  }
  const results: JsonObject[] = [];
  for (const row of value.results) {
    if (!isObject(row) || !string(row.id) || typeof row.external_id !== 'string')
      throw new WafeqApiError('invalid_response');
    results.push(row);
  }
  return { count: value.count as number, hasNext: value.next !== null, results };
}

const field = (value: unknown, max: number) =>
  (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')
    .trim()
    .slice(0, max);

/**
 * Reads one row of the contact list leniently: contacts created in Wafeq itself carry no
 * external_id, and optional fields may be null or absent. Supplier-only contacts return null.
 */
function responseContact(row: unknown): WafeqContact | null {
  if (!isObject(row)) throw new WafeqApiError('invalid_response');
  const id = string(row.id);
  if (!id) throw new WafeqApiError('invalid_response');
  if (row.is_customer === false) return null;
  if (
    Array.isArray(row.relationship) &&
    row.relationship.length > 0 &&
    !row.relationship.some((r) => typeof r === 'string' && r.toUpperCase() === 'CUSTOMER')
  )
    return null;
  const names = isObject(row.name) ? row.name : null;
  const name = names ? field(names.ar, 200) || field(names.en, 200) : field(row.name, 200);
  if (!name) return null;
  return {
    id,
    name,
    nameEnglish: names && field(names.ar, 200) ? field(names.en, 200) : '',
    email: field(row.email, 254),
    vatNumber: field(row.tax_registration_number, 20),
    phone: field(row.phone, 30),
    address: {
      line: field(row.address, 200),
      city: field(row.city, 100),
      postalCode: field(row.postal_code, 20),
      district: field(row.district, 100),
      buildingNumber: field(row.building_number, 20),
      additionalNumber: field(row.additional_number, 20),
    },
    country: field(row.country, 60),
    externalId: field(row.external_id, 255),
  };
}

/** Keeps only the optional contact fields that hold a value, trimmed. */
function presentFields(fields: Record<string, string | undefined>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed) kept[key] = trimmed;
  }
  return kept;
}

function findExactExternalId(pages: JsonObject[][], externalId: string): JsonObject | null {
  const matches = pages.flat().filter((row) => row.external_id === externalId);
  if (matches.length > 1) throw new WafeqApiError('duplicate_external_id');
  return matches[0] ?? null;
}

export class WafeqClient implements WafeqClientLike {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly apiKey: string,
    fetchImpl: FetchLike = fetch,
  ) {
    if (!apiKey || /[\r\n]/.test(apiKey)) throw new WafeqApiError('invalid_api_key');
    this.fetchImpl = fetchImpl;
  }

  async getOrganization(): Promise<WafeqOrganization> {
    const value = await this.jsonRequest('GET', 'organization/');
    if (!isObject(value)) throw new WafeqApiError('invalid_response');
    const id = string(value.id);
    const nameValue = isObject(value.name) ? value.name : undefined;
    const name = nameValue ? (string(nameValue.ar) ?? string(nameValue.en)) : undefined;
    if (!id || !name) throw new WafeqApiError('invalid_response');
    return { id, name };
  }

  async createCustomer(
    input: FinanceCustomerInput,
    externalId: string,
    idempotencyKey: string,
  ): Promise<{ id: string }> {
    assertIdempotencyKey(idempotencyKey);
    // Wafeq validates every field it is sent: an empty email is "not a valid email" and the whole
    // contact is rejected. Optional fields go only when they hold a value.
    const body = {
      name: input.name.trim(),
      country: input.address.country,
      is_customer: true,
      external_id: externalId,
      ...presentFields({
        email: input.email,
        tax_registration_number: input.vatNumber,
        address: input.address.line,
        city: input.address.city,
        postal_code: input.address.postalCode,
        district: input.address.district,
        building_number: input.address.buildingNumber,
        additional_number: input.address.additionalNumber,
        phone: input.phone,
      }),
    };
    return this.idResult(await this.jsonRequest('POST', 'contacts/', body, idempotencyKey));
  }

  async getCustomer(id: string): Promise<{ id: string }> {
    return this.idResult(await this.jsonRequest('GET', `contacts/${pathPart(id, 'customer_id')}/`));
  }

  async listCustomers(): Promise<WafeqContact[]> {
    const contacts: WafeqContact[] = [];
    for (let page = 1; page <= 50; page++) {
      const query = new URLSearchParams({ page_size: '100' });
      if (page > 1) query.set('page', String(page));
      const value = await this.jsonRequest('GET', `contacts/?${query.toString()}`);
      if (
        !isObject(value) ||
        !Array.isArray(value.results) ||
        !(value.next === null || value.next === undefined || typeof value.next === 'string')
      )
        throw new WafeqApiError('invalid_response');
      for (const row of value.results) {
        const contact = responseContact(row);
        if (contact) contacts.push(contact);
      }
      if (!value.next || value.results.length === 0) return contacts;
    }
    throw new WafeqApiError('too_many_pages');
  }

  async findCustomerByExternalId(externalId: string): Promise<{ id: string } | null> {
    const rows = await this.listByExternalId('contacts/', externalId);
    const match = findExactExternalId(rows, externalId);
    return match ? this.idResult(match) : null;
  }

  async createInvoice(
    invoice: FinanceInvoice,
    mappings: WafeqInvoiceMappings,
    customerWafeqId: string,
    idempotencyKey: string,
  ): Promise<WafeqInvoiceResult> {
    assertIdempotencyKey(idempotencyKey);
    if (invoice.invoiceType === 'simplified')
      throw new WafeqApiError('simplified_invoice_not_supported');
    if (invoice.lines.some((line) => line.taxRateBps === 0)) {
      throw new WafeqApiError('zero_tax_reason_mapping_required');
    }
    const body = {
      contact: customerWafeqId,
      currency: 'SAR',
      invoice_date: invoice.issueDate,
      invoice_due_date: invoice.dueDate,
      invoice_number: invoice.number,
      reference: invoice.quoteNumber,
      ...(invoice.purchaseOrder ? { purchase_order: invoice.purchaseOrder } : {}),
      external_id: invoice.id,
      notes: invoice.notes,
      tax_amount_type: 'TAX_EXCLUSIVE',
      line_items: invoice.lines.map((line) => ({
        description: line.description,
        account: mappings.revenueAccountId,
        quantity: quantityNumber(line.quantity),
        unit_amount: unitAmount(line.unitPrice),
        tax_rate: mappings.standardTaxRateId,
      })),
    };
    const created = responseInvoice(
      await this.jsonRequest('POST', 'invoices/', body, idempotencyKey),
    );
    return created;
  }

  async findInvoiceByExternalId(externalId: string): Promise<WafeqInvoiceResult | null> {
    const rows = await this.listByExternalId('invoices/', externalId);
    const match = findExactExternalId(rows, externalId);
    return match ? responseInvoice(match) : null;
  }

  async getInvoice(id: string): Promise<WafeqInvoiceResult> {
    return responseInvoice(
      await this.jsonRequest('GET', `invoices/${pathPart(id, 'invoice_id')}/`),
    );
  }

  async reportInvoice(id: string, idempotencyKey: string): Promise<WafeqInvoiceResult> {
    assertIdempotencyKey(idempotencyKey);
    try {
      const value = await this.jsonRequest(
        'POST',
        `invoices/${pathPart(id, 'invoice_id')}/tax-authority/report/`,
        undefined,
        idempotencyKey,
        REPORT_TIMEOUT_MS,
      );
      const object = isObject(value) ? value : {};
      return responseInvoice({ id, ...object }, true);
    } catch (error) {
      if (
        error instanceof WafeqApiError &&
        error.status === 409 &&
        error.code === 'report_in_progress'
      ) {
        return this.getInvoice(id);
      }
      throw error;
    }
  }

  async getInvoicePdf(id: string): Promise<Buffer> {
    // Wafeq answers 406 to `Accept: application/pdf` alone (seen 2026-11-16) but returns the PDF
    // when JSON is also acceptable; the content type is still required to be application/pdf.
    const response = await this.request(
      'GET',
      `invoices/${pathPart(id, 'invoice_id')}/download/`,
      undefined,
      undefined,
      'application/pdf, application/json;q=0.9',
      MAX_PDF_BYTES,
    );
    const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (!type || type !== 'application/pdf')
      throw new WafeqApiError('invalid_pdf_response', response.status);
    return Buffer.from(await response.arrayBuffer());
  }

  private idResult(value: unknown): { id: string } {
    if (!isObject(value) || !string(value.id)) throw new WafeqApiError('invalid_response');
    const id = string(value.id);
    if (!id) throw new WafeqApiError('invalid_response');
    return { id };
  }

  private async listByExternalId(
    path: 'contacts/' | 'invoices/',
    externalId: string,
  ): Promise<JsonObject[][]> {
    const pages: JsonObject[][] = [];
    let page = 1;
    while (page <= 100) {
      const query = new URLSearchParams({ external_id: externalId, page_size: '100' });
      if (page > 1) query.set('page', String(page));
      const result = listPage(await this.jsonRequest('GET', `${path}?${query.toString()}`));
      pages.push(result.results);
      if (!result.hasNext) {
        if (pages.flat().length < result.count) throw new WafeqApiError('incomplete_list_response');
        return pages;
      }
      page++;
    }
    throw new WafeqApiError('too_many_pages');
  }

  private async jsonRequest(
    method: string,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const response = await this.request(
      method,
      path,
      body,
      idempotencyKey,
      'application/json',
      MAX_JSON_BYTES,
      timeoutMs,
    );
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new WafeqApiError('invalid_json_response', response.status);
    }
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    accept = 'application/json',
    maxBytes = MAX_JSON_BYTES,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${BASE_URL}${path}`, {
        method,
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Authorization: `Api-Key ${this.apiKey}`,
          Accept: accept,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(idempotencyKey ? { 'X-Wafeq-Idempotency-Key': idempotencyKey } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        const bytes = await this.readBounded(response, Math.min(maxBytes, 16_384));
        const failure = this.errorCode(bytes, response.status);
        throw new WafeqApiError(failure.code, response.status, failure.existingDocument);
      }
      const declaredSize = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredSize) && declaredSize > maxBytes)
        throw new WafeqApiError('response_too_large', response.status);
      const bytes = await this.readBounded(response, maxBytes);
      return new Response(Buffer.from(bytes), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      if (error instanceof WafeqApiError) throw error;
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError'))
        throw new WafeqApiError('timeout');
      throw new WafeqApiError('network_error');
    } finally {
      clearTimeout(timeout);
    }
  }

  private async readBounded(response: Response, maxBytes: number): Promise<Uint8Array> {
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new WafeqApiError('response_too_large', response.status);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  private errorCode(
    bytes: Uint8Array,
    status: number,
  ): { code: string; existingDocument: WafeqExistingDocument | null } {
    try {
      const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
      // Wafeq's e-invoicing engine answers {"errors":[{code,detail,attr}]}. A duplicate document
      // number means the document already exists there: that is the state to reconcile, not a
      // rejection of this request.
      const listed =
        isObject(value) && Array.isArray(value.errors) && isObject(value.errors[0])
          ? value.errors[0]
          : null;
      if (
        listed &&
        string(listed.code) === 'duplicate' &&
        typeof listed.attr === 'string' &&
        /(^|\.)document_number$/.test(listed.attr)
      ) {
        const detail = typeof listed.detail === 'string' ? listed.detail : '';
        const id =
          detail.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] ??
          null;
        const word = detail.match(/(?:الحالة|status)\s*[«"“]([^»"”]{1,30})[»"”]/i)?.[1]?.trim();
        return {
          code: 'duplicate_document_number',
          existingDocument: { id: id?.toLowerCase() ?? null, status: word || null },
        };
      }
      const nestedCode =
        isObject(value) && isObject(value.error) ? string(value.error.code) : undefined;
      const code = nestedCode ?? (isObject(value) ? string(value.code) : undefined);
      if (code && /^[a-z][a-z0-9_]{0,63}$/i.test(code) && !code.includes(this.apiKey))
        return { code, existingDocument: null };
      // Field validation errors name the rejected fields ({"email": ["Enter a valid email
      // address."]}). Only the field name is kept, never the message or the submitted value.
      if (!code && (status === 400 || status === 422) && isObject(value)) {
        const fieldName = Object.keys(value).find(
          (key) => /^[a-z][a-z0-9_]{0,40}$/.test(key) && Array.isArray(value[key]),
        );
        if (fieldName)
          return {
            code: fieldName === 'non_field_errors' ? 'invalid_request' : `invalid_${fieldName}`,
            existingDocument: null,
          };
      }
    } catch {
      /* response bodies are intentionally never surfaced */
    }
    return { code: status === 429 ? 'rate_limited' : 'http_error', existingDocument: null };
  }
}
