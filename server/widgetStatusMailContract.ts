export const WIDGET_SUBJECT = '[369] Offene Bestellungen' as const;
export const WIDGET_STATUSES = ['offen', 'bezahlt', 'gepackt', 'versendet', 'zugestellt', 'abgeholt', 'storniert'] as const;
export type WidgetOrderStatus = typeof WIDGET_STATUSES[number];
export type WidgetSourceOrder = {
  orderId: unknown; orderDate: unknown; firstName: unknown; lastName: unknown;
  total: unknown; status: unknown; [key: string]: unknown;
};
export type WidgetSourceDetail = WidgetSourceOrder & { items: unknown };
export type WidgetOrder = {
  number: string; createdAt: string; customer: string; total: number;
  status: WidgetOrderStatus; url: string; items: Array<{ name: string; qty: number }>;
};
export type WidgetPayload = {
  generatedAt: string; currency: 'EUR'; totalOpenValue: number; orders: WidgetOrder[];
};
export type WidgetSnapshot = { payload: WidgetPayload; fingerprint: string };
export type WidgetPending = {
  id: string; fingerprint: string; body: string; dailyDay: string | null;
  configurationHash: string; createdAt: string;
};
export type WidgetState = {
  fingerprint: string | null; lastDailyDay: string | null; pending: WidgetPending | null;
};
export interface WidgetLease {
  readState(): Promise<WidgetState>;
  stage(input: Omit<WidgetPending, 'id' | 'createdAt'>): Promise<WidgetPending>;
  acknowledge(id: string, providerId: string): Promise<void>;
}
export interface WidgetStore {
  withLease<T>(work: (lease: WidgetLease) => Promise<T>): Promise<
    { acquired: false } | { acquired: true; value: T }
  >;
}
export type WidgetTransport = (input: {
  from: string; to: string; subject: typeof WIDGET_SUBJECT; text: string; idempotencyKey: string;
}) => Promise<{ accepted: true; providerId: string } | { accepted: false }>;
