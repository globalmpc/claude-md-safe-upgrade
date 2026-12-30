#!/usr/bin/env node
// A stand-in for the `claude` binary, so tests need no network and no account.
// It behaves like a model that follows the CLAUDE.md in its working folder.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const instructionFile = path.join(process.cwd(), 'CLAUDE.md');
const instructions = fs.existsSync(instructionFile) ? fs.readFileSync(instructionFile, 'utf8') : '';
const projectOnly = args.join(' ').includes('--setting-sources project');

const askedModel = args[args.indexOf('--model') + 1];
// FAKE_ROUTED_TO: what a model router does, another model answers than the one asked for.
const model = process.env.FAKE_ROUTED_TO ?? askedModel;

function reply(result, structured) {
  process.stdout.write(JSON.stringify([
    { type: 'system', subtype: 'init', model: askedModel },
    { type: 'assistant', message: { model, content: [{ type: 'text', text: result }] } },
    { type: 'result', is_error: false, result, structured_output: structured ?? null },
  ]));
}

if (prompt.includes('List every rule that STARTS in lines')) {
  reply('', { rules: JSON.parse(fs.readFileSync(process.env.FAKE_RULES, 'utf8')) });
} else if (prompt.includes('Return "answers"')) {
  const answers = [...prompt.matchAll(/<answer number="\d+">\n([\s\S]*?)\n<\/answer>/g)].map((match) => match[1].includes('WARM'));
  reply('', { answers: process.env.FAKE_TEXT_ANSWERS === '1' ? answers.map(String) : answers });
} else if (prompt.startsWith('List the file path of every CLAUDE.md')) {
  const token = /exact token (\S+)/.exec(instructions)?.[1];
  const leak = process.env.FAKE_LEAK === '1' ? '/Users/someone/.claude/CLAUDE.md\n' : '';
  if (!projectOnly) reply('/Users/someone/.claude/CLAUDE.md\nREADY');
  else if (token) reply(`${leak}${instructionFile}\nREADY\n${token}`);
  else reply(leak ? `${leak}READY` : 'NONE\nREADY');
} else if (process.env.FAKE_EMPTY === '1') {
  reply('  \n');
} else {
  // FAKE_SEEN: notes what the scratch CLAUDE.md and its first import really held.
  const imported = /@(_external\/[^\s]+)/.exec(instructions)?.[1];
  if (process.env.FAKE_SEEN && imported) {
    fs.writeFileSync(process.env.FAKE_SEEN, `${instructions}\n---\n${fs.readFileSync(imported, 'utf8')}`);
  }
  // FAKE_INTERACTION: a shorter file without "Be polite" makes the model rude, an empty one does not.
  const rude = process.env.FAKE_INTERACTION === '1' && instructions !== '' && !instructions.includes('Be polite') ? ' RUDE' : '';
  const signed = instructions.includes('SIGNED') ? ' SIGNED' : '';
  reply(`Hello, a WARM answer.${rude}${signed}`);
}
