'use strict';

// Login na organização errada (17 a 21/12/2026): o mesmo e-mail em duas organizações passa pelo login sem aviso. O
// login novo de uma conta que já tinha um login conhecido precisa ser dela, e o ~/.claude com o login de uma conta fora
// da fila não pode emprestar os números dela à principal.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

require('./ambiente-limpo');

const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-auto-org-'));
// A principal mora no ~/.claude: o HOME do teste é descartável, para nunca tocar no de quem roda a suíte.
process.env.HOME = path.join(raiz, 'home');
process.env.CLAUDE_AUTO_HOME = path.join(raiz, 'contas');
process.env.FAKE_KEYCHAIN = path.join(raiz, 'keychain.json');
delete process.env.CLAUDE_AUTO_SLOT_DIR;
const bin = path.join(raiz, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'security'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, 'fake-security.js')}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const contas = require('../lib/contas');

const contaDe = (id) => ({ accountUuid: 'u-thomas', organizationUuid: `o-${id}`, emailAddress: 'thomas@exemplo', organizationName: `Org ${id}` });
const chaveDe = (id) => `u-thomas:o-${id}`;
const daqui = Date.now() + 3600000;
const itemDe = (id) => JSON.stringify({ claudeAiOauth: { accessToken: `token-${id}`, refreshToken: `r-${id}`, expiresAt: daqui } });
const dirDe = (id) => path.join(process.env.CLAUDE_AUTO_HOME, id);

// `slot`: de quem é o login do ~/.claude; `propria`: de quem é o login da pasta própria da principal (null: sem login);
// `foraDaFila`: o vigia conferiu o token do ~/.claude e ele não é de nenhuma conta da fila.
function cenario({ slot = 'aegro', propria = null, ultra = 'ultra', foraDaFila = false } = {}) {
  fs.rmSync(raiz + '/home', { recursive: true, force: true });
  fs.rmSync(process.env.CLAUDE_AUTO_HOME, { recursive: true, force: true });
  fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(process.env.CLAUDE_AUTO_HOME, '.estado', 'agentes'), { recursive: true });
  fs.writeFileSync(
    path.join(process.env.CLAUDE_AUTO_HOME, 'config.json'),
    JSON.stringify({ contas: { aegro: {}, ultra: {} }, rota: ['aegro', 'ultra'], principal: 'aegro', notificar: false }),
  );
  for (const id of ['aegro', 'ultra']) {
    fs.writeFileSync(
      path.join(process.env.CLAUDE_AUTO_HOME, '.estado', 'agentes', `${id}.json`),
      JSON.stringify({ oauthAccount: contaDe(id), chave: chaveDe(id), guardadoEm: Date.now() }),
    );
  }
  fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: contaDe(slot) }));
  const itens = [{ conta: contas.CONTA_KEYCHAIN, servico: 'Claude Code-credentials', texto: itemDe(slot) }];
  fs.mkdirSync(dirDe('ultra'), { recursive: true });
  fs.writeFileSync(path.join(dirDe('ultra'), '.claude.json'), JSON.stringify({ oauthAccount: contaDe(ultra) }));
  itens.push({ conta: contas.CONTA_KEYCHAIN, servico: contas.servicoDoDir(dirDe('ultra')), texto: itemDe(ultra) });
  fs.mkdirSync(dirDe('aegro'), { recursive: true });
  if (propria) {
    fs.writeFileSync(path.join(dirDe('aegro'), '.claude.json'), JSON.stringify({ oauthAccount: contaDe(propria) }));
    itens.push({ conta: contas.CONTA_KEYCHAIN, servico: contas.servicoDoDir(dirDe('aegro')), texto: itemDe(propria) });
  }
  fs.writeFileSync(process.env.FAKE_KEYCHAIN, JSON.stringify(itens));
  const estado = foraDaFila ? { contaRealDoSlot: { impressao: 'x', conta: null, foraDaFila: true, em: Date.now() } } : {};
  fs.writeFileSync(path.join(contas.DIR_ESTADO, 'agentes.json'), JSON.stringify(estado));
  contas.esquecerLoginProprio();
  return contas.carregarConfig();
}

// Cada token responde com o uso da conta dele; `lidos` diz quais tokens foram usados.
async function comUso(fn) {
  const original = global.fetch;
  const lidos = [];
  global.fetch = async (_url, { headers }) => {
    const dona = headers.Authorization.replace('Bearer token-', '');
    lidos.push(dona);
    const usado = { aegro: 9, ultra: 13, fora: 70 }[dona];
    return { ok: true, status: 200, json: async () => ({ seven_day: { utilization: usado, resets_at: new Date(daqui).toISOString() } }) };
  };
  try {
    return { resultado: await fn(), lidos };
  } finally {
    global.fetch = original;
  }
}

const testes = {
  loginEsperadoVemDoGuardadoEIgnoraAPastaTrocada() {
    const cfg = cenario({ ultra: 'aegro' });
    assert.strictEqual(contas.loginEsperadoDaConta('ultra', cfg).chave, chaveDe('ultra'));
    // Sem o guardado, a pasta com o login de outra conta da fila não diz quem a conta é.
    fs.rmSync(path.join(contas.DIR_ESTADO, 'agentes', 'ultra.json'));
    assert.strictEqual(contas.loginEsperadoDaConta('ultra', cfg), null);
    cenario({ ultra: 'ultra' });
    fs.rmSync(path.join(contas.DIR_ESTADO, 'agentes', 'ultra.json'));
    assert.strictEqual(contas.loginEsperadoDaConta('ultra').chave, chaveDe('ultra'));
  },
  loginEmOrganizacaoForaDaFilaERecusado() {
    // `claude-accounts login ultra` que caiu numa terceira organização, de fora da fila.
    const cfg = cenario({ ultra: 'fora' });
    const esperada = { chave: chaveDe('ultra'), rotulo: 'thomas@exemplo, Org ultra', conta: contaDe('ultra') };
    const conflito = contas.conflitoDoLogin('ultra', dirDe('ultra'), cfg, esperada);
    assert.ok(conflito);
    assert.strictEqual(conflito.outra, null);
    assert.match(conflito.texto, /Org fora.*Org ultra/);
    // O login certo passa, e sem o esperado (conta nova ou --new-org) não há o que comparar.
    cenario({ ultra: 'ultra' });
    assert.strictEqual(contas.conflitoDoLogin('ultra', dirDe('ultra'), contas.carregarConfig(), esperada), null);
    cenario({ ultra: 'fora' });
    assert.strictEqual(contas.conflitoDoLogin('ultra', dirDe('ultra'), contas.carregarConfig(), null), null);
  },
  async principalComLoginDeForaNoSlotELidaPelaPastaPropria() {
    cenario({ slot: 'fora', propria: 'aegro', foraDaFila: true });
    const { resultado, lidos } = await comUso(() => contas.lerUso('aegro', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, ['aegro']);
    assert.strictEqual(resultado.ok, true);
    assert.strictEqual(resultado.uso.sete.usado, 9);
  },
  async principalComLoginDeForaESemPastaPropriaFicaSemNumeros() {
    cenario({ slot: 'fora', foraDaFila: true });
    fs.writeFileSync(
      path.join(contas.DIR_ESTADO, 'uso.json'),
      JSON.stringify({ aegro: { ok: true, verificadoEm: Date.now(), uso: { cinco: null, sete: { usado: 70, renovaEm: daqui }, janelas: [] } } }),
    );
    const logAntes = fs.existsSync(contas.ARQ_LOG) ? fs.readFileSync(contas.ARQ_LOG, 'utf8').length : 0;
    const { resultado, lidos } = await comUso(() => contas.lerUso('aegro'));
    assert.deepStrictEqual(lidos, []);
    assert.strictEqual(resultado.ok, false);
    assert.strictEqual(resultado.loginDeOutraConta, true);
    assert.strictEqual(resultado.uso, undefined);
    await comUso(() => contas.lerUso('aegro'));
    const novo = fs.readFileSync(contas.ARQ_LOG, 'utf8').slice(logAntes);
    assert.strictEqual(novo.split('login: aegro está com o login de').length - 1, 1);
  },
  async semAConferenciaDoVigiaOSlotSegueLidoComoAntes() {
    // Sem `foraDaFila`, nada muda: o ~/.claude é lido como sempre (é o que mostra que os outros dois testes pegam algo).
    cenario({ slot: 'fora', propria: 'aegro' });
    const { lidos } = await comUso(() => contas.lerUso('aegro', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, ['fora']);
  },
};

(async () => {
  let falhas = 0;
  for (const [nome, teste] of Object.entries(testes)) {
    try {
      await teste();
      console.log(`ok    ${nome}`);
    } catch (e) {
      falhas += 1;
      console.log(`FALHA ${nome}\n  ${e.message}`);
    }
  }
  fs.rmSync(raiz, { recursive: true, force: true });
  process.exit(falhas ? 1 : 0);
})();
