import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { readFileSync } from 'node:fs';
import type { FinanceCustomerInput, FinanceInvoice } from '../../shared/finance.js';
import { WafeqApiError, WafeqClient } from '../../server/integrations/wafeq.js';

const apiKey = 'test-key-must-never-appear';
const uuid = '7ac2d411-01d1-4b1a-9a41-7292ddf4106b';
const customer: FinanceCustomerInput = {
  name: 'عميل تجريبي',
  nameEnglish: 'Synthetic Customer',
  email: 'customer@example.test',
  vatNumber: '300000000000003',
  phone: '+966500000001',
  address: {
    line: '101 Example St',
    city: 'Riyadh',
    postalCode: '12345',
    country: 'SA',
    district: 'Al Olaya',
    buildingNumber: '1234',
    additionalNumber: '5678',
  },
};
const invoice: FinanceInvoice = {
  id: 'local-invoice-1',
  number: 'SABQ-0001',
  quoteId: 'quote-1',
  quoteNumber: 'Q-0001',
  title: 'Synthetic services',
  version: 1,
  issueDate: '2026-11-14',
  dueDate: '2026-12-14',
  status: 'syncing',
  purchaseOrder: 'PO-2048',
  currency: 'SAR',
  customer,
  seller: {
    name: 'Synthetic Seller',
    vatNumber: '300000000000010',
    commercialRegistration: '1010101010',
    address: customer.address,
  },
  lines: [
    {
      description: 'Taxable line',
      quantity: '2',
      unitPrice: '100.00',
      taxRateBps: 1500,
      taxReason: '',
      subtotalHalalas: 20_000,
      taxHalalas: 3_000,
      totalHalalas: 23_000,
    },
  ],
  notes: 'Synthetic only',
  subtotalHalalas: 20_000,
  taxHalalas: 3_000,
  totalHalalas: 23_000,
  wafeqId: null,
  zatcaStatus: 'not_submitted',
  qrCode: null,
  canDownload: false,
  createdAt: '2026-11-14T00:00:00.000Z',
};

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('uses fixed v1 paths, API-key auth, external IDs, and Wafeq idempotency header', async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const client = new WafeqClient(apiKey, async (input, init = {}) => {
    requests.push({ url: String(input), init });
    if (String(input).endsWith('/organization/'))
      return json({ id: 'org-1', name: { en: 'Synthetic org', ar: 'منظمة تجريبية' } });
    if (String(input).includes('/contacts/')) return json({ id: 'contact-1' }, 201);
    if (String(input).includes('/invoices/'))
      return json({ id: 'invoice-1', invoice_number: 'W-1', status: 'DRAFT' }, 201);
    throw new Error('unexpected route');
  });

  assert.deepEqual(await client.getOrganization(), { id: 'org-1', name: 'منظمة تجريبية' });
  assert.deepEqual(await client.createCustomer(customer, 'hr-customer-7', uuid), {
    id: 'contact-1',
  });
  const result = await client.createInvoice(
    invoice,
    { revenueAccountId: 'acc-revenue', standardTaxRateId: 'tax-15', zeroTaxRateId: 'tax-zero' },
    'contact-1',
    uuid,
  );
  assert.deepEqual(result, { id: 'invoice-1', number: 'W-1', status: 'unknown', qrCode: null });

  assert.deepEqual(
    requests.map((request) => request.url),
    [
      'https://api.wafeq.com/v1/organization/',
      'https://api.wafeq.com/v1/contacts/',
      'https://api.wafeq.com/v1/invoices/',
    ],
  );
  const contactInit = requests[1].init;
  assert.equal(new Headers(contactInit.headers).get('authorization'), `Api-Key ${apiKey}`);
  assert.equal(new Headers(contactInit.headers).get('x-wafeq-idempotency-key'), uuid);
  assert.deepEqual(JSON.parse(String(contactInit.body)), {
    name: customer.name,
    email: customer.email,
    tax_registration_number: customer.vatNumber,
    address: customer.address.line,
    city: customer.address.city,
    postal_code: customer.address.postalCode,
    country: 'SA',
    is_customer: true,
    external_id: 'hr-customer-7',
    district: 'Al Olaya',
    building_number: '1234',
    additional_number: '5678',
    phone: '+966500000001',
  });
  const invoiceBody = JSON.parse(String(requests[2].init.body));
  assert.equal(invoiceBody.currency, 'SAR');
  assert.equal(invoiceBody.external_id, invoice.id);
  assert.equal(invoiceBody.purchase_order, 'PO-2048');
  assert.deepEqual(invoiceBody.line_items, [
    {
      description: 'Taxable line',
      account: 'acc-revenue',
      quantity: 2,
      unit_amount: 100,
      tax_rate: 'tax-15',
    },
  ]);
});

test('finds contacts and invoices using exact external_id filters', async () => {
  const urls: string[] = [];
  const client = new WafeqClient(apiKey, async (input) => {
    urls.push(String(input));
    if (String(input).includes('/contacts/'))
      return json({
        count: 1,
        next: null,
        previous: null,
        results: [{ id: 'c-1', external_id: 'customer-X' }],
      });
    return json({
      count: 1,
      next: null,
      previous: null,
      results: [{ id: 'i-1', invoice_number: 'W-2', external_id: 'invoice-X' }],
    });
  });
  assert.deepEqual(await client.findCustomerByExternalId('customer-X'), { id: 'c-1' });
  assert.deepEqual(await client.findInvoiceByExternalId('invoice-X'), {
    id: 'i-1',
    number: 'W-2',
    status: 'unknown',
    qrCode: null,
  });
  assert.match(urls[0], /contacts\/\?external_id=customer-X&page_size=100$/);
  assert.match(urls[1], /invoices\/\?external_id=invoice-X&page_size=100$/);
});

test('preserves the source unit price when fractional quantity rounds line subtotal', async () => {
  let sent: Record<string, unknown> | undefined;
  const client = new WafeqClient(apiKey, async (_input, init = {}) => {
    sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    return json({ id: 'invoice-fractional' }, 201);
  });
  const fractional: FinanceInvoice = {
    ...invoice,
    lines: [
      {
        ...invoice.lines[0],
        quantity: '0.3',
        unitPrice: '1.23',
        subtotalHalalas: 37,
        taxHalalas: 6,
        totalHalalas: 43,
      },
    ],
    subtotalHalalas: 37,
    taxHalalas: 6,
    totalHalalas: 43,
  };
  await client.createInvoice(
    fractional,
    { revenueAccountId: 'acc', standardTaxRateId: 'tax15', zeroTaxRateId: 'tax0' },
    'contact-1',
    uuid,
  );
  const items = sent?.line_items as Array<Record<string, unknown>>;
  assert.equal(fractional.lines[0].subtotalHalalas, 37);
  assert.equal(items[0].quantity, 0.3);
  assert.equal(items[0].unit_amount, 1.23);
});

test('fails closed on malformed lookup responses instead of allowing a duplicate create', async () => {
  const malformed = [
    json({ results: 'not-an-array', count: 1, next: null }),
    json({ results: [{}], count: 1, next: null }),
    json({ results: [{ id: 'c-1' }], count: 1, next: null }),
  ];
  for (const response of malformed) {
    const client = new WafeqClient(apiKey, async () => response.clone());
    await assert.rejects(
      () => client.findCustomerByExternalId('customer-X'),
      (error: unknown) => error instanceof WafeqApiError && error.code === 'invalid_response',
    );
  }
});

test('paginates lookups through the fixed Wafeq route and ignores returned next URLs', async () => {
  const urls: string[] = [];
  const client = new WafeqClient(apiKey, async (input) => {
    urls.push(String(input));
    if (!String(input).includes('&page=2')) {
      return json({
        count: 2,
        next: 'https://attacker.example/steal-key',
        previous: null,
        results: [{ id: 'c-other', external_id: 'other' }],
      });
    }
    return json({
      count: 2,
      next: null,
      previous: 'https://attacker.example/steal-key',
      results: [{ id: 'c-target', external_id: 'customer-X' }],
    });
  });
  assert.deepEqual(await client.findCustomerByExternalId('customer-X'), { id: 'c-target' });
  assert.equal(urls.length, 2);
  assert.equal(
    urls.every((url) => url.startsWith('https://api.wafeq.com/v1/contacts/')),
    true,
  );
  assert.match(urls[1], /page=2$/);
});

test('never sends simplified invoice input to the standard invoice endpoint', async () => {
  let called = false;
  const client = new WafeqClient(apiKey, async () => {
    called = true;
    return json({ id: 'unexpected' });
  });
  await assert.rejects(
    () =>
      client.createInvoice(
        { ...invoice, invoiceType: 'simplified' },
        { revenueAccountId: 'acc', standardTaxRateId: 'tax15', zeroTaxRateId: 'tax0' },
        'contact-1',
        uuid,
      ),
    (error: unknown) =>
      error instanceof WafeqApiError && error.code === 'simplified_invoice_not_supported',
  );
  assert.equal(called, false);
});

test('blocks zero-rated invoice lines when the saved reason is free text without a Wafeq reason-code mapping', async () => {
  let called = false;
  const client = new WafeqClient(apiKey, async () => {
    called = true;
    return json({ id: 'unexpected' });
  });
  const zeroRated: FinanceInvoice = {
    ...invoice,
    lines: [{ ...invoice.lines[0], taxRateBps: 0, taxReason: 'Outside the scope of VAT' }],
  };
  await assert.rejects(
    () =>
      client.createInvoice(
        zeroRated,
        { revenueAccountId: 'acc', standardTaxRateId: 'tax15', zeroTaxRateId: 'tax0' },
        'contact-1',
        uuid,
      ),
    (error: unknown) =>
      error instanceof WafeqApiError && error.code === 'zero_tax_reason_mapping_required',
  );
  assert.equal(called, false);
});

test('reports B2B invoices via the invoice tax-authority action and treats PENDING as nonterminal', async () => {
  let request: { url: string; init: RequestInit } | undefined;
  const client = new WafeqClient(apiKey, async (input, init = {}) => {
    request = { url: String(input), init };
    return json({
      status: 'PENDING',
      reported_ts: '2026-11-14T10:00:00Z',
      metadata: { errors: [], warnings: [] },
    });
  });
  assert.deepEqual(await client.reportInvoice('inv-1', uuid), {
    id: 'inv-1',
    status: 'pending',
    taxAuthorityStatus: 'PENDING',
    reportedAt: '2026-11-14T10:00:00Z',
    qrCode: null,
  });
  assert.equal(request?.url, 'https://api.wafeq.com/v1/invoices/inv-1/tax-authority/report/');
  assert.equal(new Headers(request?.init.headers).get('x-wafeq-idempotency-key'), uuid);
});

test('409 report_in_progress rereads the invoice, and undocumented states remain unknown', async () => {
  const methods: string[] = [];
  const client = new WafeqClient(apiKey, async (_input, init = {}) => {
    methods.push(String(init.method));
    return methods.length === 1
      ? json({ code: 'report_in_progress', detail: 'do not expose this payload' }, 409)
      : json({ id: 'inv-1', invoice_number: 'W-3', tax_authority: { status: 'VALIDATED' } });
  });
  assert.deepEqual(await client.reportInvoice('inv-1', uuid), {
    id: 'inv-1',
    number: 'W-3',
    status: 'unknown',
    taxAuthorityStatus: 'VALIDATED',
    qrCode: null,
  });
  assert.deepEqual(methods, ['POST', 'GET']);
});

test('does not treat accounting status or undocumented report statuses as clearance', async () => {
  const client = new WafeqClient(apiKey, async () =>
    json({ id: 'inv-1', invoice_number: 'W-3', status: 'FINALIZED' }),
  );
  assert.deepEqual((await client.getInvoice('inv-1')).status, 'unknown');
  for (const status of ['VALIDATED', 'ERROR', 'SENT', 'accepted?']) {
    const unknown = new WafeqClient(apiKey, async () =>
      json({ status, reported_ts: '2026-11-14T10:00:00Z', metadata: { errors: [], warnings: [] } }),
    );
    const result = await unknown.reportInvoice('inv-1', uuid);
    assert.equal(result.status, 'unknown', status);
    assert.equal(result.qrCode, null);
  }
});

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../fixtures/wafeq/${name}.json`, import.meta.url), 'utf8'),
  ) as Record<string, unknown>;

test('the real invoice read of a reported invoice carries no tax verdict: it stays unknown', async () => {
  const body = fixture('invoice-retrieve-reported');
  const client = new WafeqClient(apiKey, async () => json(body));
  assert.deepEqual(await client.getInvoice('inv_SyntheticInvoice00000'), {
    id: 'inv_SyntheticInvoice00000',
    number: 'HR-INV-000001',
    status: 'unknown',
    qrCode: null,
  });
});

test('report statuses map to verdicts: REPORTED and CLEARED clear, FAILED rejects, queue states wait', async () => {
  const cases: Array<[string, string]> = [
    ['REPORTED', 'cleared'],
    ['reported', 'cleared'],
    ['CLEARED', 'cleared'],
    ['FAILED', 'rejected'],
    ['REJECTED', 'rejected'],
    ['NOT_CLEARED', 'rejected'],
    ['PENDING', 'pending'],
    ['PROCESSING', 'pending'],
    ['QUEUED', 'pending'],
  ];
  for (const [status, verdict] of cases) {
    const client = new WafeqClient(apiKey, async () =>
      json({ ...fixture('report-reported'), status }),
    );
    const result = await client.reportInvoice('inv-1', uuid);
    assert.equal(result.status, verdict, status);
    assert.equal(result.taxAuthorityStatus, status.toUpperCase());
    assert.equal(result.reportedAt, '2026-11-16T08:06:38Z');
  }
});

test('a tax_authority object on the invoice read is honoured, and a QR is kept only on clearance', async () => {
  const qr = Buffer.from('synthetic TLV payload for the test only').toString('base64');
  const read = (tax: unknown) =>
    new WafeqClient(apiKey, async () =>
      json({ ...fixture('invoice-retrieve-reported'), tax_authority: tax }),
    ).getInvoice('inv_SyntheticInvoice00000');
  const cleared = await read({
    status: 'REPORTED',
    reported_ts: '2026-11-16T08:06:38Z',
    qr_code_data: qr,
  });
  assert.equal(cleared.status, 'cleared');
  assert.equal(cleared.qrCode, qr);
  assert.equal(cleared.reportedAt, '2026-11-16T08:06:38Z');
  const rejected = await read({ status: 'FAILED', qr_code_data: qr });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.qrCode, null);
  const bogus = await read({ status: 'REPORTED', qr_code_data: 'not base64 <script>' });
  assert.equal(bogus.qrCode, null);
});

test('downloads PDF only from the fixed invoice path with a bounded response', async () => {
  let request: { url: string; init: RequestInit } | undefined;
  const bytes = Buffer.from('%PDF-1.4 synthetic');
  const client = new WafeqClient(apiKey, async (input, init = {}) => {
    request = { url: String(input), init };
    return new Response(bytes, { headers: { 'content-type': 'application/pdf' } });
  });
  assert.deepEqual(await client.getInvoicePdf('inv-1'), bytes);
  assert.equal(request?.url, 'https://api.wafeq.com/v1/invoices/inv-1/download/');
  assert.equal(
    new Headers(request?.init.headers).get('accept'),
    'application/pdf, application/json;q=0.9',
  );
  assert.equal(request?.init.redirect, 'error');
  await assert.rejects(
    () => client.getInvoicePdf('https://attacker.test/file'),
    (error: unknown) => error instanceof WafeqApiError && error.code === 'invalid_invoice_id',
  );
});

test('PDF download works with Wafeq content negotiation, which refuses Accept: application/pdf alone', async () => {
  // Wafeq on 2026-11-16: `Accept: application/pdf` → 406; with JSON also acceptable → the PDF.
  const client = new WafeqClient(apiKey, async (_input, init = {}) =>
    new Headers(init.headers).get('accept') === 'application/pdf'
      ? json({ type: 'client_error', errors: [{ code: 'not_acceptable' }] }, 406)
      : new Response(Buffer.from('%PDF-1.7 synthetic'), {
          headers: { 'content-type': 'application/pdf' },
        }),
  );
  assert.equal((await client.getInvoicePdf('inv-1')).subarray(0, 5).toString(), '%PDF-');
  const notPdf = new WafeqClient(apiKey, async () => json({ detail: 'not a pdf' }));
  await assert.rejects(
    () => notPdf.getInvoicePdf('inv-1'),
    (error: unknown) => error instanceof WafeqApiError && error.code === 'invalid_pdf_response',
  );
});

test('redacts provider bodies and API key from auth/rate-limit errors and rejects malformed UUID keys', async () => {
  const client = new WafeqClient(apiKey, async (_input, init = {}) => {
    assert.equal(String(new Headers(init.headers).get('authorization')).includes(apiKey), true);
    return json(
      { code: 'permission_denied', detail: apiKey, url: 'https://private.example/path' },
      401,
    );
  });
  await assert.rejects(
    () => client.getOrganization(),
    (error: unknown) => {
      assert.ok(error instanceof WafeqApiError);
      assert.equal(error.code, 'permission_denied');
      assert.equal(error.status, 401);
      assert.equal(error.message.includes(apiKey), false);
      assert.equal(error.message.includes('private.example'), false);
      return true;
    },
  );
  const limited = new WafeqClient(apiKey, async () => json({ message: 'rate limited' }, 429));
  await assert.rejects(
    () => limited.getOrganization(),
    (error: unknown) => error instanceof WafeqApiError && error.code === 'rate_limited',
  );
  await assert.rejects(
    () => limited.createCustomer(customer, 'cust', 'not-a-uuid'),
    (error: unknown) => error instanceof WafeqApiError && error.code === 'invalid_idempotency_key',
  );
});

test('translates request timeouts without leaking fetch exception details', async () => {
  const client = new WafeqClient(
    apiKey,
    async (_input, init = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error(`secret ${apiKey}`)), {
          once: true,
        });
      }),
  );
  await assert.rejects(
    () => client.getOrganization(),
    (error: unknown) => {
      assert.ok(error instanceof WafeqApiError);
      assert.equal(error.code, 'timeout');
      assert.equal(error.message.includes(apiKey), false);
      return true;
    },
  );
});

test('lists customer contacts across pages leniently and skips supplier-only rows', async () => {
  const urls: string[] = [];
  const client = new WafeqClient(apiKey, async (input, init = {}) => {
    urls.push(String(input));
    assert.equal(init.method, 'GET');
    if (String(input).includes('page=2'))
      return json({
        count: 4,
        next: null,
        results: [{ id: 'c-4', name: { ar: 'عميل اصطناعي', en: 'Synthetic' }, external_id: null }],
      });
    return json({
      count: 4,
      next: 'https://elsewhere.example/ignored',
      results: [
        {
          id: 'c-1',
          name: 'Synthetic One',
          email: null,
          tax_registration_number: '300000000000003',
          city: 'Riyadh',
          postal_code: 12345,
          is_customer: true,
        },
        { id: 'c-2', name: 'Supplier only', is_customer: false },
        { id: 'c-3', name: 'Supplier tagged', relationship: ['SUPPLIER'] },
      ],
    });
  });
  const contacts = await client.listCustomers();
  assert.deepEqual(
    contacts.map((c) => [c.id, c.name, c.nameEnglish, c.vatNumber, c.address.postalCode]),
    [
      ['c-1', 'Synthetic One', '', '300000000000003', '12345'],
      ['c-4', 'عميل اصطناعي', 'Synthetic', '', ''],
    ],
  );
  assert.deepEqual(urls, [
    'https://api.wafeq.com/v1/contacts/?page_size=100',
    'https://api.wafeq.com/v1/contacts/?page_size=100&page=2',
  ]);
  await assert.rejects(
    () => new WafeqClient(apiKey, async () => json({ results: 'no' })).listCustomers(),
    /invalid_response/,
  );
});

test('contact payload omits empty optional fields and names the field Wafeq rejects', async () => {
  const bodies: Record<string, unknown>[] = [];
  const client = new WafeqClient(apiKey, async (_input, init = {}) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    if ('email' in body && !String(body.email).trim())
      return json({ email: ['Enter a valid email address.'] }, 400);
    return json({ id: 'contact-2' }, 201);
  });
  const sparse: FinanceCustomerInput = {
    name: '  عميل بلا بريد  ',
    email: '',
    vatNumber: '   ',
    phone: '',
    address: { line: '', city: ' ', postalCode: '', country: 'SA', district: '' },
  };
  assert.deepEqual(await client.createCustomer(sparse, 'hr-customer-8', uuid), {
    id: 'contact-2',
  });
  assert.deepEqual(bodies[0], {
    name: 'عميل بلا بريد',
    country: 'SA',
    is_customer: true,
    external_id: 'hr-customer-8',
  });

  // The real rejection shape: the field name surfaces, never the message or the value.
  const strict = new WafeqClient(apiKey, async () =>
    json({ email: ['Enter a valid email address.'] }, 400),
  );
  await assert.rejects(
    () => strict.createCustomer(customer, 'hr-customer-9', uuid),
    (error: unknown) => {
      assert.ok(error instanceof WafeqApiError);
      assert.equal(error.code, 'invalid_email');
      assert.equal(error.status, 400);
      assert.equal(error.message.includes('Enter a valid'), false);
      return true;
    },
  );
  const general = new WafeqClient(apiKey, async () =>
    json({ non_field_errors: ['Something'] }, 400),
  );
  await assert.rejects(
    () => general.createCustomer(customer, 'hr-customer-10', uuid),
    (error: unknown) => error instanceof WafeqApiError && error.code === 'invalid_request',
  );
});

test('a duplicate document number is recognised and keeps only the existing document id and status', async () => {
  const client = new WafeqClient(apiKey, async () =>
    json(
      {
        type: 'client_error',
        errors: [
          {
            code: 'duplicate',
            attr: 'document.document_number',
            detail:
              'المستند «HR-INV-000006» موجود مسبقًا: المعرّف «204F5C56-f9ec-444b-a364-d6515543cc65»، الحالة «خطأ»',
          },
        ],
      },
      400,
    ),
  );
  await assert.rejects(
    () => client.reportInvoice('inv-1', uuid),
    (error: unknown) => {
      assert.ok(error instanceof WafeqApiError);
      assert.equal(error.code, 'duplicate_document_number');
      assert.equal(error.status, 400);
      assert.deepEqual(error.existingDocument, {
        id: '204f5c56-f9ec-444b-a364-d6515543cc65',
        status: 'خطأ',
      });
      assert.equal(error.message.includes('HR-INV-000006'), false);
      return true;
    },
  );
});

test('the report step waits longer than ordinary requests before it times out', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let signal: AbortSignal | undefined;
    const client = new WafeqClient(
      apiKey,
      async (_input, init = {}) =>
        new Promise((_resolve, reject) => {
          signal = init.signal ?? undefined;
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    const pending = client.reportInvoice('inv-1', uuid).then(
      () => 'resolved',
      (error: unknown) => (error instanceof WafeqApiError ? error.code : 'other'),
    );
    mock.timers.tick(13_000);
    assert.equal(signal?.aborted, false, 'a report is not cut at the 12 s read timeout');
    mock.timers.tick(40_000);
    assert.equal(signal?.aborted, true);
    assert.equal(await pending, 'timeout');
  } finally {
    mock.timers.reset();
  }
});
