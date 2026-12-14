// Type contract for volcano/functions/_shared/pey (CommonJS). Pey OpenAPI version 2026-10-20.

export type CodiStatus = 'PENDING' | 'PROCESSING' | 'ACTIVE' | 'ERROR';
export type CoarseBankStatus = 'pending' | 'active' | 'error';
export type Entity = 'PERSON' | 'BUSINESS';
export type Retry = 'safe' | 'unknown_outcome' | 'no';
export type ErrorCategory =
  | 'invalid_input'
  | 'validation'
  | 'auth'
  | 'not_found'
  | 'state'
  | 'rate_limited'
  | 'provider_unavailable'
  | 'provider_error'
  | 'network'
  | 'timeout'
  | 'malformed_response';

export declare class PeyError extends Error {
  name: 'PeyError';
  category: ErrorCategory;
  retry: Retry;
  operation: string;
  httpStatus: number | null;
  peyType: string | null;
  requestId: string | null;
  toJSON(): Record<string, unknown>;
}

export type WebhookErrorCode =
  | 'missing_headers'
  | 'bad_signature'
  | 'timestamp_out_of_range'
  | 'malformed_payload'
  | 'bad_secret'
  | 'raw_body_required'
  | 'crypto_unavailable';

export declare class PeyWebhookError extends Error {
  name: 'PeyWebhookError';
  code: WebhookErrorCode;
}

export interface PeyClientConfig {
  apiKey: string;
  /** Required, explicit. Production: https://api.pey.mx */
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  nowSeconds?: () => number;
}

export interface RegisterBankAccountInput {
  /** CoBo business name, used as Pey alias. 1-255 chars. */
  alias: string;
  /** Legal account holder name. 1-255 chars. */
  name: string;
  /** 18 digits, check digit validated locally. */
  clabe: string;
  entity: Entity;
}

export interface RegisterBankAccountResult {
  bankAccountId: string;
  /** Raw provider status; keep it (PENDING and PROCESSING differ). */
  codiStatus: CodiStatus;
  status: CoarseBankStatus;
  canReceivePayments: boolean;
  demo?: true;
}

export interface BankAccount extends RegisterBankAccountResult {
  alias: string | null;
  name: string | null;
  /** Only last 4 digits are returned by the adapter, e.g. "…5713". */
  clabeLast4: string | null;
  clabeMatches?: boolean;
  entity: Entity | null;
  errorMessage: string | null;
  dateCreated: number | null;
}

export interface CreateQrInput {
  /** REQUIRED merchant account (ULID). Omission is rejected locally. */
  bankAccountId: string;
  /** Integer centavos, >= 1. */
  amountCents: number;
  concept: string;
  /** REQUIRED, 360..86400. No-expiry QRs are rejected (no cancel endpoint). */
  expirationSeconds: number;
  /** 1-7 digits. */
  numRef?: string;
  /** <=50 keys, key <=40 chars, scalar values, strings <=500 chars. Returned as strings. */
  metadata?: Record<string, string | number | boolean | null>;
}

export interface QrCode {
  /** Banxico IDC. NOT a transaction id. */
  qrId: string;
  qrString: string;
  bankAccountId: string;
  amountCents: number;
  /** Local estimate (created + expirationSeconds); Pey returns no expiry timestamp. */
  expiresAt: number;
  demo?: true;
}

export interface NormalizedTransaction {
  transactionId: string;
  status: 'PENDING' | 'PAID';
  /** Total paid by payer, may include fee/tip. */
  amountCents: number;
  baseAmountCents: number | null;
  tipCents: number | null;
  feeCents: number | null;
  currency: string | null;
  paymentMethod: string | null;
  payableType: string | null;
  payableId: string | null;
  dateCreated: number | null;
  datePaid: number | null;
  demo?: true;
}

export interface TransactionPage {
  items: NormalizedTransaction[];
  nextToken: string | null;
  demo?: true;
}

export interface PeyClient {
  readonly demo: boolean;
  registerBankAccount(input: RegisterBankAccountInput): Promise<RegisterBankAccountResult>;
  getBankAccount(bankAccountId: string, expectedClabe?: string): Promise<BankAccount>;
  createQr(input: CreateQrInput): Promise<QrCode>;
  listQrTransactions(qrId: string, opts?: { nextToken?: string }): Promise<TransactionPage>;
  listBankAccountTransactions(bankAccountId: string, opts?: { nextToken?: string }): Promise<TransactionPage>;
  getTransaction(transactionId: string): Promise<NormalizedTransaction>;
}

export interface DemoPeyClient extends PeyClient {
  readonly demo: true;
  demoControls: {
    activateAccount(bankAccountId: string): void;
    failAccount(bankAccountId: string, errorMessage?: string): void;
    /** SIMULATED payment, not real money. */
    simulatePayment(qrId: string, amountCents?: number): NormalizedTransaction & { demo: true };
  };
}

export declare function createPeyClient(config: PeyClientConfig): PeyClient;
/**
 * Ids: DEMO{BA|QR|TX} + 12-char namespace + 8-digit sequence. The namespace is random per instance
 * (collision-resistant across instances/cold starts) unless `namespace` is given for deterministic tests.
 * State is in-memory per instance: ids from another instance are unknown to this one (404).
 */
export declare function createDemoPeyClient(opts?: { nowSeconds?: () => number; namespace?: string }): DemoPeyClient;

export interface DedupKeys {
  /** `pey:webhook:<webhook-id>` — UNIQUE in backend. */
  event: string;
  /** `pey:txn:<transactionId>` — UNIQUE in backend (same txn may arrive under several webhook ids). */
  transaction?: string;
}

export type WebhookEvent =
  | {
      kind: 'qr.payment_received';
      providerType: 'codi.qr.payment_received';
      transactionId: string;
      qrId: string;
      /** null => no recipient evidence in the webhook. */
      bankAccountId: string | null;
      amountCents: number;
      datePaid: number | null;
      numRef: string | null;
      concept: string | null;
      dedupKeys: Required<DedupKeys>;
      requiresReconciliation: true;
    }
  | {
      kind: 'bank_account.activated';
      providerType: 'bank.account.updated';
      bankAccountId: string;
      codiStatus: 'ACTIVE';
      entity: Entity | null;
      name: string | null;
      /** Full 18-digit CLABE from the webhook, or null. Confirm via getBankAccount; do not persist raw. */
      clabe: string | null;
      ownerType: string | null;
      dedupKeys: DedupKeys;
      requiresReconciliation: true;
    }
  | { kind: 'ignored' | 'unknown'; providerType: string | null; dedupKeys: DedupKeys; requiresReconciliation: false };

export interface VerifyWebhookInput {
  /** EXACT raw request body. Never JSON.stringify(parsedBody). */
  rawBody: string | Uint8Array | ArrayBuffer;
  headers: Record<string, string | string[] | undefined> | Headers | Map<string, string>;
  /** whsec_... ; pass [current, previous] during rotation. */
  secret: string | string[];
  nowSeconds?: number;
  /** Default 300. */
  toleranceSeconds?: number;
}

export declare function verifyWebhook(
  input: VerifyWebhookInput,
): Promise<{ webhookId: string; timestamp: number; event: WebhookEvent }>;
export declare function signWebhook(p: { secret: string; webhookId: string; timestamp: number; rawBody: string }): Promise<string>;
export declare function normalizeEvent(payload: unknown, webhookId: string): WebhookEvent;

export type ConfirmState = 'paid' | 'pending' | 'not_found' | 'amount_mismatch' | 'incomplete';

export interface ConfirmQrPaymentResult {
  state: ConfirmState;
  transaction: NormalizedTransaction | null;
  paidTransactions: NormalizedTransaction[];
  /** >1 PAID transaction on this QR. Pey does not document QRs as single-use. */
  repeatedPayment: boolean;
  /** false => pagination stopped at maxPages / token loop. */
  complete: boolean;
  /**
   * 'confirmed' only when the transaction was seen in the merchant bank-account listing.
   * 'none' = not found in scan (NOT proof of a different recipient). 'not_checked' = checkRecipient false.
   */
  recipient: { evidence: 'confirmed' | 'none' | 'not_checked'; scanComplete: boolean | null };
}

export declare function confirmQrPayment(
  client: PeyClient,
  p: {
    qrId: string;
    bankAccountId: string;
    expectedAmountCents: number;
    transactionId?: string;
    maxPages?: number;
    checkRecipient?: boolean;
    recipientMaxPages?: number;
  },
): Promise<ConfirmQrPaymentResult>;

export declare function webhookRecipientEvidence(
  event: { bankAccountId: string | null } | null | undefined,
  expectedBankAccountId: string,
): 'match' | 'mismatch' | 'absent';

export declare function collectPages<T>(
  fetchPage: (nextToken: string | undefined) => Promise<{ items: T[]; nextToken: string | null }>,
  opts?: { maxPages?: number; stopWhen?: (items: T[]) => boolean },
): Promise<{ items: T[]; complete: boolean; pages: number }>;

export declare function centsToMxn(cents: number): number;
export declare function mxnToCents(mxn: unknown): number | null;
export declare function isValidClabe(clabe: unknown): boolean;
export declare function maskClabe(clabe: unknown): string | null;
export declare function coarseBankStatus(codiStatus: CodiStatus): CoarseBankStatus;

export declare const DEFAULT_TIMEOUT_MS: number;
export declare const DEFAULT_TOLERANCE_SECONDS: number;
export declare const MIN_QR_EXPIRATION_SECONDS: 360;
export declare const MAX_QR_EXPIRATION_SECONDS: 86400;
export declare const PEY_OPENAPI_VERSION: '2026-10-20';
