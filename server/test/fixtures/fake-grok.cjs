const fs = require('node:fs');
const args = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify(entry) + '\n');
const out = value => console.log(JSON.stringify(value));
log({ args });
if (args[0] === 'whoami') {
  out({ isAuthenticated: process.env.FAKE_GROK_AUTH !== '0', userInfo: { email: 'build@example.test' } });
} else if (args[0] === 'models') {
  console.log('Available models:\n  * grok-test (default)\n  composer-test    Composer Test');
} else if (args[0] === 'usage') {
  out({ status: 'ok', plan: 'Free', usedPercent: 5, resetsAt: '2027-01-10T04:01:17Z', payAsYouGo: { mode: 'disabled' } });
} else if (args[0] === '--version') {
  console.log('grok-test 2.0.15');
} else if (args.includes('stdio') && args.includes('agent')) {
  log({ acpArgs: args });
  process.argv = [process.execPath, __filename, 'acp'];
  require('./fake-agy.cjs');
} else if (args[0] === 'doctor') {
  out({ gatewayAuthPresent: false, grokBotAppSession: { usable: process.env.FAKE_GROK_BOT_AUTH !== '0' } });
} else if (args[0] === 'bots' && args[1] === 'list') {
  if (process.env.FAKE_GROK_BOT_DENIED === '1') { out({ error: { message: 'EnsureSandBox failed: 401 Grok Bot requires an Ultra subscription or a Premium self-serve team seat' } }); process.exit(1); }
  if (process.env.FAKE_GROK_BOT_AUTH === '0') process.exit(1);
  out([{ id: 'bot-1', name: 'Researcher', title: 'Research' }]);
} else if (args[0] === 'send' || args[0] === 'thread') {
  const file = process.env.FAKE_GROK_BOT_STATE;
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { count: 0, polls: 0, entries: [] };
  if (args[0] === 'send') {
    state.count++;
    state.polls = 0;
    state.slow = args[2].includes('slow cloud');
    state.entries.push({ id: `u${state.count}`, role: 'user', content: args[2] });
    fs.writeFileSync(file, JSON.stringify(state));
    out({ id: args[1], delivery: args[2].includes('unknown receipt') ? 'unknown' : 'accepted', messageId: `u${state.count}` });
  } else {
    state.polls++;
    if (state.polls >= 2 && !state.slow && !state.entries.some(entry => entry.id === `a${state.count}`)) {
      state.entries.push({ id: `tool${state.count}`, kind: 'tool-call', text: 'tool output is not an answer' });
      state.entries.push({ id: `a${state.count}`, kind: 'send-message', message: { type: 'text', content: `cloud reply ${state.count}` } });
    }
    fs.writeFileSync(file, JSON.stringify(state));
    out({ target: { id: args[1] }, thread: { entries: state.entries } });
  }
} else if (args[0] === 'login' || args[0] === 'logout') {
  process.exit(0);
} else {
  console.error('unsupported fixture args');
  process.exit(2);
}
