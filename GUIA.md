# Guia da Resenha

Siga na ordem. Blocos de código são para **copiar e colar**; troque o que estiver em MAIÚSCULAS (`SEU_USUARIO`) pelo seu valor, sem aspas.

| Parte | O que faz | Tempo |
|---|---|---|
| 1 | Servidor no Ubuntu de casa + Tailscale Funnel | ~20 min |
| 2 | TURN (para quem tem internet "fechada") | ~15 min |
| 3 | GitHub e instalador do Windows | ~40 min (quase tudo espera) |
| 4 | Usar com os amigos e atualizar | 2 min |
| 5 | Mudar o servidor para outra máquina | ~25 min |

**Você precisa de:** PC com Windows, o servidor Ubuntu (acesso por SSH, Tailscale já instalado) e um e-mail para o GitHub.

**Não consegui testar por você:** a montagem do instalador no GitHub, o script num Ubuntu de verdade, o Funnel carregando a chamada e o TURN de verdade. Se algum passo der erro, **copie a mensagem inteira e me mande**.

---

## Parte 1: o servidor em casa

O servidor só **apresenta os amigos uns aos outros**; o vídeo e o som vão direto entre eles. O Tailscale Funnel dá um endereço `https://...` na internet sem abrir portas no roteador.

### 1.1 Mandar os arquivos e instalar
1. Abra o **PowerShell**: tecla Windows, digite `powershell`, Enter.
2. Envie o zip (troque `SEU_USUARIO` pelo usuário do Ubuntu e `ENDERECO_DO_SERVIDOR` pelo IP ou nome, pode ser o do Tailscale, `100.x.x.x`):

```powershell
cd $HOME\Downloads
scp .\resenha-app.zip SEU_USUARIO@ENDERECO_DO_SERVIDOR:~/
```

   Na primeira vez digite `yes`. A senha **não aparece enquanto você digita**; é normal.
3. Entre no servidor. Quando a linha mudar para `usuario@servidor:~$`, você está dentro:

```powershell
ssh SEU_USUARIO@ENDERECO_DO_SERVIDOR
```

4. Instale (um comando de cada vez):

```bash
sudo apt install -y unzip && unzip -o resenha-app.zip
cd resenha && sudo bash deploy/instalar-ubuntu.sh
```

   Tem que terminar com `OK: a Resenha está rodando neste servidor (porta 8787).` O script instala o Node.js se faltar, cria um usuário sem poderes, liga o serviço junto com o servidor e o limita a 150 MB de RAM. Se der `ERRO`, copie as linhas e me mande.

### 1.2 Ligar o Funnel
1. No navegador do Windows abra **https://login.tailscale.com/admin/dns**. Confira o **MagicDNS** e, em **HTTPS Certificates**, clique em **Enable HTTPS** (se já estiver ligado, pule).
2. No servidor: `tailscale version` (precisa ser **1.38.3 ou maior**; senão `sudo tailscale update`). Depois:

```bash
sudo tailscale funnel --bg 8787
```

3. Ele mostra seu endereço, algo como `https://NOME.REDE.ts.net`. **Anote.** Se reclamar que o Funnel não está habilitado, siga o link que ele mostra e rode de novo. Conferir depois: `tailscale funnel status`.

### 1.3 Testar
Abra o endereço no navegador, digite um nome, clique **Criar sala nova** e **Permitir** câmera e microfone. No topo tem que aparecer **● Conectado**. Pronto; saia do servidor com `exit`. Se falhar, veja a tabela no final.

---

## Parte 2: TURN (relay para redes fechadas)

**Por quê:** o Funnel leva só o site e a sinalização, nunca o vídeo. Em algumas internets (4G com CGNAT, empresa, faculdade, roteador fechado) a ligação direta é bloqueada: a pessoa entra mas **não vê nem escuta** quem está nessa situação. O TURN é um repetidor por onde o vídeo (ainda criptografado) passa nesses casos. Só o tráfego que passa por ele conta em cota.

### 2.1 Opção A: Cloudflare (a mais fácil)
Segundo a documentação deles, os primeiros 1.000 GB por período são grátis e depois custam US$ 0,05/GB (não confirmei se o período é mensal).

1. Entre em **https://dash.cloudflare.com** (conta grátis). No menu, em **Calls** (às vezes **Realtime**) → **TURN Server**, clique **Create**. Se não achar, busque "TURN" no painel.
2. Copie o **Turn Token ID** e o **API Token** (este só aparece uma vez). Quem tem o token gasta sua cota: **nunca** o coloque no GitHub nem em `config.js`.
3. No servidor, dentro da pasta `resenha` (reenvie o zip novo se precisar), atualize e abra a configuração:

```bash
sudo bash deploy/instalar-ubuntu.sh
sudo nano /etc/resenha.env
```

   Em **OPÇÃO A**, apague o `#` das duas linhas e cole seus dados (sem aspas nem espaços). Salvar: **Ctrl+O**, Enter, **Ctrl+X**.

```
CF_TURN_KEY_ID=COLE_AQUI_O_TURN_TOKEN_ID
CF_TURN_API_TOKEN=COLE_AQUI_O_API_TOKEN
```

4. Reinicie e confira:

```bash
sudo systemctl restart resenha
sudo journalctl -u resenha -n 10 --no-pager
```

   Deve aparecer `TURN: 2 servidor(es) carregado(s)`. O app **não** precisa de instalador novo por causa disso.

**Limite de gastos (automático):** com a Cloudflare ligada, **só 2 pessoas transmitem a tela ao mesmo tempo**; o terceiro vê um aviso. Câmera, voz e chat não têm limite. Para mudar, ponha `MAX_SCREENS=3` (por exemplo) no `/etc/resenha.env`; `0` tira o limite. A tela sai sempre a **60 fps**; a qualidade em Ajustes muda só a resolução.

**Saber se funciona:** em **Ajustes → Copiar diagnóstico**, a linha `servidor TURN: sim`. Em **Mostrar estatísticas da conexão**, cada vídeo diz `ligação direta` ou `por relay (TURN)`.

### 2.2 Alternativas sem risco de cobrança
| Opção | Custo | Cota | Observação |
|---|---|---|---|
| **A. Cloudflare** | grátis até 1.000 GB, depois US$ 0,05/GB | 1.000 GB | a mais fácil |
| **B. Metered** | grátis | 20 GB/mês | o que acontece depois da cota eu não confirmei |
| **C. coturn num VPS** | Oracle grátis ou poucos euros/mês (Hetzner) | ~10 a 20 TB/mês (confira nos sites deles) | **sem cota prática** |
| **D. coturn em casa** | grátis | sua internet | precisa de IP público (sem CGNAT) |

Pode combinar. Para **garantir que nada seja cobrado**, tire as linhas `CF_...` do `/etc/resenha.env` e use só B, C ou D.

**B (Metered):** crie conta grátis em https://www.metered.ca/tools/openrelay/, pegue o nome do app e a API key, e no `/etc/resenha.env` ponha `ICE_URL=https://SEUAPP.metered.live/api/v1/turn/credentials?apiKey=SUA_KEY`. Reinicie.

**C (VPS) e D (casa):** o mesmo script instala o coturn em qualquer Ubuntu com IP público.
1. Na máquina do TURN (VPS: Ubuntu 22.04 ou 24.04; casa: o próprio servidor), com o zip descompactado, rode `sudo bash deploy/instalar-turn.sh`. Ele imprime **duas linhas** (`TURN_URL=...` e `TURN_SECRET=...`). Copie.
2. Abra as portas (entrada): **UDP 3478, TCP 3478 e UDP 49152 a 49999**: no painel do provedor (Oracle: *Networking → VCN → Security Lists*; Hetzner: *Firewalls*) ou no roteador de casa, apontando para o servidor. **Só na Oracle**, rode também na máquina:

```bash
sudo iptables -I INPUT 1 -p udp --dport 3478 -j ACCEPT
sudo iptables -I INPUT 1 -p tcp --dport 3478 -j ACCEPT
sudo iptables -I INPUT 1 -p udp --dport 49152:49999 -j ACCEPT
sudo apt install -y iptables-persistent && sudo netfilter-persistent save
```

3. No servidor da Resenha: `sudo nano /etc/resenha.env`. Em **OPÇÃO D**, tire o `#` das duas linhas e cole as copiadas. **Ponha `#` nas linhas `CF_...`** (ou apague). Salve e `sudo systemctl restart resenha`.
4. No log deve aparecer `TURN próprio (coturn) ligado` e `Limite de transmissões de tela: nenhum.` O limite de 2 some sozinho sem a Cloudflare. Teste com um amigo no 4G.

Cuidados: em casa, confira o IP público (compare o IP da WAN do roteador com https://api.ipify.org; se forem diferentes é CGNAT e não funciona; se o IP mudar, repita o passo 1). Todo vídeo por relay usa o **upload** da máquina do TURN. Na Oracle, máquinas grátis muito ociosas podem ser recolhidas; confira as regras atuais.

---

## Parte 3: GitHub e instalador do Windows

O GitHub guarda os arquivos e, de graça, **monta o instalador** por você.

### 3.1 Conta e Git
1. Crie a conta em **https://github.com** → *Sign up*, confirme o e-mail e **anote o nome de usuário**.
2. Instale o Git: **https://git-scm.com/download/win** → *Next* em tudo → *Install*. **Feche e reabra o PowerShell.**

### 3.2 Preparar a pasta
1. Em Downloads, botão direito no `resenha-app.zip` → **Extrair tudo**. Copie a pasta que tem dentro `app`, `server` e `src-tauri` para **`C:\resenha`**.
2. Abra `C:\resenha\app\config.js` no Bloco de Notas e ponha o endereço do Passo 1.2 **sem `https://`**:

```js
  server: 'NOME.REDE.ts.net',
```

   Salve (**Ctrl+S**). Assim o app já vem com seu servidor.

### 3.3 Enviar ao GitHub
1. No GitHub: **+** (canto superior) → **New repository**, nome `resenha`, **Private**, sem marcar nada, **Create repository**.
2. No PowerShell, um comando de cada vez:

```powershell
cd C:\resenha
git init
git add .
git commit -m "Primeira versao"
git branch -M main
git remote add origin https://github.com/SEU_USUARIO/resenha.git
git push -u origin main
```

   Se o `commit` pedir quem você é: `git config --global user.name "Seu Nome"` e `git config --global user.email "seu-email@exemplo.com"`, e repita o `commit`. No `push` abre o navegador: clique **Authorize**. Recarregue a página do repositório: devem aparecer as pastas.

### 3.4 Gerar e instalar
1. No repositório: aba **Actions** → (habilite, se pedir) → **Gerar instaladores** → **Run workflow** (deixe a caixinha **desmarcada**) → **Run workflow** verde.
2. Espere **10 a 25 minutos** (a bolinha amarela vira ✔ verde).
3. Abra a execução, role até **Artifacts**, baixe **resenha-windows**, extraia e dê dois cliques no **`-setup.exe`**.
4. Se aparecer "O Windows protegeu seu computador": **Mais informações → Executar assim mesmo** (acontece com todo programa sem assinatura paga).

Se aparecer ❌: abra o passo marcado, copie as **últimas 30 linhas** e me mande (é a parte que mais pode precisar de ajuste).

---

## Parte 4: usar com os amigos e atualizar

1. Abra a **Resenha**, digite o nome e **Criar sala nova** (permita câmera e microfone). Clique **Copiar convite** (copia o código da sala).
2. Mande aos amigos o **código** e o **endereço** do Passo 1.2. Eles podem **abrir o endereço no Chrome ou Edge** (sem instalar) ou instalar o `-setup.exe`, que já vem com o servidor configurado.
3. Para transmitir a tela, clique no botão do monitor, escolha **Uma janela** (ou aba, ou tela inteira) e a qualidade, e clique **Transmitir**. Com uma janela ou aba, vai só o som dela; com a **tela inteira**, vai **todo** o som do computador (jogo, música, **Discord**, avisos), só sem as vozes da Resenha. Para a tela inteira **sem o Discord**, escolha **A tela inteira + som só de um jogo**: primeiro a tela, depois aparece “Agora, o som do jogo” e você escolhe a janela do jogo (só o som dela vai). No seletor do sistema, deixe marcada a opção de compartilhar o **áudio do sistema**. Use **fones** para ninguém ouvir eco. Se sair sem som, o app avisa; isso depende de um recurso novo do Chrome/Edge (WebView2 atualizado).
   Os amigos veem um bloco “Fulano está transmitindo a tela” e clicam em **Assistir** para receber (e **Sair da transmissão** para parar). Quem não clica não gasta internet. Em Ajustes dá para ligar “Assistir automaticamente”.
   Botões extras na barra: o **olho** esconde quem está só no microfone (o som continua); a **seta circular** vira a câmera (frontal/traseira no celular) e só aparece com a câmera ligada. Os sons de entrada, saída e mensagem se desligam em Ajustes (“Efeitos sonoros”). A sala aceita até **13 pessoas**.

   **Volume de cada um:** o botão de **alto-falante** na barra abre a lista da sala. Cada pessoa tem um controle para a **voz** e, se estiver transmitindo, outro para o **som da transmissão** (vai de 0 a 200%; dois cliques no controle voltam para 100%). Também dá para clicar no alto-falante que aparece em cima do vídeo da pessoa. Só muda o que **você** ouve e fica salvo neste computador.

   **Foto de perfil:** em **Ajustes → Foto de perfil → Escolher do computador** (ou clique no círculo ao lado do seu nome na tela de entrada) e escolha uma imagem. Ela é recortada no centro e todo mundo na sala passa a ver. **Remover** volta para a letra.

   **Tela cheia:** passe o mouse no vídeo da transmissão e clique no ícone de cantos (ou dê **dois cliques** no vídeo, ou aperte **F**). A transmissão fica grande e as câmeras ligadas aparecem numa faixa ao lado; para ver só o vídeo, mexa o mouse e clique no botão de câmera da barra. Sem transmissão, o **F** e o botão de cantos da barra põem o app inteiro em tela cheia. Os botões somem sozinhos e voltam ao mexer o mouse. **Esc** sai.
   **Contas:** na tela inicial, **Entrar rápido** é só o nome (quem entra assim aparece com a marca **CONVIDADO**). **Minha conta** abre a janela para **criar conta** (usuário, senha de 8+ caracteres e, se quiser, o nome na sala) ou **entrar**. Quem tem conta entra sempre com o mesmo nome, e **ninguém consegue usar esse nome** como convidado. A conta fica guardada no aparelho (90 dias); **Sair da conta** fica na tela de entrada.
   **Foto GIF (só com conta):** em **Ajustes → Foto de perfil → Escolher do computador**, escolha um **GIF** (até **500 KB** e **512 pixels** de lado; se for maior, o app avisa). Na sala, ele fica **parado** (primeiro quadro) quando você está calado e **se mexe enquanto você fala**, para todo mundo que vê a sua bolinha (ou seja, quando sua câmera está desligada). Sem conta, o GIF vira só uma foto parada. **Remover foto** apaga o GIF do servidor também.
   - O servidor guarda as contas no arquivo `/var/lib/resenha/resenha.db`. **Backup:** copie esse arquivo de vez em quando (`sudo cp /var/lib/resenha/resenha.db ~/resenha-backup.db`). Ao mudar o servidor de máquina (Parte 5), leve esse arquivo junto para o mesmo lugar.
   - A senha nunca é guardada: só uma "impressão" dela que não dá para desfazer. Quem esquecer a senha, por enquanto, precisa que você apague a conta (a recuperação pelo Discord vem junto com o Ponkan).
   - Para impedir que qualquer um crie conta, ponha `REGISTRO=fechado` no `/etc/resenha.env` (e reinicie). Para desligar as contas de vez: `CONTAS=off`.
   **Insígnias (painel de administração):** só você dá insígnias. Elas aparecem como um **emoji ao lado do nome** (e mostram o nome da insígnia ao passar o mouse). Para usar o painel:
   1. No servidor: `sudo nano /etc/resenha.env`, acrescente `ADMIN_PASSWORD=uma-senha-longa-so-sua` (10+ caracteres; **não** é a senha de nenhuma conta) e salve. Depois `sudo systemctl restart resenha`. Sem essa linha o painel nem liga.
   2. O painel só atende o próprio servidor (porta 8788) e **não passa pelo Funnel**, então a internet não o vê. Para abrir do **seu** computador, escolha um jeito:
      - **Tailscale (só você, dentro da sua rede privada):** no servidor, `sudo tailscale serve --bg --https=8443 http://127.0.0.1:8788`; no seu PC (com o Tailscale ligado), abra `https://NOME.REDE.ts.net:8443` (o mesmo nome do seu endereço, com `:8443`). *Serve* é diferente de *funnel*: só dispositivos da sua conta Tailscale entram.
      - **SSH (se o Tailscale não colaborar):** no PowerShell do Windows, `ssh -L 8788:127.0.0.1:8788 SEU_USUARIO@NOME.REDE.ts.net` (deixe a janela aberta) e abra `http://localhost:8788`.
   3. Entre com a senha do painel. Crie insígnias (emoji + nome) e, em **Pessoas**, escolha **+ dar…** em quem quiser. Dá também para tirar, **renomear**, **trocar senha**, **banir** (derruba da sala na hora) e **apagar** contas.
   **Ponkan cria as contas (opcional):** com o Ponkan ligado ao Resenha, quem tem Discord usa `/conta criar usuario:nome` e recebe (só ele vê) um **código**; no app: **Minha conta → Tenho um código** → usuário + código + a senha que escolher. Esqueceu a senha? `/conta codigo`. Para ligar, siga `deploy/ponkan/LEIAME.md` (uma chave `BOT_KEY` no servidor, um arquivo e duas linhas no `bot.py`).
4. Para ver o que realmente está saindo: **Ajustes → Mostrar estatísticas** (fps, perda, `limite`: processador ou internet) ou **Copiar diagnóstico**.

### Atualizar sem mandar instalador de novo
O app instalado **abre a interface direto do seu servidor**. Para atualizar todo mundo:
1. Mande o `.zip` novo ao servidor e rode `sudo bash deploy/instalar-ubuntu.sh` (como no 1.1; o `/etc/resenha.env` não é mexido).
2. Cada amigo recebe a versão nova **ao abrir o app** (no navegador, com F5). Quem está em chamada vê o aviso "Saiu uma versão nova" e atualiza depois, sem ser derrubado.

Em **Ajustes** aparece "Versão da interface: xxxxxxxx" (o mesmo código sai no log e no diagnóstico). Se disser "interface local do app", aquele app não falou com o servidor e usa a cópia do instalador.

**Instalador novo só quando mexer em `src-tauri/` ou no `app/config.js`** (`git add .`, `git commit -m "mudanca"`, `git push` e repita o 3.4). Mudanças em `app/` e `server/` não precisam. **Uma vez só:** quem instalou uma versão anterior a este recurso precisa trocar por um instalador novo. O app mostra o que o seu servidor entregar: proteja o servidor e a conta do GitHub (senha forte e verificação em duas etapas).

---

## Parte 5: mudar o servidor para outra máquina

**A boa notícia:** o servidor não guarda nada além do arquivo `/etc/resenha.env` (as chaves do TURN). Salas e fotos vivem só na memória. Se a máquina nova ficar com **o mesmo endereço** `NOME.REDE.ts.net`, ninguém precisa mexer em nada: o app instalado continua apontando para ele. Por isso o roteiro é: montar e testar a máquina nova com um nome provisório, depois trocar os nomes.

`NOME` é a parte antes do primeiro ponto do seu endereço (em `https://resenha.tail1234.ts.net`, é `resenha`). Para ver o endereço atual, na máquina **velha**: `tailscale funnel status`.

### 5.1 Montar a máquina nova (a velha segue funcionando, ninguém percebe)
1. Máquina nova com Ubuntu Server e SSH funcionando (como na Parte 1).
2. Nela, instale o Tailscale e entre **na mesma conta** (troque `NOME-novo` por um nome diferente do atual, por exemplo `resenha-teste`). Ele mostra um link: abra no navegador do Windows e confirme.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up --hostname=NOME-novo
```

3. Instale a Resenha igual ao **1.1** (mande o zip, `unzip`, `cd resenha`, `sudo bash deploy/instalar-ubuntu.sh`), mas usando o endereço da máquina **nova** no `scp` e no `ssh`.
4. Copie a configuração. Na máquina **velha**: `sudo cat /etc/resenha.env`, selecione todo o texto e copie (tem a chave do TURN: **não mande para ninguém**). Na **nova**:

```bash
sudo tee /etc/resenha.env > /dev/null
```

   Cole o texto, aperte **Enter** e depois **Ctrl+D**. Em seguida:

```bash
sudo chmod 600 /etc/resenha.env && sudo systemctl restart resenha
sudo journalctl -u resenha -n 15 --no-pager
```

   Se você usa TURN, o registro mostra a linha do TURN. Se o seu `resenha.env` só tem linhas com `#`, pule este passo.
5. Ligue o Funnel de teste: `sudo tailscale funnel --bg 8787`. Abra o endereço provisório (`https://NOME-novo.REDE.ts.net`) e faça o teste do **1.3** (tem que aparecer **● Conectado**; se puder, entre de outra aba ou com um amigo e veja se um escuta o outro).

### 5.2 A troca (uns 3 minutos; faça sem ninguém em chamada)
1. Na máquina **velha**: `sudo tailscale funnel reset` e depois `sudo systemctl disable --now resenha`.
2. No painel **https://login.tailscale.com/admin/machines**, ache a máquina **velha** (confira o nome e o IP!), clique nos três pontinhos → **Delete**. Isso libera o nome.
3. Na máquina **nova**:

```bash
sudo tailscale funnel reset
sudo tailscale set --hostname=NOME
sudo tailscale funnel --bg 8787
tailscale funnel status
```

   Tem que aparecer o endereço **antigo**, `https://NOME.REDE.ts.net`. Se aparecer `NOME-1`, o nome ainda estava ocupado: confira que a velha foi apagada no painel (ou, no painel, ⋯ da máquina nova → **Edit machine name** → `NOME`) e repita os três comandos acima.
4. Abra o endereço antigo no navegador. Na primeira vez pode levar até 1 minuto (o certificado é emitido de novo). Depois, abra o app instalado: tem que conectar sozinho.

### 5.3 Depois
- **Contas:** copie o banco da máquina velha (`/var/lib/resenha/resenha.db`) para o mesmo caminho na nova **antes** de ligar o serviço (`sudo systemctl stop resenha` na velha, depois `scp`/pen drive), senão as contas começam do zero.
- Se o TURN era a **Cloudflare**, nada a fazer (a chave veio no `resenha.env`). Se era o **coturn em casa (opção D)**, o IP público mudou: rode `sudo bash deploy/instalar-turn.sh` na máquina nova, abra as portas no roteador, atualize `TURN_URL` e `TURN_SECRET` no `/etc/resenha.env` e reinicie (veja a Parte 2).
- Confira em **Ajustes → Copiar diagnóstico**: `servidor TURN: sim` (se você usa TURN).
- Deixe a máquina velha de lado alguns dias antes de formatar.

### Se não der para manter o endereço
Se a máquina nova ficar em **outro endereço** (outra conta do Tailscale, um VPS com domínio...), o app instalado ainda aponta para o antigo. Dois caminhos:
- **Sem instalador novo:** desligue o servidor antigo. Cada amigo abre o app e espera uns segundos (aparece a tela de entrada local). Nela, abre **Servidor** (embaixo do código da sala), digita o endereço novo e clica em **Entrar na sala**; o app lembra dali em diante. Enquanto o servidor antigo ainda responde, o app continua indo para ele.
- **Com instalador novo:** troque o `server` em `app/config.js` pelo endereço novo e repita o 3.4 (todos instalam por cima).

---

## Se algo der errado

| Problema | O que fazer |
|---|---|
| "Não consegui falar com o servidor" | Abra o endereço no navegador. Se não abrir: no servidor, `tailscale funnel status` e `sudo systemctl status resenha` (tem que ser `active (running)`). Se abrir mas o app falha, confira o endereço em `app/config.js` (sem `https://`). |
| Fica "Reconectando…" | O Funnel pode não estar repassando o chat. Rode `sudo journalctl -u resenha -n 30 --no-pager` e me mande. |
| Servidor reiniciou e nada funciona | Espere 1 minuto; senão `sudo systemctl restart resenha`. |
| Dois amigos entram mas **não se veem nem se escutam** ("conectando…" e depois "sem conexão") | Rede bloqueando a ligação direta: faça a **Parte 2**. Confirme em **Ajustes → Copiar diagnóstico**: `servidor TURN: NÃO` + ligação não `connected`. |
| Fiz o TURN e não liga | `sudo journalctl -u resenha -n 20 --no-pager`: "respondeu 401/403" = token ou ID errado; "404" = ID errado; sem linha de TURN = falta o `/etc/resenha.env` ou reiniciar o serviço. |
| Em tela cheia, ainda aparece a barra de título do app | Normal no instalador antigo: a transmissão só preenche a janela. Para a janela inteira ir para tela cheia, gere o instalador novo (Actions → Run workflow) e instale por cima. Enquanto isso, maximize a janela com dois cliques na barra de título. |
| Ao transmitir um jogo o mouse some do meu monitor, ou o FPS cai | Em **Transmitir**, ponha **Mouse na transmissão → Ocultar** e teste de novo. Se não mudar nada, alterne entre **Uma janela** e **A tela inteira** e me mande o **Copiar diagnóstico** (de dentro do jogo). |
| Depois de travar, nenhuma outra tela dá certo | O Windows deixou um pedido de captura pendurado e o navegador só aceita um por vez. Aperte **F5** (ou feche e abra o app) e entre na sala de novo. |
| Janela do Chrome/Edge trava ao transmitir | Na janela “Transmitir a tela”, escolha **Uma aba do navegador** (com o som dela) ou **A tela inteira**. |
| Escolho a janela e a transmissão não começa | Agora o app mostra o motivo. Se for bloqueio do Windows: Configurações > Privacidade e segurança > Captura de tela. Tente outra janela ou a tela inteira, e feche programas que gravam a tela. |
| Tela do amigo não aparece, só um bloco “está transmitindo a tela” | É o normal: clique em **Assistir**. |
| "Já há 2 pessoas transmitindo a tela" | É o limite de gastos. Espere uma parar, ou ajuste `MAX_SCREENS` (ver 2.1). |
| Câmera travando | **Ajustes → Mostrar estatísticas**: "webcam entrega 15 fps" = pouca luz; `limite: internet` ou `perda` alta = rede (cabo, ou **Qualidade da câmera → Leve**); `limite: processador` = PC sobrecarregado. Use **Copiar diagnóstico** e me mande. |
| Minha própria câmera (a prévia) parece atrasada | Ligue **Ajustes → Mostrar estatísticas**: no seu quadradinho aparece `prévia 640×360 · 30 fps · N ms da captura à tela`. **N baixo (poucos ms) e a imagem ainda atrasada** = é a webcam entregando tarde. Tente, nesta ordem: acender mais a luz (pouca luz faz a webcam cair para 10 a 15 fps e parecer travada); desligar efeitos de câmera do Windows (desfoque de fundo, enquadramento automático, NVIDIA Broadcast); fechar outros programas que usam a câmera (OBS, Teams); trocar a porta USB (direto no PC, não em hub); testar **Qualidade da câmera → Normal** ou **Leve**. **fps baixo** na prévia = luz ou USB. **N alto** (centenas de ms) = me mande o **Copiar diagnóstico**. |
| Navegador não deixa usar câmera/microfone | Cadeado ao lado do endereço → permitir → recarregar. |
| Ver o que o servidor faz / reiniciar / desligar o acesso | `sudo journalctl -u resenha -f` (Ctrl+C sai) / `sudo systemctl restart resenha` / `sudo tailscale funnel reset`. |
