# Comparação final — pacote Linux Tauri v2 vs baseline Electron

Medição em 2026-12-18 sobre o pacote Linux (`apps/linux/release/linux-unpacked/pi-gui`, que contém o `pi-core` e o Node v24.24.0 embutidos), feita com `scripts/perf/measure-linux-app.mjs`. A máquina é a mesma VM sem GPU (`/dev/dri` ausente), mas com `DISPLAY=:3` e 8 vCPU visíveis. O baseline Electron foi medido em 2026-12-17 com `DISPLAY=:1` e 4 vCPU. Os JSONs estão ao lado deste arquivo (`linux-*.json`).

Em host sem `/dev/dri`, o binário define `WEBKIT_DISABLE_DMABUF_RENDERER=1` sozinho, a não ser que a variável já esteja definida. Sem isso, o PSS ocioso ficava em ~409 MiB.

| Métrica                          |       Baseline Electron |               Pacote Linux (mediana de 5) | Resultado                                                                 |
| -------------------------------- | ----------------------: | ----------------------------------------: | ------------------------------------------------------------------------- |
| Arranque até a UI/janela pronta  |                 1290 ms |                      **889 ms** (821–962) | melhor                                                                    |
| RAM ociosa, PSS da árvore        |  359206 KiB (350,8 MiB) | **301559 KiB** (294,5 MiB; 299237–302913) | melhor que o Electron; **acima da meta de 60%** (≤ 215524 KiB, 210,5 MiB) |
| CPU ociosa, 60 s, % de um núcleo |                 0,0667% |                               **0,0167%** | melhor                                                                    |
| Streaming, pico de PSS           |  462894 KiB (452,0 MiB) |                **432610 KiB** (422,5 MiB) | melhor                                                                    |
| Streaming, tempo do burst        |                    7 ms |                                   1686 ms | **não comparável** (ver abaixo)                                           |
| Streaming, CPU                   |                   37,3% |                                     81,9% | **não comparável** (ver abaixo)                                           |
| Terminal `seq 1 2000000`, tempo  |                 2816 ms |                   **1665 ms** (1567–1766) | melhor                                                                    |
| Terminal, pico de PSS            |  625854 KiB (611,2 MiB) |                **468124 KiB** (457,2 MiB) | melhor                                                                    |
| Terminal, CPU                    |                  186,3% |                                **198,9%** | **pior (+6,8%)**                                                          |
| 3 threads paralelas              |     4605 ms; 436351 KiB |                                não medido | o harness Linux não tem o cenário `parallel`                              |
| AppImage                         | 158454470 B (151,1 MiB) |          **60574200 B** (57,8 MiB; 38,2%) | melhor; dentro de ≤ 50%                                                   |
| `.deb`                           | 119878056 B (114,3 MiB) |          **48279784 B** (46,0 MiB; 40,3%) | melhor; dentro de ≤ 50%                                                   |
| Desempacotado, `du -sb`          | 501993647 B (478,7 MiB) |        **217655347 B** (207,6 MiB; 43,4%) | melhor; dentro de ≤ 50%                                                   |
| JS do renderer, gzip -9 (total)  |                855731 B |                              **739950 B** | melhor                                                                    |
| JS inicial do renderer, gzip -9  |      625534 B (entrada) |                    **269902 B** (entrada) | melhor                                                                    |
| CSS do renderer, gzip -9         |                 30146 B |                               **23122 B** | melhor                                                                    |

## Pontos de atenção

- **CPU do terminal:** 198,9% contra 186,3% do Electron, ou seja, regressão de cerca de 6,8%. O tempo até o fim caiu 41%, então o trabalho total de CPU fica parecido, mas pela regra de `perf-budgets.md` isso é uma regressão e precisa de aceitação explícita no PR.
- **Streaming:** o Electron injeta os 150 deltas dentro do processo, pelos hooks de teste. O harness Linux roda um turno real contra um servidor OpenAI local falso que manda 1 chunk a cada 10 ms, então 150 chunks levam pelo menos ~1500 ms. Por isso o tempo e a CPU do burst não dão para comparar diretamente. O pico de PSS é comparável e ficou melhor.
- **Arranque:** no Linux, o tempo vai do início do processo até o socket do `pi-core` responder a `hello`/`ping` **e** a janela X11 estar mapeada. No Electron, ia até existir `window.piApp` mais um nó da shell, e incluía o handshake do Playwright.
- **PSS ocioso:** 294,5 MiB fica abaixo dos 350,8 MiB do Electron, mas não alcança a meta proposta de 210,5 MiB. Depois de assentar, o `MainThread` do `pi-core` respondia por ~114 MiB e o `WebKitWebProcess` por ~96 MiB.
- **Paralelo:** não foi medido.

## Smoke ao vivo (X11)

| Artefato                             | Janela | Workspace | Sessão | Terminal PTY | Extensão `pi-extension://` | Encerramento limpo | Órfãos |
| ------------------------------------ | ------ | --------- | ------ | ------------ | -------------------------- | ------------------ | ------ |
| `.deb` instalado (`/usr/bin/pi-gui`) | ok     | ok        | ok     | ok           | ok                         | ok                 | 0      |
| `.AppImage` extraído (`AppRun`)      | ok     | ok        | ok     | ok           | ok                         | ok                 | 0      |

## Instalação, upgrade e remoção do `.deb`

`bash apps/linux/scripts/verify-linux-release.sh --install apps/linux/release 1.0.1` rodou com `sudo dpkg` real nesta VM:

1. Instalação limpa com `sudo dpkg -i`: `/usr/bin/pi-gui` passou a apontar para `/opt/pi-gui/pi-gui` via `update-alternatives`, e `assert-packaged-runtime-deps.mjs /opt/pi-gui` passou.
2. Upgrade/reinstalação com `sudo dpkg -i`: o status continuou `install ok installed`, versão 1.0.1.
3. Remoção com `sudo dpkg -P`: `/opt/pi-gui` e `/usr/bin/pi-gui` foram removidos.

O AppImage foi verificado extraído (`--appimage-extract`), porque o `appimagetool` desta máquina roda com `APPIMAGE_EXTRACT_AND_RUN=1`.
