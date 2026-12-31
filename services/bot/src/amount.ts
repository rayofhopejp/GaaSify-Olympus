import type { SpendingAmount } from '@gaasify/ports/bot';

// Currency symbols shared by multiple countries need an explicit code.
const symbols: Record<string, string> = { JPY: '¥|円', USD: 'US\\$|米ドル', EUR: '€|ユーロ', GBP: '£', KRW: '₩' };
const number = '(?<![0-9.,+\\-])((?:[1-9]\\d{0,2}(?:,\\d{3})+|0|[1-9]\\d*)(?:\\.\\d+)?)(?!\\d|[.,]\\d)';

export function verifiedAmount(evidence: string, amount: SpendingAmount): boolean {
  const currency = amount.foreignAmount?.currency ?? 'JPY';
  const expected = amount.foreignAmount?.minorUnits ?? amount.amountJPY;
  if (expected === null) return true;
  const digits = currency === 'JPY' || currency === 'KRW' ? 0 : 2;
  const marker = `(?:(?<![A-Za-z])${currency}(?![A-Za-z])${symbols[currency] ? '|' + symbols[currency] : ''})`;
  const text = evidence.normalize('NFKC').replaceAll('−', '-');
  const patterns = [`${marker}\\s*${number}`, `${number}\\s*${marker}`];
  if (currency === 'USD') patterns.push(`USD\\s*\\$\\s*${number}`);
  for (const pattern of patterns) {
    for (const match of text.matchAll(new RegExp(pattern, 'gi'))) {
      const [whole, fraction = ''] = match[1]!.replaceAll(',', '').split('.');
      if (/[1-9]/.test(fraction.slice(digits))) continue;
      const units = Number(whole + fraction.slice(0, digits).padEnd(digits, '0'));
      if (units === expected) return true;
    }
  }
  return false;
}

export function formatAmount(amount: SpendingAmount): string {
  if (amount.foreignAmount) {
    const { currency, minorUnits } = amount.foreignAmount;
    const digits = currency === 'KRW' ? 0 : 2;
    return `${(minorUnits / 10 ** digits).toLocaleString('ja-JP', {
      minimumFractionDigits: digits, maximumFractionDigits: digits,
    })} ${currency}`;
  }
  return amount.amountJPY === null ? '金額未確認' : `${amount.amountJPY.toLocaleString('ja-JP')}円`;
}
