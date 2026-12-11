#!/usr/bin/env node
// Mints a read-only assistant token for /api/agent/*.
//   node scripts/mint-agent-token.mjs <name> <member> <scope+scope>
// Prints two lines: the token, for the bot only (keep it in a 0600 file), and the
// AGENT_READ_TOKENS entry for the server's .env, which holds only a sha256 of the token.
import { createHash, randomBytes } from 'node:crypto';

const [name, member, scopes] = process.argv.slice(2);
const known = ['presence', 'location', 'finance', 'events'];
if (!name || !/^[a-z][a-z0-9-]{0,23}$/.test(name) || !member || !scopes
  || !scopes.split('+').every((s) => known.includes(s))) {
  console.error(`usage: mint-agent-token.mjs <name> <member> <scope+scope>  (scopes: ${known.join(', ')})`);
  process.exit(2);
}
const token = `oer.${name}.${randomBytes(32).toString('base64url')}`;
const hash = createHash('sha256').update(token).digest('hex');
console.log(`token=${token}`);
console.log(`env=${name}:${member}:${scopes}:${hash}`);
