# Orçamentos de desempenho — baseline Electron no Linux

Baseline medido do app Electron atual (`@pi-gui/desktop`) e metas propostas para a porta Linux (`pi-core` em Node, JSON-RPC num socket Unix, Tauri/WebKitGTK v1 com a mesma UI React).

As colunas **Meta pi-core**, **Meta Tauri v1** e **Meta final (pacote)** são metas propostas para calibrar contra este baseline. Não foram medidas. A coluna **Baseline Electron** só contém números produzidos pelo harness nesta máquina. O JSON de cada cenário está em [`measurements/`](measurements/).

## Máquina

Medição em 2026-12-17. O processo do harness não tinha `XDG_CURRENT_DESKTOP` nem `XDG_SESSION_TYPE`. O display usado pelo baseline é o servidor X já aberto nesta VM.

| Item                    | Valor                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| SO                      | Ubuntu 24.04.5 LTS                                                                                                    |
| Kernel                  | `6.12.115+`                                                                                                           |
| CPU                     | Intel(R) Xeon(R) Processor, 4 vCPU, KVM (`/proc/cpuinfo`, `nproc`)                                                    |
| RAM                     | 16387312 KiB (`MemTotal` em `/proc/meminfo`, cerca de 15,6 GiB)                                                       |
| GPU                     | sem `/dev/dri`                                                                                                        |
| Display do baseline     | `DISPLAY=:1`, X.Org 21.1.11, sessão XFCE (`xfce4-session`), VNC 1920×1200. Não é headless. `xvfb: false` no JSON.     |
| Node do harness         | v22.24.0                                                                                                              |
| Electron                | 37.10.3                                                                                                               |
| Chrome (no Electron)    | 138.0.7204.251                                                                                                        |
| Node dentro do Electron | 22.21.1                                                                                                               |
| Arranque                | `apps/desktop/out` produzido por `pnpm --filter @pi-gui/desktop build`. Os cenários de runtime usaram `--skip-build`. |
| Flags do Chromium       | `--disable-gpu` (automático: não há `/dev/dri`). A sonda de sandbox arrancou sem `--no-sandbox` (`sandbox-ok`).       |

Se `DISPLAY` e `WAYLAND_DISPLAY` estão vazios, o harness reinicia o próprio processo com `xvfb-run -a`. Uma execução curta com o display desligado confirmou esse caminho (`xvfb: true`). Essa execução não entra no baseline.

## Comandos

Na raiz do repositório, depois de `pnpm install`:

```bash
node scripts/perf/measure-app.mjs --scenario idle --runs 5 --out refactor-native-linux/measurements/idle.json
node scripts/perf/measure-app.mjs --scenario streaming --runs 5 --out refactor-native-linux/measurements/streaming.json
node scripts/perf/measure-app.mjs --scenario terminal --runs 5 --out refactor-native-linux/measurements/terminal.json
node scripts/perf/measure-app.mjs --scenario parallel --runs 5 --out refactor-native-linux/measurements/parallel.json
node scripts/perf/measure-app.mjs --scenario bundle --runs 1 --out refactor-native-linux/measurements/bundle.json
node scripts/perf/measure-app.mjs --scenario package --runs 1 --out refactor-native-linux/measurements/package.json
```

`--runs` por omissão é 5 nos cenários de runtime e 1 em `bundle` e `package`. `--settle-seconds` (30) e `--idle-seconds` (60) encurtam a janela num teste rápido. Stdout é o JSON; o progresso vai para stderr.

Cada corrida de runtime usa um `PI_APP_USER_DATA_DIR` novo (e `PI_CODING_AGENT_DIR` por baixo dele), um workspace vazio, e remove variáveis `*_API_KEY` e credenciais de provider conhecidas. O app em si não foi alterado.

## Metodologia

O harness está em `scripts/perf/measure-app.mjs`. A leitura de `/proc` está em `scripts/perf/proc-metrics.mjs`.

**Arranque.** Do `starttime` do processo Electron (`/proc/<pid>/stat`, campo 22, convertido com `/proc/uptime` e `CLK_TCK` de `getconf`) até à primeira observação em que `window.piApp` existe e o documento tem `composer`, `sidebar-toggle`, `new-thread-logo` ou `empty-state`. A observação é feita assim que o `electron.launch` do Playwright devolve a janela. O número inclui o handshake do depurador. Não há outra sondagem no meio.

**Árvore de processos.** Descendentes por PPID a partir do PID lançado pelo Playwright, mais processos no mesmo grupo se esse grupo não for o do harness. Em todas as corridas ociosas a árvore teve 7 processos `electron`.

**PSS.** Soma de `Pss:` em `/proc/<pid>/smaps_rollup` (não entra `Pss_Anon` nem os outros `Pss_*`). Se `smaps_rollup` falta, tenta `smaps`. Se algum processo da árvore não tiver `Pss`, o total fica `null` e o JSON registra o erro. Não se usa RSS no lugar de PSS. Nesta máquina todas as amostras estavam completas e a fonte foi `smaps_rollup`. O KiB do kernel é 1024 bytes. A RAM ociosa publicada é a **mediana das amostras** na janela de 60 s. Nos cenários de carga, o número publicado é o **máximo** (pico) na janela.

**CPU ociosa e de carga.** Soma de `utime + stime` (`/proc/<pid>/stat`) entre amostras, dividida por `CLK_TCK`, dividida pelo tempo de parede da janela, vezes 100. É percentagem de **um núcleo**: acima de 100 a árvore usou mais do que um núcleo. A percentagem da máquina é esse valor dividido por 4. Uma troca de contexto voluntária ou involuntária vem de `/proc/<pid>/status` (`voluntary_ctxt_switches`, `nonvoluntary_ctxt_switches`), com o mesmo critério de delta. Processos que nascem no meio da janela entram com o contador que já têm; os que morrem entre amostras podem perder no máximo um intervalo.

**Janela ociosa.** 30 s de assentamento sem comandos CDP, depois 60 s. Durante os 60 s o harness não envia CDP. Amostras de CPU a cada 2 s e de PSS a cada 10 s. Playwright mantém a ligação de depuração aberta (`--remote-debugging-port=0` é acrescentado pelo Playwright). Isso faz parte do método.

**Streaming.** Adapta `apps/desktop/tests/perf/streaming-profile.spec.ts` (`measure("long")`): `PI_APP_TEST_MODE=foreground` (a janela mostra-se; `backgroundThrottling` continua ligado), 120 mensagens de 2400 caracteres (`PERF_SEED`, `PERF_BODY`) e depois 150 pares `assistantDelta` + `sessionUpdated` (`PERF_DELTAS`). Os eventos correm dentro do processo principal, via `__PI_APP_TEST_HOOKS.emitSessionEvent`, para não pagar um round-trip CDP por evento. `seedWallMs` é o tempo desse seed. `streamWallMs` é o tempo do burst de deltas. PSS e CPU do burst cobrem a janela de amostragem, que inclui a sondagem de conclusão (até 250 ms depois do ciclo). Por isso a janela de CPU (~270 ms) é mais longa do que `streamWallMs`.

**Terminal.** Sem test mode. Abre o terminal integrado e executa `seq 1 2000000`. O fim é o texto `2000000` no viewport (`.xterm-rows`) depois de o comando escrito ter saído da tela, para o eco da linha não contar como conclusão. O scrollback do xterm no app é 2000 linhas; o custo medido é processar o fluxo, não guardar dois milhões de linhas.

**Três threads paralelas.** Adapta `apps/desktop/tests/perf/parallel-children-profile.spec.ts` com 3 filhos em vez de 12: servidor OpenAI-compatível local, 300 tokens a cada 15 ms, thread pai com 4000 linhas. `serverWallMs` vai do `release()` até os 3 streams HTTP terminarem. As 5 corridas confirmaram na UI que cada filho ficou `complete` com o último token. O tempo do servidor (cerca de 4605 ms) acompanha 300 × 15 ms.

**Bundle do renderer.** `gzip` nível 9 (`zlib`) de cada asset `.js` em `apps/desktop/out/renderer/assets`, somados. O CSS vai à parte. Equivale a `gzip -c -9 <arquivo> | wc -c`.

**Pacote Linux.** `pnpm --filter @pi-gui/desktop package:linux`. `du -b` no AppImage e no `.deb`. No diretório desempacotado, `du -sb` (total em bytes; `du -b` sem `-s` lista cada subdiretório) e `du -sh`.

**Overhead do amostrador.** O tempo dentro da leitura de `/proc` dividido pela janela. Na janela ociosa de 60 s a mediana foi **0,133%** de um núcleo (mínimo 0,124%, máximo 0,144%), abaixo de 0,2 pontos percentuais. Em janelas de poucos segundos a mesma leitura fixa (cerca de 10–20 ms) aparece como percentagem maior; o CPU publicado da app é o `/proc` da árvore Electron, não o do processo do harness.

## Tabela

Mediana de 5 corridas, exceto bundle e pacote (1 corrida; o artefato não varia por repetir a medição). Intervalo mínimo–máximo está na secção seguinte e no JSON.

| Métrica                          | Baseline Electron (medido)                                                           | Meta pi-core (proposta)                                               | Meta Tauri v1 (proposta)                    | Meta final, pacote (proposta)               |
| -------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------- |
| RAM ociosa, PSS da árvore        | **359206 KiB** (350,8 MiB)                                                           | ≤ 60 MB                                                               | ≤ 60% do baseline (≤ 215524 KiB, 210,5 MiB) | ≤ 60% do baseline (≤ 215524 KiB, 210,5 MiB) |
| CPU ociosa, 60 s, % de um núcleo | **0,0667%**                                                                          | ≤ 0,1%                                                                | ≤ 0,3%                                      | ≤ 0,3%                                      |
| Arranque até a UI estar pronta   | **1290 ms**                                                                          | pi-core a aceitar ligações ≤ 300 ms (marco diferente: socket, não UI) | ≤ baseline (≤ 1290 ms até a UI)             | ≤ baseline (≤ 1290 ms até a UI)             |
| Streaming numa thread longa      | seed **554 ms**; burst de deltas **7 ms**; pico de PSS **462894 KiB**                | ≤ baseline                                                            | ≤ baseline                                  | ≤ baseline                                  |
| Terminal, `seq 1 2000000`        | **2816 ms** até o fim visível; pico de PSS **625854 KiB**; CPU **186%** de um núcleo | ≤ baseline                                                            | ≤ baseline                                  | ≤ baseline                                  |
| 3 threads paralelas              | servidor **4605 ms**; pico de PSS **436351 KiB**; CPU **26,6%** de um núcleo         | ≤ baseline                                                            | ≤ baseline                                  | ≤ baseline                                  |
| Pacote AppImage                  | **158454470 bytes** (151,1 MiB)                                                      | —                                                                     | —                                           | ≤ 50% (≤ 79227235 bytes)                    |
| Pacote `.deb`                    | **119878056 bytes** (114,3 MiB)                                                      | —                                                                     | —                                           | ≤ 50% (≤ 59939028 bytes)                    |
| Pacote desempacotado             | **`du -sb` 501993647** (478,7 MiB); **`du -sh` 480M**                                | —                                                                     | —                                           | ≤ 50% (≤ 250996824 bytes)                   |
| Bundle do renderer (gzip -9)     | JS **855731 bytes**; CSS **30146 bytes**                                             | ≤ atual                                                               | ≤ atual                                     | ≤ atual                                     |

## Detalhe das corridas

### Ocioso

5/5. PSS mediana das amostras na janela: 359206 KiB (357833–359772). CPU: 0,0667% de um núcleo (0,0666–0,1000); da máquina, 0,0167%. Trocas voluntárias: 79 em 60 s (1,32/s). Arranque: 1290 ms (1250–1350). Sete processos em todas as corridas.

### Streaming

5/5. Parâmetros: 120 mensagens, 2400 caracteres, 150 deltas. `seedWallMs` 554 (526–641). `streamWallMs` 7 (6–11). Pico de PSS 462894 KiB (458922–469508), cerca de 452 MiB, acima dos 351 MiB ociosos. CPU do burst: 37,3% de um núcleo na janela de amostragem (~270 ms, 0,10–0,12 s de CPU). Arranque 1300 ms (1249–1339).

### Terminal

5/5. Tempo até o fim visível: 2816 ms (2773–3277). Pico de PSS: 625854 KiB (519658–699777), cerca de 611 MiB. CPU: 186% de um núcleo (172–189), ou seja, a árvore usou perto de dois núcleos. CPU absoluto na janela: cerca de 5,0–6,2 s. Trocas voluntárias: mediana 2158.

### Paralelo

5/5, com a UI a confirmar os 3 filhos. `serverWallMs` 4605 (4603–4605). Pico de PSS 436351 KiB (428560–442892), cerca de 426 MiB. CPU 26,6% de um núcleo (23,8–27,6). Trocas voluntárias: mediana 1603. Arranque 1770 ms (1700–1870), mais alto do que o ocioso por causa da sessão pai já semeada.

### Bundle

Uma build. Soma gzip-9 dos JS: 855731 bytes (cru 4165358). CSS gzip-9: 30146 bytes (cru 176105).

| Asset                         |   Bytes | gzip -9 |
| ----------------------------- | ------: | ------: |
| `index-BGTpT61U.js` (entrada) | 3542910 |  625534 |
| `wasm-DDgzZJey.js`            |  622448 |  230197 |
| `index-r2q868NQ.css`          |  176105 |   30146 |

O nome com hash é o desta build. O orçamento compara os totais, não o hash.

### Pacote

`package:linux` concluiu nesta VM.

| Artefato                                            | Medição                           |
| --------------------------------------------------- | --------------------------------- |
| `apps/desktop/release/pi-gui-1.0.1-x86_64.AppImage` | `du -b` 158454470                 |
| `apps/desktop/release/pi-gui_1.0.1_amd64.deb`       | `du -b` 119878056                 |
| `apps/desktop/release/linux-unpacked`               | `du -sb` 501993647, `du -sh` 480M |

## Regra para pull requests

Qualquer PR que mexa no arranque, na árvore de processos, no renderer, no terminal ou no empacotamento Linux reporta a mediana de **5 corridas** antes e depois, na mesma máquina, com este harness (ou o equivalente da porta, quando existir).

Uma regressão face ao baseline desta página bloqueia o merge, salvo aceitação explícita no PR. A aceitação tem de dizer qual métrica, qual mediana nova, e porquê. As metas propostas acima não substituem o baseline: um número pode caber numa meta e ainda assim regredir face ao que foi medido aqui.

Uma corrida só, ou uma janela curta, não conta como o relatório. Bundle e tamanho de pacote comparam com os bytes desta página; repetir a medição no mesmo commit não muda o artefato.

## Resultado final do pacote Linux (tarefa 13)

A comparação métrica por métrica do pacote Linux Tauri v2 com este baseline está em [`measurements/linux-final-comparison.md`](measurements/linux-final-comparison.md).

Resumo das medianas de 5 corridas: arranque 889 ms (Electron 1290 ms); PSS ocioso 301559 KiB, ou 294,5 MiB (Electron 359206 KiB; acima da meta de 210,5 MiB); CPU ociosa 0,0167% (Electron 0,0667%); pico de PSS no streaming 432610 KiB (Electron 462894 KiB); terminal 1665 ms com pico de 468124 KiB (Electron 2816 ms e 625854 KiB). AppImage 60574200 B, `.deb` 48279784 B, desempacotado 217655347 B, todos ≤ 50% do Electron. JS total do renderer em gzip-9: 739950 B (Electron 855731 B).

**Regressão:** a CPU do terminal ficou em 198,9% de um núcleo, contra 186,3% do Electron. O tempo e a CPU do burst de streaming não são comparáveis, porque a metodologia é diferente (turno real contra servidor falso com 1 chunk a cada 10 ms). O cenário paralelo não foi medido.
