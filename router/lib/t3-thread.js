'use strict';

const fs = require('fs');
const path = require('path');
const contas = require('./contas');

const VERSAO = 1;
const IDADE_MAXIMA_MS = 60 * 24 * 3600 * 1000;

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

class PublicadorDeThread {
  constructor(threadId, { pid = process.pid } = {}) {
    this.threadId = threadId;
    this.pid = pid;
    this.registro = null;
    this.limpou = false;
  }

  atualizar({ conta, sessao = null }, agora = Date.now()) {
    if (!conta) return;
    const anterior = this.registro;
    if (anterior && anterior.conta === conta && anterior.sessao === sessao) return;
    try {
      if (!this.limpou) {
        this.limpou = true;
        limparAntigos(agora);
      }
      const mudouDeConta = !anterior || anterior.conta !== conta;
      let identidade = null;
      if (mudouDeConta) {
        const cfg = contas.carregarConfig();
        identidade = { nome: contas.nomeDaConta(conta, cfg), ...contas.identidade(conta, cfg) };
      }
      this.registro = {
        versao: VERSAO,
        thread: this.threadId,
        conta,
        nome: identidade ? identidade.nome : anterior.nome,
        email: identidade ? identidade.email : anterior.email,
        chave: identidade ? identidade.chave : anterior.chave,
        sessao,
        desde: mudouDeConta ? agora : anterior.desde,
        em: agora,
        fim: null,
        pid: this.pid,
      };
      contas.escreverJson(arquivoDaThread(this.threadId), this.registro);
    } catch (e) {
      contas.log(`t3: gravar a conta da thread ${this.threadId} falhou: ${e.message}`);
    }
  }

  encerrar(agora = Date.now()) {
    if (!this.registro || this.registro.fim !== null) return;
    try {
      this.registro = { ...this.registro, em: agora, fim: agora };
      contas.escreverJson(arquivoDaThread(this.threadId), this.registro);
    } catch {}
  }
}

function publicadorDaThreadAtual(env = process.env) {
  const thread = (env.T3CODE_THREAD_ID || '').trim();
  return thread ? new PublicadorDeThread(thread) : null;
}

module.exports = { PublicadorDeThread, publicadorDaThreadAtual, arquivoDaThread, dirDasThreads, VERSAO };
