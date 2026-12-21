'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const contas = require('./contas');
const renovar = require('./renovar');

const { servicoDoDir } = contas;

const SLOT_PADRAO = !process.env.CLAUDE_AUTO_SLOT_DIR;
const DIR_SLOT = path.resolve(process.env.CLAUDE_AUTO_SLOT_DIR || contas.DIR_PRINCIPAL);
const SERVICO_SLOT = SLOT_PADRAO ? 'Claude Code-credentials' : servicoDoDir(DIR_SLOT);
const ARQ_SLOT = SLOT_PADRAO ? path.join(os.homedir(), '.claude.json') : path.join(DIR_SLOT, '.claude.json');
const DIR_LOGINS = path.join(contas.DIR_ESTADO, 'agentes');
const ARQ_ESTADO = path.join(contas.DIR_ESTADO, 'agentes.json');
const DIR_TRAVA = path.join(contas.DIR_ESTADO, 'agentes.trava');
const ARQ_RITMO_DO_MONITOR = path.join(contas.DIR_ESTADO, 'ritmo.json');
const { CONTA_KEYCHAIN } = contas;
const LIMITE_DA_LINHA_DO_SECURITY = 4032;
const JANELA_DE_RETOMADA_MS = 6 * 3600 * 1000;
const TENTATIVAS_DE_RETOMADA = 3;
const JANELA_DO_RITMO_MS = 10 * 60 * 1000;
const INTERVALO_MINIMO_DO_RITMO_MS = 2 * 60 * 1000;
const VALIDADE_DO_RITMO_DO_MONITOR_MS = 2 * 60 * 1000;
const TOLERANCIA_DA_RENOVACAO_MS = 60 * 1000;
const FOLGA_DO_ACCESS_TOKEN_MS = 5 * 60 * 1000;
const DIR_DAS_PROVAS = path.join(contas.DIR_ESTADO, 'prova');
const ESPERA_DEPOIS_DA_PROVA_ADIADA_MS = 30 * 60 * 1000;
const CHECAGENS_SEM_LOGIN_ANTES_DO_AVISO = 3;
const URL_PERFIL = 'https://api.anthropic.com/api/oauth/profile';
const CONTINUAR =
  '[claude-auto] A conta anterior atingiu o limite e esta sessão foi retomada em outra conta. ' +
  'Continue exatamente de onde parou, sem refazer o que já foi concluído.';
const CONTINUAR_DEPOIS_DO_LOGIN =
  '[claude-auto] O login da conta caiu e esta sessão foi retomada com um login que funciona. ' +
  'Continue exatamente de onde parou, sem refazer o que já foi concluído.';
const MOTIVO_DO_ERRO = { rate_limit: 'limite', authentication_failed: 'auth' };


function servicoGuardado(id) {
  return SLOT_PADRAO ? `claude-auto agents ${id}` : `claude-auto agents ${servicoDoDir(DIR_SLOT).slice(-8)} ${id}`;
}

function arquivoDoLogin(id) {
  return path.join(DIR_LOGINS, `${id}.json`);
}

function loginGuardado(id) {
  return contas.lerJson(arquivoDoLogin(id), null);
}

function envDoSlot() {
  const env = { ...process.env };
  for (const chave of Object.keys(env)) {
    if (chave.startsWith('CLAUDE_CODE_') || chave === 'CLAUDECODE') delete env[chave];
  }
  delete env.CLAUDE_AUTO_CONTA;
  if (SLOT_PADRAO) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = DIR_SLOT;
  return env;
}

function rodar(cmd, args, { entrada, timeout = 15000, env } = {}) {
  return new Promise((resolve) => {
    const filho = execFile(cmd, args, { timeout, encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 }, (erro, saida, stderr) =>
      resolve({ ok: !erro, saida: saida || '', erro: erro ? (stderr || erro.message).trim() : null, codigo: erro ? erro.code : 0 }),
    );
    if (entrada != null) filho.stdin.end(entrada);
  });
}

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ITEM_NAO_ENCONTRADO = 44;

async function lerItemComStatus(servico) {
  const r = await rodar('security', ['find-generic-password', '-a', CONTA_KEYCHAIN, '-s', servico, '-w']);
  return { texto: r.ok ? r.saida.replace(/\n$/, '') : null, faltando: r.codigo === ITEM_NAO_ENCONTRADO };
}

async function lerItem(servico) {
  return (await lerItemComStatus(servico)).texto;
}

function linhaCompletaDoSecurity(servico, hex) {
  if (/["\\\r\n]/.test(servico + CONTA_KEYCHAIN)) return null;
  return `add-generic-password -U -a "${CONTA_KEYCHAIN}" -s "${servico}" -X ${hex}\n`;
}

function linhaDoSecurity(servico, texto) {
  const linha = linhaCompletaDoSecurity(servico, Buffer.from(texto, 'utf8').toString('hex'));
  return linha && Buffer.byteLength(linha) <= LIMITE_DA_LINHA_DO_SECURITY ? linha : null;
}

function modoDeGravacao(servico, tamanhoDaLinha) {
  if (tamanhoDaLinha <= LIMITE_DA_LINHA_DO_SECURITY) return 'stdin';
  return servico === SERVICO_SLOT ? 'argv' : 'recusar';
}

async function gravarItem(servico, texto) {
  const hex = Buffer.from(texto, 'utf8').toString('hex');
  const linha = linhaCompletaDoSecurity(servico, hex);
  if (!linha) {
    contas.log(`agentes: ${servico} tem caracteres que o security -i não aceita; a troca foi recusada`);
    return false;
  }
  const modo = modoDeGravacao(servico, Buffer.byteLength(linha));
  if (modo === 'recusar') {
    contas.log(`agentes: ${servico} não cabe no security -i; o login não vai em argv, a troca foi recusada`);
    return false;
  }
  if (modo === 'argv') {
    contas.log(`agentes: ${servico} não cabe no security -i; gravando em argv como o Claude Code faz para o login do slot`);
    await rodar('security', ['add-generic-password', '-U', '-a', CONTA_KEYCHAIN, '-s', servico, '-X', hex]);
  } else {
    await rodar('security', ['-i'], { entrada: linha });
  }
  return (await lerItem(servico)) === texto;
}

async function apagarItem(servico) {
  await rodar('security', ['delete-generic-password', '-a', CONTA_KEYCHAIN, '-s', servico]);
}

function ehObjeto(valor) {
  return Boolean(valor) && typeof valor === 'object' && !Array.isArray(valor);
}

function lerObjeto(texto) {
  try {
    const valor = JSON.parse(texto);
    return ehObjeto(valor) ? valor : null;
  } catch {
    return null;
  }
}

function credencialDoItem(texto) {
  const item = lerObjeto(texto);
  return item && ehObjeto(item.claudeAiOauth) ? item.claudeAiOauth : null;
}

function loginDoItem(texto) {
  const credencial = credencialDoItem(texto);
  return credencial ? JSON.stringify({ claudeAiOauth: credencial }) : null;
}

function slotComLogin(textoDoSlot, textoDoLogin) {
  const slot = lerObjeto(textoDoSlot);
  if (!slot) throw new Error('the agents slot item is not valid JSON; leaving it alone');
  const credencial = credencialDoItem(textoDoLogin);
  if (!credencial) throw new Error('the stored agents login has no claudeAiOauth');
  return JSON.stringify({ ...slot, claudeAiOauth: credencial });
}

function chaveDe(conta) {
  return conta && conta.accountUuid ? [conta.accountUuid, conta.organizationUuid].filter(Boolean).join(':') : null;
}

function chaveDoPerfil(perfil) {
  if (!perfil || !perfil.account || !perfil.account.uuid) return null;
  return [perfil.account.uuid, perfil.organization && perfil.organization.uuid].filter(Boolean).join(':');
}

function resultadoDoPerfil(status, perfil, chaveEsperada = null) {
  if (status === 401) return { valido: false, motivo: `HTTP ${status}` };
  if (status < 200 || status >= 300) return { valido: null, motivo: `HTTP ${status}` };
  const chave = chaveDoPerfil(perfil);
  if (!chave) return { valido: null, motivo: 'profile without an account' };
  if (chaveEsperada && chave !== chaveEsperada) return { valido: false, motivo: 'login of another account', chave };
  return { valido: true, chave };
}

function loginVencido(texto, agora = Date.now(), folga = 0) {
  const credencial = credencialDoItem(texto);
  return Boolean(credencial && credencial.expiresAt && credencial.expiresAt <= agora + folga);
}

async function conferirLogin(texto, chaveEsperada = null, { folga = 0 } = {}) {
  const credencial = credencialDoItem(texto);
  if (!credencial || !credencial.accessToken) return { valido: false, motivo: 'no claudeAiOauth' };
  if (loginVencido(texto, Date.now(), folga)) return { valido: true, chave: chaveEsperada, vencido: true };
  try {
    const resposta = await fetch(URL_PERFIL, {
      headers: { Authorization: `Bearer ${credencial.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(10000),
    });
    const perfil = resposta.ok ? await resposta.json().catch(() => null) : null;
    return resultadoDoPerfil(resposta.status, perfil, chaveEsperada);
  } catch (e) {
    return { valido: null, motivo: e.name === 'TimeoutError' ? 'timeout' : e.message };
  }
}

async function chaveDoToken(texto) {
  const r = await conferirLogin(texto);
  return r.valido ? r.chave : null;
}

function provaAdiada(guardado, agora = Date.now()) {
  return Boolean(guardado && guardado.provaAdiadaEm && agora - guardado.provaAdiadaEm < ESPERA_DEPOIS_DA_PROVA_ADIADA_MS);
}

function loginUtilizavel(guardado, agora = Date.now()) {
  return Boolean(guardado) && !guardado.invalidoEm && !provaAdiada(guardado, agora);
}

function marcarProvaAdiada(id, motivo) {
  const guardado = loginGuardado(id);
  if (!guardado) return;
  contas.escreverJson(arquivoDoLogin(id), { ...guardado, provaAdiadaEm: Date.now(), motivoDaProva: motivo, provaAvisadaEm: guardado.provaAvisadaEm || Date.now() });
  if (!guardado.provaAvisadaEm) {
    contas.notificar('Claude: agents login not renewed', `${contas.nomeDaConta(id)}: its stored agents login expired and could not be renewed (${motivo}). The Monitor retries in ${ESPERA_DEPOIS_DA_PROVA_ADIADA_MS / 60000} min.`);
  }
  contas.log(`agentes: o login de agentes de ${id} venceu e a renovação não concluiu (${motivo}); fica fora da troca por ${ESPERA_DEPOIS_DA_PROVA_ADIADA_MS / 60000} min`);
}

const PROVA_ESQUECIDA_MS = 10 * 60 * 1000;
const RECUSA_DO_CLI = /\/login|invalid_grant|re-?authenticate|log ?in again/i;

async function limparProvasEsquecidas(agora = Date.now()) {
  let nomes = [];
  try {
    nomes = fs.readdirSync(DIR_DAS_PROVAS);
  } catch {
    return;
  }
  for (const nome of nomes) {
    const dir = path.join(DIR_DAS_PROVAS, nome);
    try {
      if (agora - fs.statSync(dir).mtimeMs < PROVA_ESQUECIDA_MS) continue;
    } catch {
      continue;
    }
    await apagarItem(servicoDoDir(dir));
    fs.rmSync(dir, { recursive: true, force: true });
    contas.log(`agentes: prova esquecida ${nome} apagada`);
  }
}

async function guardarLoginRenovado(id, guardado, texto) {
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    if (await gravarItem(servicoGuardado(id), texto)) {
      const { provaAdiadaEm, motivoDaProva, provaAvisadaEm, ...resto } = loginGuardado(id) || guardado;
      contas.escreverJson(arquivoDoLogin(id), { ...resto, guardadoEm: Date.now() });
      return true;
    }
  }
  contas.log(`agentes: o login renovado de ${id} não foi guardado; segue só para o slot`);
  return false;
}

// A stored agents login whose access token expired only proves itself by renewing. On 14/12/2026 a 13-day-old
// snapshot with a refused refresh token went into the slot over a live login and every agent stopped. The renewal
// runs through the official CLI in a throwaway folder, so only Claude Code rotates the refresh token, and the renewed
// login replaces the snapshot before anything else: the old refresh token no longer works once it rotates.
async function provarLoginGuardado(id, texto, guardado, { rodarUsage = renovar.rodarUsage } = {}) {
  await limparProvasEsquecidas();
  const dir = path.join(DIR_DAS_PROVAS, `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}-${crypto.randomUUID().slice(0, 8)}`);
  const servico = servicoDoDir(dir);
  fs.mkdirSync(dir, { recursive: true });
  try {
    contas.escreverJson(path.join(dir, '.claude.json'), { oauthAccount: guardado.oauthAccount || null, hasCompletedOnboarding: true });
    if (!(await gravarItem(servico, loginDoItem(texto)))) return { resultado: 'sem-conferencia', motivo: 'could not write the login to renew' };
    renovarTrava();
    const r = await rodarUsage(dir);
    renovarTrava();
    const item = await lerItem(servico);
    const depois = loginDoItem(item);
    if (!depois || loginVencido(depois, Date.now(), FOLGA_DO_ACCESS_TOKEN_MS)) {
      const saida = r.saida ? `: ${r.saida}` : r.erro ? `: ${r.erro}` : '';
      if (item && !depois) return { resultado: 'invalido', motivo: `the refresh was refused${saida}` };
      if (!r.ok) return { resultado: 'sem-conferencia', motivo: r.erro || 'the CLI failed' };
      if (depois && RECUSA_DO_CLI.test(r.saida || '')) return { resultado: 'invalido', motivo: `the CLI ran and the login is still expired${saida}` };
      return { resultado: 'sem-conferencia', motivo: `the CLI ran and the login is still expired${saida}` };
    }
    const conferido = await conferirLogin(depois, guardado.chave);
    if (conferido.valido === false) return { resultado: 'invalido', motivo: conferido.motivo };
    await guardarLoginRenovado(id, guardado, depois);
    if (conferido.valido !== true) return { resultado: 'renovado-sem-perfil', motivo: conferido.motivo };
    contas.log(`agentes: o login de agentes de ${id} estava vencido e foi renovado pelo CLI antes da troca`);
    return { resultado: 'renovado', texto: depois };
  } finally {
    await apagarItem(servico);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function marcarLoginInvalido(id, motivo) {
  const guardado = loginGuardado(id);
  if (!guardado || guardado.invalidoEm) return false;
  contas.escreverJson(arquivoDoLogin(id), { ...guardado, invalidoEm: Date.now(), motivoInvalido: motivo });
  contas.log(`agentes: o login de agentes de ${id} não serve mais (${motivo}); falta claude-accounts login ${id} --agents`);
  contas.notificar('Claude: agents login needs a new sign-in', `${contas.nomeDaConta(id)}: run claude-accounts login ${id} --agents`);
  return true;
}

function contaDaChave(chave, cfg = contas.carregarConfig()) {
  if (!chave) return null;
  // Uma conta pendente não está na fila: o slot dos agentes nunca é dela, mesmo com o login repetido de outra.
  const ids = Object.keys(cfg.contas).filter((id) => !cfg.contas[id].pendente);
  const guardada = ids.find((id) => (loginGuardado(id) || {}).chave === chave);
  if (guardada) return guardada;
  return ids.find((id) => !contas.usaDirPadrao(id, cfg) && contas.identidade(id, cfg).chave === chave) || null;
}

function principalSemIdentidadeGuardada(cfg) {
  return SLOT_PADRAO && !(loginGuardado(cfg.principal) || {}).chave ? cfg.principal : null;
}

function chaveDoSlot() {
  return chaveDe((contas.lerJson(ARQ_SLOT, {}) || {}).oauthAccount);
}

function contaNoSlot(cfg = contas.carregarConfig()) {
  return contaDaChave(chaveDoSlot(), cfg) || principalSemIdentidadeGuardada(cfg);
}

async function contaRealNoSlot(cfg = contas.carregarConfig()) {
  const texto = await lerItem(SERVICO_SLOT);
  const chave = texto && (await chaveDoToken(texto));
  return contaDaChave(chave, cfg) || contaNoSlot(cfg);
}

function prontaParaAgentes(id, cfg = contas.carregarConfig()) {
  return loginUtilizavel(loginGuardado(id)) || contaNoSlot(cfg) === id;
}

async function credencialGuardada(id) {
  return credencialDoItem(await lerItem(servicoGuardado(id)));
}

async function comLoginDeAgentes(c) {
  if (c.logada || !loginUtilizavel(loginGuardado(c.id))) return c;
  const credencial = await credencialGuardada(c.id);
  if (!credencial) return c;
  const sonda = await contas.lerUso(c.id, { credencial, chaveDoCache: `agents ${c.id}` });
  return { ...c, sonda, folga: contas.folgaDe(sonda), logada: !sonda.semLogin };
}

async function avaliarParaAgentes(cfg = contas.carregarConfig()) {
  const prontas = (await contas.avaliarContas()).filter((c) => prontaParaAgentes(c.id, cfg));
  return Promise.all(prontas.map(comLoginDeAgentes));
}

async function avaliarUmaParaAgentes(id) {
  const sonda = await contas.lerUso(id);
  return comLoginDeAgentes({ id, sonda, folga: contas.folgaDe(sonda), logada: !sonda.semLogin });
}

function leituraDe(sonda) {
  const uso = sonda && sonda.uso;
  if (!uso || (!uso.cinco && !uso.sete)) return null;
  const janela = (j) => (j && typeof j.usado === 'number' ? { usado: j.usado, renovaEm: j.renovaEm || null } : null);
  return { em: sonda.usoDe || sonda.verificadoEm, cinco: janela(uso.cinco), sete: janela(uso.sete) };
}

function guardarLeitura(mapa, id, sonda, agora = Date.now()) {
  const novo = {};
  for (const [conta, lista] of Object.entries(mapa || {})) {
    const recentes = (Array.isArray(lista) ? lista : []).filter((l) => l && agora - l.em <= JANELA_DO_RITMO_MS);
    if (recentes.length) novo[conta] = recentes;
  }
  const leitura = leituraDe(sonda);
  if (!leitura || !leitura.em || agora - leitura.em > JANELA_DO_RITMO_MS) return novo;
  if ((novo[id] || []).some((l) => l.em === leitura.em)) return novo;
  novo[id] = [...(novo[id] || []), leitura].sort((a, b) => a.em - b.em);
  return novo;
}

function renovou(anterior, janela) {
  return janela.usado < anterior.usado || Math.abs((janela.renovaEm || 0) - (anterior.renovaEm || 0)) > TOLERANCIA_DA_RENOVACAO_MS;
}

function ritmoDeUso(leituras, chave, agora = Date.now()) {
  let validas = [];
  for (const leitura of [...(leituras || [])].sort((a, b) => a.em - b.em)) {
    const janela = leitura[chave];
    if (!janela || agora - leitura.em > JANELA_DO_RITMO_MS) continue;
    const anterior = validas[validas.length - 1];
    if (anterior && renovou(anterior, janela)) validas = [];
    validas.push({ em: leitura.em, ...janela });
  }
  if (validas.length < 2) return null;
  const primeira = validas[0];
  const ultima = validas[validas.length - 1];
  if (ultima.em - primeira.em < INTERVALO_MINIMO_DO_RITMO_MS) return null;
  return (ultima.usado - primeira.usado) / ((ultima.em - primeira.em) / 60000);
}

function janelaQueLimita(uso, agora = Date.now()) {
  if (!uso.cinco) return 'sete';
  return contas.usadoEfetivo(uso.sete, agora) > contas.usadoEfetivo(uso.cinco, agora) ? 'sete' : 'cinco';
}

function ritmoDaConta(leituras, sonda, agora = Date.now()) {
  const uso = sonda && sonda.uso;
  if (!uso) return null;
  return ritmoDeUso(leituras, janelaQueLimita(uso, agora), agora);
}

function ritmoDoMonitor(ritmo, chave, agora = Date.now()) {
  if (!ehObjeto(ritmo) || !chave || ritmo.conta !== chave) return null;
  if (ritmo.janela !== 'cinco' && ritmo.janela !== 'sete') return null;
  if (!Number.isFinite(ritmo.ppPorMinuto) || ritmo.ppPorMinuto < 0) return null;
  if (!Number.isFinite(ritmo.em) || Math.abs(agora - ritmo.em) > VALIDADE_DO_RITMO_DO_MONITOR_MS) return null;
  return ritmo;
}

function projetarFolga(folga, desde, ritmo, agora = Date.now()) {
  if (folga == null || ritmo == null || !desde) return folga;
  return Math.max(0, folga - ritmo * Math.max(0, (agora - desde) / 60000));
}

function renovouDepoisDoMonitor(sonda, monitor, agora = Date.now()) {
  const janela = sonda && sonda.uso && sonda.uso[monitor.janela];
  return Boolean(janela && janela.renovaEm > monitor.usadoEm && janela.renovaEm <= agora);
}

function folgaERitmo(sonda, leituras, monitor, agora = Date.now()) {
  const folga = contas.folgaDe(sonda, agora);
  const leitura = leituraDe(sonda);
  const usoDoMonitor = monitor && Number.isFinite(monitor.usado) && Number.isFinite(monitor.usadoEm)
    && !renovouDepoisDoMonitor(sonda, monitor, agora);
  if (usoDoMonitor && (!leitura || !leitura.em || monitor.usadoEm > leitura.em)) {
    const folgaDoMonitor = Math.max(0, Math.min(100, 100 - monitor.usado));
    const base = folga == null ? folgaDoMonitor : Math.min(folgaDoMonitor, folga);
    return { folga: projetarFolga(base, monitor.usadoEm, monitor.ppPorMinuto, agora), ritmo: monitor.ppPorMinuto, fonte: 'monitor' };
  }
  if (monitor && leitura && monitor.janela === janelaQueLimita(sonda.uso, agora)) {
    return { folga: projetarFolga(folga, leitura.em, monitor.ppPorMinuto, agora), ritmo: monitor.ppPorMinuto, fonte: 'monitor' };
  }
  return { folga, ritmo: ritmoDaConta(leituras, sonda, agora), fonte: 'leituras' };
}

function folgaParaVolta(candidata, saida, agora = Date.now()) {
  if (!saida || candidata.id !== saida.conta || candidata.folga == null) return candidata;
  const leitura = leituraDe(candidata.sonda);
  if (leitura && leitura.em > saida.em) return candidata;
  if (contas.folgaDe(candidata.sonda, agora) > contas.folgaDe(candidata.sonda, saida.em)) return candidata;
  return { ...candidata, folga: null };
}

function deveTrocarAntes(folga, ritmo, cfg) {
  if (folga == null) return false;
  const { margem, preventiva, horizonteMinutos } = cfg.limites;
  if (folga <= margem) return true;
  if (ritmo == null) return folga < preventiva;
  return folga - ritmo * horizonteMinutos <= margem;
}

function alvoPreventivo(folga, ritmo, candidatos, cfg, atual) {
  if (!deveTrocarAntes(folga, ritmo, cfg)) return null;
  const ordem = candidatos.map((c) => c.id);
  const seguras = candidatos.filter(
    (c) => c.id !== atual && !c.esgotada && c.logada && c.folga != null && c.folga > folga && !deveTrocarAntes(c.folga, ritmo, cfg),
  );
  const maisFolgada = (lista) => lista.sort((a, b) => contas.compararContas(a, b, ordem, cfg))[0] || null;
  return maisFolgada(seguras.filter((c) => c.papel === 'rota')) || maisFolgada(seguras.filter((c) => c.papel !== 'rota'));
}

// Sem esta regra, os agentes só saíam de uma conta quando ela quase acabava ou batia o limite. Em 05/11/2026 a Team
// estava em 92% da semana com dois dias até renovar e seguia com os agentes, enquanto a Ultra tinha 90% livres: a
// Team chegaria ao limite no meio de um turno (com os agentes parados e a troca às pressas) e a Ultra terminaria a
// semana com sobra. A troca por equilíbrio leva os agentes para a conta da rota que tem pelo menos
// GANHO_DO_EQUILIBRIO vezes a folga por hora até renovar da atual e pelo menos FOLGA_DO_DESTINO de folga nas duas
// janelas: a troca custa o cache das conversas, e um destino com a de 5h pela metade levaria a uma troca preventiva
// logo depois. Com a preferida, uma conta fixada ou os agentes trocados à mão (`claude-accounts agents use`), quem
// decide é a pessoa ou a regra delas. Fica na rota: a reserva só entra quando a rota acaba, e os agentes que estão nela
// voltam para a rota assim que uma conta da rota tem esse tanto de folga.
const GANHO_DO_EQUILIBRIO = 2;
const FOLGA_DO_DESTINO = 50;
// Uma troca dos agentes custa o cache das conversas, e as leituras de uso mudam pouco de um minuto para o outro.
const INTERVALO_DO_EQUILIBRIO = 15 * 60 * 1000;
const CALMA_DEPOIS_DA_TROCA = 30 * 60 * 1000;

function alvoDoEquilibrio(candidatas, atual, cfg, agora = Date.now()) {
  if (cfg.fixada || cfg.preferida) return null;
  const daVez = candidatas.find((c) => c.id === atual);
  if (!daVez) return null;
  const naReserva = daVez.papel !== 'rota';
  const porHoraAtual = contas.porHoraDe(daVez, agora);
  if (porHoraAtual == null && !naReserva) return null;
  const ordem = candidatas.map((c) => c.id);
  const melhor = candidatas
    .filter((c) => c.id !== atual && c.papel === 'rota' && !c.esgotada && c.logada && contas.confortavel(c, cfg)
      && c.folga >= FOLGA_DO_DESTINO)
    .sort((a, b) => contas.compararContas(a, b, ordem, cfg, agora))[0];
  if (!melhor) return null;
  if (naReserva) return melhor;
  const porHora = contas.porHoraDe(melhor, agora);
  return porHora != null && porHora >= GANHO_DO_EQUILIBRIO * porHoraAtual && porHora > porHoraAtual ? melhor : null;
}

function podeEquilibrar(cfg, estado, agora = Date.now()) {
  if (cfg.fixada || cfg.preferida) return false;
  const manual = estado.escolhaManual;
  // A escolha à mão vale até a próxima troca: depois dela, mesmo que o slot volte para a mesma conta, já não segura.
  if (manual && manual.conta === contaNoSlot(cfg) && manual.em >= (estado.ultimaTroca || 0)) return false;
  if (agora - (estado.ultimaTroca || 0) < CALMA_DEPOIS_DA_TROCA) return false;
  return agora - (estado.ultimaChecagemDoEquilibrio || 0) >= INTERVALO_DO_EQUILIBRIO;
}

// A troca leva junto o login de `~/.claude`, e a conta que sai segue na rota do terminal pela pasta própria. Sem login
// lá, ela sumiria da rota até alguém relogar: aceitável num limite, não numa troca que só otimiza.
function podeSairDoSlot(id, cfg = contas.carregarConfig()) {
  return !contas.usaDirPadrao(id, cfg) || contas.temLoginProprio(id, cfg);
}

async function equilibrar(cfg, lista, estado) {
  if (!lista.some((a) => a.kind === 'background')) return null;
  const agora = Date.now();
  if (!podeEquilibrar(cfg, estado, agora)) return null;
  estado.ultimaChecagemDoEquilibrio = agora;
  const atual = contaNoSlot(cfg);
  if (!atual || !podeSairDoSlot(atual, cfg)) return null;
  const candidatas = (await avaliarParaAgentes(cfg)).map((c) => folgaParaVolta(c, estado.saidaPreventiva));
  const alvo = alvoDoEquilibrio(candidatas, atual, cfg, agora);
  if (!alvo) return null;
  const daVez = candidatas.find((c) => c.id === atual);
  // A conta da vez na reserva pode não ter ritmo medido, e o log não pode derrubar a troca.
  const porHora = (c) => {
    const valor = contas.porHoraDe(c, agora);
    return valor == null ? 'ritmo desconhecido' : `${valor.toFixed(2)} pp/h`;
  };
  contas.log(`agentes: ${atual} com ${porHora(daVez)} até renovar e ${alvo.id} com ${porHora(alvo)}; troca por equilíbrio`);
  try {
    const troca = await trocarSlotSemTrava(alvo.id, 'equilibrio', estado);
    if (troca.mudou) estado.ultimaTroca = Date.now();
    return troca.mudou ? troca : null;
  } catch (e) {
    contas.log(`agentes: troca por equilíbrio para ${alvo.id} falhou: ${e.message}`);
    return null;
  }
}

let donoDaTrava = null;

function travaEhDe(dono) {
  try {
    return fs.readFileSync(path.join(DIR_TRAVA, 'dono'), 'utf8') === dono;
  } catch {
    return false;
  }
}

function renovarTrava() {
  if (!donoDaTrava || !travaEhDe(donoDaTrava)) return;
  const agora = new Date();
  try {
    fs.utimesSync(DIR_TRAVA, agora, agora);
  } catch {}
}

function travaAntiga(dir) {
  try {
    return Date.now() - fs.statSync(dir).mtimeMs > 5 * 60 * 1000;
  } catch {
    return false;
  }
}

function criarTrava() {
  try {
    fs.mkdirSync(DIR_TRAVA);
    return true;
  } catch {
    return false;
  }
}

function tomarTravaAntiga() {
  if (!travaAntiga(DIR_TRAVA)) return false;
  const afastada = `${DIR_TRAVA}.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.renameSync(DIR_TRAVA, afastada);
  } catch {
    return false;
  }
  if (!travaAntiga(afastada)) {
    try {
      fs.renameSync(afastada, DIR_TRAVA);
    } catch {}
    return false;
  }
  fs.rmSync(afastada, { recursive: true, force: true });
  return criarTrava();
}

async function comTrava(fn) {
  fs.mkdirSync(contas.DIR_ESTADO, { recursive: true });
  if (!criarTrava() && !tomarTravaAntiga()) return { acao: 'ocupado' };
  const dono = `${process.pid}:${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(path.join(DIR_TRAVA, 'dono'), dono);
  } catch {
    return { acao: 'ocupado' };
  }
  donoDaTrava = dono;
  try {
    return await fn();
  } finally {
    donoDaTrava = null;
    if (travaEhDe(dono)) fs.rmSync(DIR_TRAVA, { recursive: true, force: true });
  }
}

function impressaoDoLogin(texto) {
  const credencial = credencialDoItem(texto);
  const segredo = credencial && (credencial.refreshToken || credencial.accessToken);
  return segredo ? crypto.createHash('sha256').update(String(segredo)).digest('hex') : null;
}

function mesmoLogin(texto, impressao) {
  return impressao != null && impressaoDoLogin(texto) === impressao;
}

function textoParaDesfazer(noSlot, escrito, anterior) {
  return noSlot === escrito ? anterior : null;
}

function erroDaTroca(mensagem, tipo) {
  return Object.assign(new Error(mensagem), { tipo });
}

async function slotSeAindaFor(impressao) {
  const texto = await lerItem(SERVICO_SLOT);
  if (!texto) throw new Error('there is no login in the agents slot');
  if (!mesmoLogin(texto, impressao)) {
    contas.log('agentes: o login do slot mudou durante a troca; nada foi gravado, fica para a próxima checagem');
    throw erroDaTroca('the agents slot login changed during the switch; nothing was written, the next check retries', 'slot-mudou');
  }
  return texto;
}

async function slotSemMudancaDesde(lido) {
  if ((await lerItem(SERVICO_SLOT)) !== lido) {
    contas.log('agentes: o slot mudou depois de guardar o login que sai; nada foi carregado, fica para a próxima checagem');
    throw erroDaTroca('the agents slot changed during the switch; nothing was loaded, the next check retries', 'slot-mudou');
  }
}

async function slotFicouCom(escrito, chave) {
  const texto = await lerItem(SERVICO_SLOT);
  if (!texto) return false;
  if (mesmoLogin(texto, impressaoDoLogin(escrito))) return true;
  return Boolean(chave) && (await chaveDoToken(texto)) === chave;
}

async function desfazerSlot(escrito, anterior) {
  const texto = textoParaDesfazer(await lerItem(SERVICO_SLOT), escrito, anterior);
  if (texto == null) {
    contas.log('agentes: o slot não tem mais o que esta troca gravou; não desfaz');
    return false;
  }
  return gravarItem(SERVICO_SLOT, texto);
}

function desfazerContaDoSlot(gravada, anterior) {
  try {
    contas.atualizarJson(ARQ_SLOT, (config) =>
      chaveDe(config.oauthAccount) === chaveDe(gravada) ? { ...config, oauthAccount: anterior } : null,
    );
  } catch (e) {
    contas.log(`agentes: não deu para voltar o oauthAccount de ${ARQ_SLOT}: ${e.message}`);
  }
}

async function voltarSlotAntes(escrito, anterior) {
  const noSlot = await lerItem(SERVICO_SLOT);
  const impressao = impressaoDoLogin(noSlot);
  if (impressao && impressao !== impressaoDoLogin(escrito)) {
    contas.log('agentes: o slot já tem outro login; a troca recusada não desfaz');
    return false;
  }
  const texto = noSlot && !impressao ? slotComLogin(noSlot, anterior) : anterior;
  return gravarItem(SERVICO_SLOT, texto);
}

async function conferirSlotGravado(para, destino, escrito, anterior) {
  const noSlot = await lerItem(SERVICO_SLOT);
  const conferido = credencialDoItem(noSlot) ? await conferirLogin(noSlot, destino.chave) : { valido: false, motivo: 'the login left the slot' };
  if (conferido.valido === true && !conferido.vencido) return;
  if (conferido.valido == null) {
    contas.log(`agentes: o slot com ${para} não deu para conferir depois da troca (${conferido.motivo}); a troca segue`);
    return;
  }
  const motivo = conferido.vencido ? 'expired right after the switch' : conferido.motivo;
  const voltou = await voltarSlotAntes(escrito, anterior);
  contas.log(`agentes: o login de ${para} não serviu no slot (${motivo}); ${voltou ? 'o login anterior voltou' : 'o slot não foi desfeito'}`);
  marcarLoginInvalido(para, motivo);
  throw erroDaTroca(`the ${para} agents login did not work in the slot (${motivo}): run claude-accounts login ${para} --agents`, 'login-invalido');
}

async function trocarSlotSemTrava(para, motivo, estado = {}, { provar = true } = {}) {
  const cfg = contas.carregarConfig();
  const atual = await lerItem(SERVICO_SLOT);
  if (!atual) throw new Error('there is no login in the agents slot');
  const impressao = impressaoDoLogin(atual);
  if (!impressao) throw new Error('there is no login in the agents slot');
  const configDoSlot = contas.lerJson(ARQ_SLOT, {}) || {};
  const chaveDeclarada = chaveDe(configDoSlot.oauthAccount);
  const chaveReal = (await chaveDoToken(atual)) || chaveDeclarada;
  const de = contaDaChave(chaveReal, cfg) || (chaveReal === chaveDeclarada ? contaNoSlot(cfg) : null);
  if (de === para) return { de, para, mudou: false };
  if (!de) throw new Error('the login in the agents slot matches no account; leaving it alone');
  const destino = loginGuardado(para);
  if (destino && destino.invalidoEm) {
    throw erroDaTroca(`the ${para} agents login needs a new sign-in: run claude-accounts login ${para} --agents`, 'login-invalido');
  }
  if (destino && motivo !== 'manual' && provaAdiada(destino)) {
    throw erroDaTroca(`the ${para} agents login is expired and its last renewal did not finish; the next check retries`, 'sem-conferencia');
  }
  let textoDestino = destino && (await lerItem(servicoGuardado(para)));
  if (!credencialDoItem(textoDestino)) throw new Error(`${para} has no agents login: run claude-accounts login ${para} --agents`);
  let conferido = await conferirLogin(textoDestino, destino.chave, { folga: FOLGA_DO_ACCESS_TOKEN_MS });
  if (conferido.vencido) {
    if (!provar) {
      throw erroDaTroca(`the ${para} agents login is expired; the background check renews it before a switch`, 'sem-conferencia');
    }
    const prova = await provarLoginGuardado(para, textoDestino, destino);
    if (prova.resultado === 'invalido') {
      marcarLoginInvalido(para, prova.motivo);
      throw erroDaTroca(`the ${para} agents login is expired and did not renew (${prova.motivo}): run claude-accounts login ${para} --agents`, 'login-invalido');
    }
    if (prova.resultado === 'renovado-sem-perfil') {
      throw erroDaTroca(`renewed the ${para} agents login but could not check it (${prova.motivo}); leaving the slot alone`, 'sem-conferencia');
    }
    if (prova.resultado !== 'renovado') {
      marcarProvaAdiada(para, prova.motivo);
      throw erroDaTroca(`could not renew the expired ${para} agents login (${prova.motivo}); leaving the slot alone`, 'sem-conferencia');
    }
    textoDestino = prova.texto;
    conferido = { valido: true, chave: destino.chave };
  }
  if (conferido.valido === false) {
    marcarLoginInvalido(para, conferido.motivo);
    throw erroDaTroca(`the ${para} agents login no longer works (${conferido.motivo}): run claude-accounts login ${para} --agents`, 'login-invalido');
  }
  if (conferido.valido !== true) {
    throw erroDaTroca(`could not check the ${para} agents login (${conferido.motivo}); leaving the slot alone`, 'sem-conferencia');
  }

  const contaDe = chaveReal === chaveDeclarada ? configDoSlot.oauthAccount : (loginGuardado(de) || {}).oauthAccount;
  if (donoDaTrava && !travaEhDe(donoDaTrava)) throw new Error('lost the agents lock; leaving the slot alone');
  renovarTrava();
  const slotAntes = await slotSeAindaFor(impressao);
  const loginDe = loginDoItem(slotAntes);
  if (!loginDe) throw new Error('there is no login in the agents slot');
  if (motivo !== 'auth') {
    if (!(await gravarItem(servicoGuardado(de), loginDe))) throw new Error(`could not keep the ${de} login`);
    contas.escreverJson(arquivoDoLogin(de), { oauthAccount: contaDe || null, chave: chaveReal, guardadoEm: Date.now() });
  }
  const novoSlot = slotComLogin(slotAntes, textoDestino);
  await slotSemMudancaDesde(slotAntes);
  if (!(await gravarItem(SERVICO_SLOT, novoSlot))) {
    if (!(await slotFicouCom(novoSlot, destino.chave))) {
      await desfazerSlot(novoSlot, slotAntes);
      throw new Error(`could not load the ${para} login into the agents slot`);
    }
    contas.log(`agentes: a releitura do slot não bateu, mas o login de ${para} está lá; a troca segue`);
  }
  await conferirSlotGravado(para, destino, novoSlot, slotAntes);
  let contaAnterior = null;
  try {
    contas.atualizarJson(ARQ_SLOT, (config) => {
      contaAnterior = { oauthAccount: config.oauthAccount };
      return { ...config, oauthAccount: destino.oauthAccount };
    });
    if (SLOT_PADRAO) contas.definirPrincipal(para);
  } catch (e) {
    if (contaAnterior) desfazerContaDoSlot(destino.oauthAccount, contaAnterior.oauthAccount);
    await desfazerSlot(novoSlot, slotAntes);
    throw e;
  }
  contas.registrarTroca({ de, para, motivo: `agents ${motivo}` });
  estado.contaRealDoSlot = { impressao: impressaoDoLogin(novoSlot), conta: para, em: Date.now() };
  delete estado.contaDoSlotAvisada;
  if (SLOT_PADRAO && cfg.principal === de) await avisarSemLoginNoTerminal(de, estado);
  return { de, para, mudou: true };
}

async function avisarSemLoginNoTerminal(id, estado) {
  if (await contas.lerCredencial(id)) return false;
  contas.log(`agentes: ${id} saiu de ~/.claude e não tem login próprio em ${contas.dirDaConta(id)}; o terminal só volta a usá-la depois de claude-accounts login ${id}`);
  avisarUmaVez(estado, `sem-login-terminal ${id}`, 'Claude: terminal login missing', `${contas.nomeDaConta(id)} left ~/.claude for the agents. Run claude-accounts login ${id} to keep it in terminal sessions.`);
  return true;
}

function trocarSlot(para, motivo = 'manual') {
  return comTrava(async () => {
    const estado = contas.lerJson(ARQ_ESTADO, {}) || {};
    const troca = await trocarSlotSemTrava(para, motivo, estado);
    if (troca.mudou) estado.ultimaTroca = Date.now();
    // Pedir à mão a conta que já está no slot também é uma escolha, e segura o equilíbrio do mesmo jeito.
    if (motivo === 'manual') estado.escolhaManual = { conta: para, em: Math.max(estado.ultimaTroca || 0, Date.now()) };
    if (troca.mudou || motivo === 'manual') contas.escreverJson(ARQ_ESTADO, estado);
    return troca;
  });
}

async function guardarLoginDoDir(id, dir) {
  const texto = loginDoItem(await lerItem(servicoDoDir(dir)));
  const conta = (contas.lerJson(path.join(dir, '.claude.json'), {}) || {}).oauthAccount;
  if (!texto || !conta) throw new Error('the login did not finish');
  if (!(await gravarItem(servicoGuardado(id), texto))) throw new Error('could not store the agents login');
  contas.escreverJson(arquivoDoLogin(id), { oauthAccount: conta, chave: chaveDe(conta), guardadoEm: Date.now() });
  await apagarItem(servicoDoDir(dir));
  return conta;
}

async function listarAgentes() {
  const r = await rodar(contas.resolverClaude(), ['agents', '--json'], { env: envDoSlot(), timeout: 20000 });
  if (!r.ok) return null;
  try {
    return JSON.parse(r.saida);
  } catch {
    return null;
  }
}

function arquivoDaSessao(agente) {
  const projetos = path.join(DIR_SLOT, 'projects');
  const direto = path.join(projetos, String(agente.cwd || '').replace(/[^a-zA-Z0-9]/g, '-'), `${agente.sessionId}.jsonl`);
  if (fs.existsSync(direto)) return direto;
  try {
    for (const nome of fs.readdirSync(projetos)) {
      const arquivo = path.join(projetos, nome, `${agente.sessionId}.jsonl`);
      if (fs.existsSync(arquivo)) return arquivo;
    }
  } catch {}
  return null;
}

function entradasFinais(arquivo, bytes = 262144) {
  try {
    const fd = fs.openSync(arquivo, 'r');
    const tamanho = fs.fstatSync(fd).size;
    const n = Math.min(tamanho, bytes);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, tamanho - n);
    fs.closeSync(fd);
    return buf
      .toString('utf8')
      .split('\n')
      .map((linha) => {
        try {
          return JSON.parse(linha);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function paradoPelaConta(agente, estado = {}, agora = Date.now()) {
  if (!agente || !agente.sessionId || (agente.kind && agente.kind !== 'background')) return null;
  const arquivo = arquivoDaSessao(agente);
  const ultima = arquivo && entradasFinais(arquivo).reverse().find((e) => e.type === 'assistant');
  const motivo = ultima && ultima.isApiErrorMessage ? MOTIVO_DO_ERRO[ultima.error] : null;
  if (!motivo) return null;
  const quando = Date.parse(ultima.timestamp);
  if (!quando || agora - quando > JANELA_DE_RETOMADA_MS) return null;
  const respawnado = ((estado.respawnados || {})[agente.sessionId]) || 0;
  return {
    id: agente.id,
    sessionId: agente.sessionId,
    nome: agente.name || agente.id,
    motivo,
    quando,
    processoDesde: Math.max(respawnado, agente.startedAt || 0),
    arquivo,
  };
}

function planejar(paradas, estado = {}) {
  const empurrados = estado.empurrados || {};
  const desistidos = estado.desistidos || {};
  const ultimaTroca = estado.ultimaTroca || 0;
  const novas = paradas.filter((p) => empurrados[p.sessionId] !== p.quando && desistidos[p.sessionId] !== p.quando);
  const naContaDaVez = novas.filter((p) => p.quando > ultimaTroca && p.processoDesde >= ultimaTroca);
  const motivo = naContaDaVez.length && naContaDaVez.every((p) => p.motivo === 'auth') ? 'auth' : 'limite';
  return { novas, precisaTrocar: naContaDaVez.length > 0, motivo };
}

const VALIDADE_DO_LOGIN_VIVO_MS = 3600 * 1000;

function recusadoDepoisDeConferidoVivo(vivoAntes, impressao, paradas, agora) {
  if (!vivoAntes || vivoAntes.impressao !== impressao || agora - vivoAntes.em > VALIDADE_DO_LOGIN_VIVO_MS) return false;
  return paradas.some((p) => p.motivo === 'auth' && p.quando > vivoAntes.em && p.processoDesde >= vivoAntes.em);
}

async function situacaoDoLoginNoSlot(estado, paradas, agora = Date.now()) {
  const texto = await lerItem(SERVICO_SLOT);
  const impressao = impressaoDoLogin(texto);
  if (!impressao) return 'morto';
  if (recusadoDepoisDeConferidoVivo(estado.loginVivoApesarDoErro, impressao, paradas, agora)) return 'morto';
  const conferido = await conferirLogin(texto);
  if (conferido.valido === false || conferido.vencido) return 'morto';
  if (conferido.valido !== true) return 'sem-conferencia';
  estado.loginVivoApesarDoErro = { impressao, em: agora };
  return 'vivo';
}

function invalidarLoginGuardadoDeAntes(id, paradas) {
  const guardado = loginGuardado(id);
  const ultimaRecusa = Math.max(...paradas.filter((p) => p.motivo === 'auth').map((p) => p.quando));
  if (guardado && (guardado.guardadoEm || 0) > ultimaRecusa) return false;
  return marcarLoginInvalido(id, 'authentication_failed');
}

function continuacaoChegou(arquivo, desde) {
  return entradasFinais(arquivo, 65536).some((e) => {
    if (e.type !== 'user' || Date.parse(e.timestamp) < desde) return false;
    const conteudo = (e.message || {}).content;
    const texto = Array.isArray(conteudo) ? conteudo.map((c) => (c && c.text) || '').join(' ') : String(conteudo || '');
    return texto.includes('[claude-auto]');
  });
}

async function trabalhando(id) {
  const agente = ((await listarAgentes()) || []).find((a) => a.id === id);
  return Boolean(agente && agente.status && agente.status !== 'idle' && agente.state !== 'blocked');
}

async function retomar(p, estado) {
  const bin = contas.resolverClaude();
  const respawn = await rodar(bin, ['respawn', p.id], { env: envDoSlot(), timeout: 30000 });
  if (!respawn.ok) {
    contas.log(`agentes: respawn de ${p.nome} falhou: ${respawn.erro}`);
    return false;
  }
  estado.respawnados = { ...(estado.respawnados || {}), [p.sessionId]: Date.now() };
  await esperar(3000);
  const python = contas.python3();
  if (!python) {
    contas.log('agentes: sem python3 para retomar os agentes');
    return false;
  }
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    const desde = Date.now() - 1000;
    const continuar = p.motivo === 'auth' ? CONTINUAR_DEPOIS_DO_LOGIN : CONTINUAR;
    await rodar(python, [path.join(__dirname, 'empurrar.py'), bin, p.id, continuar], { env: envDoSlot(), timeout: 45000 });
    for (let i = 0; i < 10; i++) {
      renovarTrava();
      if (continuacaoChegou(p.arquivo, desde) || (await trabalhando(p.id))) {
        contas.log(`agentes: ${p.nome} retomado`);
        return true;
      }
      await esperar(1000);
    }
  }
  contas.log(`agentes: a continuação não chegou a ${p.nome}`);
  return false;
}

function avisarUmaVez(estado, chave, titulo, texto) {
  const avisos = estado.avisos || {};
  if (Date.now() - (avisos[chave] || 0) < 3600 * 1000) return;
  estado.avisos = { ...avisos, [chave]: Date.now() };
  contas.notificar(titulo, texto);
}

function registrarFalhaDeRetomada(estado, p) {
  const anterior = (estado.falhas || {})[p.sessionId];
  const tentativas = anterior && anterior.quando === p.quando ? anterior.tentativas + 1 : 1;
  estado.falhas = { ...(estado.falhas || {}), [p.sessionId]: { quando: p.quando, tentativas } };
  if (tentativas < TENTATIVAS_DE_RETOMADA) return;
  estado.desistidos = { ...(estado.desistidos || {}), [p.sessionId]: p.quando };
  contas.log(`agentes: desistindo de retomar ${p.nome} depois de ${tentativas} tentativas`);
  const causa = p.motivo === 'auth' ? 'a refused login' : 'a limit';
  avisarUmaVez(estado, `retomar ${p.sessionId}`, 'Claude: agent not resumed', `${p.nome} stopped by ${causa} and did not resume; continue it by hand.`);
}

const INTERVALO_DA_VOLTA = 5 * 60 * 1000;

function deveChecarVolta(estado, preferida, agora = Date.now()) {
  if (!preferida) return false;
  if (preferida !== estado.preferidaChecada) return true;
  return agora - (estado.ultimaChecagemDeVolta || 0) >= INTERVALO_DA_VOLTA;
}

const INTERVALO_SEM_ALVO = 5 * 60 * 1000;

function leituraDeAntesDaEscolhaManual(sonda, estado, atual) {
  const manual = estado.escolhaManual;
  if (!manual || manual.conta !== atual || manual.em < (estado.ultimaTroca || 0)) return false;
  const daSonda = (sonda && (sonda.ok ? sonda.verificadoEm : sonda.usoDe)) || 0;
  return daSonda < manual.em;
}

function deveProcurarAlvoPreventivo(estado, atual, agora = Date.now()) {
  const semAlvo = estado.semAlvoPreventivo;
  return !semAlvo || semAlvo.conta !== atual || agora - semAlvo.em >= INTERVALO_SEM_ALVO;
}

async function voltarParaPreferida(cfg, estado) {
  const atual = contaNoSlot(cfg);
  if (!cfg.preferida || cfg.preferida === atual || !loginUtilizavel(loginGuardado(cfg.preferida))) return null;
  if (!deveChecarVolta(estado, cfg.preferida)) return null;
  estado.ultimaChecagemDeVolta = Date.now();
  estado.preferidaChecada = cfg.preferida;
  const candidatas = (await avaliarParaAgentes(cfg)).map((c) => folgaParaVolta(c, estado.saidaPreventiva));
  const preferida = contas.preferidaDeVolta(candidatas, atual, cfg);
  if (!preferida) return null;
  try {
    const troca = await trocarSlotSemTrava(preferida.id, 'preferida', estado);
    if (troca.mudou) estado.ultimaTroca = Date.now();
    return troca;
  } catch (e) {
    contas.log(`agentes: voltar para ${preferida.id} falhou: ${e.message}`);
    return null;
  }
}

async function trocarPreventiva(cfg, lista, estado) {
  if (!lista.some((a) => a.kind === 'background')) return null;
  const atual = contaNoSlot(cfg);
  if (!atual) return null;
  const agora = Date.now();
  const { sonda } = await avaliarUmaParaAgentes(atual);
  estado.leituras = guardarLeitura(estado.leituras, atual, sonda, agora);
  const monitor = ritmoDoMonitor(contas.lerJson(ARQ_RITMO_DO_MONITOR, null), chaveDoSlot(), agora);
  const { folga, ritmo, fonte } = folgaERitmo(sonda, estado.leituras[atual], monitor, agora);
  if (!deveTrocarAntes(folga, ritmo, cfg) || !deveProcurarAlvoPreventivo(estado, atual, agora)) return null;
  if (leituraDeAntesDaEscolhaManual(sonda, estado, atual)) {
    if (!estado.escolhaManual.leituraVelhaAvisada) {
      contas.log(`agentes: folga ${Math.round(folga * 10) / 10}% em ${atual} vem de uma leitura de antes da troca à mão; a preventiva espera uma leitura nova`);
      estado.escolhaManual = { ...estado.escolhaManual, leituraVelhaAvisada: true };
    }
    return null;
  }
  const escolhida = alvoPreventivo(folga, ritmo, await avaliarParaAgentes(cfg), cfg, atual);
  if (!escolhida) {
    estado.semAlvoPreventivo = { conta: atual, em: agora };
    return null;
  }
  const ritmoLido = ritmo == null ? 'desconhecido' : `${ritmo.toFixed(2)} pp/min (${fonte})`;
  contas.log(`agentes: folga ${Math.round(folga * 10) / 10}% em ${atual}, ritmo ${ritmoLido}; troca preventiva para ${escolhida.id}`);
  try {
    const troca = await trocarSlotSemTrava(escolhida.id, 'preventiva', estado);
    if (troca.mudou) {
      estado.ultimaTroca = Date.now();
      estado.saidaPreventiva = { conta: troca.de, em: estado.ultimaTroca };
    }
    return troca;
  } catch (e) {
    contas.log(`agentes: troca preventiva para ${escolhida.id} falhou: ${e.message}`);
    return null;
  }
}

async function migrarOciosos(lista, estado) {
  const ultimaTroca = estado.ultimaTroca || 0;
  if (!ultimaTroca) return [];
  const migrados = [];
  for (const agente of lista) {
    if (agente.kind !== 'background' || !agente.pid || agente.status !== 'idle' || agente.state === 'blocked') continue;
    const desde = Math.max(((estado.respawnados || {})[agente.sessionId]) || 0, agente.startedAt || 0);
    if (desde >= ultimaTroca) continue;
    renovarTrava();
    const r = await rodar(contas.resolverClaude(), ['respawn', agente.id], { env: envDoSlot(), timeout: 30000 });
    if (!r.ok) continue;
    estado.respawnados = { ...(estado.respawnados || {}), [agente.sessionId]: Date.now() };
    migrados.push(agente.name || agente.id);
  }
  if (migrados.length) contas.log(`agentes: reiniciados na conta nova: ${migrados.join(', ')}`);
  return migrados;
}

async function trocarParaAPrimeiraQueServe(candidatos, excluir, motivo, estado, trocar = trocarSlotSemTrava) {
  let restantes = candidatos;
  let semConferencia = null;
  for (;;) {
    const escolhida = contas.decidir(restantes, { excluir });
    if (!escolhida) return semConferencia || { troca: null };
    try {
      return { troca: await trocar(escolhida.id, motivo, estado), escolhida };
    } catch (e) {
      if (e.tipo !== 'login-invalido' && e.tipo !== 'sem-conferencia') return { erro: e, escolhida };
      contas.log(`agentes: ${escolhida.id} fica fora da troca: ${e.message}`);
      if (e.tipo === 'sem-conferencia' && !semConferencia) semConferencia = { erro: e, escolhida };
      restantes = restantes.filter((c) => c.id !== escolhida.id);
    }
  }
}

function contaRealVistaNoSlot() {
  const visto = (contas.lerJson(ARQ_ESTADO, {}) || {}).contaRealDoSlot;
  return visto ? visto.conta : undefined;
}

function contaMostradaNoSlot(cfg) {
  return SLOT_PADRAO ? cfg.principal : contaNoSlot(cfg);
}

// With the ~/.claude login gone, no switch can work: on 14/12/2026 the vigia tried one every 30-45 s for over an hour
// and only logged it. It now waits for the login, says so once in the log and once in a notification.
function registrarSlotSemLogin(estado, cfg, agora = Date.now()) {
  const antes = estado.slotSemLogin || { desde: agora, checagens: 0 };
  const atual = { ...antes, checagens: antes.checagens + 1 };
  if (antes.checagens === 0) contas.log('agentes: o slot dos agentes está sem login; nenhuma troca até o /login numa sessão em ~/.claude');
  if (atual.checagens >= CHECAGENS_SEM_LOGIN_ANTES_DO_AVISO && !atual.avisadoEm) {
    const conta = contaMostradaNoSlot(cfg);
    const quem = conta ? ` as ${contas.nomeDaConta(conta)}` : '';
    contas.notificar('Claude: agents have no login', `The ~/.claude login is gone. Run /login in a session in ~/.claude, signed in${quem}.`);
    contas.log(`agentes: slot sem login há ${atual.checagens} checagens; avisado`);
    atual.avisadoEm = agora;
  }
  estado.slotSemLogin = atual;
}

// A /login in ~/.claude can land on another account than the one the Monitor shows running the agents (the browser
// picks the organization). The vigia reads the slot login's real account whenever that login changes and says so.
// When that account is another one of the queue, the principal follows the token, as an agents' switch does: the
// principal is whoever ~/.claude is logged in as, and its numbers are read with that token. Before this, only a
// notification went out, and from 17/12 to 21/12/2026 the ~/.claude login was the Ultra's while the principal was
// still the Aegro: the usage probe of the "Aegro" read the Ultra's numbers (13%, no 5h window, Ultra badge), and the
// panel swung between those and the Aegro's live numbers (41% in 5h, 9% weekly) as sessions came and went.
const NOVA_CONFERENCIA_DA_CONTA_MS = 5 * 60 * 1000;

async function conferirContaDoSlot(texto, estado, cfg, voltouDoVazio, agora = Date.now()) {
  const conta = await identificarContaDoSlot(texto, estado, cfg, voltouDoVazio, agora);
  await seguirContaDoSlot(conta, estado, cfg);
  return conta;
}

// The principal moves to the queue account whose login really is in ~/.claude. Only with the default slot (with
// CLAUDE_AUTO_SLOT_DIR the principal is not the slot's), only for an account of the queue, and only once the API
// profile said whose the token is. The usage the router kept for the old principal was read with this token and is
// dropped; the old principal keeps its sessions in its own folder when it has a login there, else it is told to log in.
async function seguirContaDoSlot(conta, estado, cfg, slotPadrao = SLOT_PADRAO) {
  const atual = contas.carregarConfig();
  const mostrada = slotPadrao ? atual.principal : null;
  if (!slotPadrao || !conta || conta === mostrada) return false;
  if (![...atual.rota, ...atual.reserva].includes(conta)) return false;
  contas.definirPrincipal(conta);
  contas.esquecerUso(mostrada);
  contas.registrarTroca({ de: mostrada, para: conta, motivo: 'agents login' });
  contas.log(`agentes: o login de ~/.claude é de ${conta}; a principal passa de ${mostrada} para ${conta}`);
  delete estado.contaDoSlotAvisada;
  await avisarSemLoginNoTerminal(mostrada, estado).catch(() => {});
  return true;
}

async function identificarContaDoSlot(texto, estado, cfg, voltouDoVazio, agora = Date.now()) {
  const impressao = impressaoDoLogin(texto);
  const visto = estado.contaRealDoSlot;
  if (visto && visto.impressao === impressao && (visto.conta !== undefined || agora - visto.em < NOVA_CONFERENCIA_DA_CONTA_MS)) return visto.conta;
  if (loginVencido(texto)) return undefined;
  const conferido = await conferirLogin(texto);
  if (conferido.valido !== true) {
    // Uma conferência sem resposta não desfaz o que a anterior provou do mesmo login.
    const deFora = visto && visto.impressao === impressao && visto.foraDaFila;
    estado.contaRealDoSlot = deFora ? { impressao, em: agora, foraDaFila: true } : { impressao, em: agora };
    return undefined;
  }
  const mostrada = contaMostradaNoSlot(cfg);
  let conta = contaDaChave(conferido.chave, cfg);
  if (!conta && principalSemIdentidadeGuardada(cfg) === mostrada) conta = mostrada;
  const deForaAntes = Boolean(visto && visto.foraDaFila);
  estado.contaRealDoSlot = { impressao, conta, em: agora };
  // Conferido pelo token e de nenhuma conta da fila: a principal deixa de ser lida por este login (contas.lerUso), e a
  // leitura guardada dela, feita com ele, sai.
  if (!conta) {
    estado.contaRealDoSlot.foraDaFila = true;
    if (!deForaAntes && SLOT_PADRAO) contas.esquecerUso(contas.carregarConfig().principal);
  }
  const par = `${conta}|${mostrada}`;
  if (conta !== mostrada) {
    // Another queue account in the default slot becomes the principal right after (seguirContaDoSlot), and that
    // switch is the notification: "belongs to X, not Y" would already be wrong when read.
    const segue = SLOT_PADRAO && conta && [...cfg.rota, ...cfg.reserva].includes(conta);
    if (estado.contaDoSlotAvisada !== par && !segue) {
      const nome = conta ? contas.nomeDaConta(conta) : 'an account outside the queue';
      const deQuem = mostrada ? `, not ${contas.nomeDaConta(mostrada)}` : '';
      contas.log(`agentes: o login do slot é de ${conta || 'uma conta fora da fila'}, mas o Monitor mostra ${mostrada} com os agentes`);
      contas.notificar('Claude: agents login is another account', `The ~/.claude login belongs to ${nome}${deQuem}.`);
    }
    estado.contaDoSlotAvisada = par;
    return conta;
  }
  delete estado.contaDoSlotAvisada;
  if (voltouDoVazio) {
    contas.notificar('Claude: agents login is back', `The agents run on ${contas.nomeDaConta(conta)}.`);
  }
  return conta;
}

async function vigiar() {
  let cfg = contas.carregarConfig();
  if (cfg.ativo === false) return { acao: 'desligado' };
  return comTrava(async () => {
    const lista = await listarAgentes();
    if (!lista) return { acao: 'sem-agentes' };
    const estado = contas.lerJson(ARQ_ESTADO, {}) || {};
    const { texto: textoDoSlot, faltando } = await lerItemComStatus(SERVICO_SLOT);
    if (!textoDoSlot && !faltando) {
      contas.log('agentes: o Keychain não respondeu à leitura do slot; fica para a próxima checagem');
      return { acao: 'sem-leitura-do-slot', agentes: lista.length };
    }
    if (!impressaoDoLogin(textoDoSlot)) {
      registrarSlotSemLogin(estado, cfg);
      contas.escreverJson(ARQ_ESTADO, estado);
      return { acao: 'sem-login-no-slot', agentes: lista.length };
    }
    const voltouDoVazio = Boolean(estado.slotSemLogin);
    if (voltouDoVazio) {
      contas.log('agentes: o slot dos agentes voltou a ter login');
      delete estado.slotSemLogin;
    }
    await conferirContaDoSlot(textoDoSlot, estado, cfg, voltouDoVazio);
    // The check may have moved the principal to the account really in the slot: the rest of the pass plans with it.
    cfg = contas.carregarConfig();
    const paradas = lista.map((agente) => paradoPelaConta(agente, estado)).filter(Boolean);
    const { novas, precisaTrocar, motivo } = planejar(paradas, estado);

    let troca = null;
    if (!novas.length) {
      troca =
        (await voltarParaPreferida(cfg, estado)) ||
        (await trocarPreventiva(cfg, lista, estado)) ||
        (await equilibrar(cfg, lista, estado));
      const migrados = await migrarOciosos(lista, estado);
      contas.escreverJson(ARQ_ESTADO, estado);
      return { acao: troca || migrados.length ? 'migrou' : 'nada', agentes: lista.length, troca, migrados };
    }
    let trocar = precisaTrocar;
    if (precisaTrocar && motivo === 'auth') {
      const situacao = await situacaoDoLoginNoSlot(estado, novas);
      if (situacao === 'sem-conferencia') {
        avisarUmaVez(estado, 'login-sem-conferencia', 'Claude: agents login refused', 'The agents were refused a login and the check of the ~/.claude login did not answer. If it lasts, run /login in a session in ~/.claude.');
        contas.escreverJson(ARQ_ESTADO, estado);
        contas.log('agentes: parados por login recusado e o perfil não respondeu; fica para a próxima checagem');
        return { acao: 'adiada', parados: novas.map((p) => p.nome), erro: 'could not check the agents slot login' };
      }
      if (situacao === 'vivo') contas.log('agentes: parados por login recusado, mas o login do slot responde; só retoma');
      trocar = situacao === 'morto';
    }
    if (trocar) {
      const titulo = motivo === 'auth' ? 'Claude: agents login expired' : 'Claude: agents hit the limit';
      const causa = motivo === 'auth' ? 'login recusado' : 'limite';
      const de = await contaRealNoSlot(cfg);
      if (de && motivo === 'limite') contas.marcarEsgotada(de, null, 'limite');
      const candidatos = (await avaliarParaAgentes(cfg)).filter((c) => c.id !== de);
      const r = await trocarParaAPrimeiraQueServe(candidatos, de ? [de] : [], motivo, estado);
      if (r.erro && r.erro.tipo === 'slot-mudou') {
        contas.escreverJson(ARQ_ESTADO, estado);
        return { acao: 'adiada', parados: novas.map((p) => p.nome), erro: r.erro.message };
      }
      if (r.erro) {
        avisarUmaVez(estado, 'troca-falhou', titulo, `Could not switch the agents login: ${r.erro.message}`);
        contas.escreverJson(ARQ_ESTADO, estado);
        contas.log(`agentes: trocar para ${r.escolhida.id} falhou: ${r.erro.message}`);
        return { acao: 'troca-falhou', parados: novas.map((p) => p.nome), erro: r.erro.message };
      }
      if (!r.troca) {
        const conserto = motivo === 'auth' ? ' Run /login in a session in ~/.claude to bring them back.' : '';
        avisarUmaVez(estado, 'sem-conta', titulo, `No other account with headroom has an agents login.${conserto}`);
        contas.escreverJson(ARQ_ESTADO, estado);
        contas.log(`agentes: ${novas.length} parados por ${causa} e nenhuma outra conta pronta`);
        return { acao: 'sem-conta', parados: novas.map((p) => p.nome) };
      }
      troca = r.troca;
      if (motivo === 'auth' && troca.mudou) invalidarLoginGuardadoDeAntes(troca.de, novas);
      estado.ultimaTroca = Date.now();
      delete estado.loginVivoApesarDoErro;
      contas.escreverJson(ARQ_ESTADO, estado);
    }

    const retomados = [];
    for (const p of novas) {
      if (await retomar(p, estado)) {
        estado.empurrados = { ...(estado.empurrados || {}), [p.sessionId]: p.quando };
        retomados.push(p.nome);
      } else {
        registrarFalhaDeRetomada(estado, p);
      }
      contas.escreverJson(ARQ_ESTADO, estado);
    }
    if (retomados.length) {
      contas.notificar('Claude: agents resumed', `${retomados.length} on ${contas.nomeDaConta(contaNoSlot())}`);
    }
    const migrados = await migrarOciosos(lista, estado);
    contas.escreverJson(ARQ_ESTADO, estado);
    return { acao: 'retomou', troca, retomados, migrados };
  });
}

async function comTravaEsperando(fn, { prazoMs = 15000, intervaloMs = 250 } = {}) {
  const limite = Date.now() + prazoMs;
  for (;;) {
    const r = await comTrava(fn);
    if (!(r && r.acao === 'ocupado')) return r;
    if (Date.now() >= limite) {
      contas.log('agentes: a trava do slot seguiu ocupada; abrindo sem trocar');
      return r;
    }
    await esperar(intervaloMs);
  }
}

async function prepararSlot({ prazoDaAvaliacaoMs = 8000, prazoDaTravaMs = 15000 } = {}) {
  const cfg = contas.carregarConfig();
  if (cfg.ativo === false) return null;
  return comTravaEsperando(async () => {
    const atual = contaNoSlot(cfg);
    const prontas = await Promise.race([avaliarParaAgentes(cfg), esperar(prazoDaAvaliacaoMs).then(() => null)]);
    if (!prontas) {
      contas.log('agentes: avaliação das contas passou do prazo; abrindo sem trocar');
      return null;
    }
    const estado = contas.lerJson(ARQ_ESTADO, {}) || {};
    const noSlot = prontas.find((c) => c.id === atual);
    const sair = Boolean(noSlot && (noSlot.esgotada || noSlot.folga === 0));
    const paraVolta = prontas.map((c) => folgaParaVolta(c, estado.saidaPreventiva));
    const agora = Date.now();
    let motivo = 'ao abrir';
    let escolhida = sair ? contas.decidir(prontas, { excluir: [atual] }) : contas.preferidaDeVolta(paraVolta, atual, cfg);
    if (!escolhida && !sair && podeEquilibrar(cfg, estado, agora) && podeSairDoSlot(atual, cfg)) {
      // Gravada antes da troca: se ela falhar, a próxima abertura não tenta de novo antes do intervalo.
      estado.ultimaChecagemDoEquilibrio = agora;
      contas.escreverJson(ARQ_ESTADO, estado);
      escolhida = alvoDoEquilibrio(paraVolta, atual, cfg, agora);
      motivo = 'equilibrio';
    }
    if (!escolhida || escolhida.id === atual) return null;
    // Opening a session does not wait for a CLI renewal: an expired stored login is proven by the background check.
    const troca = await trocarSlotSemTrava(escolhida.id, motivo, estado, { provar: false });
    // Só uma troca de verdade conta: uma tentativa que não mudou nada não pode encerrar a escolha à mão nem a calma.
    if (troca.mudou) estado.ultimaTroca = Date.now();
    contas.escreverJson(ARQ_ESTADO, estado);
    return troca;
  }, { prazoMs: prazoDaTravaMs });
}

module.exports = {
  CONTINUAR,
  CONTINUAR_DEPOIS_DO_LOGIN,
  DIR_SLOT,
  contaNoSlot,
  contaRealNoSlot,
  prontaParaAgentes,
  loginGuardado,
  loginUtilizavel,
  provaAdiada,
  contaRealVistaNoSlot,
  seguirContaDoSlot,
  provarLoginGuardado,
  loginVencido,
  conferirLogin,
  resultadoDoPerfil,
  loginDoItem,
  slotComLogin,
  impressaoDoLogin,
  mesmoLogin,
  textoParaDesfazer,
  trocarSlot,
  trocarParaAPrimeiraQueServe,
  guardarLoginDoDir,
  apagarItem,
  servicoDoDir,
  envDoSlot,
  listarAgentes,
  paradoPelaConta,
  planejar,
  situacaoDoLoginNoSlot,
  guardarLeitura,
  ritmoDeUso,
  ritmoDaConta,
  ritmoDoMonitor,
  projetarFolga,
  folgaERitmo,
  folgaParaVolta,
  deveTrocarAntes,
  alvoPreventivo,
  alvoDoEquilibrio,
  podeEquilibrar,
  podeSairDoSlot,
  GANHO_DO_EQUILIBRIO,
  FOLGA_DO_DESTINO,
  janelaQueLimita,
  vigiar,
  prepararSlot,
  linhaDoSecurity,
  modoDeGravacao,
  SERVICO_SLOT,
  comTravaEsperando,
  deveChecarVolta,
  deveProcurarAlvoPreventivo,
  leituraDeAntesDaEscolhaManual,
  trocarPreventiva,
};
