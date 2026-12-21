#!/usr/bin/env node
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

require('./ambiente-limpo');

// O Proxy e as contas carregados neste processo leem e gravam aqui, nunca no ~/.claude-accounts de quem roda.
const HOME_EM_PROCESSO = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-auto-proxy-'));
process.env.CLAUDE_AUTO_HOME = HOME_EM_PROCESSO;

const RAIZ = path.resolve(__dirname, '..');
const FAKE = path.join(__dirname, 'fake-claude.js');

function ambiente({ contas = ['principal', 'segunda'], limitadas = '', uso = null, esgotadas = null, config = {}, extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-auto-teste-'));
  const home = path.join(dir, 'contas');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(path.join(home, '.estado'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    contas: Object.fromEntries(contas.map((c) => [c, { nome: c[0].toUpperCase() + c.slice(1) }])),
    rota: contas,
    reserva: [],
    notificar: false,
    ...config,
  }));
  if (uso) fs.writeFileSync(path.join(home, '.estado', 'uso.json'), JSON.stringify(uso));
  if (esgotadas) fs.writeFileSync(path.join(home, '.estado', 'esgotadas.json'), JSON.stringify(esgotadas));
  fs.writeFileSync(path.join(bin, 'security'), '#!/bin/sh\necho \'{"claudeAiOauth":{"accessToken":"x","expiresAt":1,"subscriptionType":"max"}}\'\n', { mode: 0o755 });
  const log = path.join(dir, 'fake.log');
  fs.writeFileSync(log, '');
  const casa = path.join(dir, 'casa');
  fs.mkdirSync(path.join(casa, '.claude'), { recursive: true });
  return {
    dir,
    casa,
    home,
    log,
    env: {
      ...process.env,
      HOME: casa,
      PATH: `${bin}:${process.env.PATH}`,
      CLAUDE_AUTO_HOME: home,
      CLAUDE_AUTO_CLAUDE_BIN: FAKE,
      CLAUDE_AUTO_T3_DB: path.join(dir, 'sem-t3.sqlite'),
      FAKE_LOG: log,
      FAKE_LIMITADAS: limitadas,
      ...extra,
    },
  };
}

function iniciar(amb, args, cwd) {
  const filho = spawn(path.join(RAIZ, 'bin', 'claude-auto'), ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', ...args], {
    env: amb.env,
    cwd: cwd || amb.dir,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const recebidas = [];
  const esperas = [];
  let resto = '';
  filho.stdout.setEncoding('utf8');
  filho.stdout.on('data', (pedaco) => {
    resto += pedaco;
    let i;
    while ((i = resto.indexOf('\n')) >= 0) {
      const msg = JSON.parse(resto.slice(0, i));
      resto = resto.slice(i + 1);
      recebidas.push(msg);
      for (const e of [...esperas]) {
        if (e.condicao(msg)) {
          esperas.splice(esperas.indexOf(e), 1);
          e.resolve(msg);
        }
      }
    }
  });
  const saida = new Promise((resolve) => filho.on('exit', (codigo) => resolve(codigo)));
  return {
    filho,
    recebidas,
    saida,
    enviar: (msg) => filho.stdin.write(JSON.stringify(msg) + '\n'),
    esperar: (condicao, ms = 15000) =>
      new Promise((resolve, reject) => {
        const ja = recebidas.find(condicao);
        if (ja) return resolve(ja);
        const t = setTimeout(() => reject(new Error('tempo esgotado esperando mensagem')), ms);
        esperas.push({ condicao, resolve: (m) => (clearTimeout(t), resolve(m)) });
      }),
  };
}

const usuario = (texto) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: texto }] }, parent_tool_use_id: null, session_id: '' });
const pedido = (id, request) => ({ type: 'control_request', request_id: id, request });
const lerLog = (amb) => fs.readFileSync(amb.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const lerTrocas = (amb) => {
  const arq = path.join(amb.home, '.estado', 'trocas.jsonl');
  return fs.existsSync(arq) ? fs.readFileSync(arq, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const esperarMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function trocaForcadaNoMeioDoTurno() {
  const amb = ambiente({ limitadas: 'principal', extra: { FAKE_PEDIR_PERMISSAO: '1' } });
  const sessao = crypto.randomUUID();
  const s = iniciar(amb, ['--permission-prompt-tool', 'stdio', `--session-id=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize', appendSystemPrompt: 'x' }));
  await s.esperar((m) => m.type === 'control_response' && m.response.request_id === 'init-1');
  s.enviar(pedido('modo-1', { subtype: 'set_permission_mode', mode: 'acceptEdits' }));
  s.enviar(usuario('LANCE_TAREFAS'));
  const resultado = await s.esperar((m) => m.type === 'result');
  const permissaoAntiga = s.recebidas.find((m) => m.type === 'control_request' && m.request.subtype === 'can_use_tool');
  s.enviar({ type: 'control_response', response: { subtype: 'success', request_id: permissaoAntiga.request_id, response: { behavior: 'allow' } } });
  await esperarMs(300);
  s.filho.stdin.end();
  const codigo = await s.saida;

  assert.strictEqual(resultado.is_error, false, 'o host não deve ver o erro de limite');
  assert.strictEqual(resultado.result, 'ok de segunda');
  assert.ok(!s.recebidas.some((m) => m.type === 'rate_limit_event'), 'rate_limit_event rejeitado não pode vazar');
  assert.ok(!s.recebidas.some((m) => m.type === 'assistant' && m.error), 'erro de conta não pode vazar');
  assert.ok(!s.recebidas.some((m) => m.type === 'control_response' && String(m.response.request_id).startsWith('claude-auto-')), 'resposta interna vazou');
  assert.strictEqual(s.recebidas.filter((m) => m.type === 'control_response' && m.response.request_id === 'init-1').length, 1);
  assert.ok(s.recebidas.some((m) => m.type === 'control_cancel_request' && m.request_id === permissaoAntiga.request_id), 'pedido de permissão pendente deve ser cancelado');
  assert.strictEqual(codigo, 0);

  const log = lerLog(amb);
  const inicios = log.filter((e) => e.evento === 'inicio');
  assert.deepStrictEqual(inicios.map((e) => e.conta), ['principal', 'segunda']);
  assert.ok(inicios[0].args.includes(`--session-id=${sessao}`));
  assert.ok(inicios[1].args.includes(`--resume=${sessao}`), 'segunda conta deve retomar a mesma sessão');
  assert.ok(!inicios[1].args.some((a) => a.startsWith('--session-id')));
  const stdinSegunda = log.filter((e) => e.evento === 'stdin' && e.pid === inicios[1].pid).map((e) => e.msg);
  assert.strictEqual(stdinSegunda[0].request.subtype, 'initialize');
  assert.ok(stdinSegunda[0].request_id.startsWith('claude-auto-'));
  assert.strictEqual(stdinSegunda[0].request.appendSystemPrompt, 'x');
  assert.strictEqual(stdinSegunda[1].request.subtype, 'set_permission_mode');
  assert.strictEqual(stdinSegunda[1].request.mode, 'acceptEdits');
  const continuacao = stdinSegunda.find((m) => m.type === 'user');
  const texto = continuacao.message.content[0].text;
  assert.ok(/Continue exatamente de onde parou/.test(texto));
  assert.ok(texto.includes('resumeFromRunId: "wf_abc123def"'), texto);
  assert.ok(texto.includes('Subagente "pesquisar contratos" (general-purpose)'), texto);
  assert.ok(!stdinSegunda.some((m) => m.type === 'control_response'), 'resposta atrasada para o processo antigo não pode chegar ao novo');

  const trocas = lerTrocas(amb);
  assert.strictEqual(trocas.length, 1);
  assert.deepStrictEqual([trocas[0].de, trocas[0].para, trocas[0].motivo, trocas[0].sessao, trocas[0].interrompidas], ['principal', 'segunda', 'five_hour', sessao, 2]);
  const esgotadas = JSON.parse(fs.readFileSync(path.join(amb.home, '.estado', 'esgotadas.json'), 'utf8'));
  assert.ok(esgotadas.principal && esgotadas.principal.ate > Date.now() + 3500 * 1000);
}

function leitura(usado) {
  const agora = Date.now();
  return { ok: true, ms: 1, verificadoEm: agora, uso: { cinco: { usado, renovaEm: agora + 3600e3 }, sete: { usado: 10, renovaEm: agora + 86400e3 }, janelas: [] } };
}

const esgotadaPorUmaHora = () => ({ ate: Date.now() + 3600e3, motivo: 'five_hour', em: Date.now() });

async function trocaPreventivaNoFimDoTurno() {
  const amb = ambiente({ uso: { principal: leitura(30), segunda: leitura(80) } });
  const sessao = crypto.randomUUID();
  const s = iniciar(amb, [`--session-id=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  fs.writeFileSync(path.join(amb.home, '.estado', 'uso.json'), JSON.stringify({ principal: leitura(97), segunda: leitura(80) }));
  s.enviar(usuario('oi'));
  const primeiro = await s.esperar((m) => m.type === 'result');
  assert.strictEqual(primeiro.result, 'ok de principal');
  for (let i = 0; i < 40 && lerTrocas(amb).length === 0; i++) await esperarMs(100);
  s.enviar(usuario('de novo'));
  const segundo = await s.esperar((m) => m.type === 'result' && m !== primeiro);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(segundo.result, 'ok de segunda');
  const trocas = lerTrocas(amb);
  assert.strictEqual(trocas.length, 1);
  assert.strictEqual(trocas[0].motivo, 'preventiva');
  const log = lerLog(amb);
  const inicios = log.filter((e) => e.evento === 'inicio');
  assert.ok(inicios[1].args.includes(`--resume=${sessao}`));
  const usuariosSegunda = log.filter((e) => e.evento === 'stdin' && e.pid === inicios[1].pid && e.msg.type === 'user');
  assert.strictEqual(usuariosSegunda.length, 1, 'troca preventiva não manda mensagem de continuação');
  assert.ok(JSON.stringify(usuariosSegunda[0].msg).includes('de novo'));
}

async function voltaParaAPreferidaEntreTurnos() {
  const amb = ambiente({
    uso: { principal: leitura(30), segunda: leitura(10) },
    esgotadas: { principal: esgotadaPorUmaHora() },
    config: { preferida: 'principal' },
  });
  const sessao = crypto.randomUUID();
  const s = iniciar(amb, [`--session-id=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  fs.writeFileSync(path.join(amb.home, '.estado', 'esgotadas.json'), '{}');
  s.enviar(usuario('oi'));
  const primeiro = await s.esperar((m) => m.type === 'result');
  assert.strictEqual(primeiro.result, 'ok de segunda');
  for (let i = 0; i < 40 && lerTrocas(amb).length === 0; i++) await esperarMs(100);
  s.enviar(usuario('de novo'));
  const segundo = await s.esperar((m) => m.type === 'result' && m !== primeiro);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(segundo.result, 'ok de principal');
  const trocas = lerTrocas(amb);
  assert.strictEqual(trocas.length, 1);
  assert.deepStrictEqual([trocas[0].de, trocas[0].para, trocas[0].motivo], ['segunda', 'principal', 'preferida']);
  const inicios = lerLog(amb).filter((e) => e.evento === 'inicio');
  assert.deepStrictEqual(inicios.map((e) => e.conta), ['segunda', 'principal']);
  assert.ok(inicios[1].args.includes(`--resume=${sessao}`));
  const usuariosPrincipal = lerLog(amb).filter((e) => e.evento === 'stdin' && e.pid === inicios[1].pid && e.msg.type === 'user');
  assert.strictEqual(usuariosPrincipal.length, 1, 'a volta não manda mensagem de continuação');
  assert.ok(JSON.stringify(usuariosPrincipal[0].msg).includes('de novo'));
}

async function naoVoltaAbaixoDoLimiteDeVoltaNemAntesDeUmMinuto() {
  const amb = ambiente({
    uso: { principal: leitura(85), segunda: leitura(10) },
    esgotadas: { principal: esgotadaPorUmaHora() },
    config: { preferida: 'principal' },
  });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  fs.writeFileSync(path.join(amb.home, '.estado', 'esgotadas.json'), '{}');
  s.enviar(usuario('oi'));
  const primeiro = await s.esperar((m) => m.type === 'result');
  await esperarMs(1000);
  assert.strictEqual(lerTrocas(amb).length, 0, 'folga de 15% não basta para voltar');
  fs.writeFileSync(path.join(amb.home, '.estado', 'uso.json'), JSON.stringify({ principal: leitura(30), segunda: leitura(10) }));
  s.enviar(usuario('de novo'));
  const segundo = await s.esperar((m) => m.type === 'result' && m !== primeiro);
  await esperarMs(1000);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(segundo.result, 'ok de segunda');
  assert.strictEqual(lerTrocas(amb).length, 0, 'a volta só é checada uma vez por minuto');
}

async function naoVoltaComTarefaEmSegundoPlano() {
  const amb = ambiente({
    uso: { principal: leitura(30), segunda: leitura(10) },
    esgotadas: { principal: esgotadaPorUmaHora() },
    config: { preferida: 'principal' },
  });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  fs.writeFileSync(path.join(amb.home, '.estado', 'esgotadas.json'), '{}');
  s.enviar(usuario('LANCE_TAREFAS'));
  const resultado = await s.esperar((m) => m.type === 'result');
  await esperarMs(1000);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(resultado.result, 'ok de segunda');
  assert.strictEqual(lerTrocas(amb).length, 0, 'não volta com subagente ou workflow rodando');
}

async function sessaoAbertaVaiParaAContaEscolhidaNoFimDoTurno() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(30) } });
  const sessao = crypto.randomUUID();
  const s = iniciar(amb, [`--session-id=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.enviar(usuario('oi'));
  const primeiro = await s.esperar((m) => m.type === 'result');
  assert.strictEqual(primeiro.result, 'ok de principal');
  // "Usar esta agora" na segunda, com a sessão aberta e parada: ela vai junto, no fim do turno seguinte.
  const cfg = JSON.parse(fs.readFileSync(path.join(amb.home, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(amb.home, 'config.json'), JSON.stringify({ ...cfg, fixada: 'segunda' }));
  s.enviar(usuario('de novo'));
  const segundo = await s.esperar((m) => m.type === 'result' && m !== primeiro);
  for (let i = 0; i < 40 && lerTrocas(amb).length === 0; i++) await esperarMs(100);
  s.enviar(usuario('mais uma'));
  const terceiro = await s.esperar((m) => m.type === 'result' && m !== primeiro && m !== segundo);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(segundo.result, 'ok de principal');
  assert.strictEqual(terceiro.result, 'ok de segunda');
  const trocas = lerTrocas(amb);
  assert.strictEqual(trocas.length, 1);
  assert.deepStrictEqual([trocas[0].de, trocas[0].para, trocas[0].motivo], ['principal', 'segunda', 'escolhida']);
  const inicios = lerLog(amb).filter((e) => e.evento === 'inicio');
  assert.ok(inicios[1].args.includes(`--resume=${sessao}`));
}

async function contaEscolhidaQuaseSemFolgaNaoLevaASessao() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(98) } });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  const cfg = JSON.parse(fs.readFileSync(path.join(amb.home, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(amb.home, 'config.json'), JSON.stringify({ ...cfg, fixada: 'segunda' }));
  s.enviar(usuario('oi'));
  const primeiro = await s.esperar((m) => m.type === 'result');
  await esperarMs(1000);
  s.enviar(usuario('de novo'));
  const segundo = await s.esperar((m) => m.type === 'result' && m !== primeiro);
  await esperarMs(1000);
  s.filho.stdin.end();
  await s.saida;
  // Com 2% de folga a preventiva a tiraria de novo no turno seguinte: a sessão fica onde está, sem ir e voltar.
  assert.strictEqual(segundo.result, 'ok de principal');
  assert.strictEqual(lerTrocas(amb).length, 0);
}

async function pedidoDoHostDuranteATrocaChegaUmaVez() {
  const amb = ambiente({ limitadas: 'principal', extra: { FAKE_SIGTERM_MS: '800' } });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response' && m.response.request_id === 'init-1');
  s.enviar(usuario('oi'));
  await esperarMs(200);
  s.enviar(pedido('modelo-1', { subtype: 'set_model', model: 'x' }));
  await s.esperar((m) => m.type === 'result');
  await s.esperar((m) => m.type === 'control_response' && m.response.request_id === 'modelo-1');
  await esperarMs(300);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(lerTrocas(amb).length, 1);
  const inicios = lerLog(amb).filter((e) => e.evento === 'inicio');
  const pedidosSegunda = lerLog(amb).filter((e) => e.evento === 'stdin' && e.pid === inicios[1].pid && e.msg.request_id === 'modelo-1');
  assert.strictEqual(pedidosSegunda.length, 1, 'pedido feito durante a troca chegou mais de uma vez ao processo novo');
  assert.strictEqual(s.recebidas.filter((m) => m.type === 'control_response' && m.response.request_id === 'modelo-1').length, 1);
}

async function respostaAtrasadaDoProcessoAntigoChegaAoHost() {
  const amb = ambiente({ limitadas: 'principal' });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response' && m.response.request_id === 'init-1');
  s.enviar(pedido('lento-1', { subtype: 'atrasar' }));
  s.enviar(usuario('oi'));
  await s.esperar((m) => m.type === 'result');
  await s.esperar((m) => m.type === 'control_response' && m.response.request_id === 'lento-1', 3000);
  await esperarMs(200);
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(lerTrocas(amb).length, 1);
  assert.strictEqual(s.recebidas.filter((m) => m.type === 'control_response' && m.response.request_id === 'lento-1').length, 1);
}

async function soErroDaContaDisparaTroca() {
  const { Proxy } = require('../lib/proxy');
  const proxy = new Proxy([]);
  const resultado = (texto) => proxy.gatilhoDeTroca({ type: 'result', is_error: true, result: texto });
  assert.strictEqual(resultado('MCP server github: authentication failed, check the OAuth token'), null);
  assert.strictEqual(resultado('Billing dashboard request failed'), null);
  assert.strictEqual(resultado('Invalid API key · Please run /login').motivo, 'auth');
  assert.strictEqual(resultado('Claude AI usage limit reached|1760000000').motivo, 'rate_limit');
  assert.strictEqual(resultado('Credit balance is too low').motivo, 'rate_limit');
}

async function semOutraContaRepassaOErro() {
  const amb = ambiente({ contas: ['principal'], limitadas: 'principal' });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;
  assert.strictEqual(resultado.is_error, true);
  assert.ok(s.recebidas.some((m) => m.type === 'rate_limit_event'));
  assert.strictEqual(lerTrocas(amb).length, 0);
}

async function argsDaSessaoNovaDoT3({ runs = null } = {}) {
  const amb = ambiente();
  const projeto = path.join(amb.dir, 'projeto');
  fs.mkdirSync(projeto);
  const anterior = crypto.randomUUID();
  const nova = crypto.randomUUID();
  const banco = path.join(amb.dir, 't3.sqlite');
  const tabelaDeRuns = runs === null ? '' : `
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT, provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
    ${runs.map((r) => `INSERT INTO orchestration_v2_projection_runs VALUES ('${r.id}','th1',${r.ordinal},'claudeAgent','${r.providerThread}','${r.status}','2026-10-07T10:00:00Z',NULL,'${JSON.stringify(r.payload)}','claudeAgent');`).join('\n    ')}`;
  execFileSync('/usr/bin/sqlite3', [banco, `
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL, provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt1','th1',NULL,'claudeAgent',NULL,'idle',1,3,'2026-10-07T10:00:00Z','{"nativeThreadRef":{"nativeId":"${anterior}"}}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt2','th1',NULL,'claudeAgent',NULL,'running',4,4,'2026-10-07T11:00:00Z','{"nativeThreadRef":{"nativeId":"${nova}"}}');
    INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt3','th2',NULL,'claudeAgent',NULL,'idle',1,1,'2026-10-07T12:00:00Z','{"nativeThreadRef":{"nativeId":"${crypto.randomUUID()}"}}');${tabelaDeRuns}`]);
  const dirProjeto = path.join(amb.casa, '.claude', 'projects', fs.realpathSync(projeto).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dirProjeto, { recursive: true });
  fs.writeFileSync(path.join(dirProjeto, `${anterior}.jsonl`), '{}\n');
  amb.env.CLAUDE_AUTO_T3_DB = banco;
  const s = iniciar(amb, [`--session-id=${nova}`], fs.realpathSync(projeto));
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.filho.stdin.end();
  await s.saida;
  return { args: lerLog(amb).find((e) => e.evento === 'inicio').args, anterior, nova };
}

const RUNS_ANTERIORES = [1, 2, 3].map((ordinal) => ({ id: `r${ordinal}`, ordinal, providerThread: 'pt1', status: 'completed', payload: {} }));

async function threadDoT3RetomaASessaoAnterior() {
  for (const runs of [null, [...RUNS_ANTERIORES, { id: 'r4', ordinal: 4, providerThread: 'pt2', status: 'running', payload: {} }]]) {
    const { args, anterior, nova } = await argsDaSessaoNovaDoT3({ runs });
    assert.ok(args.includes(`--resume=${anterior}`), args.join(' '));
    assert.ok(args.includes('--fork-session'));
    assert.ok(args.includes(`--session-id=${nova}`));
  }
}

async function sessaoSemContextoDoT3NaoRetomaAAnterior() {
  for (const providerThread of ['pt2', 'pending']) {
    const { args, anterior, nova } = await argsDaSessaoNovaDoT3({
      runs: [...RUNS_ANTERIORES, { id: 'r4', ordinal: 4, providerThread, status: 'running', payload: { freshContext: true } }],
    });
    assert.ok(!args.some((a) => a.startsWith('--resume') || a === '--fork-session'), args.join(' '));
    assert.ok(args.includes(`--session-id=${nova}`), args.join(' '));
    assert.ok(!args.some((a) => a.includes(anterior)), args.join(' '));
  }
}

// Cenários sem processo: o Proxy direto, com a leitura e a escolha de contas trocadas por dublês.
function proxyEmProcesso(config) {
  const contas = require('../lib/contas');
  const { Proxy } = require('../lib/proxy');
  fs.writeFileSync(path.join(HOME_EM_PROCESSO, 'config.json'), JSON.stringify(config));
  const p = new Proxy([]);
  // Aberta no ~/.claude na conta "principal", que a troca dos agentes depois tirou de lá.
  p.conta = 'principal';
  p.contaDaAbertura = 'principal';
  p.noClaudePadrao = true;
  return { contas, p };
}

async function comDubles(obj, dubles, fn) {
  const originais = Object.fromEntries(Object.keys(dubles).map((k) => [k, obj[k]]));
  Object.assign(obj, dubles);
  try {
    await fn();
  } finally {
    Object.assign(obj, originais);
  }
}

async function limiteNaContaQueEntrouNoClaudeMarcaEssaConta() {
  const { contas, p } = proxyEmProcesso({ principal: 'segunda', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
  const marcadas = [];
  const excluidas = [];
  await comDubles(contas, {
    log() {},
    marcarEsgotada: (id) => marcadas.push(id),
    escolher: async ({ excluir = [] } = {}) => {
      excluidas.push(...excluir);
      return { escolhida: null, candidatos: [] };
    },
  }, () => p.avaliarTroca({ motivo: 'five_hour', ate: null, continuar: false }, p.geracao));
  // A segunda entrou no ~/.claude no meio do turno: o limite é dela, e é dela que a sessão sai.
  assert.deepStrictEqual(marcadas, ['segunda']);
  assert.deepStrictEqual(excluidas, ['segunda']);
}

async function contaQueSaiuDoClaudeVoltaParaAPastaPropria() {
  const { contas, p } = proxyEmProcesso({ principal: 'segunda', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
  const trocas = [];
  p.trocar = async (t) => trocas.push([t.para, t.motivo]);
  await comDubles(contas, { log() {}, temLoginProprio: () => true, lerUso: async () => ({ ok: true, uso: null }) }, () => p.checarPreventiva());
  assert.deepStrictEqual(trocas, [['principal', 'saiu-do-claude']]);
}

async function pastaPropriaComLoginDeOutraContaNaoRecebeASessaoDeVolta() {
  const { contas, p } = proxyEmProcesso({ principal: 'segunda', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
  const trocas = [];
  p.trocar = async (t) => trocas.push([t.para, t.motivo]);
  await comDubles(contas, {
    log() {},
    temLoginProprio: () => true,
    loginDeOutraContaDaFila: (id) => (id === 'principal' ? { chave: 'u1:org-max' } : null),
    lerUso: async () => ({ ok: true, uso: null }),
  }, async () => {
    // A pasta da principal tem o login de outra conta da fila: reabrir lá gastaria a outra. A sessão segue contando como da
    // segunda, que é a que ela gasta no ~/.claude.
    assert.strictEqual(await p.checarSlot(contas.carregarConfig()), false);
    assert.strictEqual(p.conta, 'segunda');
  });
  assert.deepStrictEqual(trocas, []);
}

async function donaEsgotadaOuSemFolgaNaoLevaASessaoDeVolta() {
  const usoCom = (usado) => ({ ok: true, uso: { cinco: { usado }, sete: { usado: 10 } } });
  for (const [caso, dubles] of [
    ['esgotada', { lerEsgotadas: () => ({ principal: { ate: Date.now() + 3600 * 1000 } }), lerUso: async () => usoCom(10) }],
    ['sem folga', { lerEsgotadas: () => ({}), lerUso: async () => usoCom(97) }],
  ]) {
    const { contas, p } = proxyEmProcesso({ principal: 'segunda', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
    const trocas = [];
    p.trocar = async (t) => trocas.push([t.para, t.motivo]);
    await comDubles(contas, { log() {}, temLoginProprio: () => true, ...dubles }, async () => {
      // A troca dos agentes tirou a principal do ~/.claude por limite: a sessão segue contando como da segunda.
      assert.strictEqual(await p.checarSlot(contas.carregarConfig()), false, caso);
      assert.strictEqual(p.conta, 'segunda', caso);
    });
    assert.deepStrictEqual(trocas, [], caso);
  }
}

async function escolhaAMaoVemAntesDaVoltaParaAPastaPropria() {
  const { contas, p } = proxyEmProcesso({
    principal: 'segunda',
    fixada: 'terceira',
    contas: { principal: {}, segunda: {}, terceira: {} },
    rota: ['principal', 'segunda', 'terceira'],
  });
  const trocas = [];
  p.trocar = async (t) => trocas.push([t.para, t.motivo]);
  await comDubles(contas, {
    log() {},
    temLoginProprio: () => true,
    escolher: async () => ({ escolhida: 'terceira', candidatos: [{ id: 'terceira', folga: 80 }] }),
  }, () => p.checarPreventiva());
  // "Usar esta agora" na terceira: a sessão vai direto para lá, sem antes reabrir na pasta da própria conta.
  assert.deepStrictEqual(trocas, [['terceira', 'escolhida']]);
}

async function loginRecusadoNaPastaPropriaVoltaParaOClaudeSemMarcarAConta() {
  const { contas, p } = proxyEmProcesso({ principal: 'principal', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
  p.noClaudePadrao = false;
  p.naPastaPropria = true;
  const marcadas = [];
  const trocas = [];
  p.trocar = async (t) => {
    trocas.push([t.para, t.motivo, t.forcada]);
    p.naPastaPropria = false;
    p.noClaudePadrao = true;
  };
  const dubles = {
    log() {},
    marcarEsgotada: (id) => marcadas.push(id),
    escolher: async () => ({ escolhida: 'segunda', candidatos: [] }),
    temLoginProprio: () => true,
  };
  await comDubles(contas, dubles, () => p.avaliarTroca({ motivo: 'auth', ate: null, continuar: true }, p.geracao));
  // O login da pasta própria foi recusado: a sessão volta para o ~/.claude, na mesma conta, que não é marcada.
  assert.deepStrictEqual(trocas, [['principal', 'login-da-pasta-propria', true]]);
  assert.deepStrictEqual(marcadas, []);
  // E os relançamentos desta sessão nessa conta não voltam para a pasta própria.
  await comDubles(contas, { envDaSessao: () => ({ CLAUDE_CONFIG_DIR: '/propria' }), envDaConta: () => ({}) }, async () => {
    assert.strictEqual(p.envDaAbertura().CLAUDE_CONFIG_DIR, undefined);
  });
  // Se o login do ~/.claude também for recusado, aí sim a conta é marcada.
  await comDubles(contas, dubles, () => p.avaliarTroca({ motivo: 'auth', ate: null, continuar: true }, p.geracao));
  assert.deepStrictEqual(marcadas, ['principal']);
  assert.deepStrictEqual(trocas[1], ['segunda', 'auth', true]);
}

async function semLoginProprioASessaoVoltaAContarComoDaSuaSemReabrir() {
  const { contas, p } = proxyEmProcesso({ principal: 'segunda', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
  const trocas = [];
  const consultadas = [];
  p.trocar = async (t) => trocas.push([t.para, t.motivo]);
  await comDubles(contas, {
    log() {},
    // Só a segunda tem login na pasta própria; a principal, em que a sessão abriu, não.
    temLoginProprio: (id) => (consultadas.push(id), id === 'segunda'),
  }, async () => {
    // A segunda entrou no ~/.claude: sem login próprio, a sessão passa a contar como dela.
    assert.strictEqual(await p.checarSlot({ principal: 'segunda' }), false);
    assert.strictEqual(p.conta, 'segunda');
    // A principal voltou: a sessão volta a contar como dela, sem reabrir na pasta da segunda.
    assert.strictEqual(await p.checarSlot({ principal: 'principal' }), false);
    assert.strictEqual(p.conta, 'principal');
  });
  assert.deepStrictEqual(trocas, []);
  assert.deepStrictEqual(consultadas, ['principal']);
}

async function loginFeitoDepoisLevaASessaoParaAPastaPropria() {
  const { contas, p } = proxyEmProcesso({ principal: 'segunda', contas: { principal: {}, segunda: {} }, rota: ['principal', 'segunda'] });
  const trocas = [];
  const consultas = [];
  let temLogin = false;
  p.trocar = async (t) => trocas.push([t.para, t.motivo]);
  await comDubles(contas, {
    log() {},
    temLoginProprio: (id, cfg, opcoes) => (consultas.push([id, Boolean(opcoes && opcoes.fresco)]), temLogin),
    lerUso: async () => ({ ok: true, uso: null }),
  }, async () => {
    // Sem login próprio: a sessão passa a contar como da segunda.
    assert.strictEqual(await p.checarSlot({ principal: 'segunda' }), false);
    assert.strictEqual(p.conta, 'segunda');
    // A pessoa faz o login na pasta da principal: antes de um minuto, a sessão não consulta de novo.
    temLogin = true;
    assert.strictEqual(await p.checarSlot({ principal: 'segunda' }), false);
    assert.strictEqual(consultas.length, 1);
    // Passado o minuto, consulta sem o guardado e volta para a pasta própria.
    p.ultimaChecagemDoSlot -= 61 * 1000;
    assert.strictEqual(await p.checarSlot({ principal: 'segunda' }), true);
  });
  assert.deepStrictEqual(consultas, [['principal', true], ['principal', true]]);
  assert.deepStrictEqual(trocas, [['principal', 'saiu-do-claude']]);
}

// Duas contas em organizações diferentes (a Team da empresa e uma pessoal, por exemplo), e o transcript da sessão
// dizendo em qual delas ela nasceu, como o Claude Code grava na primeira linha.
function duasOrganizacoes(amb) {
  logarEmail(amb, 'principal', 'a@aegro.com.br', 'u', 'org-empresa');
  logarEmail(amb, 'segunda', 'a@aegro.com.br', 'u', 'org-pessoal');
}

function gravarDonoDaSessao(amb, sessao, organizationUuid) {
  const pasta = path.join(amb.casa, '.claude', 'projects', '-projeto');
  fs.mkdirSync(pasta, { recursive: true });
  fs.writeFileSync(path.join(pasta, `${sessao}.jsonl`), [
    JSON.stringify({ type: 'session-owner', accountUuid: 'u', organizationUuid, via: 'login', sessionId: sessao }),
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: sessao }),
  ].join('\n') + '\n');
}

async function voltaParaAPreferidaNaoLevaSessaoDeOutraOrganizacao() {
  const amb = ambiente({
    uso: { principal: leitura(30), segunda: leitura(10) },
    esgotadas: { principal: esgotadaPorUmaHora() },
    config: { preferida: 'principal' },
  });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  const s = iniciar(amb, [`--session-id=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  fs.writeFileSync(path.join(amb.home, '.estado', 'esgotadas.json'), '{}');
  s.enviar(usuario('oi'));
  const primeiro = await s.esperar((m) => m.type === 'result');
  await esperarMs(1500);
  s.enviar(usuario('de novo'));
  const segundo = await s.esperar((m) => m.type === 'result' && m !== primeiro);
  s.filho.stdin.end();
  await s.saida;

  assert.deepStrictEqual([primeiro.result, segundo.result], ['ok de segunda', 'ok de segunda']);
  assert.strictEqual(lerTrocas(amb).length, 0, 'a preferida é de outra organização e não continuaria a sessão');
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['segunda']);
}

async function retomadaAbreNaContaDaOrganizacaoDaSessao() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(60) }, config: { preferida: 'principal' } });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  const s = iniciar(amb, [`--resume=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(resultado.result, 'ok de segunda', 'a preferida é de outra organização: a sessão abre na dela');
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['segunda']);
}

async function retomadaSemContaDaOrganizacaoAbrePelaEscolhaDeSempre() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(60) }, esgotadas: { segunda: esgotadaPorUmaHora() } });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  const s = iniciar(amb, [`--resume=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.filho.stdin.end();
  await s.saida;
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['principal']);
}

async function limiteSemContaDaMesmaOrganizacaoRepassaOErro() {
  const amb = ambiente({ limitadas: 'principal' });
  duasOrganizacoes(amb);
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;
  assert.strictEqual(resultado.is_error, true, 'a outra conta é de outra organização: o erro chega ao host');
  assert.strictEqual(lerTrocas(amb).length, 0);
}

async function terminalRetomaNaContaDaOrganizacaoDaSessao() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(60) }, config: { preferida: 'principal' } });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  const filho = spawn(path.join(RAIZ, 'bin', 'claude-auto'), ['-p', '--resume', sessao], { env: amb.env, cwd: amb.dir, stdio: ['pipe', 'ignore', 'inherit'] });
  filho.stdin.end();
  await new Promise((resolve) => filho.on('exit', resolve));
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['segunda']);
}

async function retomadaSemDonoNoTranscriptTrocaComoAntes() {
  const amb = ambiente({ limitadas: 'principal', uso: { principal: leitura(10), segunda: leitura(60) }, config: { preferida: 'principal' } });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  const pasta = path.join(amb.casa, '.claude', 'projects', '-projeto');
  fs.mkdirSync(pasta, { recursive: true });
  fs.writeFileSync(path.join(pasta, `${sessao}.jsonl`), JSON.stringify({ type: 'queue-operation', sessionId: sessao }) + '\n');
  const s = iniciar(amb, [`--resume=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;
  assert.strictEqual(resultado.result, 'ok de segunda', 'sessão de antes do dono no transcript troca entre organizações como antes');
  assert.strictEqual(lerTrocas(amb).length, 1);
}

async function terminalContinueRetomaNaContaDaOrganizacaoDaSessao() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(60) }, config: { preferida: 'principal' } });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  const pasta = path.join(amb.casa, '.claude', 'projects', fs.realpathSync(amb.dir).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(pasta, { recursive: true });
  fs.writeFileSync(path.join(pasta, `${sessao}.jsonl`), JSON.stringify({ type: 'session-owner', organizationUuid: 'org-pessoal', sessionId: sessao }) + '\n');
  const filho = spawn(path.join(RAIZ, 'bin', 'claude-auto'), ['-p', '--continue'], { env: amb.env, cwd: amb.dir, stdio: ['pipe', 'ignore', 'inherit'] });
  filho.stdin.end();
  await new Promise((resolve) => filho.on('exit', resolve));
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['segunda']);
}

// Sem conta da organização da sessão, ela abre em outra e a pessoa aceita continuar numa cópia, que nasce com outro
// id e na organização do login: a partir daí vale a organização da cópia, não a da sessão de onde ela saiu.
async function copiaDaRetomadaSegueAOrganizacaoDaCopia() {
  const amb = ambiente({
    contas: ['principal', 'segunda', 'terceira'],
    limitadas: 'principal',
    uso: { principal: leitura(10), segunda: leitura(5), terceira: leitura(30) },
    esgotadas: { segunda: esgotadaPorUmaHora() },
  });
  duasOrganizacoes(amb);
  logarEmail(amb, 'terceira', 'c@aegro.com.br', 'uc', 'org-empresa');
  const sessao = crypto.randomUUID();
  const copia = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  gravarDonoDaSessao(amb, copia, 'org-empresa');
  amb.env.FAKE_COPIA_DE = sessao;
  amb.env.FAKE_SESSAO_DA_COPIA = copia;
  const s = iniciar(amb, [`--resume=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;

  assert.strictEqual(resultado.result, 'ok de terceira', 'a cópia é da organização da principal: o limite troca para a terceira');
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['principal', 'terceira']);
}

// `--fork-session` abre uma cópia, que é sessão nova: a organização da sessão de onde ela sai não restringe a abertura,
// como no terminal.
async function forkSessionAbreSemARestricaoDaSessaoDeOrigem() {
  const amb = ambiente({ uso: { principal: leitura(10), segunda: leitura(60) }, config: { preferida: 'principal' } });
  duasOrganizacoes(amb);
  const sessao = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  const s = iniciar(amb, [`--resume=${sessao}`, '--fork-session']);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;
  assert.strictEqual(resultado.result, 'ok de principal');

  const filho = spawn(path.join(RAIZ, 'bin', 'claude-auto'), ['-p', '--resume', sessao, '--fork-session'], { env: amb.env, cwd: amb.dir, stdio: ['pipe', 'ignore', 'inherit'] });
  filho.stdin.end();
  await new Promise((resolve) => filho.on('exit', resolve));
  assert.deepStrictEqual(lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.conta), ['principal', 'principal'], 'stream-json e terminal decidem igual');
}

async function trocaDoTerminalFicaNaOrganizacaoDaSessao() {
  const amb = ambiente({ contas: ['principal', 'segunda', 'terceira'], uso: { principal: leitura(10), segunda: leitura(5), terceira: leitura(60) } });
  duasOrganizacoes(amb);
  logarEmail(amb, 'terceira', 'c@aegro.com.br', 'uc', 'org-pessoal');
  const sessao = crypto.randomUUID();
  gravarDonoDaSessao(amb, sessao, 'org-pessoal');
  const saida = execFileSync(path.join(RAIZ, 'bin', 'claude-accounts'), ['_trocar', '--de', 'segunda', '--motivo', 'five_hour', '--sessao', sessao], { env: amb.env, encoding: 'utf8' });
  assert.strictEqual(JSON.parse(saida).para, 'terceira', 'a principal tem mais folga, mas é de outra organização');
}

const ARQ_DA_THREAD = (amb, nome) => path.join(amb.home, '.estado', 't3-threads', `${nome}.json`);
const lerThread = (amb, nome) => JSON.parse(fs.readFileSync(ARQ_DA_THREAD(amb, nome), 'utf8'));

function logarEmail(amb, conta, email, accountUuid, organizationUuid) {
  const dir = conta === 'principal' ? amb.casa : path.join(amb.home, conta);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid, organizationUuid } }));
}

async function threadDoT3GravaAContaNaAberturaEEmCadaTroca() {
  const amb = ambiente({ limitadas: 'principal', extra: { T3CODE_THREAD_ID: 'mcp:thread-1' } });
  // Duas contas da mesma organização: só entre elas a sessão pode trocar.
  logarEmail(amb, 'principal', 'a@aegro.com.br', 'ua', 'oa');
  logarEmail(amb, 'segunda', 'b@aegro.com.br', 'ub', 'oa');
  const sessao = crypto.randomUUID();
  const s = iniciar(amb, [`--session-id=${sessao}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  const aberta = lerThread(amb, 'mcp_thread-1');
  assert.strictEqual(aberta.versao, 1);
  assert.strictEqual(aberta.thread, 'mcp:thread-1');
  assert.strictEqual(aberta.conta, 'principal');
  assert.strictEqual(aberta.nome, 'Principal');
  assert.strictEqual(aberta.email, 'a@aegro.com.br');
  assert.strictEqual(aberta.chave, 'ua:oa');
  assert.strictEqual(aberta.sessao, sessao);
  assert.strictEqual(aberta.fim, null);
  assert.strictEqual(aberta.pid, s.filho.pid);
  await esperarMs(30);

  s.enviar(usuario('oi'));
  const resultado = await s.esperar((m) => m.type === 'result');
  assert.strictEqual(resultado.result, 'ok de segunda');
  const trocada = lerThread(amb, 'mcp_thread-1');
  assert.strictEqual(trocada.conta, 'segunda');
  assert.strictEqual(trocada.nome, 'Segunda');
  assert.strictEqual(trocada.email, 'b@aegro.com.br');
  assert.strictEqual(trocada.chave, 'ub:oa');
  assert.ok(trocada.desde > aberta.desde, 'a hora em que a thread passou à conta nova muda');
  assert.strictEqual(trocada.sessao, sessao);

  s.filho.stdin.end();
  await s.saida;
  const final = lerThread(amb, 'mcp_thread-1');
  assert.strictEqual(final.conta, 'segunda');
  assert.ok(final.fim >= final.desde, 'o roteador marca a hora em que saiu');
  assert.deepStrictEqual(fs.readdirSync(path.dirname(ARQ_DA_THREAD(amb, 'x'))), ['mcp_thread-1.json']);
}

async function semThreadDoT3NadaEGravado() {
  const amb = ambiente();
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.filho.stdin.end();
  await s.saida;
  assert.ok(!fs.existsSync(path.join(amb.home, '.estado', 't3-threads')));
}

async function arquivosVelhosDeThreadsSaemNaAbertura() {
  const amb = ambiente({ extra: { T3CODE_THREAD_ID: 'thread-nova' } });
  const dir = path.join(amb.home, '.estado', 't3-threads');
  fs.mkdirSync(dir, { recursive: true });
  const velho = path.join(dir, 'velha.json');
  const recente = path.join(dir, 'recente.json');
  fs.writeFileSync(velho, '{}');
  fs.writeFileSync(recente, '{}');
  const antigo = new Date(Date.now() - 61 * 24 * 3600 * 1000);
  fs.utimesSync(velho, antigo, antigo);
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.filho.stdin.end();
  await s.saida;
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['recente.json', 'thread-nova.json']);
}

async function threadDoT3SegueAContaQueEntrouNoClaude() {
  const { p } = proxyEmProcesso({ principal: 'principal', contas: { principal: { nome: 'Principal' }, segunda: { nome: 'Segunda' } }, rota: ['principal', 'segunda'] });
  const { PublicadorDeThread, arquivoDaThread } = require('../lib/t3-thread');
  p.threadT3 = new PublicadorDeThread('mcp:no-claude');
  p.emTurno = true;
  p.publicarContaDaThread();
  assert.strictEqual(JSON.parse(fs.readFileSync(arquivoDaThread('mcp:no-claude'), 'utf8')).conta, 'principal');
  fs.writeFileSync(path.join(HOME_EM_PROCESSO, 'config.json'), JSON.stringify({ principal: 'segunda', contas: { principal: { nome: 'Principal' }, segunda: { nome: 'Segunda' } }, rota: ['principal', 'segunda'] }));
  p.aposFimDeTurno();
  const depois = JSON.parse(fs.readFileSync(arquivoDaThread('mcp:no-claude'), 'utf8'));
  assert.strictEqual(depois.conta, 'segunda');
  assert.strictEqual(depois.nome, 'Segunda');
}

const TRES_CONTAS = { principal: 'principal', contas: { principal: {}, segunda: {}, terceira: {} }, rota: ['principal', 'segunda', 'terceira'] };

function publicadores(thread, ...pids) {
  fs.writeFileSync(path.join(HOME_EM_PROCESSO, 'config.json'), JSON.stringify(TRES_CONTAS));
  const contas = require('../lib/contas');
  const { PublicadorDeThread, arquivoDaThread } = require('../lib/t3-thread');
  const arquivo = arquivoDaThread(thread);
  return { contas, arquivo, ler: () => JSON.parse(fs.readFileSync(arquivo, 'utf8')), lista: pids.map((pid) => new PublicadorDeThread(thread, { pid })) };
}

function routerAntigoQueSaiNaoEncerraOArquivoDoNovo() {
  const { ler, lista: [antigo, novo] } = publicadores('saida-do-antigo', 1, 2);
  antigo.atualizar({ conta: 'segunda' });
  novo.atualizar({ conta: 'terceira' });
  antigo.encerrar();
  assert.deepStrictEqual([ler().conta, ler().pid, ler().fim], ['terceira', 2, null]);
}

function routerVivoRetomaOArquivoQueOutroGravou() {
  const { ler, lista: [vivo, outro] } = publicadores('retomada', 1, 2);
  vivo.atualizar({ conta: 'segunda' }, 1000);
  outro.atualizar({ conta: 'terceira' });
  outro.encerrar();
  vivo.atualizar({ conta: 'segunda' });
  assert.deepStrictEqual([ler().conta, ler().pid, ler().fim, ler().desde], ['segunda', 1, null, 1000]);
}

function routerQueEstaSaindoNaoTomaOArquivoDeOutro() {
  const { p } = proxyEmProcesso(TRES_CONTAS);
  const { ler, lista: [antigo, novo] } = publicadores('fim-atrasado', 1, 2);
  antigo.atualizar({ conta: 'segunda' });
  novo.atualizar({ conta: 'terceira' });
  p.threadT3 = antigo;
  p.emTurno = true;
  for (const sinal of ['hostEncerrou', 'encerrando']) {
    p.hostEncerrou = false;
    p.encerrando = false;
    p[sinal] = true;
    p.aposFimDeTurno();
    assert.deepStrictEqual([ler().conta, ler().pid], ['terceira', 2], sinal);
  }
}

async function gravacaoQueFalhaETentadaDeNovo() {
  const { contas, ler, lista: [p] } = publicadores('disco-cheio', 1);
  p.atualizar({ conta: 'segunda' });
  await comDubles(contas, { log() {}, escreverJson() { throw new Error('ENOSPC'); } }, async () => p.atualizar({ conta: 'terceira' }));
  assert.strictEqual(ler().conta, 'segunda');
  p.atualizar({ conta: 'terceira' });
  assert.strictEqual(ler().conta, 'terceira');
}

async function claudeAutoAbertoDeDentroDaThreadNaoGrava() {
  const amb = ambiente({ limitadas: 'principal', extra: { T3CODE_THREAD_ID: 'mcp:pai' } });
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  s.enviar(usuario('oi'));
  await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;
  const marcas = lerLog(amb).filter((e) => e.evento === 'inicio').map((e) => e.marca);
  assert.deepStrictEqual(marcas, ['mcp:pai', 'mcp:pai']);

  const antes = fs.readFileSync(ARQ_DA_THREAD(amb, 'mcp_pai'), 'utf8');
  amb.env.CLAUDE_AUTO_THREAD_T3 = marcas[0];
  const filho = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  filho.enviar(pedido('init-1', { subtype: 'initialize' }));
  await filho.esperar((m) => m.type === 'control_response');
  filho.filho.stdin.end();
  await filho.saida;
  assert.strictEqual(fs.readFileSync(ARQ_DA_THREAD(amb, 'mcp_pai'), 'utf8'), antes);

  const { publicadorDaThreadAtual } = require('../lib/t3-thread');
  assert.ok(publicadorDaThreadAtual({ T3CODE_THREAD_ID: 'outra', CLAUDE_AUTO_THREAD_T3: 'mcp:pai' }), 'outra thread grava a dela');
}

async function identidadeDaPrincipalNaPastaPropriaSaiDaPasta() {
  const amb = ambiente({ extra: { T3CODE_THREAD_ID: 'pasta-propria' } });
  logarEmail(amb, 'principal', 'sessao@aegro.com.br', 'us', 'os');
  const propria = path.join(amb.home, 'principal');
  fs.mkdirSync(propria, { recursive: true });
  fs.writeFileSync(path.join(propria, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'sessao@aegro.com.br', accountUuid: 'us', organizationUuid: 'os' } }));
  const s = iniciar(amb, [`--session-id=${crypto.randomUUID()}`]);
  s.enviar(pedido('init-1', { subtype: 'initialize' }));
  await s.esperar((m) => m.type === 'control_response');
  logarEmail(amb, 'principal', 'terminal@fora.com', 'ut', 'ot');
  s.enviar(usuario('oi'));
  await s.esperar((m) => m.type === 'result');
  s.filho.stdin.end();
  await s.saida;
  const registro = lerThread(amb, 'pasta-propria');
  assert.deepStrictEqual([registro.conta, registro.email, registro.chave], ['principal', 'sessao@aegro.com.br', 'us:os']);
}

function loginNovoNaMesmaContaRegravaOEmail() {
  const { ler, lista: [p] } = publicadores('relogin', 1);
  const dir = path.join(HOME_EM_PROCESSO, 'segunda');
  fs.mkdirSync(dir, { recursive: true });
  const logar = (email) => fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, accountUuid: 'u', organizationUuid: 'o' } }));
  logar('antes@aegro.com.br');
  p.atualizar({ conta: 'segunda' }, 1000);
  logar('depois@aegro.com.br');
  p.atualizar({ conta: 'segunda' }, 2000);
  assert.deepStrictEqual([ler().email, ler().desde, ler().em], ['depois@aegro.com.br', 1000, 2000]);
}

function configQuebradaNoMeioDaSessaoNaoDerrubaORouter() {
  const { p } = proxyEmProcesso(TRES_CONTAS);
  const { lista: [publicador] } = publicadores('config-quebrada', 1);
  p.threadT3 = publicador;
  p.emTurno = true;
  fs.writeFileSync(path.join(HOME_EM_PROCESSO, 'config.json'), JSON.stringify({ rota: {} }));
  p.aposFimDeTurno();
}

function arquivoDaThreadEPrivadoENaoSaiDaPasta() {
  const { arquivo, lista: [p] } = publicadores('../../fora/..:x', 1);
  p.atualizar({ conta: 'segunda' });
  const { dirDasThreads } = require('../lib/t3-thread');
  assert.strictEqual(arquivo, path.join(dirDasThreads(), '.._.._fora_.._x.json'));
  assert.strictEqual(fs.statSync(arquivo).mode & 0o777, 0o600);
}

(async () => {
  const cenarios = [trocaForcadaNoMeioDoTurno, trocaPreventivaNoFimDoTurno, voltaParaAPreferidaEntreTurnos, naoVoltaAbaixoDoLimiteDeVoltaNemAntesDeUmMinuto, naoVoltaComTarefaEmSegundoPlano, sessaoAbertaVaiParaAContaEscolhidaNoFimDoTurno, contaEscolhidaQuaseSemFolgaNaoLevaASessao, pedidoDoHostDuranteATrocaChegaUmaVez, respostaAtrasadaDoProcessoAntigoChegaAoHost, soErroDaContaDisparaTroca, semOutraContaRepassaOErro, voltaParaAPreferidaNaoLevaSessaoDeOutraOrganizacao, retomadaAbreNaContaDaOrganizacaoDaSessao, retomadaSemContaDaOrganizacaoAbrePelaEscolhaDeSempre, limiteSemContaDaMesmaOrganizacaoRepassaOErro, terminalRetomaNaContaDaOrganizacaoDaSessao, retomadaSemDonoNoTranscriptTrocaComoAntes, terminalContinueRetomaNaContaDaOrganizacaoDaSessao, copiaDaRetomadaSegueAOrganizacaoDaCopia, forkSessionAbreSemARestricaoDaSessaoDeOrigem, trocaDoTerminalFicaNaOrganizacaoDaSessao, threadDoT3RetomaASessaoAnterior, sessaoSemContextoDoT3NaoRetomaAAnterior, limiteNaContaQueEntrouNoClaudeMarcaEssaConta, contaQueSaiuDoClaudeVoltaParaAPastaPropria, pastaPropriaComLoginDeOutraContaNaoRecebeASessaoDeVolta, donaEsgotadaOuSemFolgaNaoLevaASessaoDeVolta, escolhaAMaoVemAntesDaVoltaParaAPastaPropria, loginRecusadoNaPastaPropriaVoltaParaOClaudeSemMarcarAConta, semLoginProprioASessaoVoltaAContarComoDaSuaSemReabrir, loginFeitoDepoisLevaASessaoParaAPastaPropria, threadDoT3GravaAContaNaAberturaEEmCadaTroca, semThreadDoT3NadaEGravado, arquivosVelhosDeThreadsSaemNaAbertura, threadDoT3SegueAContaQueEntrouNoClaude, routerAntigoQueSaiNaoEncerraOArquivoDoNovo, routerVivoRetomaOArquivoQueOutroGravou, routerQueEstaSaindoNaoTomaOArquivoDeOutro, gravacaoQueFalhaETentadaDeNovo, claudeAutoAbertoDeDentroDaThreadNaoGrava, identidadeDaPrincipalNaPastaPropriaSaiDaPasta, loginNovoNaMesmaContaRegravaOEmail, configQuebradaNoMeioDaSessaoNaoDerrubaORouter, arquivoDaThreadEPrivadoENaoSaiDaPasta];
  let falhas = 0;
  for (const cenario of cenarios) {
    try {
      await cenario();
      console.log(`ok    ${cenario.name}`);
    } catch (e) {
      falhas++;
      console.log(`FALHA ${cenario.name}\n${e.message}\n${e.stack.split("\n").slice(1, 3).join("\n")}`);
    }
  }
  fs.rmSync(HOME_EM_PROCESSO, { recursive: true, force: true });
  process.exit(falhas ? 1 : 0);
})();
