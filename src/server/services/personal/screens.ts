/**
 * What the phone app shows: screens, cards, their order and labels, what is switched on, and the
 * oldest app version this server still supports. The app renders what it knows and skips unknown
 * ids, so cards can be added, renamed and reordered without an app release.
 */
export const SCREENS_SCHEMA = 1;

export interface Audience {
  /** The household owner, the only person who is ever shown money. */
  owner: boolean;
  household: boolean;
  location: boolean;
  questions: boolean;
}

const parts = (version: string): number[] | null => {
  const match = /^(\d{1,6})(?:\.(\d{1,6}))?(?:\.(\d{1,6}))?/.exec(version.trim());
  return match ? [1, 2, 3].map((i) => Number(match[i] ?? 0)) : null;
};

export function olderThan(version: string, minimum: string): boolean {
  const have = parts(version);
  const need = parts(minimum);
  if (!have || !need) return false;
  const at = have.findIndex((n, i) => n !== need[i]);
  return at >= 0 && have[at]! < need[at]!;
}

export function screens(
  audience: Audience, query: { platform?: string; version?: string }, env: NodeJS.ProcessEnv = process.env,
) {
  const platform = query.platform === 'android' ? 'android' : 'ios';
  const configured = env[`PHONE_MIN_APP_VERSION_${platform.toUpperCase()}`]?.trim();
  const minAppVersion = configured && parts(configured) ? configured : '0.0.0';
  const card = (id: string, label: string, shown = true) => (shown ? [{ id, label }] : []);
  return {
    schema: SCREENS_SCHEMA,
    minAppVersion,
    updateRequired: query.version ? olderThan(query.version, minAppVersion) : false,
    features: {
      location: audience.location,
      health: true,
      questions: audience.questions,
      money: audience.owner,
      household: audience.household,
    },
    screens: [
      {
        id: 'today',
        title: 'Today',
        cards: [
          ...card('questions', 'Questions for you', audience.questions),
          ...card('training', 'Training'),
          ...card('where', 'Where'),
          ...card('body', 'Body'),
          ...card('food', 'Food'),
          ...card('money', 'Money', audience.owner),
          ...card('home', 'Home', audience.household),
        ],
      },
      { id: 'sharing', title: 'Sharing', cards: card('sharing', 'Who sees what') },
    ],
  };
}
