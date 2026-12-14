export interface BalanceValue {
  value: string;
  label: string;
  original: string;
  unlimited: boolean;
  positive: boolean;
}

/** Keep currencies separate: a wallet balance has no percentage denominator. */
export function parseQuotaBalance(balance: string): BalanceValue[] {
  if (/^(?:无限(?:额度)?|不限(?:额|量)?|unlimited|∞)$/i.test(balance.trim())) {
    return [{ value: "∞", label: "无限额度", original: balance, unlimited: true, positive: true }];
  }
  const values: BalanceValue[] = [];
  for (const part of balance.split(/\s*\/\s*/)) {
    const match = part.trim().match(/^([¥￥$€£]?)\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([^\d/]*)$/);
    if (!match) return [];
    const amount = Number(match[2]!.replace(/,/g, ""));
    if (!Number.isFinite(amount)) return [];
    const label = match[3]?.trim() || ({ "¥": "CNY", "￥": "CNY", "$": "USD", "€": "EUR", "£": "GBP" }[match[1]!] ?? "余额");
    values.push({ value: amount.toFixed(1), label, original: part.trim(), unlimited: false, positive: amount > 0 });
  }
  return values;
}
