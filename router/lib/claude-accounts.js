'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const contas = require('./contas');
const agentes = require('./agentes');
const renovar = require('./renovar');
const como = require('./como');

const AJUDA = `claude-accounts: Claude Code accounts for claude-auto

  pick [--json]                account the router would use now
  status                       headroom and windows of each account
  on | off                     turn switching on or off (same as the Monitor Claude toggle)
  add <id> [--name N] [--reserve | --pending]
                               create ~/.claude-accounts/<id> with links to ~/.claude
                               (--pending: outside the queue until the Monitor's assistant finishes it)
  login <id>                   log the account in (opens the browser)
  login <id> --own-folder      log in the folder where the ~/.claude account's VS Code sessions open
  login <id> --agents          separate login used by claude agents when this account takes over
  login <id> ... --new-org     accept a login in another organization than the account had (it changed hands)
  agents [use <id>]            which account the background agents run on; switch it by hand
  sync                         redo links and copy MCP servers and project trust
  switches [-n N]              latest recorded switches
  release <id>                 clear the exhausted mark
  env <id>                     CLAUDE_CONFIG_DIR export for the shell
  run <id> [args...]           open claude directly on that account
  as <id> [--tools a,b] [--model m] "<request>"
                               one task on that account's login, without moving the session that asks
                               (default tools: Artifact, ArtifactComments, ArtifactData, Read; logged)
  as <id> --check [--json]     where a task would run (login, org, folder, token), without running one
  accesses [-n N]              latest tasks run with as
  refresh [<id>]               renew an expired login through the CLI, when no claude process uses its folder
`;

const SINONIMOS = {
  escolher: 'pick',
  ligar: 'on',
  desligar: 'off',
  adicionar: 'add',
  sincronizar: 'sync',
  trocas: 'switches',
  liberar: 'release',
  rodar: 'run',
  como: 'as',
  acessos: 'accesses',
};
const PAPEIS = { rota: 'route', reserva: 'reserve' };
// O login entrou, mas é o de outra conta: o Monitor distingue isso de um login que não terminou.
const SAIDA_LOGIN_DE_OUTRA_CONTA = 3;

function opcao(args, nomes, padrao = null) {
  for (const nome of [].concat(nomes)) {
    const i = args.indexOf(nome);
    if (i >= 0 && args[i + 1] !== undefined) return args[i + 1];
  }
  return padrao;
}

function exigirConta(id) {
  const cfg = contas.carregarConfig();
  if (!id || !cfg.contas[id]) {
    process.stderr.write(`unknown account: ${id || '(empty)'}. Accounts: ${Object.keys(cfg.contas).join(', ')}\n`);
    process.exit(2);
  }
  return id;
}

function horaCurta(ms) {
  if (!ms) return '–';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function tabela(linhas) {
  const larguras = linhas[0].map((_, c) => Math.max(...linhas.map((l) => String(l[c]).length)));
  return linhas.map((l) => l.map((v, c) => String(v).padEnd(larguras[c])).join('  ').trimEnd()).join('\n');
}

async function status() {
  const candidatos = await contas.avaliarContas({ maxIdadeMs: 0 });
  const escolhida = contas.decidir(candidatos);
  const linhas = [['account', 'login', 'role', 'headroom', '5h session', '7d weekly', 'other', 'state']];
  for (const c of candidatos) {
    const janelas = c.sonda.uso ? c.sonda.uso.janelas : [];
    const janela = (chave) => janelas.find((j) => j.chave === chave);
    const fmt = (j) => (j ? `${Math.round(j.usado)}% (${horaCurta(j.renovaEm)})` : '–');
    const fmtCinco = (j) => (j || !c.sonda.uso ? fmt(j) : 'none');
    const outras = janelas
      .filter((j) => !['session', 'weekly_all'].includes(j.chave))
      .map((j) => `${j.rotulo.replace('Weekly ', '')} ${Math.round(j.usado)}%`);
    const situacao = [
      escolhida && escolhida.id === c.id ? 'router' : null,
      c.esgotada ? `exhausted until ${horaCurta(c.esgotada.ate)}` : null,
      c.sonda.ok || c.sonda.semLogin ? null : `probe: ${c.sonda.erro}`,
    ].filter(Boolean);
    linhas.push([
      c.id,
      contas.rotuloDoLogin(c.id, contas.identidade(c.id).email, c.sonda),
      PAPEIS[c.papel] || c.papel,
      c.folga == null ? '–' : `${c.folga}%`,
      fmtCinco(janela('session')),
      fmt(janela('weekly_all')),
      outras.join(', ') || '–',
      situacao.join('; ') || 'ok',
    ]);
  }
  console.log(tabela(linhas));
  console.log(`\nrouter would use now: ${escolhida ? escolhida.id : 'no account available'}`);
  avisarDuplicadas();
  if (contas.carregarConfig().ativo === false) console.log('switching is off: claude-auto hands everything to plain claude');
}

function avisarDuplicadas() {
  const cfg = contas.carregarConfig();
  for (const { email, organizacao, ids } of contas.contasDuplicadas(cfg)) {
    console.log(`\nwarning: ${ids.join(' and ')} are logged into the same account (${contas.rotuloDoLoginDaPasta({ email, organizacao })}), so switching between them changes nothing.`);
    console.log('log one of them into another account with claude-accounts login <id>; if the browser is already signed in, finish the sign-in in a private window.');
  }
  for (const id of Object.keys(cfg.contas)) {
    if (cfg.contas[id].pendente) continue;
    const outra = contas.usaDirPadrao(id, cfg)
      ? contas.temLoginProprio(id, cfg) && contas.loginProprioDeOutraConta(id, cfg)
      : contas.loginDeOutraContaDaFila(id, cfg);
    if (!outra) continue;
    console.log(`\nwarning: ${contas.dirPropria(id, cfg)}, the folder of ${id}, is signed in to ${contas.rotuloDoLoginDaPasta(outra)}, not to ${id}; no session opens there until it is fixed.`);
    console.log(`fix it with ${contas.comandoParaRefazerLoginProprio(id)} and pick the right organization on the sign-in page.`);
  }
}

function entrarParaAgentes(id, argumentos) {
  const cfg = contas.carregarConfig();
  const esperada = argumentos.includes('--new-org') ? null : contas.loginEsperadoDaConta(id, cfg);
  const args = argumentos.filter((a) => a !== '--new-org');
  fs.mkdirSync(contas.DIR_CONTAS, { recursive: true });
  const dir = fs.mkdtempSync(path.join(contas.DIR_CONTAS, `.login-agentes-${id}-`));
  contas.escreverJson(path.join(dir, '.claude.json'), { hasCompletedOnboarding: true });
  const env = { ...agentes.envDoSlot(), CLAUDE_CONFIG_DIR: dir };
  const filho = spawn(contas.resolverClaude(), ['auth', 'login', ...args], { env, stdio: 'inherit' });
  process.on('SIGINT', () => {});
  filho.on('exit', async (codigo) => {
    try {
      if (codigo !== 0) throw new Error('login cancelled');
      // O login dos agentes passa pela mesma conferência do login do terminal: guardado na conta errada, ele entraria
      // no ~/.claude numa troca e os agentes gastariam uma organização com o nome da outra.
      const conflito = contas.conflitoDoLogin(id, dir, cfg, esperada);
      if (conflito) {
        await agentes.apagarItem(contas.servicoDoDir(dir));
        console.log(`conflict: ${JSON.stringify(linhaDoConflito(conflito))}`);
        process.stderr.write(`claude-accounts: ${conflito.texto}; the agents login was not kept. Run claude-accounts login ${id} --agents again and pick the right organization on the sign-in page.\n`);
        process.exitCode = SAIDA_LOGIN_DE_OUTRA_CONTA;
        return;
      }
      const conta = await agentes.guardarLoginDoDir(id, dir);
      console.log(`agents login for ${id}: ${conta.emailAddress || 'unknown'}`);
      const esperado = contas.identidade(id).email;
      if (esperado && conta.emailAddress && esperado !== conta.emailAddress) {
        console.log(`warning: ${id} is ${esperado} in the terminal but this agents login is ${conta.emailAddress}`);
      }
    } catch (e) {
      process.stderr.write(`claude-accounts: ${e.message}\n`);
      process.exitCode = 1;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function statusDosAgentes() {
  const cfg = contas.carregarConfig();
  const noSlot = agentes.contaNoSlot(cfg);
  const linhas = [['account', 'login', 'agents']];
  for (const id of [...cfg.rota, ...cfg.reserva]) {
    const guardado = agentes.loginGuardado(id);
    const pronta =
      id === noSlot
        ? 'running the agents now'
        : agentes.loginUtilizavel(guardado)
          ? 'ready'
          : agentes.provaAdiada(guardado)
            ? 'expired, renewal retried by the background check'
            : guardado
            ? `stopped working: claude-accounts login ${id} --agents`
            : `missing: claude-accounts login ${id} --agents`;
    linhas.push([id, contas.identidade(id, cfg).email || 'not logged in', pronta]);
  }
  console.log(tabela(linhas));
  const real = agentes.contaRealVistaNoSlot();
  if (real !== undefined && real !== noSlot) {
    console.log(`\nthe ~/.claude login belongs to ${real || 'an account outside the queue'}, not ${noSlot}: run /login in a session in ~/.claude`);
  }
  const lista = (await agentes.listarAgentes()) || [];
  const paradas = lista.map((a) => agentes.paradoPelaConta(a)).filter(Boolean);
  const porMotivo = (motivo, texto) => {
    const delas = paradas.filter((p) => p.motivo === motivo);
    return `${delas.length} stopped by ${texto}${delas.length ? `: ${delas.map((p) => p.nome).join(', ')}` : ''}`;
  };
  console.log(`\n${lista.length} agents, ${porMotivo('limite', 'a limit')}, ${porMotivo('auth', 'a refused login')}`);
}

// O login do terminal da conta, ou, com --own-folder, o da pasta própria da conta do ~/.claude (onde as sessões do VS
// Code dela abrem). Um login que caiu em outra conta não fica: o mesmo e-mail em duas organizações entra sem aviso na
// que o navegador já usa, e a sessão gastaria uma conta com o nome da outra. Fora do ~/.claude ele sai na hora; no
// ~/.claude, que é o do terminal e o dos agentes, fica e o erro diz como refazer.
function entrar(id, args) {
  const cfg = contas.carregarConfig();
  const naPropria = args.includes('--own-folder');
  // Lido antes do login, que regrava a pasta: quem a conta era.
  const esperada = args.includes('--new-org') ? null : contas.loginEsperadoDaConta(id, cfg);
  const resto = args.filter((a) => a !== '--own-folder' && a !== '--new-org');
  const env = naPropria && contas.usaDirPadrao(id, cfg)
    ? { ...process.env, CLAUDE_AUTO_CONTA: id, CLAUDE_CONFIG_DIR: contas.dirPropria(id, cfg) }
    : contas.envDaConta(id, process.env, cfg);
  contas.prepararSessao(id, env, cfg);
  const filho = spawn(contas.resolverClaude(), ['auth', 'login', ...resto], { env, stdio: 'inherit' });
  process.on('SIGINT', () => {});
  filho.on('exit', (codigo) => {
    if (codigo !== 0) process.exit(codigo ?? 1);
    const dir = env.CLAUDE_CONFIG_DIR || contas.DIR_PRINCIPAL;
    const conflito = contas.conflitoDoLogin(id, dir, contas.carregarConfig(), esperada);
    if (!conflito) {
      console.log(`${id} is logged in as ${contas.rotuloDoLoginDaPasta(contas.loginDaPasta(dir)) || 'unknown'}`);
      if (contas.liberarSeMotivo(id, ['auth'], 'login refeito')) console.log(`${id} is back in the queue`);
      avisarDuplicadas();
      process.exit(0);
    }
    const refazer = naPropria ? contas.comandoParaRefazerLoginProprio(id) : `claude-accounts login ${id}`;
    // A linha `conflict:` é para o assistente do Monitor, que mostra quem entrou e a conta repetida e oferece autorizar
    // de novo. Ela sai antes do logout, que apaga o login do .claude.json da pasta.
    console.log(`conflict: ${JSON.stringify(linhaDoConflito(conflito))}`);
    const fim = () => {
      process.stderr.write(`claude-accounts: ${conflito.texto}; ${env.CLAUDE_CONFIG_DIR ? 'signed out of it. ' : ''}Run ${refazer} again and pick the right organization on the sign-in page.\n`);
      process.exit(SAIDA_LOGIN_DE_OUTRA_CONTA);
    };
    if (!env.CLAUDE_CONFIG_DIR) return fim();
    spawn(contas.resolverClaude(), ['auth', 'logout'], { env, stdio: 'ignore' }).on('exit', fim).on('error', fim);
  });
}

// A linha `conflict:` que o assistente do Monitor lê: a conta da fila de quem é o login (ou null), quem entrou, e, quando
// a conta tinha um login conhecido, qual era (`expected`), para dizer em que organização entrar.
function linhaDoConflito(conflito) {
  const esperada = conflito.esperada && conflito.esperada.conta;
  return {
    account: conflito.outra,
    ...(conflito.login.conta || {}),
    ...(esperada ? { expected: { emailAddress: esperada.emailAddress || null, organizationName: esperada.organizationName || null, organizationUuid: esperada.organizationUuid || null } } : {}),
  };
}

function ligar(ativo) {
  contas.atualizarConfig((salvo) => ({ ...salvo, ativo }));
  console.log(ativo ? 'account switching is on' : 'account switching is off: claude-auto now opens plain claude');
}

function adicionar(args) {
  const id = args[0];
  if (!id || !/^[a-z0-9][a-z0-9._-]*$/.test(id) || id === contas.principal()) {
    process.stderr.write('usage: claude-accounts add <id> [--name N] [--reserve | --pending]  (lowercase id, no spaces)\n');
    process.exit(2);
  }
  // Pendente: a conta que o assistente do Monitor cria antes do login fica fora da fila (nenhuma sessão abre nela) até
  // ele concluir; um assistente largado no meio não deixa conta para trás, e o Monitor apaga as pendentes que achar.
  const pendente = args.includes('--pending');
  contas.atualizarConfig((salvo, atual) => {
    const nome = opcao(args, ['--name', '--nome'], (atual.contas[id] || {}).nome || id);
    const rota = atual.rota.filter((c) => c !== id);
    const reserva = atual.reserva.filter((c) => c !== id);
    const { pendente: _, ...antes } = atual.contas[id] || {};
    if (!pendente) (args.includes('--reserve') || args.includes('--reserva') ? reserva : rota).push(id);
    const conta = pendente ? { ...antes, nome, pendente: true } : { ...antes, nome };
    return { ...salvo, contas: { ...atual.contas, [id]: conta }, rota, reserva };
  });
  const cfg = contas.carregarConfig();
  contas.prepararConta(id);
  console.log(`account ${id} ready at ${contas.dirDaConta(id)}`);
  console.log(`route: ${cfg.rota.join(', ')}${cfg.reserva.length ? ` | reserve: ${cfg.reserva.join(', ')}` : ''}`);
  console.log(`next step: claude-accounts login ${id}`);
}

function rodarClaude(id, args) {
  contas.prepararConta(id);
  const filho = spawn(contas.resolverClaude(), args, { env: contas.envDaConta(id), stdio: 'inherit' });
  process.on('SIGINT', () => {});
  filho.on('exit', (codigo) => process.exit(codigo ?? 1));
}

async function main() {
  const [bruto, ...args] = process.argv.slice(2);
  const comando = SINONIMOS[bruto] || bruto;
  switch (comando) {
    case 'pick': {
      const r = await contas.escolher();
      if (args.includes('--json')) {
        const candidatos = r.candidatos.map(({ id, papel, folga, esgotada, logada }) => ({ id, role: PAPEIS[papel] || papel, headroom: folga, exhausted: esgotada, loggedIn: logada }));
        console.log(JSON.stringify({ account: r.escolhida, headroom: r.folga, candidates: candidatos }, null, 2));
      } else {
        console.log(r.escolhida || '');
      }
      if (!r.escolhida) process.exitCode = 1;
      break;
    }
    case 'status':
      await status();
      break;
    case 'on':
    case 'off':
      ligar(comando === 'on');
      break;
    case 'add':
      adicionar(args);
      break;
    case 'login':
      if (args.includes('--agents') && args.includes('--own-folder')) {
        process.stderr.write('claude-accounts: --agents and --own-folder do not go together\n');
        process.exit(2);
      } else if (args.includes('--agents')) entrarParaAgentes(exigirConta(args[0]), args.slice(1).filter((a) => a !== '--agents'));
      else entrar(exigirConta(args[0]), args.slice(1));
      break;
    case 'agents':
      if (args[0] === 'use') {
        const r = await agentes.trocarSlot(exigirConta(args[1]), 'manual');
        console.log(r.acao === 'ocupado' ? 'another switch is running, try again' : r.mudou ? `agents now run on ${r.para} (was ${r.de})` : `agents already run on ${r.para}`);
        if (r.acao === 'ocupado') process.exitCode = 1;
      } else {
        await statusDosAgentes();
      }
      break;
    case '_vigiar': {
      const vigia = await agentes.vigiar();
      const renovacao = await renovar.renovarParadas().catch((e) => ({ acao: 'erro', erro: e.message }));
      console.log(JSON.stringify({ ...vigia, renovacao }));
      break;
    }
    case 'refresh': {
      const ids = args[0] ? [exigirConta(args[0])] : null;
      const r = await renovar.renovarParadas({ ids, forcar: true });
      if (r.acao === 'ocupado') {
        console.log('another refresh is running, try again');
        process.exitCode = 1;
        break;
      }
      const feitas = Object.entries(r.contas);
      if (!feitas.length && ids && contas.usaDirPadrao(ids[0])) {
        console.log(`${ids[0]}: its login is the one in ~/.claude, the agents slot, which only the claude processes there renew; if the agents stopped on a refused login, run /login in a session in ~/.claude`);
      } else if (!feitas.length) console.log(ids ? `${ids[0]}: login is not expired, nothing to renew` : 'no expired login outside ~/.claude');
      for (const [id, f] of feitas) {
        if (f.resultado === 'renovado') console.log(`${id}: renewed until ${horaCurta(f.ate)}`);
        else if (f.resultado === 'em-uso') console.log(`${id}: ${f.processos} claude process(es) use its folder; the CLI there renews it`);
        else console.log(`${id}: not renewed (${f.erro}); run claude-accounts login ${id}`);
      }
      break;
    }
    case 'sync': {
      const cfg = contas.carregarConfig();
      for (const id of Object.keys(cfg.contas)) {
        contas.prepararConta(id);
        console.log(`${id}: ${contas.dirDaConta(id, cfg)}`);
      }
      break;
    }
    case 'switches': {
      const trocas = contas.lerTrocas(Number(opcao(args, '-n', 20)));
      if (!trocas.length) console.log('no switches recorded');
      else console.log(tabela([['when', 'switch', 'reason', 'session'], ...trocas.map((t) => [horaCurta(t.em), `${t.de} → ${t.para}`, t.motivo, (t.sessao || '–').slice(0, 8)])]));
      break;
    }
    case 'release':
      contas.liberar(exigirConta(args[0]));
      console.log(`${args[0]} released`);
      break;
    case 'env': {
      const id = exigirConta(args[0]);
      const env = contas.envDaConta(id, {});
      console.log(env.CLAUDE_CONFIG_DIR ? `export CLAUDE_CONFIG_DIR='${env.CLAUDE_CONFIG_DIR}'` : 'unset CLAUDE_CONFIG_DIR');
      break;
    }
    case 'run':
      rodarClaude(exigirConta(args[0]), args.slice(1));
      break;
    case 'as':
      process.exitCode = await como.rodar(args);
      break;
    case 'accesses': {
      const acessos = como.lerAcessos(Number(opcao(args, '-n', 20)));
      if (!acessos.length) console.log('no tasks run with as');
      else {
        console.log(tabela([
          ['when', 'from', 'account', 'login', 'tools', 'exit', 'request'],
          ...acessos.map((a) => [horaCurta(a.em), a.de || 'terminal', a.conta, [a.login, a.organizacao].filter(Boolean).join(', '),
            (a.ferramentas || []).join(','), a.codigo ?? '–', String(a.pedido || '').replace(/\s+/g, ' ').slice(0, 60)]),
        ]));
      }
      break;
    }
    case '_trocar': {
      const de = opcao(args, '--de');
      const motivo = opcao(args, '--motivo', 'limite');
      contas.marcarEsgotada(de, null, motivo);
      // A sessão só continua numa conta da organização em que ela nasceu: a do transcript, ou, se ele ainda não existe,
      // a da conta de onde ela sai. Transcript sem o dono (sessão de antes dele) não restringe nada.
      const sessao = opcao(args, '--sessao');
      const org = contas.orgDonaDaSessao(sessao) || (contas.transcriptDaSessao(sessao) ? null : contas.orgDaConta(de));
      const r = await contas.escolher({ excluir: [de, ...contas.contasDeOutraOrg(org)] });
      if (!r.escolhida) {
        console.log('{}');
        break;
      }
      contas.prepararConta(r.escolhida);
      contas.registrarTroca({ de, para: r.escolhida, motivo, sessao: opcao(args, '--sessao') });
      const env = contas.envDaConta(r.escolhida, {});
      console.log(JSON.stringify({ para: r.escolhida, configDir: env.CLAUDE_CONFIG_DIR || null }));
      break;
    }
    default:
      process.stdout.write(AJUDA);
      if (bruto && !['help', '-h', '--help', 'ajuda'].includes(bruto)) process.exitCode = 2;
  }
}

main().catch((e) => {
  process.stderr.write(`claude-accounts: ${e.message}\n`);
  process.exit(1);
});
