'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync, spawn, spawnSync } = require('child_process');

const HOME = os.homedir();
const CONTA_KEYCHAIN = process.env.USER || os.userInfo().username;
const PRINCIPAL_PADRAO = 'principal';
const DIR_PRINCIPAL = path.join(HOME, '.claude');
const ARQ_CONFIG_PRINCIPAL = path.join(HOME, '.claude.json');
const DIR_CONTAS = process.env.CLAUDE_AUTO_HOME || path.join(HOME, '.claude-accounts');
const DIR_ESTADO = path.join(DIR_CONTAS, '.estado');
const ARQ_CONFIG = path.join(DIR_CONTAS, 'config.json');
const ARQ_USO = path.join(DIR_ESTADO, 'uso.json');
const ARQ_ESGOTADAS = path.join(DIR_ESTADO, 'esgotadas.json');
const ARQ_TROCAS = path.join(DIR_ESTADO, 'trocas.jsonl');
const ARQ_LOG = path.join(DIR_ESTADO, 'claude-auto.log');
const DIR_AO_VIVO = path.join(DIR_ESTADO, 'ao-vivo');
const URL_USO = 'https://api.anthropic.com/api/oauth/usage';
const ARQ_CONSENTIMENTO = 'remote-settings-consent.json';

const COMPARTILHADOS = [
  'settings.json', 'CLAUDE.md', 'AGENTS.md', 'keybindings.json', 'statusline-command.sh', 'history.jsonl',
  'hooks', 'skills', 'plugins', 'agents', 'commands', 'output-styles', 'themes', 'projects',
  'file-history', 'tasks', 'todos', 'plans', 'paste-cache', 'session-env', 'skill-suggest',
];
const DIRS_GARANTIDOS = new Set([
  'hooks', 'skills', 'plugins', 'agents', 'commands', 'projects', 'file-history', 'tasks', 'todos', 'plans',
  'paste-cache', 'session-env',
]);

const CHAVES_CONFIG = [
  'mcpServers', 'hasCompletedOnboarding', 'lastOnboardingVersion', 'theme', 'autoUpdates', 'installMethod',
  'autoUpdatesProtectedForNative', 'bypassPermissionsModeAccepted', 'hasSeenAutoModeEntryWarning',
  'hasResetAutoModeOptInForDefaultOffer', 'optionAsMetaKeyInstalled', 'editorMode', 'verbose',
  'preferredNotifChannel', 'autoCompactEnabled', 'diffTool', 'hasSeenTasksHint', 'claudeInChromeDefaultEnabled',
  'officialMarketplaceAutoInstallAttempted', 'officialMarketplaceAutoInstalled',
];
const CHAVES_PROJETO = [
  'hasTrustDialogAccepted', 'allowedTools', 'mcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers',
  'disabledMcpServers', 'enabledMcpServers', 'hasCompletedProjectOnboarding', 'projectOnboardingSeenCount',
  'mcpContextUris', 'ignorePatterns', 'hasClaudeMdExternalIncludesApproved', 'hasClaudeMdExternalIncludesWarningShown',
];

const TRAVA_DE_ARQUIVO_VELHA_MS = 10000;
const PRAZO_DA_TRAVA_DE_ARQUIVO_MS = 5000;

const CONFIG_PADRAO = {
  principal: PRINCIPAL_PADRAO,
  reserva: [],
  limites: { reserva: 3, preventiva: 5, voltar: 20, horizonteMinutos: 2, margem: 2 },
  ativo: true,
  cacheUsoSegundos: 60,
  notificar: true,
};

function garantirUsuario(env) {
  if (!env.USER) env.USER = CONTA_KEYCHAIN;
  if (!env.LOGNAME) env.LOGNAME = CONTA_KEYCHAIN;
  return env;
}

garantirUsuario(process.env);

function lerJson(arquivo, padrao) {
  try {
    return JSON.parse(fs.readFileSync(arquivo, 'utf8'));
  } catch {
    return padrao;
  }
}

function escreverJson(arquivo, dados) {
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const tmp = `${arquivo}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(dados, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, arquivo);
}

function dormir(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function inodeDaTravaVelha(dir, agora = Date.now()) {
  try {
    const info = fs.statSync(dir);
    return agora - info.mtimeMs > TRAVA_DE_ARQUIVO_VELHA_MS ? info.ino : null;
  } catch {
    return null;
  }
}

function marcarTomada(tomada) {
  for (let tentativa = 0; tentativa < 2; tentativa += 1) {
    try {
      fs.mkdirSync(tomada);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST' || inodeDaTravaVelha(tomada) == null) return false;
      try {
        fs.rmdirSync(tomada);
      } catch {}
    }
  }
  return false;
}

function soltarTravaDeArquivo(dir, dono) {
  try {
    if (fs.statSync(dir).ino !== dono) return;
    try {
      fs.rmdirSync(dir);
    } catch (e) {
      if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') return;
      const tomada = path.join(dir, 'tomada');
      // Tomada fresca é de um tomador vivo que já conferiu o inode desta trava: ela fica para ele terminar,
      // senão um terceiro pegaria uma trava nova que esse tomador renomearia em seguida.
      if (inodeDaTravaVelha(tomada) == null) return;
      fs.rmdirSync(tomada);
      fs.rmdirSync(dir);
    }
  } catch {}
}

function tomarTravaDeArquivo(dir) {
  try {
    fs.mkdirSync(dir);
    return fs.statSync(dir).ino;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const velha = inodeDaTravaVelha(dir);
  if (velha == null) return null;
  const tomada = path.join(dir, 'tomada');
  if (!marcarTomada(tomada)) return null;
  let inode = null;
  try {
    inode = fs.statSync(dir).ino;
  } catch {}
  if (inode !== velha) {
    try {
      fs.rmdirSync(tomada);
    } catch {}
    return null;
  }
  const afastada = `${dir}.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.renameSync(dir, afastada);
  } catch {
    return null;
  }
  fs.rmSync(afastada, { recursive: true, force: true });
  return null;
}

function comTravaDeArquivo(arquivo, fn, { prazoMs = PRAZO_DA_TRAVA_DE_ARQUIVO_MS } = {}) {
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const dir = `${arquivo}.lock`;
  const limite = Date.now() + prazoMs;
  let dono = tomarTravaDeArquivo(dir);
  while (dono == null) {
    if (Date.now() >= limite) throw new Error(`${arquivo} is being changed by another process; try again`);
    dormir(50);
    dono = tomarTravaDeArquivo(dir);
  }
  try {
    return fn();
  } finally {
    soltarTravaDeArquivo(dir, dono);
  }
}

function atualizarJson(arquivo, mudar, opcoes) {
  return comTravaDeArquivo(
    arquivo,
    () => {
      const atual = fs.existsSync(arquivo) ? lerJson(arquivo, null) : {};
      if (!atual || typeof atual !== 'object' || Array.isArray(atual)) {
        throw new Error(`${arquivo} is not valid JSON; fix it before changing accounts`);
      }
      const novo = mudar(atual);
      if (novo) escreverJson(arquivo, novo);
      return novo;
    },
    opcoes,
  );
}

function atualizarConfig(mudar) {
  return atualizarJson(ARQ_CONFIG, (salvo) => mudar(salvo, normalizarConfig(salvo)));
}

function carregarConfig() {
  return normalizarConfig(lerJson(ARQ_CONFIG, {}));
}

function normalizarConfig(lido) {
  const salvo = lido && typeof lido === 'object' && !Array.isArray(lido) ? lido : {};
  const principal = salvo.principal || PRINCIPAL_PADRAO;
  const cfg = {
    ...CONFIG_PADRAO,
    ...salvo,
    principal,
    contas: { [principal]: { nome: principal === PRINCIPAL_PADRAO ? 'Principal' : principal }, ...(salvo.contas || {}) },
    limites: { ...CONFIG_PADRAO.limites, ...(salvo.limites || {}) },
  };
  cfg.rota = (cfg.rota || []).filter((id) => cfg.contas[id]);
  if (!cfg.rota.length) cfg.rota = [principal];
  cfg.reserva = (cfg.reserva || []).filter((id) => cfg.contas[id] && !cfg.rota.includes(id));
  if (cfg.fixada && !cfg.rota.includes(cfg.fixada) && !cfg.reserva.includes(cfg.fixada)) delete cfg.fixada;
  return cfg;
}

function definirPrincipal(id) {
  atualizarConfig((salvo, atual) =>
    atual.principal === id ? null : { ...salvo, principal: id, contas: atual.contas, rota: atual.rota },
  );
}

function expandir(p) {
  return p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p;
}

function dirDaConta(id, cfg = carregarConfig()) {
  const conta = cfg.contas[id] || {};
  if (conta.dir) return path.resolve(expandir(conta.dir));
  return id === cfg.principal ? DIR_PRINCIPAL : path.join(DIR_CONTAS, id);
}

function usaDirPadrao(id, cfg = carregarConfig()) {
  return id === cfg.principal && !(cfg.contas[id] || {}).dir;
}

function arquivoConfigDaConta(id, cfg = carregarConfig()) {
  return usaDirPadrao(id, cfg) ? ARQ_CONFIG_PRINCIPAL : path.join(dirDaConta(id, cfg), '.claude.json');
}

function nomeDaConta(id, cfg = carregarConfig()) {
  return (cfg.contas[id] && cfg.contas[id].nome) || id;
}

function envDaConta(id, base = process.env, cfg = carregarConfig()) {
  const env = { ...base, CLAUDE_AUTO_CONTA: id };
  if (usaDirPadrao(id, cfg)) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = dirDaConta(id, cfg);
  return env;
}

// A pasta própria de uma conta (~/.claude-accounts/<id>), mesmo quando ela é a do ~/.claude agora.
function dirPropria(id, cfg = carregarConfig()) {
  const conta = cfg.contas[id] || {};
  return conta.dir ? path.resolve(expandir(conta.dir)) : path.join(DIR_CONTAS, id);
}

// A resposta do Keychain por pasta própria, guardada por alguns minutos no processo (o proxy de uma sessão). O
// `security` roda síncrono no event loop do proxy, que nesse tempo não encaminha nada entre o VS Code e o filho; sem
// guardar, ele rodaria em toda abertura e em toda troca. O prazo curto vale para os dois valores: um logout (o `true`
// guardado) e um login feito depois (o `false`) aparecem na consulta seguinte ao prazo.
const PRAZO_DO_LOGIN_PROPRIO_MS = 5 * 60 * 1000;
const loginProprioPorDir = new Map();

// Se a conta tem login na pasta própria (o item do Keychain existe; o valor não é lido). Um Keychain que não
// responde em 2 s conta como sem login (a sessão fica no ~/.claude, como antes) e não é guardado: a próxima
// consulta tenta de novo. `fresco` ignora a resposta guardada, para quem vai reabrir a sessão por causa dela.
function temLoginProprio(id, cfg = carregarConfig(), { fresco = false } = {}) {
  const dir = dirPropria(id, cfg);
  if (process.platform !== 'darwin') return fs.existsSync(path.join(dir, '.credentials.json'));
  const guardado = loginProprioPorDir.get(dir);
  if (!fresco && guardado && Date.now() - guardado.em < PRAZO_DO_LOGIN_PROPRIO_MS) return guardado.tem;
  const r = spawnSync('security', ['find-generic-password', '-a', CONTA_KEYCHAIN, '-s', servicoDoDir(dir)], { stdio: 'ignore', timeout: 2000 });
  if (r.error || r.signal) return false;
  loginProprioPorDir.set(dir, { tem: r.status === 0, em: Date.now() });
  return r.status === 0;
}

function esquecerLoginProprio() {
  loginProprioPorDir.clear();
}

// O ambiente de uma sessão de stream (VS Code, T3). Ela abre na pasta própria da conta sempre que ali há login,
// mesmo quando a conta é a do ~/.claude: a troca dos agentes troca o login do ~/.claude, e uma sessão aberta lá
// relê o Keychain e passa a gastar a conta que entrou, com o nome da que saiu (09/10: sessões da Max gastando a
// Squad Compare). Sem login próprio, fica no ~/.claude, como antes. Com o login de outra conta na pasta própria,
// também: abrir lá gastaria a outra com o nome desta.
function envDaSessao(id, base = process.env, cfg = carregarConfig()) {
  if (!usaDirPadrao(id, cfg) || !temLoginProprio(id, cfg)) return envDaConta(id, base, cfg);
  const outra = loginProprioDeOutraConta(id, cfg);
  if (outra) {
    avisarLoginProprioDeOutraConta(id, outra, cfg);
    return envDaConta(id, base, cfg);
  }
  return { ...base, CLAUDE_AUTO_CONTA: id, CLAUDE_CONFIG_DIR: dirPropria(id, cfg) };
}

// O login que o Claude Code anotou numa pasta (o `oauthAccount` do .claude.json dela, gravado no login). O do
// ~/.claude mora fora dele, no ~/.claude.json.
function loginDaPasta(dir) {
  const resolvida = path.resolve(dir);
  const arquivo = resolvida === path.resolve(DIR_PRINCIPAL) ? ARQ_CONFIG_PRINCIPAL : path.join(resolvida, '.claude.json');
  const conta = (lerJson(arquivo, {}) || {}).oauthAccount || null;
  const login = { email: (conta && conta.emailAddress) || null, organizacao: (conta && conta.organizationName) || null };
  return { ...login, chave: chaveDaConta(conta), conta };
}

// "e-mail, organização" de um login, para as mensagens; sem nenhum dos dois, a chave.
function rotuloDoLoginDaPasta(login) {
  return [login.email, login.organizacao].filter(Boolean).join(', ') || login.chave || null;
}

// As contas da fila (rota e reserva) além de `id`: só elas contam como "outra conta" para um login. Uma conta que
// saiu da fila e ficou em `contas` não recebe sessão, então um login igual ao dela não atrapalha ninguém.
function outrasDaFila(id, cfg) {
  return [...new Set([...cfg.rota, ...cfg.reserva])].filter((outro) => outro !== id);
}

// Por que o login que acabou de entrar na pasta `dir` não serve para a conta `id`, ou null quando serve: ele é o de
// outra conta da fila (trocar entre as duas não mudaria nada, e os números de uma apareceriam como da outra), ou,
// na pasta própria da conta do ~/.claude, não é o login dela.
function conflitoDoLogin(id, dir, cfg = carregarConfig(), esperada = null) {
  const login = loginDaPasta(dir);
  if (!login.chave) return null;
  const onde = rotuloDoLoginDaPasta(login);
  const outra = outrasDaFila(id, cfg).find((outro) => chavesDaConta(outro, cfg).includes(login.chave));
  if (outra) return { login, outra, esperada, texto: `this sign-in went to ${onde}, which is ${nomeDaConta(outra, cfg)} (${outra})` };
  if (usaDirPadrao(id, cfg) && path.resolve(dir) === path.resolve(dirPropria(id, cfg))) {
    const daPrincipal = identidade(id, cfg);
    if (daPrincipal.chave && daPrincipal.chave !== login.chave) {
      const dela = rotuloDoLoginDaPasta(daPrincipal);
      const conta = { emailAddress: daPrincipal.email, organizationName: daPrincipal.organizacao };
      return { login, outra: null, esperada: { chave: daPrincipal.chave, rotulo: dela, conta }, texto: `this sign-in went to ${onde}, but ${id} is ${dela} in ~/.claude` };
    }
  }
  // A conta já tinha um login conhecido e este entrou em outra organização (fora da fila): o mesmo e-mail em duas
  // organizações passa pelo login sem aviso, e a conta seguiria com o nome de uma e os números da outra.
  if (esperada && esperada.chave !== login.chave) {
    return { login, outra: null, esperada, texto: `this sign-in went to ${onde}, but ${id} is ${esperada.rotulo || esperada.chave}` };
  }
  return null;
}

// O login da pasta própria quando ele não é o da conta, ou null. O mesmo e-mail em duas organizações (a Team da
// empresa e a Max pessoal) passa pelo login sem aviso: o navegador já logado escolhe a organização dele, e a pasta
// própria da principal ficou na Max por uma semana (09–16/10), com as sessões gastando a Max e os números ao vivo
// dela aparecendo como da principal. A conta do ~/.claude é quem está lá; fora dele, a que já esteve lá é o login que
// a troca dos agentes guardou ao tirá-la. Pasta ou conta sem login legível não prova nada.
function loginProprioDeOutraConta(id, cfg = carregarConfig()) {
  const propria = loginDaPasta(dirPropria(id, cfg));
  const esperada = usaDirPadrao(id, cfg) ? identidade(id, cfg).chave : chaveDaConta(loginGuardadoDaConta(id));
  return propria.chave && esperada && propria.chave !== esperada ? propria : null;
}

// O login que a conta deve ter quando alguém a autoriza de novo, lido ANTES do login (que regrava a pasta): o que a
// troca dos agentes guardou para ela, conferido pelo token quando ela saiu do ~/.claude (mesmo marcado como sem
// validade: a chave ainda diz de quem é); sem ele, o da pasta, desde que não seja o de outra conta da fila (a pasta
// com o login trocado não ensina nada). Conta nova, sem login nenhum, não tem o que esperar.
function loginEsperadoDaConta(id, cfg = carregarConfig()) {
  const guardado = lerJson(path.join(DIR_ESTADO, 'agentes', `${id}.json`), null);
  const conta = guardado && guardado.oauthAccount;
  const chave = (guardado && guardado.chave) || chaveDaConta(conta);
  if (chave) {
    return { chave, rotulo: conta ? rotuloDoLoginDaPasta({ email: conta.emailAddress, organizacao: conta.organizationName }) : null, conta: conta || null };
  }
  const atual = identidade(id, cfg);
  if (!atual.chave) return null;
  if (outrasDaFila(id, cfg).some((outra) => chavesDaConta(outra, cfg).includes(atual.chave))) return null;
  return { chave: atual.chave, rotulo: rotuloDoLoginDaPasta(atual), conta: { emailAddress: atual.email, organizationName: atual.organizacao } };
}

// Uma notificação por conta a cada 24 h: cada sessão aberta passa por aqui, e o conserto é um login só.
const INTERVALO_DO_AVISO_DE_LOGIN_MS = 24 * 3600 * 1000;
function avisarLoginProprioDeOutraConta(id, outra, cfg = carregarConfig()) {
  const arquivo = path.join(DIR_ESTADO, 'avisos.json');
  const chave = `login-proprio-de-outra-conta ${id}`;
  let avisar = false;
  try {
    atualizarJson(arquivo, (avisos) => {
      if (Date.now() - (avisos[chave] || 0) < INTERVALO_DO_AVISO_DE_LOGIN_MS) return null;
      avisar = true;
      return { ...avisos, [chave]: Date.now() };
    });
  } catch {}
  if (!avisar) return false;
  const onde = rotuloDoLoginDaPasta(outra);
  log(`sessão: a pasta própria de ${id} (${dirPropria(id, cfg)}) tem o login de outra conta (${onde}); as sessões ficam no ~/.claude até ${comandoParaRefazerLoginProprio(id)}`);
  notificar('Claude: wrong login in the account folder', `${nomeDaConta(id, cfg)}: its folder is signed in to ${onde}. Sessions stay in ~/.claude; run ${comandoParaRefazerLoginProprio(id)}.`);
  return true;
}

function comandoParaRefazerLoginProprio(id) {
  return `claude-accounts login ${id} --own-folder`;
}

function log(mensagem) {
  try {
    fs.mkdirSync(DIR_ESTADO, { recursive: true });
    try {
      if (fs.statSync(ARQ_LOG).size > 5 * 1024 * 1024) fs.renameSync(ARQ_LOG, `${ARQ_LOG}.1`);
    } catch {}
    fs.appendFileSync(ARQ_LOG, `${new Date().toISOString()} [${process.pid}] ${mensagem}\n`);
  } catch {}
}

function garantirLink(origem, destino) {
  let atual = null;
  try {
    atual = fs.lstatSync(destino);
  } catch {}
  if (atual && atual.isSymbolicLink()) {
    if (fs.readlinkSync(destino) === origem) return;
    fs.unlinkSync(destino);
  } else if (atual && atual.isDirectory() && fs.readdirSync(destino).length === 0) {
    fs.rmdirSync(destino);
  } else if (atual) {
    const reserva = `${destino}.local-${Date.now()}`;
    fs.renameSync(destino, reserva);
    log(`link: ${destino} já existia, movido para ${reserva}`);
  }
  fs.symlinkSync(origem, destino);
}

function prepararConta(id, cfg = carregarConfig()) {
  if (usaDirPadrao(id, cfg)) return;
  prepararPasta(id, dirDaConta(id, cfg), arquivoConfigDaConta(id, cfg));
}

// Prepara a pasta em que uma sessão de stream vai abrir (o `env` de envDaSessao). Para a conta do ~/.claude aberta
// na pasta própria, é o mesmo que uma conta extra recebe: os links, a config e os consentimentos da principal,
// que ficaram parados desde a última vez que ela não estava no ~/.claude. O ~/.claude em si não é tocado.
function prepararSessao(id, env = {}, cfg = carregarConfig()) {
  if (!usaDirPadrao(id, cfg)) return prepararConta(id, cfg);
  const dir = env.CLAUDE_CONFIG_DIR && path.resolve(env.CLAUDE_CONFIG_DIR);
  if (!dir || dir === path.resolve(DIR_PRINCIPAL)) return;
  prepararPasta(id, dir, path.join(dir, '.claude.json'));
}

function prepararPasta(id, dir, arquivoConfig) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const nome of COMPARTILHADOS) {
    const origem = path.join(DIR_PRINCIPAL, nome);
    if (!fs.existsSync(origem)) {
      if (!DIRS_GARANTIDOS.has(nome)) continue;
      fs.mkdirSync(origem, { recursive: true });
    }
    try {
      garantirLink(origem, path.join(dir, nome));
    } catch (e) {
      log(`link: falhou para ${nome} em ${id}: ${e.message}`);
    }
  }
  copiarConfigDaPrincipal(id, arquivoConfig);
  sincronizarConsentimentos(dir);
}

function sincronizarConsentimentos(dir) {
  const origem = lerJson(path.join(DIR_PRINCIPAL, ARQ_CONSENTIMENTO), null);
  if (!origem || !origem.records) return false;
  const arquivo = path.join(dir, ARQ_CONSENTIMENTO);
  const alvo = lerJson(arquivo, { version: origem.version, records: {} });
  alvo.records = alvo.records || {};
  let mudou = false;
  for (const [org, registro] of Object.entries(origem.records)) {
    const atual = alvo.records[org];
    if (atual && (atual.updatedAt || 0) >= (registro.updatedAt || 0)) continue;
    alvo.records[org] = registro;
    mudou = true;
  }
  if (mudou) escreverJson(arquivo, alvo);
  return mudou;
}

function sincronizarConfig(id, cfg = carregarConfig()) {
  if (usaDirPadrao(id, cfg)) return false;
  return copiarConfigDaPrincipal(id, arquivoConfigDaConta(id, cfg));
}

function copiarConfigDaPrincipal(id, arquivo) {
  const origem = lerJson(ARQ_CONFIG_PRINCIPAL, null);
  if (!origem) return false;
  try {
    return Boolean(
      atualizarJson(arquivo, (alvo) => {
        const antes = JSON.stringify(alvo);
        for (const chave of CHAVES_CONFIG) {
          if (chave in origem) alvo[chave] = origem[chave];
        }
        alvo.projects = alvo.projects || {};
        for (const [projeto, dados] of Object.entries(origem.projects || {})) {
          const destino = (alvo.projects[projeto] = alvo.projects[projeto] || {});
          for (const chave of CHAVES_PROJETO) {
            if (chave in dados) destino[chave] = dados[chave];
          }
        }
        return JSON.stringify(alvo) === antes ? null : alvo;
      }),
    );
  } catch (e) {
    log(`config: não deu para copiar a config da principal para ${id}: ${e.message}`);
    return false;
  }
}

// O nome que o CLI dá ao item do Keychain de uma pasta fora do ~/.claude: os 8 primeiros hex do sha256 do caminho. É a
// única cópia da regra; `agentes` e `como` usam esta.
function servicoDoDir(dir) {
  return `Claude Code-credentials-${crypto.createHash('sha256').update(dir).digest('hex').slice(0, 8)}`;
}

function servicoDaPasta(dir) {
  return path.resolve(dir) === path.resolve(DIR_PRINCIPAL) ? 'Claude Code-credentials' : servicoDoDir(dir);
}

function servicoKeychain(id, cfg = carregarConfig()) {
  if (usaDirPadrao(id, cfg)) return 'Claude Code-credentials';
  return servicoDoDir(dirDaConta(id, cfg));
}

function executar(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (erro, saida) => resolve(erro ? null : saida));
  });
}

// O texto da credencial de uma pasta: o item do Keychain no macOS, o `.credentials.json` nos outros sistemas.
async function lerItemDaPasta(dir, servico = servicoDaPasta(dir)) {
  if (process.platform === 'darwin') {
    const saida = await executar('security', ['find-generic-password', '-a', CONTA_KEYCHAIN, '-s', servico, '-w']);
    return saida ? saida.trim() : null;
  }
  try {
    return fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8');
  } catch {
    return null;
  }
}

async function lerCredencial(id, cfg = carregarConfig()) {
  const bruto = await lerItemDaPasta(dirDaConta(id, cfg), servicoKeychain(id, cfg));
  if (!bruto) return null;
  try {
    return JSON.parse(bruto.trim()).claudeAiOauth || null;
  } catch {
    return null;
  }
}

function chaveDaConta(conta) {
  return conta && conta.accountUuid ? [conta.accountUuid, conta.organizationUuid].filter(Boolean).join(':') : null;
}

// O login que a troca dos agentes guardou para a conta ao mexer no ~/.claude (.estado/agentes/<id>.json).
function loginGuardadoDaConta(id) {
  const guardado = lerJson(path.join(DIR_ESTADO, 'agentes', `${id}.json`), null);
  return guardado && guardado.oauthAccount && !guardado.invalidoEm ? guardado.oauthAccount : null;
}

// Quem está no ~/.claude. Depois que a troca dos agentes põe outra conta ali, uma sessão do Claude Code ainda
// aberta regrava o ~/.claude.json com o login com que começou: o arquivo passa a nomear uma conta que mora em outra
// pasta da fila, e a conta do ~/.claude parecia uma cópia dela. Quando o arquivo nomeia outra conta da fila e há o
// login guardado desta, vale o guardado. Só contam as contas que estão na fila (rota e reserva), como no Monitor: uma
// conta que saiu da fila e ficou em `contas` não troca o login que alguém pôs à mão no terminal.
function contaDoDirPadrao(id, cfg, declarada) {
  const guardada = loginGuardadoDaConta(id);
  const chave = chaveDaConta(declarada);
  if (!guardada || !chave || chaveDaConta(guardada) === chave) return declarada;
  const outras = new Set();
  for (const outro of [...cfg.rota, ...cfg.reserva]) {
    if (outro === id) continue;
    if (!usaDirPadrao(outro, cfg)) outras.add(chaveDaConta((lerJson(arquivoConfigDaConta(outro, cfg), {}) || {}).oauthAccount));
    outras.add(chaveDaConta(loginGuardadoDaConta(outro)));
  }
  return outras.has(chave) ? guardada : declarada;
}

function identidade(id, cfg = carregarConfig()) {
  const dados = lerJson(arquivoConfigDaConta(id, cfg), {});
  const declarada = dados.oauthAccount || {};
  const conta = (usaDirPadrao(id, cfg) ? contaDoDirPadrao(id, cfg, declarada) : declarada) || {};
  return {
    email: conta.emailAddress || null,
    organizacao: conta.organizationName || null,
    chave: conta.accountUuid ? [conta.accountUuid, conta.organizationUuid].filter(Boolean).join(':') : null,
  };
}

function rotuloDoLogin(id, email, sonda) {
  if (!sonda || sonda.semLogin) return `missing: claude-accounts login ${id}`;
  return email || 'logged in';
}

function contasDuplicadas(cfg = carregarConfig()) {
  const grupos = new Map();
  for (const id of Object.keys(cfg.contas)) {
    // Uma conta pendente ainda não está na fila: o assistente do Monitor mostra a repetida ele mesmo.
    if (cfg.contas[id].pendente) continue;
    const ident = identidade(id, cfg);
    if (!ident.chave) continue;
    const grupo = grupos.get(ident.chave) || { email: ident.email, organizacao: ident.organizacao, ids: [] };
    grupo.ids.push(id);
    grupos.set(ident.chave, grupo);
  }
  return [...grupos.values()].filter((g) => g.ids.length > 1);
}

function rotuloDaJanela(limite) {
  if (limite.kind === 'session') return 'Session (5h)';
  if (limite.kind === 'weekly_all') return 'Weekly (7d)';
  const escopo = limite.scope || {};
  const superficie = escopo.surface && (escopo.surface.display_name || escopo.surface);
  const nome = (escopo.model && escopo.model.display_name) || superficie || '';
  return nome ? `Weekly ${nome}` : `Weekly (${limite.kind})`;
}

function janelaSimples(bruta) {
  if (!bruta || typeof bruta.utilization !== 'number') return null;
  return { usado: bruta.utilization, renovaEm: bruta.resets_at ? Date.parse(bruta.resets_at) : null };
}

function normalizarUso(json) {
  const cinco = janelaSimples(json.five_hour);
  const sete = janelaSimples(json.seven_day);
  let janelas;
  if (Array.isArray(json.limits) && json.limits.length) {
    janelas = json.limits.map((limite) => ({
      chave: limite.kind,
      rotulo: rotuloDaJanela(limite),
      usado: typeof limite.percent === 'number' ? limite.percent : 0,
      renovaEm: limite.resets_at ? Date.parse(limite.resets_at) : null,
      severidade: limite.severity || null,
    }));
  } else {
    janelas = [];
    if (cinco) janelas.push({ chave: 'session', rotulo: 'Session (5h)', ...cinco });
    if (sete) janelas.push({ chave: 'weekly_all', rotulo: 'Weekly (7d)', ...sete });
    for (const [chave, valor] of Object.entries(json)) {
      const extra = chave.startsWith('seven_day_') && janelaSimples(valor);
      if (extra) janelas.push({ chave, rotulo: `Weekly ${chave.slice(10)}`, ...extra });
    }
  }
  return {
    cinco: cinco || janelas.find((j) => j.chave === 'session') || null,
    sete: sete || janelas.find((j) => j.chave === 'weekly_all') || null,
    janelas,
  };
}

function usadoEfetivo(janela, agora = Date.now()) {
  if (!janela) return 0;
  if (janela.renovaEm && janela.renovaEm <= agora) return 0;
  return janela.usado || 0;
}

function folgaDe(sonda, agora = Date.now()) {
  if (!sonda || !sonda.uso) return null;
  const usado = Math.max(usadoEfetivo(sonda.uso.cinco, agora), usadoEfetivo(sonda.uso.sete, agora));
  return Math.max(0, Math.min(100, Math.round(100 - usado)));
}

const HORAS_DA_SEMANA = 168;

// Quanto da semana a conta pode gastar por hora até renovar, em pontos percentuais por hora: o que sobra da janela
// de 7 dias dividido pelas horas até ela renovar. Junta as duas coisas que a folga sozinha não vê: 8% com dois dias
// pela frente rendem menos que 90% com cinco (0,19 contra 0,75 por hora), e 40% que renovam em 10 h valem mais que
// 90% que renovam em cinco dias, porque o que não for gasto até a renovação se perde. Janela já renovada ou sem hora
// de renovação conta como uma semana inteira; sem janela semanal, vale a folga distribuída pela semana.
function folgaPorHora(sonda, agora = Date.now()) {
  if (!sonda || !sonda.uso) return null;
  const sete = sonda.uso.sete;
  if (!sete) {
    const folga = folgaDe(sonda, agora);
    return folga == null ? null : folga / HORAS_DA_SEMANA;
  }
  const restante = Math.max(0, 100 - usadoEfetivo(sete, agora));
  const horas = sete.renovaEm && sete.renovaEm > agora ? (sete.renovaEm - agora) / 3600000 : HORAS_DA_SEMANA;
  return restante / Math.max(1, Math.min(HORAS_DA_SEMANA, horas));
}

function porHoraDe(c, agora = Date.now()) {
  const daSonda = folgaPorHora(c.sonda, agora);
  if (daSonda != null) return daSonda;
  return c.folga == null ? null : c.folga / HORAS_DA_SEMANA;
}

// A ordem entre duas contas que podem receber a sessão. Conta com folga confortável (`limites.voltar`, 20%) vem
// antes, e entre elas vence a de mais folga por hora até renovar. Abaixo disso a conta está perto de um limite (5h ou
// semana) e o que conta é a folga de agora: mandar uma sessão longa para lá é pedir uma troca no meio dela. Empate fica
// com a ordem da fila.
function confortavel(c, cfg = carregarConfig()) {
  return c.folga != null && c.folga >= cfg.limites.voltar;
}

function compararContas(a, b, ordem, cfg = carregarConfig(), agora = Date.now()) {
  const pontos = (c) => (c.folga == null ? 1 : c.folga);
  if (confortavel(a, cfg) !== confortavel(b, cfg)) return confortavel(a, cfg) ? -1 : 1;
  const diferenca = confortavel(a, cfg) ? porHoraDe(b, agora) - porHoraDe(a, agora) : pontos(b) - pontos(a);
  if (Math.abs(diferenca) > 1e-9) return diferenca;
  return ordem.indexOf(a.id) - ordem.indexOf(b.id);
}

async function credencialDaPastaPropria(id, cfg = carregarConfig()) {
  if (!usaDirPadrao(id, cfg)) return null;
  const dir = dirPropria(id, cfg);
  const chave = chaveDaConta((lerJson(path.join(dir, '.claude.json'), {}) || {}).oauthAccount);
  if (!chave || !chavesDaConta(id, cfg).includes(chave)) return null;
  if (outrasDaFila(id, cfg).some((outra) => chavesDaConta(outra, cfg).includes(chave))) return null;
  const bruto = await lerItemDaPasta(dir, servicoDoDir(dir));
  let credencial = null;
  try {
    credencial = bruto ? JSON.parse(bruto.trim()).claudeAiOauth || null : null;
  } catch {
    return null;
  }
  if (!credencial || !credencial.accessToken || (credencial.expiresAt && credencial.expiresAt <= Date.now())) return null;
  return { credencial, dir };
}

async function sondar(id, cfg = carregarConfig(), credencialDada = null) {
  const leitura = await sondarCom(credencialDada || (await lerCredencial(id, cfg)));
  if (credencialDada || leitura.ok || !(leitura.vencida || leitura.erro === 'HTTP 401')) return leitura;
  const propria = await credencialDaPastaPropria(id, cfg);
  if (!propria) return leitura;
  const daPasta = await sondarCom(propria.credencial);
  if (daPasta.ok) return { ...daPasta, pasta: propria.dir };
  return daPasta.limitada ? { ...leitura, limitada: true, esperarAte: daPasta.esperarAte } : leitura;
}

async function sondarCom(credencial) {
  const inicio = Date.now();
  if (!credencial || !credencial.accessToken) {
    return { ok: false, erro: 'sem login', semLogin: true, verificadoEm: Date.now() };
  }
  const base = { plano: credencial.subscriptionType || null };
  if (credencial.expiresAt && credencial.expiresAt <= Date.now()) {
    return { ...base, ok: false, erro: 'token expired, refreshes when the account is used', vencida: true, verificadoEm: Date.now() };
  }
  try {
    const resposta = await fetch(URL_USO, {
      headers: {
        Authorization: `Bearer ${credencial.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
        'User-Agent': 'claude-auto/1.0',
      },
      signal: AbortSignal.timeout(10000),
    });
    const ms = Date.now() - inicio;
    if (resposta.status === 429) {
      const segundos = Number(resposta.headers.get('retry-after')) || 120;
      return { ...base, ok: false, erro: 'HTTP 429', limitada: true, esperarAte: Date.now() + segundos * 1000, ms, verificadoEm: Date.now() };
    }
    if (!resposta.ok) return { ...base, ok: false, erro: `HTTP ${resposta.status}`, ms, verificadoEm: Date.now() };
    return { ...base, ok: true, ms, verificadoEm: Date.now(), uso: normalizarUso(await resposta.json()) };
  } catch (e) {
    return { ...base, ok: false, erro: e.name === 'TimeoutError' ? 'timeout' : e.message, verificadoEm: Date.now() };
  }
}

// O vigia dos agentes conferiu o token do ~/.claude e ele é de uma conta fora da fila (`foraDaFila`). Só vale para a
// principal com o slot padrão: com CLAUDE_AUTO_SLOT_DIR, o ~/.claude não é o slot de ninguém.
function slotComLoginDeFora(id, cfg = carregarConfig()) {
  if (process.env.CLAUDE_AUTO_SLOT_DIR || !usaDirPadrao(id, cfg)) return false;
  const visto = (lerJson(path.join(DIR_ESTADO, 'agentes.json'), {}) || {}).contaRealDoSlot;
  return Boolean(visto && visto.foraDaFila);
}

// Um aviso por conta a cada 24 h quando a pasta dela (ou o ~/.claude, para a principal) tem o login de outra conta. O
// painel mostra "login trocado" na linha, mas uma linha vermelha passa despercebida por dias (17 a 21/12/2026); o
// conserto é um login só, pelo botão Autorizar da linha ou em Contas e logins.
function avisarLoginDeOutraConta(id, login, cfg = carregarConfig()) {
  const arquivo = path.join(DIR_ESTADO, 'avisos.json');
  const chave = `login-de-outra-conta ${id}`;
  let avisar = false;
  try {
    atualizarJson(arquivo, (avisos) => {
      if (Date.now() - (avisos[chave] || 0) < INTERVALO_DO_AVISO_DE_LOGIN_MS) return null;
      avisar = true;
      return { ...avisos, [chave]: Date.now() };
    });
  } catch {}
  if (!avisar) return false;
  const onde = login ? rotuloDoLoginDaPasta(login) || login.chave : 'an account outside the queue';
  log(`login: ${id} está com o login de ${onde}; fica fora da troca até ser autorizada de novo`);
  notificar(`Claude: ${nomeDaConta(id, cfg)} has the wrong login`, `It is signed in to ${onde}. Click Authorize on its row in the Monitor and pick the right organization.`);
  return true;
}

async function lerUso(id, { maxIdadeMs, credencial: dada = null, chaveDoCache = id } = {}) {
  let credencial = dada;
  const cfg = carregarConfig();
  const limite = maxIdadeMs ?? cfg.cacheUsoSegundos * 1000;
  const anterior = lerJson(ARQ_USO, {})[chaveDoCache];
  // Com o login de outra conta da fila na pasta, o token dela leria os números da outra com o nome desta, e uma
  // leitura guardada desde a troca também é dela: nem sonda, nem cache, nem os números de antes.
  const daFila = !credencial && loginDeOutraContaDaFila(id, cfg);
  if (daFila) avisarLoginDeOutraConta(id, daFila, cfg);
  // O ~/.claude com o login de uma conta fora da fila (conferido pelo token): a principal é lida pela pasta própria,
  // se ali houver o login dela, e senão fica sem números, em vez de mostrar os da outra conta com o nome dela.
  const deFora = !credencial && !daFila && slotComLoginDeFora(id, cfg);
  if (deFora) {
    const propria = await credencialDaPastaPropria(id, cfg);
    if (propria) credencial = propria.credencial;
    else avisarLoginDeOutraConta(id, null, cfg);
  }
  const cruzada = Boolean(daFila || (deFora && !credencial));
  if (!cruzada && anterior && anterior.ok && Date.now() - anterior.verificadoEm < limite) return anterior;
  if (!cruzada && anterior && anterior.esperarAte && Date.now() < anterior.esperarAte) return anterior;
  const atual = cruzada
    ? daFila
      ? { ok: false, erro: 'login de outra conta da fila na pasta', semLogin: true, loginDeOutraConta: true, verificadoEm: Date.now() }
      : { ok: false, erro: 'login de uma conta fora da fila no ~/.claude', semLogin: true, loginDeOutraConta: true, verificadoEm: Date.now() }
    : await sondar(id, cfg, credencial);
  if (!atual.ok && !cruzada && anterior && anterior.uso) {
    atual.uso = anterior.uso;
    atual.usoDe = anterior.usoDe || anterior.verificadoEm;
  }
  const cache = lerJson(ARQ_USO, {});
  cache[chaveDoCache] = atual;
  try {
    escreverJson(ARQ_USO, cache);
  } catch {}
  // Só a leitura da própria pasta fala da conta que a marca tirou da fila; a do login dos agentes é de outra credencial.
  // Nem a leitura pela pasta própria quando o ~/.claude está com outro login: a principal segue com o slot errado.
  if (atual.ok && !dada && !deFora && chaveDoCache === id) {
    try {
      revisarMarca(id, atual);
    } catch {}
  }
  return atual;
}

// Apaga a leitura guardada de uma conta. Serve quando se descobre que ela foi feita com o token de outra conta (um
// /login no ~/.claude que caiu em outra conta da fila): os números são da outra, e a próxima leitura começa do zero.
function esquecerUso(id) {
  try {
    atualizarJson(ARQ_USO, (cache) => {
      if (!(id in cache)) return null;
      const resto = { ...cache };
      delete resto[id];
      return resto;
    });
  } catch {}
}

// Folga da janela, em minutos, para dizer que a hora de renovação lida não é a que a marca anotou. O servidor arredonda
// o `resetsAt` do aviso e o `resets_at` da leitura de jeitos diferentes; dentro disso, é a mesma janela.
const MESMA_JANELA_MS = 5 * 60 * 1000;

// A marca de limite foi superada pela leitura? O aviso do servidor dá a hora em que a janela cheia renova, e a marca
// fica até ela. Quando uma leitura feita DEPOIS da marca mostra essa janela com outra hora de renovação e longe do
// teto, a janela que encheu já renovou (ou nunca foi a que o aviso disse): a conta está trabalhando, e segurá-la fora
// da fila até a hora anotada só esconde folga real. Caso de 13/11/2026: aviso de five_hour às 10:58 dizendo 14:00, e
// às 13:44 a leitura mostrava 69% numa janela que renovava às 15:59, com sessões gastando nela desde as 11:00.
// A marca de login (`auth`) não sai por leitura: quem a tira é o login refeito ou renovado (liberarSeMotivo).
// Conta sem janela de 5h (Ultra) não tem com o que comparar um five_hour, e a marca fica.
function marcaSuperada(marca, sonda, agora = Date.now()) {
  if (!marca || !sonda || !sonda.ok || !sonda.uso) return false;
  if (!(sonda.verificadoEm > (marca.em || 0))) return false;
  const janela = janelaDaMarca(marca, sonda.uso);
  if (!janela || !(janela.renovaEm > agora)) return false;
  if (janela.usado >= 98) return false;
  return Math.abs(janela.renovaEm - marca.ate) > MESMA_JANELA_MS;
}

// A janela da leitura de que a marca fala: a de 5h, a semanal geral ou a semanal de um modelo (seven_day_opus).
function janelaDaMarca(marca, uso) {
  const base = String(marca.motivo || '').replace(/^agents /, '');
  if (base === 'five_hour') return uso.cinco;
  if (base === 'seven_day') return uso.sete;
  if (base.startsWith('seven_day_')) return janelaDoModelo(uso, base);
  return null;
}

function revisarMarca(id, sonda, agora = Date.now()) {
  const todas = lerEsgotadas();
  const marca = todas[id];
  if (!marcaSuperada(marca, sonda, agora)) return false;
  delete todas[id];
  escreverJson(ARQ_ESGOTADAS, todas);
  const janela = janelaDaMarca(marca, sonda.uso);
  log(
    `conta ${id} liberada: marca ${marca.motivo} até ${new Date(marca.ate).toISOString()} superada pela leitura ` +
      `(${janela.usado}%, janela renova ${new Date(janela.renovaEm).toISOString()})`,
  );
  return true;
}

// Tira a marca da conta só se ela foi posta por um destes motivos. O login refeito ou renovado prova que o servidor
// aceita a conta de novo, e a marca de `auth` (6h, prazoPadrao) não tem como vencer antes disso sozinha: antes deste
// gesto, a conta seguia "pediu login" depois de autorizada, até alguém rodar `claude-accounts release`.
function liberarSeMotivo(id, motivos, porque) {
  const todas = lerEsgotadas();
  const marca = todas[id];
  if (!marca || !motivos.includes(String(marca.motivo || '').replace(/^agents /, ''))) return false;
  delete todas[id];
  escreverJson(ARQ_ESGOTADAS, todas);
  log(`conta ${id} liberada: marca ${marca.motivo} tirada pelo ${porque}`);
  return true;
}

function lerEsgotadas() {
  const todas = lerJson(ARQ_ESGOTADAS, {});
  const agora = Date.now();
  return Object.fromEntries(Object.entries(todas).filter(([, v]) => v && v.ate > agora));
}

function prazoPadrao(id, motivo) {
  const cache = lerJson(ARQ_USO, {})[id];
  const uso = cache && cache.uso;
  const agora = Date.now();
  if (uso) {
    const janela = motivo === 'five_hour' ? uso.cinco : String(motivo).startsWith('seven_day') ? uso.sete : null;
    if (janela && janela.renovaEm > agora) return janela.renovaEm;
    const cheias = (uso.janelas || []).filter((j) => j.usado >= 98 && j.renovaEm > agora).map((j) => j.renovaEm);
    if (cheias.length) return Math.max(...cheias);
  }
  if (['auth', 'cobranca', 'conta_suspensa'].includes(motivo)) return agora + 6 * 3600 * 1000;
  return agora + 3600 * 1000;
}

function marcarEsgotada(id, ate, motivo) {
  const todas = lerEsgotadas();
  todas[id] = { ate: ate && ate > Date.now() ? ate : prazoPadrao(id, motivo), motivo, em: Date.now() };
  escreverJson(ARQ_ESGOTADAS, todas);
  log(`conta ${id} marcada como esgotada até ${new Date(todas[id].ate).toISOString()} (${motivo})`);
}

function liberar(id) {
  const todas = lerEsgotadas();
  delete todas[id];
  escreverJson(ARQ_ESGOTADAS, todas);
}

async function avaliarContas({ maxIdadeMs } = {}) {
  const cfg = carregarConfig();
  const ids = [...cfg.rota, ...cfg.reserva];
  const sondas = await Promise.all(ids.map((id) => lerUso(id, { maxIdadeMs })));
  const esgotadas = lerEsgotadas();
  return ids.map((id, i) => ({
    id,
    nome: nomeDaConta(id, cfg),
    papel: cfg.rota.includes(id) ? 'rota' : 'reserva',
    sonda: sondas[i],
    folga: folgaDe(sondas[i]),
    esgotada: esgotadas[id] || null,
    logada: !sondas[i].semLogin,
  }));
}

// Fora do ~/.claude, a conta abre na pasta própria, com o login que estiver lá: se ele não é o que a troca dos agentes
// guardou para ela e é o de outra conta da fila, abrir nela gastaria a outra com o nome desta. Até o login ser
// refeito, ela fica de fora da escolha. Na conta do ~/.claude, quem decide é envDaSessao.
function loginDeOutraContaDaFila(id, cfg = carregarConfig()) {
  if (usaDirPadrao(id, cfg)) return null;
  const outra = loginProprioDeOutraConta(id, cfg);
  if (!outra) return null;
  return outrasDaFila(id, cfg).some((o) => chavesDaConta(o, cfg).includes(outra.chave)) ? outra : null;
}

// As chaves pelas quais uma conta da fila é reconhecida: o login da pasta dela (ou do ~/.claude) e o que a troca dos
// agentes guardou para ela. Só a pasta não basta: quando duas pastas trocam de login entre si, cada uma passa a
// nomear a outra, e o login que saiu de uma só é reconhecido pelo guardado (10/11: a pasta da Squad Compare ficou
// com o login da Aegro enquanto a pasta da Aegro já estava na Max).
function chavesDaConta(id, cfg = carregarConfig()) {
  return [identidade(id, cfg).chave, chaveDaConta(loginGuardadoDaConta(id))].filter(Boolean);
}

function decidir(candidatos, { excluir = [], agora = Date.now() } = {}) {
  const cfg = carregarConfig();
  const ordem = candidatos.map((c) => c.id);
  const pontos = (c) => (c.folga == null ? 1 : c.folga);
  const elegivel = (c) => !excluir.includes(c.id) && !c.esgotada && c.logada && pontos(c) > 0;
  // A conta que a pessoa escolheu à mão (`fixada`) vale acima da regra enquanto tiver como abrir sessão; esgotada,
  // sem login ou deixada de fora por uma troca, a regra volta a decidir.
  const fixada = cfg.fixada && candidatos.find((c) => c.id === cfg.fixada);
  if (fixada && elegivel(fixada)) return fixada;
  const preferida = cfg.preferida && candidatos.find((c) => c.id === cfg.preferida);
  if (preferida && elegivel(preferida) && pontos(preferida) >= cfg.limites.reserva) return preferida;
  const melhor = (lista) => lista.filter(elegivel).sort((a, b) => compararContas(a, b, ordem, cfg, agora))[0] || null;
  const daRota = melhor(candidatos.filter((c) => c.papel === 'rota'));
  let escolhida = daRota;
  if (!daRota || pontos(daRota) < cfg.limites.reserva) {
    const daReserva = melhor(candidatos.filter((c) => c.papel === 'reserva'));
    if (daReserva && (!daRota || pontos(daReserva) > pontos(daRota))) escolhida = daReserva;
  }
  return escolhida;
}

function preferidaDeVolta(candidatos, atual, cfg = carregarConfig()) {
  if (cfg.fixada || !cfg.preferida || cfg.preferida === atual) return null;
  const c = candidatos.find((x) => x.id === cfg.preferida);
  if (!c || c.esgotada || !c.logada || c.folga == null || c.folga < cfg.limites.voltar) return null;
  return c;
}

async function escolher({ excluir = [], maxIdadeMs } = {}) {
  const candidatos = await avaliarContas({ maxIdadeMs });
  const escolhida = decidir(candidatos, { excluir });
  return { escolhida: escolhida ? escolhida.id : null, folga: escolhida ? escolhida.folga : null, candidatos };
}

// Uma sessão do Claude Code fica presa à organização em que nasceu: a primeira linha do transcript é
// `{"type":"session-owner","organizationUuid":...}`, e o Claude Code recusa continuá-la com o login de outra ("This
// session can't continue on your current sign-in"). Em 21/12/2026, a volta para a preferida levou três sessões da
// Ultra (organização pessoal) para a Aegro, e nenhuma continuou. Por isso a escolha da conta de uma sessão que já
// existe deixa de fora as contas de outra organização.
const BYTES_DO_DONO = 64 * 1024;

function orgDaChave(chave) {
  return chave && chave.includes(':') ? chave.slice(chave.indexOf(':') + 1) || null : null;
}

// A organização da conta: a do login dela (o da pasta, ou o guardado pela troca dos agentes, como em `identidade`).
function orgDaConta(id, cfg = carregarConfig()) {
  return orgDaChave(identidade(id, cfg).chave);
}

// A organização do login de uma pasta; sem pasta, a do ~/.claude.
function orgDaPasta(dir) {
  return orgDaChave(loginDaPasta(dir || DIR_PRINCIPAL).chave);
}

// As pastas de transcripts: a do ~/.claude e as das contas que não a apontam para lá (sem repetir a mesma pasta real).
function pastasDeProjetos(cfg) {
  const pastas = new Map();
  for (const dir of [DIR_PRINCIPAL, ...Object.keys(cfg.contas).map((id) => dirDaConta(id, cfg))]) {
    const projetos = path.join(dir, 'projects');
    let real;
    try {
      real = fs.realpathSync(projetos);
    } catch {
      continue;
    }
    if (!pastas.has(real)) pastas.set(real, projetos);
  }
  return [...pastas.values()];
}

// O transcript da sessão, ou null quando ele ainda não existe (sessão nova) ou o id não é de sessão.
function transcriptDaSessao(sessionId, cfg = carregarConfig()) {
  if (!sessionId || !/^[A-Za-z0-9-]+$/.test(sessionId)) return null;
  for (const projetos of pastasDeProjetos(cfg)) {
    let subpastas;
    try {
      subpastas = fs.readdirSync(projetos);
    } catch {
      continue;
    }
    for (const subpasta of subpastas) {
      const arquivo = path.join(projetos, subpasta, `${sessionId}.jsonl`);
      if (fs.existsSync(arquivo)) return arquivo;
    }
  }
  return null;
}

// A organização dona da sessão, lida do transcript; null sem transcript ou sem a linha (sessão de antes dela).
function orgDonaDaSessao(sessionId, cfg = carregarConfig()) {
  const arquivo = transcriptDaSessao(sessionId, cfg);
  if (!arquivo) return null;
  let fd;
  try {
    fd = fs.openSync(arquivo, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(BYTES_DO_DONO);
    const lidos = fs.readSync(fd, buf, 0, BYTES_DO_DONO, 0);
    for (const linha of buf.toString('utf8', 0, lidos).split('\n')) {
      if (!linha.includes('"session-owner"')) continue;
      try {
        const dado = JSON.parse(linha);
        if (dado.type === 'session-owner' && dado.organizationUuid) return dado.organizationUuid;
      } catch {}
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

// A sessão que `--continue` retoma: a do transcript mais recente da pasta de trabalho (o Claude Code guarda os
// transcripts de cada pasta em projects/<caminho com tudo que não é letra ou número trocado por "-">).
function sessaoMaisRecenteDaPasta(cwd, cfg = carregarConfig()) {
  const nome = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
  let melhor = null;
  for (const projetos of pastasDeProjetos(cfg)) {
    let arquivos;
    try {
      arquivos = fs.readdirSync(path.join(projetos, nome)).filter((a) => a.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const arquivo of arquivos) {
      try {
        const quando = fs.statSync(path.join(projetos, nome, arquivo)).mtimeMs;
        if (!melhor || quando > melhor.quando) melhor = { sessao: arquivo.slice(0, -'.jsonl'.length), quando };
      } catch {}
    }
  }
  return melhor ? melhor.sessao : null;
}

// As contas que não podem continuar uma sessão da organização `org`: as que têm login conhecido em outra. Todas as
// da config, não só as da fila: uma conta fixada pelo host (CLAUDE_AUTO_CONTA) pode estar fora dela. Conta sem login
// conhecido não sai: a escolha já a trata como sem login.
function contasDeOutraOrg(org, cfg = carregarConfig()) {
  if (!org) return [];
  return Object.keys(cfg.contas).filter((id) => {
    const daConta = orgDaConta(id, cfg);
    return daConta && daConta !== org;
  });
}

function notificar(titulo, texto) {
  if (!carregarConfig().notificar) return;
  try {
    if (process.platform === 'darwin') {
      const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      spawn('osascript', ['-e', `display notification "${esc(texto)}" with title "${esc(titulo)}"`], {
        stdio: 'ignore',
        detached: true,
      }).unref();
    } else {
      spawn('notify-send', [titulo, texto], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    }
  } catch {}
}

function apararTrocas() {
  try {
    if (fs.statSync(ARQ_TROCAS).size <= 1024 * 1024) return;
    const recentes = fs.readFileSync(ARQ_TROCAS, 'utf8').split('\n').filter(Boolean).slice(-1000);
    const tmp = `${ARQ_TROCAS}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, recentes.join('\n') + '\n');
    fs.renameSync(tmp, ARQ_TROCAS);
  } catch {}
}

function motivoLegivel(motivo) {
  const texto = String(motivo || '');
  const base = texto.startsWith('agents ') ? texto.slice('agents '.length) : texto;
  if (base === 'five_hour') return 'bateu o limite de 5h';
  if (base.startsWith('seven_day')) return 'bateu o limite da semana';
  if (base === 'limite' || base === 'rate_limit') return 'bateu o limite';
  if (base === 'auth') return 'pediu login de novo';
  if (base === 'cobranca') return 'deu erro de cobrança';
  if (base === 'conta_suspensa') return 'teve a conta suspensa';
  if (base === 'preventiva') return 'estava quase no limite';
  if (base === 'ao abrir') return 'estava sem folga quando os agentes abriram';
  if (base === 'equilibrio') return 'tinha pouca folga até renovar, e outra conta tinha bem mais';
  if (base === 'manual') return 'foi trocada à mão';
  if (base === 'escolhida') return 'deu lugar à conta que você escolheu';
  if (base === 'teste') return 'saiu num teste de troca';
  if (base === 'login') return 'deu lugar à conta que entrou no login de ~/.claude';
  return 'ficou sem folga';
}

function eLimite(motivo) {
  const base = String(motivo || '').replace(/^agents /, '');
  return base === 'five_hour' || base.startsWith('seven_day') || base === 'limite' || base === 'rate_limit';
}

function horaDaVolta(ms, agora = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const hora = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return new Date(agora).toDateString() === d.toDateString() ? hora : `${p(d.getDate())}/${p(d.getMonth() + 1)} ${hora}`;
}

function textoDaTroca({ de, para, motivo }, nome = (id) => id, volta = null, agora = Date.now()) {
  const agentes = String(motivo || '').startsWith('agents ');
  if (String(motivo || '').replace(/^agents /, '') === 'preferida') {
    return {
      titulo: `Voltou para ${nome(para)}`,
      texto: `${nome(para)} voltou a ter folga${agentes ? '. Os agentes voltaram junto.' : '.'}`,
    };
  }
  let texto = `${nome(de)} ${motivoLegivel(motivo)}.`;
  // Só um limite renova numa hora certa; para os outros motivos, o prazo guardado é um palpite.
  if (volta && volta > agora && eLimite(motivo)) texto += ` Volta às ${horaDaVolta(volta, agora)}.`;
  if (agentes) texto += ' Os agentes seguiram junto.';
  return { titulo: `Trocou para ${nome(para)}`, texto };
}

// A hora da volta na notificação só sai de uma janela de uso conhecida (a busca do prazoPadrao,
// sem o palpite de 1h/6h): o prazo de esgotadas.json continua guiando a escolha, mas um palpite
// não vira "Volta às" para quem lê o aviso. Um limite semanal de um modelo (seven_day_opus) usa
// a janela daquele modelo, que renova em outra hora que a semanal geral.
function janelaDoModelo(uso, base) {
  const modelo = base.slice('seven_day_'.length).toLowerCase();
  if (!modelo) return null;
  // O formato antigo guarda a chave crua (seven_day_opus); o novo, a janela com escopo e o nome do
  // modelo no rótulo ("Weekly Opus").
  const casa = (j) =>
    j.chave === base ||
    String(j.chave || '').toLowerCase().endsWith(`_${modelo}`) ||
    String(j.rotulo || '').toLowerCase() === `weekly ${modelo}`;
  return (uso.janelas || []).find(casa) || null;
}

function voltaConhecida(id, motivo, agora = Date.now()) {
  const cache = lerJson(ARQ_USO, {})[id];
  const uso = cache && cache.uso;
  if (!uso) return null;
  const base = String(motivo || '').replace(/^agents /, '');
  const doModelo = base.startsWith('seven_day_') ? janelaDoModelo(uso, base) : null;
  if (doModelo && doModelo.renovaEm > agora) return doModelo.renovaEm;
  const janela = base === 'five_hour' ? uso.cinco : base.startsWith('seven_day') ? uso.sete : null;
  if (janela && janela.renovaEm > agora) return janela.renovaEm;
  const cheias = (uso.janelas || []).filter((j) => j.usado >= 98 && j.renovaEm > agora).map((j) => j.renovaEm);
  return cheias.length ? Math.max(...cheias) : null;
}

function registrarTroca({ de, para, motivo, sessao, interrompidas = 0 }) {
  // A sessão que só mudou de pasta na mesma conta (voltou para a própria, ou para o ~/.claude) não trocou de conta:
  // fica no log, fora da lista de trocas que o Monitor mostra, e sem aviso. A troca de teste com uma conta só
  // (CLAUDE_AUTO_TESTE_MESMA_CONTA) é a exceção: ela existe para testar a lista e o aviso.
  if (de === para && motivo !== 'teste') {
    log(`sessão ${sessao || '-'} reaberta na mesma conta ${de} (${motivo})`);
    return;
  }
  const registro = { em: Date.now(), de, para, motivo, sessao: sessao || null, interrompidas, pid: process.pid };
  try {
    fs.mkdirSync(DIR_ESTADO, { recursive: true });
    apararTrocas();
    fs.appendFileSync(ARQ_TROCAS, JSON.stringify(registro) + '\n');
  } catch {}
  log(`troca ${de} -> ${para} (${motivo}) sessão ${sessao || '-'}`);
  const cfg = carregarConfig();
  const aviso = textoDaTroca({ de, para, motivo }, (id) => nomeDaConta(id, cfg), voltaConhecida(de, motivo));
  notificar(aviso.titulo, aviso.texto);
}

function lerTrocas(limite = 30) {
  try {
    return fs
      .readFileSync(ARQ_TROCAS, 'utf8')
      .split('\n')
      .filter(Boolean)
      .slice(-limite)
      .map((l) => JSON.parse(l))
      .reverse();
  } catch {
    return [];
  }
}

function executavel(arquivo) {
  try {
    fs.accessSync(arquivo, fs.constants.X_OK);
    return fs.statSync(arquivo).isFile();
  } catch {
    return false;
  }
}

// Um app aberto pelo Finder ou pelos Login Items herda o PATH do launchd, sem o Homebrew: sem estas pastas, o
// login do painel não achava o claude instalado pelo cask. O PATH vem antes, para valer o claude de quem chama.
const PASTAS_DO_SISTEMA = ['/opt/homebrew/bin', '/usr/local/bin'];

// O claude dali pode ser o shim do npm (#!/usr/bin/env node), que precisa achar o node do Homebrew. As pastas entram
// no fim do PATH do processo, uma vez, ao carregar o módulo: todo spawn do claude herda process.env.
// Sem PATH no ambiente, o spawn procura em /usr/bin:/bin; o caminho do sistema entra antes, para security, osascript
// e ps continuarem achados.
{
  const atuais = (process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(path.delimiter).filter(Boolean);
  const faltam = PASTAS_DO_SISTEMA.filter((d) => !atuais.includes(d));
  if (faltam.length) process.env.PATH = [...atuais, ...faltam].join(path.delimiter);
}

function resolverClaude(pastasDoSistema = PASTAS_DO_SISTEMA) {
  const cfg = carregarConfig();
  const lancador = path.resolve(__dirname, '..', 'bin', 'claude-auto');
  const candidatos = [
    process.env.CLAUDE_AUTO_CLAUDE_BIN,
    cfg.claudeBin && expandir(cfg.claudeBin),
    path.join(HOME, '.local', 'bin', 'claude'),
    ...(process.env.PATH || '').split(path.delimiter).map((d) => d && path.join(d, 'claude')),
    ...pastasDoSistema.map((d) => path.join(d, 'claude')),
  ].filter(Boolean);
  for (const candidato of candidatos) {
    if (!executavel(candidato)) continue;
    if (fs.realpathSync(candidato) === lancador) continue;
    return candidato;
  }
  throw new Error('binário do claude não encontrado (defina CLAUDE_AUTO_CLAUDE_BIN)');
}

function principal() {
  return carregarConfig().principal;
}

function ferramentasDoXcode() {
  try {
    execFileSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function python3() {
  const doPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'python3'));
  const stubDoMac = (candidato) => process.platform === 'darwin' && candidato === '/usr/bin/python3';
  const candidatos = [...new Set(['/usr/bin/python3', ...doPath])];
  return candidatos.find((c) => fs.existsSync(c) && !(stubDoMac(c) && !ferramentasDoXcode())) || null;
}

/**
 * Os números de limite que uma sessão em stream-json acabou de receber do servidor (`rate_limit_event`, lido dos
 * cabeçalhos da resposta), um arquivo por conta: o Monitor lê daqui sem gastar consulta ao `/usage`, que tem limite
 * apertado. `usado` em porcentagem (o evento traz fração), `renovaEm` em ms.
 */
// O login de cada conta, relido no máximo uma vez por minuto: o evento chega a cada resposta e o login quase nunca
// muda. Se mudar, por um minuto os números saem com o login anterior, e o Monitor os deixa de fora.
const loginsLidos = new Map();
function loginLidoHaPouco(chaveDoCache, ler) {
  const lido = loginsLidos.get(chaveDoCache);
  if (lido && Date.now() - lido.em < 60000) return lido.chave;
  let chave = null;
  try { chave = ler(); } catch {}
  loginsLidos.set(chaveDoCache, { chave, em: Date.now() });
  return chave;
}

function loginDaConta(id) {
  return loginLidoHaPouco(`conta ${id}`, () => identidade(id).chave);
}

// `dir` é a pasta em que a sessão roda (o CLAUDE_CONFIG_DIR dela), quando ela tem uma: os números são do login de lá,
// que na pasta própria da conta do ~/.claude pode não ser o da conta, e é com ele que o Monitor confere o arquivo.
function registrarLimiteAoVivo(id, info, agora = Date.now(), dir = null) {
  if (!id || !info || typeof info !== 'object') return null;
  const janelas = {};
  const anotar = (chave, utilizacao, renova) => {
    if (typeof utilizacao !== 'number' || !Number.isFinite(utilizacao)) return;
    janelas[chave] = {
      usado: Math.round(Math.min(1, Math.max(0, utilizacao)) * 1000) / 10,
      renovaEm: typeof renova === 'number' ? renova * 1000 : null,
    };
  };
  for (const [chave, janela] of Object.entries(info.unifiedWindows || {})) {
    if (janela && typeof janela === 'object') anotar(chave, janela.utilization, janela.resetsAt);
  }
  if (info.rateLimitType && !janelas[info.rateLimitType]) anotar(info.rateLimitType, info.utilization, info.resetsAt);
  if (!Object.keys(janelas).length) return null;
  // Só as janelas deste evento, todas com a hora dele: o Monitor junta cada uma à última leitura completa, que
  // guarda as outras. Repetir aqui uma janela de um evento antigo a faria parecer nova.
  // Pasta sem login anotado: vale o da conta, como antes.
  const conta = (dir && loginLidoHaPouco(`pasta ${path.resolve(dir)}`, () => loginDaPasta(dir).chave)) || loginDaConta(id);
  const registro = { em: agora, conta, status: info.status || null, janelas };
  try {
    fs.mkdirSync(DIR_AO_VIVO, { recursive: true });
    escreverJson(path.join(DIR_AO_VIVO, `${id}.json`), registro);
  } catch {}
  return registro;
}

module.exports = {
  CONTA_KEYCHAIN,
  garantirUsuario,
  envDaSessao,
  temLoginProprio,
  loginDaPasta,
  rotuloDoLoginDaPasta,
  comandoParaRefazerLoginProprio,
  loginProprioDeOutraConta,
  loginDeOutraContaDaFila,
  conflitoDoLogin,
  loginEsperadoDaConta,
  slotComLoginDeFora,
  esquecerLoginProprio,
  dirPropria,
  contaDoDirPadrao,
  principal,
  python3,
  lerJson,
  escreverJson,
  usaDirPadrao,
  DIR_CONTAS,
  DIR_ESTADO,
  DIR_PRINCIPAL,
  ARQ_CONFIG,
  ARQ_LOG,
  carregarConfig,
  atualizarConfig,
  atualizarJson,
  comTravaDeArquivo,
  definirPrincipal,
  dirDaConta,
  nomeDaConta,
  envDaConta,
  prepararConta,
  prepararSessao,
  sincronizarConfig,
  servicoKeychain,
  servicoDoDir,
  servicoDaPasta,
  lerItemDaPasta,
  lerCredencial,
  identidade,
  rotuloDoLogin,
  contasDuplicadas,
  sondar,
  credencialDaPastaPropria,
  lerUso,
  esquecerUso,
  folgaDe,
  folgaPorHora,
  porHoraDe,
  compararContas,
  confortavel,
  HORAS_DA_SEMANA,
  usadoEfetivo,
  avaliarContas,
  decidir,
  preferidaDeVolta,
  escolher,
  orgDaChave,
  orgDaConta,
  orgDaPasta,
  orgDonaDaSessao,
  transcriptDaSessao,
  sessaoMaisRecenteDaPasta,
  contasDeOutraOrg,
  marcarEsgotada,
  lerEsgotadas,
  liberar,
  liberarSeMotivo,
  marcaSuperada,
  revisarMarca,
  registrarTroca,
  registrarLimiteAoVivo,
  DIR_AO_VIVO,
  textoDaTroca,
  voltaConhecida,
  lerTrocas,
  notificar,
  resolverClaude,
  log,
};
