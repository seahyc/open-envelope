export interface BankAlertHint {
  id: string;
  domains: string[];
  boost: number;
  /** Matches the SMS sender ID once lower-cased and stripped to letters and digits. */
  smsSender?: RegExp;
  /** Matches the bank's name in the SMS text. Used only when the phone passed no sender. */
  smsBody?: RegExp;
}

export const BANK_ALERT_HINTS: BankAlertHint[] = [
  { id: 'ocbc', domains: ['ocbc.com', 'ocbc.com.sg', 'notify.ocbc.com'], boost: 0.08, smsSender: /^ocbc/, smsBody: /\bocbc\b/i },
  { id: 'dbs', domains: ['dbs.com', 'dbs.com.sg', 'posb.com.sg'], boost: 0.08, smsSender: /^(?:dbs|posb|paylah)/, smsBody: /\b(?:dbs|posb|paylah)\b/i },
  { id: 'uob', domains: ['uob.com.sg', 'uobgroup.com'], boost: 0.08, smsSender: /^uob/, smsBody: /\buob\b/i },
  { id: 'citi', domains: ['citibank.com.sg', 'citibank.com', 'citi.com'], boost: 0.05, smsSender: /^citi/, smsBody: /\bciti(?:bank)?\b/i },
  { id: 'hsbc', domains: ['hsbc.com.sg', 'hsbc.com'], boost: 0.05, smsSender: /^hsbc/, smsBody: /\bhsbc\b/i },
  { id: 'sc', domains: ['sc.com', 'standardchartered.com'], boost: 0.05, smsSender: /^(?:stanchart|standardchartered)/, smsBody: /\bstandard chartered\b/i },
  { id: 'maybank', domains: ['maybank.com', 'maybank.com.sg', 'maybank2u.com.sg'], boost: 0.05, smsSender: /^maybank/, smsBody: /\bmaybank\b/i },
  { id: 'trust', domains: ['trustbank.sg'], boost: 0.05, smsSender: /^trust(?:bank)?(?:sg)?$/, smsBody: /\btrust bank\b/i },
  { id: 'gxs', domains: ['gxs.com.sg'], boost: 0.05, smsSender: /^gxs/, smsBody: /\bgxs\b/i },
  // SMS only: no email domains, so email parsing is unchanged.
  { id: 'amex', domains: [], boost: 0.05, smsSender: /^(?:amex|americanexpress)/, smsBody: /\b(?:amex|american express)\b/i },
];
