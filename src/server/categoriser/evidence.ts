import type Database from 'better-sqlite3';
import { hh } from '../lib/tenancy.js';
import { normalizeMerchantKey } from './normalize.js';
import type { CategorySchema } from './schema.js';

/**
 * What a transaction can be sorted by without guessing: the owner's own earlier answer for the same
 * payee, a well-known business, or the words written on the payment. Nothing here calls a model, and
 * anything it does not recognise stays unsorted.
 */
export interface Evidence {
  categoryId: string;
  why: 'your earlier answer' | 'known business' | 'words on the payment' | 'bank wording';
}

type Concept =
  | 'groceries' | 'dining' | 'ride' | 'transit' | 'retail' | 'travel' | 'medical' | 'online' | 'phone'
  | 'insurance' | 'housing' | 'entertainment' | 'donation' | 'fee' | 'interest' | 'invested';

/** Households name their categories differently, so a concept finds its place by the words in the id. */
const PLACES: Record<Concept, RegExp[]> = {
  groceries: [/grocer/, /^exp.*food/],
  dining: [/dining|restaurant|hawker/, /^exp.*food/],
  ride: [/ride|taxi/, /^exp.*transport/],
  transit: [/transit/, /^exp.*transport/],
  retail: [/^exp.*(?:retail|shopping|clothing)/],
  travel: [/^exp.*(?:travel|holiday)/],
  medical: [/^exp.*(?:medical|health)/],
  online: [/^exp.*(?:online-services|subscription|software)/],
  phone: [/^exp.*(?:phone|telco|mobile)/],
  insurance: [/^exp.*insurance/],
  housing: [/^exp.*(?:housing|utilit|home)/],
  entertainment: [/^exp.*entertainment/],
  donation: [/^exp.*(?:donation|charity|gifts)/],
  fee: [/^fee/, /^exp.*(?:bank-fees|miscellaneous)/],
  interest: [/^int\./, /passive-income\.cash-accounts$/, /interest/],
  invested: [/^assets.*(?:retirement|invest)/, /^xfer\.own/],
};

/** Businesses the public knows by one line of trade. A name that could be several things is left out. */
const KNOWN: Array<[RegExp, Concept]> = [
  [/\b(?:MCDONALD S?|BURGER KING|KFC|SHAKE SHACK|TOAST BOX|YAKUN|YA KUN|STARBUCKS|COFFEE BEAN|KOPITIAM|KOUFU|MR BEAN|PARIS BAGUETTE|SOUP SPOON|FOODPANDA|DELIVEROO|GRABFOOD)\b/, 'dining'],
  [/\b(?:SIA|SINGAPORE AIRLINES|SCOOT|AIRASIA|CATHAY|JETSTAR|BOOKING COM|AIRBNB|HOTELS? COM|KLOOK|COPTHORNE\w*)\b/, 'travel'],
  [/\bHOTEL\b/, 'travel'],
  [/\b(?:LAZADA|SHOPEE|AMAZON|AMZN|ALIEXPRESS|TAOBAO|TEMU|IKEA|CAROUSELL\w*|CHALLENGER|XIAOMI|UNIQLO|DECATHLON|MARKS SPENCER|IHERB|HARVEY NORMAN|COURTS|BEST DENKI|EU YAN SANG|DREAME|PINDUODUO|LANEIGE|KING POWER)\b/, 'retail'],
  [/\b(?:GUARDIAN|WATSONS?|WATSON S)\b/, 'retail'],
  [/\b(?:NTUC|FAIRPRICE|SHENG SIONG|COLD STORAGE|DON DON DONKI|REDMART|MINIMART|GIANT HYPER\w*)\b/, 'groceries'],
  [/\b(?:TTSH|TAN TOCK SENG|NATIONAL HEALTHCARE|NHG|NUHS|SINGHEALTH|HEALTHHUB|KKH|POLYCLINICS?|DENTAL|CLINIC|HOSPITAL|PHARMACY)\b/, 'medical'],
  [/\b(?:M1LTD|SINGTEL|STARHUB|CIRCLES LIFE|EIGHT TELECOM|SIMBA TELECOM)\b/, 'phone'],
  [/\b(?:ANTHROPIC|CLAUDE|OPENAI|CHATGPT|CURSOR|NETFLIX|SPOTIFY|APPLE COM|ICLOUD|YOUTUBE|AMZNPRIME\w*)\b/, 'online'],
  [/\b(?:SP SERVICES|SERAYA ENERGY|GENECO|KEPPEL ELECTRIC|SENOKO|CITY ENERGY|MANAGEMENT CORPN STRATA|BATHROOM|CONTRACTORS?)\b/, 'housing'],
  [/\b(?:INCOME INSURANCE|PRUDENTIAL|GREAT EASTERN|AIA|SINGLIFE|MANULIFE)\b/, 'insurance'],
  [/\b(?:GV|GOLDEN VILLAGE|SHAW THEATRES|CATHAY CINEPLEX\w*)\b/, 'entertainment'],
  [/\b(?:BUDDHIST|TEMPLE|CHURCH|MOSQUE|GIVING SG)\b/, 'donation'],
  [/\b(?:GRAB RIDES|TADA|GOJEK|CABCHARGE|COMFORTDELGRO|RYDE|FLEXAR)\b/, 'ride'],
  [/\b(?:FLASHPAY|EZ ?LINK|SIMPLYGO|BUS MRT|MRT)\b/, 'transit'],
  [/\b(?:RESTAURANT|CAFE|COFFEE|BISTRO|EATERY|FOOD|SUSHI|DUMPLINGS?|VEGETARIAN|FISHBALL|YONG TAU? ?(?:FOO|HU)|BAK KUT TEH|TOFU|TEAHOUSE|CATERING|BAKERY|UDON|RAMEN|COCONUT|FRUIT|GOURMET|WOK HEY|FNB|SALAD STOP|CHATRAMUE)\b/, 'dining'],
];

/** Words someone writes on a transfer that say what it paid for. */
const MEMO: Array<[RegExp, Concept]> = [
  [/\b(?:AIRCON|EPOXY|ELECTRICAL|LIGHTING|CORNICE|PLUMBING|CARPENTRY|TILING|PAINTING|FIBER|RENOVATION|BATHROOM)\b/, 'housing'],
  [/\b(?:SUSHI|LUNCH|DINNER|BREAKFAST|COFFEE|COFF|SUPPER)\b/, 'dining'],
];

const BANK: Array<[RegExp, Concept, 'in' | 'out' | 'any']> = [
  [/^(?:ANNUAL FEE|GST)(?: REVERSAL)?$|CCY CONVERSION FEE|^AMAZE FEES$|ADMIN FEE$/, 'fee', 'any'],
  [/^INTEREST (?:CREDIT|EARNED)|^MONTHLY INTEREST/, 'interest', 'in'],
  [/^PUR OF\b/, 'invested', 'out'],
];

/** Fitting out a home is paid once, however many payments it takes. */
export const HOME_FIT_OUT = /\b(?:AIRCON INSTALLATION|EPOXY|ELECTRICAL WORK|LIGHTING|CORNICE|CARPENTRY|TILING|RENOVATION|BATHROOM)\b/i;

const NOISE = new Set(['SI', 'SIN', 'SING', 'SINGA', 'SINGAP', 'SINGAPO', 'SINGAPOR', 'SGD', 'ECOM', 'OTHR', 'OTHER', 'AMAZE', 'WWW', 'COM', 'PTE', 'LTD', 'N']);
/** Banks mask people's names ("ADXX BEXX"). Such a payee is a person, whatever the name resembles. */
const MASKED_NAME = /\b[A-Z]{1,6}X{2,}\b/;

/** Payee and the words written on the payment. Banks put them either side of "OTHR". */
export function payeeAndMemo(merchant: string): { payee: string; memo: string } {
  const key = normalizeMerchantKey(merchant);
  const at = key.search(/\bOTHR\b/);
  if (at < 0) return { payee: key, memo: '' };
  return { payee: key.slice(0, at).trim(), memo: key.slice(at + 4).replace(/\bOTHR\b/g, '').trim() };
}

/** One key for one payee: booking codes, town names and card wrappers are dropped. */
export function payeeKey(merchant: string): string {
  const { payee, memo } = payeeAndMemo(merchant);
  const base = (payee || memo).replace(/^(?:AMAZE|NETS QR NETS QR PURCHASE|DEBIT PURCHASE(?: [A-Z]{3})?(?: XX)?)\s+/, '');
  const tokens = base.split(' ');
  const kept = tokens.filter((token, i) => token
    && !(i > 0 && token.length >= 6 && /\d/.test(token))
    && !(i > 0 && token.length >= 12)
    && !NOISE.has(token));
  // "GRAB A 1ABC…": a lone letter is part of a booking code.
  while (kept.length > 1 && kept[kept.length - 1]!.length === 1) kept.pop();
  return kept.join(' ') || base || merchant.trim().toUpperCase();
}

export function isPerson(merchant: string): boolean {
  return MASKED_NAME.test(payeeAndMemo(merchant).payee);
}

export class EvidenceSorter {
  constructor(private db: Database.Database, private schema: CategorySchema) {}

  find(merchant: string, amountCents: number): Evidence | null {
    // Payees the owner marked "always ask" are always asked about.
    return this.asksFirst(merchant) ? null : this.suggest(merchant, amountCents);
  }

  /** The same evidence, for a question that is asked anyway. */
  suggest(merchant: string, amountCents: number): Evidence | null {
    const { payee, memo } = payeeAndMemo(merchant);
    const key = payeeKey(merchant);
    const own = this.earlierAnswer([payee, key], amountCents);
    if (own) return { categoryId: own, why: 'your earlier answer' };

    const text = `${payee}${memo ? ` ${memo}` : ''}`;
    for (const [pattern, concept, direction] of BANK) {
      if ((direction === 'in' && amountCents < 0) || (direction === 'out' && amountCents > 0)) continue;
      if (pattern.test(text)) return this.place(concept, 'bank wording');
    }
    if (memo && amountCents < 0) {
      const written = MEMO.find(([pattern]) => pattern.test(memo));
      if (written) return this.place(written[1], 'words on the payment');
    }
    if (isPerson(merchant)) return null;
    const trade = KNOWN.find(([pattern]) => pattern.test(payee));
    return trade ? this.place(trade[1], 'known business') : null;
  }

  asksFirst(merchant: string): boolean {
    const { payee } = payeeAndMemo(merchant);
    const key = payeeKey(merchant);
    const flagged = this.db.prepare('SELECT DISTINCT merchant_key FROM merchant_memory WHERE household_id = ? AND flag_ask = 1').all(hh()) as Array<{ merchant_key: string }>;
    return flagged.some((row) => [payee, key].some((name) => name === row.merchant_key || name.startsWith(`${row.merchant_key} `) || payeeKey(row.merchant_key) === name));
  }

  /** The same payee, answered the same way every time. A different answer for part of them is no answer. */
  private earlierAnswer(names: string[], amountCents: number): string | null {
    const rows = this.db.prepare('SELECT merchant_key, category_id FROM merchant_memory WHERE household_id = ? AND flag_ask = 0').all(hh()) as Array<{ merchant_key: string; category_id: string }>;
    for (const name of names) {
      if (name.length < 4) continue;
      const hits = new Set(rows.filter((row) => row.merchant_key === name || payeeKey(row.merchant_key) === name).map((row) => row.category_id));
      if (hits.size !== 1) continue;
      const node = this.schema.categories.find((category) => category.id === [...hits][0]);
      if (!node || (node.kind === 'income' && amountCents < 0)) continue;
      // Someone you usually pay can also pay you, and that is not a refund.
      if (node.kind === 'expense' && amountCents > 0) continue;
      return node.id;
    }
    return null;
  }

  private place(concept: Concept, why: Evidence['why']): Evidence | null {
    for (const pattern of PLACES[concept]) {
      const node = this.schema.categories.find((category) => pattern.test(category.id));
      if (node) return { categoryId: node.id, why };
    }
    return null;
  }
}
