import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  ArrowRight,
  CircleAlert,
  ClipboardList,
  DownloadCloud,
  FileText,
  LoaderCircle,
  Plus,
  Printer,
  RefreshCw,
  Settings2,
  Users,
  WalletCards,
  X,
} from 'lucide-react';
import type {
  FinanceAddress,
  FinanceCatalogItem,
  FinanceCatalogItemInput,
  FinanceDocumentType,
  FinanceLineInput,
  FinanceCustomer,
  FinanceCustomerInput,
  FinanceInvoice,
  FinanceOverview,
  FinanceQuote,
  FinanceQuoteInput,
  FinanceSeller,
  FinanceSettings,
} from '../../shared/finance';
import { CustomerCard } from './CustomerCard';
import { ExportPdfButton } from './ExportPdf';
import { WafeqImportModal } from './WafeqImport';
import type { InvoiceLedgerState, LedgerAccount, LedgerOverview } from '../../shared/ledger';
import { InvoicePaymentForm } from './InvoicePaymentForm';
import { useSearchParams } from 'react-router-dom';
import { api, ConfirmDialog, Modal, PageHeading, useApp } from '../lib';
import { CustomerStatementModal } from './Statement';
import {
  InvoicePaper,
  QuotePaper,
  Status,
  documentTypeShort,
  quoteStatus,
  invoiceStatusText,
  invoiceStatusKind,
} from './paper';
import { completeSeller, financeCountries } from '../../shared/finance';
import './finance.css';

export { Status } from './paper';

type Tab = 'customers' | 'catalog' | 'quotes' | 'invoices' | 'settings';
const documentTypeText: Record<FinanceDocumentType, { label: string; hint: string }> = {
  standard: {
    label: 'فاتورة ضريبية (B2B) · 15٪',
    hint: 'لمنشأة لها رقم ضريبي. البنود بضريبة 15٪، ويمكن جعل بند بعينه بدون ضريبة مع ذكر السبب.',
  },
  simplified: {
    label: 'فاتورة ضريبية مبسطة (B2C) · 15٪',
    hint: 'لعميل فرد أو جهة بلا رقم ضريبي. البنود بضريبة 15٪.',
  },
  zero_rated: {
    label: 'فاتورة ضريبية بنسبة صفرية (تصدير) · 0٪',
    hint: 'خدمة لعميل خارج المملكة. تبقى فاتورة ضريبية تُرسل للهيئة، وكل البنود 0٪ مع سبب الإعفاء.',
  },
  out_of_scope: {
    label: 'فاتورة غير ضريبية (خارج النطاق)',
    hint: 'لمبلغ ليس مقابل خدمة أو بيع، مثل تعويض أو منحة. بلا ضريبة ولا QR، ولا تُرسل للهيئة.',
  },
};
const zeroLines = (type: FinanceDocumentType) => type === 'zero_rated' || type === 'out_of_scope';
// Default wording only; the user can change it per line before saving.
const defaultZeroReason = (type: FinanceDocumentType) =>
  type === 'out_of_scope' ? 'خارج نطاق ضريبة القيمة المضافة' : 'تصدير خدمات لعميل غير مقيم';
const blankLine = (type: FinanceDocumentType = 'standard'): FinanceLineInput => ({
  description: '',
  quantity: '1',
  unitPrice: '0.00',
  taxRateBps: zeroLines(type) ? 0 : 1500,
  taxReason: zeroLines(type) ? defaultZeroReason(type) : '',
});
const blankCatalogItem = (): FinanceCatalogItemInput => ({
  description: '',
  unitPrice: '0.00',
  taxRateBps: 1500,
  taxReason: '',
});
// A B2B tax invoice needs a business customer; individuals go through the simplified type.
const blockedConversion = (quote: FinanceQuote) =>
  quote.customer.type === 'individual' && (quote.documentType ?? 'standard') === 'standard';
const isBlankLine = (line: FinanceLineInput) =>
  !line.description.trim() && (Number(line.unitPrice) || 0) === 0;
const blankAddress = (): FinanceAddress => ({ line: '', city: '', postalCode: '', country: 'SA' });
const blankCustomer = (): FinanceCustomerInput => ({
  name: '',
  email: '',
  vatNumber: '',
  address: blankAddress(),
  nameEnglish: '',
  type: 'business',
  commercialRegistration: '',
  phone: '',
  mobile: '',
  notes: '',
});
const today = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date());
const money = (halalas: number) =>
  new Intl.NumberFormat('en-SA', {
    style: 'currency',
    currency: 'SAR',
    maximumFractionDigits: 2,
  }).format(halalas / 100);
function mutationKey(path: string, ref: MutableRefObject<Record<string, string>>) {
  return ref.current[path] ?? (ref.current[path] = crypto.randomUUID());
}
function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'تعذّر إكمال العملية. أعد المحاولة.';
}
export function Alert({ children }: { children: string }) {
  return (
    <p className="fin-alert" role="alert">
      <CircleAlert size={17} />
      {children}
    </p>
  );
}
export function FormPage({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <section className="fin-form-page" aria-labelledby="fin-form-title">
      <header className="fin-form-page-head">
        <button type="button" className="button secondary small" onClick={close}>
          <ArrowRight size={16} />
          رجوع
        </button>
        <h2 id="fin-form-title">{title}</h2>
      </header>
      {children}
    </section>
  );
}
export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="fin-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function FinancePage({ embedded = false }: { embedded?: boolean } = {}) {
  const { data, notify } = useApp();
  const [searchParams, setSearchParams] = useSearchParams();
  const access = (data as typeof data & { financeAccess?: boolean }).financeAccess === true;
  const [overview, setOverview] = useState<FinanceOverview | null>(null);
  const [tab, setTab] = useState<Tab>(() =>
    searchParams.get('tab') === 'settings' ? 'settings' : 'customers',
  );
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState('');
  const [dialog, setDialog] = useState<'customer' | 'catalog' | 'quote' | 'convert' | null>(null);
  const openForm = (kind: 'customer' | 'catalog' | 'quote' | 'convert') => {
    setDialog(kind);
    setSearchParams((params) => {
      const next = new URLSearchParams(params);
      next.set('form', kind);
      return next;
    });
    window.scrollTo({ top: 0 });
  };
  useEffect(() => {
    if (!searchParams.get('form')) setDialog(null);
  }, [searchParams]);
  const [selectedItem, setSelectedItem] = useState<FinanceCatalogItem | null>(null);
  const [catalogForm, setCatalogForm] = useState<FinanceCatalogItemInput>(blankCatalogItem());
  const [catalogPick, setCatalogPick] = useState('');
  const [selectedCustomer, setSelectedCustomer] = useState<FinanceCustomer | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<FinanceQuote | null>(null);
  const [preview, setPreview] = useState<FinanceQuote | null>(null);
  // A document saved before the company details were complete borrows the empty fields from the
  // current settings; whatever it froze at the time stays as it was.
  const docSeller = (seller: FinanceSeller) =>
    overview ? completeSeller(seller, overview.settings.seller) : seller;
  const [importing, setImporting] = useState(false);
  const [cardCustomer, setCardCustomer] = useState<FinanceCustomer | null>(null);
  const [statementCustomer, setStatementCustomer] = useState<FinanceCustomer | null>(null);
  const [customerForm, setCustomerForm] = useState<FinanceCustomerInput>(blankCustomer());
  const foreign = customerForm.address.country !== 'SA';
  const [quoteForm, setQuoteForm] = useState<FinanceQuoteInput>(() => ({
    customerId: '',
    documentType: 'standard',
    title: '',
    issueDate: today(),
    validUntil: '',
    notes: '',
    lines: [blankLine()],
  }));
  const [settingsForm, setSettingsForm] = useState<FinanceSettings | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [switching, setSwitching] = useState<{
    apiKey: string;
    target: { from: { id: string; name: string }; to: { id: string; name: string } } | null;
    error: string;
  } | null>(null);
  const [convertDates, setConvertDates] = useState({ issueDate: today(), dueDate: '' });
  const [purchaseOrder, setPurchaseOrder] = useState('');
  const [finalInvoice, setFinalInvoice] = useState<FinanceInvoice | null>(null);
  const [cancelling, setCancelling] = useState<
    { kind: 'quote'; doc: FinanceQuote } | { kind: 'invoice'; doc: FinanceInvoice } | null
  >(null);
  const [cancelError, setCancelError] = useState('');
  const [ledgerAccounts, setLedgerAccounts] = useState<LedgerAccount[]>([]);
  const [ledgerInvoices, setLedgerInvoices] = useState<InvoiceLedgerState[]>([]);
  const [receiptInvoice, setReceiptInvoice] = useState<FinanceInvoice | null>(null);
  const keys = useRef<Record<string, string>>({});
  const loadLedger = useCallback(async () => {
    try {
      const ledger = await api<LedgerOverview>('/finance/ledger');
      if (!ledger.initialized) {
        setLedgerAccounts([]);
        setLedgerInvoices([]);
        return;
      }
      const invoices = await api<{ invoices: InvoiceLedgerState[] }>('/finance/ledger/invoices');
      setLedgerAccounts(ledger.accounts);
      setLedgerInvoices(invoices.invoices);
    } catch {
      setLedgerAccounts([]);
      setLedgerInvoices([]);
    }
  }, []);
  const load = useCallback(async () => {
    setLoadError('');
    try {
      const result = await api<FinanceOverview>('/finance');
      setOverview(result);
      setSettingsForm(result.settings);
      await loadLedger();
    } catch (error) {
      setLoadError(errorText(error));
    }
  }, [loadLedger]);
  useEffect(() => {
    if (access) void load();
  }, [access, load]);
  const update = <K extends keyof FinanceSettings>(key: K, value: FinanceSettings[K]) =>
    setSettingsForm((old) => (old ? { ...old, [key]: value } : old));
  const updateBank = (key: keyof NonNullable<FinanceSeller['bankAccount']>, value: string) => {
    if (!settingsForm) return;
    const current = settingsForm.seller.bankAccount ?? {
      beneficiaryName: '',
      bankName: '',
      accountNumber: '',
      iban: '',
    };
    update('seller', { ...settingsForm.seller, bankAccount: { ...current, [key]: value } });
  };
  const mutate = async <T,>(path: string, method: 'POST' | 'PATCH', body: unknown) => {
    const result = await api<T>(path, {
      method,
      headers: { 'Idempotency-Key': mutationKey(path, keys) },
      body: JSON.stringify(body),
    });
    delete keys.current[path];
    return result;
  };
  const beginCustomer = (customer?: FinanceCustomer) => {
    setSelectedCustomer(customer ?? null);
    setCustomerForm(
      customer
        ? { ...blankCustomer(), ...customer, address: { ...blankAddress(), ...customer.address } }
        : blankCustomer(),
    );
    openForm('customer');
  };
  const beginQuote = (quote?: FinanceQuote) => {
    setSelectedQuote(quote ?? null);
    setQuoteForm(
      quote
        ? {
            customerId: quote.customerId,
            documentType: quote.documentType ?? 'standard',
            ...(quote.language ? { language: quote.language } : {}),
            title: quote.title,
            issueDate: quote.issueDate,
            validUntil: quote.validUntil,
            notes: quote.notes,
            lines: quote.lines.map(
              ({ description, quantity, unitPrice, taxRateBps, taxReason }) => ({
                description,
                quantity,
                unitPrice,
                taxRateBps,
                taxReason,
              }),
            ),
          }
        : {
            customerId: overview?.customers[0]?.id ?? '',
            documentType: 'standard',
            title: '',
            issueDate: today(),
            validUntil: '',
            notes: '',
            lines: [blankLine()],
          },
    );
    setCatalogPick('');
    openForm('quote');
  };
  const quoteType = quoteForm.documentType ?? 'standard';
  // Switching the document type re-applies its tax rule to every line.
  const changeDocumentType = (type: FinanceDocumentType) =>
    setQuoteForm((form) => ({
      ...form,
      documentType: type,
      lines: form.lines.map((line) =>
        zeroLines(type)
          ? { ...line, taxRateBps: 0, taxReason: defaultZeroReason(type) }
          : zeroLines(form.documentType ?? 'standard')
            ? { ...line, taxRateBps: 1500, taxReason: '' }
            : line,
      ),
    }));
  const insertCatalogItem = () => {
    const item = overview?.catalog.find((x) => x.id === catalogPick);
    if (!item) return;
    const line: FinanceLineInput = zeroLines(quoteType)
      ? {
          description: item.description,
          quantity: '1',
          unitPrice: item.unitPrice,
          taxRateBps: 0,
          taxReason: defaultZeroReason(quoteType),
        }
      : {
          description: item.description,
          quantity: '1',
          unitPrice: item.unitPrice,
          taxRateBps: item.taxRateBps,
          taxReason: item.taxReason,
        };
    setQuoteForm((form) => {
      const lines = form.lines.filter((x, n) => !(n === form.lines.length - 1 && isBlankLine(x)));
      return { ...form, lines: [...lines, line] };
    });
    setCatalogPick('');
  };
  const beginCatalogItem = (item?: FinanceCatalogItem) => {
    setSelectedItem(item ?? null);
    setCatalogForm(
      item
        ? {
            description: item.description,
            unitPrice: item.unitPrice,
            taxRateBps: item.taxRateBps,
            taxReason: item.taxReason,
          }
        : blankCatalogItem(),
    );
    openForm('catalog');
  };
  const saveCatalogItem = async (item: FinanceCatalogItem | null, active: boolean) => {
    const path = item ? `/finance/catalog/${item.id}` : '/finance/catalog';
    const body = item
      ? { ...(dialog === 'catalog' ? catalogForm : item), version: item.version, active }
      : catalogForm;
    setBusy(item ? `catalog:${item.id}` : 'catalog');
    setLoadError('');
    try {
      const result = await mutate<{ item: FinanceCatalogItem }>(
        path,
        item ? 'PATCH' : 'POST',
        body,
      );
      setOverview((o) =>
        o
          ? {
              ...o,
              catalog: item
                ? o.catalog.map((x) => (x.id === item.id ? result.item : x))
                : [result.item, ...o.catalog],
            }
          : o,
      );
      if (dialog === 'catalog') closeDialog();
      notify(active ? 'تم حفظ البند.' : 'أُخفي البند من قائمة الإدراج.');
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  // Entry forms open as their own page (?form=...) so browser back returns to the list.
  const closeDialog = () => {
    setDialog(null);
    if (searchParams.get('form'))
      setSearchParams((params) => {
        const next = new URLSearchParams(params);
        next.delete('form');
        return next;
      });
  };
  const onCustomerSave = async (event: FormEvent) => {
    event.preventDefault();
    const path = selectedCustomer
      ? `/finance/customers/${selectedCustomer.id}`
      : '/finance/customers';
    setBusy('customer');
    setLoadError('');
    try {
      const result = await mutate<{ customer: FinanceCustomer }>(
        path,
        selectedCustomer ? 'PATCH' : 'POST',
        { ...customerForm, ...(selectedCustomer ? { version: selectedCustomer.version } : {}) },
      );
      setOverview((o) =>
        o
          ? {
              ...o,
              customers: [
                result.customer,
                ...o.customers.filter((x) => x.id !== result.customer.id),
              ],
            }
          : o,
      );
      closeDialog();
      notify(selectedCustomer ? 'تم حفظ بيانات العميل.' : 'تم إضافة العميل.');
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  const onQuoteSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!quoteForm.customerId) return;
    const path = selectedQuote ? `/finance/quotes/${selectedQuote.id}` : '/finance/quotes';
    setBusy('quote');
    setLoadError('');
    try {
      const result = await mutate<{ quote: FinanceQuote }>(path, selectedQuote ? 'PATCH' : 'POST', {
        ...quoteForm,
        ...(selectedQuote ? { version: selectedQuote.version } : {}),
      });
      setOverview((o) =>
        o
          ? { ...o, quotes: [result.quote, ...o.quotes.filter((x) => x.id !== result.quote.id)] }
          : o,
      );
      closeDialog();
      notify('تم حفظ عرض السعر.');
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  const syncCustomer = async (customer: FinanceCustomer) => {
    const path = `/finance/customers/${customer.id}/sync`;
    setBusy(`customer:${customer.id}`);
    setLoadError('');
    try {
      const result = await mutate<{ customer: FinanceCustomer }>(path, 'POST', {
        version: customer.version,
      });
      setOverview((o) =>
        o
          ? {
              ...o,
              customers: o.customers.map((x) => (x.id === customer.id ? result.customer : x)),
            }
          : o,
      );
    } catch (e) {
      setLoadError(errorText(e));
      await load();
    } finally {
      setBusy('');
    }
  };
  const beginConvert = (quote: FinanceQuote) => {
    setSelectedQuote(quote);
    setConvertDates({ issueDate: today(), dueDate: quote.validUntil || '' });
    openForm('convert');
  };
  const convertQuote = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedQuote) return;
    const path = `/finance/quotes/${selectedQuote.id}/convert`;
    setBusy('convert');
    try {
      const result = await mutate<{ invoice: FinanceInvoice }>(path, 'POST', {
        version: selectedQuote.version,
        ...convertDates,
        purchaseOrder,
      });
      setOverview((o) =>
        o
          ? {
              ...o,
              invoices: [result.invoice, ...o.invoices],
              quotes: o.quotes.map((q) =>
                q.id === selectedQuote.id
                  ? { ...q, status: 'converted', invoiceId: result.invoice.id }
                  : q,
              ),
            }
          : o,
      );
      closeDialog();
      setTab('invoices');
      notify('تم إنشاء مسودة فاتورة بنجاح، ويمكنك إصدارها من صفحة الفواتير.');
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  const saveSettings = async (event: FormEvent) => {
    event.preventDefault();
    if (!settingsForm) return;
    setBusy('settings');
    setLoadError('');
    try {
      const result = await mutate<{ settings: FinanceSettings }>('/finance/settings', 'PATCH', {
        version: settingsForm.version,
        seller: settingsForm.seller,
        revenueAccountId: settingsForm.revenueAccountId,
        standardTaxRateId: settingsForm.standardTaxRateId,
        zeroTaxRateId: settingsForm.zeroTaxRateId,
      });
      setOverview((o) => (o ? { ...o, settings: result.settings } : o));
      setSettingsForm(result.settings);
      notify('تم حفظ إعدادات الفوترة.');
    } catch (e) {
      setLoadError(errorText(e));
      await load();
    } finally {
      setBusy('');
    }
  };
  const saveKey = async (event: FormEvent) => {
    event.preventDefault();
    setBusy('key');
    try {
      const result = await mutate<{ settings: FinanceSettings }>(
        '/finance/settings/api-key',
        'POST',
        { apiKey },
      );
      setApiKey('');
      setOverview((o) => (o ? { ...o, settings: result.settings } : o));
      setSettingsForm(result.settings);
      notify('تم حفظ مفتاح وافق دون عرضه مجددًا.');
    } catch (e) {
      setApiKey('');
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  const testConnection = async () => {
    setBusy('test');
    try {
      const result = await mutate<{ settings: FinanceSettings }>(
        '/finance/settings/test',
        'POST',
        {},
      );
      setOverview((o) => (o ? { ...o, settings: result.settings } : o));
      setSettingsForm(result.settings);
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  // Two steps: the key is checked against Wafeq first, then the owner confirms the organization
  // it belongs to. The key lives only in this dialog's state and is cleared when it closes.
  const switchOrganization = async () => {
    if (!switching?.apiKey) return;
    setBusy('switch');
    try {
      const result = await mutate<{
        settings: FinanceSettings;
        reset: { customers: number; operations: number };
      }>('/finance/settings/switch-organization', 'POST', {
        apiKey: switching.apiKey,
        ...(switching.target ? { confirmOrganizationId: switching.target.to.id } : {}),
      });
      setSwitching(null);
      setOverview((o) => (o ? { ...o, settings: result.settings } : o));
      setSettingsForm(result.settings);
      notify(
        `تم الانتقال إلى المؤسسة الجديدة وفُك ربط ${result.reset.customers} عميل. أعد مزامنة العملاء.`,
      );
      await load();
    } catch (e) {
      const failure = e as { code?: string; payload?: unknown };
      const preview = (
        failure.payload as {
          switch?: { from: { id: string; name: string }; to: { id: string; name: string } };
        } | null
      )?.switch;
      if (failure.code === 'WAFEQ_SWITCH_CONFIRMATION_REQUIRED' && preview)
        setSwitching((s) => (s ? { ...s, target: preview, error: '' } : s));
      else setSwitching((s) => (s ? { ...s, error: errorText(e) } : s));
    } finally {
      setBusy('');
    }
  };
  const cancelDocument = async () => {
    if (!cancelling) return;
    const { kind, doc } = cancelling;
    setBusy(`cancel:${doc.id}`);
    setCancelError('');
    try {
      if (kind === 'quote') {
        const result = await mutate<{ quote: FinanceQuote }>(
          `/finance/quotes/${doc.id}/cancel`,
          'POST',
          { version: doc.version },
        );
        setOverview((o) =>
          o ? { ...o, quotes: o.quotes.map((x) => (x.id === doc.id ? result.quote : x)) } : o,
        );
      } else {
        const result = await mutate<{ invoice: FinanceInvoice }>(
          `/finance/invoices/${doc.id}/cancel`,
          'POST',
          { version: doc.version },
        );
        setOverview((o) =>
          o ? { ...o, invoices: o.invoices.map((x) => (x.id === doc.id ? result.invoice : x)) } : o,
        );
      }
      setCancelling(null);
    } catch (e) {
      setCancelError(errorText(e));
      await load();
    } finally {
      setBusy('');
    }
  };
  const invoiceSync = async (
    invoice: FinanceInvoice,
    action: 'sync' | 'refresh',
    confirmDuplicateOf?: string,
  ) => {
    const path = `/finance/invoices/${invoice.id}/${action}`;
    setBusy(`invoice:${invoice.id}`);
    try {
      const result = await mutate<{ invoice: FinanceInvoice }>(
        path,
        'POST',
        action === 'sync'
          ? { version: invoice.version, ...(confirmDuplicateOf ? { confirmDuplicateOf } : {}) }
          : {},
      );
      setOverview((o) =>
        o
          ? { ...o, invoices: o.invoices.map((x) => (x.id === invoice.id ? result.invoice : x)) }
          : o,
      );
    } catch (e) {
      const twin =
        (e as { code?: string; payload?: { duplicateOf?: { number?: unknown } } }).code ===
        'POSSIBLE_DUPLICATE_INVOICE'
          ? (e as { payload?: { duplicateOf?: { number?: unknown } } }).payload?.duplicateOf?.number
          : undefined;
      if (
        typeof twin === 'string' &&
        !confirmDuplicateOf &&
        window.confirm(
          `${errorText(e)}\n\nهل ${invoice.number} فاتورة مستقلة عن ${twin} وتريد إرسالها إلى وافق؟`,
        )
      ) {
        setBusy('');
        await invoiceSync(invoice, action, twin);
        return;
      }
      setLoadError(errorText(e));
      await load();
    } finally {
      setBusy('');
    }
  };
  const confirmReported = async (invoice: FinanceInvoice) => {
    if (
      !window.confirm(
        `هل تُظهر وافق أن ${invoice.number} «تم التبليغ» للهيئة؟ سيتحقق النظام من رمز الهيئة في ملف وافق الرسمي قبل قبول التأكيد، ويُسجَّل التأكيد باسمك في سجل التدقيق.`,
      )
    )
      return;
    setBusy(`invoice:${invoice.id}`);
    try {
      const result = await mutate<{ invoice: FinanceInvoice }>(
        `/finance/invoices/${invoice.id}/confirm-reported`,
        'POST',
        { version: invoice.version },
      );
      setOverview((o) =>
        o
          ? { ...o, invoices: o.invoices.map((x) => (x.id === invoice.id ? result.invoice : x)) }
          : o,
      );
    } catch (e) {
      setLoadError(errorText(e));
      await load();
    } finally {
      setBusy('');
    }
  };
  const download = async (invoice: FinanceInvoice) => {
    setBusy(`pdf:${invoice.id}`);
    try {
      const response = await fetch(`/api/finance/invoices/${encodeURIComponent(invoice.id)}/pdf`);
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error?.message || 'تعذّر تنزيل نسخة الفاتورة.');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${invoice.number}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setBusy('');
    }
  };
  const totals = useMemo(
    () =>
      quoteForm.lines.reduce(
        (sum, line) => {
          const sub = Math.round(
            (Number(line.quantity) || 0) * (Number(line.unitPrice) || 0) * 100,
          );
          const tax = Math.round((sub * line.taxRateBps) / 10000);
          return { sub: sum.sub + sub, tax: sum.tax + tax };
        },
        { sub: 0, tax: 0 },
      ),
    [quoteForm.lines],
  );

  if (!access)
    return (
      <section className="finance-page">
        <PageHeading title="المالية" subtitle="لا تتوفر لك صلاحية دخول هذا القسم." />
      </section>
    );
  return (
    <section className={`finance-page${embedded ? ' embedded' : ''}`} dir="rtl">
      {!embedded && (
        <PageHeading
          title="المالية"
          subtitle="العملاء وعروض الأسعار والفواتير المرتبطة بوافق."
          action={
            <button className="button secondary" onClick={() => void load()} disabled={!!busy}>
              <RefreshCw size={16} />
              تحديث البيانات
            </button>
          }
        />
      )}
      <div className="fin-banner">
        <div>
          <b>مساحة مالية خاصة</b>
          <span>
            لا يُرسل عرض السعر إلى العميل من هذه الصفحة. إصدار الفاتورة ومزامنتها إجراء منفصل.
          </span>
        </div>
        <div className="fin-connection">
          <span className={`fin-connection-dot ${overview?.settings.canSync ? 'ready' : ''}`} />
          {overview?.settings.connectionMessage || 'جارٍ قراءة حالة الربط'}
        </div>
      </div>
      {loadError && <Alert>{loadError}</Alert>}
      {!overview ? (
        <section className="fin-loading" aria-live="polite">
          {loadError ? (
            <button className="button secondary" onClick={() => void load()}>
              إعادة المحاولة
            </button>
          ) : (
            <>
              <LoaderCircle className="spin" size={20} /> جارٍ تحميل مساحة المالية…
            </>
          )}
        </section>
      ) : dialog ? null : (
        <>
          <nav className="fin-tabs" aria-label="أقسام المالية">
            {(
              [
                ['customers', 'العملاء', Users],
                ['catalog', 'البنود المحفوظة', ClipboardList],
                ['quotes', 'عروض الأسعار', FileText],
                ['invoices', 'الفواتير', WalletCards],
                ['settings', 'إعدادات وافق', Settings2],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                className={tab === id ? 'active' : ''}
                aria-current={tab === id ? 'page' : undefined}
                onClick={() => setTab(id)}
              >
                <Icon size={17} />
                {label}
              </button>
            ))}
          </nav>
          {tab === 'customers' && (
            <section className="fin-section">
              <div className="fin-section-head">
                <div>
                  <h2>العملاء</h2>
                  <p>بيانات العميل المستخدمة في عروض الأسعار والفواتير.</p>
                </div>
                <div className="fin-section-actions">
                  {overview.settings.canSync && (
                    <button className="button secondary" onClick={() => setImporting(true)}>
                      <DownloadCloud size={17} />
                      استيراد من وافق
                    </button>
                  )}
                  <button className="button primary" onClick={() => beginCustomer()}>
                    <Plus size={17} />
                    إضافة عميل
                  </button>
                </div>
              </div>
              {overview.customers.length ? (
                <div className="fin-table-wrap">
                  <table className="fin-table">
                    <thead>
                      <tr>
                        <th>اسم العميل</th>
                        <th>الرقم الضريبي</th>
                        <th>الحالة في وافق</th>
                        <th>إجراءات</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.customers.map((c) => (
                        <tr key={c.id}>
                          <td>
                            <button
                              className="fin-customer-link"
                              title="عرض بيانات العميل"
                              onClick={() => setCardCustomer(c)}
                            >
                              <b>{c.name}</b>
                            </button>
                            <small>{c.email || 'لا يوجد بريد'}</small>
                          </td>
                          <td>{c.vatNumber || '—'}</td>
                          <td>
                            <Status
                              text={
                                c.syncStatus === 'synced'
                                  ? 'متزامن'
                                  : c.syncStatus === 'error'
                                    ? c.syncMessage || 'تعذرت المزامنة'
                                    : 'غير متزامن'
                              }
                              kind={
                                c.syncStatus === 'synced'
                                  ? 'good'
                                  : c.syncStatus === 'error'
                                    ? 'bad'
                                    : 'neutral'
                              }
                            />
                          </td>
                          <td className="fin-actions">
                            <button className="text-button" onClick={() => beginCustomer(c)}>
                              تعديل
                            </button>
                            <button className="text-button" onClick={() => setStatementCustomer(c)}>
                              كشف حساب
                            </button>
                            <button
                              className="text-button"
                              disabled={
                                !overview.settings.canSync ||
                                c.type === 'individual' ||
                                busy === `customer:${c.id}`
                              }
                              onClick={() => void syncCustomer(c)}
                            >
                              {busy === `customer:${c.id}`
                                ? 'جارٍ المزامنة…'
                                : c.type === 'individual'
                                  ? 'مزامنة غير مدعومة'
                                  : 'مزامنة وافق'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty title="لا يوجد عملاء بعد" detail="أضف بيانات العميل لتبدأ إعداد عرض سعر." />
              )}
            </section>
          )}
          {tab === 'catalog' && (
            <section className="fin-section">
              <div className="fin-section-head">
                <div>
                  <h2>البنود المحفوظة</h2>
                  <p>احفظ الخدمات المتكررة بسعرها وضريبتها، ثم أدرجها في عرض السعر بضغطة.</p>
                </div>
                <button className="button primary" onClick={() => beginCatalogItem()}>
                  <Plus size={17} />
                  إضافة بند محفوظ
                </button>
              </div>
              {overview.catalog.length ? (
                <div className="fin-table-wrap">
                  <table className="fin-table">
                    <thead>
                      <tr>
                        <th>الوصف</th>
                        <th>سعر الوحدة</th>
                        <th>الضريبة</th>
                        <th>الحالة</th>
                        <th>إجراءات</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.catalog.map((item) => (
                        <tr key={item.id}>
                          <td>
                            <b>{item.description}</b>
                            {item.taxRateBps === 0 && <small>{item.taxReason}</small>}
                          </td>
                          <td className="num">{money(Math.round(Number(item.unitPrice) * 100))}</td>
                          <td>{item.taxRateBps === 0 ? 'بدون ضريبة' : '15٪'}</td>
                          <td>
                            <Status
                              text={item.active ? 'متاح للإدراج' : 'مخفي'}
                              kind={item.active ? 'good' : 'neutral'}
                            />
                          </td>
                          <td className="fin-actions">
                            <button className="text-button" onClick={() => beginCatalogItem(item)}>
                              تعديل
                            </button>
                            <button
                              className="text-button"
                              disabled={busy === `catalog:${item.id}`}
                              onClick={() => void saveCatalogItem(item, !item.active)}
                            >
                              {item.active ? 'إخفاء' : 'إظهار'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="لا توجد بنود محفوظة بعد"
                  detail="أضف الخدمات التي تتكرر في عروضك لتدرجها مباشرة."
                />
              )}
            </section>
          )}
          {tab === 'quotes' && (
            <section className="fin-section">
              <div className="fin-section-head">
                <div>
                  <h2>عروض الأسعار</h2>
                  <p>العروض محفوظة كمسودات قابلة للتعديل قبل تحويلها إلى مسودة فاتورة.</p>
                </div>
                <button
                  className="button primary"
                  onClick={() => beginQuote()}
                  disabled={!overview.customers.length}
                >
                  <Plus size={17} />
                  عرض سعر جديد
                </button>
              </div>
              {overview.quotes.length ? (
                <div className="fin-table-wrap">
                  <table className="fin-table">
                    <thead>
                      <tr>
                        <th>رقم العرض</th>
                        <th>العميل</th>
                        <th>النوع</th>
                        <th>العنوان</th>
                        <th>الإجمالي</th>
                        <th>الحالة</th>
                        <th>إجراءات</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.quotes.map((q) => (
                        <tr
                          key={q.id}
                          className={q.status === 'cancelled' ? 'fin-row-cancelled' : undefined}
                        >
                          <td>
                            <b>{q.number}</b>
                          </td>
                          <td>{q.customer.name}</td>
                          <td>{documentTypeShort[q.documentType ?? 'standard']}</td>
                          <td>{q.title}</td>
                          <td className="num">{money(q.totalHalalas)}</td>
                          <td>
                            <Status
                              {...quoteStatus(
                                q,
                                overview.invoices.find((i) => i.id === q.invoiceId),
                              )}
                            />
                          </td>
                          <td className="fin-actions">
                            <button className="text-button" onClick={() => setPreview(q)}>
                              معاينة
                            </button>
                            {q.status === 'draft' && (
                              <>
                                <button className="text-button" onClick={() => beginQuote(q)}>
                                  تعديل
                                </button>
                                <button className="text-button" onClick={() => beginConvert(q)}>
                                  تحويل إلى مسودة فاتورة
                                </button>
                                <button
                                  className="text-button danger"
                                  onClick={() => setCancelling({ kind: 'quote', doc: q })}
                                >
                                  إلغاء
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="ابدأ بعرض السعر الأول"
                  detail="اختر عميلًا، أضف البنود، ثم راجع النسخة قبل الطباعة."
                />
              )}
            </section>
          )}
          {tab === 'invoices' && (
            <section className="fin-section">
              <div className="fin-section-head">
                <div>
                  <h2>الفواتير</h2>
                  <p>الإصدار والمزامنة إلى وافق ومنصة فاتورة في الهيئة يتمان صراحةً.</p>
                </div>
              </div>
              {overview.invoices.length ? (
                <div className="fin-table-wrap">
                  <table className="fin-table">
                    <thead>
                      <tr>
                        <th>رقم الفاتورة</th>
                        <th>العميل</th>
                        <th>عرض السعر</th>
                        <th>الإجمالي</th>
                        <th>الحالة</th>
                        <th>إجراء</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.invoices.map((i) => (
                        <tr
                          key={i.id}
                          className={i.status === 'cancelled' ? 'fin-row-cancelled' : undefined}
                        >
                          <td>
                            <b>{i.number}</b>
                          </td>
                          <td>{i.customer.name}</td>
                          <td>{i.quoteNumber}</td>
                          <td className="num">{money(i.totalHalalas)}</td>
                          <td>
                            <Status
                              text={invoiceStatusText(i)}
                              kind={invoiceStatusKind(i.status)}
                            />
                            {i.syncMessage && (
                              <small className="fin-message">{i.syncMessage}</small>
                            )}
                            {['cleared', 'reported'].includes(i.status) &&
                              (i.qrCode ? (
                                <small className="fin-message">معتمدة من الهيئة</small>
                              ) : (
                                <small className="fin-message">
                                  بانتظار مستند الاعتماد ورمز التحقق
                                </small>
                              ))}
                          </td>
                          <td className="fin-actions">
                            {i.status === 'draft' ? (
                              <>
                                <button className="text-button" onClick={() => setFinalInvoice(i)}>
                                  معاينة المسودة
                                </button>
                                <button
                                  className="button primary small"
                                  disabled={
                                    !overview.settings.canSync ||
                                    i.customer.type === 'individual' ||
                                    i.lines.some((line) => line.taxRateBps === 0) ||
                                    busy === `invoice:${i.id}`
                                  }
                                  onClick={() => void invoiceSync(i, 'sync')}
                                >
                                  {busy === `invoice:${i.id}`
                                    ? 'جارٍ الإرسال…'
                                    : i.documentType === 'out_of_scope'
                                      ? 'غير ضريبية · لا تُرسل للهيئة'
                                      : i.lines.some((line) => line.taxRateBps === 0)
                                        ? 'تحتاج ربط ضريبة صفرية'
                                        : i.customer.type === 'individual'
                                          ? 'العميل الفردي غير مدعوم'
                                          : 'إصدار ومزامنة مع وافق'}
                                </button>
                                {i.documentType !== 'out_of_scope' &&
                                  i.lines.some((line) => line.taxRateBps === 0) && (
                                    <small className="fin-message">
                                      تحتاج البنود ذات الضريبة الصفرية إلى رمز سبب معتمد في وافق؛
                                      وصف السبب الحر لا يكفي.
                                    </small>
                                  )}
                                <button
                                  className="text-button danger"
                                  disabled={busy === `invoice:${i.id}`}
                                  onClick={() => setCancelling({ kind: 'invoice', doc: i })}
                                >
                                  إلغاء
                                </button>
                              </>
                            ) : i.status === 'cancelled' ? (
                              <button className="text-button" onClick={() => setFinalInvoice(i)}>
                                معاينة
                              </button>
                            ) : (
                              <>
                                {/* Retrying /sync reuses the stored provider operation keys. */}
                                {['reconciliation_required', 'syncing'].includes(i.status) && (
                                  <button
                                    className="text-button"
                                    disabled={busy === `invoice:${i.id}`}
                                    onClick={() => void invoiceSync(i, 'sync')}
                                  >
                                    إعادة محاولة المزامنة
                                  </button>
                                )}
                                {i.wafeqId && (
                                  <button
                                    className="text-button"
                                    disabled={busy === `invoice:${i.id}`}
                                    onClick={() => void invoiceSync(i, 'refresh')}
                                  >
                                    تحديث حالة التحقق
                                  </button>
                                )}
                                {i.wafeqId && i.status === 'reconciliation_required' && (
                                  <button
                                    className="text-button"
                                    disabled={busy === `invoice:${i.id}`}
                                    onClick={() => void confirmReported(i)}
                                  >
                                    وافق تُظهر «تم التبليغ»
                                  </button>
                                )}
                              </>
                            )}
                            {['cleared', 'reported'].includes(i.status) && i.qrCode && (
                              <button className="text-button" onClick={() => setFinalInvoice(i)}>
                                طباعة فاتورة سبق
                              </button>
                            )}
                            {i.canDownloadXml && (
                              <button
                                className="text-button"
                                onClick={() => {
                                  const a = document.createElement('a');
                                  a.href = `/api/finance/invoices/${encodeURIComponent(i.id)}/xml`;
                                  a.download = `${i.number}.xml`;
                                  a.click();
                                }}
                              >
                                تنزيل XML
                              </button>
                            )}
                            {i.canDownload && ['cleared', 'reported'].includes(i.status) && (
                              <button
                                className="text-button"
                                disabled={busy === `pdf:${i.id}`}
                                onClick={() => void download(i)}
                              >
                                النسخة الأصلية من وافق
                              </button>
                            )}
                            {(() => {
                              const posted = ledgerInvoices.find((item) => item.invoiceId === i.id);
                              const open = posted?.voucher && posted.voucher.outstandingHalalas > 0;
                              return open ? (
                                <button
                                  className="button primary small"
                                  onClick={() => setReceiptInvoice(i)}
                                >
                                  تسجيل دفعة
                                </button>
                              ) : null;
                            })()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty
                  title="لا توجد فواتير"
                  detail="حوّل عرض سعر إلى مسودة فاتورة عندما يوافق العميل على العرض."
                />
              )}
            </section>
          )}
          {tab === 'settings' && settingsForm && (
            <section className="fin-section">
              <div className="fin-section-head">
                <div>
                  <h2>إعدادات وافق والفوترة</h2>
                  <p>بيانات البائع وحساب الإيراد والضريبة المستخدمة عند تجهيز الفواتير.</p>
                </div>
              </div>
              <section className="fin-provider">
                <h3>الاتصال بوافق</h3>
                <p>
                  {settingsForm.organization
                    ? `المنشأة المرتبطة: ${settingsForm.organization.name}`
                    : 'لم يتم التحقق من منشأة وافق بعد.'}
                </p>
                <Status
                  text={settingsForm.apiKeyConfigured ? 'مفتاح محفوظ' : 'لا يوجد مفتاح محفوظ'}
                  kind={settingsForm.apiKeyConfigured ? 'good' : 'neutral'}
                />
                <form className="fin-key-form" onSubmit={saveKey}>
                  <Field
                    label="مفتاح واجهة وافق"
                    hint="لن يظهر المفتاح بعد الحفظ. لا تحفظه في المتصفح."
                  >
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="أدخل المفتاح مرة واحدة"
                      disabled={!settingsForm.canStoreApiKey}
                    />
                  </Field>
                  <button
                    className="button secondary"
                    disabled={!settingsForm.canStoreApiKey || !apiKey || busy === 'key'}
                  >
                    حفظ المفتاح
                  </button>
                </form>
                <button
                  className="text-button"
                  onClick={() => void testConnection()}
                  disabled={busy === 'test'}
                >
                  {busy === 'test' ? 'جارٍ فحص الاتصال…' : 'اختبار الاتصال بوافق'}
                </button>
                {settingsForm.connectionMessage && (
                  <p className="fin-message">{settingsForm.connectionMessage}</p>
                )}
                {settingsForm.canStoreApiKey && settingsForm.apiKeyConfigured && (
                  <button
                    className="text-button"
                    onClick={() => setSwitching({ apiKey: '', target: null, error: '' })}
                  >
                    الانتقال إلى مؤسسة وافق أخرى
                  </button>
                )}
              </section>
              <form className="fin-settings" onSubmit={saveSettings}>
                <fieldset>
                  <legend>بيانات البائع</legend>
                  <div className="fin-grid">
                    <Field label="اسم المنشأة">
                      <input
                        required
                        value={settingsForm.seller.name}
                        onChange={(e) =>
                          update('seller', { ...settingsForm.seller, name: e.target.value })
                        }
                      />
                    </Field>
                    <Field label="الرقم الضريبي">
                      <input
                        value={settingsForm.seller.vatNumber}
                        onChange={(e) =>
                          update('seller', { ...settingsForm.seller, vatNumber: e.target.value })
                        }
                      />
                    </Field>
                    <Field label="السجل التجاري">
                      <input
                        value={settingsForm.seller.commercialRegistration}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            commercialRegistration: e.target.value,
                          })
                        }
                      />
                    </Field>
                    <Field label="العنوان الوطني">
                      <input
                        value={settingsForm.seller.address.line}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            address: { ...settingsForm.seller.address, line: e.target.value },
                          })
                        }
                      />
                    </Field>
                    <Field label="رقم المبنى">
                      <input
                        dir="ltr"
                        value={settingsForm.seller.address.buildingNumber ?? ''}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            address: {
                              ...settingsForm.seller.address,
                              buildingNumber: e.target.value,
                            },
                          })
                        }
                      />
                    </Field>
                    <Field label="الحي">
                      <input
                        value={settingsForm.seller.address.district ?? ''}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            address: { ...settingsForm.seller.address, district: e.target.value },
                          })
                        }
                      />
                    </Field>
                    <Field label="المدينة">
                      <input
                        value={settingsForm.seller.address.city}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            address: { ...settingsForm.seller.address, city: e.target.value },
                          })
                        }
                      />
                    </Field>
                    <Field label="الرمز البريدي">
                      <input
                        value={settingsForm.seller.address.postalCode}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            address: { ...settingsForm.seller.address, postalCode: e.target.value },
                          })
                        }
                      />
                    </Field>
                    <Field label="الاسم بالإنجليزية (للمستندات الإنجليزية)">
                      <input
                        dir="ltr"
                        value={settingsForm.seller.nameEnglish ?? ''}
                        onChange={(e) =>
                          update('seller', { ...settingsForm.seller, nameEnglish: e.target.value })
                        }
                      />
                    </Field>
                    <Field label="العنوان بالإنجليزية (للمستندات الإنجليزية)">
                      <input
                        dir="ltr"
                        value={settingsForm.seller.addressEnglish ?? ''}
                        onChange={(e) =>
                          update('seller', {
                            ...settingsForm.seller,
                            addressEnglish: e.target.value,
                          })
                        }
                      />
                    </Field>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>بيانات الحساب البنكي (اختياري)</legend>
                  <div className="fin-grid">
                    <Field label="اسم المستفيد">
                      <input
                        value={settingsForm.seller.bankAccount?.beneficiaryName ?? ''}
                        onChange={(e) => updateBank('beneficiaryName', e.target.value)}
                      />
                    </Field>
                    <Field label="البنك">
                      <input
                        value={settingsForm.seller.bankAccount?.bankName ?? ''}
                        onChange={(e) => updateBank('bankName', e.target.value)}
                      />
                    </Field>
                    <Field label="رقم الحساب">
                      <input
                        inputMode="numeric"
                        value={settingsForm.seller.bankAccount?.accountNumber ?? ''}
                        onChange={(e) => updateBank('accountNumber', e.target.value)}
                      />
                    </Field>
                    <Field label="رقم الآيبان">
                      <input
                        dir="ltr"
                        autoComplete="off"
                        value={settingsForm.seller.bankAccount?.iban ?? ''}
                        onChange={(e) => updateBank('iban', e.target.value)}
                      />
                    </Field>
                  </div>
                </fieldset>
                <fieldset>
                  <legend>حسابات الضرائب والإيرادات في وافق</legend>
                  <div className="fin-grid">
                    <Field label="حساب الإيراد">
                      <input
                        value={settingsForm.revenueAccountId}
                        onChange={(e) => update('revenueAccountId', e.target.value)}
                      />
                    </Field>
                    <Field label="رمز ضريبة 15٪">
                      <input
                        value={settingsForm.standardTaxRateId}
                        onChange={(e) => update('standardTaxRateId', e.target.value)}
                      />
                    </Field>
                    <Field label="رمز الضريبة الصفرية">
                      <input
                        value={settingsForm.zeroTaxRateId}
                        onChange={(e) => update('zeroTaxRateId', e.target.value)}
                      />
                    </Field>
                  </div>
                </fieldset>
                <div className="fin-form-actions">
                  <button className="button primary" disabled={busy === 'settings'}>
                    {busy === 'settings' ? 'جارٍ الحفظ…' : 'حفظ الإعدادات'}
                  </button>
                </div>
              </form>
            </section>
          )}
        </>
      )}
      {dialog === 'customer' && (
        <FormPage
          title={selectedCustomer ? 'تعديل بيانات العميل' : 'إضافة عميل'}
          close={closeDialog}
        >
          <form className="fin-dialog-form" onSubmit={onCustomerSave}>
            <div className="fin-grid">
              <Field label="الدولة">
                <select
                  value={customerForm.address.country}
                  onChange={(e) => {
                    const country = e.target.value;
                    setCustomerForm({
                      ...customerForm,
                      // Outside Saudi Arabia the documents default to English.
                      language: country === 'SA' ? 'ar' : 'en',
                      address: { ...customerForm.address, country },
                    });
                  }}
                >
                  {financeCountries.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.ar}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="لغة المستندات">
                <select
                  value={customerForm.language ?? 'ar'}
                  onChange={(e) =>
                    setCustomerForm({ ...customerForm, language: e.target.value as 'ar' | 'en' })
                  }
                >
                  <option value="ar">العربية</option>
                  <option value="en">English</option>
                </select>
              </Field>
              <Field label={foreign ? 'اسم العميل' : 'اسم العميل بالعربية'}>
                <input
                  required
                  autoFocus
                  value={customerForm.name}
                  onChange={(e) => setCustomerForm({ ...customerForm, name: e.target.value })}
                />
              </Field>
              {!foreign && (
                <Field label="الاسم بالإنجليزية (اختياري)">
                  <input
                    value={customerForm.nameEnglish || ''}
                    onChange={(e) =>
                      setCustomerForm({ ...customerForm, nameEnglish: e.target.value })
                    }
                  />
                </Field>
              )}
              <Field label="نوع العميل">
                <select
                  value={customerForm.type || 'business'}
                  onChange={(e) =>
                    setCustomerForm({
                      ...customerForm,
                      type: e.target.value as 'business' | 'individual',
                    })
                  }
                >
                  <option value="business">شركة (B2B)</option>
                  <option value="individual">فرد (B2C)</option>
                </select>
              </Field>
              <Field label={foreign ? 'الرقم الضريبي في بلده (اختياري)' : 'الرقم الضريبي'}>
                <input
                  dir="ltr"
                  value={customerForm.vatNumber}
                  onChange={(e) => setCustomerForm({ ...customerForm, vatNumber: e.target.value })}
                />
              </Field>
              <Field label={foreign ? 'رقم التسجيل (اختياري)' : 'السجل التجاري'}>
                <input
                  value={customerForm.commercialRegistration || ''}
                  onChange={(e) =>
                    setCustomerForm({ ...customerForm, commercialRegistration: e.target.value })
                  }
                />
              </Field>
              <Field label="البريد الإلكتروني (اختياري)">
                <input
                  type="email"
                  value={customerForm.email}
                  onChange={(e) => setCustomerForm({ ...customerForm, email: e.target.value })}
                />
              </Field>
              <Field label="الهاتف">
                <input
                  type="tel"
                  value={customerForm.phone || ''}
                  onChange={(e) => setCustomerForm({ ...customerForm, phone: e.target.value })}
                />
              </Field>
              <Field label="الجوال">
                <input
                  type="tel"
                  value={customerForm.mobile || ''}
                  onChange={(e) => setCustomerForm({ ...customerForm, mobile: e.target.value })}
                />
              </Field>
              <Field label="المدينة">
                <input
                  value={customerForm.address.city}
                  onChange={(e) =>
                    setCustomerForm({
                      ...customerForm,
                      address: { ...customerForm.address, city: e.target.value },
                    })
                  }
                />
              </Field>
              {!foreign && (
                <Field label="الحي">
                  <input
                    value={customerForm.address.district || ''}
                    onChange={(e) =>
                      setCustomerForm({
                        ...customerForm,
                        address: { ...customerForm.address, district: e.target.value },
                      })
                    }
                  />
                </Field>
              )}
              <Field label={foreign ? 'العنوان' : 'الشارع'}>
                <input
                  value={customerForm.address.line}
                  onChange={(e) =>
                    setCustomerForm({
                      ...customerForm,
                      address: { ...customerForm.address, line: e.target.value },
                    })
                  }
                />
              </Field>
              {!foreign && (
                <Field label="رقم المبنى">
                  <input
                    value={customerForm.address.buildingNumber || ''}
                    onChange={(e) =>
                      setCustomerForm({
                        ...customerForm,
                        address: { ...customerForm.address, buildingNumber: e.target.value },
                      })
                    }
                  />
                </Field>
              )}
              <Field label={foreign ? 'الرمز البريدي (اختياري)' : 'الرمز البريدي'}>
                <input
                  value={customerForm.address.postalCode}
                  onChange={(e) =>
                    setCustomerForm({
                      ...customerForm,
                      address: { ...customerForm.address, postalCode: e.target.value },
                    })
                  }
                />
              </Field>
              <Field label="ملاحظات">
                <textarea
                  value={customerForm.notes || ''}
                  onChange={(e) => setCustomerForm({ ...customerForm, notes: e.target.value })}
                />
              </Field>
            </div>
            {loadError && <Alert>{loadError}</Alert>}
            <div className="fin-form-actions">
              <button type="button" className="button secondary" onClick={closeDialog}>
                إلغاء
              </button>
              <button className="button primary" disabled={busy === 'customer'}>
                {busy === 'customer' ? 'جارٍ الحفظ…' : 'حفظ العميل'}
              </button>
            </div>
          </form>
        </FormPage>
      )}
      {dialog === 'catalog' && (
        <FormPage title={selectedItem ? 'تعديل بند محفوظ' : 'بند محفوظ جديد'} close={closeDialog}>
          <form
            className="fin-dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveCatalogItem(selectedItem, selectedItem?.active ?? true);
            }}
          >
            <div className="fin-grid">
              <Field label="وصف البند">
                <input
                  required
                  value={catalogForm.description}
                  onChange={(e) => setCatalogForm({ ...catalogForm, description: e.target.value })}
                />
              </Field>
              <Field label="سعر الوحدة (ر.س)">
                <input
                  required
                  inputMode="decimal"
                  value={catalogForm.unitPrice}
                  onChange={(e) => setCatalogForm({ ...catalogForm, unitPrice: e.target.value })}
                />
              </Field>
              <Field label="الضريبة">
                <select
                  value={catalogForm.taxRateBps}
                  onChange={(e) =>
                    setCatalogForm({
                      ...catalogForm,
                      taxRateBps: Number(e.target.value),
                      taxReason: Number(e.target.value) === 0 ? catalogForm.taxReason : '',
                    })
                  }
                >
                  <option value={1500}>15٪</option>
                  <option value={0}>بدون ضريبة</option>
                </select>
              </Field>
              {catalogForm.taxRateBps === 0 && (
                <Field label="سبب عدم احتساب الضريبة">
                  <input
                    required
                    value={catalogForm.taxReason}
                    onChange={(e) => setCatalogForm({ ...catalogForm, taxReason: e.target.value })}
                  />
                </Field>
              )}
            </div>
            {loadError && <Alert>{loadError}</Alert>}
            <div className="fin-form-actions">
              <button type="button" className="button secondary" onClick={closeDialog}>
                إلغاء
              </button>
              <button
                className="button primary"
                disabled={busy === 'catalog' || busy === `catalog:${selectedItem?.id}`}
              >
                حفظ البند
              </button>
            </div>
          </form>
        </FormPage>
      )}
      {dialog === 'quote' && (
        <FormPage title={selectedQuote ? 'تعديل عرض السعر' : 'عرض سعر جديد'} close={closeDialog}>
          <form className="fin-dialog-form" onSubmit={onQuoteSave}>
            <div className="fin-grid">
              <Field label="نوع الفاتورة">
                <select
                  value={quoteType}
                  onChange={(e) => changeDocumentType(e.target.value as FinanceDocumentType)}
                >
                  {(Object.keys(documentTypeText) as FinanceDocumentType[]).map((type) => (
                    <option key={type} value={type}>
                      {documentTypeText[type].label}
                    </option>
                  ))}
                </select>
                <small>{documentTypeText[quoteType].hint}</small>
              </Field>
              <Field label="العميل">
                <select
                  required
                  value={quoteForm.customerId}
                  onChange={(e) =>
                    // A new customer brings its own document language.
                    setQuoteForm({ ...quoteForm, customerId: e.target.value, language: undefined })
                  }
                >
                  <option value="">اختر عميلًا</option>
                  {(overview?.customers ?? []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="لغة المستند">
                <select
                  value={
                    quoteForm.language ??
                    overview?.customers.find((c) => c.id === quoteForm.customerId)?.language ??
                    'ar'
                  }
                  onChange={(e) =>
                    setQuoteForm({ ...quoteForm, language: e.target.value as 'ar' | 'en' })
                  }
                >
                  <option value="ar">العربية</option>
                  <option value="en">English</option>
                </select>
              </Field>
              <Field label="عنوان العرض">
                <input
                  required
                  value={quoteForm.title}
                  onChange={(e) => setQuoteForm({ ...quoteForm, title: e.target.value })}
                />
              </Field>
              <Field label="تاريخ العرض">
                <input
                  type="date"
                  required
                  value={quoteForm.issueDate}
                  onChange={(e) => setQuoteForm({ ...quoteForm, issueDate: e.target.value })}
                />
              </Field>
              <Field label="صالح حتى">
                <input
                  type="date"
                  required
                  value={quoteForm.validUntil}
                  onChange={(e) => setQuoteForm({ ...quoteForm, validUntil: e.target.value })}
                />
              </Field>
            </div>
            <h3 className="fin-subheading">بنود العرض</h3>
            {(overview?.catalog ?? []).some((item) => item.active) && (
              <div className="fin-catalog-insert">
                <Field label="إدراج بند محفوظ">
                  <select value={catalogPick} onChange={(e) => setCatalogPick(e.target.value)}>
                    <option value="">اختر بندًا</option>
                    {(overview?.catalog ?? [])
                      .filter((item) => item.active)
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.description} · {money(Math.round(Number(item.unitPrice) * 100))}
                        </option>
                      ))}
                  </select>
                </Field>
                <button
                  type="button"
                  className="button secondary"
                  disabled={!catalogPick}
                  onClick={insertCatalogItem}
                >
                  <Plus size={16} />
                  إدراج
                </button>
              </div>
            )}
            {quoteForm.lines.map((line, index) => (
              <div className="fin-line" key={index}>
                <Field label="وصف البند">
                  <input
                    required
                    value={line.description}
                    onChange={(e) =>
                      setQuoteForm({
                        ...quoteForm,
                        lines: quoteForm.lines.map((x, n) =>
                          n === index ? { ...x, description: e.target.value } : x,
                        ),
                      })
                    }
                  />
                </Field>
                <Field label="الكمية">
                  <input
                    required
                    inputMode="decimal"
                    value={line.quantity}
                    onChange={(e) =>
                      setQuoteForm({
                        ...quoteForm,
                        lines: quoteForm.lines.map((x, n) =>
                          n === index ? { ...x, quantity: e.target.value } : x,
                        ),
                      })
                    }
                  />
                </Field>
                <Field label="سعر الوحدة (ر.س)">
                  <input
                    required
                    inputMode="decimal"
                    value={line.unitPrice}
                    onChange={(e) =>
                      setQuoteForm({
                        ...quoteForm,
                        lines: quoteForm.lines.map((x, n) =>
                          n === index ? { ...x, unitPrice: e.target.value } : x,
                        ),
                      })
                    }
                  />
                </Field>
                <Field label="الضريبة">
                  <select
                    value={line.taxRateBps}
                    disabled={zeroLines(quoteType)}
                    onChange={(e) =>
                      setQuoteForm({
                        ...quoteForm,
                        lines: quoteForm.lines.map((x, n) =>
                          n === index
                            ? {
                                ...x,
                                taxRateBps: Number(e.target.value),
                                taxReason: Number(e.target.value) === 0 ? x.taxReason : '',
                              }
                            : x,
                        ),
                      })
                    }
                  >
                    <option value={1500}>15٪</option>
                    <option value={0}>بدون ضريبة</option>
                  </select>
                </Field>
                {line.taxRateBps === 0 && (
                  <Field label="سبب عدم احتساب الضريبة">
                    <input
                      required
                      value={line.taxReason}
                      onChange={(e) =>
                        setQuoteForm({
                          ...quoteForm,
                          lines: quoteForm.lines.map((x, n) =>
                            n === index ? { ...x, taxReason: e.target.value } : x,
                          ),
                        })
                      }
                    />
                  </Field>
                )}
                <button
                  type="button"
                  className="icon-button fin-remove"
                  aria-label="حذف البند"
                  disabled={quoteForm.lines.length === 1}
                  onClick={() =>
                    setQuoteForm({
                      ...quoteForm,
                      lines: quoteForm.lines.filter((_, n) => n !== index),
                    })
                  }
                >
                  <X size={17} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="text-button"
              onClick={() =>
                setQuoteForm({
                  ...quoteForm,
                  lines: [...quoteForm.lines, blankLine(quoteType)],
                })
              }
            >
              <Plus size={16} />
              إضافة بند
            </button>
            <div className="fin-quote-totals">
              <span>
                الإجمالي قبل الضريبة <b>{money(totals.sub)}</b>
              </span>
              <span>
                الضريبة <b>{money(totals.tax)}</b>
              </span>
              <strong>
                الإجمالي <b>{money(totals.sub + totals.tax)}</b>
              </strong>
            </div>
            <Field label="ملاحظات">
              <textarea
                rows={3}
                value={quoteForm.notes}
                onChange={(e) => setQuoteForm({ ...quoteForm, notes: e.target.value })}
              />
            </Field>
            {loadError && <Alert>{loadError}</Alert>}
            <div className="fin-form-actions">
              <button type="button" className="button secondary" onClick={closeDialog}>
                إلغاء
              </button>
              <button className="button primary" disabled={busy === 'quote'}>
                {busy === 'quote' ? 'جارٍ الحفظ…' : 'حفظ عرض السعر'}
              </button>
            </div>
          </form>
        </FormPage>
      )}
      {dialog === 'convert' && selectedQuote && (
        <FormPage title="تحويل عرض السعر إلى مسودة فاتورة" close={closeDialog}>
          <form className="fin-dialog-form" onSubmit={convertQuote}>
            <p className="fin-convert-note">
              سيُنشأ سجل فاتورة بحالة <b>مسودة</b> مرتبط بالعرض {selectedQuote.number}. لن تُصدر
              الفاتورة أو تُرسل إلى وافق في هذه الخطوة.{' '}
              {blockedConversion(selectedQuote)
                ? 'هذا العميل فرد؛ اختر «فاتورة ضريبية مبسطة (B2C)» في عرض السعر قبل تحويله.'
                : (selectedQuote.documentType ?? 'standard') !== 'standard'
                  ? 'يمكن تجهيز المسودة، لكن إرسال هذا النوع إلى وافق غير مدعوم في الربط الحالي.'
                  : ''}
            </p>
            <div className="fin-grid">
              <Field label="نوع الفاتورة">
                <input
                  readOnly
                  value={documentTypeText[selectedQuote.documentType ?? 'standard'].label}
                />
                <small>يُحدد النوع في عرض السعر؛ عدّل العرض لتغييره.</small>
              </Field>
              <Field label="رقم أمر الشراء (اختياري)">
                <input value={purchaseOrder} onChange={(e) => setPurchaseOrder(e.target.value)} />
              </Field>
              <Field label="تاريخ الإصدار">
                <input
                  type="date"
                  required
                  value={convertDates.issueDate}
                  onChange={(e) => setConvertDates({ ...convertDates, issueDate: e.target.value })}
                />
              </Field>
              <Field label="تاريخ الاستحقاق">
                <input
                  type="date"
                  required
                  value={convertDates.dueDate}
                  onChange={(e) => setConvertDates({ ...convertDates, dueDate: e.target.value })}
                />
              </Field>
            </div>
            {loadError && <Alert>{loadError}</Alert>}
            <div className="fin-form-actions">
              <button type="button" className="button secondary" onClick={closeDialog}>
                رجوع
              </button>
              <button
                className="button primary"
                disabled={busy === 'convert' || blockedConversion(selectedQuote)}
              >
                {busy === 'convert'
                  ? 'جارٍ التحويل…'
                  : blockedConversion(selectedQuote)
                    ? 'التحويل غير متاح لهذا العميل'
                    : 'إنشاء مسودة الفاتورة'}
              </button>
            </div>
          </form>
        </FormPage>
      )}
      {receiptInvoice &&
        (() => {
          const state = ledgerInvoices.find((item) => item.invoiceId === receiptInvoice.id);
          return state?.voucher ? (
            <InvoicePaymentForm
              invoice={receiptInvoice}
              state={state}
              accounts={ledgerAccounts}
              close={() => setReceiptInvoice(null)}
              onDone={async (message) => {
                setReceiptInvoice(null);
                await load();
                notify(message);
              }}
            />
          ) : null;
        })()}
      {importing && (
        <WafeqImportModal
          close={() => setImporting(false)}
          onDone={async (message) => {
            setImporting(false);
            await load();
            notify(message);
          }}
        />
      )}
      {cardCustomer && (
        <CustomerCard
          customer={cardCustomer}
          quotes={overview?.quotes ?? []}
          invoices={overview?.invoices ?? []}
          close={() => setCardCustomer(null)}
          edit={() => {
            setCardCustomer(null);
            beginCustomer(cardCustomer);
          }}
          statement={() => {
            setCardCustomer(null);
            setStatementCustomer(cardCustomer);
          }}
        />
      )}
      {statementCustomer && (
        <CustomerStatementModal
          customer={statementCustomer}
          close={() => setStatementCustomer(null)}
        />
      )}
      {switching && (
        <ConfirmDialog
          title="الانتقال إلى مؤسسة وافق أخرى"
          close={() => setSwitching(null)}
          warning={
            <>
              يُفك ربط كل العملاء بالمؤسسة الحالية، وتُصفّر حسابات الإيراد والضريبة لأنها تخص المؤسسة
              السابقة. لا يُحذف شيء من وافق. بعد الانتقال أعد مزامنة كل عميل لإنشائه في المؤسسة
              الجديدة. يُرفض الانتقال إذا وُجدت فواتير أُرسلت إلى وافق.
            </>
          }
          error={switching.error || undefined}
          confirmLabel={
            busy === 'switch'
              ? 'جارٍ التحقق…'
              : switching.target
                ? 'تأكيد الانتقال'
                : 'تحقق من المفتاح'
          }
          danger={!!switching.target}
          busy={busy === 'switch'}
          confirmDisabled={!switching.apiKey}
          onConfirm={() => void switchOrganization()}
        >
          {switching.target ? (
            <p>
              من «{switching.target.from.name}» إلى «{switching.target.to.name}» (
              <b dir="ltr">{switching.target.to.id}</b>).
            </p>
          ) : (
            <Field label="مفتاح المؤسسة الجديدة" hint="لن يُعرض المفتاح بعد الحفظ.">
              <input
                type="password"
                autoComplete="new-password"
                value={switching.apiKey}
                onChange={(e) => setSwitching({ ...switching, apiKey: e.target.value })}
              />
            </Field>
          )}
        </ConfirmDialog>
      )}
      {cancelling && (
        <ConfirmDialog
          title={cancelling.kind === 'quote' ? 'إلغاء عرض السعر' : 'إلغاء مسودة الفاتورة'}
          close={() => {
            setCancelling(null);
            setCancelError('');
          }}
          warning={
            <>
              الإلغاء ليس حذفًا: يبقى المستند في القائمة برقمه وعليه علامة «ملغي»، ولا يمكن بعدها
              تعديله أو {cancelling.kind === 'quote' ? 'تحويله إلى فاتورة' : 'إصداره'}. ولا يمكن
              التراجع عن الإلغاء.
            </>
          }
          error={cancelError || undefined}
          confirmLabel={
            <>
              <X size={16} />
              {busy ? 'جارٍ الإلغاء…' : 'تأكيد الإلغاء'}
            </>
          }
          danger
          busy={Boolean(busy)}
          onConfirm={() => void cancelDocument()}
        >
          <p>
            سيُلغى {cancelling.kind === 'quote' ? 'عرض السعر' : 'مسودة الفاتورة'}{' '}
            <b dir="ltr">{cancelling.doc.number}</b> للعميل «{cancelling.doc.customer.name}».
          </p>
        </ConfirmDialog>
      )}
      {preview && (
        <Modal title={`معاينة عرض السعر · ${preview.number}`} close={() => setPreview(null)} wide>
          <div className="fin-preview-actions">
            <ExportPdfButton
              path={`/quotes/${encodeURIComponent(preview.id)}/document.pdf`}
              filename={preview.number}
            />
            <button className="button secondary" onClick={() => window.print()}>
              <Printer size={16} />
              طباعة
            </button>
          </div>
          <QuotePaper quote={preview} seller={docSeller(preview.seller)} />
        </Modal>
      )}
      {finalInvoice && (
        <Modal
          title={`${['cleared', 'reported'].includes(finalInvoice.status) && finalInvoice.qrCode ? 'فاتورة سبق' : finalInvoice.status === 'cancelled' ? 'فاتورة ملغاة' : 'معاينة مسودة فاتورة'} · ${finalInvoice.number}`}
          close={() => setFinalInvoice(null)}
          wide
        >
          <div className="fin-preview-actions">
            {['cleared', 'reported'].includes(finalInvoice.status) && finalInvoice.qrCode ? (
              <>
                <button className="button primary" onClick={() => window.print()}>
                  <Printer size={16} />
                  طباعة فاتورة سبق
                </button>
                <ExportPdfButton
                  path={`/invoices/${encodeURIComponent(finalInvoice.id)}/document.pdf`}
                  filename={finalInvoice.number}
                  label="تصدير فاتورة سبق PDF"
                />
              </>
            ) : finalInvoice.status === 'cancelled' ? (
              <Status text="فاتورة ملغاة · لا تُصدر ولا تُرسل" kind="cancelled" />
            ) : (
              <Status text="معاينة داخلية غير صالحة للإصدار أو الطباعة" kind="waiting" />
            )}
            {finalInvoice.canDownloadXml && (
              <a
                className="button secondary"
                href={`/api/finance/invoices/${encodeURIComponent(finalInvoice.id)}/xml`}
                download={`${finalInvoice.number}.xml`}
              >
                تنزيل XML
              </a>
            )}
            {finalInvoice.canDownload && (
              <button className="button secondary" onClick={() => void download(finalInvoice)}>
                تصدير PDF الأصلي من وافق
              </button>
            )}
            {(() => {
              const posted = ledgerInvoices.find((item) => item.invoiceId === finalInvoice.id);
              const open = posted?.voucher && posted.voucher.outstandingHalalas > 0;
              return open ? (
                <button
                  className="button primary"
                  onClick={() => {
                    setReceiptInvoice(finalInvoice);
                    setFinalInvoice(null);
                  }}
                >
                  تسجيل دفعة
                </button>
              ) : null;
            })()}
          </div>
          <InvoicePaper
            invoice={finalInvoice}
            seller={docSeller(finalInvoice.seller)}
            qrSrc={`/api/finance/invoices/${encodeURIComponent(finalInvoice.id)}/qr`}
          />
        </Modal>
      )}
    </section>
  );
}
export function Empty({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="fin-empty">
      <span>
        <FileText size={20} />
      </span>
      <b>{title}</b>
      <p>{detail}</p>
    </div>
  );
}
