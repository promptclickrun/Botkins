export type ShopPeriod = 'week' | 'month' | 'total';
export type ShopPermission = {
  id: string; shop: string; currency: string; limit: number; perOrder: number; period: ShopPeriod;
  used: number; pending: number; remaining: number; active: boolean;
};
export type ShopOrder = {
  id: string; shop: string; amount: number; currency: string; status: string; orderId?: string; at: number;
};
export type ShopWalletStatus = {
  connected: boolean; canConnect: boolean; canPay: boolean; canGrant: boolean;
  approvalUrl?: string; permissions: ShopPermission[]; orders: ShopOrder[]; notice?: string;
};
export type ShopWalletAction = {
  action: 'connect' | 'disconnect' | 'refresh' | 'grant' | 'revoke' | 'verify';
  id?: string; shop?: string; currency?: string; limit?: number; perOrder?: number; period?: ShopPeriod; intent?: string;
};
