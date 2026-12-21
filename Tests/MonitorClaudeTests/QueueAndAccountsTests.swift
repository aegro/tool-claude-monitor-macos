import Foundation
import Testing
import AppKit
@testable import MonitorClaude

struct QueueAndAccountsTests {
    let home = URL(fileURLWithPath: "/Users/exemplo/.claude-accounts")
    let defaultDirectory = URL(fileURLWithPath: "/Users/exemplo/.claude")

    private func tempConfig(_ json: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("monitor-queue-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let url = dir.appendingPathComponent("config.json")
        try Data(json.utf8).write(to: url)
        return url
    }

    private func read(_ url: URL) throws -> [String: Any] {
        try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    // MARK: names

    @Test func siglaUsaOParentesesAsIniciaisOuAsDuasPrimeirasLetras() {
        #expect(AccountRouter.monogram(for: "Thomas (Aegro)") == "AE")
        #expect(AccountRouter.monogram(for: "Thomas (Max)") == "MA")
        #expect(AccountRouter.monogram(for: "Squad Compare") == "SC")
        #expect(AccountRouter.monogram(for: "pessoal") == "PE")
        #expect(AccountRouter.monogram(for: "Ação Única") == "AU")
        #expect(AccountRouter.monogram(for: "") == "?")
        #expect(AccountRouter.monogram(for: "Conta (Time de Dados)") == "TD")
        #expect(AccountRouter.monogram(for: "squad.financeiro2") == "SF2")
        #expect(AccountRouter.monogram(for: "squad.financeiro") == "SF")
        #expect(AccountRouter.monogram(for: "pessoal3") == "PE3")
        #expect(AccountRouter.monogram(for: "squad.financeiro12") == "S12")
        #expect(AccountRouter.monogram(for: "Conta 2") == "C2")
        #expect(AccountRouter.monogram(for: "2024") == "20")
    }

    @Test func slugSemAcentoUnicoEComTamanhoLimitado() {
        #expect(AccountRouter.slug(for: "Thomas (Max)", taken: []) == "thomas-max")
        #expect(AccountRouter.slug(for: "Ação Única", taken: []) == "acao-unica")
        #expect(AccountRouter.slug(for: "Thomas (Max)", taken: ["thomas-max"]) == "thomas-max-2")
        #expect(AccountRouter.slug(for: "Thomas (Max)", taken: ["thomas-max", "thomas-max-2"]) == "thomas-max-3")
        #expect(AccountRouter.slug(for: "!!!", taken: []) == "conta")
        #expect(AccountRouter.slug(for: String(repeating: "a", count: 80), taken: []).count == 32)
    }

    @Test func siglaDaConfigVenceADerivada() throws {
        let cfg = try #require(AccountRouter.parseConfig(Data(#"""
        { "contas": { "principal": { "nome": "Thomas (Aegro)" }, "max": { "nome": "Thomas (Max)", "sigla": "mx" } },
          "rota": ["principal", "max"] }
        """#.utf8), home: home, defaultDirectory: defaultDirectory))
        #expect(cfg.accounts.map(\.monogram) == ["AE", "MX"])
    }

    @Test func contaRepetidaNaRotaOuNaReservaViraUmaSo() throws {
        let cfg = try #require(AccountRouter.parseConfig(Data(#"""
        { "contas": { "principal": {}, "max": {}, "extra": {} },
          "rota": ["max", "principal", "max"], "reserva": ["extra", "extra", "max"] }
        """#.utf8), home: home, defaultDirectory: defaultDirectory))
        #expect(cfg.accounts.map(\.id) == ["max", "principal", "extra"])
    }

    @Test func principalComPastaPropriaNaoMoraNoClaudePadrao() throws {
        let padrao = try #require(AccountRouter.parseConfig(Data(#"{ "contas": { "principal": {} } }"#.utf8),
                                                            home: home, defaultDirectory: defaultDirectory))
        #expect(padrao.principalUsesDefaultDirectory)
        let propria = try #require(AccountRouter.parseConfig(Data(#"""
        { "contas": { "principal": { "dir": "~/outra" }, "max": {} }, "rota": ["principal", "max"] }
        """#.utf8), home: home, defaultDirectory: defaultDirectory))
        #expect(!propria.principalUsesDefaultDirectory)
        #expect(!propria.accounts.contains { $0.usesDefaultDirectory })
    }

    @Test func tirarDaFilaNuncaDeixaARotaVazia() {
        let semReserva = AccountRouter.queue(removing: "max", route: ["max"], reserve: [], principal: "principal")
        #expect(semReserva.route == ["principal"] && semReserva.reserve.isEmpty)
        let comReserva = AccountRouter.queue(removing: "max", route: ["max"], reserve: ["extra", "outra"], principal: "principal")
        #expect(comReserva.route == ["extra"] && comReserva.reserve == ["outra"])
        let daReserva = AccountRouter.queue(removing: "extra", route: ["principal"], reserve: ["extra"], principal: "principal")
        #expect(daReserva.route == ["principal"] && daReserva.reserve.isEmpty)
    }

    // MARK: config writes

    @Test func salvarAFilaEscreveRotaReservaEPreferida() throws {
        let url = try tempConfig(#"{ "contas": { "principal": {}, "max": {}, "compare": {} }, "rota": ["principal"], "outra": 1 }"#)
        try AccountRouter.saveQueue(route: ["max", "principal"], reserve: ["compare"], strategy: .order, at: url)
        var root = try read(url)
        #expect(root["rota"] as? [String] == ["max", "principal"])
        #expect(root["reserva"] as? [String] == ["compare"])
        #expect(root["preferida"] as? String == "max")
        #expect(root["outra"] as? Int == 1)

        try AccountRouter.saveQueue(route: ["max", "principal"], reserve: ["compare"], strategy: .headroom, at: url)
        root = try read(url)
        #expect(root["preferida"] == nil)
        let cfg = try #require(AccountRouter.parseConfig(Data(contentsOf: url), home: home, defaultDirectory: defaultDirectory))
        #expect(cfg.strategy == .headroom)
    }

    @Test func filaSemNinguemNaRotaERecusada() throws {
        let url = try tempConfig(#"{ "contas": { "principal": {} } }"#)
        #expect(throws: AccountRouter.EmptyRoute.self) {
            try AccountRouter.saveQueue(route: [], reserve: ["principal"], strategy: .order, at: url)
        }
    }

    @Test func renomearGuardaNomeESiglaEApagaASiglaVazia() throws {
        let url = try tempConfig(#"{ "contas": { "max": { "nome": "max", "dir": "~/x" } } }"#)
        try AccountRouter.renameAccount("max", name: "  Thomas (Max) ", monogram: "mx2z", at: url)
        var entry = try #require((try read(url)["contas"] as? [String: Any])?["max"] as? [String: Any])
        #expect(entry["nome"] as? String == "Thomas (Max)")
        #expect(entry["sigla"] as? String == "MX2")
        #expect(entry["dir"] as? String == "~/x")
        try AccountRouter.renameAccount("max", name: "", monogram: " ", at: url)
        entry = try #require((try read(url)["contas"] as? [String: Any])?["max"] as? [String: Any])
        #expect(entry["nome"] as? String == "Thomas (Max)")
        #expect(entry["sigla"] == nil)
    }

    @Test func renomearContaQueSaiuDaConfigNaoCriaEntradaOrfa() throws {
        let url = try tempConfig(#"{ "principal": "principal", "contas": { "max": { "nome": "max" } } }"#)
        try AccountRouter.renameAccount("removida", name: "X", monogram: "", onlyIfListed: true, at: url)
        #expect((try read(url)["contas"] as? [String: Any])?["removida"] == nil)
        try AccountRouter.renameAccount("max", name: "Max", monogram: "", onlyIfListed: true, at: url)
        #expect(((try read(url)["contas"] as? [String: Any])?["max"] as? [String: Any])?["nome"] as? String == "Max")
        // The principal can live outside `contas` and is still renamed.
        try AccountRouter.renameAccount("principal", name: "Eu", monogram: "", onlyIfListed: true, at: url)
        #expect(((try read(url)["contas"] as? [String: Any])?["principal"] as? [String: Any])?["nome"] as? String == "Eu")
    }

    @Test func linhaSoSalvaQuandoAPessoaEditou() {
        // Nothing typed: no save, whatever the fields show (a derived monogram, a 4-letter one, an empty one).
        #expect(AccountQueue.renameToSave(name: "Foo", monogram: "FO", edited: false) == nil)
        #expect(AccountQueue.renameToSave(name: "Foo", monogram: "", edited: false) == nil)
        #expect(AccountQueue.renameToSave(name: "Foo", monogram: "abcd", edited: false) == nil)
        // An edit always saves, normalized the way the config stores it, even back to the saved pair (A, B, A).
        let pair = AccountQueue.renameToSave(name: "  Foo ", monogram: " abcd ", edited: true)
        #expect(pair?.name == "Foo")
        #expect(pair?.monogram == "ABC")
        #expect(AccountQueue.renameToSave(name: "Foo", monogram: "FO", edited: true)?.monogram == "FO")
        // An empty name stays empty, which keeps the saved one; an empty monogram goes back to the derived one.
        let cleared = AccountQueue.renameToSave(name: "  ", monogram: " ", edited: true)
        #expect(cleared?.name == "")
        #expect(cleared?.monogram == "")
    }

    @Test func configIlegivelNaoESobrescrita() throws {
        let url = try tempConfig("{ quebrado")
        #expect(throws: AccountRouter.UnreadableConfig.self) {
            try AccountRouter.saveQueue(route: ["a"], reserve: [], strategy: .order, at: url)
        }
        #expect(try String(contentsOf: url, encoding: .utf8) == "{ quebrado")
    }

    @Test func leituraDoRoteadorComAHoraDeQuandoFoiLida() throws {
        let data = Data(#"""
        { "principal": { "plano": "team", "ok": false, "erro": "HTTP 429", "limitada": true, "esperarAte": 1791502673220,
                         "verificadoEm": 1791502553000, "usoDe": 1791502028000,
                         "uso": { "cinco": { "usado": 33 }, "janelas": [
                           { "chave": "weekly_all", "rotulo": "Weekly (7d)", "usado": 71, "renovaEm": 1791630000164, "severidade": "normal" },
                           { "chave": "session", "rotulo": "Session (5h)", "usado": 33, "renovaEm": 1791514800164, "severidade": "normal" },
                           { "chave": "weekly_scoped", "rotulo": "Weekly Fable", "usado": 0, "renovaEm": 1791630000000 } ] } },
          "max": { "ok": true, "verificadoEm": 1791502589000,
                   "uso": { "janelas": [ { "chave": "session", "usado": 0, "renovaEm": null } ] } },
          "sem-leitura": { "ok": false, "erro": "HTTP 401", "verificadoEm": 1791502589000 },
          "falhou-sem-data": { "ok": false, "verificadoEm": 1, "uso": { "janelas": [ { "chave": "session", "usado": 5 } ] } }
        }
        """#.utf8)
        let readings = AccountRouter.parseRouterReadings(data)
        #expect(Set(readings.keys) == ["principal", "max"])
        let principal = try #require(readings["principal"])
        #expect(principal.snapshot.fetchedAt == Date(timeIntervalSince1970: 1_791_502_028))
        #expect(abs((principal.waitUntil?.timeIntervalSince1970 ?? 0) - 1_791_502_673.22) < 0.01)
        #expect(principal.snapshot.windows.map(\.key) == ["session", "weekly_all", "weekly_scoped:Fable"])
        #expect(principal.snapshot.session?.utilization == 33)
        #expect(principal.snapshot.windows.last?.title == "Semana · Fable")
        #expect(readings["max"]?.snapshot.fetchedAt == Date(timeIntervalSince1970: 1_791_502_589))
        #expect(readings["max"]?.snapshot.session?.resetsAt == nil)
        #expect(AccountRouter.parseRouterReadings(Data("[]".utf8)).isEmpty)
    }

    @Test func motivoDaTrocaEmPalavras() {
        #expect(AccountRouter.reasonText("five_hour") == "limite de 5h")
        #expect(AccountRouter.reasonText("seven_day_opus") == "limite da semana")
        #expect(AccountRouter.reasonText("agents preventiva") == "quase no limite, agentes")
        #expect(AccountRouter.reasonText("algo") == "algo")
    }

    // MARK: queue

    private func snapshot(session: Double, weekly: Double, sessionReset: TimeInterval = 3600) -> UsageSnapshot {
        var s = UsageSnapshot()
        s.windows = [
            LimitWindow(key: "session", title: "Sessão · 5h", utilization: session, resetsAt: Date().addingTimeInterval(sessionReset),
                        severity: "normal", isSession: true, isActive: true),
            LimitWindow(key: "weekly_all", title: "Semana", utilization: weekly, resetsAt: Date().addingTimeInterval(86_400),
                        severity: "normal", isSession: false, isActive: true),
        ]
        return s
    }

    private func entry(_ id: String, _ role: AccountRouter.Account.Role = .route, used: Double, login: Bool = true,
                       exhausted: Date? = nil, live: Bool = false) -> AccountQueue.Entry {
        AccountQueue.Entry(id: id, label: id.capitalized, monogram: id.prefix(2).uppercased(), role: role, plan: nil,
                           email: nil, organization: nil, snapshot: snapshot(session: used, weekly: used),
                           hasLogin: login, agentsLogin: true, exhaustedUntil: exhausted, isLive: live)
    }

    @Test func seguirAOrdemAbreNaPrimeiraComFolgaEAProximaEADaFila() {
        let q = AccountQueue(entries: [entry("aegro", used: 40), entry("max", used: 0), entry("compare", .reserve, used: 46)],
                             strategy: .order, enabled: true, configured: true)
        #expect(q.newSessions() == "aegro")
        #expect(q.next(after: "aegro") == "max")
        #expect(q.next(after: "max") == "aegro")
    }

    @Test func maisFolgaAbreNaQueTemMaisFolga() {
        let q = AccountQueue(entries: [entry("aegro", used: 40), entry("max", used: 0), entry("compare", .reserve, used: 0)],
                             strategy: .headroom, enabled: true, configured: true)
        #expect(q.newSessions() == "max")
        #expect(q.next(after: "max") == "aegro")
    }

    @Test func esgotadaESemLoginSaemDaEscolhaEAReservaEntra() {
        let soon = Date().addingTimeInterval(1800)
        let q = AccountQueue(entries: [entry("aegro", used: 100, exhausted: soon), entry("max", used: 10, login: false),
                                       entry("compare", .reserve, used: 46)],
                             strategy: .order, enabled: true, configured: true)
        #expect(q.newSessions() == "compare")
        #expect(q.next(after: "compare") == nil)
    }

    /// The router moved the agents off the preferred account for the pace while it still had the reserve's 3 points:
    /// new sessions stay there, and the menu bar showed its 97 % with the agents already spending the next account.
    @Test func barraDeMenuSegueOsAgentesQuandoORoteadorOsTiraDaPreferida() {
        let q = AccountQueue(entries: [entry("aegro", used: 97), entry("max", used: 93),
                                       entry("time", used: 2)],
                             strategy: .order, enabled: true, reserveBelow: 3, configured: true, agents: "time",
                             agentsRunning: true)
        #expect(q.newSessions() == "aegro")
        #expect(q.focus() == "time")

        let together = AccountQueue(entries: q.entries, strategy: .order, enabled: true, reserveBelow: 3,
                                    configured: true, agents: "aegro", agentsRunning: true)
        #expect(together.focus() == "aegro")
    }

    @Test func barraDeMenuMostraAContaEscolhidaEnquantoAsSessoesAbremNela() {
        let pinned = AccountQueue(entries: [entry("aegro", used: 10), entry("time", used: 2)],
                                  strategy: .order, enabled: true, configured: true, pinned: "time", agents: "aegro")
        #expect(pinned.focus() == "time")

        let pinnedOut = AccountQueue(entries: [entry("aegro", used: 10), entry("time", used: 100)],
                                     strategy: .order, enabled: true, configured: true, pinned: "time",
                                     agents: "aegro")
        #expect(pinnedOut.newSessions() == "aegro")
        #expect(pinnedOut.focus() == "aegro")
    }

    @Test func semContaDosAgentesNaFilaABarraFicaComAsSessoesNovas() {
        let unknown = AccountQueue(entries: [entry("aegro", used: 40), entry("time", used: 2)],
                                   strategy: .order, enabled: true, configured: true)
        #expect(unknown.focus() == "aegro")
        let gone = AccountQueue(entries: unknown.entries, strategy: .order, enabled: true, configured: true,
                                agents: "sumiu")
        #expect(gone.focus() == "aegro")
    }

    @Test func trocaDesligadaAbreNaPrincipalSemProxima() {
        let q = AccountQueue(entries: [entry("aegro", used: 100), entry("max", used: 0)],
                             strategy: .order, enabled: false, configured: true)
        #expect(q.newSessions() == "aegro")
        #expect(q.next(after: "aegro") == nil)
        // Plain claude opens on ~/.claude, whatever the order of the queue.
        let moved = AccountQueue(entries: [entry("max", used: 0), entry("aegro", used: 10)],
                                 strategy: .order, enabled: false, configured: true, principal: "aegro")
        #expect(moved.newSessions() == "aegro")
        let gone = AccountQueue(entries: [entry("max", used: 0)], strategy: .order, enabled: false, configured: true,
                                principal: "sumiu")
        #expect(gone.newSessions() == "max")
    }

    // MARK: commands

    @Test func comandoNaoEsperaUmAjudanteQueFicouComOPipe() throws {
        let pidFile = FileManager.default.temporaryDirectory.appendingPathComponent("monitor-ajudante-\(UUID().uuidString)")
        // The background sleep goes away however the test ends.
        defer {
            if let pid = pid_t((try? String(contentsOf: pidFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "") {
                kill(pid, SIGKILL)
            }
            try? FileManager.default.removeItem(at: pidFile)
        }
        let started = Date()
        let result = AccountRouter.run(URL(fileURLWithPath: "/bin/sh"),
                                       ["-c", "sleep 30 & echo $! > '\(pidFile.path)'; echo pronto"], timeout: 20)
        #expect(Date().timeIntervalSince(started) < 6)
        #expect(result.ok && result.output.contains("pronto"))
    }

    @Test func comandoQuePassaDoPrazoEEncerrado() {
        let started = Date()
        let result = AccountRouter.run(URL(fileURLWithPath: "/bin/sh"), ["-c", "echo antes; exec sleep 30"], timeout: 1)
        #expect(Date().timeIntervalSince(started) < 6)
        #expect(!result.ok)
        #expect(result.output.contains("antes"))
    }

    /// The limit holds with every utility-QoS worker busy, the state of a 3-core CI runner: it is kept by the
    /// waiting thread, not by a timer on a global queue that fires only when a worker frees up. What is measured
    /// is when the SIGTERM lands, which the command records itself, not how long the cleanup after it takes: that
    /// part is slow on the runner and is not the limit.
    @Test func prazoValeComAsFilasGlobaisOcupadas() async throws {
        let mark = FileManager.default.temporaryDirectory.appendingPathComponent("monitor-sigterm-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: mark) }
        let spinUntil = Date().addingTimeInterval(3)
        for _ in 0..<64 { DispatchQueue.global(qos: .utility).async { while Date() < spinUntil {} } }
        let started = Date()
        // The loop keeps the shell alive until its own SIGTERM: with `sleep 30 & wait` the child is signalled
        // first and the shell can exit on its own before the trap ever runs.
        let script = "trap \"touch '\(mark.path)'; exit 0\" TERM; while :; do sleep 0.05; done"
        let result = await Blocking.run { AccountRouter.run(URL(fileURLWithPath: "/bin/sh"), ["-c", script], timeout: 0.3) }
        let attributes = try FileManager.default.attributesOfItem(atPath: mark.path)
        let signalled = try #require(attributes[.modificationDate] as? Date)
        // A timer on a busy global queue would fire only when the spin ends, 3 s in.
        #expect(signalled.timeIntervalSince(started) < 1.5)
        #expect(result.interrupted)
    }

    /// A command that exits in time, with Foundation's exit notice late (the 3-core CI runner delays it by over a
    /// second), is a zombie at the deadline: it has to read as exited, or its answer is thrown away as a timeout.
    @Test func comandoQueSaiuMasNaoFoiColhidoContaComoEncerrado() throws {
        var pid: pid_t = 0
        var argv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sh"), strdup("-c"), strdup("exit 0"), nil]
        defer { argv.forEach { free($0) } }
        // Required before the cleanup: with a failed spawn the pid stays 0, and kill(0) and waitpid(0) would act on
        // the whole process group, the test runner included.
        try #require(posix_spawn(&pid, "/bin/sh", nil, nil, &argv, environ) == 0 && pid > 0)
        var status: Int32 = 0
        defer { waitpid(pid, &status, 0) }
        // Not reaped: still found by kill(pid, 0) once it has exited.
        let deadline = Date().addingTimeInterval(5)
        while !AccountRouter.hasExited(pid) && Date() < deadline { usleep(20_000) }
        #expect(AccountRouter.hasExited(pid))
        #expect(kill(pid, 0) == 0)

        var running: pid_t = 0
        var sleepArgv: [UnsafeMutablePointer<CChar>?] = [strdup("/bin/sleep"), strdup("30"), nil]
        defer { sleepArgv.forEach { free($0) } }
        try #require(posix_spawn(&running, "/bin/sleep", nil, nil, &sleepArgv, environ) == 0 && running > 0)
        defer { kill(running, SIGKILL); waitpid(running, &status, 0) }
        #expect(!AccountRouter.hasExited(running))
    }

    @Test func filhoQueIgnoraOSigtermMorreJuntoComOComandoNoPrazo() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("monitor-prazo-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let pidFile = dir.appendingPathComponent("filho.pid")
        // The ignored SIGTERM is inherited by the child, like a helper that traps it.
        _ = AccountRouter.run(URL(fileURLWithPath: "/bin/sh"),
                              ["-c", "trap '' TERM; sleep 30 & echo $! > '\(pidFile.path)'; wait"], timeout: 1)
        let child = pid_t(try String(contentsOf: pidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
        #expect(child > 0)
        let deadline = Date().addingTimeInterval(4)
        while kill(child, 0) == 0 && Date() < deadline { try? await Task.sleep(nanoseconds: 50_000_000) }
        let alive = kill(child, 0) == 0
        if alive { kill(child, SIGKILL) }
        #expect(!alive)
    }

    @Test func moverDentroDaRotaParaAReservaEDeVolta() throws {
        let ids = ["aegro", "max", "compare"]
        // Combined list: aegro(0) max(1) [divider](2) compare(3)
        let up = try #require(AccountQueue.moving(ids, reserveFrom: 2, id: "max", to: 0))
        #expect(up.route == ["max", "aegro"] && up.reserve == ["compare"])
        // Dropped on a row, the account takes that row's place; dropped on the divider, it crosses it.
        let onRow = try #require(AccountQueue.moving(ids, reserveFrom: 2, id: "max", to: 3))
        #expect(onRow.route == ["aegro"] && onRow.reserve == ["compare", "max"])
        let onDivider = try #require(AccountQueue.moving(ids, reserveFrom: 2, id: "max", to: 2))
        #expect(onDivider.route == ["aegro"] && onDivider.reserve == ["max", "compare"])
        let toEnd = try #require(AccountQueue.moving(ids, reserveFrom: 2, id: "aegro", to: ids.count))
        #expect(toEnd.route == ["max"] && toEnd.reserve == ["compare", "aegro"])
        let back = try #require(AccountQueue.moving(ids, reserveFrom: 2, id: "compare", to: 2))
        #expect(back.route == ["aegro", "max", "compare"] && back.reserve.isEmpty)
        #expect(AccountQueue.moving(["aegro", "max"], reserveFrom: 1, id: "aegro", to: 2) == nil)
        #expect(AccountQueue.moving(ids, reserveFrom: 2, id: "sumiu", to: 0) == nil)
    }

    @Test func fraseDeStatusFalaEmTempoEDizQuemVemDepois() {
        let now = Date(timeIntervalSince1970: 1_791_000_000)
        let q = AccountQueue(entries: [entry("aegro", used: 33, live: true), entry("max", used: 0),
                                       entry("compare", .reserve, used: 46)],
                             strategy: .order, enabled: true, configured: true)
        let fiveHour = snapshot(session: 33, weekly: 33).session!
        let safe = AccountQueue.statusLine(queue: q, inUse: "aegro", outlook: .safe(rate: 17, reset: 2 * 3600, window: fiveHour), now: now)
        #expect(safe.hasPrefix("Dá para ir até o reset das \(Fmt.clock(now.addingTimeInterval(7200)))."))
        #expect(safe.hasSuffix("Se bater o limite, segue na Max."))
        let cap = AccountQueue.statusLine(queue: q, inUse: "aegro",
                                          outlook: .willHitCap(exhaustIn: 1800, reset: 7200, rate: 45, minutes: 30, aheadOfPace: true,
                                                               window: fiveHour),
                                          now: now)
        #expect(cap.hasPrefix("No ritmo atual, acaba às \(Fmt.clock(now.addingTimeInterval(1800)))"))

        let off = AccountQueue(entries: q.entries, strategy: .order, enabled: false, configured: true)
        #expect(AccountQueue.statusLine(queue: off, inUse: "aegro", outlook: nil, now: now)
                == "A troca automática está desligada: as sessões ficam nesta conta.")

        let single = AccountQueue(entries: [entry("aegro", used: 33, live: true)], strategy: .order, enabled: false, configured: false)
        #expect(AccountQueue.statusLine(queue: single, inUse: "aegro", outlook: .measuring, now: now)
                == "Medindo o ritmo desta janela.")

        let lastOne = AccountQueue(entries: [entry("aegro", used: 33, live: true), entry("compare", .reserve, used: 46)],
                                   strategy: .order, enabled: true, configured: true)
        #expect(AccountQueue.statusLine(queue: lastOne, inUse: "aegro", outlook: nil, now: now)
                == "Se bater o limite, segue na Compare, da reserva.")
    }

    // MARK: assistant

    @MainActor @Test func enderecoDoLoginSoDosHostsDaAnthropicSemPontuacaoNoFim() {
        // What `claude auth login` prints today: the address inside an OSC 8 hyperlink, on claude.com.
        let printed = "Opening browser to sign in…\nIf the browser didn't open, visit: "
            + "\u{1b}]8;;https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y\u{1b}\\"
            + "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y\u{1b}]8;;\u{1b}\\\nPaste code here if prompted > "
        #expect(AddAccountFlow.loginURL(in: printed)?.absoluteString
                == "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y")
        #expect(AddAccountFlow.loginURL(in: "https://platform.claude.com/oauth/authorize?x=1.")?.absoluteString
                == "https://platform.claude.com/oauth/authorize?x=1")
        #expect(AddAccountFlow.loginURL(in: "https://claude.ai/oauth/authorize?x=1")?.host == "claude.ai")
        #expect(AddAccountFlow.loginURL(in: "\u{1b}[1mhttps://console.anthropic.com/oauth/x\u{1b}[0m")?.host == "console.anthropic.com")
        #expect(AddAccountFlow.loginURL(in: "veja https://evil.example.com/claude.com") == nil)
        #expect(AddAccountFlow.loginURL(in: "https://claude.com.evil.io/oauth") == nil)
        #expect(AddAccountFlow.loginURL(in: "https://evilclaude.com/oauth") == nil)
        #expect(AddAccountFlow.loginURL(in: "http://claude.com/oauth") == nil)
        #expect(AddAccountFlow.loginURL(in: "sem link") == nil)
    }

    @MainActor @Test func motivoDaFalhaSemEscapesNemOsAvisosDoLogin() {
        let transcript = "Opening browser to sign in…\nIf the browser didn't open, visit: \u{1b}]8;;https://claude.com/x\u{1b}\\https://claude.com/x\u{1b}]8;;\u{1b}\\\n"
            + "Paste code here if prompted > \u{1b}[31mOAuth error: timeout\u{1b}[39m\n"
        #expect(AddAccountFlow.failureLine(transcript) == "OAuth error: timeout")
        #expect(AddAccountFlow.failureLine("claude-accounts: login cancelled\n") == "login cancelled")
        #expect(AddAccountFlow.failureLine("Opening browser to sign in…\nPaste code here if prompted > ") == nil)
    }

    @MainActor @Test func contaRepetidaVemDaLinhaDeConflitoDoRoteador() throws {
        // `claude-accounts login` saindo com 3: o login caiu em outra conta da fila e foi desfeito.
        let transcript = "Opening browser to sign in…\n"
            + #"conflict: {"account":"max","accountUuid":"u1","organizationUuid":"org-max","emailAddress":"a@exemplo.com","organizationName":"Max"}"#
            + "\nclaude-accounts: this sign-in went to a@exemplo.com, Max, which is Thomas (Max) (max); signed out of it.\n"
        #expect(AddAccountFlow.loginOfAnotherAccount == 3)
        let conflict = try #require(AddAccountFlow.conflict(in: transcript))
        #expect(conflict.account == "max")
        #expect(conflict.identity?.key == "u1:org-max")
        #expect(conflict.identity?.organizationName == "Max")
        // Not another account of the queue, just not this one's login.
        #expect(AddAccountFlow.conflict(in: #"conflict: {"account":null}"#)?.account == nil)
        #expect(AddAccountFlow.conflict(in: #"conflict: {"account":null}"#)?.identity == nil)
        // No conflict line: an exit 3 of the login itself.
        #expect(AddAccountFlow.conflict(in: "claude-accounts: login cancelled\n") == nil)
        let expected = #"conflict: {"account":null,"accountUuid":"u","organizationUuid":"o-x","expected":{"emailAddress":"t@e","organizationName":"Aegro","organizationUuid":"o-a"}}"#
        #expect(AddAccountFlow.expectedLogin(in: expected)?.organizationName == "Aegro")
        #expect(AddAccountFlow.expectedLogin(in: expected)?.email == "t@e")
        #expect(AddAccountFlow.expectedLogin(in: #"conflict: {"account":"b"}"#) == nil)
    }

    @MainActor @Test func nomePadraoGanhaOPlanoQuandoBateComOutraConta() {
        #expect(AddAccountFlow.defaultName(label: "Thomas", plan: "max", taken: ["Thomas (Aegro)"]) == "Thomas (Max)")
        #expect(AddAccountFlow.defaultName(label: "Squad Compare", plan: "max", taken: ["Thomas (Aegro)"]) == "Squad Compare")
        #expect(AddAccountFlow.defaultName(label: "Thomas", plan: nil, taken: ["Thomas"]) == "Thomas")
    }

    @MainActor @Test func primeiraLinhaUtilDoErro() {
        #expect(AddAccountFlow.firstLine("\n  claude-accounts: unknown account: x\nmais") == "unknown account: x")
        #expect(AddAccountFlow.firstLine("   \n") == nil)
    }

    // MARK: sessions

    @Test func sessoesDeTodasAsPastasComAContaEUmaVezSo() throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("monitor-sessions-\(UUID().uuidString)")
        let a = base.appendingPathComponent("a"), b = base.appendingPathComponent("b")
        for dir in [a, b] { try fm.createDirectory(at: dir.appendingPathComponent("sessions"), withIntermediateDirectories: true) }
        let pid = Int(ProcessInfo.processInfo.processIdentifier)
        func write(_ dir: URL, _ name: String, pid: Int, sid: String) throws {
            try Data(#"{ "pid": \#(pid), "sessionId": "\#(sid)", "cwd": "/tmp/x", "startedAt": 1000 }"#.utf8)
                .write(to: dir.appendingPathComponent("sessions/\(name).json"))
        }
        try write(a, "1", pid: pid, sid: "s-a")
        try write(b, "2", pid: pid, sid: "s-b")
        try write(b, "3", pid: 999_999, sid: "morta")
        let sessions = ClaudeSessionStore.load(accounts: [(id: "max", directory: b), (id: "principal", directory: a)],
                                               defaultDirectory: base.appendingPathComponent("vazia"), openedOn: { _ in nil })
        #expect(sessions.count == 1)
        #expect(sessions.first?.accountId == "max")
        // Outside `~/.claude` the folder is the account, whatever the process carries.
        let marked = ClaudeSessionStore.load(accounts: [(id: "max", directory: b), (id: "principal", directory: a)],
                                             defaultDirectory: base.appendingPathComponent("vazia"),
                                             openedOn: { _ in (account: "principal", started: .distantPast) })
        #expect(marked.first?.accountId == "max")
        #expect(ClaudeSessionStore.load(directory: a.appendingPathComponent("sessions"), accountId: "principal").first?.accountId == "principal")
    }

    @Test func sessaoDaContaDoClaudeNaPastaPropriaFicaNaConta() throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("monitor-sessions-\(UUID().uuidString)")
        let home = base.appendingPathComponent("accounts"), padrao = base.appendingPathComponent("claude")
        let config = try #require(AccountRouter.parseConfig(
            Data(#"{ "principal": "max", "contas": { "max": {}, "aegro": {} }, "rota": ["max", "aegro"] }"#.utf8),
            home: home, defaultDirectory: padrao))
        let dirs = config.sessionDirectories(home: home)
        // The account in `~/.claude` is read in both folders; the others only in their own.
        #expect(dirs.map(\.directory) == [padrao, home.appendingPathComponent("max"), home.appendingPathComponent("aegro")])
        #expect(dirs.map(\.id) == ["max", "max", "aegro"])

        // The router opened a stream session of max in max's own folder: it shows up, and on max.
        let propria = home.appendingPathComponent("max/sessions")
        try fm.createDirectory(at: propria, withIntermediateDirectories: true)
        try fm.createDirectory(at: padrao.appendingPathComponent("sessions"), withIntermediateDirectories: true)
        let pid = Int(ProcessInfo.processInfo.processIdentifier)
        try Data(#"{ "pid": \#(pid), "sessionId": "s", "cwd": "/tmp/x", "startedAt": 1000 }"#.utf8)
            .write(to: propria.appendingPathComponent("1.json"))
        let sessions = ClaudeSessionStore.load(accounts: dirs, defaultDirectory: padrao)
        #expect(sessions.count == 1)
        #expect(sessions.first?.accountId == "max")
        #expect(sessions.first?.folderAccountId == "max")
    }

    @Test func agenteEmSegundoPlanoSoContaNoClaudePadrao() throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("monitor-sessions-\(UUID().uuidString)")
        let home = base.appendingPathComponent("accounts"), padrao = base.appendingPathComponent("claude")
        let config = try #require(AccountRouter.parseConfig(
            Data(#"{ "principal": "max", "contas": { "max": {}, "aegro": {} }, "rota": ["max", "aegro"] }"#.utf8),
            home: home, defaultDirectory: padrao))
        let dirs = config.sessionDirectories(home: home)
        let propria = home.appendingPathComponent("max/sessions"), padraoSessions = padrao.appendingPathComponent("sessions")
        for dir in [propria, padraoSessions] { try fm.createDirectory(at: dir, withIntermediateDirectories: true) }
        let pid = Int(ProcessInfo.processInfo.processIdentifier)

        // A background session in the folder of its own of the account in `~/.claude`: same `folderAccountId` as
        // `~/.claude`, but it is not one of the agents.
        try Data(#"{ "pid": \#(pid), "sessionId": "s", "cwd": "/tmp/x", "kind": "bg", "startedAt": 1000 }"#.utf8)
            .write(to: propria.appendingPathComponent("1.json"))
        var sessions = ClaudeSessionStore.load(accounts: dirs, defaultDirectory: padrao)
        #expect(sessions.first?.folderAccountId == "max")
        #expect(sessions.first?.inDefaultDirectory == false)
        #expect(!ClaudeSessionStore.backgroundAgentsRunning(sessions))

        // The same session in `~/.claude` is an agent.
        try fm.removeItem(at: propria.appendingPathComponent("1.json"))
        try Data(#"{ "pid": \#(pid), "sessionId": "s", "cwd": "/tmp/x", "kind": "bg", "startedAt": 1000 }"#.utf8)
            .write(to: padraoSessions.appendingPathComponent("1.json"))
        sessions = ClaudeSessionStore.load(accounts: dirs, defaultDirectory: padrao)
        #expect(sessions.first?.inDefaultDirectory == true)
        #expect(ClaudeSessionStore.backgroundAgentsRunning(sessions))
    }

    @Test func aMarcaDoRoteadorValeNoClaudePadraoParaQuemAbriuASessao() throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("monitor-sessions-\(UUID().uuidString)")
        let padrao = base.appendingPathComponent("claude"), max = base.appendingPathComponent("max")
        for dir in [padrao, max] {
            try fm.createDirectory(at: dir.appendingPathComponent("sessions"), withIntermediateDirectories: true)
        }
        let pid = Int(ProcessInfo.processInfo.processIdentifier)
        try Data(#"{ "pid": \#(pid), "sessionId": "s", "cwd": "/tmp/x", "startedAt": 1000 }"#.utf8)
            .write(to: padrao.appendingPathComponent("sessions/1.json"))
        let antes = Date(timeIntervalSince1970: 0)
        func load(_ mark: ClaudeSessionStore.ProcessMark?) -> ClaudeSession? {
            ClaudeSessionStore.load(accounts: [(id: "principal", directory: padrao), (id: "max", directory: max)],
                                    defaultDirectory: padrao, openedOn: { _ in mark }).first
        }
        #expect(load(nil)?.accountId == "principal")
        // Opened on max before the agents' switch moved the principal into `~/.claude`: it still runs on max, and
        // its file still lives in the principal's folder, which is what removing an account would trash.
        #expect(load((account: "max", started: antes))?.accountId == "max")
        #expect(load((account: "max", started: antes))?.folderAccountId == "principal")
        // A mark that is no queue account is ignored, and so is the mark of a process younger than the session:
        // the pid was reused and the file is stale.
        #expect(load((account: "sumiu", started: antes))?.accountId == "principal")
        #expect(load((account: "max", started: Date()))?.accountId == "principal")
    }

    @Test func contaComSessaoNaPastaNaoSaiDaFila() {
        #expect(AccountQueue.removalBlocked(sessions: 0) == nil)
        #expect(AccountQueue.removalBlocked(sessions: 1)?.hasPrefix("1 sessão ainda roda") == true)
        #expect(AccountQueue.removalBlocked(sessions: 3)?.hasPrefix("3 sessões ainda rodam") == true)
    }

    @Test func contaCujaPastaEUmAtalhoDoPadraoMantemAMarca() throws {
        let fm = FileManager.default
        let base = fm.temporaryDirectory.appendingPathComponent("monitor-sessions-\(UUID().uuidString)")
        let real = base.appendingPathComponent("claude"), atalho = base.appendingPathComponent("atalho")
        try fm.createDirectory(at: real.appendingPathComponent("sessions"), withIntermediateDirectories: true)
        try fm.createSymbolicLink(at: atalho, withDestinationURL: real)
        let pid = Int(ProcessInfo.processInfo.processIdentifier)
        try Data(#"{ "pid": \#(pid), "sessionId": "s", "cwd": "/tmp/x", "startedAt": 1000 }"#.utf8)
            .write(to: real.appendingPathComponent("sessions/1.json"))
        let sessions = ClaudeSessionStore.load(accounts: [(id: "principal", directory: atalho)], defaultDirectory: real,
                                               openedOn: { _ in nil })
        #expect(sessions.count == 1)
        #expect(sessions.first?.accountId == "principal")
    }

    @Test func renderTambemESoLeitura() {
        #expect(Monitor.isReadOnly(arguments: ["app", "--render=panel:fila", "out.png"], environment: [:]))
        #expect(Monitor.isReadOnly(arguments: ["app", "--preview=settings:contas"], environment: [:]))
        #expect(Monitor.isReadOnly(arguments: ["app"], environment: ["MONITOR_CLAUDE_READ_ONLY": "1"]))
        #expect(!Monitor.isReadOnly(arguments: ["app"], environment: [:]))
    }

    // MARK: format

    @Test func listaEmPortugues() {
        #expect(Fmt.list([]) == "")
        #expect(Fmt.list(["Stripe"]) == "Stripe")
        #expect(Fmt.list(["Magnific", "NetSuite", "Stripe"]) == "Magnific, NetSuite e Stripe")
    }

    @Test func diaDaSemanaSoNaSemanaQueVem() {
        let now = Date(timeIntervalSince1970: 1_791_000_000)
        #expect(Fmt.weekday(now.addingTimeInterval(10 * 86_400), now: now).contains("/"))
        #expect(!Fmt.weekday(now.addingTimeInterval(2 * 86_400), now: now).contains("/"))
    }

    /// The drop line goes where the account lands: under the target when it comes from above, over it from below,
    /// and nowhere for a drop that changes nothing or would empty the route.
    @Test func linhaDoArrastoFicaOndeAContaCai() {
        let ids = ["a", "b", "c", "d"]   // route a b c | reserve d
        func land(_ id: String, on index: Int) -> AccountQueue.Landing? {
            AccountQueue.landing(ids, reserveFrom: 3, id: id, on: index)
        }
        #expect(land("a", on: 2) == .init(below: true, changes: true))     // a under c: b c a
        #expect(land("c", on: 0) == .init(below: false, changes: true))    // c over a: c a b
        #expect(land("c", on: 3) == .init(below: true, changes: true))     // on the divider from above: head of the reserve
        #expect(land("d", on: 3) == .init(below: false, changes: true))    // on the divider from below: end of the route
        #expect(land("a", on: 0)?.changes == false)                        // on itself
        #expect(land("d", on: 4)?.changes == false)
        #expect(land("x", on: 0) == nil)
        // The only account in the route cannot go to the reserve.
        #expect(AccountQueue.landing(["a", "b"], reserveFrom: 1, id: "a", on: 1)?.changes == false)
        #expect(AccountQueue.landing(["a", "b"], reserveFrom: 1, id: "b", on: 0) == .init(below: false, changes: true))
    }

    /// The accounts window opens where the panel was, under the menu bar, not in the middle of the screen.
    @Test func janelaDeContasAbreNoLugarDoPainel() {
        let visible = NSRect(x: 0, y: 0, width: 1728, height: 1080)
        let panel = NSRect(x: 1300, y: 300, width: 380, height: 780)   // top at 1080, right at 1680
        let origin = PanelWindow.settingsOrigin(anchor: panel, size: NSSize(width: 640, height: 540), visible: visible)
        #expect(origin.x + 640 == 1680 && origin.y + 540 == 1080)
        // Near the left edge or below the bottom, it stays on screen.
        let left = PanelWindow.settingsOrigin(anchor: NSRect(x: 0, y: 900, width: 380, height: 100),
                                              size: NSSize(width: 640, height: 540), visible: visible)
        #expect(left.x == 8 && left.y >= 8)
    }
}
