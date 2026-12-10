/**
 * One-time code detection for forwarded text messages.
 *
 * A message that carries a one-time code is dropped at ingest and never stored, so this
 * errs towards "yes": a code word plus a number that is not clearly something else
 * (an amount, a card ending, a date, a phone number, a reference) counts as a code.
 */

const CURRENCY = 'sgd|usd|eur|gbp|aud|myr|jpy|cny|hkd|thb|inr|nzd|chf|cad|idr|rm|rp';

/** Words that only show up around one-time codes or sign-in checks. */
const STRONG_WORDS = new RegExp(
  [
    String.raw`\b(?:otp|o\.t\.p\.?|passcode|pass\s?code|2fa|tac|sms\s?code)\b`,
    String.raw`\bone[-\s]?time\s+(?:pass(?:word|code)?|pin|code|key)\b`,
    String.raw`\btwo[-\s]?factor\b`,
    String.raw`\b(?:verif(?:y|ying|ied|ication)|authenticat\w*|log[-\s]?in|sign[-\s]?in)\b`,
    String.raw`\b(?:security|secure|access|activation|confirmation|authori[sz]ation|reset)\s+(?:code|pin|number|token)\b`,
    '验证码|驗證碼|校验码|动态密码|動態密碼',
    String.raw`\bkode\s+(?:otp|verifikasi)\b`,
  ].join('|'),
  'i',
);

/** Generic words that mean a one-time code unless a harmless qualifier comes first. */
const WEAK_WORDS = /\b(?:code|pin|password|token)\b/gi;
const HARMLESS_QUALIFIER = new RegExp(
  String.raw`\b(?:promo(?:tion(?:al)?)?|postal|post|zip|qr|ref(?:erence)?|country|area|mcc|bank|swift|branch|sort|booking|order|voucher|coupon|discount|redemption|tracking|referral|gift|product|item|error|invite|airport)\s+$`,
  'i',
);

/** "123456 is your ..." needs no other code word. */
const CODE_IS_YOUR = /(?<![\w.,:/$-])(?:[A-Za-z]{1,3}-)?\d{4,8}\s+is\s+(?:your|the)\b/i;

/** A letters-and-digits code straight after a code word: "code is A1B2C3". */
const MIXED_CODE_AFTER_WORD =
  /\b(?:otp|code|pin|passcode|password|token)\b\s*(?:is|:|=|-)?\s*(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{4,10}\b/i;

const NUMBER_TOKEN = /(?<![\w.,:/$-])((?:[A-Za-z]{1,3}-)?\d{4,8}|\d{3}[\s-]\d{3})(?![\w]|[.,:/-]\d)/g;

const AMOUNT_BEFORE = new RegExp(String.raw`(?:${CURRENCY}|s\$|us\$|\$)\s*$`, 'i');
const AMOUNT_AFTER = new RegExp(String.raw`^\s*(?:${CURRENCY})\b`, 'i');
const ACCOUNT_BEFORE = new RegExp(
  String.raw`(?:ending(?:\s+(?:in|with))?|card(?:\s+(?:no\.?|number))?|a\/c(?:\s+no\.?)?|acct(?:\s+no\.?)?|acc(?:\s+no\.?)?|account(?:\s+(?:no\.?|number))?|[x*•]{2,})[\s:#-]*$`,
  'i',
);
const REFERENCE_BEFORE = /(?:ref(?:erence)?|txn|transaction|trace)(?:\s*(?:no\.?|number|id|code|#))?[\s:#-]*$/i;
const MONTH_BEFORE = /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s*$/i;
const PHONE_BEFORE = /(?:\d{3,}[\s-]|(?:call|tel|hotline|contact|dial|\+65|\(65\))[\s:.]*)$/i;
const PHONE_AFTER = /^[\s-]\d{3,}/;

function hasCodeWord(text: string): boolean {
  if (STRONG_WORDS.test(text)) return true;
  for (const match of text.matchAll(WEAK_WORDS)) {
    const before = text.slice(Math.max(0, match.index - 24), match.index);
    if (!HARMLESS_QUALIFIER.test(before)) return true;
  }
  return false;
}

/** True when the text holds a 4 to 8 digit number that is not an amount, card ending, date, phone or reference. */
function hasFreeNumber(text: string): boolean {
  for (const match of text.matchAll(NUMBER_TOKEN)) {
    const token = match[1]!;
    const before = text.slice(Math.max(0, match.index - 28), match.index);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 12);
    if (AMOUNT_BEFORE.test(before) || AMOUNT_AFTER.test(after)) continue;
    if (ACCOUNT_BEFORE.test(before)) continue;
    if (REFERENCE_BEFORE.test(before)) continue;
    if (PHONE_BEFORE.test(before) || PHONE_AFTER.test(after)) continue;
    if (/^(?:19|20)\d{2}$/.test(token) && MONTH_BEFORE.test(before)) continue;
    return true;
  }
  return false;
}

export function looksLikeOneTimeCode(text: string): boolean {
  if (!text) return false;
  if (CODE_IS_YOUR.test(text)) return true;
  if (!hasCodeWord(text)) return false;
  return hasFreeNumber(text) || MIXED_CODE_AFTER_WORD.test(text);
}
