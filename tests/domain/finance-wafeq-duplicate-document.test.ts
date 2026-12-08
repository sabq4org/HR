import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer, type Server } from 'node:http';
import { registerFinance, type WafeqClientLike } from '../../server/finance/routes.js';
import { WafeqApiError, type WafeqInvoiceResult } from '../../server/integrations/wafeq.js';
import { createDatabase, type AsyncDb } from '../../server/database.js';

/**
 * 2026-12-08, HR-INV-000006: the invoice was created in Wafeq, the report call outlived the
 * request timeout, and every later report answered 400 "document number already exists" with the
 * id and status of the e-invoicing document the first report had created. Retrying must link to
 * that document and report nothing new.
 */
const customerBody = {
  name: 'Sample LLC',
  email: 'billing@example.test',
  vatNumber: '',
  address: { line: 'King Road', city: 'Riyadh', postalCode: '12345', country: 'SA' },
};
const quoteBody = (customerId: string) => ({
  customerId,
  title: 'Sample quote',
  issueDate: '2026-12-08',
  validUntil: '2026-12-08',
  notes: '',
  lines: [
    { description: 'Service', quantity: '1', unitPrice: '100.00', taxRateBps: 1500, taxReason: '' },
  ],
});

async function harness(duplicateStatus: string) {
  const db: AsyncDb = await createDatabase();
  const stats = { creates: 0, finds: 0, reports: 0, reportKeys: new Set<string>() };
  let created: WafeqInvoiceResult | null = null;
  const client: WafeqClientLike = {
    getOrganization: async () => ({ id: 'org-test', name: 'Test' }),
    listCustomers: async () => [],
    findCustomerByExternalId: async () => null,
    createCustomer: async () => ({ id: 'w-customer' }),
    getCustomer: async (id) => ({ id }),
    createInvoice: async () => {
      stats.creates++;
      created = { id: 'inv_wafeq_1', number: 'N-1', status: 'unknown', qrCode: null };
      return created;
    },
    findInvoiceByExternalId: async () => {
      stats.finds++;
      return created;
    },
    getInvoice: async (id) => ({ id, status: 'unknown', qrCode: null }),
    reportInvoice: async (_id, key) => {
      stats.reports++;
      stats.reportKeys.add(key);
      throw new WafeqApiError('duplicate_document_number', 400, {
        id: '204f5c56-f9ec-444b-a364-d6515543cc65',
        status: duplicateStatus,
      });
    },
    getInvoicePdf: async () => Buffer.from('%PDF test'),
  };
  const app = express();
  app.use(express.json());
  registerFinance(app, {
    db,
    requireActor: async () => ({ id: 'finance-owner', role: 'hr' }),
    privateMode: true,
    allowedActorId: 'finance-owner',
    createClient: () => client,
  });
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  let n = 0;
  const call = (path: string, body?: unknown, method = 'POST') =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'idempotency-key': `dup-test-${n++}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async <T>(r: Response) => (await r.json()) as T;
  assert.equal((await call('/api/finance/settings/api-key', { apiKey: 'synthetic' })).status, 200);
  const customer = (
    await json<{ customer: { id: string; version: number } }>(
      await call('/api/finance/customers', customerBody),
    )
  ).customer;
  assert.equal(
    (await call(`/api/finance/customers/${customer.id}/sync`, { version: customer.version }))
      .status,
    200,
  );
  assert.equal(
    (
      await call(
        '/api/finance/settings',
        {
          version: 1,
          seller: {
            name: 'Sabq',
            vatNumber: '310000000000003',
            commercialRegistration: '',
            address: { line: 'Riyadh', city: 'Riyadh', postalCode: '1', country: 'SA' },
          },
          revenueAccountId: 'revenue',
          standardTaxRateId: 'tax15',
          zeroTaxRateId: '',
        },
        'PATCH',
      )
    ).status,
    200,
  );
  const quote = (
    await json<{ quote: { id: string; version: number } }>(
      await call('/api/finance/quotes', quoteBody(customer.id)),
    )
  ).quote;
  const invoice = (
    await json<{ invoice: { id: string; version: number } }>(
      await call(`/api/finance/quotes/${quote.id}/convert`, {
        version: quote.version,
        issueDate: '2026-12-08',
        dueDate: '2026-12-08',
      }),
    )
  ).invoice;
  return {
    db,
    stats,
    invoice,
    call,
    json,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await db.close();
    },
  };
}

test('duplicate e-invoicing document in an error state: links, reports nothing new, creates nothing', async () => {
  const h = await harness('خطأ');
  try {
    type Body = {
      error?: { code: string };
      document?: { id: string | null; status: string | null; wafeqInvoiceId: string };
      invoice: { status: string; wafeqId: string; syncMessage?: string; canDownload: boolean };
    };
    const first = await h.call(`/api/finance/invoices/${h.invoice.id}/sync`, {
      version: h.invoice.version,
    });
    assert.equal(first.status, 409);
    const body = await h.json<Body>(first);
    assert.equal(body.error?.code, 'WAFEQ_EINVOICE_DOCUMENT_EXISTS');
    assert.deepEqual(body.document, {
      id: '204f5c56-f9ec-444b-a364-d6515543cc65',
      status: 'خطأ',
      wafeqInvoiceId: 'inv_wafeq_1',
    });
    assert.equal(body.invoice.status, 'reconciliation_required');
    assert.equal(body.invoice.wafeqId, 'inv_wafeq_1');
    assert.equal(body.invoice.canDownload, false);
    assert.match(body.invoice.syncMessage ?? '', /موجود مسبقًا/);
    const before = await h.db.read<{ idempotency_key: string; report_idempotency_key: string }>(
      "SELECT idempotency_key,report_idempotency_key FROM finance_provider_operations WHERE resource_type='invoice'",
    );

    const second = await h.call(`/api/finance/invoices/${h.invoice.id}/sync`, {
      version: h.invoice.version,
    });
    assert.equal(second.status, 409);
    assert.equal(h.stats.creates, 1, 'the retry found the Wafeq invoice instead of creating one');
    assert.equal(h.stats.reportKeys.size, 1, 'the stored report key is reused, never rotated');
    const after = await h.db.read<{
      state: string;
      idempotency_key: string;
      report_idempotency_key: string;
    }>(
      "SELECT state,idempotency_key,report_idempotency_key FROM finance_provider_operations WHERE resource_type='invoice'",
    );
    assert.equal(after.length, 1);
    assert.equal(after[0].state, 'reconciliation_required');
    assert.equal(after[0].idempotency_key, before[0].idempotency_key);
    assert.equal(after[0].report_idempotency_key, before[0].report_idempotency_key);
  } finally {
    await h.close();
  }
});

test('duplicate document that Wafeq already shows as REPORTED settles the invoice as cleared', async () => {
  const h = await harness('REPORTED');
  try {
    const response = await h.call(`/api/finance/invoices/${h.invoice.id}/sync`, {
      version: h.invoice.version,
    });
    assert.equal(response.status, 200);
    const body = await h.json<{ invoice: { status: string; wafeqId: string } }>(response);
    assert.equal(body.invoice.status, 'cleared');
    assert.equal(body.invoice.wafeqId, 'inv_wafeq_1');
    assert.equal(h.stats.creates, 1);
  } finally {
    await h.close();
  }
});
