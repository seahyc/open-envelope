#!/usr/bin/env node
// Mints an assistant token for /api/agent/* (read-only, except the fitness-write and weigh-in scopes).
//   node scripts/mint-agent-token.mjs <name> <member> <scope+scope> [asker+asker]
// `asker+asker` names the phone agents (PHONE_AGENTS names) whose answered questions this token
// may read in the events feed. Left out, it reads none.
// Prints two lines: the token, for the bot only (keep it in a 0600 file), and the
// AGENT_READ_TOKENS entry for the server's .env, which holds only a sha256 of the token.
import { createHash, randomBytes } from 'node:crypto';

const NAME = /^[a-z][a-z0-9-]{0,23}$/;
const [name, member, scopes, askers = '', ...extra] = process.argv.slice(2);
const known = ['presence', 'location', 'finance', 'shared-finance', 'budget', 'events', 'training', 'fitness', 'fitness-write', 'weigh-in'];
if (!name || !NAME.test(name) || !member || !scopes || extra.length > 0
  || !scopes.split('+').every((s) => known.includes(s))
  || (askers && !askers.split('+').every((a) => NAME.test(a)))) {
  console.error(`usage: mint-agent-token.mjs <name> <member> <scope+scope> [asker+asker]  (scopes: ${known.join(', ')})`);
  process.exit(2);
}
const token = `oer.${name}.${randomBytes(32).toString('base64url')}`;
const hash = createHash('sha256').update(token).digest('hex');
console.log(`token=${token}`);
console.log(`env=${name}:${member}:${scopes}:${hash}${askers ? `:${askers}` : ''}`);
