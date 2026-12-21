import readline from 'node:readline';

/** Return first-confirmation consent, or an unanswered result when input ends. */
export function confirm(question, { input = process.stdin, output = process.stdout, force = false } = {}) {
  if (force) return Promise.resolve({ confirmed: true, reason: 'forced' });
  if (input.readableEnded || input.destroyed) return Promise.resolve({ confirmed: false, reason: 'unanswered' });
  return new Promise(resolve => {
    const rl = readline.createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(result);
    };
    rl.once('line', answer => finish({ confirmed: /^y(es)?$/i.test(answer), reason: 'answered' }));
    rl.once('close', () => finish({ confirmed: false, reason: 'unanswered' }));
    output.write(`  ${question} [y/N] `);
  });
}

/** Return whether an explicit answer grants interactive consent for differing items. */
export function secondConsent({ inputTTY, outputTTY, answer } = {}) {
  return inputTTY === true && outputTTY === true && typeof answer === 'string' && /^y(es)?$/i.test(answer);
}
