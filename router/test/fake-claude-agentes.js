#!/usr/bin/env node
'use strict';

const fs = require('fs');

const [comando, alvo] = process.argv.slice(2);
const registrar = (evento) => fs.appendFileSync(process.env.FAKE_AGENTES_LOG, JSON.stringify(evento) + '\n');

if (comando === '-p') {
  const crypto = require('crypto');
  const servico = `Claude Code-credentials-${crypto.createHash('sha256').update(process.env.CLAUDE_CONFIG_DIR).digest('hex').slice(0, 8)}`;
  const modo = process.env.FAKE_RENOVACAO || 'recusa';
  registrar({ evento: 'renovar', modo });
  if (modo === 'nada') {
    process.stdout.write('Could not load usage\n');
    process.exit(0);
  }
  if (modo === 'falha') {
    process.stderr.write('network down\n');
    process.exit(1);
  }
  const itens = JSON.parse(fs.readFileSync(process.env.FAKE_KEYCHAIN, 'utf8'));
  const item = itens.find((i) => i.servico === servico);
  const login = JSON.parse(item.texto);
  if (modo === 'renova') {
    login.claudeAiOauth = { ...login.claudeAiOauth, refreshToken: `${login.claudeAiOauth.refreshToken}-novo`, expiresAt: Date.now() + 8 * 3600000 };
  } else {
    delete login.claudeAiOauth;
    process.stdout.write('Login reached its time limit · Please run /login\n');
  }
  item.texto = JSON.stringify(login);
  fs.writeFileSync(process.env.FAKE_KEYCHAIN, JSON.stringify(itens));
  process.exit(modo === 'recusa-com-erro' ? 1 : 0);
}
if (comando === 'agents') {
  process.stdout.write(fs.readFileSync(process.env.FAKE_AGENTES, 'utf8'));
  process.exit(0);
}
if (comando === 'respawn') {
  registrar({ evento: 'respawn', agente: alvo });
  process.exit(0);
}
if (comando === 'attach') {
  let recebido = '';
  process.stdout.write('attached\n');
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (pedaco) => {
    if (pedaco.includes('\x1a')) process.exit(0);
    recebido += pedaco;
    if (!pedaco.includes('\r')) return;
    const texto = recebido.replace(/\r/g, '');
    registrar({ evento: 'continuar', agente: alvo, texto });
    const entrada = { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: texto } };
    fs.appendFileSync(process.env.FAKE_TRANSCRIPT, JSON.stringify(entrada) + '\n');
    recebido = '';
  });
  process.on('SIGTERM', () => process.exit(0));
  setTimeout(() => process.exit(0), 15000);
  return;
}
process.exit(1);
