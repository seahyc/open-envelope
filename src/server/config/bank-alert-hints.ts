export interface BankAlertHint {
  id: string;
  domains: string[];
  boost: number;
  /** Matches the SMS sender ID once lower-cased and stripped to letters and digits. */
  smsSender?: RegExp;
}

export const BANK_ALERT_HINTS: BankAlertHint[] = [
  { id: 'ocbc', domains: ['ocbc.com', 'ocbc.com.sg', 'notify.ocbc.com'], boost: 0.08, smsSender: /^ocbc/ },
  { id: 'dbs', domains: ['dbs.com', 'dbs.com.sg', 'posb.com.sg'], boost: 0.08, smsSender: /^(?:dbs|posb|paylah)/ },
  { id: 'uob', domains: ['uob.com.sg', 'uobgroup.com'], boost: 0.08, smsSender: /^uob/ },
  { id: 'citi', domains: ['citibank.com.sg', 'citibank.com', 'citi.com'], boost: 0.05, smsSender: /^citi/ },
  { id: 'hsbc', domains: ['hsbc.com.sg', 'hsbc.com'], boost: 0.05, smsSender: /^hsbc/ },
  { id: 'sc', domains: ['sc.com', 'standardchartered.com'], boost: 0.05, smsSender: /^(?:stanchart|standardchartered)/ },
  { id: 'maybank', domains: ['maybank.com', 'maybank.com.sg', 'maybank2u.com.sg'], boost: 0.05, smsSender: /^maybank/ },
  { id: 'trust', domains: ['trustbank.sg'], boost: 0.05, smsSender: /^trust(?:bank)?(?:sg)?$/ },
  { id: 'gxs', domains: ['gxs.com.sg'], boost: 0.05, smsSender: /^gxs/ },
  // SMS only: no email domains, so email parsing is unchanged.
  { id: 'amex', domains: [], boost: 0.05, smsSender: /^(?:amex|americanexpress)/ },
];
