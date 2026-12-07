# Resenha

Chamada de vídeo, voz e **tela ao mesmo tempo** com seus amigos, no estilo do Discord, feita para gastar pouca RAM.

- Até **13 pessoas** por sala. Entra quem tiver o código da sala.
- Câmera, microfone e compartilhamento de tela (com o som **só da janela escolhida**) funcionam juntos.
- **Transmissão estilo Discord:** ao transmitir você escolhe *janela, aba ou tela inteira* e a qualidade; os amigos veem um bloco **“Fulano está transmitindo a tela · N assistindo”** e só recebem o vídeo e o som quando clicam em **Assistir** (ou se ligarem “assistir automaticamente”). Quem não assiste não gasta internet, nem a cota do relay.
- **Só no microfone:** o botão do olho na barra esconde os blocos de quem não tem câmera nem tela ligada (o som continua) e mostra os nomes numa faixa no topo, com destaque de quem está falando.
- **Virar a câmera:** no celular alterna entre a frontal e a traseira; no PC com 2 webcams, troca de uma para a outra. A troca não derruba a ligação.
- **Mouse na transmissão:** no diálogo de transmitir, “Ocultar” pede ao navegador para não capturar o cursor (`cursor: 'never'`). Serve para jogos em que o mouse some do monitor de quem transmite ou o FPS cai com a captura do cursor ligada; o padrão continua sendo o do navegador.
- **Tela cheia:** o ícone de cantos no vídeo, o duplo clique ou a tecla **F** põem a transmissão que você assiste em tela cheia **com as câmeras ligadas numa faixa ao lado** (quem está só no microfone vira um nome no topo). O botão de câmera que aparece na barra esconde a faixa e deixa só o vídeo (a escolha fica salva). Sem transmissão, o F e o botão de cantos da barra põem o app inteiro em tela cheia. Os botões somem sozinhos depois de uns segundos parado e voltam ao mexer o mouse. **Esc** sai.
- **Volume por pessoa:** o botão de alto-falante na barra abre a lista de todos na sala; cada um tem um controle para a **voz** e, se estiver transmitindo, outro para o **som da transmissão** (0 a 200%, com botão de silenciar). O botão de alto-falante que aparece ao passar o mouse sobre cada bloco abre a mesma lista já em cima daquela pessoa. De 0 a 100% usa o volume do próprio vídeo; acima de 100% passa o áudio por um amplificador do Web Audio. Fica salvo neste aparelho **pelo nome** (duas pessoas com o mesmo nome dividem o ajuste) e não afeta o que os outros ouvem.
- **Foto de perfil:** em **Ajustes → Foto de perfil → Escolher do computador** (ou clicando no círculo ao lado do nome na entrada) dá para usar uma imagem do PC. O app recorta no centro, reduz para 160×160 e envia só isso (poucos KB; o limite é de cerca de 18 KB); aparece no bloco, na faixa de “só no microfone” e na lista de volumes. Sem foto continua a inicial colorida. A foto fica **só neste aparelho** e **na memória do servidor enquanto você está na sala**: o servidor não grava em disco, confere o formato e o tamanho (até 24 000 caracteres) e a repassa a quem está na sala, inclusive a quem entra depois.
- **Efeitos sonoros** curtos (alguém entra ou sai, microfone, transmissão, mensagem), gerados no próprio app; dá para desligar em Ajustes.
- Chat de texto na sala.
- Vídeo e áudio vão **direto entre vocês** (WebRTC, criptografado). O servidor só apresenta um amigo ao outro e leva o chat, por isso é minúsculo.
- Zero dependências de terceiros no app e no servidor.

> **Quer só seguir o passo a passo?** Abra o **[GUIA.md](GUIA.md)**: servidor em casa com Ubuntu + Tailscale, GitHub e instalador do Windows, explicado sem pular nada.

## Como funciona

```
 amigo A  <───── vídeo/voz/tela ─────>  amigo B
    \                                    /
     \──── só "apresentações" e chat ───/
                  servidor (Node)
```

- `app/` — o aplicativo (HTML, CSS e JS puro). A mesma pasta serve o navegador e o instalador.
- `server/server.js` — servidor de sinalização (um arquivo, sem `npm install`). Também serve a pasta `app/`.
- `deploy/` — serviço `systemd`, script que instala o servidor num Ubuntu, `resenha.env.exemplo` (configuração com a opção A e a D prontas para ligar) e `instalar-turn.sh` (coturn).
- `src-tauri/` — casca do instalador, feita com [Tauri](https://tauri.app). Usa o motor web que já existe no sistema (WebView2 no Windows), em vez de embutir um Chrome inteiro como o Electron.

## Rodar agora (teste de 1 minuto)

Precisa de [Node.js](https://nodejs.org) 22.13 ou mais novo (as contas usam o SQLite embutido do Node; com um Node mais antigo o servidor sobe só com “Entrar rápido”).

```
node server/server.js
```

Abra `http://localhost:8787` no Chrome ou no Edge, em duas abas, entre com o mesmo código de sala e pronto.

> Câmera e microfone no **navegador** só funcionam em `https://` ou em `localhost`. Para os amigos, use o servidor em casa com Tailscale Funnel (veja o GUIA.md), que entrega HTTPS.

## Servidor

Opções por variável de ambiente:

| Variável | Para quê | Padrão |
|---|---|---|
| `PORT` | porta | 8787 |
| `HOST` | `127.0.0.1` aceita só conexões do próprio computador (use atrás de túnel/proxy) | `0.0.0.0` |
| `MAX_ROOM` | pessoas por sala (máx. 16) | 13 |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | **TURN da Cloudflare**: o servidor busca credenciais temporárias e as renova sozinho; o token nunca vai para os clientes | — |
| `ICE_URL` | outro serviço de TURN (ex.: Metered) que devolva uma lista `iceServers` por GET | — |
| `MAX_SCREENS` | quantas pessoas podem transmitir a tela ao mesmo tempo (0 = sem limite). **Automático:** 2 quando há Cloudflare/`ICE_URL` (relay com cota); sem limite com coturn próprio ou sem TURN | automático |
| `ICE_TTL_S`, `ICE_REFRESH_MS`, `ICE_RETRY_MS`, `CF_API_BASE` | validade (12 h), renovação (3 h), nova tentativa após falha (60 s) e endereço da API | — |
| `TURN_URL`, `TURN_SECRET` | **coturn próprio** com segredo compartilhado (TURN REST API): o servidor calcula credenciais temporárias na hora, sem serviço externo. `deploy/instalar-turn.sh` instala o coturn e imprime estas duas linhas | — |
| `TURN_URL`, `TURN_USER`, `TURN_PASS` | um servidor TURN seu, com usuário e senha fixos (sem `TURN_SECRET`) | — |
| `ICE_SERVERS` | lista completa em JSON (substitui o padrão) | STUN do Google e da Cloudflare |

No serviço do Ubuntu, coloque os segredos em `/etc/resenha.env` (`chmod 600`); o `systemd` lê esse arquivo.

Endereço de saúde: `/health`. Também há um `Dockerfile` (`docker build -t resenha .` e `docker run -p 8787:8787 resenha`).

## Instalador (Windows, Mac, Linux)

O workflow `.github/workflows/build.yml` monta o instalador no GitHub. Por padrão só o do **Windows**; marque a caixinha ao rodar para incluir Mac e Linux. O passo a passo está no GUIA.md.

No seu PC, sem GitHub: instale Node, [Rust](https://rustup.rs) (e, no Windows, as "Ferramentas de Build do C++" da Microsoft), depois `npm install` e `npm run tauri build`. Os instaladores ficam em `src-tauri/target/release/bundle/`.

Instaladores sem assinatura mostram aviso: no Windows, o SmartScreen ("Windows protegeu seu computador") → *Mais informações* → *Executar assim mesmo*; no Mac, clique direito → *Abrir*.

## Atualização do app (sem instalador novo)

O app instalado guarda uma cópia da interface, mas **ao abrir confere o servidor** (`/version.json`) e, se for um servidor da Resenha, passa a mostrar a interface *do servidor* (`app/boot.js`). Atualizar o servidor atualiza todos os apps na próxima abertura; quem está numa chamada recebe um aviso e atualiza depois. Se o servidor não responder, o app segue com a cópia local. A versão é um resumo (hash) dos arquivos de `app/`, calculado ao ligar o servidor; aparece em Ajustes e no diagnóstico.

Só é preciso um instalador novo ao mudar `src-tauri/` ou o `app/config.js`. Quem já tem um instalador antigo, anterior a este recurso, precisa trocar uma vez.

Limite: isso atualiza a interface (HTML/CSS/JS) e o servidor, não o programa em Rust do instalador. Para atualizar também o programa dentro do app existe o *updater* do Tauri (assinatura de arquivos e `latest.json` no GitHub Releases); não está ligado porque não é necessário para o que muda no dia a dia.

## Memória (RAM)

- App em JS puro, sem framework, sem biblioteca de chamadas, sem fontes baixadas, sem desfoques nem animações contínuas.
- Câmera começa em 360p e a tela em 720p. Cada pessoa recebe um fluxo seu, então a taxa de envio é dividida automaticamente conforme a sala enche.
- **Janela minimizada por mais de 6 segundos → os amigos param de mandar vídeo para você** (ajustável em Ajustes). Um alt-tab rápido não corta nada.
- Prévia da própria tela vem desligada.
- **Tela sempre a 60 quadros por segundo.** A qualidade (Ajustes) muda só a resolução e o teto de banda: Leve 720p/2,5 Mbps, Equilibrada 720p/4,5 Mbps, Alta 1080p/10 Mbps (tetos; o WebRTC usa menos se der). 60 fps pedem bem mais banda que 30: com teto baixo o WebRTC corta quadros e resolução. O envio de tela fica limitado a 30 Mbps no total (cuidado: se o seu upload for menor que isso, com várias pessoas assistindo pode haver perda e travadas; baixe para “Equilibrada”), dividido só entre quem está assistindo.
- Ao sair da sala, câmera, microfone, ligações e o contexto de áudio são liberados.
- No servidor, o serviço é limitado a 150 MB e o Node usa bem menos que isso.

Para ver o consumo real no Windows: Gerenciador de Tarefas → aba *Detalhes* → some `resenha.exe` e os `msedgewebview2.exe` dele. Quanto mais gente com câmera ligada na sala, mais memória o motor de vídeo usa para decodificar; isso é inevitável em qualquer app de chamada.

## O que foi testado e o que não foi

`npm test` roda 641 verificações automáticas (precisa do [Playwright](https://playwright.dev) instalado): servidor (salas, repasse, sala cheia, queda e volta, mensagens inválidas) e **3 navegadores Chromium reais** com câmera e microfone de teste, conferindo voz, câmera, tela com som, chat, modo economia, reconexão e saída. Também testa o TURN contra uma Cloudflare **simulada** (pedido, renovação, queda e recuperação), o painel de estatísticas e o aviso de "sem conexão" numa rede com UDP bloqueado.

Também foi testado o script `deploy/instalar-ubuntu.sh` com um `systemctl` simulado: o serviço roda como usuário sem poderes, não consegue alterar os próprios arquivos e recusa conexões que não venham do próprio computador.

Não foi testado:

- **O `deploy/instalar-turn.sh` num VPS de verdade e um coturn real** (só a geração do arquivo de configuração foi testada, e a senha temporária confere com o algoritmo documentado). Também não testei Oracle, Hetzner nem o Metered de verdade.
- **O TURN contra a Cloudflare de verdade** (sem acesso a ela no ambiente de teste): o formato do pedido segue a documentação, mas o primeiro teste real é o 2.1 do guia. Também não foi possível testar uma ligação que de fato passe por relay.
- **O app instalado carregando a interface do servidor dentro do Tauri/WebView2.** Testei a lógica (`boot.js`) num Chromium abrindo a cópia local por `file://`, com servidor no ar, fora do ar e de outro tipo. Falta confirmar no Windows: que o WebView2 aceita navegar para o endereço do servidor e que câmera, microfone e tela funcionam nessa origem. Se não aceitar, o app continua na cópia local (como antes), sem quebrar.
- **O instalador em si** (a compilação do Tauri). O ambiente onde isto foi escrito não tinha acesso ao `crates.io` nem ao `npm`. O workflow e `src-tauri/` seguem o modelo padrão do Tauri 2, mas a primeira compilação é que vai dizer se algo precisa de ajuste.
- **O script num Ubuntu com systemd de verdade**, e o **Tailscale Funnel** carregando WebSocket (a documentação do Funnel não cita WebSocket; o passo 1.3 do guia testa isso).
- **O seletor real de tela** do sistema: nos testes ele foi simulado. O caminho depois dele (enviar vídeo e som aos amigos) foi testado.
- **Seletor de janelas com miniaturas dentro do app (como o do Discord): não existe.** A janela “Transmitir a tela” do app escolhe o *tipo* (janela, aba, tela inteira) e a qualidade e repassa isso ao navegador como dica; quem mostra a lista de janelas é o seletor do próprio sistema/WebView2. Um seletor próprio exigiria código nativo (Rust/Windows) que não dá para compilar nem testar aqui.
- **Diagnóstico com histórico:** enquanto alguém transmite ou assiste, o app grava a cada 2 s (até 3 min) fps, banda, captura, limite, perda e travadas, mesmo com o app escondido atrás de um jogo, e o “Copiar diagnóstico” traz o resumo separado em “app na frente” e “app escondido”. Sem isso o diagnóstico só media depois de voltar ao app, quando o jogo já saiu da frente.
- **Transmissão sem resposta:** se o seletor do sistema não responde em 25 s, ou a captura começa mas não entrega quadros em 4 s, o app avisa. O diagnóstico traz `passos da transmissão` (onde parou) e `aplicativo: instalado ou navegador`.
- **Falhas ao transmitir nunca ficam em silêncio:** se o sistema recusar a captura (`AbortError`, “Permission denied by system” etc.), o app mostra o motivo e o diagnóstico traz a linha `último erro:`.
- **Codificador H.264 (Ajustes, experimental):** pede ao Windows para codificar a tela na placa de vídeo, aliviando o processador (útil em jogos). Só vale se os dois lados escolherem; se só um escolher, a ligação segue em VP8. A negociação foi testada, mas o uso real da placa de vídeo no Windows não: o painel de estatísticas mostra “codificador H264 / … (hardware)” quando funcionar.
- O botão **Assistir**, o contador e a economia de banda foram testados com 3 navegadores reais; o ganho de banda no mundo real (e na cota da Cloudflare) não foi medido.
- **Mac e Linux dentro do Tauri**: o motor web desses sistemas pode não permitir compartilhar a tela. No Windows (WebView2, mesma base do Edge) o esperado é funcionar. Se faltar em outro sistema, use a Resenha pelo navegador.

## Limites conhecidos

- Cada pessoa liga em todas as outras (malha completa), então o **upload** de quem tem a internet mais lenta é o gargalo. Com 13 pessoas são 12 ligações por pessoa: o app reduz sozinho os quadros e a resolução da câmera conforme a sala enche (6+ amigos: 24 fps; 9+: 20 fps e menos resolução), e a tela só vai a quem clicou em Assistir. Mesmo assim, 13 câmeras ligadas ao mesmo tempo é pesado para PCs e internets modestas; o botão de ocultar quem só fala e o modo economia ajudam.
- **Sala de 13: testado só em parte.** A máquina onde testei tem 2 núcleos e não comporta 13 navegadores completos ligados entre si (156 ligações). Testei 9 navegadores reais totalmente ligados (72 ligações, ~11 s) e a sala de 13 com 7 navegadores reais + 6 membros simulados (grade, contador, adaptação da câmera, 14ª pessoa recusada). **Uma sala com 13 pessoas reais, cada uma no seu PC, não foi testada.**
- **Tela cheia no app instalado (Tauri/WebView2):** no navegador é tela cheia de verdade. No app instalado, o pedido da página só preenche a área da janela (confirmei no código do `wry` 0.57 que ele não liga isso à janela no Windows); a barra de título continua. Para a **janela** também ir para tela cheia existe `src-tauri/capabilities/tela-cheia.json`, que libera só `set-fullscreen` e `is-fullscreen` para páginas de `https://*.ts.net` (se o servidor não for Tailscale, troque o `urls`). Isso mora no instalador, então **só vale com instalador novo**; instaladores antigos seguem funcionando (a página tenta, é recusada e fica no preenchimento da janela). **Essa parte não foi compilada nem testada num Tauri real**: se o build do instalador falhar, apague esse arquivo e gere de novo. O restante (botões, faixa de câmeras, tecla F, barras que somem, Esc, modo cinema sem suporte do navegador) foi testado em Chromium, com a chamada à janela simulada.
- **“Mouse na transmissão → Ocultar”:** o pedido chega ao navegador (testado), mas **não sei se resolve** o sumiço do cursor ou a queda de FPS no Valorant: é uma hipótese a partir do que foi relatado (na tela inteira o cursor some, na janela ele aparece e o FPS cai) e só dá para confirmar num Windows real com o jogo. O diagnóstico registra “mouse oculto” e, se o navegador informar, o modo do cursor da captura.
- **Contas (etapa 1):** `server/accounts.js`, SQLite do próprio Node (`node:sqlite`, marcado como *experimental* pelo Node, por isso o aviso silenciado no serviço), senha com `scrypt` (sem dependências), sessão por token aleatório de 90 dias (só o hash dele fica no banco), freio de 8 tentativas por 10 min (por usuário e por origem), cadastro limitado a 8 por origem a cada 10 min. API em `/api/conta/{registrar,entrar,sair,eu,nome,senha}`. Variáveis: `DATA_DIR` (padrão `server/data`; no serviço, `/var/lib/resenha`), `REGISTRO=fechado`, `CONTAS=off`. Convidado não pode usar o nome/usuário de uma conta nem nomes reservados (admin, ponkan…) e aparece com a marca “convidado”. **Limites honestos:** (1) a “origem” para o freio vem do cabeçalho `X-Forwarded-For` do Funnel; se um dia houver outro proxy na frente, confira isso; (2) o nome/usuário da conta não pode ser trocado por interface ainda (a API existe e foi testada); (3) esqueci-a-senha só será possível com o Ponkan; (4) **não testei o fluxo no WebView2 do app instalado nem com o servidor real atrás do Funnel** (CORS aberto + token no cabeçalho, sem cookies, deve funcionar).
- **Ponkan (etapa 4):** `deploy/ponkan/resenha_contas.py` (grupo `/conta criar|codigo|insignias`, respostas efêmeras, `discord.py` 2.x `app_commands`, mesma forma do `bot.py` atual: `discord.Client` + `CommandTree` + comandos por servidor) e `LEIAME.md`. O servidor expõe `/bot/{conta,codigo,quem,insignias}` **na porta do painel (127.0.0.1:8788, fora do Funnel)**, só com o cabeçalho `x-bot-key` = `BOT_KEY` (24+ caracteres); o app ativa com `POST /api/conta/ativar` (código de 8 caracteres sem 0/O/1/I/L, uso único, 60 min, guardado só como hash, 8 erros por 10 min travam). `/conta codigo` serve também para esqueci-a-senha (derruba as outras sessões). Cargos→insígnias via `BADGE_ROLES` (só mexe nas insígnias listadas). **Limites honestos:** (1) **não rodei com o discord.py de verdade nem com o Discord**: o ambiente de teste não alcança o PyPI, então testei o módulo contra o servidor real usando dublês mínimos do discord.py/aiohttp (cobrem só o que o módulo usa — a chamada de `app_commands.Group`, `defer`, `followup.send` e `tree.add_command` segue a API documentada, mas confirme ao subir o bot); (2) as insígnias por cargo só atualizam em `/conta criar` e `/conta insignias` (não há atualização automática quando o cargo muda — isso exigiria a *intent* privilegiada de membros); (3) o Ponkan não consegue listar/apagar contas (isso é do painel).
- **Insígnias e painel admin (etapa 3):** tabelas `badges`/`user_badges`; no máximo 6 por pessoa aparecem (emoji ao lado do nome, `title` com o nome da insígnia). `server/admin.js` + `admin.html`: porta própria (`ADMIN_PORT`, padrão 8788), `ADMIN_HOST` padrão `127.0.0.1`, só liga com `ADMIN_PASSWORD` de 10+ caracteres; sessão em cookie HttpOnly/SameSite=Strict (12 h), 5 tentativas por 10 min por origem, recusa pedidos com `Origin` de outro site, CSP restrita e a página monta tudo com `textContent` (nada vira HTML). Mudanças (dar/tirar/apagar insígnia, renomear, banir) chegam às salas na hora. **Limites honestos:** (1) o comando `tailscale serve --https=8443` do GUIA **não foi testado** aqui (não tenho Tailscale neste ambiente) — o SSH com `-L` é o plano B; (2) o painel não tem HTTPS próprio: quem protege o trajeto é o Tailscale/SSH (por isso o padrão é só `127.0.0.1`; **não** ponha `ADMIN_HOST=0.0.0.0`); (3) a senha do painel é única (não há “contas de admin”); (4) não há ainda registro de quem fez o quê.
- **Foto GIF (etapa 2):** o GIF fica no banco (`users.gif`, ≤ 500 KB, ≤ 512 px, ≤ 400 quadros; o servidor confere a estrutura do arquivo, não só o cabeçalho) e é servido em `/api/avatar/<id>?v=<versão>` (cache imutável, `nosniff`, CORS aberto). Quem está na sala recebe só `uid` + `gif` (versão); a troca/remoção avisa a sala na hora. No cliente, o quadro parado é gerado do primeiro quadro (canvas) e a troca parado↔animado é feita só pelo CSS (`.speaking .gifav`), sem custo extra. **Limites honestos:** (1) conferi que o GIF carrega e que o CSS troca a imagem, mas **não filmei a animação rodando** nem testei no WebView2; (2) cada pessoa baixa o GIF de cada conta uma vez (até ~500 KB por pessoa; depois fica em cache do navegador); (3) a foto só aparece enquanto a câmera da pessoa está desligada (com câmera ligada aparece o vídeo, como antes); (4) o GIF não é recortado: aparece em círculo com `cover`, então GIFs muito largos perdem as pontas.
- **Tela inicial (divisão na diagonal):** testada só no Chromium (inclusive clique por lado, teclado, celular em pé e “reduzir animações”). Usa `@property` e `:has()`; **não vi no WebView2 do app instalado** (deve funcionar, é o mesmo motor, mas confirme o visual). “Minha conta” abre a janela de conta. Para pular a tela inicial: `localStorage['resenha.landing']='off'` ou entrar por link de convite.
- **Volume acima de 100%:** testei medindo o som de verdade (a 200% sai 4× mais alto que a 50%, com a voz de teste), mas **não testei com amigos reais nem avaliei se 200% é alto demais** para as vozes de vocês. Descobri nos testes que o jeito mais simples (ligar o amplificador direto no vídeo) sai **mudo** com áudio de chamada no Chromium; por isso o app pega a faixa de áudio direto. No WebView2 do app instalado deve se comportar igual (é o mesmo motor), mas **não rodei lá**.
- **Foto de perfil no app instalado:** o seletor de arquivos é o do navegador (testei com imagens geradas: larga, quadrada e com transparência, e com arquivos que não são imagem; **não** com fotos reais de câmera de celular). No app instalado (WebView2) **não testei** o botão “Escolher do computador”; se não abrir, é o primeiro lugar para olhar. Fotos animadas (GIF) viram imagem parada.
- Os 60 fps da tela foram testados com uma fonte de vídeo sintética; **com a captura de tela real no Windows não foi testado**. O número que vale é o do painel "Mostrar estatísticas" (`captura entrega … fps`).
- **Som da tela.** *Janela ou aba:* só o som dela (`windowAudio: 'window'`, `systemAudio: 'exclude'`; recurso do Chrome/Edge novos, a partir do 141 segundo o anúncio do Chromium). *Tela inteira:* **todo** o som do computador (jogo, vídeo, música, e também Discord e avisos do Windows), **menos o que a própria Resenha toca**, ou seja, as vozes dos amigos da Resenha não voltam para eles. O navegador não tem como excluir um programa específico do som da tela inteira. Para ter a tela inteira **sem o Discord**, existe a opção **“Tela inteira + som só de um jogo”**: a tela inteira vai no ar sem som e, em seguida, um segundo seletor pede a janela do jogo; só o som dela vai para os amigos (a imagem dessa janela não é usada: fica a 1 quadro por segundo). Cada pedido de captura exige um clique novo, por isso o app mostra uma janelinha “Agora, o som do jogo” entre os dois seletores. Se a pessoa escolher uma tela no segundo seletor (o que levaria o Discord junto), o som é descartado e o app avisa. **Não testei no Windows real** (nos testes os seletores são simulados): confirme que o WebView2 oferece o áudio da janela e que ele continua enquanto a imagem dessa janela fica a 1 fps. Se o som parar quando o jogo é minimizado, também é aqui que se olha primeiro. Isso usa `restrictOwnAudio` (Chrome/Edge 140 ou mais novo, Windows e Mac). O app **confere o resultado**: na tela inteira, só mantém o som se o navegador confirmar que tirou o som da Resenha; se não confirmar, ou se não der para saber o que foi escolhido, o som é descartado e o app avisa (sem isso haveria eco). No seletor do sistema é preciso deixar marcada a opção de compartilhar o áudio do sistema. A opção “janela sem som” foi removida. **Não testei no Windows real** (nos testes o seletor é simulado): o ponto a confirmar é se o WebView2 do app instalado oferece essa caixa de áudio do sistema e filtra as vozes. O microfone da chamada não muda.
- Com o som da janela, os amigos podem ouvir eco se você não usar fones.
- Não há contas nem senha de sala: quem souber o código entra. Use códigos longos (o botão "Criar sala nova" já gera um).
- O servidor enxerga nomes, códigos de sala, o chat (texto) e as fotos de perfil (só na memória, enquanto a sala existe). Vídeo e áudio não passam por ele.
- **Sem servidor TURN, quem estiver numa rede restrita (CGNAT, empresa, faculdade) pode não conseguir ver nem ouvir alguns amigos.** O Tailscale Funnel só leva o site e a sinalização, nunca o vídeo. Ligue o TURN (GUIA.md, Parte 2). Quando a ligação passa pelo relay, o upload de todos continua sendo usado e a cota do serviço de TURN também.
- Quem souber o endereço público do servidor consegue pedir as credenciais de TURN (elas valem 12 h). É o preço de ter TURN sem contas; acompanhe o uso no painel da Cloudflare.

## Créditos

Ícones dos botões: [Feather](https://feathericons.com) (licença MIT).
