'use strict';

const fs = require('fs');
const path = require('path');
const contas = require('./contas');

const VERSAO = 1;
const IDADE_MAXIMA_MS = 60 * 24 * 3600 * 1000;
const MARCA_DA_THREAD = 'CLAUDE_AUTO_THREAD_T3';

function dirDasThreads() {
  return path.join(contas.DIR_ESTADO, 't3-threads');
}

function arquivoDaThread(threadId) {
  return path.join(dirDasThreads(), `${String(threadId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

function limparAntigos(agora) {
  let nomes = [];
  try {
    nomes = fs.readdirSync(dirDasThreads());
  } catch {
    return;
  }
  for (const nome of nomes) {
    if (!nome.endsWith('.json')) continue;
    const arquivo = path.join(dirDasThreads(), nome);
    try {
      if (agora - fs.statSync(arquivo).mtimeMs > IDADE_MAXIMA_MS) fs.unlinkSync(arquivo);
    } catch {}
  }
}

function identidadeDaSessao(conta, cfg, dir) {
  const login = dir ? contas.loginDaPasta(dir) : null;
  const { email, chave } = login && login.chave ? login : contas.identidade(conta, cfg);
  return { email, chave };
}

class PublicadorDeThread {
  constructor(threadId, { pid = process.pid } = {}) {
    this.threadId = threadId;
    this.pid = pid;
    this.registro = null;
    this.limpou = false;
  }

  marcar(env) {
    env[MARCA_DA_THREAD] = this.threadId;
    return env;
  }

  donoNoDisco() {
    const registro = contas.lerJson(arquivoDaThread(this.threadId), null);
    return registro ? registro.pid : null;
  }

  atualizar({ conta, sessao = null, dir = null, saindo = false }, agora = Date.now()) {
    if (!conta) return;
    try {
      const dono = this.donoNoDisco();
      if (saindo && dono !== null && dono !== this.pid) return;
      if (!this.limpou) {
        this.limpou = true;
        limparAntigos(agora);
      }
      const cfg = contas.carregarConfig();
      const { email, chave } = identidadeDaSessao(conta, cfg, dir);
      const anterior = this.registro;
      const mudouDeConta = !anterior || anterior.conta !== conta;
      if (dono === this.pid && !mudouDeConta && anterior.sessao === sessao && anterior.email === email && anterior.chave === chave) return;
      const registro = {
        versao: VERSAO,
        thread: this.threadId,
        conta,
        nome: contas.nomeDaConta(conta, cfg),
        email,
        chave,
        sessao,
        desde: mudouDeConta ? agora : anterior.desde,
        em: agora,
        fim: null,
        pid: this.pid,
      };
      contas.escreverJson(arquivoDaThread(this.threadId), registro);
      this.registro = registro;
    } catch (e) {
      contas.log(`t3: gravar a conta da thread ${this.threadId} falhou: ${e.message}`);
    }
  }

  encerrar(agora = Date.now()) {
    if (!this.registro || this.registro.fim !== null) return;
    try {
      if (this.donoNoDisco() !== this.pid) return;
      const registro = { ...this.registro, em: agora, fim: agora };
      contas.escreverJson(arquivoDaThread(this.threadId), registro);
      this.registro = registro;
    } catch {}
  }
}

function publicadorDaThreadAtual(env = process.env) {
  const thread = (env.T3CODE_THREAD_ID || '').trim();
  return thread && env[MARCA_DA_THREAD] !== thread ? new PublicadorDeThread(thread) : null;
}

module.exports = { PublicadorDeThread, publicadorDaThreadAtual, arquivoDaThread, dirDasThreads, MARCA_DA_THREAD, VERSAO };
