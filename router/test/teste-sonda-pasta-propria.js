'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

require('./ambiente-limpo');

const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-auto-sonda-'));
process.env.HOME = path.join(raiz, 'home');
process.env.CLAUDE_AUTO_HOME = path.join(raiz, 'home', '.claude-accounts');
process.env.FAKE_KEYCHAIN = path.join(raiz, 'keychain.json');
const bin = path.join(raiz, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(path.join(bin, 'security'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(__dirname, 'fake-security.js')}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const contas = require('../lib/contas');

const daqui = Date.now() + 3600000;
const vencido = Date.now() - 60000;
const contaDe = (id) => ({ accountUuid: `u-${id}`, organizationUuid: `o-${id}`, emailAddress: `${id}@exemplo` });
const pastaPropria = (id) => path.join(process.env.CLAUDE_AUTO_HOME, id);
const USADO = { principal: 37, propria: 47, outra: 80 };

function cenario({ principal, propria, donaDaPropria = 'squad', usaPastaPropriaParaOutra = false }) {
  fs.rmSync(process.env.HOME, { recursive: true, force: true });
  fs.mkdirSync(path.join(process.env.CLAUDE_AUTO_HOME, '.estado'), { recursive: true });
  fs.mkdirSync(path.join(process.env.HOME, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(process.env.CLAUDE_AUTO_HOME, 'config.json'),
    JSON.stringify({ contas: { squad: {}, outra: {} }, rota: ['squad', 'outra'], reserva: [], principal: 'squad', notificar: false }),
  );
  fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: contaDe('squad') }));
  const itens = [];
  const guardar = (servico, token, expiresAt) =>
    itens.push({ conta: contas.CONTA_KEYCHAIN, servico, texto: JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt } }) });
  if (principal) guardar('Claude Code-credentials', 'token-principal', principal);
  for (const id of ['squad', 'outra']) {
    fs.mkdirSync(pastaPropria(id), { recursive: true });
    const dona = id === 'squad' ? donaDaPropria : 'outra';
    fs.writeFileSync(path.join(pastaPropria(id), '.claude.json'), JSON.stringify({ oauthAccount: contaDe(dona) }));
  }
  if (propria) guardar(contas.servicoDoDir(pastaPropria('squad')), usaPastaPropriaParaOutra ? 'token-outra' : 'token-propria', propria);
  guardar(contas.servicoDoDir(pastaPropria('outra')), 'token-outra', daqui);
  fs.writeFileSync(process.env.FAKE_KEYCHAIN, JSON.stringify(itens));
}

function leituraAnterior(id, usado, em) {
  const cache = { [id]: { ok: true, verificadoEm: em, uso: { cinco: null, sete: { usado, renovaEm: daqui }, janelas: [] } } };
  fs.writeFileSync(path.join(contas.DIR_ESTADO, 'uso.json'), JSON.stringify(cache));
}

async function comUso(fn, { recusar = [], limitar = [] } = {}) {
  const original = global.fetch;
  const lidos = [];
  global.fetch = async (_url, { headers }) => {
    const dono = headers.Authorization.replace('Bearer token-', '');
    lidos.push(dono);
    if (recusar.includes(dono)) return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) };
    if (limitar.includes(dono)) return { ok: false, status: 429, headers: { get: () => '300' }, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ seven_day: { utilization: USADO[dono], resets_at: new Date(daqui).toISOString() } }) };
  };
  try {
    return { resultado: await fn(), lidos };
  } finally {
    global.fetch = original;
  }
}

const testes = {
  async principalComTokenVencidoLeNaPastaDaConta() {
    cenario({ principal: vencido, propria: daqui });
    leituraAnterior('squad', 37, Date.now() - 4 * 3600000);
    const { resultado, lidos } = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, ['propria']);
    assert.strictEqual(resultado.ok, true);
    assert.strictEqual(resultado.uso.sete.usado, 47);
    assert.strictEqual(resultado.pasta, pastaPropria('squad'));
    assert.strictEqual(resultado.usoDe, undefined);
  },
  async principalComRenovacaoRecusadaLeNaPastaDaConta() {
    cenario({ principal: daqui, propria: daqui });
    const { resultado, lidos } = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }), { recusar: ['principal'] });
    assert.deepStrictEqual(lidos, ['principal', 'propria']);
    assert.strictEqual(resultado.ok, true);
    assert.strictEqual(resultado.uso.sete.usado, 47);
  },
  async principalValidoNaoOlhaAPastaDaConta() {
    cenario({ principal: daqui, propria: daqui });
    const { resultado, lidos } = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, ['principal']);
    assert.strictEqual(resultado.uso.sete.usado, 37);
    assert.strictEqual(resultado.pasta, undefined);
  },
  async pastaDaContaComLoginDeOutraNaoEUsada() {
    cenario({ principal: vencido, propria: daqui, donaDaPropria: 'outra', usaPastaPropriaParaOutra: true });
    const antes = Date.now() - 4 * 3600000;
    leituraAnterior('squad', 37, antes);
    const { resultado, lidos } = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, []);
    assert.strictEqual(resultado.ok, false);
    assert.strictEqual(resultado.uso.sete.usado, 37);
    assert.strictEqual(resultado.usoDe, antes);
  },
  async pastaDaContaTambemVencidaGuardaOsNumerosComADataDeLeitura() {
    cenario({ principal: vencido, propria: vencido });
    const antes = Date.now() - 4 * 3600000;
    leituraAnterior('squad', 37, antes);
    const { resultado, lidos } = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, []);
    assert.strictEqual(resultado.ok, false);
    assert.strictEqual(resultado.usoDe, antes);
  },
  async pastaDaContaComLoginDeOutraDaFilaNaoEUsadaMesmoComOClaudeJsonTrocado() {
    cenario({ principal: vencido, propria: daqui, donaDaPropria: 'outra', usaPastaPropriaParaOutra: true });
    fs.writeFileSync(path.join(process.env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: contaDe('outra') }));
    const { resultado, lidos } = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, []);
    assert.strictEqual(resultado.ok, false);
  },
  async limiteNaPastaDaContaGuardaAEspera() {
    cenario({ principal: vencido, propria: daqui });
    const primeira = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }), { limitar: ['propria'] });
    assert.deepStrictEqual(primeira.lidos, ['propria']);
    assert.strictEqual(primeira.resultado.limitada, true);
    assert.ok(primeira.resultado.esperarAte > Date.now());
    const segunda = await comUso(() => contas.lerUso('squad', { maxIdadeMs: 0 }), { limitar: ['propria'] });
    assert.deepStrictEqual(segunda.lidos, []);
  },
  async contaForaDoPrincipalNaoTemOutraPasta() {
    cenario({ principal: daqui, propria: daqui });
    const itens = JSON.parse(fs.readFileSync(process.env.FAKE_KEYCHAIN, 'utf8'));
    const servico = contas.servicoDoDir(pastaPropria('outra'));
    fs.writeFileSync(
      process.env.FAKE_KEYCHAIN,
      JSON.stringify(itens.map((i) => (i.servico === servico ? { ...i, texto: JSON.stringify({ claudeAiOauth: { accessToken: 'token-outra', expiresAt: vencido } }) } : i))),
    );
    const { resultado, lidos } = await comUso(() => contas.lerUso('outra', { maxIdadeMs: 0 }));
    assert.deepStrictEqual(lidos, []);
    assert.strictEqual(resultado.ok, false);
    assert.strictEqual(resultado.pasta, undefined);
  },
};

(async () => {
  let falhas = 0;
  for (const [nome, teste] of Object.entries(testes)) {
    try {
      await teste();
      console.log(`ok   ${nome}`);
    } catch (e) {
      falhas += 1;
      console.log(`FAIL ${nome}\n${e.stack}`);
    }
  }
  fs.rmSync(raiz, { recursive: true, force: true });
  if (falhas) process.exit(1);
  console.log('todos os testes passaram');
})();
